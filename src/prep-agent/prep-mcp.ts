import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import {
  mcpPipelineConfigSchema,
  type McpPipelineConfig,
  type McpEntry,
} from '../schemas/mcp-pipeline-config.schema.js';
import {
  loadDistributionConfig,
  DistributionConfigError,
} from '../distribution/load-distribution-config.js';
import { validateSourceFolder } from '../validators/validate-source-folder.js';
import { generateEnvironmentVariables } from '../generators/generate-environment-variables.js';
import { generateServerJson } from '../generators/generate-server-json.js';
import {
  generateAllInstallBlocks,
  SUPPORTED_CLIENT_IDS,
} from '../generators/generate-install-block.js';
import { generateReadme } from '../generators/generate-readme.js';
import { readEmittedEnvDefaults } from '../utils/read-emitted-env-defaults.js';
import { ensureSkillBundle } from '../generators/ensure-skill-bundle.js';
import { createReleaseTag } from '../state/create-release-tag.js';
import { safeStableStringify } from '../utils/stable-stringify.js';
import { runAdapterBuild, isRecoverableAdapterFailure } from '../adapters/n8n-adapter/run-adapter-build.js';

export interface PrepMcpOptions {
  mcpName: string;
  repoRoot: string;
  skipCommit?: boolean;
  skipTag?: boolean;
}

export interface PrepMcpArtifact {
  relativePath: string;
  bytes: number;
}

export interface PrepMcpResult {
  mcpName: string;
  version: string;
  artifacts: PrepMcpArtifact[];
  tagName: string | null;
  commitSha: string | null;
}

export interface PrepMcpStepError {
  step: string;
  cause: string;
  action: string;
}

export class PrepMcpError extends Error {
  readonly step: string;
  readonly cause: string;
  readonly action: string;
  constructor(step: string, cause: string, action: string) {
    super(`[${step}] ${cause}`);
    this.name = 'PrepMcpError';
    this.step = step;
    this.cause = cause;
    this.action = action;
  }
  toReport(): PrepMcpStepError {
    return { step: this.step, cause: this.cause, action: this.action };
  }
}

async function loadConfig(repoRoot: string): Promise<McpPipelineConfig> {
  const configPath = path.join(repoRoot, 'mcp-pipeline.yaml');
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch {
    throw new PrepMcpError(
      'load-config',
      `mcp-pipeline.yaml not found at ${configPath}.`,
      'Run /prep-mcp from the pipeline repo root, or create mcp-pipeline.yaml.',
    );
  }
  const parsed = yaml.load(raw);
  const result = mcpPipelineConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new PrepMcpError(
      'load-config',
      `mcp-pipeline.yaml failed schema validation: ${result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
      'Fix the offending fields in mcp-pipeline.yaml and re-run /prep-mcp.',
    );
  }
  return result.data;
}

function resolveEntry(config: McpPipelineConfig, mcpName: string): McpEntry {
  const entry = config.mcps[mcpName];
  if (!entry) {
    throw new PrepMcpError(
      'load-config',
      `mcp-pipeline.yaml has no entry for '${mcpName}'.`,
      `Add an mcps['${mcpName}'] entry, or pick one of: ${Object.keys(config.mcps).join(', ') || '(none defined yet)'}.`,
    );
  }
  return entry;
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Files an earlier pipeline version wrote into the product repo and this one no longer
 * produces. /prep-mcp deletes them so they do not linger with a stale version.
 * `smithery.yaml`: Smithery closed its publishing on 2026-10-31.
 */
export const RETIRED_ARTIFACTS: readonly string[] = ['smithery.yaml'];

async function writeFileSafely(filePath: string, content: string): Promise<number> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return Buffer.byteLength(content, 'utf8');
}

function gitInRepo(
  repoRoot: string,
  args: readonly string[],
  input?: string,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    input,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? '',
  };
}

export async function prepMcp(opts: PrepMcpOptions): Promise<PrepMcpResult> {
  const { mcpName, repoRoot, skipCommit = false, skipTag = false } = opts;

  const config = await loadConfig(repoRoot);
  resolveEntry(config, mcpName); // ensure repo_url entry exists; per-MCP fields come from .distribution.yaml
  const mcpFolder = path.join(repoRoot, 'pending-to-publish', mcpName);

  let distribution;
  try {
    distribution = await loadDistributionConfig(repoRoot, mcpName);
  } catch (err) {
    if (err instanceof DistributionConfigError) {
      throw new PrepMcpError(
        'load-config',
        err.message,
        `Add a valid .distribution.yaml at the root of the ${mcpName} source repo, re-clone, and re-run /prep-mcp.`,
      );
    }
    throw err;
  }

  // Step 1: source validation (Story 1.3)
  const sourceReport = await validateSourceFolder({
    folder: mcpFolder,
    expectedMcpName: distribution.reverse_dns_name,
  });
  if (sourceReport.hasMissing) {
    const missing = sourceReport.checks
      .filter((c) => c.status === 'missing')
      .map((c) => `  • ${c.name}: ${c.remediation ?? '(no remediation provided)'}`)
      .join('\n');
    throw new PrepMcpError(
      'validate-source',
      `Source folder '${mcpFolder}' is missing required elements:\n${missing}`,
      'Fix the missing elements above and re-run /prep-mcp.',
    );
  }

  // Step 2: version from package.json (v1 — engineer-managed; Story 1.4 used in CI when commits are available)
  const sourcePkgPath = path.join(mcpFolder, 'package.json');
  const sourcePkgInitial = await readJson(sourcePkgPath);
  const version = sourcePkgInitial.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new PrepMcpError(
      'resolve-version',
      `package.json#version is missing or not semver in ${sourcePkgPath}.`,
      'Set a valid semver value (e.g., "1.0.0") in package.json#version.',
    );
  }

  // Step 3: env vars manifest (Story 1.5)
  const envExamplePath = path.join(mcpFolder, '.env.example');
  const envExampleContent = await fs.readFile(envExamplePath, 'utf8');
  const envManifest = generateEnvironmentVariables({
    envExampleContent,
    credentialHelpUrl: distribution.credential_help_url,
  });

  // Step 4: server.json (Story 1.6)
  // Normalise the identifier: if npm_package_name is unscoped (e.g.
  // "mcp-gocertius" rather than "@g-digital/mcp-gocertius"), prepend
  // npm_scope so the registry identifier matches the published package.
  const fullPackageName = distribution.npm_package_name.startsWith('@')
    ? distribution.npm_package_name
    : `${distribution.npm_scope}/${distribution.npm_package_name}`;
  const serverJson = await generateServerJson({
    config: {
      reverse_dns_name: distribution.reverse_dns_name,
      npm_package_name: fullPackageName,
      mcp_schema_version: config.mcp_schema_version,
      ...(distribution.remote_mcp_url ? { remote_mcp_url: distribution.remote_mcp_url } : {}),
    },
    packageJson: sourcePkgInitial as {
      description?: string;
      repository?: string | { type?: string; url: string };
    },
    environmentVariables: envManifest.environmentVariables,
    version,
  });

  // Step 5 (retired): smithery.yaml. Smithery closed its publishing on 2026-10-31
  // (API, accounts and CLI gone; see https://smithery.ai/future), so the pipeline no
  // longer publishes there and no longer writes the file. A copy left by an earlier
  // bump is removed below, so a product repo does not keep a stale config for a
  // store we no longer reach.

  // Step 6: install blocks (Story 1.8)
  //
  // Story 18.5: a required non-secret must ship as a usable value, not a bare "".
  // The default is DECLARED by generation in `.distribution.yaml#api_base_url` (never
  // authored here — the pipeline may not carry a per-product API host). The n8n
  // adapter build below reads the same declaration, so both consumers agree.
  const emittedDefaults = readEmittedEnvDefaults(distribution);
  const installBlocks = await generateAllInstallBlocks({
    config: {
      reverse_dns_name: distribution.reverse_dns_name,
      npm_package_name: fullPackageName,
      credential_help_url: distribution.credential_help_url,
    },
    environmentVariables: envManifest.environmentVariables,
    emittedDefaults,
  });

  // Step 7: README (Story 1.9 + generator README split)
  // Prefer the source-owned README.template.md (markers intact) when the
  // generator emits it; fall back to README.md for hand-authored MCPs
  // (e.g. ead-factory). The assembled output is always written to README.md.
  const readmeTemplatePath = path.join(mcpFolder, 'README.template.md');
  let sourceReadme: string;
  try {
    sourceReadme = await fs.readFile(readmeTemplatePath, 'utf8');
  } catch {
    sourceReadme = await fs.readFile(path.join(mcpFolder, 'README.md'), 'utf8');
  }
  const readme = generateReadme({
    sourceReadme,
    installBlocks,
    environmentVariables: envManifest.environmentVariables,
  });

  // Step 8: ensure skill bundle in package.json (Story 1.10)
  const { packageJson: updatedPkg } = ensureSkillBundle({ packageJson: sourcePkgInitial });

  // Write all artifacts to the source folder
  const artifacts: PrepMcpArtifact[] = [];
  const writes: Array<[string, string]> = [
    ['server.json', serverJson.json + '\n'],
    ['README.md', readme.markdown],
    ['environmentVariables.json', safeStableStringify(envManifest, 2) + '\n'],
    ['package.json', safeStableStringify(updatedPkg, 2) + '\n'],
  ];
  for (const [rel, content] of writes) {
    const bytes = await writeFileSafely(path.join(mcpFolder, rel), content);
    artifacts.push({ relativePath: rel, bytes });
  }
  for (const clientId of SUPPORTED_CLIENT_IDS) {
    const rel = path.join('install-blocks', `${clientId}.md`);
    const block = installBlocks[clientId];
    const bytes = await writeFileSafely(path.join(mcpFolder, rel), block.markdown);
    artifacts.push({ relativePath: rel.replace(/\\/g, '/'), bytes });
  }
  // Retired artifacts: delete them if an earlier bump left them (the commit below
  // stages the whole clone, so the deletion lands in the same commit).
  for (const rel of RETIRED_ARTIFACTS) {
    await fs.rm(path.join(mcpFolder, rel), { force: true });
  }

  // Step 8b: generate n8n adapter source into n8n-node/ (when n8n is a target)
  // This ensures each bump PR contains the TypeScript source that produces the
  // published npm package, satisfying the n8n Creator Portal source-verifiability
  // requirement (package.json#repository.directory = "n8n-node").
  if (Array.isArray(distribution.track_b_targets) && distribution.track_b_targets.includes('n8n')) {
    const adapterTmp = path.join(mcpFolder, '..', `.n8n-adapter-tmp-${mcpName}`);
    try {
      await runAdapterBuild({
        mcpName,
        version,
        packageDir: mcpFolder,
        outputDir: adapterTmp,
        dryRun: false,
        repoRoot,
        // Only matters for a node with its own repository: its lockfile is rewritten
        // here, at prep, and kept as-is by the publish.
        refreshLockfile: true,
      });
    } catch (err) {
      // Two different things used to land here and get the same shrug.
      //
      // Recoverable (#202's reason for the catch-all, kept): the source MCP could not
      // be LAUNCHED — unbuilt dist/, missing deps, a dev box. The bump's server.json /
      // README / install blocks are already written and valid, so the
      // operator keeps them and re-runs once the MCP builds.
      //
      // Everything else is the adapter REFUSING a contract it cannot honour: an
      // unmatched auth style (FR61), an operation that fell back to the wrong resource
      // (Story 18.4), an unparseable .github/RELEASE_NOTES.md (Story 18.7). Swallowing
      // those removed the whole connector tree from the bump and still exited 0 —
      // review finding F19, and the exact fail-open FR59 forbids. They now stop the
      // bump, here, where the operator can read them.
      if (!isRecoverableAdapterFailure(err)) {
        throw new PrepMcpError(
          'generate-n8n-adapter',
          `The n8n adapter refused to build '${mcpName}': ${(err as Error).message}`,
          'Fix the contract the message names (the emitted .env.example, the tool that matched no resource, or .github/RELEASE_NOTES.md) and re-run /prep-mcp. Publishing this bump without n8n-node/ would ship an MCP release whose n8n connector is silently missing.',
        );
      }
      process.stderr.write(
        `[prep-mcp] Warning: could not launch '${mcpName}' to build the n8n adapter — n8n-node/ will be absent from this bump. Error: ${(err as Error).message}\n`,
      );
    } finally {
      await fs.rm(adapterTmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Step 9: commit
  //
  // WHERE this commits matters, and it changed with the v1.1 per-repo model.
  //
  // Under v1.0 every MCP lived as plain files inside `pending-to-publish/` in THIS
  // repo, so committing here captured the artifacts. Under v1.1 each MCP is its own
  // source repo, cloned into `pending-to-publish/<mcp>` — so committing in the
  // pipeline repo captures only the gitlink pointer (`pending-to-publish/<mcp> | 2 +-`)
  // and leaves every regenerated artifact uncommitted in the clone. The tag then lands
  // on a pipeline commit that publishes nothing, while the source repo — the one
  // `publish.yml` clones at `v<version>` — never got the bump at all.
  //
  // So: commit (and tag) inside the source clone when there is one, and fall back to
  // the pipeline repo for the v1.0-style layout that the tests still exercise.
  const sourceIsOwnRepo = await fs
    .stat(path.join(mcpFolder, '.git'))
    .then(() => true)
    .catch(() => false);
  const commitRoot = sourceIsOwnRepo ? mcpFolder : repoRoot;

  let commitSha: string | null = null;
  if (!skipCommit) {
    // In its own repo everything under the clone is the release; in the v1.0 layout
    // only this MCP's folder is.
    const stagePaths = sourceIsOwnRepo ? ['.'] : [path.join('pending-to-publish', mcpName)];
    const add = gitInRepo(commitRoot, ['add', '--', ...stagePaths]);
    if (add.status !== 0) {
      throw new PrepMcpError(
        'commit',
        `git add failed: ${add.stderr.trim()}`,
        'Resolve git state (e.g., conflicts, missing repo) and re-run /prep-mcp.',
      );
    }
    const statusOut = gitInRepo(commitRoot, ['status', '--porcelain', '--', ...stagePaths]);
    if (statusOut.stdout.trim().length === 0) {
      // No changes to commit — artifacts already match disk, treat as success-no-op
    } else {
      const summary = `chore(${mcpName}): prep v${version} artifacts\n\n${artifacts.map((a) => `- ${a.relativePath} (${a.bytes} bytes)`).join('\n')}\n`;
      const commit = gitInRepo(commitRoot, ['commit', '--file=-'], summary);
      if (commit.status !== 0) {
        throw new PrepMcpError(
          'commit',
          `git commit failed: ${commit.stderr.trim()}`,
          'Resolve git state and re-run /prep-mcp.',
        );
      }
      const revparse = gitInRepo(commitRoot, ['rev-parse', 'HEAD']);
      commitSha = revparse.stdout.trim() || null;
    }
  }

  // Step 10: tag (Story 1.11)
  let tagName: string | null = null;
  if (!skipTag) {
    const result = createReleaseTag({
      version,
      summaryLines: artifacts.map((a) => a.relativePath),
      cwd: commitRoot,
    });
    tagName = result.tagName;
  }

  return { mcpName, version, artifacts, tagName, commitSha };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length < 1 || args[0]?.startsWith('-')) {
    process.stderr.write(
      'Usage: tsx src/prep-agent/prep-mcp.ts <mcp-name> [--skip-commit] [--skip-tag]\n',
    );
    return 2;
  }
  const mcpName = args[0] as string;
  const skipCommit = args.includes('--skip-commit');
  const skipTag = args.includes('--skip-tag');

  try {
    const result = await prepMcp({
      mcpName,
      repoRoot: process.cwd(),
      skipCommit,
      skipTag,
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  } catch (err) {
    if (err instanceof PrepMcpError) {
      process.stderr.write(JSON.stringify(err.toReport(), null, 2) + '\n');
      return 1;
    }
    process.stderr.write(
      JSON.stringify(
        {
          step: 'unknown',
          cause: (err as Error).message ?? String(err),
          action: 'Inspect the stack trace and re-run /prep-mcp once the underlying issue is fixed.',
        },
        null,
        2,
      ) + '\n',
    );
    return 1;
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  void main().then((code) => process.exit(code));
}
