import { promises as fs } from 'node:fs';
import path from 'node:path';
import { loadN8nScanner, type N8nScanner } from './load-n8n-scanner.js';

// Story 15.3 (Epic 15, FR60): bring generated copy in line with n8n's presentation
// rules before the linter gate ever sees it.
//
// Most of the violations that got v1.5.0 rejected are text, not logic: action labels
// in Title Case, descriptions ending in a period, "Id" where n8n writes "ID", option
// lists out of alphabetical order. ~120 of them across the three products. They
// originate in the generator's tool descriptions and display names, but they are n8n
// PRESENTATION, not MCP semantics — and a round-trip to the generator for a trailing
// period costs two days. So the pipeline owns them, next to the brand/label casing it
// already owns.
//
// Rather than hand-rolling heuristics that approximate n8n's rules, this runs n8n's
// OWN ESLint config (the exact rule set the Creator Portal reviews against) in --fix
// mode. Their autofixers are the definition of correct here; a reimplementation would
// drift from it the moment they change a rule.
//
// What --fix cannot repair (e.g. node-param-description-boolean-without-whether, which
// needs a human sentence) is deliberately left alone: the gate reports it and it gets
// fixed at its source. This module never silences a rule.

export interface NormalizeResult {
  /** Files ESLint rewrote. */
  filesFixed: string[];
  /** Violations still present after fixing (rule ids, deduped). */
  remainingRuleIds: string[];
  /** Set when normalization could not run at all. */
  skippedReason?: string;
}

/**
 * Apply the n8n scanner's own autofixes to a generated node tree, in place.
 *
 * Deliberately non-fatal: if the scanner cannot be loaded, normalization is skipped
 * and the reason is returned. This is NOT a fail-open hole — nothing is approved
 * here. The `official_linter` gate (FR59) still runs afterwards and fails closed,
 * so an un-normalized tree is caught there rather than silently shipped.
 */
export async function normalizeGeneratedNode(nodeDir: string): Promise<NormalizeResult> {
  let scanner: N8nScanner;
  try {
    scanner = await loadN8nScanner();
  } catch (err) {
    return {
      filesFixed: [],
      remainingRuleIds: [],
      skippedReason: `@n8n/scan-community-package unavailable: ${(err as Error).message}`,
    };
  }
  const { buildScanConfig, sourceFilePatterns } = scanner;

  const { ESLint } = (await import('eslint')) as typeof import('eslint');
  // ESLint rejects a relative cwd outright, and the pipeline passes repo-relative
  // paths.
  const absNodeDir = path.resolve(nodeDir);
  const eslint = new ESLint({
    cwd: absNodeDir,
    fix: true,
    allowInlineConfig: false,
    overrideConfigFile: true,
    overrideConfig: (await buildScanConfig()) as never,
  });

  // Same file set the reviewers lint (package.json + nodes/ + credentials/).
  const results = await eslint.lintFiles([...sourceFilePatterns]);
  await ESLint.outputFixes(results);

  const filesFixed: string[] = [];
  const remaining = new Set<string>();
  for (const r of results) {
    if (r.output !== undefined) filesFixed.push(path.relative(absNodeDir, r.filePath));
    for (const m of r.messages) {
      if (m.ruleId) remaining.add(m.ruleId);
    }
  }
  filesFixed.sort((a, b) => a.localeCompare(b));
  return { filesFixed, remainingRuleIds: [...remaining].sort() };
}

/**
 * n8n writes "ID", never "Id"/"id" (node-param-description-miscased-id).
 *
 * The rule ships an autofixer, but it cannot be relied on: ESLint aborts a file's
 * fix pass with "Circular fixes detected" when two of n8n's own rules disagree, and
 * whatever was not yet applied stays broken — which is exactly how three of these
 * survived --fix. Normalizing here is deterministic and idempotent.
 *
 * `\b` keeps camelCase identifiers safe: in `caseFileId` the "Id" is preceded by a
 * word character, so there is no boundary and it is left alone. Standalone prose
 * ("reuse that id") and backticked field references (`` `id` ``) do match — and the
 * latter is correct, because the n8n form labels that field "ID".
 *
 * The plural too: n8n's rule is `/\b(i|I)d(s?)\b/`, so "ids"/"Ids" fail it exactly as
 * "id" does, and its autofixer rewrites only the FIRST match per pass. Leaving plurals
 * to --fix is how GoCertius 2.1.0's `dossier_evidence_link` ("Every id in `ids` …;
 * already-linked ids are skipped") hit "Circular fixes detected" and left one "ids"
 * behind, failing the official_linter gate. "IDs" matches the field label n8n renders
 * for `ids` (DISPLAY_ABBREVS in json-schema-to-properties.ts).
 */
export function normalizeIdCasing(text: string): string {
  return text.replace(/\b[Ii]d(s?)\b/g, (_match, plural: string) => `ID${plural}`);
}

// Verbs that open an instruction ("Convert non-PDF to PDF"), so that "Whether to " can
// go in front. A verb missing here is harmless: the text is kept whole after a neutral
// opening. A word that is not a verb must not be added.
const IMPERATIVE_OPENING =
  /^(?:also\s+)?(?:activate|allow|apply|attach|challenge|convert|create|delete|deliver|embed|exclude|force|generate|hide|include|keep|mark|notify|overwrite|remove|replace|require|return|send|show|skip|use|wait)\s+(?![`"']?(?:true|false)\b)/i;

/**
 * n8n requires a boolean parameter's description to start with "Whether" — an
 * autofixer cannot write that sentence, so the wording is derived here from the
 * description the generator supplied. Applied to the spec before rendering.
 *
 * Only a text that opens with an instruction takes "Whether to" in front. Anything else
 * ("Optional. true embeds…", "Send `false` to keep…") is kept as written after a neutral
 * opening: gluing "Whether to" to it published sentences such as "Whether to optional" and,
 * for `autosend`, one that hid which value sends the notification.
 */
export function whetherizeBooleanDescription(description: string | undefined): string {
  const text = (description ?? '').trim();
  const neutral = 'Whether to enable this option';
  if (text.length === 0) return neutral;
  if (/^whether\b/i.test(text)) return text;
  // "Set to true to convert the document" → "Whether to convert the document"
  const body = text.replace(/^(?:set (?:to )?true to |(?:if|when) true, |enables? )/i, '').trim();
  const setTo = /^set (?:to )?true to \S/i.test(text);
  if (setTo || IMPERATIVE_OPENING.test(body)) {
    return `Whether to ${body.charAt(0).toLowerCase()}${body.slice(1)}`;
  }
  return `${neutral}. ${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** Read a JSON file, apply a transform, write it back only if it changed. */
export async function rewriteJsonIfChanged(
  filePath: string,
  transform: (data: Record<string, unknown>) => Record<string, unknown>,
): Promise<boolean> {
  const raw = await fs.readFile(filePath, 'utf8');
  const before = JSON.parse(raw) as Record<string, unknown>;
  const after = transform(structuredClone(before));
  const next = `${JSON.stringify(after, null, 2)}\n`;
  if (next === raw) return false;
  await fs.writeFile(filePath, next, 'utf8');
  return true;
}
