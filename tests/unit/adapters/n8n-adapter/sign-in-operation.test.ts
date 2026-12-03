import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
  buildNodeVersionView,
  isSignInOperation,
  USER_KEY_SIGN_IN,
} from '../../../../src/adapters/n8n-adapter/version-view.js';
import type { N8nNodeSpec, N8nOperationSpec } from '../../../../src/adapters/n8n-adapter/types.js';
import { runTrackBLayer1 } from '../../../../src/gates/run-track-b-layer-1.js';

// "Login Session" answered 401 from n8n on GoCertius and on EAD Enterprise Suite from
// the release that added it (2.0.0, 2026-09) until 2026-12, with a credential that
// worked for every other operation.
//
// Its endpoint is the one the node itself signs in at: POST /user-keys/session, which
// takes the User Key in the body. The node posted the key there at the start of every
// run — and then, for this operation, posted to it a second time as an ordinary REST
// call. The operation has no parameters, so that second request carried no key, and
// the API refuses a request without one (its own test: "returns unauthorized if the
// body does not send a key").
//
// Nothing caught it because nothing ran the node. These tests do: the node the
// generator renders is compiled and executed against an API that behaves like the
// real one on the two endpoints involved.

function op(name: string, displayName: string, method: string, urlTemplate: string): N8nOperationSpec {
  const pathParams = [...urlTemplate.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  return {
    name,
    displayName,
    description: `${displayName}.`,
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

const SESSION_LOGIN = op('session_login', 'Login Session', 'POST', '/user-keys/session');
const PROFILE_GET = op('profile_get', 'Get Profile', 'GET', '/profile');
const THING_GET = op('thing_get', 'Get Thing', 'GET', '/things/{thingId}');

function spec(overrides: Partial<N8nNodeSpec> = {}): N8nNodeSpec {
  return {
    packageName: '@g-digital/n8n-nodes-test',
    sourceMcpPackageName: '@g-digital/mcp-test',
    version: '2.1.4',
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
    baseUrlRequired: true,
    defaultApiBaseUrl: 'https://api.example.com',
    credentials: [
      { envName: 'MCP_AUTH_USER_KEY', propName: 'userKey', displayName: 'User Key', isSecret: true, isRequired: true },
    ],
    operations: [SESSION_LOGIN, PROFILE_GET, THING_GET],
    ...overrides,
  };
}

describe('recognising the operation that is the node\'s own sign-in', () => {
  it('is the operation whose endpoint is where a user-key node signs in', () => {
    expect(USER_KEY_SIGN_IN).toEqual({ method: 'POST', path: '/user-keys/session' });
    expect(isSignInOperation('user-key', SESSION_LOGIN)).toBe(true);
  });

  it('goes by the endpoint, not by the name', () => {
    expect(isSignInOperation('user-key', op('anything_else', 'Anything Else', 'POST', '/user-keys/session'))).toBe(true);
    expect(isSignInOperation('user-key', op('session_login', 'Login Session', 'POST', '/session'))).toBe(false);
    expect(isSignInOperation('user-key', op('session_login', 'Login Session', 'GET', '/user-keys/session'))).toBe(false);
  });

  it('only on a node that signs in there: another auth style has no session of its own to report', () => {
    expect(isSignInOperation('oauth2-client-credentials', SESSION_LOGIN)).toBe(false);
    expect(isSignInOperation('email-password', SESSION_LOGIN)).toBe(false);
  });

  it('marks it in the view the template renders, and nothing else', () => {
    const view = buildNodeVersionView(spec());
    expect(view.hasSignInOperation).toBe(true);
    expect(view.fieldOperations.map((o) => [o.name, o.signInSuffix])).toEqual([
      ['session_login', ', signIn: true'],
      ['profile_get', ''],
      ['thing_get', ''],
    ]);
  });

  it('marks it on a retired operation too: the node versions that keep it must keep answering', () => {
    const view = buildNodeVersionView(
      spec({
        operations: [PROFILE_GET, THING_GET],
        retiredOperations: [{ lastVersion: 1, retiredIn: '2.2.0', operation: SESSION_LOGIN }],
      }),
    );
    expect(view.hasSignInOperation).toBe(true);
    expect(view.fieldOperations.find((o) => o.name === 'session_login')!.signInSuffix).toBe(', signIn: true');
  });

  it('a node without one is told so', () => {
    expect(buildNodeVersionView(spec({ operations: [PROFILE_GET, THING_GET] })).hasSignInOperation).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Running the rendered node
// ---------------------------------------------------------------------------

const BASE_URL = 'https://api.test.example';
const USER_KEY = 'uk_live_the-long-lived-key';
const USER_ID = '3f0c1a52-6f0e-4a55-9a0c-1d2e3f4a5b6c';

class NodeOperationError extends Error {
  constructor(_node: unknown, message: string | Error, readonly options?: { itemIndex?: number }) {
    super(typeof message === 'string' ? message : message.message);
  }
}
class NodeApiError extends Error {
  readonly httpCode?: string;
  constructor(_node: unknown, response: { message?: unknown; httpCode?: string }, options?: { httpCode?: string }) {
    super(String(response?.message ?? 'API error'));
    this.httpCode = options?.httpCode ?? response?.httpCode;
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
    if (id === 'n8n-workflow') {
      return { NodeApiError, NodeOperationError, NodeConnectionTypes: { Main: 'main' } };
    }
    if (id === 'node:crypto') return { randomUUID };
    throw new Error(`the rendered node requires '${id}', which this harness does not provide`);
  };
  new Function('module', 'exports', 'require', js)(module, module.exports, requireStub);
  return module.exports['Test'] as NodeClass;
}

/** A session token as the API issues it: three dot-separated parts, `exp` in seconds. */
function sessionToken(payload: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(payload)}`;
  return `${body}.${createHash('sha256').update(body).digest('base64url')}`;
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  authorization?: string;
}

interface FakeApi {
  calls: Call[];
  /** Tokens issued so far, oldest first. */
  issued: string[];
  /** What GET /profile answers; `undefined` behaves like the real API. */
  profile?: (call: Call, api: FakeApi) => { status: number; body: unknown } | 'network-error';
  /** Payload of each token issued. */
  tokenPayload: () => Record<string, unknown>;
}

/**
 * The two endpoints as production serves them: POST /user-keys/session is public and
 * reads `key` from the body — 201 with `{ jwt }`, 401 without a valid key — and
 * GET /profile wants that token as the Bearer.
 */
function fakeApi(over: Partial<FakeApi> = {}): FakeApi {
  const api: FakeApi = {
    calls: [],
    issued: [],
    tokenPayload: () => ({ sub: 'not-the-user-id', exp: Math.floor(Date.now() / 1000) + 3600 }),
    ...over,
  };
  const respond = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = {
      method: init.method ?? 'GET',
      path: String(url).replace(BASE_URL, ''),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      ...(headers['Authorization'] ? { authorization: headers['Authorization'] } : {}),
    };
    api.calls.push(call);
    const bearerIsLive = call.authorization === `Bearer ${api.issued[api.issued.length - 1]}`;

    if (call.method === 'POST' && call.path === '/user-keys/session') {
      if ((call.body as { key?: unknown } | undefined)?.key !== USER_KEY) {
        return respond(401, { message: 'Unauthorized', statusCode: 401 });
      }
      const jwt = sessionToken({ ...api.tokenPayload(), jti: api.issued.length });
      api.issued.push(jwt);
      return respond(201, { jwt });
    }
    if (call.method === 'GET' && call.path === '/profile') {
      if (api.profile) {
        const answer = api.profile(call, api);
        if (answer === 'network-error') throw new TypeError('fetch failed');
        return respond(answer.status, answer.body);
      }
      return bearerIsLive
        ? respond(200, { id: USER_ID, email: 'someone@example.com' })
        : respond(401, { message: 'Unauthorized', statusCode: 401 });
    }
    if (call.method === 'GET' && call.path.startsWith('/things/')) {
      return bearerIsLive ? respond(200, { id: call.path.split('/')[2] }) : respond(401, { message: 'Unauthorized' });
    }
    return respond(404, { message: `no such endpoint: ${call.method} ${call.path}` });
  });
  return api;
}

describe('Login Session, run from the node the generator renders', () => {
  let outputDir: string;
  beforeEach(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-sign-in-'));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(outputDir, { recursive: true, force: true });
  });

  const nodePath = () => path.join(outputDir, 'nodes/Test/Test.node.ts');
  const render = async (s: N8nNodeSpec = spec()): Promise<string> => {
    await generateN8nNode({ spec: s, outputDir });
    return fs.readFile(nodePath(), 'utf8');
  };

  /** Run the node as n8n does: one execute() over `items` input items. */
  const run = async (
    source: string,
    parameters: Record<string, unknown>,
    opts: { items?: number; userKey?: string; continueOnFail?: boolean } = {},
  ) => {
    const Node = loadNode(source);
    const items = Array.from({ length: opts.items ?? 1 }, () => ({ json: {} }));
    const context = {
      getInputData: (i?: number) => (i === undefined ? items : [items[i]]),
      getCredentials: async () => ({ baseUrl: `${BASE_URL}/`, userKey: opts.userKey ?? USER_KEY }),
      getNodeParameter: (name: string, _i: number, fallback?: unknown) =>
        name in parameters ? parameters[name] : fallback,
      getNode: () => ({ name: 'Test', typeVersion: 1 }),
      continueOnFail: () => opts.continueOnFail ?? false,
    };
    const [out] = await new Node().execute.call(context);
    return out!;
  };

  it('answers with who signed in and until when — the request without a key is never sent', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const api = fakeApi({ tokenPayload: () => ({ sub: 'not-the-user-id', exp }) });

    const out = await run(await render(), { operation: 'session_login' });

    expect(out).toEqual([
      {
        json: {
          authenticated: true,
          flow: 'user-key',
          message: 'Session is active.',
          userId: USER_ID,
          expiresAt: new Date(exp * 1000).toISOString(),
        },
        pairedItem: { item: 0 },
      },
    ]);
    // One sign-in, with the key, and the user read with the session it returned.
    expect(api.calls).toEqual([
      { method: 'POST', path: '/user-keys/session', body: { key: USER_KEY } },
      { method: 'GET', path: '/profile', body: undefined, authorization: `Bearer ${api.issued[0]}` },
    ]);
  });

  it('never hands the session token, or the key, to the workflow', async () => {
    const api = fakeApi();
    const out = await run(await render(), { operation: 'session_login' });
    const seen = JSON.stringify(out);
    expect(api.issued).toHaveLength(1);
    expect(seen).not.toContain(api.issued[0]);
    expect(seen).not.toContain(USER_KEY);
    expect(Object.keys(out[0]!.json).sort()).toEqual(['authenticated', 'expiresAt', 'flow', 'message', 'userId']);
  });

  it('takes the user ID from the profile, not from the token', async () => {
    fakeApi({ tokenPayload: () => ({ sub: 'someone-else', exp: Math.floor(Date.now() / 1000) + 60 }) });
    const [item] = await run(await render(), { operation: 'session_login' });
    expect(item!.json['userId']).toBe(USER_ID);
  });

  it('a profile that cannot be read does not fail a sign-in that worked: it is reported beside it', async () => {
    fakeApi({ profile: () => ({ status: 503, body: { message: 'unavailable' } }) });
    const [item] = await run(await render(), { operation: 'session_login' });
    expect(item!.json).toMatchObject({
      authenticated: true,
      message: 'Session is active, but the user could not be identified.',
      identityError: 'GET /profile returned HTTP 503',
    });
    expect(item!.json).not.toHaveProperty('userId');
    expect(item!.json).toHaveProperty('expiresAt');
  });

  it('nor does one that answers without an id, or a connection that drops', async () => {
    fakeApi({ profile: () => ({ status: 200, body: { email: 'someone@example.com' } }) });
    const source = await render();
    expect((await run(source, { operation: 'session_login' }))[0]!.json).toMatchObject({
      authenticated: true,
      identityError: 'GET /profile returned no id',
    });

    fakeApi({ profile: () => 'network-error' });
    expect((await run(source, { operation: 'session_login' }))[0]!.json).toMatchObject({
      authenticated: true,
      identityError: 'fetch failed',
    });
  });

  it('signs in again when the session ran out before this item was reached, and reports the new one', async () => {
    let first = true;
    const exps = [Math.floor(Date.now() / 1000) + 5, Math.floor(Date.now() / 1000) + 7200];
    const api = fakeApi({
      tokenPayload: () => ({ exp: exps[api.issued.length]! }),
      profile: (call, a) => {
        if (first) {
          first = false;
          return { status: 401, body: { message: 'Unauthorized' } };
        }
        return call.authorization === `Bearer ${a.issued[a.issued.length - 1]}`
          ? { status: 200, body: { id: USER_ID } }
          : { status: 401, body: { message: 'Unauthorized' } };
      },
    });

    const [item] = await run(await render(), { operation: 'session_login' });

    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /user-keys/session',
      'GET /profile',
      'POST /user-keys/session',
      'GET /profile',
    ]);
    // Every sign-in carried the key.
    expect(api.calls.filter((c) => c.path === '/user-keys/session').every((c) => (c.body as { key: string }).key === USER_KEY)).toBe(true);
    expect(item!.json).toMatchObject({ userId: USER_ID, expiresAt: new Date(exps[1]! * 1000).toISOString() });
  });

  it('reports the expiry the deployment set, however long: one day on one, 180 on another', async () => {
    // Seen live on 2026-12-03. The server-side copy of this reading treats anything
    // beyond a week as unreadable, which is right for deciding when to refresh and
    // wrong for telling a user when their session ends.
    const source = await render();
    const now = Math.floor(Date.now() / 1000);
    for (const days of [1, 180]) {
      const exp = now + days * 86_400;
      fakeApi({ tokenPayload: () => ({ exp }) });
      const [item] = await run(source, { operation: 'session_login' });
      expect(item!.json['expiresAt'], `${days} days`).toBe(new Date(exp * 1000).toISOString());
    }
  });

  it('gives no expiry rather than a made-up one when the token carries none it can report', async () => {
    const source = await render();
    const now = Math.floor(Date.now() / 1000);
    // Absent, not a number, already past, and in milliseconds instead of seconds.
    for (const payload of [{}, { exp: 'tomorrow' }, { exp: now - 60 }, { exp: (now + 3600) * 1000 }]) {
      fakeApi({ tokenPayload: () => payload });
      const [item] = await run(source, { operation: 'session_login' });
      expect(item!.json, JSON.stringify(payload)).toMatchObject({ authenticated: true, userId: USER_ID });
      expect(item!.json, JSON.stringify(payload)).not.toHaveProperty('expiresAt');
    }
  });

  it('a key the API refuses fails the node, as it does for every operation', async () => {
    const api = fakeApi();
    await expect(run(await render(), { operation: 'session_login' }, { userKey: 'revoked' })).rejects.toMatchObject({
      message: 'Unauthorized',
      httpCode: '401',
    });
    expect(api.calls.map((c) => c.path)).toEqual(['/user-keys/session']);
  });

  it('answers once per input item, with one sign-in for the whole run', async () => {
    const api = fakeApi();
    const out = await run(await render(), { operation: 'session_login' }, { items: 3 });
    expect(out.map((o) => (o as { pairedItem?: unknown }).pairedItem)).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
    expect(api.calls.filter((c) => c.path === '/user-keys/session')).toHaveLength(1);
  });

  it('leaves every other operation as it was: one REST call with the session', async () => {
    const api = fakeApi();
    const out = await run(await render(), { operation: 'thing_get', thingId: 't-1' });
    expect(out).toEqual([{ json: { id: 't-1' }, pairedItem: { item: 0 } }]);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /user-keys/session', 'GET /things/t-1']);
  });

  it('this API does refuse the call the node used to make — which is what users saw', async () => {
    // The node before the fix: the same render with the mark taken off the table.
    const api = fakeApi();
    const before = (await render()).replace(', signIn: true }', ' }');
    await expect(run(before, { operation: 'session_login' })).rejects.toMatchObject({ message: 'Unauthorized' });
    // Signed in with the key, then posted to the same endpoint twice without it (the
    // second is the replay every call gets after a 401).
    expect(api.calls.map((c) => [c.path, c.body])).toEqual([
      ['/user-keys/session', { key: USER_KEY }],
      ['/user-keys/session', {}],
      ['/user-keys/session', { key: USER_KEY }],
      ['/user-keys/session', {}],
    ]);
  });

  describe('rendered', () => {
    it('marks the operation in the table execute() reads', async () => {
      const node = await render();
      expect(node).toContain(`  'session_login': { method: 'POST', urlTemplate: "/user-keys/session", signIn: true },`);
      expect(node).toContain(`  'profile_get': { method: 'GET', urlTemplate: "/profile" },`);
      expect(node).toContain('stub?: true; signIn?: true }');
    });

    it('emits nothing at all for a node without such an operation', async () => {
      const node = await render(spec({ operations: [PROFILE_GET, THING_GET] }));
      expect(node).not.toContain('signIn');
      expect(node).not.toContain('sessionExpiry');
      expect(node).toContain(
        "// 'stub: true' means the tool has no REST annotation and requires self-hosted n8n.\n" +
          'const OPERATION_META: Record<string, { method: string; urlTemplate: string; stub?: true }> = {\n',
      );
    });

    it('still answers it on the node versions that keep it once it is retired', async () => {
      const retired = spec({
        operations: [PROFILE_GET, THING_GET],
        retiredOperations: [{ lastVersion: 1, retiredIn: '2.2.0', operation: SESSION_LOGIN }],
      });
      const node = await render(retired);
      expect(node).toContain(`  'session_login': { method: 'POST', urlTemplate: "/user-keys/session", signIn: true },`);
      fakeApi();
      expect((await run(node, { operation: 'session_login' }))[0]!.json).toMatchObject({ userId: USER_ID });
    });
  });

  describe('Layer 1 gate', () => {
    const nodeClassCheck = async (s: N8nNodeSpec = spec()) => {
      const result = await runTrackBLayer1({ mcpName: 'test', nodeDir: outputDir, spec: s, skipLinter: true });
      return result.checks.find((c) => c.name === 'node_class')!;
    };

    it('passes the node the generator renders', async () => {
      await render();
      expect((await nodeClassCheck()).passed).toBe(true);
    });

    it('fails a node that would send its own sign-in as a REST call', async () => {
      const node = await render();
      await fs.writeFile(nodePath(), node.replace(', signIn: true }', ' }'));
      const check = await nodeClassCheck();
      expect(check.passed).toBe(false);
      expect(JSON.stringify(check.error)).toMatch(/'session_login' is the node's own sign-in .* would be sent without the key and answer 401/);
    });

    it('fails a node that marks it but has lost the answer', async () => {
      const node = await render();
      await fs.writeFile(nodePath(), node.replace('        if (meta.signIn) {\n', '        if (false) {\n'));
      const check = await nodeClassCheck();
      expect(check.passed).toBe(false);
      expect(JSON.stringify(check.error)).toMatch(/does not answer the sign-in operation/);
    });

    it('asks nothing of a node without such an operation', async () => {
      const without = spec({ operations: [PROFILE_GET, THING_GET] });
      await render(without);
      expect((await nodeClassCheck(without)).passed).toBe(true);
    });
  });
});
