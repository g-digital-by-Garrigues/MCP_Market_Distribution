import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import type { N8nNodeSpec, N8nOperationSpec } from '../../../../src/adapters/n8n-adapter/types.js';
import { oauth2NodeSpec } from '../../../helpers/n8n-oauth2-spec.js';

// EAD Factory serves each manager under its own path of one gateway, and the node puts
// that path between the credential's base URL and the operation's own. The table that
// says which operation goes where changed shape on 2026-12-14 — it is now written
// manager by manager and turned into the per-operation lookup when the node loads,
// because n8n's lint read one of its `'<operation>': '<path>'` pairs as a hardcoded
// secret (see "the base-prefix table" in node-versions.test.ts).
//
// A lookup built at load time is code, not data: a slip in it would send every request
// of a manager to the wrong URL and nothing that only reads the rendered text would
// notice. So this compiles the node the generator renders and runs it.

const BASE_URL = 'https://gateway.test.example';

function op(name: string, method: string, urlTemplate: string): N8nOperationSpec {
  const pathParams = [...urlTemplate.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  return {
    name,
    displayName: name,
    description: `${name}.`,
    httpMethod: method,
    httpUrlTemplate: urlTemplate,
    properties: pathParams.map((p) => ({
      name: p,
      displayName: p,
      type: 'string' as const,
      default: '',
      required: true,
      showForOperation: name,
    })),
  };
}

const OPERATIONS = [
  op('evidence_group_get', 'GET', '/api/v1/private/evidence-groups/{evidenceGroupId}'),
  // The pair n8n's lint flagged: a name with "certificate" next to a path of 16+ characters.
  op('signature_certificate_generate', 'POST', '/api/v1/private/signature-requests/{signatureRequestId}/certificate'),
  op('notification_request_status', 'GET', '/api/v1/private/requests/{requestId}/status'),
  op('plain_get', 'GET', '/api/v1/plain/{plainId}'),
];

const spec = (overrides: Partial<N8nNodeSpec> = {}): N8nNodeSpec => ({
  ...oauth2NodeSpec(),
  className: 'Test',
  operations: OPERATIONS,
  operationBasePrefix: [
    { operation: 'evidence_group_get', prefix: '/digital-trust' },
    { operation: 'signature_certificate_generate', prefix: '/signature-manager' },
    { operation: 'notification_request_status', prefix: '/notifications' },
    // 'plain_get' is deliberately absent: an operation without a manager gets no prefix.
  ],
  ...overrides,
});

class NodeOperationError extends Error {
  constructor(_node: unknown, message: string | Error) {
    super(typeof message === 'string' ? message : message.message);
  }
}
class NodeApiError extends Error {
  constructor(_node: unknown, response: { message?: unknown }) {
    super(String(response?.message ?? 'API error'));
  }
}

type NodeClass = new () => { execute(this: unknown): Promise<Array<Array<{ json: Record<string, unknown> }>>> };

/** Compile the rendered node and load it with a stand-in for n8n-workflow. */
function loadNode(source: string): NodeClass {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as Record<string, unknown> };
  const requireStub = (id: string): unknown => {
    if (id === 'n8n-workflow') return { NodeApiError, NodeOperationError, NodeConnectionTypes: { Main: 'main' } };
    if (id === 'node:crypto') return { randomUUID };
    throw new Error(`the rendered node requires '${id}', which this harness does not provide`);
  };
  new Function('module', 'exports', 'require', js)(module, module.exports, requireStub);
  return module.exports['Test'] as NodeClass;
}

describe('the per-manager base path, run from the node the generator renders', () => {
  let outputDir: string;
  beforeEach(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-base-prefix-'));
  });
  afterEach(async () => {
    await fs.rm(outputDir, { recursive: true, force: true });
  });

  const render = async (s: N8nNodeSpec): Promise<string> => {
    await generateN8nNode({ spec: s, outputDir });
    return fs.readFile(path.join(outputDir, 'nodes/Test/Test.node.ts'), 'utf8');
  };

  /** Run one operation as n8n does and return the requests the node made. */
  const requestsOf = async (source: string, parameters: Record<string, unknown>) => {
    const Node = loadNode(source);
    const requests: Array<{ credential: string; method: string; url: string }> = [];
    const items = [{ json: {} }];
    const context = {
      getInputData: (i?: number) => (i === undefined ? items : [items[i]]),
      // A trailing slash on the base URL is what users paste; the node must not double it.
      getCredentials: async () => ({ baseUrl: `${BASE_URL}/` }),
      getNodeParameter: (name: string, _i: number, fallback?: unknown) =>
        name in parameters ? parameters[name] : fallback,
      getNode: () => ({ name: 'Test', typeVersion: 1 }),
      continueOnFail: () => false,
      helpers: {
        async httpRequestWithAuthentication(
          this: unknown,
          credential: string,
          request: { method: string; url: string },
        ) {
          requests.push({ credential, method: request.method, url: request.url });
          return { statusCode: 200, body: { ok: true } };
        },
      },
    };
    const [out] = await new Node().execute.call(context);
    return { requests, out: out! };
  };

  it.each([
    ['evidence_group_get', { evidenceGroupId: 'g-1' }, 'GET', '/digital-trust/api/v1/private/evidence-groups/g-1'],
    [
      'signature_certificate_generate',
      { signatureRequestId: 's-1' },
      'POST',
      '/signature-manager/api/v1/private/signature-requests/s-1/certificate',
    ],
    ['notification_request_status', { requestId: 'r-1' }, 'GET', '/notifications/api/v1/private/requests/r-1/status'],
  ])('%s goes to its manager', async (operation, params, method, expectedPath) => {
    const { requests, out } = await requestsOf(await render(spec()), { operation, ...params });
    expect(requests).toEqual([{ credential: 'eadFactoryOAuth2Api', method, url: `${BASE_URL}${expectedPath}` }]);
    expect(out).toHaveLength(1);
  });

  it('an operation that belongs to no manager is sent to the base URL as it is', async () => {
    const { requests } = await requestsOf(await render(spec()), { operation: 'plain_get', plainId: 'p-1' });
    expect(requests.map((r) => r.url)).toEqual([`${BASE_URL}/api/v1/plain/p-1`]);
  });

  it('a product with a single API adds nothing between the base URL and the path', async () => {
    const { requests } = await requestsOf(await render(spec({ operationBasePrefix: undefined })), {
      operation: 'signature_certificate_generate',
      signatureRequestId: 's-1',
    });
    expect(requests.map((r) => r.url)).toEqual([
      `${BASE_URL}/api/v1/private/signature-requests/s-1/certificate`,
    ]);
  });

  // evidence_upload_url_create ends in _create, but its ID is the one of an evidence that
  // exists already: making one up would ask the API for a record nobody has.
  it('makes up an empty ID for a _create, never one that is part of the URL', async () => {
    const finish = op('evidence_upload_url_create', 'POST', '/evidences/{id}/upload-url');
    const create = op('evidence_create', 'POST', '/evidences');
    create.properties = [{ name: 'id', displayName: 'ID', type: 'string', default: '', showForOperation: 'evidence_create' }];
    const source = await render(spec({ operations: [finish, create], operationBasePrefix: undefined }));

    await expect(requestsOf(source, { operation: finish.name, id: '' })).rejects.toThrow(/id/);
    const { requests } = await requestsOf(source, { operation: finish.name, id: 'e-1' });
    expect(requests.map((r) => r.url)).toEqual([`${BASE_URL}/evidences/e-1/upload-url`]);

    const { out } = await requestsOf(source, { operation: create.name, id: '' });
    expect(out[0]!.json['id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
