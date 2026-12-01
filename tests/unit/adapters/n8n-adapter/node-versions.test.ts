import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BuildN8nNodeSpecError } from '../../../../src/adapters/n8n-adapter/build-node-spec.js';
import { generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
  droppedFromReleasedNode,
  loadRetiredOperations,
  nodeVersions,
  parseRetiredOperations,
  readReleasedNodeFacts,
  RetiredOperationsError,
} from '../../../../src/adapters/n8n-adapter/retired-operations.js';
import { assertNothingDroppedFromReleasedNode } from '../../../../src/adapters/n8n-adapter/run-adapter-build.js';
import { buildNodeVersionView } from '../../../../src/adapters/n8n-adapter/version-view.js';
import type {
  N8nNodeSpec,
  N8nOperationSpec,
  N8nRetiredOperation,
} from '../../../../src/adapters/n8n-adapter/types.js';
import { runTrackBLayer1 } from '../../../../src/gates/run-track-b-layer-1.js';

// n8n review, 2026-12-01, the same finding on all three products: "Version X removes
// the <operation> operation while the node stays at version: 1, so existing workflows
// that use it would break after the update. Please add a new node version instead
// (e.g. version: [1, 2]), keep the old behaviour available for v1 via
// displayOptions: { show: { '@version': [1] } }, and introduce the change in v2."
//
// These tests pin the three things that answer it: the node declares the versions,
// the old versions keep a retired operation whole (dropdown entry, fields, HTTP
// call), and a release that drops an operation WITHOUT recording it is refused
// before it can reach the reviewer again.

function op(name: string, displayName: string, urlTemplate = `/things/${name}/{id}`): N8nOperationSpec {
  return {
    name,
    displayName,
    description: `${displayName}.`,
    httpMethod: 'GET',
    httpUrlTemplate: urlTemplate,
    properties: [
      { name: 'id', displayName: 'ID', type: 'string', default: '', required: true, showForOperation: name },
    ],
  };
}

function retiredOp(
  name: string,
  displayName: string,
  resource: { value: string; displayName: string } | undefined,
  lastVersion = 1,
): N8nRetiredOperation {
  return { lastVersion, retiredIn: '2.1.0', ...(resource ? { resource } : {}), operation: op(name, displayName) };
}

const CASE_FILE = { value: 'caseFile', displayName: 'Case File' };
const ID_VERIFICATION = { value: 'idVerification', displayName: 'Identity Verification' };

/** A resource-grouped node: Case File (create, get) and Evidence (get). */
function groupedSpec(retired?: N8nRetiredOperation[]): N8nNodeSpec {
  const caseFileCreate = op('case_file_create', 'Create Case File');
  const caseFileGet = op('case_file_get', 'Get Case File');
  const evidenceGet = op('evidence_get', 'Get Evidence');
  return {
    packageName: '@g-digital/n8n-nodes-test',
    sourceMcpPackageName: '@g-digital/mcp-test',
    version: '2.1.2',
    className: 'Test',
    displayName: 'Test',
    description: 'Test connector for n8n.',
    nodeName: 'test',
    paramName: 'test',
    resourceDisplayName: 'Test',
    credentialClassName: 'TestApi',
    credentialParamName: 'testApi',
    sourceRepoUrl: 'https://github.com/test/test',
    credentialAcquisitionUrl: 'https://example.com/get-an-account',
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    authStyle: 'user-key',
    defaultApiBaseUrl: 'https://api.example.com',
    credentials: [
      { envName: 'MCP_AUTH_USER_KEY', propName: 'userKey', displayName: 'User Key', isSecret: true, isRequired: true },
    ],
    operations: [caseFileCreate, caseFileGet, evidenceGet],
    resources: [
      { ...CASE_FILE, operations: [caseFileCreate, caseFileGet] },
      { value: 'evidence', displayName: 'Evidence', operations: [evidenceGet] },
    ],
    ...(retired ? { retiredOperations: retired } : {}),
  };
}

function flatSpec(retired?: N8nRetiredOperation[]): N8nNodeSpec {
  const { resources: _resources, ...rest } = groupedSpec(retired);
  return rest;
}

describe('nodeVersions', () => {
  it('is [1] for a product that never retired anything', () => {
    expect(nodeVersions(undefined)).toEqual([1]);
    expect(nodeVersions([])).toEqual([1]);
  });

  it('adds the version in which the retired operations are gone', () => {
    expect(nodeVersions([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)])).toEqual([1, 2]);
  });

  it('grows by one per generation of retirements, never per operation', () => {
    expect(
      nodeVersions([
        retiredOp('a_one', 'A One', CASE_FILE, 1),
        retiredOp('a_two', 'A Two', CASE_FILE, 1),
        retiredOp('b_one', 'B One', CASE_FILE, 2),
      ]),
    ).toEqual([1, 2, 3]);
  });
});

describe('the retired-operations registry', () => {
  const doc = (retired: unknown[], mcp = 'test') => ({ schema_version: 1, mcp_name: mcp, retired });

  it('accepts a well-formed entry', () => {
    const entry = retiredOp('case_file_delete', 'Delete Case File', CASE_FILE);
    expect(parseRetiredOperations(doc([entry]), 'test', 'x.json')).toEqual([entry]);
  });

  it('refuses a registry written for another product', () => {
    expect(() => parseRetiredOperations(doc([], 'other'), 'test', 'x.json')).toThrow(RetiredOperationsError);
  });

  it('refuses the same operation recorded twice', () => {
    const entry = retiredOp('case_file_delete', 'Delete Case File', CASE_FILE);
    expect(() => parseRetiredOperations(doc([entry, entry]), 'test', 'x.json')).toThrow(/more than once/);
  });

  it('refuses a field that would render under a different operation', () => {
    const entry = retiredOp('case_file_delete', 'Delete Case File', CASE_FILE);
    entry.operation.properties[0]!.showForOperation = 'case_file_get';
    expect(() => parseRetiredOperations(doc([entry]), 'test', 'x.json')).toThrow(/showForOperation/);
  });

  it('refuses an entry that cannot be executed (no method or URL)', () => {
    const entry = retiredOp('case_file_delete', 'Delete Case File', CASE_FILE) as unknown as {
      operation: Record<string, unknown>;
    };
    entry.operation.httpMethod = 'STUB';
    expect(() => parseRetiredOperations(doc([entry]), 'test', 'x.json')).toThrow(RetiredOperationsError);
  });

  it('returns nothing for a product without a registry file', async () => {
    expect(await loadRetiredOperations('no-such-product')).toEqual([]);
  });

  // The operations n8n named in its review. They must stay recorded for good: removing
  // an entry re-creates the break it was recorded to prevent.
  it.each([
    ['gocertius', ['case_file_delete']],
    [
      'ead-enterprise-suite',
      [
        'case_file_delete',
        'id_verification_contract_url',
        'id_verification_list',
        'id_verification_video_create',
        'large_evidence_upload_initiate',
      ],
    ],
    ['ead-factory', ['notification_document_download_url_create']],
  ])('%s keeps the operations n8n flagged on node version 1', async (mcp, expected) => {
    const retired = await loadRetiredOperations(mcp);
    expect(retired.filter((r) => r.lastVersion >= 1).map((r) => r.operation.name)).toEqual(
      expect.arrayContaining(expected),
    );
  });

  it('EAD Factory keeps the manager path of its retired operation', async () => {
    // Multi-manager product: without the prefix the old node would call the gateway root.
    const [entry] = (await loadRetiredOperations('ead-factory')).filter(
      (r) => r.operation.name === 'notification_document_download_url_create',
    );
    expect(entry?.basePrefix).toBe('/notifications');
  });
});

describe('buildNodeVersionView', () => {
  it('renders a never-retired node exactly as before: version 1, nothing version-scoped', () => {
    const view = buildNodeVersionView(groupedSpec());
    expect(view.versionLiteral).toBe('1');
    expect(view.defaultVersionLine).toBe('');
    expect(view.resourceDropdowns).toHaveLength(1);
    expect(view.resourceDropdowns[0]!.displayOptionsLine).toBe('');
    expect(view.operationDropdowns.map((d) => d.headLines)).toEqual([
      "        noDataExpression: true,\n        displayOptions: { show: { resource: ['caseFile'] } },\n",
      "        noDataExpression: true,\n        displayOptions: { show: { resource: ['evidence'] } },\n",
    ]);
    expect(view.fieldOperations.every((o) => o.versionShow === '')).toBe(true);
  });

  it('splits only the dropdown whose list changed, one copy per version', () => {
    const view = buildNodeVersionView(groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]));
    expect(view.versionLiteral).toBe('[1, 2]');
    expect(view.defaultVersionLine).toBe('\n    defaultVersion: 2,');
    // The resources are the same on both versions: one unscoped Resource dropdown.
    expect(view.resourceDropdowns).toHaveLength(1);
    expect(view.resourceDropdowns[0]!.displayOptionsLine).toBe('');

    const caseFile = view.operationDropdowns.filter((d) => d.headLines.includes("resource: ['caseFile']"));
    expect(caseFile.map((d) => [d.headLines.match(/'@version': \[[\d, ]+\]/)?.[0], d.operations.map((o) => o.name)])).toEqual([
      ["'@version': [1]", ['case_file_create', 'case_file_delete', 'case_file_get']],
      ["'@version': [2]", ['case_file_create', 'case_file_get']],
    ]);
    // Evidence did not change: still one dropdown, on every version.
    const evidence = view.operationDropdowns.filter((d) => d.headLines.includes("resource: ['evidence']"));
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.headLines).not.toContain('@version');
  });

  it('keeps a resource that was retired whole on the versions that had it', () => {
    const view = buildNodeVersionView(
      groupedSpec([retiredOp('id_verification_list', 'List ID Verification', ID_VERIFICATION)]),
    );
    expect(
      view.resourceDropdowns.map((d) => [d.displayOptionsLine.trim(), d.options.map((o) => o.value)]),
    ).toEqual([
      ["displayOptions: { show: { '@version': [1] } },", ['caseFile', 'evidence', 'idVerification']],
      ["displayOptions: { show: { '@version': [2] } },", ['caseFile', 'evidence']],
    ]);
    const idVerification = view.operationDropdowns.filter((d) => d.headLines.includes("resource: ['idVerification']"));
    expect(idVerification).toHaveLength(1);
    expect(idVerification[0]!.headLines).toContain("'@version': [1], resource: ['idVerification']");
  });

  it('scopes the fields of a retired operation to the versions that keep it', () => {
    const view = buildNodeVersionView(
      groupedSpec([
        retiredOp('case_file_delete', 'Delete Case File', CASE_FILE, 1),
        retiredOp('case_file_archive', 'Archive Case File', CASE_FILE, 2),
      ]),
    );
    expect(view.versionLiteral).toBe('[1, 2, 3]');
    const show = Object.fromEntries(view.fieldOperations.map((o) => [o.name, o.versionShow]));
    expect(show.case_file_delete).toBe("'@version': [1], ");
    expect(show.case_file_archive).toBe("'@version': [1, 2], ");
    expect(show.case_file_get).toBe('');
    // Three distinct lists for Case File: v1 has both, v2 lost delete, v3 lost archive.
    const caseFile = view.operationDropdowns.filter((d) => d.headLines.includes("resource: ['caseFile']"));
    expect(caseFile.map((d) => d.operations.length)).toEqual([4, 3, 2]);
  });

  it('versions a flat Operation dropdown too', () => {
    const view = buildNodeVersionView(flatSpec([retiredOp('case_file_delete', 'Delete Case File', undefined)]));
    expect(view.resourceDropdowns).toEqual([]);
    expect(view.operationDropdowns.map((d) => d.headLines.trim())).toEqual([
      "displayOptions: { show: { '@version': [1] } },",
      "displayOptions: { show: { '@version': [2] } },",
    ]);
    expect(view.operationDropdowns[0]!.operations.map((o) => o.name)).toContain('case_file_delete');
    expect(view.operationDropdowns[1]!.operations.map((o) => o.name)).not.toContain('case_file_delete');
  });
});

describe('a node with a retired operation, rendered', () => {
  let outputDir: string;
  beforeEach(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-versions-'));
  });
  afterEach(async () => {
    await fs.rm(outputDir, { recursive: true, force: true });
  });

  const render = async (spec: N8nNodeSpec): Promise<{ node: string; readme: string; credentials: string }> => {
    await generateN8nNode({ spec, outputDir });
    return {
      node: await fs.readFile(path.join(outputDir, 'nodes/Test/Test.node.ts'), 'utf8'),
      readme: await fs.readFile(path.join(outputDir, 'README.md'), 'utf8'),
      credentials: await fs.readFile(path.join(outputDir, 'credentials/TestApi.credentials.ts'), 'utf8'),
    };
  };
  const withRetired = (): N8nNodeSpec =>
    groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]);

  it('declares both versions and makes the newest the default', async () => {
    const { node } = await render(withRetired());
    expect(node).toContain('\n    version: [1, 2],\n    defaultVersion: 2,\n');
  });

  it('offers the retired operation on version 1 only, in the form n8n asked for', async () => {
    const { node } = await render(withRetired());
    const dropdowns = node.split("name: 'operation',").slice(1).map((b) => b.split("\n        default: '")[0]!);
    const offering = dropdowns.filter((d) => d.includes("value: 'case_file_delete'"));
    expect(offering).toHaveLength(1);
    expect(offering[0]).toContain("displayOptions: { show: { '@version': [1], resource: ['caseFile'] } },");
    expect(node).toContain("displayOptions: { show: { '@version': [1], operation: ['case_file_delete'] } },");
  });

  it('can still run it: the HTTP call and the field list are in the tables execute() reads', async () => {
    const { node } = await render(withRetired());
    expect(node).toContain(`  'case_file_delete': { method: 'GET', urlTemplate: "/things/case_file_delete/{id}" },`);
    expect(node).toContain(`  'case_file_delete': ['id'],`);
  });

  it('carries the frozen per-operation rows a retired operation needs at run time', async () => {
    const { node } = await render({
      ...withRetired(),
      autoIdOutputFields: [{ operation: 'case_file_delete', fieldName: 'caseFileId' }],
      operationBasePrefix: [{ operation: 'case_file_delete', prefix: '/notifications' }],
    });
    expect(node).toContain(`  'case_file_delete': 'caseFileId',`);
    expect(node).toContain(`  'case_file_delete': '/notifications',`);
  });

  it('tells the reader of the README which operations are retired, and keeps them out of the live table', async () => {
    const { readme } = await render(withRetired());
    const [live, rest] = readme.split('### Retired operations');
    expect(rest).toBeDefined();
    expect(live).not.toContain('`case_file_delete`');
    expect(rest!.split('## Credentials')[0]).toContain('| `case_file_delete` | 1 |');
  });

  it('leaves a never-retired node untouched: version 1, no version scoping, no README section', async () => {
    const { node, readme } = await render(groupedSpec());
    expect(node).toContain('\n    version: 1,\n');
    expect(node).not.toContain('defaultVersion');
    expect(node).not.toContain('@version');
    expect(node).not.toContain('Retired operations');
    expect(readme).not.toContain('Retired operations');
  });

  it('points the credential documentation at the connector README, not at the sign-up page', async () => {
    // n8n review of EAD Factory 1.5.0: "the credential's documentationUrl now points to
    // a Pipedrive lead form. Please point it to your API/credential documentation".
    const { credentials, readme } = await render(groupedSpec());
    expect(credentials).toContain(
      "documentationUrl = 'https://github.com/test/test/tree/main/n8n-node#credentials';",
    );
    expect(credentials).not.toContain('get-an-account');
    // The sign-up link is still offered — in the README, where it is not mistaken for docs.
    expect(readme).toContain('https://example.com/get-an-account');
    expect(readme).toContain('\n## Credentials\n');
  });

  describe('Layer 1 gate', () => {
    const nodeClassCheck = async (spec: N8nNodeSpec) => {
      const result = await runTrackBLayer1({ mcpName: 'test', nodeDir: outputDir, spec, skipLinter: true });
      return result.checks.find((c) => c.name === 'node_class')!;
    };
    const nodePath = () => path.join(outputDir, 'nodes/Test/Test.node.ts');

    it('passes the node the generator renders', async () => {
      await render(withRetired());
      expect((await nodeClassCheck(withRetired())).passed).toBe(true);
    });

    it('fails a node that retired an operation but still says version: 1', async () => {
      const { node } = await render(withRetired());
      await fs.writeFile(nodePath(), node.replace('version: [1, 2],\n    defaultVersion: 2,', 'version: 1,'));
      const check = await nodeClassCheck(withRetired());
      expect(check.passed).toBe(false);
      expect(JSON.stringify(check.error)).toContain('description.version must be [1, 2]');
    });

    it('fails a node whose retired operation leaked onto the new version', async () => {
      const { node } = await render(withRetired());
      await fs.writeFile(
        nodePath(),
        node.replace("show: { '@version': [1], resource: ['caseFile'] }", "show: { resource: ['caseFile'] }"),
      );
      const check = await nodeClassCheck(withRetired());
      expect(check.passed).toBe(false);
      expect(JSON.stringify(check.error)).toContain("'case_file_delete' is offered outside node version(s) 1");
    });

    it('fails a node that lists the retired operation but can no longer run it', async () => {
      const { node } = await render(withRetired());
      await fs.writeFile(
        nodePath(),
        node.replace(`  'case_file_delete': { method: 'GET', urlTemplate: "/things/case_file_delete/{id}" },\n`, ''),
      );
      const check = await nodeClassCheck(withRetired());
      expect(check.passed).toBe(false);
      expect(JSON.stringify(check.error)).toContain("OPERATION_META is missing retired operation 'case_file_delete'");
    });
  });
});

describe('a release may not drop what the released node offered', () => {
  let packageDir: string;
  beforeEach(async () => {
    packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-released-'));
  });
  afterEach(async () => {
    await fs.rm(packageDir, { recursive: true, force: true });
  });

  /** Puts the node rendered from `spec` where the source repo keeps its released node. */
  const release = async (spec: N8nNodeSpec): Promise<void> => {
    await generateN8nNode({ spec, outputDir: path.join(packageDir, 'n8n-node') });
  };
  const withDelete = (): N8nNodeSpec => {
    const spec = groupedSpec();
    const del = op('case_file_delete', 'Delete Case File');
    spec.operations.push(del);
    spec.resources![0]!.operations.push(del);
    return spec;
  };

  it('reads operations and versions back out of a generated node', async () => {
    await release(groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]));
    const source = await fs.readFile(path.join(packageDir, 'n8n-node/nodes/Test/Test.node.ts'), 'utf8');
    expect(readReleasedNodeFacts(source)).toEqual({
      operations: ['case_file_create', 'case_file_get', 'evidence_get', 'case_file_delete'],
      versions: [1, 2],
    });
    expect(readReleasedNodeFacts('export const nothing = 1;')).toBeNull();
  });

  it('reports dropped operations and dropped versions', () => {
    expect(
      droppedFromReleasedNode({ operations: ['a', 'b', 'c'], versions: [1, 2] }, { operations: ['a'], retired: undefined }),
    ).toEqual({ operations: ['b', 'c'], versions: [2] });
  });

  it('REFUSES the build that reproduces the rejected release: operation gone, nothing recorded', async () => {
    await release(withDelete());
    const attempt = assertNothingDroppedFromReleasedNode(packageDir, 'test', groupedSpec());
    await expect(attempt).rejects.toBeInstanceOf(BuildN8nNodeSpecError);
    await expect(attempt).rejects.toThrow(/'case_file_delete'/);
    // The message has to be enough to act on: the command, with the version to pass.
    await expect(attempt).rejects.toThrow(/snapshot-retired-operations\.ts test .* 1 <this version> case_file_delete/);
    // …and it must not be one prep-mcp is allowed to continue past.
    await expect(attempt).rejects.toMatchObject({ stage: 'retired_operations' });
  });

  it('accepts the same retirement once it is recorded', async () => {
    await release(withDelete());
    await expect(
      assertNothingDroppedFromReleasedNode(
        packageDir,
        'test',
        groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]),
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses to take a node version away again', async () => {
    await release(groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]));
    const spec = withDelete(); // the operation is back as a live one, but the registry entry is gone
    await expect(assertNothingDroppedFromReleasedNode(packageDir, 'test', spec)).rejects.toThrow(/node version 2/);
  });

  it('has nothing to compare on a first release', async () => {
    await expect(assertNothingDroppedFromReleasedNode(packageDir, 'test', groupedSpec())).resolves.toBeUndefined();
  });

  it('fails rather than pass when the released node cannot be read', async () => {
    const file = path.join(packageDir, 'n8n-node/nodes/Test/Test.node.ts');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '// not a node\n');
    await expect(assertNothingDroppedFromReleasedNode(packageDir, 'test', groupedSpec())).rejects.toThrow(
      /Could not read the operations and versions/,
    );
  });
});
