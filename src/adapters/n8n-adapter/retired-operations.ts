import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { N8nRetiredOperation } from './types.js';

// Node versioning for operations a product stops exposing.
//
// n8n saves every node of a workflow with the node version it was built on and keeps
// using that version after the package is updated. An operation that just vanishes
// from the package leaves those nodes pointing at nothing, and n8n's review refuses
// the release ("removes the X operation while the node stays at version: 1" — all
// three products, 2026-12-01). The fix n8n asks for is light versioning: declare a new
// node version, keep the operation on the old ones, drop it from the new one.
//
// The registry under templates/n8n-adapter/retired-operations/<mcp>.json is the
// node's memory of those operations. It has to be stored: the product no longer emits
// the tool, so nothing at release time can rebuild its fields. Entries are written by
// snapshot-retired-operations.ts from the last source tree that had the operation.
//
// An entry is permanent. Removing one is the very break it exists to prevent.

export const RETIRED_OPERATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'templates',
  'n8n-adapter',
  'retired-operations',
);

const propertySchema = z
  .object({
    name: z.string().min(1),
    displayName: z.string().min(1),
    type: z.enum(['string', 'number', 'boolean', 'options', 'json']),
    default: z.unknown(),
    description: z.string().optional(),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
    options: z
      .array(
        z
          .object({
            name: z.string(),
            value: z.union([z.string(), z.number()]),
            description: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    showForOperation: z.string().optional(),
    numberConstraints: z
      .object({
        minValue: z.number().optional(),
        maxValue: z.number().optional(),
        numberPrecision: z.number().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const operationSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/),
    displayName: z.string().min(1),
    description: z.string(),
    properties: z.array(propertySchema),
    additionalFields: z.array(propertySchema).optional(),
    httpMethod: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    httpUrlTemplate: z.string().min(1),
    customAnnotation: z.boolean().optional(),
    stubSuffix: z.literal('').optional(),
  })
  .strict();

const guardSchema = z
  .object({
    field: z.string(),
    lookupUrl: z.string(),
    arrayPath: z.string().optional(),
    matchParam: z.string().optional(),
    driver: z.string(),
    equals: z.string().optional(),
    matchesRe: z.string().optional(),
    message: z.string(),
  })
  .strict();

const retiredOperationSchema = z
  .object({
    lastVersion: z.number().int().min(1),
    retiredIn: z.string().regex(/^\d+\.\d+\.\d+$/),
    resource: z.object({ value: z.string().min(1), displayName: z.string().min(1) }).strict().optional(),
    operation: operationSchema,
    optionalDefaults: z.array(z.object({ prop: z.string(), valueJson: z.string() }).strict()).optional(),
    jsonNames: z.array(z.string()).optional(),
    jsonTextNames: z.array(z.string()).optional(),
    basePrefix: z.string().optional(),
    autoIdField: z.string().optional(),
    preflightGuards: z.array(guardSchema).optional(),
  })
  .strict();

const registrySchema = z
  .object({
    schema_version: z.literal(1),
    mcp_name: z.string().min(1),
    retired: z.array(retiredOperationSchema),
  })
  .strict();

export class RetiredOperationsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetiredOperationsError';
  }
}

export function retiredOperationsPath(mcpName: string, dir: string = RETIRED_OPERATIONS_DIR): string {
  return path.join(dir, `${mcpName}.json`);
}

/** Shape + consistency check of a registry document. Throws RetiredOperationsError. */
export function parseRetiredOperations(raw: unknown, mcpName: string, source: string): N8nRetiredOperation[] {
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new RetiredOperationsError(`${source} is not a valid retired-operations registry: ${detail}`);
  }
  if (parsed.data.mcp_name !== mcpName) {
    throw new RetiredOperationsError(
      `${source} declares mcp_name '${parsed.data.mcp_name}' but was loaded for '${mcpName}'.`,
    );
  }
  const retired = parsed.data.retired as N8nRetiredOperation[];
  const seen = new Set<string>();
  for (const entry of retired) {
    const name = entry.operation.name;
    if (seen.has(name)) {
      throw new RetiredOperationsError(`${source} lists operation '${name}' more than once.`);
    }
    seen.add(name);
    for (const p of entry.operation.properties) {
      if (p.showForOperation !== name) {
        throw new RetiredOperationsError(
          `${source}: field '${p.name}' of '${name}' has showForOperation '${String(p.showForOperation)}' — it must be '${name}'.`,
        );
      }
    }
  }
  return retired;
}

/** The registry for one product. An absent file means nothing was ever retired. */
export async function loadRetiredOperations(
  mcpName: string,
  dir: string = RETIRED_OPERATIONS_DIR,
): Promise<N8nRetiredOperation[]> {
  const filePath = retiredOperationsPath(mcpName, dir);
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RetiredOperationsError(`${filePath} is not valid JSON: ${(err as Error).message}`);
  }
  return parseRetiredOperations(raw, mcpName, filePath);
}

/**
 * The versions the node declares: 1 up to one past the highest `lastVersion`. The
 * extra one is the version in which the most recently retired operations are gone,
 * and the version new nodes get. `[1]` when nothing was ever retired.
 */
export function nodeVersions(retired: readonly N8nRetiredOperation[] | undefined): number[] {
  const latest = (retired ?? []).reduce((max, r) => Math.max(max, r.lastVersion + 1), 1);
  return Array.from({ length: latest }, (_, i) => i + 1);
}

// --- Guard: a release may not drop what the last released node offered ---------------

/** What a released `<Class>.node.ts` offers: its operation values and node versions. */
export interface ReleasedNodeFacts {
  operations: string[];
  versions: number[];
}

/**
 * Reads the operations and versions out of a generated node source. Returns null when
 * the text is not a node this adapter generated (no OPERATION_META table, no version).
 */
export function readReleasedNodeFacts(source: string): ReleasedNodeFacts | null {
  const table = /const OPERATION_META:[^=]*= \{\n([\s\S]*?)\n\};/.exec(source);
  const version = /^ {4}version: (\[[\d, ]+\]|\d+),/m.exec(source);
  if (!table || !version) return null;
  const operations = [...table[1]!.matchAll(/^ {2}'([a-z][a-z0-9_]*)': \{ method/gm)].map((m) => m[1]!);
  const versions = (JSON.parse(version[1]!.startsWith('[') ? version[1]! : `[${version[1]!}]`) as number[]).slice();
  return { operations, versions };
}

/**
 * What the node about to be released would take away from the one last released:
 * operations it no longer carries on any version, and node versions it no longer
 * declares. Both lists empty means every saved workflow keeps what it had.
 */
export function droppedFromReleasedNode(
  released: ReleasedNodeFacts,
  next: { operations: readonly string[]; retired: readonly N8nRetiredOperation[] | undefined },
): { operations: string[]; versions: number[] } {
  const offered = new Set([...next.operations, ...(next.retired ?? []).map((r) => r.operation.name)]);
  const declared = new Set(nodeVersions(next.retired));
  return {
    operations: released.operations.filter((name) => !offered.has(name)),
    versions: released.versions.filter((v) => !declared.has(v)),
  };
}
