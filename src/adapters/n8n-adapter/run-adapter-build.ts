import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildN8nNodeSpec, BuildN8nNodeSpecError } from './build-node-spec.js';
import { generateN8nNode, copyN8nNodeSource } from './generate-n8n-node.js';
import { normalizeGeneratedNode } from './normalize-generated-node.js';
import { describeDropdown, droppedFromReleasedNode, movedDefaults, readReleasedNodeFacts } from './retired-operations.js';
import { buildNodeVersionView, dropdownDefaults } from './version-view.js';
import type { N8nNodeSpec } from './types.js';
import { loadDistributionConfig } from '../../distribution/load-distribution-config.js';

// Story 5.6b: orchestrator CLI that the publish.yml `generate-n8n-adapter`
// job invokes. Chains the 3 atomic adapter pieces (build spec →
// generate node tree → optionally dry-run-substitute the source-MCP dep
// to a local file: path so downstream gates + publish work without the
// source MCP being live on npmjs yet) and emits:
//
//   <output-dir>/<adapter tree files>
//   <output-dir>/.spec.json  — the N8nNodeSpec that drove this build,
//                              consumed by track-b-layer-1 (lint)
//   <output-dir>/.adapter-build.json — high-level summary the workflow
//                                      can pipe into the release report
//
// CLI:
//   pnpm tsx src/adapters/n8n-adapter/run-adapter-build.ts \
//     <mcp_name> <version> <package_dir> <output_dir> <dry_run>

interface AdapterBuildSummary {
  mcp_name: string;
  version: string;
  package_name: string;
  source_mcp_package_name: string;
  output_dir: string;
  spec_path: string;
  operations: string[];
  credentials: string[];
  unsupported_notes: string[];
  dry_run: boolean;
  source_substituted: boolean;
  /** Set when dry_run=true AND substitution couldn't fire; explains why. */
  substitution_warning?: string;
}

// In dry-run mode the source MCP hasn't been published to npmjs yet
// (publish-npm runs in dry_run too), so the generated adapter's
// `dependencies['<source>': '<version>']` would fail at install. We
// rewrite that one dep to a relative file: URL pointing at the
// source-MCP dir packaged as a .tgz via `npm pack`. Layer 2 + Layer 3
// + publish-n8n then install + build + publish against the local
// tarball — same TS validation, no registry round-trip.
async function substituteSourceMcpForDryRun(opts: {
  outputDir: string;
  packageDir: string;
  sourceMcpPackageName: string;
}): Promise<{ substituted: boolean; tarballPath?: string; warning?: string }> {
  const { outputDir, packageDir, sourceMcpPackageName } = opts;
  const adapterPkgPath = path.join(outputDir, 'package.json');
  const pkgRaw = await fs.readFile(adapterPkgPath, 'utf8');
  const pkg = JSON.parse(pkgRaw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  // Approach B: source MCP dep lives in devDependencies (bundled by tsup).
  // Fall back to dependencies for forward-compat with any legacy layout.
  const depField: 'dependencies' | 'devDependencies' | null =
    pkg.devDependencies?.[sourceMcpPackageName] != null
      ? 'devDependencies'
      : pkg.dependencies?.[sourceMcpPackageName] != null
        ? 'dependencies'
        : null;
  if (!depField) {
    return {
      substituted: false,
      warning: `adapter package.json has no dependency on '${sourceMcpPackageName}' in dependencies or devDependencies — nothing to substitute.`,
    };
  }

  // npm pack the source MCP into the adapter dir, then rewrite the dep.
  // outputDir + packageDir MUST be absolute (the caller resolves them);
  // npm interprets --pack-destination relative to the subprocess cwd
  // (= packageDir), so passing a relative outputDir would write the
  // tarball under <packageDir>/<outputDir> — the exact bug that caused
  // run #26040942667 to fall back silently to the registry version.
  const { spawnSync } = await import('node:child_process');
  const packResult = spawnSync('npm', ['pack', '--pack-destination', outputDir], {
    cwd: packageDir,
    encoding: 'utf8',
  });
  if (packResult.status !== 0) {
    const warning = `npm pack in ${packageDir} exited ${packResult.status}: ${(packResult.stderr ?? '').slice(0, 400)}`;
    process.stderr.write(`[run-adapter-build] dry_run substitution failed: ${warning}\n`);
    return { substituted: false, warning };
  }

  // `npm pack` prints the produced .tgz filename on its last stdout line.
  const tarballName = packResult.stdout.trim().split(/\r?\n/).pop() ?? '';
  if (!tarballName.endsWith('.tgz')) {
    const warning = `could not parse tarball name from npm pack stdout: ${packResult.stdout.slice(-200)}`;
    process.stderr.write(`[run-adapter-build] dry_run substitution: ${warning}\n`);
    return { substituted: false, warning };
  }

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  pkg[depField]![sourceMcpPackageName] = `file:./${tarballName}`;
  await fs.writeFile(adapterPkgPath, JSON.stringify(pkg, null, 2) + '\n');
  return { substituted: true, tarballPath: path.join(outputDir, tarballName) };
}

interface RunAdapterBuildOptions {
  mcpName: string;
  version: string;
  packageDir: string;
  outputDir: string;
  dryRun: boolean;
  repoRoot?: string;
  /**
   * Rewrite the lockfile of a node with its own repository (`npm install
   * --package-lock-only`, network). `/prep-mcp` does; the publish does not — it keeps
   * the lockfile the release carries, so that what it rebuilds stays comparable with
   * the mirror byte for byte.
   */
  refreshLockfile?: boolean;
}

/**
 * Is this adapter failure one a caller may legitimately continue past?
 *
 * TRUE for exactly one case: the source MCP could not be STARTED or could not
 * complete the MCP initialize handshake (`stage: 'launch'`). That is an environment
 * fact — an unbuilt `dist/`, uninstalled dependencies, a dev box — not a statement
 * about the product's contract, and it is the case `prepMcp`'s catch-all was added
 * for in #202: the bump's server.json / smithery.yaml / README / install blocks are
 * already written and valid, so the operator gets them and re-runs once the MCP
 * builds.
 *
 * FALSE for everything else, including the three hard-fails Epic 18 added inside
 * `buildN8nNodeSpec` — an unmatched auth contract (FR61), an operation that fell back
 * to the wrong resource (Story 18.4) and an unparseable `.github/RELEASE_NOTES.md`
 * (`ReleaseNotesError`, Story 18.7). Those are the adapter REFUSING a contract it
 * cannot honour: continuing past them drops `n8n-node/` from the bump and exits
 * green, which is the fail-open shape FR59 forbids. Unrecognised errors are FALSE
 * too — a failure this function cannot classify is not a failure it may excuse.
 */
export function isRecoverableAdapterFailure(err: unknown): boolean {
  return err instanceof BuildN8nNodeSpecError && err.stage === 'launch';
}

/**
 * Refuses a node that takes away something the last released one offered.
 *
 * `<packageDir>/n8n-node/` is, until this build overwrites it, the node source of the
 * product's last release. n8n keeps every saved workflow on the node version it was
 * built with, so an operation (or a node version) that is simply gone breaks those
 * workflows — and n8n's review refuses the release for it, as it did for all three
 * products on 2026-12-01. Nothing caught that before the reviewer did: the adapter
 * rebuilt the node from the tools the MCP exposes and never looked at what it replaced.
 *
 * Retiring an operation is still possible; it has to be RECORDED, so the node gains a
 * version and the old ones keep it (retired-operations.ts). At publish time the tree at
 * the tag already holds the regenerated node, so this passes by construction there —
 * it bites in `/prep-mcp`, where the decision is made.
 *
 * A first release has no `n8n-node/` and nothing to compare. A node file that exists
 * but cannot be read as one of ours fails: a check that cannot run does not pass (FR59).
 */
export async function assertNothingDroppedFromReleasedNode(
  packageDir: string,
  mcpName: string,
  spec: N8nNodeSpec,
): Promise<void> {
  const releasedPath = path.join(packageDir, 'n8n-node', 'nodes', spec.className, `${spec.className}.node.ts`);
  let source: string;
  try {
    source = await fs.readFile(releasedPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const released = readReleasedNodeFacts(source);
  if (!released) {
    throw new BuildN8nNodeSpecError(
      'retired_operations',
      `Could not read the operations and versions of the released node at ${releasedPath}, so it cannot be checked that the new node keeps them. If that file is not a node this adapter generated, remove it and re-run.`,
    );
  }
  const dropped = droppedFromReleasedNode(released, {
    operations: spec.operations.map((op) => op.name),
    retired: spec.retiredOperations,
  });
  if (dropped.operations.length === 0 && dropped.versions.length === 0) {
    assertReleasedDefaultsKept(released, mcpName, spec);
    return;
  }
  const lastVersion = Math.max(...released.versions);
  const problems = [
    ...(dropped.operations.length > 0
      ? [`operation${dropped.operations.length === 1 ? '' : 's'} ${dropped.operations.map((n) => `'${n}'`).join(', ')}`]
      : []),
    ...(dropped.versions.length > 0 ? [`node version${dropped.versions.length === 1 ? '' : 's'} ${dropped.versions.join(', ')}`] : []),
  ].join(' and ');
  throw new BuildN8nNodeSpecError(
    'retired_operations',
    `The n8n node last released for '${mcpName}' offers ${problems}, and the node built now would not. ` +
      `n8n keeps saved workflows on the node version they were built with, so they would break, and n8n's review refuses a release that does this. ` +
      (dropped.operations.length > 0
        ? `If the operation${dropped.operations.length === 1 ? ' is' : 's are'} being retired on purpose, record ${dropped.operations.length === 1 ? 'it' : 'them'} so node version ${lastVersion} keeps ${dropped.operations.length === 1 ? 'it' : 'them'} and a new version ${lastVersion + 1} drops ${dropped.operations.length === 1 ? 'it' : 'them'}: ` +
          `\`pnpm tsx src/adapters/n8n-adapter/snapshot-retired-operations.ts ${mcpName} <tree of the last release that had ${dropped.operations.length === 1 ? 'it' : 'them'}, built> ${lastVersion} <this version> ${dropped.operations.join(' ')}\`. `
        : '') +
      `See "Node versions" in docs/n8n-adapter-contract.md.`,
  );
}

/**
 * Refuses a node that would preselect another option than the released one does, on a
 * node version that is already out.
 *
 * n8n does not store a parameter left at its default. A node saved with the
 * preselected operation has no `operation` in the workflow; it runs whatever the
 * installed package preselects. The default is the first option in alphabetical order
 * unless the registry pins one, so a new operation that sorts first silently changes
 * what those nodes do — the EAD Enterprise Suite's Evidence resource went from
 * "Complete Large Evidence Upload" (2.0.0) to "Cancel Large Evidence Upload" (2.1.0)
 * that way, and nothing noticed.
 *
 * Keeping a released default takes a pin with that value. Changing one on purpose takes
 * a pin that also says which released value it `replaces`; nothing else gets through.
 */
function assertReleasedDefaultsKept(
  released: NonNullable<ReturnType<typeof readReleasedNodeFacts>>,
  mcpName: string,
  spec: N8nNodeSpec,
): void {
  const moved = movedDefaults(released, dropdownDefaults(buildNodeVersionView(spec)));
  if (moved.length === 0) return;
  const lines = moved.map(
    (m) =>
      `the ${describeDropdown(m)} preselects '${m.released}' on node version ${m.version} and would preselect '${m.next}'`,
  );
  const pins = moved
    // One pin per dropdown covers every released version at or below it.
    .filter((m, i) => moved.findIndex((x) => x.dropdown === m.dropdown && x.resource === m.resource) === i)
    .map((m) => {
      const upTo = Math.max(
        ...moved.filter((x) => x.dropdown === m.dropdown && x.resource === m.resource).map((x) => x.version),
      );
      return JSON.stringify({
        dropdown: m.dropdown,
        ...(m.resource ? { resource: m.resource } : {}),
        lastVersion: upTo,
        value: m.released,
        reason: '<which release shipped it>',
      });
    });
  throw new BuildN8nNodeSpecError(
    'retired_operations',
    `In the n8n node last released for '${mcpName}', ${lines.join('; ')}. ` +
      `n8n does not store a parameter left at its default, so a workflow saved with the preselected option would run the other one after the update, with no warning. ` +
      `To keep what was released, add to the \`defaults\` list of templates/n8n-adapter/retired-operations/${mcpName}.json: ${pins.join(', ')}. ` +
      `To change it on purpose, pin the new value there and add "replaces" with the released one. See "Node versions" in docs/n8n-adapter-contract.md.`,
  );
}

const NODE_LOCKFILE = 'package-lock.json';

/**
 * A node with its own repository carries a lockfile, as n8n-nodes-starter does: its
 * CI installs with `npm ci`, which needs one. `/prep-mcp` writes it; every other
 * build keeps it and only checks that it still describes this version, because a
 * lockfile left behind by the previous release is the drift this pipeline has
 * shipped before (ead-factory went out with one declaring the old version).
 */
async function ensureNodeLockfile(nodeDir: string, spec: N8nNodeSpec, refresh: boolean): Promise<void> {
  const lockPath = path.join(nodeDir, NODE_LOCKFILE);
  if (refresh) {
    const { spawnSync } = await import('node:child_process');
    // Two things learned the hard way (2026-12-03), both invisible until `npm ci`
    // runs in the mirror: a lockfile written by npm 10 for this dependency tree is
    // refused by npm 10's own `npm ci` ("lock file's ignore@5.3.2 does not satisfy
    // ignore@7.0.17"), and so is one written with --package-lock-only. So: npm >= 11,
    // and a real install — done in a scratch copy so no node_modules is left in the
    // source repo's folder.
    const npmVersion = spawnSync('npm', ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '';
    if (!(Number(npmVersion.split('.')[0]) >= 11)) {
      throw new BuildN8nNodeSpecError(
        'node_repository',
        `Writing the node's ${NODE_LOCKFILE} needs npm 11 or later (found ${npmVersion || 'none'}): the lockfile npm 10 writes for this tree fails \`npm ci\` in the mirror repository.`,
      );
    }
    const os = await import('node:os');
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-node-lock-'));
    try {
      await fs.cp(nodeDir, scratch, { recursive: true });
      await fs.rm(path.join(scratch, NODE_LOCKFILE), { force: true });
      const result = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: scratch,
        encoding: 'utf8',
      });
      if (result.status !== 0) {
        throw new BuildN8nNodeSpecError(
          'node_repository',
          `Could not write the node's ${NODE_LOCKFILE} (npm install exited ${result.status}): ${(result.stderr ?? '').trim().slice(-400)}`,
        );
      }
      await fs.copyFile(path.join(scratch, NODE_LOCKFILE), lockPath);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
    return;
  }
  let lock: { name?: string; version?: string };
  try {
    lock = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { name?: string; version?: string };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // nothing to keep in step
    throw err;
  }
  if (lock.name !== spec.packageName || lock.version !== spec.version) {
    throw new BuildN8nNodeSpecError(
      'node_repository',
      `n8n-node/${NODE_LOCKFILE} describes ${lock.name ?? '?'}@${lock.version ?? '?'}, not ${spec.packageName}@${spec.version}. It was left behind by an earlier release: re-run /prep-mcp, which rewrites it.`,
    );
  }
}

export async function runAdapterBuild(opts: RunAdapterBuildOptions): Promise<AdapterBuildSummary> {
  // Resolve to absolute paths upfront. The substitution step delegates
  // to `npm pack --pack-destination <outputDir>` from a subprocess whose
  // cwd is `packageDir`; npm interprets `--pack-destination` relative to
  // ITS cwd, not ours, so a relative outputDir would resolve to
  // <packageDir>/<outputDir> — almost never the intended target.
  // Caught in dry-run #26040942667 where the substitution silently
  // returned `substituted: false` and Layer 2 then tried to install
  // the registry version `1.0.5` (which doesn't exist yet).
  const repoRoot = opts.repoRoot ?? process.cwd();
  const outputDir = path.resolve(opts.outputDir);
  const packageDir = path.resolve(opts.packageDir);

  // 1. Build spec from live tools/list.
  const { spec, unsupportedNotes } = await buildN8nNodeSpec({
    repoRoot,
    packageDir,
    mcpName: opts.mcpName,
    version: opts.version,
  });

  // 2. Render the n8n node tree (with source logo when shipped).
  //    Re-loading .distribution.yaml is cheap; the spec only carries a
  //    boolean flag (iconBundled), the absolute logo path lives on the
  //    source-side filesystem and stays out of the spec to keep it
  //    IO-pure for unit tests.
  let sourceLogoAbsPath: string | undefined;
  let sourceLogoDarkAbsPath: string | undefined;
  if (spec.iconBundled) {
    const distribution = await loadDistributionConfig(repoRoot, opts.mcpName);
    // n8n review (2026-07): prefer the SVG (logo_svg_path) when generation ships one;
    // fall back to logo_path (PNG). The destination name is spec.iconFile, kept in
    // sync by build-node-spec. mcpb/smithery still copy logo_path (PNG) themselves.
    const logoRel = distribution.logo_svg_path ?? distribution.logo_path;
    if (logoRel) {
      sourceLogoAbsPath = path.resolve(packageDir, logoRel);
    }
    if (spec.iconDarkFile && distribution.logo_svg_dark_path) {
      sourceLogoDarkAbsPath = path.resolve(packageDir, distribution.logo_svg_dark_path);
    }
  }
  await generateN8nNode({
    spec,
    outputDir,
    ...(sourceLogoAbsPath ? { sourceLogoAbsPath } : {}),
    ...(sourceLogoDarkAbsPath ? { sourceLogoDarkAbsPath } : {}),
    ...(spec.nodeRepoUrl ? { sourceLicenseAbsPath: path.join(packageDir, 'LICENSE') } : {}),
  });

  // Story 15.3: apply n8n's own autofixes (sentence-case actions, trailing periods,
  // ID casing, option ordering) to the generated tree BEFORE it is copied to the
  // source repo, so the .ts in n8n-node/ is byte-identical to what produced the
  // published package — that tree is what the Creator Portal reviewers lint.
  const normalization = await normalizeGeneratedNode(outputDir);
  if (normalization.skippedReason) {
    process.stderr.write(
      `[run-adapter-build] Warning: n8n copy normalization skipped — ${normalization.skippedReason}. The official_linter gate will fail on anything this would have fixed.\n`,
    );
  }

  // Before the released node is overwritten: the new one must keep what it offered.
  await assertNothingDroppedFromReleasedNode(packageDir, opts.mcpName, spec);

  // Copy the generated TypeScript source into <packageDir>/n8n-node/ so the
  // source MCP repository contains the exact .ts that produced the published
  // npm package. This satisfies the n8n Creator Portal source-verifiability
  // requirement (package.json#repository.directory = "n8n-node").
  await copyN8nNodeSource(outputDir, packageDir, spec.nodeRepoUrl ? { preserve: [NODE_LOCKFILE] } : {});
  if (spec.nodeRepoUrl) {
    await ensureNodeLockfile(path.join(packageDir, 'n8n-node'), spec, opts.refreshLockfile === true);
  }

  // Drop the spec next to the generated tree so Layer 1 (lint) has its
  // truth source without re-running buildN8nNodeSpec.
  const specPath = path.join(outputDir, '.spec.json');
  await fs.writeFile(specPath, JSON.stringify(spec, null, 2) + '\n');

  // 3. Dry-run dep substitution so Layer 2/3/publisher don't require the
  //    source MCP to already be on the npm registry.
  let sourceSubstituted = false;
  let substitutionWarning: string | undefined;
  if (opts.dryRun) {
    const r = await substituteSourceMcpForDryRun({
      outputDir,
      packageDir,
      sourceMcpPackageName: spec.sourceMcpPackageName,
    });
    sourceSubstituted = r.substituted;
    if (!r.substituted) {
      substitutionWarning = r.warning ?? 'unknown reason';
    }
  }

  const summary: AdapterBuildSummary = {
    mcp_name: opts.mcpName,
    version: opts.version,
    package_name: spec.packageName,
    source_mcp_package_name: spec.sourceMcpPackageName,
    output_dir: outputDir,
    spec_path: specPath,
    operations: spec.operations.map((o) => o.name),
    credentials: spec.credentials.map((c) => c.envName),
    unsupported_notes: unsupportedNotes,
    dry_run: opts.dryRun,
    source_substituted: sourceSubstituted,
    ...(substitutionWarning ? { substitution_warning: substitutionWarning } : {}),
  };

  await fs.writeFile(
    path.join(opts.outputDir, '.adapter-build.json'),
    JSON.stringify(summary, null, 2) + '\n',
  );
  return summary;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [mcpName, version, packageDir, outputDir, dryRunArg] = args;
  if (!mcpName || !version || !packageDir || !outputDir) {
    process.stderr.write(
      'Usage: tsx src/adapters/n8n-adapter/run-adapter-build.ts <mcp_name> <version> <package_dir> <output_dir> [dry_run]\n',
    );
    return 2;
  }
  const dryRun = dryRunArg === 'true' || dryRunArg === '1';
  try {
    const summary = await runAdapterBuild({ mcpName, version, packageDir, outputDir, dryRun });
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return 0;
  } catch (err) {
    process.stderr.write(`[run-adapter-build] ${(err as Error).message}\n`);
    return 1;
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  void main().then((code) => process.exit(code));
}
