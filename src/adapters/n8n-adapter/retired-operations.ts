import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { N8nPinnedDefault, N8nRetiredOperation } from './types.js';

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
//
// The same file keeps the other thing an old node version must not lose: which option
// its dropdowns preselect (`defaults`, see N8nPinnedDefault). n8n does not store a
// parameter left at its default, so that choice lives in the package, not in the
// workflow, and changing it changes what saved nodes run.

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
    actionLabel: z.string().min(1).optional(),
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

const pinnedDefaultSchema = z
  .object({
    dropdown: z.enum(['resource', 'operation']),
    resource: z.string().min(1).optional(),
    lastVersion: z.number().int().min(1).optional(),
    value: z.string().min(1),
    replaces: z.string().min(1).optional(),
    reason: z.string().min(1),
  })
  .strict();

const registrySchema = z
  .object({
    schema_version: z.literal(1),
    mcp_name: z.string().min(1),
    retired: z.array(retiredOperationSchema),
    defaults: z.array(pinnedDefaultSchema).optional(),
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

function parseRegistry(raw: unknown, mcpName: string, source: string): z.infer<typeof registrySchema> {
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
  return parsed.data;
}

/** Shape + consistency check of a registry document. Throws RetiredOperationsError. */
export function parseRetiredOperations(raw: unknown, mcpName: string, source: string): N8nRetiredOperation[] {
  const retired = parseRegistry(raw, mcpName, source).retired as N8nRetiredOperation[];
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

/**
 * The `defaults` of a registry document. Checks what the document alone can tell: the
 * shape, and that no dropdown is pinned twice for the same version. Whether the pinned
 * option exists on the node is checked where the node is known (version-view.ts).
 */
export function parsePinnedDefaults(raw: unknown, mcpName: string, source: string): N8nPinnedDefault[] {
  const pins = (parseRegistry(raw, mcpName, source).defaults ?? []) as N8nPinnedDefault[];
  const seen = new Set<string>();
  for (const pin of pins) {
    if (pin.dropdown === 'resource' && pin.resource !== undefined) {
      throw new RetiredOperationsError(
        `${source}: a default for the Resource dropdown cannot name a resource ('${pin.resource}') — its value is the resource.`,
      );
    }
    if (pin.replaces === pin.value) {
      throw new RetiredOperationsError(
        `${source}: the ${describeDropdown(pin)} is pinned to '${pin.value}' and says it replaces '${pin.replaces}' — the same value.`,
      );
    }
    const key = `${pin.dropdown}|${pin.resource ?? ''}|${pin.lastVersion ?? 'open'}`;
    if (seen.has(key)) {
      throw new RetiredOperationsError(
        `${source} pins the ${describeDropdown(pin)} twice ` +
          (pin.lastVersion === undefined ? 'with no last version.' : `for node versions up to ${pin.lastVersion}.`),
      );
    }
    seen.add(key);
  }
  return pins;
}

/** "Resource dropdown" / "Operation dropdown of resource 'evidence'" / "Operation dropdown". */
export function describeDropdown(d: { dropdown: 'resource' | 'operation'; resource?: string }): string {
  if (d.dropdown === 'resource') return 'Resource dropdown';
  return d.resource ? `Operation dropdown of resource '${d.resource}'` : 'Operation dropdown';
}

/** The registry document of one product, or null when it has no file. */
async function readRegistryFile(mcpName: string, dir: string): Promise<{ raw: unknown; filePath: string } | null> {
  const filePath = retiredOperationsPath(mcpName, dir);
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    return { raw: JSON.parse(text) as unknown, filePath };
  } catch (err) {
    throw new RetiredOperationsError(`${filePath} is not valid JSON: ${(err as Error).message}`);
  }
}

/** The registry for one product. An absent file means nothing was ever retired. */
export async function loadRetiredOperations(
  mcpName: string,
  dir: string = RETIRED_OPERATIONS_DIR,
): Promise<N8nRetiredOperation[]> {
  const file = await readRegistryFile(mcpName, dir);
  return file ? parseRetiredOperations(file.raw, mcpName, file.filePath) : [];
}

/** The pinned dropdown defaults of one product. An absent file, or no `defaults`, means none. */
export async function loadPinnedDefaults(
  mcpName: string,
  dir: string = RETIRED_OPERATIONS_DIR,
): Promise<N8nPinnedDefault[]> {
  const file = await readRegistryFile(mcpName, dir);
  return file ? parsePinnedDefaults(file.raw, mcpName, file.filePath) : [];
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

/** The option one Resource or Operation dropdown of a node preselects. */
export interface DropdownDefault {
  dropdown: 'resource' | 'operation';
  /** Resource an Operation dropdown belongs to. Absent on the Resource dropdown and on a flat node. */
  resource?: string;
  /** Node versions the dropdown is shown on. Absent: every version the node declares. */
  versions?: number[];
  value: string;
}

/**
 * What a released `<Class>.node.ts` offers: its operation values, its node versions
 * and what each of its dropdowns preselects.
 */
export interface ReleasedNodeFacts {
  operations: string[];
  versions: number[];
  defaults: DropdownDefault[];
}

// The three lines every Resource and Operation dropdown of node.ts.hbs opens with.
const DROPDOWN_HEAD = /^ {8}displayName: '(?:Resource|Operation)',\n {8}name: '(resource|operation)',\n {8}type: 'options',\n/gm;
const OPTIONS_LINE = '        options: [\n';

/** The dropdowns of a generated node source, or null when one of them cannot be read. */
function readDropdownDefaults(source: string): DropdownDefault[] | null {
  const defaults: DropdownDefault[] = [];
  for (const head of source.matchAll(DROPDOWN_HEAD)) {
    const rest = source.slice(head.index + head[0].length);
    // Up to `options: [` come the dropdown's own displayOptions; its default is the
    // first `default:` at the dropdown's indentation (option entries sit deeper).
    const optionsAt = rest.startsWith(OPTIONS_LINE) ? 0 : rest.indexOf(`\n${OPTIONS_LINE}`);
    const own = /^ {8}default: '([^']*)',$/m.exec(rest);
    if (optionsAt === -1 || !own || own.index < optionsAt) return null;
    const scope = rest.slice(0, optionsAt);
    const versions = /'@version': \[([\d, ]+)\]/.exec(scope);
    const resource = /resource: \['([^']+)'\]/.exec(scope);
    defaults.push({
      dropdown: head[1] as 'resource' | 'operation',
      ...(resource ? { resource: resource[1]! } : {}),
      ...(versions ? { versions: versions[1]!.split(',').map((v) => Number(v.trim())) } : {}),
      value: own[1]!,
    });
  }
  return defaults.length === 0 ? null : defaults;
}

/**
 * Reads the operations, versions and dropdown defaults out of a generated node source.
 * Returns null when the text is not a node this adapter generated (no OPERATION_META
 * table, no version, no readable dropdown).
 */
export function readReleasedNodeFacts(source: string): ReleasedNodeFacts | null {
  const table = /const OPERATION_META:[^=]*= \{\n([\s\S]*?)\n\};/.exec(source);
  const version = /^ {4}version: (\[[\d, ]+\]|\d+),/m.exec(source);
  const defaults = readDropdownDefaults(source);
  if (!table || !version || !defaults) return null;
  const operations = [...table[1]!.matchAll(/^ {2}'([a-z][a-z0-9_]*)': \{ method/gm)].map((m) => m[1]!);
  const versions = (JSON.parse(version[1]!.startsWith('[') ? version[1]! : `[${version[1]!}]`) as number[]).slice();
  return { operations, versions, defaults };
}

/**
 * What the node about to be released would take away from the one last released:
 * operations it no longer carries on any version, and node versions it no longer
 * declares. Both lists empty means every saved workflow keeps what it had.
 */
export function droppedFromReleasedNode(
  released: Pick<ReleasedNodeFacts, 'operations' | 'versions'>,
  next: { operations: readonly string[]; retired: readonly N8nRetiredOperation[] | undefined },
): { operations: string[]; versions: number[] } {
  const offered = new Set([...next.operations, ...(next.retired ?? []).map((r) => r.operation.name)]);
  const declared = new Set(nodeVersions(next.retired));
  return {
    operations: released.operations.filter((name) => !offered.has(name)),
    versions: released.versions.filter((v) => !declared.has(v)),
  };
}

// --- Guard: a release may not change what a released node version preselects ---------

/** One dropdown of the node about to be released, on the versions it is shown on. */
export interface NextDropdownDefault extends DropdownDefault {
  versions: number[];
  /** The value comes from the registry's `defaults`, not from the option order. */
  pinned: boolean;
  /** The released value its pin declares it takes the place of, if any. */
  replaces?: string;
}

export interface MovedDefault {
  dropdown: 'resource' | 'operation';
  resource?: string;
  version: number;
  released: string;
  next: string;
}

/**
 * Dropdowns that would preselect another option, on a node version already released,
 * than the released node does. The one change that is not reported is the one the
 * registry spells out: a pin whose `replaces` is exactly the released value. Editing a
 * pin is not enough — the next build would find the released default moved and no
 * `replaces` naming it. A dropdown the new node no longer has on that version is not
 * reported here either — its operations are, by droppedFromReleasedNode.
 */
export function movedDefaults(
  released: Pick<ReleasedNodeFacts, 'versions' | 'defaults'>,
  next: readonly NextDropdownDefault[],
): MovedDefault[] {
  const moved: MovedDefault[] = [];
  for (const was of released.defaults) {
    for (const version of was.versions ?? released.versions) {
      const now = next.find(
        (d) => d.dropdown === was.dropdown && d.resource === was.resource && d.versions.includes(version),
      );
      if (!now || now.value === was.value || now.replaces === was.value) continue;
      moved.push({
        dropdown: was.dropdown,
        ...(was.resource ? { resource: was.resource } : {}),
        version,
        released: was.value,
        next: now.value,
      });
    }
  }
  return moved;
}
