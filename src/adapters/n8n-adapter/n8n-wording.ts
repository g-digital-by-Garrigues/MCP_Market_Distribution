import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { N8nOperationSpec } from './types.js';

// n8n wording: the few places where a text authored for the MCP server cannot be
// shown to an n8n user as it is.
//
// The rule of the house is that the pipeline carries authored text and does not write
// it (FR62). This is a bounded exception, decided by Hugo on 2026-12-03: the n8n
// connector must not present itself as a by-product of an MCP server, so a text that
// names "the MCP", "this MCP server" or one of its environment variables is reworded
// for n8n. Names of fields the node really has are never touched — there the text has
// to say exactly what the user sees.
//
// It is deliberately NOT a search-and-replace over everything. Each entry names one
// text and the fragment it replaces, and the build FAILS when the fragment is no
// longer there: generation rewrote the text, and someone has to read the new one
// before deciding what n8n shows. A rule that kept "cleaning" silently is the
// AI-refine that rewrote published copy in Epic 18.
//
// The same goes for a text that sends the reader to a tool the node does not have. The
// server has tools that are no operation of the node — the ones that chain several
// calls or read a local file, and the ones left out on purpose — and its descriptions
// recommend them ("Prefer evidence_create_sealed…", "userId (from session_info)"). In
// n8n that is a dead end, so the build fails on it too (`absentToolMentions`) and the
// sentence is reworded here.
//
// templates/n8n-adapter/wording/<mcp>.json:
//   description          the node's one-line description (n8n panel, npm)
//   operations.<name>    an operation's description; one entry, or a list of them
//                        applied in order when a description needs several fragments
// Each: { find, replace } replaces that fragment; with `whole: true` the fragment is
// only the anchor and `replace` becomes the whole text — for a description that is
// about the MCP server from end to end. An empty `replace` removes the fragment.
//   property             rewords the description of that field of the operation
//                        instead of the operation's own
//   absent               the server tools this rewording exists for, because the node
//                        does not have them. The build FAILS the day one of them is an
//                        operation of the node: the reason is gone, and the original
//                        sentence is the right one again.
//   absent_property      the same for inputs of this operation that the node leaves
//                        out (PRODUCT_SERVER_ONLY_INPUTS in build-node-spec.ts): the
//                        build FAILS the day the operation has a field of that name.

const WORDING_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'templates',
  'n8n-adapter',
  'wording',
);

const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;

const entrySchema = z
  .object({
    find: z.string().min(1),
    replace: z.string(),
    whole: z.boolean().optional(),
    property: z.string().min(1).optional(),
    absent: z.array(z.string().regex(TOOL_NAME_RE)).min(1).optional(),
    absent_property: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)).min(1).optional(),
  })
  .strict()
  .refine((e) => !e.whole || e.replace.length > 0, {
    message: 'a `whole` entry replaces the whole text: `replace` cannot be empty',
  });

const wordingSchema = z
  .object({
    schema_version: z.literal(1),
    mcp_name: z.string().min(1),
    description: entrySchema.optional(),
    operations: z.record(z.string().regex(TOOL_NAME_RE), z.union([entrySchema, z.array(entrySchema).min(1)])).optional(),
  })
  .strict();

export type N8nWording = z.infer<typeof wordingSchema>;
type WordingEntry = z.infer<typeof entrySchema>;

export class N8nWordingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'N8nWordingError';
  }
}

/** The product's n8n wording, or null when it has none. */
export async function loadN8nWording(mcpName: string, dir: string = WORDING_DIR): Promise<N8nWording | null> {
  const filePath = path.join(dir, `${mcpName}.json`);
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = wordingSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new N8nWordingError(`${filePath} is not a valid n8n wording file: ${detail}`);
  }
  if (parsed.data.mcp_name !== mcpName) {
    throw new N8nWordingError(`${filePath} declares mcp_name '${parsed.data.mcp_name}' but was loaded for '${mcpName}'.`);
  }
  return parsed.data;
}

function reword(text: string, entry: WordingEntry, what: string, mcpName: string): string {
  if (!text.includes(entry.find)) {
    throw new N8nWordingError(
      `The n8n wording for ${what} no longer applies: its text does not contain ${JSON.stringify(entry.find)}. ` +
        `The text was rewritten upstream. Read the new one and update or remove the entry in templates/n8n-adapter/wording/${mcpName}.json. Current text: ${JSON.stringify(text)}`,
    );
  }
  return entry.whole ? entry.replace : text.replace(entry.find, entry.replace);
}

/** Applies the wording to the node description and to the operations, in place. */
export function applyN8nWording(
  wording: N8nWording | null,
  target: { mcpName: string; description: string; operations: N8nOperationSpec[] },
): string {
  if (!wording) return target.description;
  const file = `templates/n8n-adapter/wording/${target.mcpName}.json`;
  const nodeOperations = new Set(target.operations.map((o) => o.name));
  for (const [name, entries] of Object.entries(wording.operations ?? {})) {
    const op = target.operations.find((o) => o.name === name);
    if (!op) {
      throw new N8nWordingError(`${file} rewords operation '${name}', which the node no longer has. Remove the entry.`);
    }
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const back = (entry.absent ?? []).filter((tool) => nodeOperations.has(tool));
      if (back.length > 0) {
        throw new N8nWordingError(
          `${file} rewords operation '${name}' because the node has no ${back.map((t) => `'${t}'`).join(', ')} — and now it does. ` +
            `The sentence it replaced (${JSON.stringify(entry.find)}) is right again: remove the entry, or rewrite it for what the node offers now.`,
        );
      }
      const fields = [...op.properties, ...(op.additionalFields ?? [])];
      const fieldsBack = (entry.absent_property ?? []).filter((input) => fields.some((f) => f.name === input));
      if (fieldsBack.length > 0) {
        throw new N8nWordingError(
          `${file} rewords operation '${name}' because it has no field ${fieldsBack.map((f) => `'${f}'`).join(', ')} — and now it does. ` +
            `The sentence it replaced (${JSON.stringify(entry.find)}) is right again: remove the entry, or rewrite it for what the node offers now.`,
        );
      }
      if (entry.property === undefined) {
        op.description = reword(op.description, entry, `operation '${name}'`, target.mcpName);
        continue;
      }
      const field = fields.find((f) => f.name === entry.property);
      if (!field) {
        throw new N8nWordingError(
          `${file} rewords the field '${entry.property}' of operation '${name}', which the operation no longer has. Remove the entry.`,
        );
      }
      field.description = reword(
        field.description ?? '',
        entry,
        `the field '${entry.property}' of operation '${name}'`,
        target.mcpName,
      );
    }
  }
  return wording.description
    ? reword(target.description, wording.description, 'the node description', target.mcpName)
    : target.description;
}

/** A text of the node that names a server tool the node does not have. */
export interface AbsentToolMention {
  operation: string;
  /** The field whose description names it; absent when it is the operation's own. */
  property?: string;
  tool: string;
}

/**
 * Every place where the node sends its reader to a tool it does not have: the
 * descriptions of its operations and of their fields, searched for the names in
 * `absentTools` as whole identifiers (so `evidence_upload` is not found inside
 * `evidence_upload_url_create`).
 */
export function absentToolMentions(
  operations: readonly N8nOperationSpec[],
  absentTools: Iterable<string>,
): AbsentToolMention[] {
  const names = [...absentTools].filter((n) => TOOL_NAME_RE.test(n));
  if (names.length === 0) return [];
  const named = (text: string | undefined): string[] =>
    text === undefined ? [] : names.filter((n) => new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`).test(text));
  const mentions: AbsentToolMention[] = [];
  for (const op of operations) {
    for (const tool of named(op.description)) mentions.push({ operation: op.name, tool });
    for (const field of [...op.properties, ...(op.additionalFields ?? [])]) {
      const texts = [field.description, ...(field.options ?? []).map((o) => o.description)];
      for (const tool of new Set(texts.flatMap(named))) mentions.push({ operation: op.name, property: field.name, tool });
    }
  }
  return mentions;
}

/** A text of the node that names an input the node leaves out. */
export interface AbsentInputMention {
  operation: string;
  /** The field whose description names it; absent when it is the operation's own. */
  property?: string;
  input: string;
}

/**
 * Every place where the node still offers an input it leaves out: the descriptions of
 * its operations and of their fields, searched for the names in `absentInputs` as whole
 * identifiers. An operation that has a field of that name is not searched for it — an
 * input name is only unique within its operation.
 *
 * A name that is also a plain word (`file`) counts only written as code, in backticks,
 * which is how generation's descriptions name an input: "UUID of the case file" offers
 * nothing. A name no sentence has by chance (`fileUrl`) counts either way.
 */
export function absentInputMentions(
  operations: readonly N8nOperationSpec[],
  absentInputs: Iterable<string>,
): AbsentInputMention[] {
  const names = [...absentInputs].filter((n) => /^[A-Za-z][A-Za-z0-9_]*$/.test(n));
  const mentions: AbsentInputMention[] = [];
  for (const op of operations) {
    const fields = [...op.properties, ...(op.additionalFields ?? [])];
    const searched = names.filter((n) => !fields.some((f) => f.name === n));
    const named = (text: string | undefined): string[] =>
      text === undefined ? [] : searched.filter((n) => inputNameRe(n).test(text));
    for (const input of named(op.description)) mentions.push({ operation: op.name, input });
    for (const field of fields) {
      const texts = [field.description, ...(field.options ?? []).map((o) => o.description)];
      for (const input of new Set(texts.flatMap(named))) mentions.push({ operation: op.name, property: field.name, input });
    }
  }
  return mentions;
}

function inputNameRe(name: string): RegExp {
  return /^[a-z]+$/.test(name)
    ? new RegExp(`\`${name}\``)
    : new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
}
