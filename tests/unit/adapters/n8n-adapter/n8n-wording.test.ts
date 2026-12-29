import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertNoMcpMention, generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
  absentInputMentions,
  absentToolMentions,
  applyN8nWording,
  loadN8nWording,
  N8nWordingError,
  type N8nWording,
} from '../../../../src/adapters/n8n-adapter/n8n-wording.js';
import type { N8nNodeSpec, N8nOperationSpec } from '../../../../src/adapters/n8n-adapter/types.js';
import { runTrackBLayer1 } from '../../../../src/gates/run-track-b-layer-1.js';

// Hugo, 2026-12-03, on the README of a node with its own repository: "limpia las
// menciones a MCP salvo las que son nombres de campos que estén en el nodo de n8n,
// ahí tenemos que ser precisos."
//
// Two mechanisms answer that, and these tests pin both:
//   - wording: a text authored for the MCP server is reworded for n8n by an explicit
//     entry that names it — never by a blanket replace — and the entry breaks the
//     build the day the text it was written against changes;
//   - a guard: a node with its own repository does not build while anything a user
//     or reviewer reads still says "MCP", field names of the node excepted.

const MIRROR = 'https://github.com/g-digital-by-Garrigues/n8n-nodes-test';

function op(name: string, description: string): N8nOperationSpec {
  return {
    name,
    displayName: name,
    description,
    httpMethod: 'GET',
    httpUrlTemplate: `/${name}/{id}`,
    properties: [{ name: 'id', displayName: 'ID', type: 'string', default: '', required: true, showForOperation: name }],
  };
}

function spec(overrides: Partial<N8nNodeSpec> = {}): N8nNodeSpec {
  return {
    packageName: '@g-digital/n8n-nodes-test',
    sourceMcpPackageName: '@g-digital/mcp-test',
    version: '2.1.3',
    className: 'Test',
    displayName: 'Test',
    description: 'Test: evidence and signatures.',
    nodeName: 'test',
    paramName: 'test',
    resourceDisplayName: 'Test',
    credentialClassName: 'TestApi',
    credentialParamName: 'testApi',
    sourceRepoUrl: 'https://github.com/g-digital-by-Garrigues/Test_MCP',
    credentialAcquisitionUrl: 'https://example.com/get-an-account',
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    authStyle: 'user-key',
    defaultApiBaseUrl: 'https://api.example.com',
    nodeRepoUrl: MIRROR,
    credentials: [
      {
        envName: 'MCP_AUTH_USER_KEY',
        propName: 'userKey',
        displayName: 'User Key',
        isSecret: true,
        isRequired: true,
        description: 'Long-lived user key.',
      },
    ],
    operations: [op('thing_get', 'Gets a thing.')],
    ...overrides,
  };
}

describe('applyN8nWording', () => {
  const wording = (w: Partial<N8nWording>): N8nWording => ({ schema_version: 1, mcp_name: 'test', ...w });

  it('replaces only the fragment it names, and leaves the rest of the authored text alone', () => {
    const operations = [op('evidence_delete', 'Deletes one evidence. Irreversible from the MCP. Returns no body.')];
    applyN8nWording(
      wording({ operations: { evidence_delete: { find: 'Irreversible from the MCP.', replace: 'Irreversible from this connector.' } } }),
      { mcpName: 'test', description: 'x', operations },
    );
    expect(operations[0]!.description).toBe('Deletes one evidence. Irreversible from this connector. Returns no body.');
  });

  it('replaces a whole text when it is about the server from end to end', () => {
    const operations = [op('session_login', 'Forces this MCP server to re-authenticate with MCP_AUTH_USER_KEY.')];
    applyN8nWording(
      wording({
        operations: {
          session_login: { find: 'Forces this MCP server to re-authenticate', whole: true, replace: 'Not needed in n8n.' },
        },
      }),
      { mcpName: 'test', description: 'x', operations },
    );
    expect(operations[0]!.description).toBe('Not needed in n8n.');
  });

  it('rewords the node description and returns it', () => {
    expect(
      applyN8nWording(wording({ description: { find: 'Test MCP: ', replace: 'Test: ' } }), {
        mcpName: 'test',
        description: 'Test MCP: evidence and signatures.',
        operations: [],
      }),
    ).toBe('Test: evidence and signatures.');
  });

  it('FAILS when the text it was written against has changed — someone has to read the new one', () => {
    const operations = [op('evidence_delete', 'Deletes one evidence for good.')];
    expect(() =>
      applyN8nWording(
        wording({ operations: { evidence_delete: { find: 'Irreversible from the MCP.', replace: 'x' } } }),
        { mcpName: 'test', description: 'x', operations },
      ),
    ).toThrow(N8nWordingError);
    // A `whole` entry is held to the same anchor: it must not outlive its original.
    expect(() =>
      applyN8nWording(
        wording({ operations: { evidence_delete: { find: 'Forces this MCP server', whole: true, replace: 'x' } } }),
        { mcpName: 'test', description: 'x', operations },
      ),
    ).toThrow(/no longer applies/);
  });

  it('FAILS on an entry for an operation the node no longer has', () => {
    expect(() =>
      applyN8nWording(wording({ operations: { gone_op: { find: 'a', replace: 'b' } } }), {
        mcpName: 'test',
        description: 'x',
        operations: [],
      }),
    ).toThrow(/no longer has/);
  });

  it('applies several fragments to one description, in order, and each must be there', () => {
    const operations = [op('register', 'Register it (hash it first, or use sealed). You PUT the bytes. Or use sealed with a file.')];
    applyN8nWording(
      wording({
        operations: {
          register: [
            { find: '(hash it first, or use sealed)', replace: '(hash it first)' },
            { find: ' Or use sealed with a file.', replace: '' },
          ],
        },
      }),
      { mcpName: 'test', description: 'x', operations },
    );
    // An empty `replace` removes the fragment: the sentence was only a pointer elsewhere.
    expect(operations[0]!.description).toBe('Register it (hash it first). You PUT the bytes.');
    expect(() =>
      applyN8nWording(
        wording({ operations: { register: [{ find: '(hash it first)', replace: 'x' }, { find: 'gone upstream', replace: '' }] } }),
        { mcpName: 'test', description: 'x', operations },
      ),
    ).toThrow(/no longer applies/);
  });

  it('rewords the description of a field, and FAILS on a field the operation no longer has', () => {
    const operations = [op('thing_get', 'Gets a thing.')];
    operations[0]!.properties[0]!.description = 'The ID (from thing_upload).';
    applyN8nWording(
      wording({ operations: { thing_get: { property: 'id', find: ' (from thing_upload)', replace: '' } } }),
      { mcpName: 'test', description: 'x', operations },
    );
    expect(operations[0]!.properties[0]!.description).toBe('The ID.');
    // The operation's own description is not what a `property` entry touches.
    expect(operations[0]!.description).toBe('Gets a thing.');
    expect(() =>
      applyN8nWording(wording({ operations: { thing_get: { property: 'gone', find: 'a', replace: 'b' } } }), {
        mcpName: 'test',
        description: 'x',
        operations,
      }),
    ).toThrow(/the field 'gone' of operation 'thing_get', which the operation no longer has/);
  });

  it('FAILS when a tool it was written around has become an operation of the node', () => {
    const entry = { find: 'before calling thing_send', replace: 'x', absent: ['thing_send'] };
    const text = 'Add receivers before calling thing_send.';
    // Absent: the rewording applies.
    const without = [op('thing_add', text)];
    applyN8nWording(wording({ operations: { thing_add: entry } }), { mcpName: 'test', description: 'x', operations: without });
    expect(without[0]!.description).toBe('Add receivers x.');
    // Present: the original sentence is right again, and the stale rewording must not ship.
    const withIt = [op('thing_add', text), op('thing_send', 'Sends it.')];
    expect(() =>
      applyN8nWording(wording({ operations: { thing_add: entry } }), { mcpName: 'test', description: 'x', operations: withIt }),
    ).toThrow(/has no 'thing_send' — and now it does/);
    expect(withIt[0]!.description).toBe(text);
  });

  it('FAILS when an input it was written around has become a field of the operation', () => {
    const entry = { find: ' Or pass `fileUrl`.', replace: '', absent_property: ['fileUrl'] };
    const text = 'Registers it. Or pass `fileUrl`.';
    // Left out of the node: the sentence goes.
    const without = [op('thing_create', text)];
    applyN8nWording(wording({ operations: { thing_create: entry } }), { mcpName: 'test', description: 'x', operations: without });
    expect(without[0]!.description).toBe('Registers it.');
    // A field again: the sentence is its documentation, and removing it would hide it.
    const withIt = [op('thing_create', text)];
    withIt[0]!.additionalFields = [
      { name: 'fileUrl', displayName: 'File URL', type: 'string', default: '', showForOperation: 'thing_create' },
    ];
    expect(() =>
      applyN8nWording(wording({ operations: { thing_create: entry } }), { mcpName: 'test', description: 'x', operations: withIt }),
    ).toThrow(/has no field 'fileUrl' — and now it does/);
    expect(withIt[0]!.description).toBe(text);
  });

  it('refuses a file whose `whole` entry would leave an empty text', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-wording-file-'));
    try {
      await fs.writeFile(
        path.join(dir, 'test.json'),
        JSON.stringify({ schema_version: 1, mcp_name: 'test', operations: { a: { find: 'x', whole: true, replace: '' } } }),
      );
      await expect(loadN8nWording('test', dir)).rejects.toThrow(/`replace` cannot be empty/);
      await fs.writeFile(
        path.join(dir, 'test.json'),
        JSON.stringify({ schema_version: 1, mcp_name: 'test', operations: { a: [] } }),
      );
      await expect(loadN8nWording('test', dir)).rejects.toThrow(N8nWordingError);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does nothing for a product with no wording', () => {
    const operations = [op('thing_get', 'Uses the MCP.')];
    expect(applyN8nWording(null, { mcpName: 'test', description: 'Test MCP', operations })).toBe('Test MCP');
    expect(operations[0]!.description).toBe('Uses the MCP.');
  });

  // What is on file, product by product. Two kinds of entry: the ones that take "MCP"
  // out of a text (2026-12-03) and the ones that stop a text from sending the reader to
  // a tool the node does not have (2026-12-15); the second kind names the tool in
  // `absent`.
  const entriesOf = (w: N8nWording | null) =>
    Object.entries(w?.operations ?? {}).flatMap(([name, e]) => (Array.isArray(e) ? e : [e]).map((entry) => ({ name, ...entry })));

  it('GoCertius has its wording on file, and no other product is given one by accident', async () => {
    const goc = await loadN8nWording('gocertius');
    expect(goc?.description).toEqual({ find: 'GoCertius MCP: ', replace: 'GoCertius: ' });
    expect(Object.keys(goc?.operations ?? {}).sort()).toEqual([
      'activate_signature_request',
      'case_file_list',
      'case_file_update',
      'chat_create',
      'dossier_list_by_user',
      'evidence_create',
      'evidence_delete',
      'evidence_upload_url_create',
      'notification_request_list',
      'profile_get',
      'session_login',
      'signature_request_add_document',
      'signature_request_create',
    ]);
    for (const entry of [goc!.description!, ...entriesOf(goc)]) {
      expect(entry.replace).not.toMatch(/mcp/i);
    }
    // The two that are about "MCP" name nothing absent; every other one names the tool
    // or the input the node does not have.
    expect(
      entriesOf(goc).filter((e) => e.absent === undefined && e.absent_property === undefined).map((e) => e.name).sort(),
    ).toEqual(['evidence_delete', 'session_login']);
    // `fileUrl` and `file`: the server uploads the file itself; the node leaves the input
    // out and its operations stop offering it.
    expect(entriesOf(goc).filter((e) => e.absent_property !== undefined).map((e) => [e.name, e.absent_property])).toEqual([
      ['evidence_create', ['fileUrl']],
      ['evidence_upload_url_create', ['file']],
      ['signature_request_add_document', ['fileUrl']],
      ['signature_request_add_document', ['fileUrl']],
    ]);
    for (const entry of entriesOf(goc)) expect(entry.replace).not.toContain('fileUrl');
    expect(new Set(entriesOf(goc).flatMap((e) => e.absent ?? []))).toEqual(
      new Set(['session_info', 'signature_request_full', 'evidence_upload']),
    );
    expect(await loadN8nWording('no-such-product')).toBeNull();
  });

  it('EAD Enterprise Suite has its wording on file, and says of the shared operations what GoCertius says', async () => {
    const [suite, goc] = [await loadN8nWording('ead-enterprise-suite'), await loadN8nWording('gocertius')];
    // Its upstream description is about the server from end to end.
    expect(suite?.description).toEqual({
      find: 'MCP server for EAD Enterprise Suite',
      whole: true,
      replace: 'EAD Enterprise Suite: signatures, evidence, notifications, dossiers.',
    });
    // The two products share their backend and the upstream text of what they share:
    // one n8n wording. GoCertius alone has chats; the Suite alone has large uploads,
    // which n8n can follow, cancel and complete but not start.
    const { chat_create: _chats, ...shared } = goc!.operations!;
    const { large_evidence_upload_cancel: cancel, large_evidence_upload_get: get, ...rest } = suite!.operations!;
    expect(rest).toEqual(shared);
    expect(cancel).toBeDefined();
    expect(get).toBeDefined();
    for (const entry of [suite!.description!, ...entriesOf(suite)]) {
      expect(entry.replace).not.toMatch(/mcp/i);
      expect(entry.replace).not.toMatch(/large_evidence_upload(?!_)|large_evidence_upload_initiate/);
    }
  });

  it('EAD Factory has its wording on file, and no node description to reword', async () => {
    const factory = await loadN8nWording('ead-factory');
    // Its node description is the n8n text generation declares; it never named the server.
    expect(factory?.description).toBeUndefined();
    expect(Object.keys(factory!.operations!).sort()).toEqual([
      'activate_signature_request',
      'add_document_to_signature_request',
      'add_validator_to_signatory',
      'evidence_group_close',
      'evidence_group_evidence_register',
      'evidence_group_evidence_upload_url_create',
      'evidence_multipart_upload_start',
      'evidence_temp_file_upload_url_create',
      'evidence_upload_url_create',
      'generate_evidence',
      'notification_document_add',
      'notification_document_upload_url_create',
      'notification_request_send',
    ]);
    for (const entry of entriesOf(factory)) {
      expect(entry.replace).not.toMatch(/mcp/i);
      // No n8n text sends the user to a tool the node does not have.
      expect(entry.replace).not.toMatch(/evidence_create_sealed|signature_request_full|FileInput/);
    }
    // Sending a notice as a step of its own is an operation since generation gave
    // notification_request_send its REST marker (its commit 10ee420, propagated with
    // 9afe585). Its description is written for the server — an asynchronous Task for
    // the clients that can take one, a wait of 45 s for the rest — and the node does
    // neither: it returns when the platform accepts the request. So this one is a whole
    // text, the only one of the product. Hugo approved it on 2026-12-15.
    const whole = entriesOf(factory).filter((e) => e.whole === true);
    expect(whole.map((e) => e.name)).toEqual(['notification_request_send']);
    expect(whole[0]!.replace).toContain('does not wait for delivery');
    expect(whole[0]!.replace).toContain('notification_request_status');
    expect(whole[0]!.replace).not.toMatch(/\bTask\b|45 s|poll/);
    // The four about "MCP" (2026-12-14) and the new operation name no absent tool; the
    // rest do.
    const aboutTheServer = entriesOf(factory).filter((e) => e.absent === undefined);
    expect(aboutTheServer.map((e) => e.name).sort()).toEqual([
      'evidence_multipart_upload_start',
      'generate_evidence',
      'notification_document_add',
      'notification_document_upload_url_create',
      'notification_request_send',
    ]);
    for (const entry of aboutTheServer) expect(entry.find).toMatch(/MCP/);
    // The two texts that said how to send from a node without "send" are gone with the
    // reason for them: nothing here is written around notification_request_send.
    expect(entriesOf(factory).filter((e) => e.absent?.includes('notification_request_send'))).toEqual([]);
  });
});

describe('absentInputMentions', () => {
  it('finds the input an operation still offers, in its description or in a field of it', () => {
    const create = op('evidence_create', 'Registers it. Or pass `fileUrl` and it is uploaded.');
    create.properties[0]!.description = 'The ID. Not needed with fileUrl.';
    expect(absentInputMentions([create], ['fileUrl'])).toEqual([
      { operation: 'evidence_create', input: 'fileUrl' },
      { operation: 'evidence_create', property: 'id', input: 'fileUrl' },
    ]);
  });

  it('reads every operation, and leaves alone the one that has a field of that name', () => {
    const seal = op('evidence_seal', 'Seal it once the file is in (see fileUrl on evidence_create).');
    const other = op('document_add', 'Pass fileUrl to have it fetched.');
    other.properties.push({ name: 'fileUrl', displayName: 'File URL', type: 'string', default: '', showForOperation: 'document_add' });
    expect(absentInputMentions([seal, other], ['fileUrl'])).toEqual([{ operation: 'evidence_seal', input: 'fileUrl' }]);
  });

  it('matches whole names only, and has nothing to say when nothing was left out', () => {
    const texts = [op('a', 'Returns uploadFileUrl.'), op('b', 'See fileUrls and my_fileUrl.')];
    expect(absentInputMentions(texts, ['fileUrl'])).toEqual([]);
    expect(absentInputMentions([op('a', 'Pass fileUrl.')], [])).toEqual([]);
  });

  it('counts a name that is also a plain word only where it is written as code', () => {
    const texts = [
      op('evidence_upload_url_create', 'Finishes the upload. With `file`, uploads it.'),
      op('case_file_get', 'Returns the case file. Its file name stays.'),
    ];
    expect(absentInputMentions(texts, ['file'])).toEqual([{ operation: 'evidence_upload_url_create', input: 'file' }]);
  });
});

describe('absentToolMentions', () => {
  it('finds the name in an operation description, a field description and an option description', () => {
    const list = op('case_file_list', 'Pass userId (from session_info).');
    list.properties.push({
      name: 'status',
      displayName: 'Status',
      type: 'options',
      default: 'OPEN',
      description: 'CLOSED refuses evidence_upload.',
      options: [{ name: 'Open', value: 'OPEN', description: 'Accepts thing_send.' }],
      showForOperation: 'case_file_list',
    });
    list.additionalFields = [
      { name: 'order', displayName: 'Order', type: 'string', default: '', description: 'As in session_info.', showForOperation: 'case_file_list' },
    ];
    expect(absentToolMentions([list], ['session_info', 'evidence_upload', 'thing_send', 'never_named'])).toEqual([
      { operation: 'case_file_list', tool: 'session_info' },
      { operation: 'case_file_list', property: 'status', tool: 'evidence_upload' },
      { operation: 'case_file_list', property: 'status', tool: 'thing_send' },
      { operation: 'case_file_list', property: 'order', tool: 'session_info' },
    ]);
  });

  it('matches whole names only', () => {
    const texts = [
      op('a', 'Then call evidence_upload_url_create.'),
      op('b', 'See large_evidence_upload_get.'),
      op('c', 'Use evidence_upload, or evidence_upload.'),
    ];
    expect(absentToolMentions(texts, ['evidence_upload'])).toEqual([{ operation: 'c', tool: 'evidence_upload' }]);
  });

  it('has nothing to say when the node has every tool', () => {
    expect(absentToolMentions([op('a', 'Use session_info.')], [])).toEqual([]);
  });
});

describe('assertNoMcpMention', () => {
  const file = (rel: string, content: string) => ({ rel, content });

  it('passes a tree that does not mention it', () => {
    expect(() => assertNoMcpMention([file('README.md', '# Test\n\nCertified evidence.')], spec())).not.toThrow();
  });

  it('fails on a mention, and says where and what to do about it', () => {
    const attempt = () =>
      assertNoMcpMention(
        [file('README.md', '# Test\n\n| `x` | Irreversible from the MCP. |'), file('package.json', '{"description":"Test MCP"}')],
        spec(),
      );
    expect(attempt).toThrow(/README\.md:3/);
    expect(attempt).toThrow(/package\.json:1/);
    expect(attempt).toThrow(/templates\/n8n-adapter\/wording\/test\.json/);
  });

  it('catches environment-variable names and package names too, not only the word', () => {
    expect(() => assertNoMcpMention([file('README.md', 'Set `MCP_AUTH_USER_KEY`.')], spec())).toThrow();
    expect(() => assertNoMcpMention([file('README.md', 'See @g-digital/mcp-test.')], spec())).toThrow();
  });

  it('leaves alone the name of a field the node really has — there the text must be exact', () => {
    const withMcpField = spec({
      operations: [
        {
          ...op('thing_get', 'Gets a thing.'),
          properties: [
            { name: 'mcpSessionId', displayName: 'MCP Session ID', type: 'string', default: '', showForOperation: 'thing_get' },
          ],
        },
      ],
    });
    expect(() =>
      assertNoMcpMention([file('README.md', 'Fill in **MCP Session ID** (`mcpSessionId`).')], withMcpField),
    ).not.toThrow();
    // …and only that name: the same sentence with another mention still fails.
    expect(() =>
      assertNoMcpMention([file('README.md', 'Fill in **MCP Session ID** from the MCP server.')], withMcpField),
    ).toThrow();
  });

  it('exempts the two lines of the publish workflow that name the pipeline, and nothing else in it', () => {
    const workflow = [
      'jobs:',
      '  publish:',
      '    uses: g-digital-by-Garrigues/MCP_Market_Distribution/.github/workflows/publish.yml@main',
      '    with:',
      '      mcp_name: test',
    ].join('\n');
    expect(() => assertNoMcpMention([file('.github/workflows/publish.yml', workflow)], spec())).not.toThrow();
    expect(() =>
      assertNoMcpMention([file('.github/workflows/publish.yml', `# built with the MCP server\n${workflow}`)], spec()),
    ).toThrow(/publish\.yml:1/);
    // The exemption belongs to that file: the same line anywhere else is a mention.
    expect(() => assertNoMcpMention([file('README.md', '      mcp_name: test')], spec())).toThrow();
  });
});

describe('a node with its own repository, rendered', () => {
  let outputDir: string;
  beforeEach(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-wording-'));
  });
  afterEach(async () => {
    await fs.rm(outputDir, { recursive: true, force: true });
  });
  const read = (rel: string): Promise<string> => fs.readFile(path.join(outputDir, rel), 'utf8');
  const render = (s: N8nNodeSpec) => generateN8nNode({ spec: s, outputDir, aboutMarkdown: '**About Test.**' });

  it('does not build while an authored description still mentions the MCP', async () => {
    await expect(render(spec({ operations: [op('thing_get', 'Irreversible from the MCP.')] }))).rejects.toThrow(
      /must not mention MCP/,
    );
  });

  it('builds clean, with neutral source headers', async () => {
    await render(spec());
    const node = await read('nodes/Test/Test.node.ts');
    const credentials = await read('credentials/TestApi.credentials.ts');
    expect(node.startsWith('// Test node for n8n — @g-digital/n8n-nodes-test 2.1.3. Generated file: do not edit by hand.\n')).toBe(true);
    expect(credentials.startsWith('// Test credential for n8n — @g-digital/n8n-nodes-test 2.1.3.')).toBe(true);
    for (const text of [node, credentials, await read('README.md'), await read('package.json')]) {
      expect(text).not.toMatch(/mcp/i);
    }
  });

  it('documents the credential by the field names n8n shows, not by server variables', async () => {
    const s = spec();
    await render(s);
    const readme = await read('README.md');
    expect(readme).toContain('| `User Key` | Long-lived user key. | yes | yes |');
    expect(readme).not.toContain('MCP_AUTH_USER_KEY');
    // The gate that checks the README names every credential follows the same names.
    const result = await runTrackBLayer1({ mcpName: 'test', nodeDir: outputDir, spec: s, skipLinter: true });
    expect(result.checks.find((c) => c.name === 'readme')!.passed).toBe(true);
  });

  it('carries the AI-agent guide beside the README when the product has one, and links to it', async () => {
    const files = (await render(spec({ nodeName: 'gocertius' }))).filesWritten;
    expect(files).toContain('docs/ai-agent-system-prompt.md');
    const readme = await read('README.md');
    expect(readme).toContain('[`docs/ai-agent-system-prompt.md`](./docs/ai-agent-system-prompt.md)');
    expect(readme).toContain(`See the full lifecycle guide at: ${MIRROR}/blob/main/docs/ai-agent-system-prompt.md`);
    expect(await read('docs/ai-agent-system-prompt.md')).toContain('System Prompt');
  });

  it('simply has no guide link when the product has no guide', async () => {
    const files = (await render(spec())).filesWritten;
    expect(files).not.toContain('docs/ai-agent-system-prompt.md');
    const readme = await read('README.md');
    expect(readme).not.toContain('Full system prompt and workflow guide');
    expect(readme).not.toContain('See the full lifecycle guide');
    expect(readme).toContain('### Quick system prompt snippet');
  });

  it('a node published from the MCP repo keeps every one of these texts as it was', async () => {
    const { nodeRepoUrl: _mirror, ...legacy } = spec({ operations: [op('thing_get', 'Irreversible from the MCP.')] });
    await generateN8nNode({ spec: legacy, outputDir });
    const node = await read('nodes/Test/Test.node.ts');
    const readme = await read('README.md');
    expect(node.startsWith('// Auto-generated by the g-digital MCP distribution pipeline.\n// Source MCP: @g-digital/mcp-test (2.1.3)\n')).toBe(true);
    expect(node).toContain('requires n8n self-hosted with the @g-digital/mcp-* package');
    expect(readme).toContain('| `MCP_AUTH_USER_KEY` |');
    expect(readme).toContain('**→ Full system prompt and workflow guide:** [`@g-digital/n8n-agent-system-prompt`]');
    expect(readme).toContain('Irreversible from the MCP.');
  });
});
