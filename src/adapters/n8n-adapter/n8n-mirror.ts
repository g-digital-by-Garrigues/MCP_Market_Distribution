import { promises as fs } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { mcpPipelineConfigSchema } from '../../schemas/mcp-pipeline-config.schema.js';

// The node's mirror repository.
//
// n8n's review of GoCertius 2.1.2 (2026-12-03): "The node is published from n8n-node/
// inside a repository whose root is a separate MCP server project. Our verification
// tooling expects each published package to have its own dedicated repository laid out
// like n8n-nodes-starter."
//
// The node's code keeps living where it is generated — `n8n-node/` in the MCP source
// repo. What changes is where the package is PUBLISHED from. n8n reaches a package's
// source through its npm provenance, and provenance names the repository whose
// workflow ran `npm publish`. So each product gets a mirror repository that holds an
// exact copy of `n8n-node/` at its root, and the node is published from there.
//
// "Exact copy" is the whole design. The mirror is never edited: it is written by
// `sync-n8n-mirror.ts` from the folder, and the publish refuses to run unless the
// tree it is about to publish, the folder and the mirror are the same bytes. A mirror
// that could drift would be a second source of truth, and the published package would
// attest source that is not the source.
//
// A product opts in with `n8n_mirror_repo_url` in mcp-pipeline.yaml. Without it
// nothing here applies and the node is published from the MCP repo as before.

/** `owner/repo` of a GitHub URL, lower-cased: GitHub treats both as case-insensitive. */
export function ownerRepoOf(url: string): string {
  return url
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** The product's mirror repository URL, or undefined when it has none. */
export async function loadN8nMirrorRepoUrl(repoRoot: string, mcpName: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(repoRoot, 'mcp-pipeline.yaml'), 'utf8');
  } catch (err) {
    // No registry beside the product (unit fixtures, ad-hoc trees): no mirror.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const parsed = mcpPipelineConfigSchema.safeParse(yaml.load(raw));
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`mcp-pipeline.yaml failed schema validation: ${detail}`);
  }
  return parsed.data.mcps[mcpName]?.n8n_mirror_repo_url;
}

/**
 * Who may publish the node, given who is running.
 *
 * - No mirror: nothing changes.
 * - The mirror is running: it publishes the node and nothing else. The server's
 *   stores are not its business, whatever `track` it was dispatched with.
 * - Anyone else is running a real publish: the node is left out. Published from the
 *   MCP repo it would carry that repo's provenance — the very thing n8n refused.
 * - Anyone else is running a dry-run: the node's gates still run. Nothing is
 *   published, and it keeps the regression sweep covering the node.
 *
 * Mutates `runSet`; returns whether the caller is the mirror.
 */
export function applyMirrorRouting(
  runSet: Set<string>,
  opts: { mirrorRepoUrl: string | undefined; callerRepository: string | undefined; dryRun: boolean },
): { callerIsMirror: boolean } {
  if (!opts.mirrorRepoUrl) return { callerIsMirror: false };
  const callerIsMirror =
    !!opts.callerRepository && opts.callerRepository.toLowerCase() === ownerRepoOf(opts.mirrorRepoUrl);
  if (callerIsMirror) {
    for (const id of [...runSet]) if (id !== 'n8n') runSet.delete(id);
  } else if (!opts.dryRun) {
    runSet.delete('n8n');
  }
  return { callerIsMirror };
}

// --- Keeping the mirror identical to the folder ----------------------------------

/** Never part of the node's source, wherever it shows up. */
const NOT_SOURCE = new Set(['.git', 'node_modules', 'dist']);

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (NOT_SOURCE.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) out.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  }
  await walk(root);
  return out.sort();
}

export interface TreeDifference {
  /** In the source folder, absent from the mirror. */
  missing: string[];
  /** In the mirror, absent from the source folder. */
  extra: string[];
  /** In both, with different bytes. */
  changed: string[];
}

/** Byte-level difference between the node folder and a checkout of its mirror. */
export async function compareTrees(sourceDir: string, mirrorDir: string): Promise<TreeDifference> {
  const [source, mirror] = await Promise.all([listFiles(sourceDir), listFiles(mirrorDir)]);
  const inMirror = new Set(mirror);
  const inSource = new Set(source);
  const changed: string[] = [];
  for (const rel of source.filter((f) => inMirror.has(f))) {
    const [a, b] = await Promise.all([
      fs.readFile(path.join(sourceDir, rel)),
      fs.readFile(path.join(mirrorDir, rel)),
    ]);
    if (!a.equals(b)) changed.push(rel);
  }
  return {
    missing: source.filter((f) => !inMirror.has(f)),
    extra: mirror.filter((f) => !inSource.has(f)),
    changed,
  };
}

export function isIdentical(diff: TreeDifference): boolean {
  return diff.missing.length === 0 && diff.extra.length === 0 && diff.changed.length === 0;
}

export function describeDifference(diff: TreeDifference): string {
  const part = (label: string, files: string[]): string[] =>
    files.length === 0 ? [] : [`${label}: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ` … (+${files.length - 10})` : ''}`];
  return [
    ...part('missing from the mirror', diff.missing),
    ...part('only in the mirror', diff.extra),
    ...part('different', diff.changed),
  ].join('; ');
}

/**
 * Makes `mirrorDir` (a checkout of the mirror) hold exactly the node folder: every
 * file the folder has, and none it does not. `.git` is the only thing left alone.
 * Returns what it changed, so the caller can tell a no-op from a real update.
 */
export async function syncMirror(sourceDir: string, mirrorDir: string): Promise<TreeDifference> {
  const before = await compareTrees(sourceDir, mirrorDir);
  for (const rel of before.extra) await fs.rm(path.join(mirrorDir, rel), { force: true });
  for (const rel of [...before.missing, ...before.changed]) {
    const target = path.join(mirrorDir, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(sourceDir, rel), target);
  }
  // Directories emptied by the removals above would survive as clutter.
  async function prune(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || NOT_SOURCE.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      await prune(abs);
      if ((await fs.readdir(abs)).length === 0) await fs.rmdir(abs);
    }
  }
  await prune(mirrorDir);
  return before;
}
