import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BuildN8nNodeSpecError } from '../../../../src/adapters/n8n-adapter/build-node-spec.js';
import { generateN8nNode, groupByBasePrefix } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
  droppedFromReleasedNode,
  loadPinnedDefaults,
  loadRetiredOperations,
  movedDefaults,
  nodeVersions,
  parsePinnedDefaults,
  parseRetiredOperations,
  readReleasedNodeFacts,
  RetiredOperationsError,
} from '../../../../src/adapters/n8n-adapter/retired-operations.js';
import { assertNothingDroppedFromReleasedNode } from '../../../../src/adapters/n8n-adapter/run-adapter-build.js';
import {
  buildNodeVersionView,
  dropdownDefaults,
  pinnedDefaultProblems,
} from '../../../../src/adapters/n8n-adapter/version-view.js';
import type {
  N8nNodeSpec,
  N8nOperationSpec,
  N8nPinnedDefault,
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
const EVIDENCE = { value: 'evidence', displayName: 'Evidence' };
const ID_VERIFICATION = { value: 'idVerification', displayName: 'Identity Verification' };

/** Case File keeps "Get Case File" preselected on node version 1, where the first option is "Create Case File". */
function pin(over: Partial<N8nPinnedDefault> = {}): N8nPinnedDefault {
  return {
    dropdown: 'operation',
    resource: 'caseFile',
    lastVersion: 1,
    value: 'case_file_get',
    reason: 'Released as the default in 2.0.0.',
    ...over,
  };
}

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

  it('keeps the action label of an operation recorded with one', () => {
    // A multi-manager operation is recorded with the name its dropdown shows ("EM …")
    // and, separately, the name its action carries. An entry recorded before the
    // label existed has none and falls back to its name.
    const entry = retiredOp('case_file_delete', 'EM Delete Case File', CASE_FILE);
    entry.operation.actionLabel = 'Delete Case File';
    const [parsed] = parseRetiredOperations(doc([entry]), 'test', 'x.json');
    expect(parsed!.operation.actionLabel).toBe('Delete Case File');
    const [without] = parseRetiredOperations(doc([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]), 'test', 'x.json');
    expect(without!.operation.actionLabel).toBeUndefined();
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
    // The base prefix is written prefix → operations (see "the base-prefix table" below).
    expect(node).toContain(`  '/notifications': [\n    'case_file_delete',\n  ],`);
  });

  describe('the base-prefix table', () => {
    // n8n's lint (`@n8n/community-nodes/no-hardcoded-secrets`, an error) reads a string
    // of 16+ characters containing a `/`, assigned to a name that looks like a
    // credential, as a secret in the source. EAD Factory's table had exactly one such
    // pair — 'signature_certificate_generate': '/signature-manager' — and the lint its
    // own repository runs failed on it. The pipeline's gate did not see it: it runs an
    // older release of n8n's rules.
    const prefixes = [
      { operation: 'thing_get', prefix: '/digital-trust' },
      { operation: 'signature_certificate_generate', prefix: '/signature-manager' },
      { operation: 'thing_list', prefix: '/digital-trust' },
      { operation: 'api_key_rotate', prefix: '/signature-manager' },
    ];

    it('groups the operations under their prefix, in order of first appearance', () => {
      expect(groupByBasePrefix(prefixes)).toEqual([
        { prefix: '/digital-trust', operations: ['thing_get', 'thing_list'] },
        { prefix: '/signature-manager', operations: ['signature_certificate_generate', 'api_key_rotate'] },
      ]);
      expect(groupByBasePrefix(undefined)).toEqual([]);
    });

    it('never writes an operation name next to its path as a key and a string', async () => {
      const { node } = await render({ ...groupedSpec(), operationBasePrefix: prefixes });
      expect(node).not.toMatch(/'[a-z_0-9]+': '\/[^']*',/);
      expect(node).toContain(
        [
          'const OPERATIONS_BY_BASE_PREFIX: Record<string, readonly string[]> = {',
          `  '/digital-trust': [`,
          `    'thing_get',`,
          `    'thing_list',`,
          '  ],',
          `  '/signature-manager': [`,
          `    'signature_certificate_generate',`,
          `    'api_key_rotate',`,
          '  ],',
          '};',
          'const OPERATION_BASE_PREFIX: Record<string, string> = {};',
          'for (const [prefix, operations] of Object.entries(OPERATIONS_BY_BASE_PREFIX)) {',
          '  for (const operation of operations) OPERATION_BASE_PREFIX[operation] = prefix;',
          '}',
        ].join('\n'),
      );
      // execute() reads the same lookup it always has.
      expect(node).toContain('${OPERATION_BASE_PREFIX[operation] ??');
    });

    it('renders the empty table it always has for a product with a single API', async () => {
      const { node } = await render(groupedSpec());
      expect(node).toContain('const OPERATION_BASE_PREFIX: Record<string, string> = {\n };\n');
      expect(node).not.toContain('OPERATIONS_BY_BASE_PREFIX');
    });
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
      defaults: [
        { dropdown: 'resource', value: 'caseFile' },
        { dropdown: 'operation', resource: 'caseFile', versions: [1], value: 'case_file_create' },
        { dropdown: 'operation', resource: 'caseFile', versions: [2], value: 'case_file_create' },
        { dropdown: 'operation', resource: 'evidence', value: 'evidence_get' },
      ],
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

// n8n does not store a parameter left at its default: a node saved with the preselected
// operation has no `operation` in its workflow and runs whatever the installed package
// preselects. The default used to be "the first option", so an operation that sorted
// first changed what those nodes do — EAD Enterprise Suite, Evidence resource: "Complete
// Large Evidence Upload" in 2.0.0, "Cancel Large Evidence Upload" from 2.1.0, same fields.
describe('what a dropdown preselects', () => {
  const defaultsOf = (spec: N8nNodeSpec) =>
    dropdownDefaults(buildNodeVersionView(spec)).map((d) => [d.resource ?? d.dropdown, d.versions, d.value, d.pinned]);

  it('is the first option when nothing is pinned, as it has always been', () => {
    expect(defaultsOf(groupedSpec())).toEqual([
      ['resource', [1], 'caseFile', false],
      ['caseFile', [1], 'case_file_create', false],
      ['evidence', [1], 'evidence_get', false],
    ]);
  });

  it('keeps the pinned option on the versions the pin covers and leaves later ones free', () => {
    const spec = {
      ...groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]),
      pinnedDefaults: [pin()],
    };
    expect(defaultsOf(spec).filter(([where]) => where === 'caseFile')).toEqual([
      ['caseFile', [1], 'case_file_get', true],
      ['caseFile', [2], 'case_file_create', false],
    ]);
  });

  it('splits a dropdown whose list is the same on two versions when its default is not', () => {
    // The retirement is in Evidence; Case File offers the same two operations on both versions.
    const retired = [retiredOp('evidence_delete', 'Delete Evidence', EVIDENCE)];
    expect(defaultsOf(groupedSpec(retired)).filter(([where]) => where === 'caseFile')).toEqual([
      ['caseFile', [1, 2], 'case_file_create', false],
    ]);
    const view = buildNodeVersionView({ ...groupedSpec(retired), pinnedDefaults: [pin()] });
    const caseFile = view.operationDropdowns.filter((d) => d.resource === 'caseFile');
    expect(caseFile.map((d) => [d.headLines.match(/'@version': \[[\d, ]+\]/)?.[0], d.default])).toEqual([
      ["'@version': [1]", 'case_file_get'],
      ["'@version': [2]", 'case_file_create'],
    ]);
  });

  it('applies to a node with a single version too, without scoping anything', () => {
    const view = buildNodeVersionView({ ...groupedSpec(), pinnedDefaults: [pin()] });
    expect(view.versionLiteral).toBe('1');
    const caseFile = view.operationDropdowns.find((d) => d.resource === 'caseFile')!;
    expect(caseFile.default).toBe('case_file_get');
    expect(caseFile.headLines).not.toContain('@version');
  });

  it('pins the Resource dropdown, and the one Operation dropdown of a node without resources', () => {
    expect(
      defaultsOf({ ...groupedSpec(), pinnedDefaults: [{ dropdown: 'resource', lastVersion: 1, value: 'evidence', reason: 'r' }] })[0],
    ).toEqual(['resource', [1], 'evidence', true]);
    expect(
      defaultsOf({ ...flatSpec(), pinnedDefaults: [{ dropdown: 'operation', lastVersion: 1, value: 'evidence_get', reason: 'r' }] }),
    ).toEqual([['operation', [1], 'evidence_get', true]]);
  });

  it('a pin without a last version holds from the versions no nearer pin covers, and for good', () => {
    const spec = {
      ...groupedSpec([
        retiredOp('case_file_delete', 'Delete Case File', CASE_FILE, 1),
        retiredOp('case_file_archive', 'Archive Case File', CASE_FILE, 2),
      ]),
      pinnedDefaults: [pin({ lastVersion: 1, value: 'case_file_delete' }), pin({ lastVersion: undefined })],
    };
    expect(defaultsOf(spec).filter(([where]) => where === 'caseFile')).toEqual([
      ['caseFile', [1], 'case_file_delete', true],
      // Versions 2 and 3 offer different lists, so they stay two dropdowns — with the same choice.
      ['caseFile', [2], 'case_file_get', true],
      ['caseFile', [3], 'case_file_get', true],
    ]);
  });

  it('uses the nearest pin when a dropdown has one per generation of versions', () => {
    const spec = {
      ...groupedSpec([
        retiredOp('case_file_delete', 'Delete Case File', CASE_FILE, 1),
        retiredOp('case_file_archive', 'Archive Case File', CASE_FILE, 2),
      ]),
      pinnedDefaults: [pin({ lastVersion: 1, value: 'case_file_delete' }), pin({ lastVersion: 2, value: 'case_file_get' })],
    };
    expect(defaultsOf(spec).filter(([where]) => where === 'caseFile')).toEqual([
      ['caseFile', [1], 'case_file_delete', true],
      ['caseFile', [2], 'case_file_get', true],
      ['caseFile', [3], 'case_file_create', false],
    ]);
  });

  describe('the registry', () => {
    const doc = (defaults: unknown[]) => ({ schema_version: 1, mcp_name: 'test', retired: [], defaults });

    it('reads the pins of a registry document', () => {
      expect(parsePinnedDefaults(doc([pin()]), 'test', 'x.json')).toEqual([pin()]);
      expect(parsePinnedDefaults({ schema_version: 1, mcp_name: 'test', retired: [] }, 'test', 'x.json')).toEqual([]);
    });

    it('refuses a pin without the reason it exists', () => {
      const { reason: _reason, ...noReason } = pin();
      expect(() => parsePinnedDefaults(doc([noReason]), 'test', 'x.json')).toThrow(RetiredOperationsError);
    });

    it('refuses the same dropdown pinned twice for the same versions', () => {
      expect(() => parsePinnedDefaults(doc([pin(), pin({ value: 'case_file_create' })]), 'test', 'x.json')).toThrow(
        /twice/,
      );
    });

    it('refuses a second pin with no last version for the same dropdown', () => {
      const open = pin({ lastVersion: undefined });
      expect(() => parsePinnedDefaults(doc([open, { ...open, value: 'case_file_create' }]), 'test', 'x.json')).toThrow(
        /twice with no last version/,
      );
    });

    it('refuses a pin that claims to replace the value it sets', () => {
      expect(() => parsePinnedDefaults(doc([pin({ replaces: 'case_file_get' })]), 'test', 'x.json')).toThrow(
        /the same value/,
      );
    });

    // Decided with Hugo on 2026-12-03. Saved nodes go back to what 2.0.0 preselected;
    // a new node offers the ordinary evidence upload first, large uploads being the exception.
    it('EAD Enterprise Suite: Evidence preselects what 2.0.0 did on version 1, and Create Evidence from version 2', async () => {
      expect(
        (await loadPinnedDefaults('ead-enterprise-suite')).map(({ reason: _reason, ...rest }) => rest),
      ).toEqual([
        {
          dropdown: 'operation',
          resource: 'evidence',
          lastVersion: 1,
          value: 'large_evidence_upload_complete',
          replaces: 'large_evidence_upload_cancel',
        },
        { dropdown: 'operation', resource: 'evidence', value: 'evidence_create' },
      ]);
    });

    it.each(['gocertius', 'ead-factory'])('%s pins nothing: its dropdowns never moved', async (mcp) => {
      expect(await loadPinnedDefaults(mcp)).toEqual([]);
    });

    it('refuses a Resource-dropdown pin that names a resource', () => {
      expect(() =>
        parsePinnedDefaults(doc([pin({ dropdown: 'resource', value: 'caseFile' })]), 'test', 'x.json'),
      ).toThrow(/cannot name a resource/);
    });

    it('returns nothing for a product without a registry file', async () => {
      expect(await loadPinnedDefaults('no-such-product')).toEqual([]);
    });
  });

  describe('a pin that does not fit the node is refused', () => {
    const problems = (spec: N8nNodeSpec, pins: N8nPinnedDefault[]) =>
      pinnedDefaultProblems({ ...spec, pinnedDefaults: pins }).join(' | ');

    it('accepts a pin the node can honour', () => {
      expect(problems(groupedSpec(), [pin()])).toBe('');
    });

    it('an option the dropdown does not offer on a version the pin covers', () => {
      expect(problems(groupedSpec(), [pin({ value: 'case_file_delete' })])).toMatch(
        /pinned to 'case_file_delete', which node version 1 does not offer/,
      );
      // …while the same pin is fine once version 1 keeps that operation.
      expect(
        problems(groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]), [
          pin({ value: 'case_file_delete' }),
        ]),
      ).toBe('');
    });

    it('a node version the node does not declare', () => {
      expect(problems(groupedSpec(), [pin({ lastVersion: 2 })])).toMatch(/only declares up to 1/);
    });

    it('a pin without a last version is checked on the versions it ends up covering', () => {
      const retired = [retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)];
      // Version 2 no longer offers Delete, and that is where the open pin applies.
      expect(problems(groupedSpec(retired), [pin({ lastVersion: undefined, value: 'case_file_delete' })])).toMatch(
        /which node version 2 does not offer/,
      );
      // With version 1 covered by its own pin, the open one only has to fit version 2.
      expect(
        problems(groupedSpec(retired), [pin({ value: 'case_file_delete' }), pin({ lastVersion: undefined })]),
      ).toBe('');
    });

    it('a resource the node does not have', () => {
      expect(problems(groupedSpec(), [pin({ resource: 'dossier' })])).toMatch(/no such resource/);
    });

    it('an Operation pin without its resource on a node grouped by resource', () => {
      const { resource: _resource, ...noResource } = pin();
      expect(problems(groupedSpec(), [noResource])).toMatch(/without naming its resource/);
    });

    it('a resource-level pin on a node that has no resources', () => {
      expect(problems(flatSpec(), [pin()])).toMatch(/no resources/);
    });
  });

  describe('rendered', () => {
    let outputDir: string;
    beforeEach(async () => {
      outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-defaults-'));
    });
    afterEach(async () => {
      await fs.rm(outputDir, { recursive: true, force: true });
    });
    const pinned = (): N8nNodeSpec => ({
      ...groupedSpec([retiredOp('case_file_delete', 'Delete Case File', CASE_FILE)]),
      pinnedDefaults: [pin()],
    });
    const nodePath = () => path.join(outputDir, 'nodes/Test/Test.node.ts');

    it('writes the pinned option as the default of the versions it covers, and only those', async () => {
      await generateN8nNode({ spec: pinned(), outputDir });
      const facts = readReleasedNodeFacts(await fs.readFile(nodePath(), 'utf8'))!;
      expect(facts.defaults.filter((d) => d.resource === 'caseFile')).toEqual([
        { dropdown: 'operation', resource: 'caseFile', versions: [1], value: 'case_file_get' },
        { dropdown: 'operation', resource: 'caseFile', versions: [2], value: 'case_file_create' },
      ]);
    });

    it('Layer 1 passes it, and fails a node that preselects something else', async () => {
      await generateN8nNode({ spec: pinned(), outputDir });
      const check = async () =>
        (await runTrackBLayer1({ mcpName: 'test', nodeDir: outputDir, spec: pinned(), skipLinter: true })).checks.find(
          (c) => c.name === 'node_class',
        )!;
      expect((await check()).passed).toBe(true);

      const node = await fs.readFile(nodePath(), 'utf8');
      expect(node).toContain("        default: 'case_file_get',\n");
      await fs.writeFile(nodePath(), node.replace("        default: 'case_file_get',\n", "        default: 'case_file_create',\n"));
      const failed = await check();
      expect(failed.passed).toBe(false);
      expect(JSON.stringify(failed.error)).toContain(
        "Operation dropdown of resource 'caseFile' (node version 1) must preselect 'case_file_get', found 'case_file_create'",
      );
    });
  });
});

describe('a release may not change what a released node version preselects', () => {
  let packageDir: string;
  beforeEach(async () => {
    packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-released-defaults-'));
  });
  afterEach(async () => {
    await fs.rm(packageDir, { recursive: true, force: true });
  });

  const release = async (spec: N8nNodeSpec): Promise<void> => {
    await generateN8nNode({ spec, outputDir: path.join(packageDir, 'n8n-node') });
  };
  /** The released node plus an operation that sorts before every other one of its resource. */
  const withArchive = (pins?: N8nPinnedDefault[]): N8nNodeSpec => {
    const spec = groupedSpec();
    const archive = op('case_file_archive', 'Archive Case File');
    spec.operations.push(archive);
    spec.resources![0]!.operations.unshift(archive);
    return pins ? { ...spec, pinnedDefaults: pins } : spec;
  };

  it('REFUSES the build that reproduces the drift: a new operation sorts first', async () => {
    await release(groupedSpec());
    const attempt = assertNothingDroppedFromReleasedNode(packageDir, 'test', withArchive());
    await expect(attempt).rejects.toBeInstanceOf(BuildN8nNodeSpecError);
    await expect(attempt).rejects.toThrow(
      /Operation dropdown of resource 'caseFile' preselects 'case_file_create' on node version 1 and would preselect 'case_file_archive'/,
    );
    // The message carries the entry to add, ready to paste.
    await expect(attempt).rejects.toThrow(
      /"dropdown":"operation","resource":"caseFile","lastVersion":1,"value":"case_file_create"/,
    );
    // …and it must not be one prep-mcp is allowed to continue past.
    await expect(attempt).rejects.toMatchObject({ stage: 'retired_operations' });
  });

  it('accepts the new operation once the released default is pinned', async () => {
    await release(groupedSpec());
    await expect(
      assertNothingDroppedFromReleasedNode(packageDir, 'test', withArchive([pin({ value: 'case_file_create' })])),
    ).resolves.toBeUndefined();
  });

  it('accepts a default changed on purpose: the pin says which released value it replaces', async () => {
    await release(groupedSpec());
    await expect(
      assertNothingDroppedFromReleasedNode(packageDir, 'test', {
        ...groupedSpec(),
        pinnedDefaults: [pin({ replaces: 'case_file_create' })],
      }),
    ).resolves.toBeUndefined();
  });

  it('REFUSES a pin that moves a released default without saying so', async () => {
    await release(groupedSpec());
    // Editing a pin (or adding one with another value) is not a recorded decision.
    const attempt = assertNothingDroppedFromReleasedNode(packageDir, 'test', {
      ...groupedSpec(),
      pinnedDefaults: [pin()],
    });
    await expect(attempt).rejects.toThrow(/preselects 'case_file_create' on node version 1 and would preselect 'case_file_get'/);
    await expect(attempt).rejects.toThrow(/add "replaces" with the released one/);
    // …nor is a `replaces` that names something the released node never preselected.
    await expect(
      assertNothingDroppedFromReleasedNode(packageDir, 'test', {
        ...groupedSpec(),
        pinnedDefaults: [pin({ replaces: 'evidence_get' })],
      }),
    ).rejects.toThrow(/would preselect 'case_file_get'/);
  });

  it('keeps a default chosen for new nodes when an operation that sorts first arrives later', async () => {
    // No `lastVersion`: the choice holds for every version, present and future.
    const chosen = pin({ lastVersion: undefined, replaces: 'case_file_create' });
    await release({ ...groupedSpec(), pinnedDefaults: [chosen] });
    await expect(
      assertNothingDroppedFromReleasedNode(packageDir, 'test', withArchive([pin({ lastVersion: undefined })])),
    ).resolves.toBeUndefined();
  });

  it('does not mind a new operation that leaves the preselected one where it was', async () => {
    await release(groupedSpec());
    const spec = groupedSpec();
    const update = op('case_file_update', 'Update Case File');
    spec.operations.push(update);
    spec.resources![0]!.operations.push(update);
    await expect(assertNothingDroppedFromReleasedNode(packageDir, 'test', spec)).resolves.toBeUndefined();
  });

  it('holds on the released versions only: a version that is new is free to preselect anything', async () => {
    await release(withArchive()); // released: one version, "Archive Case File" preselected
    // Archive is retired: version 1 keeps it, and keeps preselecting it; version 2 is new.
    const next = groupedSpec([retiredOp('case_file_archive', 'Archive Case File', CASE_FILE)]);
    await expect(assertNothingDroppedFromReleasedNode(packageDir, 'test', next)).resolves.toBeUndefined();
    expect(
      dropdownDefaults(buildNodeVersionView(next))
        .filter((d) => d.resource === 'caseFile')
        .map((d) => [d.versions, d.value]),
    ).toEqual([
      [[1], 'case_file_archive'],
      [[2], 'case_file_create'],
    ]);
  });

  it('compares version by version', () => {
    const released = {
      versions: [1, 2],
      defaults: [
        { dropdown: 'operation' as const, resource: 'evidence', value: 'a' }, // shown on every version
        { dropdown: 'operation' as const, resource: 'caseFile', versions: [1], value: 'x' },
      ],
    };
    const next = [
      { dropdown: 'operation' as const, resource: 'evidence', versions: [1], value: 'a', pinned: true },
      { dropdown: 'operation' as const, resource: 'evidence', versions: [2, 3], value: 'b', pinned: true },
      { dropdown: 'operation' as const, resource: 'caseFile', versions: [1, 2, 3], value: 'y', pinned: true, replaces: 'x' },
    ];
    expect(movedDefaults(released, next)).toEqual([
      { dropdown: 'operation', resource: 'evidence', version: 2, released: 'a', next: 'b' },
    ]);
  });
});
