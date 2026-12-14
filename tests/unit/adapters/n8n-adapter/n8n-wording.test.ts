import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertNoMcpMention, generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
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

  it('does nothing for a product with no wording', () => {
    const operations = [op('thing_get', 'Uses the MCP.')];
    expect(applyN8nWording(null, { mcpName: 'test', description: 'Test MCP', operations })).toBe('Test MCP');
    expect(operations[0]!.description).toBe('Uses the MCP.');
  });

  it('GoCertius has its wording on file, and no other product is given one by accident', async () => {
    const goc = await loadN8nWording('gocertius');
    expect(goc?.description).toEqual({ find: 'GoCertius MCP: ', replace: 'GoCertius: ' });
    expect(Object.keys(goc?.operations ?? {}).sort()).toEqual(['evidence_delete', 'session_login']);
    for (const entry of [goc!.description!, ...Object.values(goc!.operations!)]) {
      expect(entry.replace).not.toMatch(/mcp/i);
    }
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
    // The two products share these operations and their upstream text; one n8n wording.
    expect(suite?.operations).toEqual(goc?.operations);
    for (const entry of [suite!.description!, ...Object.values(suite!.operations!)]) {
      expect(entry.replace).not.toMatch(/mcp/i);
    }
  });

  it('EAD Factory has its wording on file: four operations, and no node description to reword', async () => {
    const factory = await loadN8nWording('ead-factory');
    // Its node description is the n8n text generation declares; it never named the server.
    expect(factory?.description).toBeUndefined();
    expect(Object.keys(factory!.operations!).sort()).toEqual([
      'evidence_multipart_upload_start',
      'generate_evidence',
      'notification_document_add',
      'notification_document_upload_url_create',
    ]);
    // Fragments, not whole texts: the rest of each description is what the operation does.
    for (const entry of Object.values(factory!.operations!)) {
      expect(entry.whole).toBeUndefined();
      expect(entry.find).toMatch(/MCP/);
      expect(entry.replace).not.toMatch(/mcp/i);
    }
    // The node has no operation that uploads bytes or finishes a multipart upload, and
    // none called evidence_create_sealed: the n8n text must not send the user to them.
    expect(factory!.operations!.evidence_multipart_upload_start!.replace).not.toMatch(/evidence_create_sealed|FileInput/);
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
