import { describe, expect, it, vi } from 'vitest';
import type { N8nLintResult, N8nScanner } from '../../../src/adapters/n8n-adapter/load-n8n-scanner.js';
import {
  runTrackBLayer2,
  type ExecFn,
} from '../../../src/gates/run-track-b-layer-2.js';

function fakeExec(responses: Array<{ exitCode: number; stdout?: string; stderr?: string }>): {
  exec: ExecFn;
  calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }>;
} {
  const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
  let i = 0;
  const exec: ExecFn = async (cmd, args, options) => {
    calls.push({ cmd, args, ...(options?.cwd ? { cwd: options.cwd } : {}) });
    const r = responses[i++];
    if (!r) throw new Error(`fakeExec exhausted at call #${i}`);
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.exitCode };
  };
  return { exec, calls };
}

/** What `npm pack --dry-run --json` prints for a built node. */
function packOutput(files: string[]): string {
  return JSON.stringify([{ name: '@g-digital/n8n-nodes-x', files: files.map((p) => ({ path: p, size: 1 })) }]);
}

const BUILT = [
  'LICENSE',
  'README.md',
  'package.json',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/nodes/X/X.node.js',
  'dist/nodes/X/X.node.json',
  'dist/nodes/X/icon.svg',
  'dist/credentials/XApi.credentials.js',
];

function fakeScanner(result: N8nLintResult): {
  loadScanner: () => Promise<N8nScanner>;
  lintCalls: Array<{ dir: string; patterns: readonly string[] }>;
} {
  const lintCalls: Array<{ dir: string; patterns: readonly string[] }> = [];
  const scanner: N8nScanner = {
    version: '1.5.1',
    rulesVersion: '1.5.1',
    sourceFilePatterns: ['package.json', '{nodes,credentials}/**/*.{js,ts,json}'],
    buildScanConfig: async () => ({}),
    lintDirectory: async (dir, patterns) => {
      lintCalls.push({ dir, patterns });
      return result;
    },
  };
  return { loadScanner: async () => scanner, lintCalls };
}

const OK = { exitCode: 0 };
const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('runTrackBLayer2 (compile gate)', () => {
  it('happy path: install, type-check, build and package lint, in that order', async () => {
    const { exec, calls } = fakeExec([
      { exitCode: 0, stdout: 'Packages: +37\n' },
      OK,
      OK,
      { exitCode: 0, stdout: packOutput(BUILT) },
    ]);
    const { loadScanner, lintCalls } = fakeScanner({ passed: true });
    const result = await runTrackBLayer2(
      { mcpName: 'multi-tool', nodeDir: '/tmp/node' },
      { exec, loadScanner, logger: silentLogger },
    );
    expect(result.passed).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.log.event).toBe('gate.track_b_layer_2_passed');
    expect(result.checks.map((c) => c.name)).toEqual(['install', 'compile', 'build', 'package_lint']);
    expect(calls).toEqual([
      // --ignore-scripts: nothing here needs the native modules n8n's tooling drags in.
      { cmd: 'pnpm', args: ['install', '--no-frozen-lockfile', '--ignore-scripts'], cwd: '/tmp/node' },
      { cmd: 'pnpm', args: ['exec', 'tsc', '--noEmit'], cwd: '/tmp/node' },
      { cmd: 'pnpm', args: ['run', 'build'], cwd: '/tmp/node' },
      // The same question n8n's scanner asks npm, asked the same way.
      { cmd: 'npm', args: ['pack', '--dry-run', '--json', '--ignore-scripts'], cwd: '/tmp/node' },
    ]);
    // package.json plus the compiled JavaScript — not the .d.ts, not the icons.
    expect(lintCalls).toEqual([
      {
        dir: '/tmp/node',
        patterns: ['package.json', 'dist/index.js', 'dist/nodes/X/X.node.js', 'dist/credentials/XApi.credentials.js'],
      },
    ]);
    // A green check says what it read and with which rules.
    expect(result.checks[3]!.inspected).toBe('package.json + 3 compiled files, n8n rules 1.5.1');
  });

  it("install failure: short-circuits before tsc runs", async () => {
    const { exec, calls } = fakeExec([
      {
        exitCode: 1,
        stderr: "ERR_PNPM_FETCH_404 GET https://registry.npmjs.com/@g-digital%2Fmcp-broken: Not Found",
      },
    ]);
    const result = await runTrackBLayer2(
      { mcpName: 'broken', nodeDir: '/tmp/node' },
      { exec, logger: silentLogger },
    );
    expect(result.passed).toBe(false);
    expect(calls).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    const e = result.errors[0]!;
    expect(e.check).toBe('install');
    expect(e.layer).toBe(2);
    expect(e.target).toBe('n8n');
    expect(e.observation).toContain('ERR_PNPM_FETCH_404');
  });

  it('install failure: reports how EACH stream ended, without the progress lines', async () => {
    // 2026-12-14: three installs died in the same minute and the report kept the first
    // 600 characters of stderr — deprecation warnings. The cause is at the END, and
    // not necessarily in the stream that has the most to say.
    const noise = Array.from({ length: 80 }, (_, i) => ` WARN  deprecated some-package@${i}.0.0: no longer supported`);
    const progress = Array.from({ length: 40 }, (_, i) => `Progress: resolved ${i * 20}, reused 0, downloaded ${i * 19}, added 0`);
    const cause = ' ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/n8n-workflow: socket hang up';

    // The error ends stdout while stderr runs long: the end of the two glued together
    // would be warnings only.
    const inStdout = fakeExec([{ exitCode: 1, stdout: [...progress, cause].join('\n'), stderr: noise.join('\n') }]);
    const first = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec: inStdout.exec, logger: silentLogger });
    expect(first.errors[0]!.observation).toContain('ERR_PNPM_META_FETCH_FAIL');
    expect(first.errors[0]!.observation).not.toContain('Progress: resolved');

    // And the other way round.
    const inStderr = fakeExec([{ exitCode: 1, stdout: progress.join('\n'), stderr: [...noise, cause].join('\n') }]);
    const second = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec: inStderr.exec, logger: silentLogger });
    expect(second.errors[0]!.observation).toContain('ERR_PNPM_META_FETCH_FAIL');
    expect(second.errors[0]!.observation).not.toContain('Progress: resolved');
    // The beginning — what the report used to be made of — is what gets cut.
    expect(second.errors[0]!.observation).not.toContain('some-package@0.0.0');

    // A command that dies without a word still gets a sentence.
    const silent = fakeExec([{ exitCode: 137 }]);
    const third = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec: silent.exec, logger: silentLogger });
    expect(third.errors[0]!.observation).toContain('exited 137');
    expect(third.errors[0]!.observation).toContain('(it printed nothing)');
  });

  it("compile failure: surfaces a sample of TS diagnostics in the observation", async () => {
    const tscOut = [
      "nodes/MultiTool/MultiTool.node.ts(42,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "nodes/MultiTool/MultiTool.node.ts(43,5): error TS2552: Cannot find name 'fooBar'.",
      "credentials/MultiToolApi.credentials.ts(10,3): error TS1109: Expression expected.",
    ].join('\n');
    const { exec, calls } = fakeExec([
      { exitCode: 0 },
      { exitCode: 1, stdout: tscOut },
    ]);
    const result = await runTrackBLayer2(
      { mcpName: 'multi-tool', nodeDir: '/tmp/node' },
      { exec, logger: silentLogger },
    );
    expect(result.passed).toBe(false);
    expect(calls).toHaveLength(2);
    const compile = result.errors.find((e) => e.check === 'compile');
    expect(compile).toBeDefined();
    expect(compile!.observation).toContain('3 error(s)');
    expect(compile!.observation).toContain('TS2322');
    expect(compile!.observation).toContain('TS2552');
    expect(compile!.action).toContain('pnpm exec tsc --noEmit');
  });

  it('falls back to a stderr tail when no parseable diagnostics are present', async () => {
    const { exec } = fakeExec([
      { exitCode: 0 },
      { exitCode: 2, stderr: 'tsc: command not found (something else went wrong)' },
    ]);
    const result = await runTrackBLayer2(
      { mcpName: 'x', nodeDir: '/tmp/n' },
      { exec, logger: silentLogger },
    );
    expect(result.passed).toBe(false);
    const compile = result.errors.find((e) => e.check === 'compile');
    expect(compile!.observation).toContain('no parseable diagnostics');
    expect(compile!.observation).toContain('tsc: command not found');
  });

  it('build failure: stops before anything is listed or linted', async () => {
    const { exec, calls } = fakeExec([OK, OK, { exitCode: 1, stdout: '✖ Build failed: cannot copy static files' }]);
    const { loadScanner, lintCalls } = fakeScanner({ passed: true });
    const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
    expect(result.passed).toBe(false);
    expect(calls).toHaveLength(3);
    expect(lintCalls).toEqual([]);
    expect(result.errors[0]!.check).toBe('build');
    expect(result.errors[0]!.observation).toContain('cannot copy static files');
  });

  describe('package_lint — the compiled package, as n8n reads it', () => {
    const built = [OK, OK, OK, { exitCode: 0, stdout: packOutput(BUILT) }];

    it('fails on what the scanner finds in the compiled files, and names the rule', async () => {
      const { exec } = fakeExec(built);
      const { loadScanner } = fakeScanner({
        passed: false,
        message: 'ESLint violations found',
        details: '\n/tmp/n/dist/nodes/X/X.node.js\n  3470:1  error  Unexpected console statement  no-console\n\n✖ 1 problem (1 error, 0 warnings)\n',
        findings: [{ file: 'dist/nodes/X/X.node.js', line: 3470, column: 1, rule: 'no-console', message: 'Unexpected console statement' }],
      });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      const e = result.errors[0]!;
      expect(e.check).toBe('package_lint');
      expect(e.observation).toContain('1 error(s) in the compiled package');
      expect(e.observation).toContain('1 × no-console');
      expect(e.observation).toContain('dist/nodes/X/X.node.js');
    });

    it('fails when the scanner reports a failed scan with nothing to show for it (its own crash)', async () => {
      const { exec } = fakeExec(built);
      const { loadScanner } = fakeScanner({ passed: false, message: 'Analysis failed: boom', incomplete: true });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      expect(result.errors[0]!.observation).toContain('Analysis failed: boom');
      expect(result.errors[0]!.cause).toContain('was not checked');
    });

    it('fails when the scanner cannot be loaded — a check that cannot run does not pass', async () => {
      const { exec } = fakeExec(built);
      const result = await runTrackBLayer2(
        { mcpName: 'x', nodeDir: '/tmp/n' },
        {
          exec,
          loadScanner: async () => {
            throw new Error('@n8n/scan-community-package could not be loaded in any layout this pipeline knows.');
          },
          logger: silentLogger,
        },
      );
      expect(result.passed).toBe(false);
      expect(result.errors[0]!.check).toBe('package_lint');
      expect(result.errors[0]!.observation).toContain('could not be loaded');
    });

    it('fails when the build left no JavaScript to publish', async () => {
      // n8n's scanner only warns here and then lints package.json alone, which scores
      // clean. A built package with no JavaScript in it is a broken package.
      const { exec } = fakeExec([OK, OK, OK, { exitCode: 0, stdout: packOutput(['LICENSE', 'README.md', 'package.json']) }]);
      const { loadScanner, lintCalls } = fakeScanner({ passed: true });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      expect(lintCalls).toEqual([]);
      expect(result.errors[0]!.observation).toContain('none of them is JavaScript');
      expect(result.checks.at(-1)!.inspected).toBe('0 compiled files');
    });

    it('fails when npm cannot say what it would publish', async () => {
      const { exec } = fakeExec([OK, OK, OK, { exitCode: 1, stderr: 'npm error code EJSONPARSE' }]);
      const { loadScanner, lintCalls } = fakeScanner({ passed: true });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      expect(lintCalls).toEqual([]);
      expect(result.errors[0]!.observation).toContain('EJSONPARSE');
    });

    it('fails when npm answers with something that is not the file list', async () => {
      const { exec } = fakeExec([OK, OK, OK, { exitCode: 0, stdout: 'npm notice nothing useful' }]);
      const { loadScanner } = fakeScanner({ passed: true });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      expect(result.errors[0]!.check).toBe('package_lint');
    });

    it("fails on the scanner's own fail-open: files listed, none matched", async () => {
      const { exec } = fakeExec(built);
      const { loadScanner } = fakeScanner({ passed: true, message: 'No files found to analyze' });
      const result = await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(result.passed).toBe(false);
      expect(result.errors[0]!.observation).toContain('matched none of the 3 compiled file(s)');
    });

    it('hands published paths to the scanner as literals, not as patterns', async () => {
      const { exec } = fakeExec([OK, OK, OK, { exitCode: 0, stdout: packOutput(['package.json', 'dist/nodes/X (copy)/X.node.js']) }]);
      const { loadScanner, lintCalls } = fakeScanner({ passed: true });
      await runTrackBLayer2({ mcpName: 'x', nodeDir: '/tmp/n' }, { exec, loadScanner, logger: silentLogger });
      expect(lintCalls[0]!.patterns).toEqual(['package.json', 'dist/nodes/X \\(copy\\)/X.node.js']);
    });

    it('resolves a RELATIVE node dir before linting (the pipeline always passes one)', async () => {
      const { exec } = fakeExec(built);
      const { loadScanner, lintCalls } = fakeScanner({ passed: true });
      await runTrackBLayer2({ mcpName: 'x', nodeDir: '_n8n-adapter' }, { exec, loadScanner, logger: silentLogger });
      expect(lintCalls[0]!.dir).toBe(`${process.cwd()}/_n8n-adapter`);
    });
  });

  it('every emitted ErrorReport carries the canonical Track B shape (stage=gate, layer=2, target=n8n)', async () => {
    const { exec } = fakeExec([{ exitCode: 1, stderr: 'install boom' }]);
    const result = await runTrackBLayer2(
      { mcpName: 'x', nodeDir: '/tmp/n' },
      { exec, logger: silentLogger },
    );
    for (const e of result.errors) {
      expect(e.stage).toBe('gate');
      expect(e.layer).toBe(2);
      expect(e.target).toBe('n8n');
      expect(e.check.length).toBeGreaterThan(0);
      expect(e.observation.length).toBeGreaterThan(0);
      expect(e.cause.length).toBeGreaterThan(0);
      expect(e.action.length).toBeGreaterThan(0);
    }
  });

  it('passes the configured timeout through to each exec call', async () => {
    const timeouts: Array<number | undefined> = [];
    const exec: ExecFn = async (cmd, _args, opts) => {
      timeouts.push(opts?.timeoutMs);
      return { stdout: cmd === 'npm' ? packOutput(BUILT) : '', stderr: '', exitCode: 0 };
    };
    const { loadScanner } = fakeScanner({ passed: true });
    await runTrackBLayer2(
      { mcpName: 'x', nodeDir: '/tmp/n', timeoutMs: 120_000 },
      { exec, loadScanner, logger: silentLogger },
    );
    expect(timeouts).toEqual([120_000, 120_000, 120_000, 120_000]);
  });
});
