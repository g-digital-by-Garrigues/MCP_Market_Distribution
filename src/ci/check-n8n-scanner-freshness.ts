import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Is the n8n scanner this pipeline installs the one n8n ships today?
//
// `package.json` asks for a dist-tag (`stable`), but CI installs what `pnpm-lock.yaml`
// resolved, and nothing refreshes that by itself: Dependabot is told to leave the
// scanner alone, because a new version has to be re-measured before it lands. So the
// lockfile sat on 0.27.1 from July to December 2026 while n8n moved to 1.5.1, and the
// `official_linter` gate passed a node that n8n's current rules fail.
//
// This is the alarm that was missing. It does not refresh anything — it says, once a
// week, when the locked version has fallen behind the tag it is supposed to follow,
// and how to refresh it. See docs/n8n-adapter-contract.md → "Which scanner version
// the official_linter gate runs".

export const SCANNER_PACKAGE = '@n8n/scan-community-package';

export type FreshnessVerdict =
  /** The lockfile holds exactly what the tag points at. */
  | { status: 'fresh'; locked: string; tag: string; published: string }
  /** The tag has moved on; the gate is running older rules than n8n ships. */
  | { status: 'stale'; locked: string; tag: string; published: string }
  /** Cannot tell — and a check that cannot check does not pass (FR59). */
  | { status: 'unknown'; reason: string };

export interface FreshnessInput {
  /** `package.json`'s specifier for the scanner. */
  specifier: string | undefined;
  /** The version `pnpm-lock.yaml` resolved it to. */
  locked: string | undefined;
  /** The scanner's dist-tags on npm. */
  distTags: Readonly<Record<string, string>> | undefined;
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+].*)?$/;

export function assessScannerFreshness(input: FreshnessInput): FreshnessVerdict {
  const { specifier, locked, distTags } = input;
  if (!specifier) {
    return { status: 'unknown', reason: `package.json does not declare ${SCANNER_PACKAGE}.` };
  }
  if (/^[\^~>=<\d]/.test(specifier)) {
    return {
      status: 'unknown',
      reason: `package.json pins ${SCANNER_PACKAGE} to "${specifier}" instead of following a dist-tag, so there is no tag to compare the lockfile with. The contract says it follows \`stable\`.`,
    };
  }
  if (!locked || !SEMVER.test(locked)) {
    return {
      status: 'unknown',
      reason: `Could not read the version pnpm-lock.yaml resolved ${SCANNER_PACKAGE} to.`,
    };
  }
  const published = distTags?.[specifier];
  if (!published) {
    return {
      status: 'unknown',
      reason: `npm does not list a "${specifier}" dist-tag for ${SCANNER_PACKAGE} (tags: ${Object.keys(distTags ?? {}).join(', ') || 'none read'}).`,
    };
  }
  return published === locked
    ? { status: 'fresh', locked, tag: specifier, published }
    : { status: 'stale', locked, tag: specifier, published };
}

export function readSpecifier(packageJsonText: string): string | undefined {
  const manifest = JSON.parse(packageJsonText) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  return manifest.devDependencies?.[SCANNER_PACKAGE] ?? manifest.dependencies?.[SCANNER_PACKAGE];
}

/** The importer entry: `'<pkg>':\n  specifier: <s>\n  version: <v>(peers…)`. */
export function readLockedVersion(lockfileText: string): string | undefined {
  const escaped = SCANNER_PACKAGE.replace(/[/@-]/g, '\\$&');
  const match = new RegExp(
    `'${escaped}':\\s*\\n\\s*specifier: \\S+\\s*\\n\\s*version: ([^\\s(]+)`,
  ).exec(lockfileText);
  return match?.[1];
}

export function describeVerdict(verdict: FreshnessVerdict): string {
  switch (verdict.status) {
    case 'fresh':
      return `${SCANNER_PACKAGE}: the lockfile holds ${verdict.locked}, which is what n8n's "${verdict.tag}" tag points at.`;
    case 'stale':
      return [
        `${SCANNER_PACKAGE}: the lockfile holds ${verdict.locked}, but n8n's "${verdict.tag}" tag is now ${verdict.published}.`,
        `The official_linter gate is running older rules than the ones n8n reviews with.`,
        `Refresh it in its own PR (docs/n8n-adapter-contract.md → "Which scanner version the official_linter gate runs"):`,
        `  pnpm remove ${SCANNER_PACKAGE} && put "${SCANNER_PACKAGE}": "${verdict.tag}" back in package.json && pnpm install`,
        `then run the tests (the known-bad tree is one of them) and re-measure the three nodes.`,
      ].join('\n');
    case 'unknown':
      return `${SCANNER_PACKAGE}: could not tell whether the locked scanner is current. ${verdict.reason}`;
  }
}

async function fetchDistTags(): Promise<Record<string, string>> {
  const url = `https://registry.npmjs.org/-/package/${SCANNER_PACKAGE.replace('/', '%2f')}/dist-tags`;
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${url}`);
  return (await response.json()) as Record<string, string>;
}

async function main(): Promise<void> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  let verdict: FreshnessVerdict;
  try {
    verdict = assessScannerFreshness({
      specifier: readSpecifier(readFileSync(path.join(root, 'package.json'), 'utf8')),
      locked: readLockedVersion(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8')),
      distTags: await fetchDistTags(),
    });
  } catch (err) {
    verdict = { status: 'unknown', reason: (err as Error).message };
  }
  process.stdout.write(`${JSON.stringify(verdict)}\n`);
  process.stderr.write(`${describeVerdict(verdict)}\n`);
  process.exit(verdict.status === 'fresh' ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
