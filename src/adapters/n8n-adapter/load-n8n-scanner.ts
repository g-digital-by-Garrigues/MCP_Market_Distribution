import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { SOURCE_FILE_PATTERNS_FALLBACK } from './scanner-source-file-patterns.js';

// The one place that knows how `@n8n/scan-community-package` is laid out.
//
// The package is n8n's review tool, not a library: it has no `exports` map and no
// stable API, and it has changed shape under us twice. Both consumers — the
// `official_linter` gate and the node normaliser — used to import its entry point
// themselves, by a path that stopped existing in 1.x. Keeping the knowledge here
// means the next change of shape is one edit, and that the two can never disagree
// about which scanner they loaded.
//
// | scanner | entry point           | lints a directory with         |
// |---------|-----------------------|--------------------------------|
// | 0.x     | `scanner/scanner.mjs` | `analyzePackage(dir, patterns?)` |
// | 1.x     | `dist/scanner.js`     | `lintDirectory(dir, patterns?)`  |
//
// `SOURCE_FILE_PATTERNS` exists from 0.29.x; below that the fallback literal stands
// in for it (see its own docs).

/** What one lint pass over a directory reports. */
export interface N8nLintResult {
  passed: boolean;
  message?: string;
  /** ESLint's `stylish` output — errors and warnings — present only on a failed pass. */
  details?: string;
}

export interface N8nScanner {
  /** Version of `@n8n/scan-community-package` that was loaded. */
  version: string;
  /** Version of the rules it lints with (`@n8n/eslint-plugin-community-nodes`), when it can be read. */
  rulesVersion: string | null;
  /** The file set n8n's reviewers lint: `package.json` plus the node and credential sources. */
  sourceFilePatterns: readonly string[];
  /** n8n's own flat ESLint config — what their autofixers run under. */
  buildScanConfig: () => Promise<unknown>;
  /** Lint `dir` (an absolute path) with n8n's config. */
  lintDirectory: (dir: string, filePatterns: readonly string[]) => Promise<N8nLintResult>;
}

type LintFn = (dir: string, filePatterns?: readonly string[]) => Promise<N8nLintResult>;

interface ScannerModule {
  buildScanConfig?: () => Promise<unknown>;
  SOURCE_FILE_PATTERNS?: readonly string[];
  /** 1.x */
  lintDirectory?: LintFn;
  /** 0.x */
  analyzePackage?: LintFn;
}

const PACKAGE = '@n8n/scan-community-package';
const RULES_PACKAGE = '@n8n/eslint-plugin-community-nodes';

/** Newest layout first: it is the one the lockfile resolves today. */
const ENTRY_POINTS = [`${PACKAGE}/dist/scanner.js`, `${PACKAGE}/scanner/scanner.mjs`] as const;

/**
 * Read a package's version from its manifest.
 *
 * Not `require.resolve('<pkg>/package.json')`: a package with an `exports` map that
 * leaves its manifest out (n8n's rules package does) refuses that path. Resolving the
 * entry point and walking up to the manifest that carries the package's own name
 * works for both.
 */
function readVersion(requireFrom: NodeRequire, packageName: string): string | null {
  let dir: string;
  try {
    dir = path.dirname(requireFrom.resolve(`${packageName}/package.json`));
  } catch {
    try {
      dir = path.dirname(requireFrom.resolve(packageName));
    } catch {
      return null;
    }
  }
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (manifest.name === packageName) {
        return typeof manifest.version === 'string' ? manifest.version : null;
      }
    } catch {
      // No manifest at this level, or not JSON: keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readVersions(): { version: string; rulesVersion: string | null } {
  const requireHere = createRequire(import.meta.url);
  const version = readVersion(requireHere, PACKAGE) ?? 'unknown';
  let rulesVersion: string | null = null;
  try {
    // The rules are the scanner's dependency, not ours: resolve them from where the
    // scanner lives, or pnpm's strict layout does not find them.
    const requireFromScanner = createRequire(requireHere.resolve(`${PACKAGE}/package.json`));
    rulesVersion = readVersion(requireFromScanner, RULES_PACKAGE);
  } catch {
    rulesVersion = null;
  }
  return { version, rulesVersion };
}

/**
 * Load n8n's scanner, whichever layout the installed version has.
 *
 * Throws when it cannot — and says which entry points it tried. Callers decide what
 * that means: the gate fails closed on it (FR59), the normaliser skips.
 */
export async function loadN8nScanner(): Promise<N8nScanner> {
  const failures: string[] = [];
  for (const entry of ENTRY_POINTS) {
    let mod: ScannerModule;
    try {
      mod = (await import(entry)) as ScannerModule;
    } catch (err) {
      failures.push(`${entry}: ${(err as Error).message.split('\n')[0]}`);
      continue;
    }
    const lint = mod.lintDirectory ?? mod.analyzePackage;
    if (typeof lint !== 'function' || typeof mod.buildScanConfig !== 'function') {
      failures.push(
        `${entry}: loaded, but it exports neither \`lintDirectory\` nor \`analyzePackage\` together with \`buildScanConfig\` (has: ${Object.keys(mod).join(', ') || 'nothing'})`,
      );
      continue;
    }
    return {
      ...readVersions(),
      sourceFilePatterns: mod.SOURCE_FILE_PATTERNS ?? SOURCE_FILE_PATTERNS_FALLBACK,
      buildScanConfig: mod.buildScanConfig,
      lintDirectory: (dir, filePatterns) => lint(dir, [...filePatterns]),
    };
  }
  throw new Error(
    `${PACKAGE} could not be loaded in any layout this pipeline knows. Tried:\n  ${failures.join('\n  ')}`,
  );
}

/** How the gate names what it linted with, e.g. `n8n rules 1.5.1`. */
export function describeN8nScanner(scanner: Pick<N8nScanner, 'version' | 'rulesVersion'>): string {
  return scanner.rulesVersion
    ? `n8n rules ${scanner.rulesVersion}`
    : `n8n scanner ${scanner.version}`;
}
