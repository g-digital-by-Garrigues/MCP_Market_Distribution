import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  describeN8nScanner,
  loadN8nScanner,
  tallyLintResult,
  type N8nLintResult,
  type N8nScanner,
} from '../adapters/n8n-adapter/load-n8n-scanner.js';
import type { ErrorReport } from '../schemas/error-report.schema.js';

// Story 5.3: Track B — Layer 2 (compile gate).
//
// Installs the generated n8n node's dependencies, type-checks it, builds it, and
// lints what npm would publish. Catches type errors / missing imports / drift between
// the generator and the n8n-workflow type contract BEFORE the publisher would ship a
// broken tarball — and, since 2026-12, what n8n's review finds in the COMPILED files.
//
// Four checks, in order (short-circuit on first failure):
//   1. install       — pnpm install --no-frozen-lockfile --ignore-scripts in nodeDir
//   2. compile       — pnpm exec tsc --noEmit in nodeDir
//   3. build         — pnpm run build in nodeDir (the node's own build, as on publish)
//   4. package_lint  — n8n's rules over package.json + every `.js` npm would publish
//
// Why 3 and 4. n8n reviews a submitted package in two legs: the sources at the commit
// its npm provenance attests (Layer 1's `official_linter` is that leg), and the
// published tarball's `package.json` and compiled `.js` — "a build step can emit
// anything into dist/", as their scanner puts it. Until now nothing here read the
// second leg, so we learnt what it says from their reply. The file list comes from
// `npm pack --dry-run`, exactly as their local mode asks for it, so `files` and
// `.npmignore` apply as they will on publish.
//
// We use pnpm (the rest of the pipeline does) but skip the lockfile strictness
// because the generated tree has no lockfile — the install resolves fresh against
// the public registry. NFR-P3 (≤ 10 min for Track B end-to-end) accommodates the
// ~30s install cost.
//
// `--ignore-scripts`: the node's dependency tree drags in native modules through
// n8n's tooling (cpu-features, isolated-vm, ssh2). Nothing here needs them built —
// type-checking and `n8n-node build` read types and copy files — and building them
// makes the check depend on a compiler toolchain and on prebuilt-binary downloads.
// pnpm ≥ 10 refuses the install outright when they are neither built nor declined
// (ERR_PNPM_IGNORED_BUILDS), which is why this gate could not be run on a developer
// machine with a current pnpm.

function gateError(
  check: string,
  fields: Omit<ErrorReport, 'stage' | 'layer' | 'target' | 'check'>,
): ErrorReport {
  return { stage: 'gate', layer: 2, target: 'n8n', check, ...fields };
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFn = (
  cmd: string,
  args: readonly string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ExecResult>;

export interface TrackBLayer2CheckResult {
  name: string;
  passed: boolean;
  /** What a passing check actually read — a green that names nothing proves nothing. */
  inspected?: string;
  error?: ErrorReport;
}

export interface TrackBLayer2Result {
  passed: boolean;
  mcpName: string;
  checks: TrackBLayer2CheckResult[];
  errors: ErrorReport[];
  log: {
    event: 'gate.track_b_layer_2_passed' | 'gate.track_b_layer_2_failed';
    pipeline_run_id?: string;
  };
}

export interface RunTrackBLayer2Options {
  mcpName: string;
  /** Absolute path to the generated n8n node tree. */
  nodeDir: string;
  pipelineRunId?: string;
  /** Cap each subprocess. Defaults to 5 minutes — enough for install+tsc. */
  timeoutMs?: number;
}

export interface RunTrackBLayer2Deps {
  exec?: ExecFn;
  /** n8n's scanner. Injected by tests; the gate loads the installed one. */
  loadScanner?: () => Promise<N8nScanner>;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

function defaultExec(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
    });
    const timer =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGKILL');
            stderr += `\n[timeout after ${options.timeoutMs} ms]`;
          }, options.timeoutMs)
        : null;
    child.stdout.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}\n${(err as Error).message}`, exitCode: -1 });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? -1 });
    });
  });
}

// What a failed command printed LAST is what says why it failed. This used to keep the
// first 600 characters of stderr, which for `pnpm install` are deprecation warnings:
// on 2026-12-14 three installs died in the same minute and the report could not say
// of what. So: the end of EACH stream — a tool may write its error to one and a long
// run of warnings to the other, and the end of the two glued together would be the
// warnings — without pnpm's progress lines.
function tail(text: string, max = 1200): string {
  const t = text
    .split('\n')
    .filter((line) => !/^Progress: /.test(line.trim()))
    .join('\n')
    .trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

function ending(result: { stdout: string; stderr: string }, max = 900): string {
  const out = tail(result.stdout, max);
  const err = tail(result.stderr, max);
  if (out !== '' && err !== '') return `[stdout]\n${out}\n[stderr]\n${err}`;
  return out !== '' ? out : err !== '' ? err : '(it printed nothing)';
}

async function checkInstall(
  opts: RunTrackBLayer2Options,
  exec: ExecFn,
): Promise<TrackBLayer2CheckResult> {
  const result = await exec(
    'pnpm',
    ['install', '--no-frozen-lockfile', '--ignore-scripts'],
    { cwd: opts.nodeDir, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
  if (result.exitCode === 0) return { name: 'install', passed: true };
  return {
    name: 'install',
    passed: false,
    error: gateError('install', {
      observation: `pnpm install exited ${result.exitCode}. It ended with:\n${ending(result)}`,
      cause: 'Cannot install the generated n8n node\'s dependencies — likely a malformed package.json, an unresolvable source-MCP version, or a registry / network error.',
      action: 'Verify the source MCP package was published before this gate runs (publish-n8n must depend on publish-npm succeeding). Inspect the n8n node\'s generated package.json#dependencies for typos.',
      source_path: 'package.json',
    }),
  };
}

interface CompileFailure {
  observation: string;
  errorCount: number;
}

function summarizeTscFailure(stdout: string, stderr: string, exitCode: number): CompileFailure {
  // tsc writes diagnostics to stdout (one error per line, "<file>(line,col): error TSxxxx: <msg>").
  const combined = `${stdout}\n${stderr}`;
  const lines = combined.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
  // Top 5 errors, trimmed, so the gate report stays readable.
  const top = lines.slice(0, 5).map((l) => l.trim());
  const observation = top.length
    ? `tsc exited ${exitCode} with ${lines.length} error(s). Sample:\n  ${top.join('\n  ')}`
    : `tsc exited ${exitCode} (no parseable diagnostics). Tail:\n${tail(combined, 800)}`;
  return { observation, errorCount: lines.length };
}

async function checkCompile(
  opts: RunTrackBLayer2Options,
  exec: ExecFn,
): Promise<TrackBLayer2CheckResult> {
  const result = await exec(
    'pnpm',
    ['exec', 'tsc', '--noEmit'],
    { cwd: opts.nodeDir, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
  if (result.exitCode === 0) return { name: 'compile', passed: true };
  const summary = summarizeTscFailure(result.stdout, result.stderr, result.exitCode);
  return {
    name: 'compile',
    passed: false,
    error: gateError('compile', {
      observation: summary.observation,
      cause: 'The generated TypeScript does not compile — codegen drift versus the n8n-workflow / @modelcontextprotocol/sdk type contracts, or against the source MCP\'s declared types.',
      action: 'Run `pnpm exec tsc --noEmit` locally in the generated node dir to see the full error list, then patch templates/n8n-adapter/*.hbs to fix the structural mistake.',
      source_path: 'tsconfig.json',
    }),
  };
}

async function checkBuild(
  opts: RunTrackBLayer2Options,
  exec: ExecFn,
): Promise<TrackBLayer2CheckResult> {
  // The node's own `build` script, not a command spelled out here: it is what
  // `prepublishOnly` runs, so what this produces is what ships.
  const result = await exec('pnpm', ['run', 'build'], {
    cwd: opts.nodeDir,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (result.exitCode === 0) return { name: 'build', passed: true };
  return {
    name: 'build',
    passed: false,
    error: gateError('build', {
      observation: `pnpm run build exited ${result.exitCode}. It ended with:\n${ending(result)}`,
      cause: 'The generated n8n node type-checks but its own build does not finish, so there is no package to publish and nothing compiled to lint.',
      action: 'Run `pnpm run build` in the generated node dir. The script comes from templates/n8n-adapter/package.json.hbs and runs n8n\'s own `n8n-node build`.',
      source_path: 'package.json',
    }),
  };
}

/**
 * The paths npm would put in the tarball, from npm itself: `files` and `.npmignore`
 * apply as on publish. Same question, asked the same way, as n8n's scanner asks it.
 */
function parsePublishedFiles(stdout: string): string[] | null {
  // `npm pack --json` prints one JSON array; lifecycle noise can precede it.
  const start = stdout.indexOf('[');
  if (start === -1) return null;
  try {
    const packs = JSON.parse(stdout.slice(start)) as Array<{ files?: Array<{ path?: unknown }> }>;
    if (!Array.isArray(packs)) return null;
    return packs.flatMap((pack) =>
      (pack.files ?? []).map((file) => file.path).filter((p): p is string => typeof p === 'string'),
    );
  } catch {
    return null;
  }
}

/** A published path is a literal, not a pattern: neutralise what a glob would read into it. */
function escapeGlob(file: string): string {
  return file.replace(/[\\()*?[\]{|}!+@]/g, '\\$&');
}

async function checkPackageLint(
  opts: RunTrackBLayer2Options,
  exec: ExecFn,
  loadScanner: () => Promise<N8nScanner>,
): Promise<TrackBLayer2CheckResult> {
  const absNodeDir = path.resolve(opts.nodeDir);
  const pack = await exec('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: opts.nodeDir,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  const published = pack.exitCode === 0 ? parsePublishedFiles(pack.stdout) : null;
  if (published === null) {
    return {
      name: 'package_lint',
      passed: false,
      error: gateError('package_lint', {
        observation: `Could not list the files npm would publish (npm pack --dry-run exited ${pack.exitCode}). It ended with:\n${ending(pack, 600)}`,
        cause: 'Without the list of published files there is nothing to lint, and this gate does not pass what it could not read.',
        action: 'Run `npm pack --dry-run --json --ignore-scripts` in the generated node dir.',
        source_path: 'package.json',
      }),
    };
  }

  const compiled = published.filter((file) => file.endsWith('.js'));
  // n8n's scanner only warns here and goes on to lint `package.json` alone, which
  // scores clean. After a build that reported success, a package with no JavaScript in
  // it is a broken package: say so.
  if (compiled.length === 0) {
    return {
      name: 'package_lint',
      passed: false,
      inspected: '0 compiled files',
      error: gateError('package_lint', {
        observation: `npm would publish ${published.length} file(s) and none of them is JavaScript.`,
        cause: 'The build wrote nothing under what `package.json#files` publishes, or `files` points somewhere else. The node would install and n8n would find nothing to load.',
        action: 'Compare `files`, `n8n.nodes` and `n8n.credentials` in the generated package.json with what `pnpm run build` writes to dist/.',
        source_path: 'package.json',
      }),
    };
  }

  let scanner: N8nScanner;
  try {
    scanner = await loadScanner();
  } catch (err) {
    return {
      name: 'package_lint',
      passed: false,
      error: gateError('package_lint', {
        observation: `Could not load @n8n/scan-community-package: ${(err as Error).message}`,
        cause: 'The official n8n linter is not installed, or it changed shape in a version this pipeline does not know, so the compiled package could not be checked. This gate does not pass checks it cannot run.',
        action: 'Install the pipeline dependencies (`pnpm install`). If the scanner is installed, its layout changed: teach src/adapters/n8n-adapter/load-n8n-scanner.ts the new entry point.',
      }),
    };
  }
  const lintedWith = describeN8nScanner(scanner);

  let result: N8nLintResult;
  try {
    result = await scanner.lintDirectory(absNodeDir, ['package.json', ...compiled.map(escapeGlob)]);
  } catch (err) {
    return {
      name: 'package_lint',
      passed: false,
      error: gateError('package_lint', {
        observation: `@n8n/scan-community-package ${scanner.version} threw an unexpected error: ${(err as Error).message}`,
        cause: 'The linter itself failed on the compiled package, likely a dependency or package-format issue.',
        action: `Reproduce with the version this gate ran, after building: npx @n8n/scan-community-package@${scanner.version} ${absNodeDir}`,
      }),
    };
  }

  // The scanner's own fail-open: a pattern list that matched nothing scores clean.
  if (result.message === 'No files found to analyze') {
    return {
      name: 'package_lint',
      passed: false,
      error: gateError('package_lint', {
        observation: `@n8n/scan-community-package matched none of the ${compiled.length} compiled file(s) npm listed under ${absNodeDir}.`,
        cause: 'The linter scored the package clean without reading a file.',
        action: 'Check that the paths `npm pack --dry-run` lists exist on disk under the node dir.',
      }),
    };
  }

  const inspected = `package.json + ${compiled.length} compiled file${compiled.length === 1 ? '' : 's'}, ${lintedWith}`;
  if (result.passed) return { name: 'package_lint', passed: true, inspected };

  // The scanner said NO. Warnings never make it say that, so there is no "only
  // warnings" case to excuse here, and this check has no list of accepted deviations:
  // whatever made the scan fail, fails this.
  const { errors } = tallyLintResult(result);
  const counts = new Map<string, number>();
  for (const id of errors) counts.set(id, (counts.get(id) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `  ${String(n).padStart(3)} × ${id}`)
    .join('\n');
  const details = result.details ?? '';
  return {
    name: 'package_lint',
    passed: false,
    inspected,
    error: gateError('package_lint', {
      observation:
        errors.length > 0
          ? `@n8n/scan-community-package ${scanner.version} (${lintedWith}) found ${errors.length} error(s) in the compiled package:\n${summary}\n\n${details.slice(0, 4000)}`
          : `@n8n/scan-community-package ${scanner.version} reported a failed scan of the compiled package without a single error this gate can read. It said: ${result.message ?? '(nothing)'}${details ? `\n\n${details.slice(0, 2000)}` : ''}`,
      cause:
        errors.length > 0
          ? 'What npm would publish breaks rules the n8n Creator Portal reviews against. The sources passed, so the build is emitting something the sources do not show — or a rule reads the compiled form differently.'
          : 'The scanner could not finish the analysis, or it reports its findings in a form this pipeline does not know. Either way the package was not checked.',
      action: `Fix the pattern in templates/n8n-adapter/*.hbs or the spec builder. Reproduce with the version this gate ran, after building: npx @n8n/scan-community-package@${scanner.version} ${absNodeDir} (a path must be absolute or start with ./).`,
    }),
  };
}

export async function runTrackBLayer2(
  opts: RunTrackBLayer2Options,
  deps: RunTrackBLayer2Deps = {},
): Promise<TrackBLayer2Result> {
  const exec = deps.exec ?? defaultExec;
  const loadScanner = deps.loadScanner ?? loadN8nScanner;
  const checks: TrackBLayer2CheckResult[] = [];

  // Each step needs the one before it; the first failure ends the run.
  const steps: Array<() => Promise<TrackBLayer2CheckResult>> = [
    () => checkInstall(opts, exec),
    () => checkCompile(opts, exec),
    () => checkBuild(opts, exec),
    () => checkPackageLint(opts, exec, loadScanner),
  ];
  for (const step of steps) {
    const check = await step();
    checks.push(check);
    if (!check.passed) break;
  }

  const errors = checks.filter((c) => !c.passed).map((c) => c.error!);
  const passed = errors.length === 0;
  return {
    passed,
    mcpName: opts.mcpName,
    checks,
    errors,
    log: {
      event: passed ? 'gate.track_b_layer_2_passed' : 'gate.track_b_layer_2_failed',
      ...(opts.pipelineRunId ? { pipeline_run_id: opts.pipelineRunId } : {}),
    },
  };
}

async function main(): Promise<number> {
  const mcpName = process.argv[2];
  const nodeDir = process.argv[3];
  if (!mcpName || !nodeDir) {
    process.stderr.write('Usage: tsx src/gates/run-track-b-layer-2.ts <mcp-name> <node-dir>\n');
    return 2;
  }
  const result = await runTrackBLayer2({
    mcpName,
    nodeDir,
    ...(process.env.PIPELINE_RUN_ID ? { pipelineRunId: process.env.PIPELINE_RUN_ID } : {}),
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return result.passed ? 0 : 1;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  void main().then((code) => process.exit(code));
}
