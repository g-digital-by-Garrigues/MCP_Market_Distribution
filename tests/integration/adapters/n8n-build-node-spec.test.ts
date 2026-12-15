import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';

import {
  buildN8nNodeSpec,
  BuildN8nNodeSpecError,
  PRODUCT_OMITTED_OPERATIONS,
} from '../../../src/adapters/n8n-adapter/build-node-spec.js';
import { generateN8nNode } from '../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import { snapshotRetiredOperation } from '../../../src/adapters/n8n-adapter/snapshot-retired-operations.js';
import type { N8nRetiredOperation } from '../../../src/adapters/n8n-adapter/types.js';
import { POST_E18_ENV_VARS } from '../../fixtures/env-sets/post-e18-user-key.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const MULTI_TOOL_STUB = path.join(REPO_ROOT, 'tests', 'fixtures', 'test-mcp', 'server-multi-tool.mjs');
// Story 18.4: >= 8 REST tools spanning the real resource prefixes, incl. the
// three emitted id_verification_* names and a deliberate unroutable offender.
const RESOURCES_STUB = path.join(REPO_ROOT, 'tests', 'fixtures', 'test-mcp', 'server-resources.mjs');
// Two tools on one REST call (GET /profile), as in the real GoCertius / Suite sources.
const SESSION_INFO_STUB = path.join(REPO_ROOT, 'tests', 'fixtures', 'test-mcp', 'server-session-info.mjs');
const DEAD_END_STUB = path.join(REPO_ROOT, 'tests', 'fixtures', 'test-mcp', 'server-dead-end.mjs');
const SERVER_ONLY_INPUT_STUB = path.join(REPO_ROOT, 'tests', 'fixtures', 'test-mcp', 'server-server-only-input.mjs');

interface SetupOpts {
  mcpName: string;
  /** Extra fields merged into the .distribution.yaml fixture. */
  distributionOverrides?: Record<string, unknown>;
  /** When omitted, server.json is written with two environmentVariables. */
  /** `isSecret` is optional so a fixture can exercise the name-suffix secret rule. */
  envVars?: Array<{ name: string; description: string; isSecret?: boolean; isRequired: boolean }>;
  /** When false, no server.json is written so we can exercise the missing-file branch. */
  writeServerJson?: boolean;
  /** When false, no src/tools/*.ts REST annotations are written, so every tool
   * is a non-REST stub (exercises the omit-stub branch). */
  writeToolAnnotations?: boolean;
  /**
   * Story 18.4: the `// n8n-http:` annotations to write, keyed by tool name.
   * Defaults to the three widget tools of server-multi-tool.mjs. A tool the stub
   * advertises but this map omits stays a non-REST STUB and never enters
   * `operations` — which is how a test drops one tool from the fixture.
   */
  toolAnnotations?: Record<string, string>;
}

async function setupFixture(opts: SetupOpts): Promise<{
  repoRoot: string;
  packageDir: string;
  cleanup: () => Promise<void>;
}> {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-adapter-spec-'));
  const packageDir = path.join(repoRoot, 'pending-to-publish', opts.mcpName);
  await fs.mkdir(packageDir, { recursive: true });

  const distribution = {
    distribution_schema_version: 1,
    reverse_dns_name: `io.github.test/${opts.mcpName}`,
    npm_scope: '@g-digital',
    npm_package_name: `@g-digital/mcp-${opts.mcpName}`,
    docker_image_name: `gdigital/${opts.mcpName}`,
    n8n_adapter_target_name: `n8n-nodes-${opts.mcpName}`,
    license: 'MIT',
    credential_help_url: 'https://example.com',
    target_overrides: {},
    ...(opts.distributionOverrides ?? {}),
  };
  await fs.writeFile(path.join(packageDir, '.distribution.yaml'), yaml.dump(distribution));
  // Minimal mcp-pipeline.yaml so the loader's parent registry parses.
  const registry = {
    pipeline_version: 1,
    mcp_schema_version: '2025-12-11',
    n8n_node_api_version: '1.0',
    mcps: { [opts.mcpName]: { repo_url: 'https://github.com/test/test-mcp' } },
  };
  await fs.writeFile(path.join(repoRoot, 'mcp-pipeline.yaml'), yaml.dump(registry));

  if (opts.writeServerJson !== false) {
    // Default: the real post-Epic-18 emitted contract (one User Key credential, a
    // required non-secret base URL, the inbound-introspection MCP_SVC_* trio and the
    // transport tail). MCP_HTTP_HOST is the allowlist canary — it is in the real
    // contract and must never reach the n8n credential.
    const envVars = opts.envVars ?? POST_E18_ENV_VARS;
    const serverJson = {
      $schema: 'https://example.com/server.schema.json',
      name: distribution.reverse_dns_name,
      description: 'A test multi-tool MCP.',
      version: '1.0.0',
      repository: { source: 'github', url: 'https://github.com/test/test-mcp' },
      packages: [
        {
          identifier: distribution.npm_package_name,
          registryType: 'npm',
          transport: { type: 'stdio' },
          version: '1.0.0',
          environmentVariables: envVars,
        },
      ],
    };
    await fs.writeFile(path.join(packageDir, 'server.json'), JSON.stringify(serverJson, null, 2));
  }

  // REST annotations for the stub MCP's tools so they are REST-capable
  // operations (not omitted as non-REST stubs). The adapter reads the
  // `// n8n-http: METHOD /path` header from src/tools/<tool>.ts.
  if (opts.writeToolAnnotations !== false) {
    const toolsDir = path.join(packageDir, 'src', 'tools');
    await fs.mkdir(toolsDir, { recursive: true });
    const annotations: Record<string, string> = opts.toolAnnotations ?? {
      get_widget: '// n8n-http: GET /widgets/{widget_id}',
      list_widgets: '// n8n-http: GET /widgets',
      submit_widget: '// n8n-http: POST /widgets',
    };
    for (const [tool, header] of Object.entries(annotations)) {
      await fs.writeFile(path.join(toolsDir, `${tool}.ts`), `${header}\nexport {};\n`);
    }
  }

  return {
    repoRoot,
    packageDir,
    cleanup: async () => fs.rm(repoRoot, { recursive: true, force: true }),
  };
}

describe('buildN8nNodeSpec (integration with stub MCP)', () => {
  it('Story 13.3: manager_api_base_paths → per-operation base prefix (one credential, many managers)', async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      distributionOverrides: {
        // Both managers declared; the stub's ops classify as 'signature', so only the
        // signature prefix is applied and none get the evidence prefix (discrimination).
        manager_api_base_paths: { evidence: '/digital-trust', signature: '/signature-manager' },
      },
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      const prefixes = Object.fromEntries(
        (spec.operationBasePrefix ?? []).map((e) => [e.operation, e.prefix]),
      );
      // Every stub op resolves to the signature manager → its prefix; none get evidence's.
      expect(prefixes['get_widget']).toBe('/signature-manager');
      expect(prefixes['list_widgets']).toBe('/signature-manager');
      expect(prefixes['submit_widget']).toBe('/signature-manager');
      expect(Object.values(prefixes)).not.toContain('/digital-trust');
    } finally {
      await cleanup();
    }
  });

  it('Story 13.3: no manager_api_base_paths → no operationBasePrefix (single-API product unchanged)', async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool' });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      expect(spec.operationBasePrefix).toBeUndefined();
      // Story 13.4: single-API product keeps plain operation labels (no manager initials).
      expect(spec.operations.find((o) => o.name === 'get_widget')?.displayName).toBe('Get Widget');
    } finally {
      await cleanup();
    }
  });

  it('Story 13.4: multi-manager product prefixes operation labels with manager initials', async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      distributionOverrides: {
        manager_api_base_paths: { evidence: '/digital-trust', signature: '/signature-manager' },
      },
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      // Stub ops classify as the signature manager → 'SM' prefix, manager word dropped.
      expect(spec.operations.find((o) => o.name === 'get_widget')?.displayName).toBe('SM Get Widget');
      expect(spec.operations.find((o) => o.name === 'list_widgets')?.displayName).toBe('SM List Widgets');
      expect(spec.operations.find((o) => o.name === 'submit_widget')?.displayName).toBe('SM Submit Widget');
      // The initials are for the dropdown. The action — what n8n's actions panel lists
      // under the manager's heading, in sentence case — goes without them: it read
      // "Sm get widget".
      expect(spec.operations.find((o) => o.name === 'get_widget')?.actionLabel).toBe('Get Widget');
      expect(spec.operations.find((o) => o.name === 'submit_widget')?.actionLabel).toBe('Submit Widget');
    } finally {
      await cleanup();
    }
  });

  it('Story 13.6: query_param_style flows to the spec (flat / default undefined)', async () => {
    const flat = await setupFixture({
      mcpName: 'multi-tool',
      distributionOverrides: { query_param_style: 'flat' },
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot: flat.repoRoot, packageDir: flat.packageDir, mcpName: 'multi-tool',
        version: '1.0.0', inspectorCommand: process.execPath, inspectorArgs: [MULTI_TOOL_STUB], inspectorTimeoutMs: 10_000,
      });
      expect(spec.queryParamStyle).toBe('flat');
    } finally {
      await flat.cleanup();
    }
    const def = await setupFixture({ mcpName: 'multi-tool' });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot: def.repoRoot, packageDir: def.packageDir, mcpName: 'multi-tool',
        version: '1.0.0', inspectorCommand: process.execPath, inspectorArgs: [MULTI_TOOL_STUB], inspectorTimeoutMs: 10_000,
      });
      expect(spec.queryParamStyle).toBeUndefined();
    } finally {
      await def.cleanup();
    }
  });

  it('reads the credential baseUrl default from the DECLARED api_base_url and says so in the n8n text', async () => {
    // generation @3a1ff12 (2026-11-27) declares the host in .distribution.yaml; it
    // replaced our regex over session_login.ts (agreed on #255). Synthetic host only.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      distributionOverrides: { api_base_url: 'https://api.example.test', n8n_connector_display_name: 'Multi Tool Pro' },
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      expect(spec.authStyle).toBe('user-key');
      expect(spec.defaultApiBaseUrl).toBe('https://api.example.test');
      expect(spec.baseUrlDescription).toBe(
        'The Multi Tool Pro API root. Pre-filled with the production host; change it only to reach another environment.',
      );
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('builds a spec with one operation per tool from the multi-tool stub', async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool' });
    try {
      const { spec, unsupportedNotes } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });

      // High-level shape.
      expect(spec.packageName).toBe('@g-digital/n8n-nodes-multi-tool');
      expect(spec.version).toBe('1.0.0');
      expect(spec.className).toBe('MultiTool');
      expect(spec.displayName).toBe('Multi Tool');
      expect(spec.nodeName).toBe('multi-tool');

      // One operation per stubbed tool.
      const opNames = spec.operations.map((o) => o.name).sort();
      expect(opNames).toEqual(['get_widget', 'list_widgets', 'submit_widget']);

      // get_widget operation has the required widget_id property tagged for its scope.
      const getWidget = spec.operations.find((o) => o.name === 'get_widget')!;
      expect(getWidget.properties).toHaveLength(1);
      expect(getWidget.properties[0]).toMatchObject({
        name: 'widget_id',
        type: 'string',
        required: true,
        showForOperation: 'get_widget',
      });

      // list_widgets has 3 props with the right types + numberConstraints.
      const listWidgets = spec.operations.find((o) => o.name === 'list_widgets')!;
      const pageSize = listWidgets.properties.find((p) => p.name === 'page_size')!;
      expect(pageSize.type).toBe('number');
      expect(pageSize.numberConstraints).toEqual({
        minValue: 1,
        maxValue: 100,
        numberPrecision: 0,
      });
      const sort = listWidgets.properties.find((p) => p.name === 'sort')!;
      expect(sort.type).toBe('options');
      expect(sort.options).toEqual([
        { name: 'Asc', value: 'asc' },
        { name: 'Desc', value: 'desc' },
      ]);

      // submit_widget has nested object → 'json' + diagnostic note.
      // Story 13.2b (FR52): metadata is optional and non-conditional → tier 4, so it
      // lives in the Additional Fields collection rather than top-level.
      const submitWidget = spec.operations.find((o) => o.name === 'submit_widget')!;
      expect(submitWidget.properties.some((p) => p.name === 'metadata')).toBe(false);
      const metadata = submitWidget.additionalFields!.find((p) => p.name === 'metadata')!;
      expect(metadata.type).toBe('json');
      expect(unsupportedNotes.some((n) => n.includes("'metadata'"))).toBe(true);
      // ...and listed for execute() to parse: n8n's JSON editor hands it over as a string.
      expect(spec.jsonProperties).toEqual([{ operation: 'submit_widget', names: ['metadata'], textNames: [] }]);

      // Epic 18: declaring MCP_AUTH_USER_KEY makes this a user-facing product with a
      // single upstream credential → 'user-key'.
      expect(spec.authStyle).toBe('user-key');
      // Credentials are the allowlisted auth fields only; the MCP_HTTP_HOST
      // server-runtime var, the MCP_SVC_* introspection trio and MCP_API_BASE_URL
      // are all dropped (the base URL has its own template-emitted property).
      expect(spec.credentials.map((c) => c.propName)).toEqual(['userKey']);
      const key = spec.credentials.find((c) => c.envName === 'MCP_AUTH_USER_KEY')!;
      expect(key.displayName).toBe('User Key');
      expect(key.isSecret).toBe(true);
      // AC4: requiredness comes from the declared contract, not from secrecy.
      expect(key.isRequired).toBe(true);
      // AC3: the description is the authored text PLUS the credential-help suffix
      // that generate-environment-variables appends to every secret.
      expect(key.description).toBe(
        'Long-lived GoCertius user key, exchanged automatically for a short-lived session token. Use it for headless or automated access instead of an account password. (See https://www.gocertius.io for credential acquisition.)',
      );
      // AC5: MCP_API_BASE_URL is declared required → the template-emitted baseUrl
      // property renders required, without becoming a second credential field.
      expect(spec.baseUrlRequired).toBe(true);
      // Decided 2026-11-27 (#264 §6): on user-key products the n8n form gets its own
      // short text, not the server-operator copy ("Required only when
      // MCP_AUTH_USER_KEY is also set … inbound Bearer only") that contradicts a
      // required field. No api_base_url declared here → no "pre-filled" claim.
      expect(spec.defaultApiBaseUrl).toBe('');
      expect(spec.baseUrlDescription).toBe('The Multi Tool API root.');
      expect(spec.credentials.some((c) => c.envName === 'MCP_HTTP_HOST')).toBe(false);
      expect(spec.credentials.some((c) => c.envName === 'MCP_API_BASE_URL')).toBe(false);
      expect(spec.credentials.some((c) => c.envName.startsWith('MCP_SVC_'))).toBe(false);
      // The OAuth2 form is documented for the OAuth2 style only.
      expect(spec.oauth2Fields).toBeUndefined();
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('detects generic OAuth2 client_credentials (MCP_SVC_*) and emits NO env-derived credential props (Epic 16: extends oAuth2Api)', async () => {
    // The generator generalized the hardcoded OKTA_* trio to a provider-agnostic
    // MCP_SVC_* set. detectAuthStyle must recognize MCP_SVC_TOKEN_URL. Epic 16: the
    // credential now extends n8n's oAuth2Api, so Client ID / Client Secret / Access
    // Token URL / Scope come from the base type — build-node-spec emits an EMPTY
    // credentials list (no mcpSvc* custom props), and never the introspect URL or
    // transport config.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: [
        { name: 'MCP_SVC_TOKEN_URL', description: 'OAuth2 token endpoint.', isSecret: false, isRequired: true },
        { name: 'MCP_SVC_CLIENT_ID', description: 'OAuth2 client id.', isSecret: false, isRequired: true },
        { name: 'MCP_SVC_CLIENT_SECRET', description: 'OAuth2 client secret.', isSecret: true, isRequired: true },
        { name: 'MCP_SVC_SCOPE', description: 'OAuth2 scope.', isSecret: false, isRequired: false },
        { name: 'MCP_SVC_INTROSPECT_URL', description: 'Inbound bearer introspection (server config).', isSecret: false, isRequired: false },
        { name: 'MCP_HTTP_HOST', description: 'MCP server HTTP bind host.', isSecret: false, isRequired: false },
        { name: 'MCP_API_BASE_URL', description: 'Gateway ROOT URL (e.g. https://api.int.example.test).', isSecret: false, isRequired: false },
      ],
      distributionOverrides: { api_base_url: 'https://api.example.test' },
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });

      expect(spec.authStyle).toBe('oauth2-client-credentials');
      // Epic 16: no env-derived credential props — the oAuth2Api base owns the OAuth
      // fields; the template renders only baseUrl + hidden grantType/authentication.
      expect(spec.credentials).toEqual([]);
      // …but the README has to document the form the user fills in: the four fields of
      // n8n's own OAuth2 credential, under n8n's labels, with what the product declares
      // about each. The introspection URL configures the server, not the node: left out.
      expect(spec.oauth2Fields).toEqual([
        { displayName: 'Access Token URL', isSecret: false, isRequired: true, description: 'OAuth2 token endpoint.' },
        { displayName: 'Client ID', isSecret: false, isRequired: true, description: 'OAuth2 client id.' },
        { displayName: 'Client Secret', isSecret: true, isRequired: true, description: 'OAuth2 client secret.' },
        { displayName: 'Scope', isSecret: false, isRequired: false, description: 'OAuth2 scope.' },
      ]);
      // Epic 16: OAuth2 credentials must follow n8n's naming convention
      // (@n8n/community-nodes/cred-class-oauth2-naming) or the linter rejects them.
      expect(spec.credentialClassName).toMatch(/OAuth2Api$/);
      expect(spec.credentialParamName).toContain('OAuth2');
      // The n8n-only short text is for user-key products: the OAuth2 style (EAD
      // Factory) keeps its AUTHORED base-URL description, while its default now comes
      // from the declared api_base_url (gateway root) like every other product.
      expect(spec.baseUrlDescription).toBe('Gateway ROOT URL (e.g. https://api.int.example.test).');
      expect(spec.defaultApiBaseUrl).toBe('https://api.example.test');
      // "Need credentials?" points at the DECLARED credential_help_url, never at the
      // first URL some env-var description happens to contain (EAD Factory 1.4.0 sent
      // users to "sign up or log in" at its INT API host).
      expect(spec.credentialAcquisitionUrl).toBe('https://example.com');
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('user key + MCP_SVC_CLIENT_* (no MCP_SVC_TOKEN_URL) → user-key, NOT oauth2 (user-facing wins)', async () => {
    // GoCertius / EAD Enterprise Suite declare BOTH a user-key surface AND an
    // MCP_SVC_CLIENT_ID/SECRET pair — the latter are the server's own resource-server
    // credentials for INBOUND token introspection, not an n8n sign-in. They are also
    // members of the oauth2 allowlist, so they stay out of the form only because
    // MCP_SVC_TOKEN_URL (the sole oauth2 discriminator) is absent. Replaces the
    // Epic 14 email-vs-MCP_SVC precedence test, whose premise (MCP_AUTH_EMAIL) was
    // deleted upstream in Epic 18.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: [
        { name: 'MCP_AUTH_USER_KEY', description: 'Long-lived user key.', isSecret: true, isRequired: true },
        { name: 'MCP_SVC_CLIENT_ID', description: 'Introspection client id (server-side).', isSecret: false, isRequired: false },
        { name: 'MCP_SVC_CLIENT_SECRET', description: 'Introspection client secret (server-side).', isSecret: true, isRequired: false },
        { name: 'MCP_SVC_INTROSPECT_URL', description: 'Inbound bearer introspection (server config).', isSecret: false, isRequired: false },
      ],
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });

      expect(spec.authStyle).toBe('user-key');
      // Surface = the User Key alone. NO mcpSvc* leaks in.
      expect(spec.credentials.map((c) => c.propName)).toEqual(['userKey']);
      expect(spec.credentials.some((c) => c.propName.startsWith('mcpSvc'))).toBe(false);
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('exposes MCP_AUTH_USER_KEY as the secret, required userKey credential (Epic 18)', async () => {
    // The real gocertius / ead-enterprise-suite surface after the E18 propagation:
    // one User Key, alongside the server's own inbound-introspection trio and the
    // transport tail. Everything that is not the User Key must be dropped.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: POST_E18_ENV_VARS,
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });

      expect(spec.authStyle).toBe('user-key');
      expect(spec.credentials.map((c) => c.propName)).toEqual(['userKey']);
      const key = spec.credentials.find((c) => c.envName === 'MCP_AUTH_USER_KEY')!;
      expect(key.propName).toBe('userKey');
      expect(key.displayName).toBe('User Key');
      // The declared `# isSecret: true` alone is enough here — the _KEY$ suffix rule
      // is a separate fail-closed backstop and must not be what carries this.
      expect(key.isSecret).toBe(true);
      expect(key.isRequired).toBe(true);
      // Server config never reaches the credential form (fail-closed allowlist).
      expect(spec.credentials.some((c) => c.envName.startsWith('MCP_OPENID'))).toBe(false);
      expect(spec.credentials.some((c) => c.envName.startsWith('MCP_SVC'))).toBe(false);
    } finally {
      await cleanup();
    }
  }, 30_000);

  describe('the REST call a tool declares in its opening comment', () => {
    async function specWithToolSources(sources: Record<string, string>) {
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', writeToolAnnotations: false });
      try {
        const toolsDir = path.join(packageDir, 'src', 'tools');
        await fs.mkdir(toolsDir, { recursive: true });
        for (const [tool, source] of Object.entries(sources)) {
          await fs.writeFile(path.join(toolsDir, `${tool}.ts`), source);
        }
        return await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [MULTI_TOOL_STUB],
          inspectorTimeoutMs: 10_000,
        });
      } finally {
        await cleanup();
      }
    }

    it('is found however long that comment is', async () => {
      // The reader used to stop at line 8. Generation explains some tools at length:
      // `session_info` has carried its marker on line 9 since July 2026 (it left the
      // GoCertius and Suite nodes with 1.5.0 / 1.6.0, read then as a lost annotation), and with
      // generator @c66ba66 `dossier_certify` carries it on line 10 — which would have
      // taken a released operation out of GoCertius's and the Suite's nodes.
      const longComment = [
        '// AUTO-GENERATED by @suite/generator — do not edit by hand.',
        '//',
        ...Array.from({ length: 12 }, (_, i) => `// What this tool does, line ${i + 1}.`),
        '// Sourced from operation: widgetsSubmit (POST /widgets)',
        '',
        "import { z } from 'zod';",
        'export {};',
      ].join('\n');
      const { spec } = await specWithToolSources({
        get_widget: '// n8n-http: GET /widgets/{widget_id}\nexport {};\n',
        list_widgets: '// n8n-http: GET /widgets\nexport {};\n',
        submit_widget: longComment,
      });
      const submit = spec.operations.find((o) => o.name === 'submit_widget');
      expect(submit).toBeDefined();
      expect(submit!.httpMethod).toBe('POST');
      expect(submit!.httpUrlTemplate).toBe('/widgets');
    }, 30_000);

    it('is NOT read from below the first line of code', async () => {
      // The contract is the opening comment. A `// n8n-http:` that appears further down
      // — in an example, in a string, next to a helper — declares nothing.
      const { spec, unsupportedNotes } = await specWithToolSources({
        get_widget: '// n8n-http: GET /widgets/{widget_id}\nexport {};\n',
        list_widgets: '// n8n-http: GET /widgets\nexport {};\n',
        submit_widget: "// A custom tool.\nimport { z } from 'zod';\n// n8n-http: POST /widgets\nexport {};\n",
      });
      expect(spec.operations.map((o) => o.name).sort()).toEqual(['get_widget', 'list_widgets']);
      expect(unsupportedNotes.some((n) => n.includes('submit_widget') && n.includes('OMITTED'))).toBe(true);
    }, 30_000);
  });

  describe('an operation a product leaves out on purpose', () => {
    const annotations = {
      profile_get: '// n8n-http: GET /profile',
      session_info: '// n8n-http: GET /profile',
      case_file_create: '// n8n-http: POST /case-files',
    };

    it('GoCertius and the Suite leave session_info out, each with a reason, and keep Get Profile', () => {
      for (const product of ['gocertius', 'ead-enterprise-suite']) {
        const omitted = PRODUCT_OMITTED_OPERATIONS[product]!;
        expect(Object.keys(omitted)).toEqual(['session_info']);
        expect(omitted.session_info!.length).toBeGreaterThan(20);
        // The reason given is "the node already offers this call as Get Profile".
        expect(omitted).not.toHaveProperty('profile_get');
      }
      // EAD Factory has no such tool and no entry.
      expect(PRODUCT_OMITTED_OPERATIONS['ead-factory']).toBeUndefined();
    });

    it('session_info declares GET /profile, the node keeps only Get Profile, and the build says so', async () => {
      // Run under the fixture product with GoCertius's own entry: the real product
      // name would pull in GoCertius's wording and registries, which this fixture's
      // three tools cannot satisfy.
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', toolAnnotations: annotations });
      try {
        const { spec, unsupportedNotes } = await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [SESSION_INFO_STUB],
          inspectorTimeoutMs: 10_000,
          omittedOperations: PRODUCT_OMITTED_OPERATIONS.gocertius!,
        });
        const names = spec.operations.map((o) => o.name);
        expect(names).toContain('profile_get');
        expect(names).toContain('case_file_create');
        expect(names).not.toContain('session_info');
        // Not silently: the note names the call it declares and the reason it is out.
        const note = unsupportedNotes.find((n) => n.includes("'session_info'"));
        expect(note).toBeDefined();
        expect(note).toContain('GET /profile');
        expect(note).toContain('left out of the n8n node on purpose');
        // And it is not reported as a tool WITHOUT a REST call, which it is not.
        expect(unsupportedNotes.some((n) => n.includes('session_info') && n.includes('has no REST endpoint'))).toBe(false);
      } finally {
        await cleanup();
      }
    }, 30_000);

    it('is a per-product decision: another product with the same tool gets the operation', async () => {
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', toolAnnotations: annotations });
      try {
        const { spec } = await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [SESSION_INFO_STUB],
          inspectorTimeoutMs: 10_000,
        });
        expect(spec.operations.map((o) => o.name)).toContain('session_info');
      } finally {
        await cleanup();
      }
    }, 30_000);
  });

  // The server's descriptions recommend its own tools to each other, and some of them
  // are no operation of the node. Until 2026-12-15 those sentences went out as they
  // were: 30 operations of the three published nodes sent the reader to a tool n8n
  // does not show ("Prefer evidence_create_sealed…", "userId (from session_info)").
  describe('a text of the node that names a tool the node does not have', () => {
    // session_info: declares a REST call and is left out on purpose.
    // evidence_upload: no marker, so it is no operation.
    const annotations = {
      profile_get: '// n8n-http: GET /profile',
      session_info: '// n8n-http: GET /profile',
      evidence_upload_url_create: '// n8n-http: POST /evidences/{evidenceId}/upload-url',
      case_file_list: '// n8n-http: GET /users/{userId}/case-files',
    };
    const leftOut = { session_info: 'the node already offers GET /profile as Get Profile' };
    const reworded = {
      schema_version: 1 as const,
      mcp_name: 'multi-tool',
      operations: {
        case_file_list: [
          { find: '(from session_info)', replace: '(from profile_get)', absent: ['session_info'] },
          { property: 'status', find: ' (evidence_upload)', replace: '', absent: ['evidence_upload'] },
        ],
      },
    };

    async function build(overrides: Partial<Parameters<typeof buildN8nNodeSpec>[0]>) {
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', toolAnnotations: annotations });
      try {
        return await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [DEAD_END_STUB],
          inspectorTimeoutMs: 10_000,
          omittedOperations: leftOut,
          ...overrides,
        });
      } finally {
        await cleanup();
      }
    }

    it('STOPS the build, and says which text names which tool', async () => {
      const attempt = build({ n8nWording: null });
      await expect(attempt).rejects.toThrow(BuildN8nNodeSpecError);
      await expect(attempt).rejects.toThrow(/sends its reader to 2 tool\(s\) it does not have/);
      // The operation's own description, and a field's.
      await expect(attempt).rejects.toThrow(/- 'case_file_list' names 'session_info'/);
      await expect(attempt).rejects.toThrow(/- the field 'status' of 'case_file_list' names 'evidence_upload'/);
      // An operation the node HAS is not a dead end, even though an absent tool's name
      // is the start of its own (evidence_upload / evidence_upload_url_create).
      await expect(attempt).rejects.not.toThrow(/names 'evidence_upload_url_create'/);
      // It says where the wording goes.
      await expect(attempt).rejects.toThrow(/templates\/n8n-adapter\/wording\/multi-tool\.json/);
    }, 30_000);

    it('builds once each sentence has its n8n wording, and the node says only what it offers', async () => {
      const { spec } = await build({ n8nWording: reworded });
      const list = spec.operations.find((o) => o.name === 'case_file_list')!;
      expect(list.description).toBe(
        'List case files. Pass userId (from profile_get) to scope the list. See evidence_upload_url_create.',
      );
      const status = [...list.properties, ...(list.additionalFields ?? [])].find((f) => f.name === 'status')!;
      expect(status.description).not.toContain('evidence_upload');
      expect(JSON.stringify(spec.operations)).not.toMatch(/session_info/);
    }, 30_000);

    it('STOPS again the day the tool is an operation of the node: the rewording has lost its reason', async () => {
      // No omission: session_info is an operation now, as it would be for a tool that
      // gets its marker upstream. The sentence that was reworded is the right one again.
      const attempt = build({ n8nWording: reworded, omittedOperations: {} });
      await expect(attempt).rejects.toThrow(/because the node has no 'session_info' — and now it does/);
      await expect(attempt).rejects.toThrow(/\(from session_info\)/);
    }, 30_000);
  });

  // A marked tool may take an input its REST call does not: the server's tool acts on
  // it in its own code. The node makes the one call, so the input would be a field that
  // does nothing. GoCertius and the Suite published "File URL" that way until 2.1.3 /
  // 2.1.2: filled in, the evidence was registered and no byte was ever uploaded.
  describe('an input only the server acts on', () => {
    const annotations = {
      evidence_create: '// n8n-http: POST /evidences',
      evidence_get: '// n8n-http: GET /evidences/{evidenceId}',
    };
    const fileUrl = { evidence_create: { fileUrl: 'the server downloads and uploads the file itself' } };
    const reworded = {
      schema_version: 1 as const,
      mcp_name: 'multi-tool',
      operations: {
        evidence_create: {
          find: ' Or pass `fileUrl` and the file is uploaded for you.',
          replace: '',
          absent_property: ['fileUrl'],
        },
      },
    };

    async function build(
      overrides: Partial<Parameters<typeof buildN8nNodeSpec>[0]>,
      toolAnnotations: Record<string, string> = annotations,
    ) {
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', toolAnnotations });
      try {
        return await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [SERVER_ONLY_INPUT_STUB],
          inspectorTimeoutMs: 10_000,
          ...overrides,
        });
      } finally {
        await cleanup();
      }
    }
    const fieldsOf = (op: { properties: { name: string }[]; additionalFields?: { name: string }[] }) =>
      [...op.properties, ...(op.additionalFields ?? [])].map((f) => f.name);

    it('is a field of the operation unless the product says otherwise — every input of a marked tool is', async () => {
      const { spec } = await build({ n8nWording: null });
      expect(fieldsOf(spec.operations.find((o) => o.name === 'evidence_create')!)).toEqual(['title', 'fileUrl']);
    }, 30_000);

    it('is left out of the node, the text stops offering it, and the build says so', async () => {
      const { spec, unsupportedNotes } = await build({ serverOnlyInputs: fileUrl, n8nWording: reworded });
      const create = spec.operations.find((o) => o.name === 'evidence_create')!;
      expect(fieldsOf(create)).toEqual(['title']);
      expect(create.description).toBe('Registers an evidence and returns its upload URL.');
      // Nothing the template reads still carries it: no field, no default, no JSON flag.
      expect(JSON.stringify(spec)).not.toContain('fileUrl');
      const note = unsupportedNotes.find((n) => n.includes("Input 'fileUrl' of 'evidence_create'"));
      expect(note).toContain('left out of the n8n node on purpose: the server downloads and uploads the file itself');
    }, 30_000);

    it('STOPS the build while a text still offers the input that was left out', async () => {
      const attempt = build({ serverOnlyInputs: fileUrl, n8nWording: null });
      await expect(attempt).rejects.toThrow(BuildN8nNodeSpecError);
      await expect(attempt).rejects.toThrow(/still offers its reader an input it leaves out/);
      await expect(attempt).rejects.toThrow(/- 'evidence_create' names 'fileUrl'/);
      await expect(attempt).rejects.toThrow(/absent_property/);
    }, 30_000);

    it('STOPS on an entry that leaves nothing out: the list says exactly what the node hides', async () => {
      // The tool lost the input upstream.
      await expect(
        build({ serverOnlyInputs: { evidence_create: { fileLink: 'x' } }, n8nWording: null }),
      ).rejects.toThrow(/'fileLink' of 'evidence_create' — the tool has no such input any more/);
      // The operation is not in the node: it has no REST marker…
      await expect(
        build({ serverOnlyInputs: { evidence_upload: { fileUrl: 'x' } }, n8nWording: null }),
      ).rejects.toThrow(/'fileUrl' of 'evidence_upload' — 'evidence_upload' is no operation of the node/);
      // …or the server has no such tool at all.
      await expect(
        build({ serverOnlyInputs: { evidence_seal: { fileUrl: 'x' } }, n8nWording: null }),
      ).rejects.toThrow(/'evidence_seal' is no operation of the node/);
    }, 60_000);

    it('STOPS when the rewording outlives its reason: the field is back and the text hides it', async () => {
      // The product stops leaving the input out, the wording still removes its sentence.
      const attempt = build({ serverOnlyInputs: {}, n8nWording: reworded });
      await expect(attempt).rejects.toThrow(/because it has no field 'fileUrl' — and now it does/);
    }, 30_000);

    // Generation says the same thing in the tool's source since its commit 9afe585:
    // `// mcp-only-inputs: <names>` in the comment the file opens with. The node's list
    // stays the pipeline's — it goes with the rewording — and the build holds the two
    // together, so the next input of this kind cannot reach a published node as a field
    // that does nothing.
    describe('held against what generation declares (// mcp-only-inputs:)', () => {
      const declared = {
        ...annotations,
        evidence_create: '// n8n-http: POST /evidences\n// mcp-only-inputs: fileUrl',
      };

      it('builds when the product leaves out the input generation declares', async () => {
        const { spec } = await build({ serverOnlyInputs: fileUrl, n8nWording: reworded }, declared);
        expect(fieldsOf(spec.operations.find((o) => o.name === 'evidence_create')!)).toEqual(['title']);
      }, 30_000);

      it('STOPS when generation declares an input the node still shows as a field', async () => {
        const attempt = build({ serverOnlyInputs: {}, n8nWording: null }, declared);
        await expect(attempt).rejects.toThrow(BuildN8nNodeSpecError);
        await expect(attempt).rejects.toThrow(/Generation declares inputs the REST call does not take/);
        await expect(attempt).rejects.toThrow(/- 'fileUrl' of 'evidence_create'/);
        await expect(attempt).rejects.toThrow(/PRODUCT_SERVER_ONLY_INPUTS/);
      }, 30_000);

      it('STOPS on the one input of several that the product does not leave out', async () => {
        const two = { ...annotations, evidence_create: '// n8n-http: POST /evidences\n// mcp-only-inputs: fileUrl, title' };
        const attempt = build({ serverOnlyInputs: fileUrl, n8nWording: reworded }, two);
        await expect(attempt).rejects.toThrow(/- 'title' of 'evidence_create'/);
        await expect(attempt).rejects.not.toThrow(/- 'fileUrl' of 'evidence_create'/);
      }, 30_000);

      it('leaves alone the declaration of a tool that is no operation of the node', async () => {
        // No REST marker: the tool is not in the node, so no field of it can mislead.
        const offNode = { ...annotations, evidence_upload: '// mcp-only-inputs: fileUrl' };
        const { spec } = await build({ serverOnlyInputs: {}, n8nWording: null }, offNode);
        expect(spec.operations.map((o) => o.name)).not.toContain('evidence_upload');
        expect(fieldsOf(spec.operations.find((o) => o.name === 'evidence_create')!)).toEqual(['title', 'fileUrl']);
      }, 30_000);
    });
  });

  describe('the icon the node declares', () => {
    async function iconOf(distributionOverrides: Record<string, unknown>) {
      const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool', distributionOverrides });
      try {
        const { spec } = await buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [MULTI_TOOL_STUB],
          inspectorTimeoutMs: 10_000,
        });
        return { iconBundled: spec.iconBundled, iconFile: spec.iconFile, iconDarkFile: spec.iconDarkFile };
      } finally {
        await cleanup();
      }
    }

    it('is a light/dark pair when generation ships both SVG logos', async () => {
      expect(
        await iconOf({ logo_path: 'assets/logo.png', logo_svg_path: 'assets/logo.svg', logo_svg_dark_path: 'assets/logo.dark.svg' }),
      ).toEqual({ iconBundled: true, iconFile: 'icon.svg', iconDarkFile: 'icon.dark.svg' });
    }, 30_000);

    it('is the single SVG when there is no dark one', async () => {
      expect(await iconOf({ logo_svg_path: 'assets/logo.svg' })).toEqual({
        iconBundled: true,
        iconFile: 'icon.svg',
        iconDarkFile: undefined,
      });
    }, 30_000);

    it('never pairs a dark SVG with a PNG', async () => {
      // n8n asks for a themed SVG pair. A dark logo without its light SVG is ignored.
      expect(await iconOf({ logo_path: 'assets/logo.png', logo_svg_dark_path: 'assets/logo.dark.svg' })).toEqual({
        iconBundled: true,
        iconFile: 'icon.png',
        iconDarkFile: undefined,
      });
    }, 30_000);
  });

  it('omits non-REST stub operations from the node and emits a diagnostic note', async () => {
    // Annotate only 2 of the 3 tools; submit_widget has no REST endpoint.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      writeToolAnnotations: false,
    });
    try {
      const toolsDir = path.join(packageDir, 'src', 'tools');
      await fs.mkdir(toolsDir, { recursive: true });
      await fs.writeFile(path.join(toolsDir, 'get_widget.ts'), '// n8n-http: GET /widgets/{widget_id}\nexport {};\n');
      await fs.writeFile(path.join(toolsDir, 'list_widgets.ts'), '// n8n-http: GET /widgets\nexport {};\n');
      // submit_widget.ts intentionally absent → non-REST stub → omitted.

      const { spec, unsupportedNotes } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });

      const opNames = spec.operations.map((o) => o.name).sort();
      expect(opNames).toEqual(['get_widget', 'list_widgets']);
      expect(spec.operations.some((o) => o.name === 'submit_widget')).toBe(false);
      expect(unsupportedNotes.some((n) => n.includes('submit_widget') && n.includes('OMITTED'))).toBe(true);
    } finally {
      await cleanup();
    }
  }, 30_000);

  it("throws BuildN8nNodeSpecError(stage='server_json') when server.json is absent", async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      writeServerJson: false,
    });
    try {
      await expect(
        buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: process.execPath,
          inspectorArgs: [MULTI_TOOL_STUB],
          inspectorTimeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({ name: 'BuildN8nNodeSpecError', stage: 'server_json' });
    } finally {
      await cleanup();
    }
  }, 30_000);

  it("throws BuildN8nNodeSpecError(stage='launch') when the MCP command does not exist", async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({ mcpName: 'multi-tool' });
    try {
      await expect(
        buildN8nNodeSpec({
          repoRoot,
          packageDir,
          mcpName: 'multi-tool',
          version: '1.0.0',
          inspectorCommand: 'node',
          inspectorArgs: ['/does/not/exist/server.js'],
          inspectorTimeoutMs: 10_000,
        }),
      ).rejects.toBeInstanceOf(BuildN8nNodeSpecError);
    } finally {
      await cleanup();
    }
  }, 30_000);
  // ── Epic 18 / FR61 ────────────────────────────────────────────────────────
  // The emitted contract for GoCertius / EAD Enterprise Suite collapsed to ONE
  // upstream credential (MCP_AUTH_USER_KEY). These pin the three things that
  // silently broke: detection keyed on a variable that no longer exists, the
  // fall-through default that produced a credential with zero auth fields, and
  // the ever-present temptation to mint a second base-URL property.

  it('throws BuildN8nNodeSpecError when NO auth discriminator is declared (FR61: fail loudly, never fall through)', async () => {
    // The E18 regression in one test: goc/suite stopped declaring MCP_AUTH_EMAIL,
    // detection fell through to 'email-password', the allowlist intersected the
    // declared set to [] and the pipeline shipped a credential form with no
    // authentication fields at all — 8/8 on the gate.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: [
        { name: 'MCP_HTTP_HOST', description: 'MCP server HTTP bind host.', isSecret: false, isRequired: false },
        { name: 'PORT', description: 'HTTP port in hosted mode.', isSecret: false, isRequired: false },
      ],
    });
    try {
      const promise = buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      await expect(promise).rejects.toBeInstanceOf(BuildN8nNodeSpecError);
      await expect(promise).rejects.toMatchObject({
        name: 'BuildN8nNodeSpecError',
        stage: 'server_json',
      });
      const err = await promise.then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err!.message).toContain('MCP_AUTH_USER_KEY');
      expect(err!.message).toContain('MCP_SVC_TOKEN_URL');
      expect(err!.message).toContain('OKTA_TOKEN_URL');
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('Epic 18: the post-propagation contract yields exactly one credential property — userKey', async () => {
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: POST_E18_ENV_VARS,
    });
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      expect(spec.credentials.map((c) => c.propName)).toEqual(['userKey']);
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('MCP_API_BASE_URL never becomes a credential property — the credential has exactly one base URL', async () => {
    // Permanent guardrail. MCP_API_BASE_URL is declared and REQUIRED in the emitted
    // contract, but the template already renders a `baseUrl` property; adding the env
    // var to the allowlist would mint a second, unread `mcpApiBaseUrl` field.
    const { repoRoot, packageDir, cleanup } = await setupFixture({
      mcpName: 'multi-tool',
      envVars: POST_E18_ENV_VARS,
    });
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-baseurl-'));
    try {
      const { spec } = await buildN8nNodeSpec({
        repoRoot,
        packageDir,
        mcpName: 'multi-tool',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [MULTI_TOOL_STUB],
        inspectorTimeoutMs: 10_000,
      });
      expect(spec.credentials.every((c) => c.envName !== 'MCP_API_BASE_URL')).toBe(true);
      expect(spec.credentials.some((c) => c.propName === 'mcpApiBaseUrl')).toBe(false);

      await generateN8nNode({ spec, outputDir });
      const credSrc = await fs.readFile(
        path.join(outputDir, 'credentials', 'MultiToolApi.credentials.ts'),
        'utf8',
      );
      expect(credSrc.match(/name: 'baseUrl'/g)).toHaveLength(1);
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
      await cleanup();
    }
  }, 30_000);
});


// Story 18.4 (AC3/AC4/AC5): resource routing is a contract, not a guess.
describe('buildN8nNodeSpec — resource routing and auto-id (Story 18.4)', () => {
  // Every advertised tool of server-resources.mjs, annotated as a real REST
  // operation. `widget_frobnicate` is the deliberate offender.
  const ALL_ANNOTATIONS: Record<string, string> = {
    case_file_create: '// n8n-http: POST /case-files',
    evidence_get: '// n8n-http: GET /evidences/{evidenceId}',
    notification_request_status: '// n8n-http: GET /notifications/{notificationRequestId}/status',
    id_verification_video_create: '// n8n-http: POST /id-verifications/video',
    id_verification_list: '// n8n-http: GET /users/{userId}/id-verifications',
    id_verification_contract_url: '// n8n-http: GET /id-verifications/{verificationId}/contract-url',
    signature_participant_create: '// n8n-http: POST /signature-requests/{requestId}/participants',
    signature_request_create: '// n8n-http: POST /signature-requests',
    widget_frobnicate: '// n8n-http: POST /widgets/{widget_id}/frobnicate',
  };
  // The same set minus the offender: an un-annotated tool is a non-REST STUB and
  // is omitted from `operations` entirely, so this is the clean 8-operation node.
  const CLEAN_ANNOTATIONS = Object.fromEntries(
    Object.entries(ALL_ANNOTATIONS).filter(([name]) => name !== 'widget_frobnicate'),
  );

  async function buildResourcesSpec(
    annotations: Record<string, string>,
    retiredOperations?: N8nRetiredOperation[],
  ) {
    const fixture = await setupFixture({
      mcpName: 'resources',
      toolAnnotations: annotations,
    });
    try {
      return await buildN8nNodeSpec({
        repoRoot: fixture.repoRoot,
        packageDir: fixture.packageDir,
        mcpName: 'resources',
        version: '1.0.0',
        inspectorCommand: process.execPath,
        inspectorArgs: [RESOURCES_STUB],
        inspectorTimeoutMs: 10_000,
        ...(retiredOperations ? { retiredOperations } : {}),
      });
    } finally {
      await fixture.cleanup();
    }
  }

  it('AC5: an operation that matches no prefix and is not signature-shaped FAILS the build', async () => {
    // Was a note pushed onto unsupportedNotes, which nothing in src/ ever reads
    // (.adapter-build.json#unsupported_notes has no consumer). profile_get sat
    // under the Signature dropdown for a whole release cycle because of it.
    // FR59 house rule: a check that cannot be acted on is not a check.
    await expect(buildResourcesSpec(ALL_ANNOTATIONS)).rejects.toThrow(BuildN8nNodeSpecError);
    const err = await buildResourcesSpec(ALL_ANNOTATIONS).catch((e: unknown) => e as BuildN8nNodeSpecError);
    expect(err).toBeInstanceOf(BuildN8nNodeSpecError);
    expect((err as BuildN8nNodeSpecError).stage).toBe('tools_list');
    expect((err as BuildN8nNodeSpecError).message).toContain('widget_frobnicate');
    expect((err as BuildN8nNodeSpecError).message).toContain('detectResource');
    // Only the offender is named — the eight legitimate operations are not.
    expect((err as BuildN8nNodeSpecError).message).not.toContain('signature_participant_create');
  }, 30_000);

  it('AC3: the three id_verification_* tools get their own Identity Verification resource', async () => {
    const { spec } = await buildResourcesSpec(CLEAN_ANNOTATIONS);
    expect(spec.operations).toHaveLength(8);
    const idv = spec.resources?.find((r) => r.value === 'idVerification');
    expect(idv, 'idVerification resource missing — the tools fell back to Signature').toBeDefined();
    expect(idv!.displayName).toBe('Identity Verification');
    expect(idv!.operations.map((o) => o.name).sort()).toEqual([
      'id_verification_contract_url',
      'id_verification_list',
      'id_verification_video_create',
    ]);
    // And they are no longer sitting under Signature.
    const signature = spec.resources?.find((r) => r.value === 'signature');
    expect(signature!.operations.map((o) => o.name)).toEqual([
      'signature_participant_create',
      'signature_request_create',
    ]);
    // Story 15.3 (FR60): the dropdown is alphabetical by display name, and
    // resources[0].value is the node's default Resource.
    expect(spec.resources!.map((r) => r.displayName)).toEqual(
      [...spec.resources!.map((r) => r.displayName)].sort((a, b) => a.localeCompare(b, 'en')),
    );
    expect(spec.resources![0]!.value).toBe('caseFile');
  }, 30_000);

  it('AC4: the auto-generated participant id is the participantId, plus a role-specific alias', async () => {
    const { spec } = await buildResourcesSpec(CLEAN_ANNOTATIONS);
    const autoIds = Object.fromEntries(
      (spec.autoIdOutputFields ?? []).map((e) => [e.operation, e.fieldName]),
    );
    // The contract: "the id you generated IS the participantId, and it is the
    // signatoryId if you passed role SIGNATORY or the validatorId if you passed
    // role VALIDATOR". Naming it signatoryId unconditionally was wrong for two
    // of the three roles.
    expect(autoIds['signature_participant_create']).toBe('participantId');
    // id_verification_video_create returns 201 with no body, so the generated
    // UUID is the only handle a workflow ever gets; the contract calls it
    // verificationId (and id_verification_contract_url's path param is that).
    expect(autoIds['id_verification_video_create']).toBe('verificationId');

    const roleRule = (spec.autoIdRoleFields ?? []).find(
      (r) => r.operation === 'signature_participant_create',
    );
    expect(roleRule).toBeDefined();
    expect(roleRule!.param).toBe('role');
    // OBSERVER deliberately maps to nothing: the contract names no field for it.
    expect(roleRule!.byValue).toEqual({ SIGNATORY: 'signatoryId', VALIDATOR: 'validatorId' });
  }, 30_000);

  // n8n review 2026-12-01: an operation the product stops exposing must stay on the
  // node versions that had it. The entry is a snapshot (the product no longer emits
  // the tool), injected here the way the registry file supplies it in a real build.
  describe('retired operations', () => {
    const retiredCaseFileDelete = (): N8nRetiredOperation => ({
      lastVersion: 1,
      retiredIn: '2.1.0',
      resource: { value: 'caseFile', displayName: 'Case File' },
      operation: {
        name: 'case_file_delete',
        displayName: 'Delete Case File',
        description: 'Deletes a case file.',
        httpMethod: 'DELETE',
        httpUrlTemplate: '/case-files/{caseFileId}',
        properties: [
          {
            name: 'caseFileId',
            displayName: 'Case File ID',
            type: 'string',
            default: '',
            required: true,
            showForOperation: 'case_file_delete',
          },
        ],
      },
      optionalDefaults: [{ prop: 'force', valueJson: 'false' }],
      jsonNames: ['filter'],
      basePrefix: '/evidence',
      autoIdField: 'caseFileId',
    });

    it('keeps them out of `operations` and carries their rows into the tables execute() reads', async () => {
      const { spec } = await buildResourcesSpec(CLEAN_ANNOTATIONS, [retiredCaseFileDelete()]);
      // `operations` is what the MCP exposes today — the per-operation gates call it.
      expect(spec.operations.map((o) => o.name)).not.toContain('case_file_delete');
      expect(spec.operations).toHaveLength(8);
      expect(spec.retiredOperations?.map((r) => r.operation.name)).toEqual(['case_file_delete']);
      expect(spec.optionalDefaults).toContainEqual({
        operation: 'case_file_delete',
        defaults: [{ prop: 'force', valueJson: 'false' }],
      });
      expect(spec.jsonProperties).toContainEqual({ operation: 'case_file_delete', names: ['filter'], textNames: [] });
      expect(spec.operationBasePrefix).toContainEqual({ operation: 'case_file_delete', prefix: '/evidence' });
      expect(spec.autoIdOutputFields).toContainEqual({ operation: 'case_file_delete', fieldName: 'caseFileId' });
    }, 30_000);

    it('leaves the spec without the key when nothing is retired', async () => {
      const { spec } = await buildResourcesSpec(CLEAN_ANNOTATIONS, []);
      expect('retiredOperations' in spec).toBe(false);
    }, 30_000);

    it('refuses an operation that is both retired and exposed again', async () => {
      const revived = retiredCaseFileDelete();
      revived.operation.name = 'evidence_get';
      revived.operation.properties[0]!.showForOperation = 'evidence_get';
      const err = await buildResourcesSpec(CLEAN_ANNOTATIONS, [revived]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BuildN8nNodeSpecError);
      expect((err as BuildN8nNodeSpecError).stage).toBe('retired_operations');
      expect((err as BuildN8nNodeSpecError).message).toContain("'evidence_get'");
    }, 30_000);

    it('refuses a retired operation with no resource on a node that groups by resource', async () => {
      const { resource: _resource, ...orphan } = retiredCaseFileDelete();
      const err = await buildResourcesSpec(CLEAN_ANNOTATIONS, [orphan]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BuildN8nNodeSpecError);
      expect((err as BuildN8nNodeSpecError).message).toContain('unreachable');
    }, 30_000);

    it('snapshots an operation from the tree that still has it, ready to be recorded', async () => {
      // What snapshot-retired-operations.ts does: build the node of the OLD tree with
      // today's adapter and lift the operation out, with every row it owns.
      const { spec } = await buildResourcesSpec(CLEAN_ANNOTATIONS, []);
      const entry = snapshotRetiredOperation(spec, 'id_verification_video_create', 1, '2.1.0');
      expect(entry).toMatchObject({
        lastVersion: 1,
        retiredIn: '2.1.0',
        resource: { value: 'idVerification', displayName: 'Identity Verification' },
        autoIdField: 'verificationId',
        operation: { name: 'id_verification_video_create', httpMethod: 'POST', httpUrlTemplate: '/id-verifications/video' },
      });
      expect(entry.operation.properties.every((p) => p.showForOperation === 'id_verification_video_create')).toBe(true);
      // Recorded, the same tree minus the tool builds a node that still carries it.
      const without = Object.fromEntries(
        Object.entries(CLEAN_ANNOTATIONS).filter(([name]) => name !== 'id_verification_video_create'),
      );
      const { spec: next } = await buildResourcesSpec(without, [entry]);
      expect(next.operations.map((o) => o.name)).not.toContain('id_verification_video_create');
      expect(next.retiredOperations?.[0]?.operation.name).toBe('id_verification_video_create');
      expect(() => snapshotRetiredOperation(next, 'id_verification_video_create', 1, '2.1.0')).toThrow(/is not in the node/);
    }, 30_000);
  });
});
