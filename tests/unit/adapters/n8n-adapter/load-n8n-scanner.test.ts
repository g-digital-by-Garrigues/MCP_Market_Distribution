import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeN8nScanner,
  loadN8nScanner,
  NO_RULE,
  tallyLintResult,
} from '../../../../src/adapters/n8n-adapter/load-n8n-scanner.js';
import { SOURCE_FILE_PATTERNS_FALLBACK } from '../../../../src/adapters/n8n-adapter/scanner-source-file-patterns.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

describe("loading n8n's scanner", () => {
  it('loads the installed scanner and says which version and which rules it is', async () => {
    const scanner = await loadN8nScanner();
    expect(scanner.version).toMatch(/^\d+\.\d+\.\d+/);
    // Read from the rules package itself, whose `exports` map hides its manifest.
    expect(scanner.rulesVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(typeof scanner.lintDirectory).toBe('function');
    expect(typeof scanner.buildScanConfig).toBe('function');
  });

  it("lints the file set n8n's reviewers lint, not the scanner's broader default", async () => {
    const scanner = await loadN8nScanner();
    // Today the scanner exports the patterns itself; the literal is what stands in for
    // them on a version that does not. If the two ever differ, the fallback is stale.
    expect([...scanner.sourceFilePatterns]).toEqual([...SOURCE_FILE_PATTERNS_FALLBACK]);
  });

  it('names the rules in the evidence a gate prints', () => {
    expect(describeN8nScanner({ version: '1.5.1', rulesVersion: '1.5.1' })).toBe('n8n rules 1.5.1');
    // Never an empty claim: with the rules unreadable, the scanner's version is named.
    expect(describeN8nScanner({ version: '1.5.1', rulesVersion: null })).toBe('n8n scanner 1.5.1');
  });

  it('builds a config that carries the rule that the stale lockfile lacked', async () => {
    const scanner = await loadN8nScanner();
    const config = (await scanner.buildScanConfig()) as Array<{ rules?: Record<string, unknown> }>;
    const rules = new Set(config.flatMap((block) => Object.keys(block.rules ?? {})));
    expect(rules.has('@n8n/community-nodes/no-hardcoded-secrets')).toBe(true);
  });
});

describe('reading what a failed scan found', () => {
  const STYLISH = [
    '',
    '/tmp/node/nodes/X/X.node.ts',
    '   570:7  warning  Optional JSON fields can hide configuration. Use typed parameters instead  @n8n/community-nodes/open-ended-node-fields',
    '  3470:1  error    Unexpected console statement                                               no-console',
    "    12:3  error    The icon must be an SVG                                                    n8n-nodes-base/node-class-description-icon-not-svg",
    '',
    '✖ 3 problems (2 errors, 1 warning)',
    '',
  ].join('\n');

  it('counts an error from a rule WITHOUT a plugin prefix', () => {
    // The defect this function replaces: the gate recognised a rule id only in the
    // form `plugin/rule`, so `no-console` — which n8n's scan sets to `error` — was not
    // seen, the list of blocking findings came out empty, and a node n8n's tool
    // rejects was reported clean.
    const tally = tallyLintResult({ details: STYLISH });
    expect(tally.errors).toEqual(['no-console', 'n8n-nodes-base/node-class-description-icon-not-svg']);
    expect(tally.warnings).toEqual(['@n8n/community-nodes/open-ended-node-fields']);
  });

  it("prefers the scanner's own structured errors, and still reads the warnings from the text", () => {
    const tally = tallyLintResult({
      details: STYLISH,
      findings: [
        { file: 'nodes/X/X.node.ts', line: 3470, column: 1, rule: 'no-console', message: 'Unexpected console statement' },
        { file: 'nodes/X/X.node.ts', line: 12, column: 3, rule: 'n8n-nodes-base/node-class-description-icon-not-svg', message: '…' },
      ],
    });
    expect(tally.errors).toEqual(['no-console', 'n8n-nodes-base/node-class-description-icon-not-svg']);
    expect(tally.warnings).toHaveLength(1);
  });

  it('counts an error ESLint raises itself, which names no rule', () => {
    expect(tallyLintResult({ findings: [{ rule: null, message: 'Parsing error: Unexpected token' }] }).errors).toEqual([NO_RULE]);
    expect(tallyLintResult({ details: '/tmp/x.js\n  1:1  error  Parsing error: Unexpected token\n' }).errors).toEqual([NO_RULE]);
  });

  it('finds nothing in a failed scan that carries no finding — which a caller must treat as a failure', () => {
    // What the scanner returns when it catches its own crash: passed:false, a message,
    // no details, no findings.
    expect(tallyLintResult({})).toEqual({ errors: [], warnings: [] });
  });

  it('does not mistake the summary line for a finding', () => {
    expect(tallyLintResult({ details: '✖ 3 problems (2 errors, 1 warning)\n' })).toEqual({ errors: [], warnings: [] });
  });
});

describe('which scanner the pipeline installs', () => {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const specifier =
    manifest.devDependencies?.['@n8n/scan-community-package'] ??
    manifest.dependencies?.['@n8n/scan-community-package'];

  it("follows n8n's `stable` tag — not `latest`, which n8n now points at its beta", () => {
    // docs/n8n-adapter-contract.md → "Which scanner version the official_linter gate
    // runs". An exact version here would be a pin that nobody refreshes; `latest`
    // would hand the gate n8n's beta rules.
    expect(specifier).toBe('stable');
  });

  it('has a lockfile that resolved the scanner to a 1.x or later', () => {
    // The lockfile is what CI installs (`--frozen-lockfile`), so the specifier alone
    // proves nothing: it said `latest` for five months while this resolved 0.27.1.
    const lock = readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
    const resolved = /'@n8n\/scan-community-package':\s*\n\s*specifier: \S+\s*\n\s*version: (\d+)\.(\d+)\.(\d+)/.exec(lock);
    expect(resolved).not.toBeNull();
    expect(Number(resolved![1])).toBeGreaterThanOrEqual(1);
  });
});
