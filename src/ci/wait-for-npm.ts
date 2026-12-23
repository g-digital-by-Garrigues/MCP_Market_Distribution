import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { loadDistributionConfig } from '../distribution/load-distribution-config.js';

// npm accepts a publish and serves the version some minutes later: 4 min 20 s for EAD
// Factory 1.7.0 on 2026-12-23. Until then the official registry refuses the server ("version
// was not found") and the npx check cannot install it. publish-npm waits here, so every job
// that needs the package starts when it is there.

export interface WaitForNpmOptions {
  packageName: string;
  version: string;
  timeoutMs?: number;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitForNpmResult {
  visible: boolean;
  waited_ms: number;
}

/** Waits until npm lists the version in the document that `npm install` and `npx` read. */
export async function waitForNpm(opts: WaitForNpmOptions): Promise<WaitForNpmResult> {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const intervalMs = opts.intervalMs ?? 15_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const base = `https://registry.npmjs.org/${opts.packageName.replace('/', '%2F')}`;
  const start = now();

  const listed = async (): Promise<boolean> => {
    try {
      // The registry asks for the version itself; npm install reads the abbreviated document.
      // They are cached apart, so both have to know it.
      const one = await fetchImpl(`${base}/${opts.version}`, { signal: AbortSignal.timeout(15_000) });
      if (!one.ok) return false;
      const all = await fetchImpl(base, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!all.ok) return false;
      const body = (await all.json()) as { versions?: Record<string, unknown> };
      return Object.hasOwn(body.versions ?? {}, opts.version);
    } catch {
      return false; // A network fault is one more "not yet": the deadline decides.
    }
  };

  for (;;) {
    if (await listed()) return { visible: true, waited_ms: now() - start };
    if (now() - start + intervalMs > timeoutMs) return { visible: false, waited_ms: now() - start };
    await sleep(intervalMs);
  }
}

async function main(): Promise<number> {
  const [mcpName, version] = process.argv.slice(2);
  if (!mcpName || !version) {
    process.stderr.write('Usage: wait-for-npm.ts <mcp_name> <version>\n');
    return 2;
  }
  const config = await loadDistributionConfig(process.cwd(), mcpName);
  const raw = config.npm_package_name;
  const packageName = raw.startsWith('@') ? raw : `${config.npm_scope}/${raw}`;
  const result = await waitForNpm({ packageName, version });
  process.stdout.write(`${JSON.stringify({ package: packageName, version, ...result })}\n`);
  if (!result.visible) {
    // The package IS published: failing here would mark npm as failed and skip the rest.
    process.stdout.write(
      `::warning::npm accepted ${packageName}@${version} but does not serve it yet. The official registry and the npx check may fail; retry them when it does.\n`,
    );
  }
  return 0;
}

if (
  typeof process.argv[1] === 'string' &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
) {
  void main().then((code) => process.exit(code));
}
