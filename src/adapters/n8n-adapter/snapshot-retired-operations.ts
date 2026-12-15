import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildN8nNodeSpec } from './build-node-spec.js';
import {
  loadPinnedDefaults,
  loadRetiredOperations,
  parseRetiredOperations,
  retiredOperationsPath,
  RETIRED_OPERATIONS_DIR,
} from './retired-operations.js';
import type { N8nNodeSpec, N8nRetiredOperation } from './types.js';

// Records operations a product retired from its node, so the node versions that had
// them keep them (see retired-operations.ts).
//
// The operation is rebuilt from the LAST SOURCE TREE THAT STILL HAD IT, with the
// adapter as it is today — the same code path that renders every live operation — and
// written to templates/n8n-adapter/retired-operations/<mcp>.json. Nothing is typed by
// hand: the fields, the URL and the description are the ones that tree emits.
//
// Usage (from the pipeline root, with pending-to-publish/<mcp> checked out — its
// .distribution.yaml is the one read):
//
//   git -C <product clone> archive v<last version that had it> | tar -x -C /tmp/old
//   (cd /tmp/old && npm ci && npm run build)
//   pnpm tsx src/adapters/n8n-adapter/snapshot-retired-operations.ts \
//     <mcp_name> /tmp/old <last_node_version> <retired_in> <operation> [<operation> …]
//
//   last_node_version  the highest node version that keeps the operation. For the
//                      first retirement of a product that is 1.
//   retired_in         the product version whose node first shipped without it.
//
// Re-running it for an operation already recorded replaces that entry.

export function snapshotRetiredOperation(
  spec: N8nNodeSpec,
  name: string,
  lastVersion: number,
  retiredIn: string,
): N8nRetiredOperation {
  const op = spec.operations.find((o) => o.name === name);
  if (!op) {
    throw new Error(
      `Operation '${name}' is not in the node this source tree produces. It has: ${spec.operations.map((o) => o.name).join(', ')}`,
    );
  }
  const resource = spec.resources?.find((r) => r.operations.some((o) => o.name === name));
  const json = spec.jsonProperties?.find((j) => j.operation === name);
  const optionalDefaults = spec.optionalDefaults?.find((o) => o.operation === name)?.defaults;
  const basePrefix = spec.operationBasePrefix?.find((o) => o.operation === name)?.prefix;
  const autoIdField = spec.autoIdOutputFields?.find((o) => o.operation === name)?.fieldName;
  const preflightGuards = spec.preflightGuards?.find((o) => o.operation === name)?.guards;
  return {
    lastVersion,
    retiredIn,
    ...(resource ? { resource: { value: resource.value, displayName: resource.displayName } } : {}),
    operation: {
      name: op.name,
      displayName: op.displayName,
      ...(op.actionLabel ? { actionLabel: op.actionLabel } : {}),
      description: op.description,
      properties: op.properties,
      ...(op.additionalFields ? { additionalFields: op.additionalFields } : {}),
      httpMethod: op.httpMethod,
      httpUrlTemplate: op.httpUrlTemplate,
      ...(op.customAnnotation ? { customAnnotation: true } : {}),
    },
    ...(optionalDefaults ? { optionalDefaults } : {}),
    ...(json ? { jsonNames: json.names } : {}),
    ...(json && json.textNames.length > 0 ? { jsonTextNames: json.textNames } : {}),
    ...(basePrefix ? { basePrefix } : {}),
    ...(autoIdField ? { autoIdField } : {}),
    ...(preflightGuards ? { preflightGuards } : {}),
  };
}

async function main(): Promise<number> {
  const [mcpName, oldPackageDir, lastVersionArg, retiredIn, ...names] = process.argv.slice(2);
  const lastVersion = Number(lastVersionArg);
  if (!mcpName || !oldPackageDir || !Number.isInteger(lastVersion) || lastVersion < 1 || !retiredIn || names.length === 0) {
    process.stderr.write(
      'Usage: tsx src/adapters/n8n-adapter/snapshot-retired-operations.ts <mcp_name> <old_package_dir> <last_node_version> <retired_in> <operation> [<operation> …]\n',
    );
    return 2;
  }
  // `retiredOperations: []` — the old tree still exposes what we are about to record,
  // and the registry would (rightly) refuse an operation that is both live and retired.
  // `pinnedDefaults: []` — they were written for today's node, not for the old tree.
  const { spec } = await buildN8nNodeSpec({
    repoRoot: process.cwd(),
    packageDir: path.resolve(oldPackageDir),
    mcpName,
    version: retiredIn,
    retiredOperations: [],
    pinnedDefaults: [],
  });
  const fresh = names.map((name) => snapshotRetiredOperation(spec, name, lastVersion, retiredIn));
  const existing = await loadRetiredOperations(mcpName);
  const replaced = existing.filter((e) => names.includes(e.operation.name)).map((e) => e.operation.name);
  const retired = [...existing.filter((e) => !names.includes(e.operation.name)), ...fresh].sort((a, b) =>
    a.operation.name.localeCompare(b.operation.name, 'en'),
  );
  const filePath = retiredOperationsPath(mcpName);
  // The file also holds the pinned dropdown defaults: rewrite it with them.
  const defaults = await loadPinnedDefaults(mcpName);
  const doc = { schema_version: 1, mcp_name: mcpName, retired, ...(defaults.length > 0 ? { defaults } : {}) };
  // Round-trip through the loader's own check before anything is written.
  parseRetiredOperations(JSON.parse(JSON.stringify(doc)), mcpName, filePath);
  await fs.mkdir(RETIRED_OPERATIONS_DIR, { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  process.stdout.write(
    `${path.relative(process.cwd(), filePath)}: recorded ${fresh.map((f) => f.operation.name).join(', ')}` +
      (replaced.length > 0 ? ` (replaced: ${replaced.join(', ')})` : '') +
      ` — ${retired.length} retired operation${retired.length === 1 ? '' : 's'} in total.\n`,
  );
  return 0;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`[snapshot-retired-operations] ${(err as Error).message}\n`);
      process.exit(1);
    },
  );
}
