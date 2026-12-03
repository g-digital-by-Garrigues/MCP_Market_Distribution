import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { compareTrees, describeDifference, isIdentical, loadN8nMirrorRepoUrl, syncMirror } from './n8n-mirror.js';

// Writes a product's `n8n-node/` folder into a checkout of its mirror repository, or
// checks that the two are already the same (see n8n-mirror.ts).
//
//   pnpm tsx src/adapters/n8n-adapter/sync-n8n-mirror.ts <mcp_name> <mirror_checkout>
//       Makes the checkout hold exactly pending-to-publish/<mcp_name>/n8n-node/.
//       Commit and push are yours: review the diff first.
//
//   pnpm tsx src/adapters/n8n-adapter/sync-n8n-mirror.ts --verify <node_dir> <mirror_checkout>
//       Changes nothing. Exits 1 unless both trees are the same bytes. This is what
//       the publish runs before it publishes from the mirror.

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === '--verify') {
    const [, nodeDir, mirrorDir] = args;
    if (!nodeDir || !mirrorDir) {
      process.stderr.write('Usage: sync-n8n-mirror.ts --verify <node_dir> <mirror_checkout>\n');
      return 2;
    }
    const diff = await compareTrees(path.resolve(nodeDir), path.resolve(mirrorDir));
    if (isIdentical(diff)) {
      process.stdout.write('The mirror holds exactly the node that is about to be published.\n');
      return 0;
    }
    process.stderr.write(
      `The mirror repository does not hold the node that is about to be published (${describeDifference(diff)}). ` +
        'Publishing now would attest source that is not the source. Sync the mirror from the MCP repo at this version ' +
        '(`pnpm tsx src/adapters/n8n-adapter/sync-n8n-mirror.ts <mcp_name> <mirror_checkout>`), merge it, and move the ' +
        'mirror tag to that commit before retrying.\n',
    );
    return 1;
  }

  const [mcpName, mirrorDir] = args;
  if (!mcpName || !mirrorDir) {
    process.stderr.write('Usage: sync-n8n-mirror.ts <mcp_name> <mirror_checkout>\n');
    return 2;
  }
  const repoRoot = process.cwd();
  const mirrorRepoUrl = await loadN8nMirrorRepoUrl(repoRoot, mcpName);
  if (!mirrorRepoUrl) {
    process.stderr.write(
      `'${mcpName}' declares no n8n_mirror_repo_url in mcp-pipeline.yaml, so its node is published from the MCP repo and there is nothing to sync.\n`,
    );
    return 1;
  }
  const nodeDir = path.join(repoRoot, 'pending-to-publish', mcpName, 'n8n-node');
  const changed = await syncMirror(nodeDir, path.resolve(mirrorDir));
  process.stdout.write(
    isIdentical(changed)
      ? `${mirrorDir} already held exactly ${path.relative(repoRoot, nodeDir)} — nothing to do.\n`
      : `${mirrorDir} now holds exactly ${path.relative(repoRoot, nodeDir)} (${describeDifference(changed)}). Review, commit and push it to ${mirrorRepoUrl}.\n`,
  );
  return 0;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`[sync-n8n-mirror] ${(err as Error).message}\n`);
      process.exit(1);
    },
  );
}
