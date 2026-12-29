import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runInspectorHarness, type InspectorToolEntry } from '../../gates/inspector-harness.js';
import { loadDistributionConfig } from '../../distribution/load-distribution-config.js';
import type { DistributionConfig } from '../../schemas/distribution-config.schema.js';
import { jsonSchemaToProperties, type ToolInputSchema } from './json-schema-to-properties.js';
import { normalizeIdCasing, whetherizeBooleanDescription } from './normalize-generated-node.js';
import type {
  N8nCredentialField,
  N8nNodeSpec,
  N8nOAuth2Field,
  N8nOperationSpec,
  N8nPreflightGuard,
  N8nProperty,
  N8nPinnedDefault,
  N8nRetiredOperation,
} from './types.js';
import { loadPinnedDefaults, loadRetiredOperations, RetiredOperationsError } from './retired-operations.js';
import { pinnedDefaultProblems } from './version-view.js';
import { loadN8nMirrorRepoUrl } from './n8n-mirror.js';
import {
  absentInputMentions,
  absentToolMentions,
  applyN8nWording,
  loadN8nWording,
  N8nWordingError,
  type N8nWording,
} from './n8n-wording.js';
import { resolveMcpEntryRelPath } from '../../utils/resolve-mcp-entry.js';
import { readEmittedEnvDefaults } from '../../utils/read-emitted-env-defaults.js';
import { readReleaseNotes } from '../../utils/release-notes.js';

// Story 5.1b: assemble the N8nNodeSpec for a single MCP.
//
// Pulls together three input sources:
//   1. tools/list via inspector-harness — gives us the canonical tool
//      names + descriptions + inputSchemas the MCP actually exposes
//      (more reliable than the static .distribution.yaml#tools list,
//      which engineers can drift).
//   2. .distribution.yaml — npm_scope, n8n_adapter_target_name, repo
//      URL, source-MCP package metadata.
//   3. server.json#packages[0].environmentVariables — what credentials
//      the n8n node needs to expose (mapping 1:1 from MCP env vars).
//
// The output spec is consumed by the Handlebars codegen step (5.1c).
// Unsupported-schema notes from the converter are aggregated and
// surfaced via `unsupportedNotes` so the generator can write them
// into the README.

export interface BuildN8nNodeSpecInput {
  /** Path to the MCP source folder (clone target: pending-to-publish/<id>/). */
  readonly packageDir: string;
  /** Pipeline-repo root, used to load .distribution.yaml. */
  readonly repoRoot: string;
  /** MCP id (kebab-case). */
  readonly mcpName: string;
  /** Version to embed in the generated package.json (typically the source MCP's version). */
  readonly version: string;
  /**
   * Inspector-harness configuration — defaults to spawning
   * `node <packageDir>/dist/server.js`, which is what publish-npm
   * ships. Tests can inject a mock command/args here.
   */
  readonly inspectorCommand?: string;
  readonly inspectorArgs?: readonly string[];
  readonly inspectorTimeoutMs?: number;
  /**
   * Operations this product retired from its node (see retired-operations.ts).
   * Defaults to the product's registry under templates/n8n-adapter/retired-operations/.
   * Injected by tests, and by snapshot-retired-operations.ts, which builds the spec of
   * an OLD source tree and must not find the operation it is about to record.
   */
  readonly retiredOperations?: readonly N8nRetiredOperation[];
  /**
   * Operations left out of this product's node although the tool declares a REST
   * call, each with its reason. Defaults to the product's entry in
   * PRODUCT_OMITTED_OPERATIONS. Injected by tests.
   */
  readonly omittedOperations?: Readonly<Record<string, string>>;
  /**
   * Inputs left out of this product's operations because only the server's tool acts
   * on them, by operation, each with its reason. Defaults to the product's entry in
   * PRODUCT_SERVER_ONLY_INPUTS. Injected by tests.
   */
  readonly serverOnlyInputs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Dropdown defaults fixed for released node versions (see N8nPinnedDefault).
   * Defaults to the `defaults` of the same registry file. Injected by tests, and by
   * snapshot-retired-operations.ts, whose old source tree they were not written for.
   */
  readonly pinnedDefaults?: readonly N8nPinnedDefault[];
  /**
   * The node's mirror repository (see n8n-mirror.ts). Defaults to the product's
   * `n8n_mirror_repo_url` in mcp-pipeline.yaml; `null` forces "no mirror". Injected by
   * tests.
   */
  readonly n8nMirrorRepoUrl?: string | null;
  /**
   * The product's n8n wording (see n8n-wording.ts). Defaults to
   * templates/n8n-adapter/wording/<mcp>.json; `null` forces none. Injected by tests.
   */
  readonly n8nWording?: N8nWording | null;
}

export interface BuildN8nNodeSpecResult {
  spec: N8nNodeSpec;
  /** Aggregated diagnostic notes (across all operations). */
  unsupportedNotes: string[];
}

export class BuildN8nNodeSpecError extends Error {
  readonly stage:
    | 'tools_list'
    | 'server_json'
    | 'distribution_config'
    | 'launch'
    | 'retired_operations'
    | 'node_repository';
  constructor(stage: BuildN8nNodeSpecError['stage'], message: string) {
    super(message);
    this.name = 'BuildN8nNodeSpecError';
    this.stage = stage;
  }
}

// Brand tokens with non-titlecase canonical casing. Generic toTitleCase
// produces 'Ead' / 'Gocertius'; these brands require 'EAD' / 'GoCertius'.
// Applied as a fallback when .distribution.yaml omits n8n_connector_display_name,
// so a generator regen that wipes the override can't silently mis-case the brand.
// Keyed by lowercased token. See docs/n8n-adapter-contract.md.
const BRAND_TOKEN_CASING: Readonly<Record<string, string>> = {
  ead: 'EAD',
  gocertius: 'GoCertius',
};

// Two-tier title-case so 'ead-factory' → 'EadFactory' (class name)
// and 'ead-factory' → 'EAD Factory' (display).
function toPascalCase(kebab: string): string {
  return kebab
    .split(/[-_]/)
    .filter((s) => s.length > 0)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
}
function toTitleCase(kebab: string): string {
  return kebab
    .split(/[-_]/)
    .filter((s) => s.length > 0)
    .map((s) => BRAND_TOKEN_CASING[s.toLowerCase()] ?? s.charAt(0).toUpperCase() + s.slice(1))
    .join(' ');
}

interface ServerJsonShape {
  description?: string;
  repository?: { url?: string } | string;
  packages?: ReadonlyArray<{
    environmentVariables?: ReadonlyArray<{
      name: string;
      description?: string;
      isSecret?: boolean;
      isRequired?: boolean;
    }>;
  }>;
}

async function readServerJson(packageDir: string): Promise<ServerJsonShape> {
  const filePath = path.join(packageDir, 'server.json');
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    throw new BuildN8nNodeSpecError(
      'server_json',
      `server.json not found at ${filePath}: ${(err as Error).message}. Run /prep-mcp first so the artifact exists.`,
    );
  }
  try {
    return JSON.parse(raw) as ServerJsonShape;
  } catch (err) {
    throw new BuildN8nNodeSpecError(
      'server_json',
      `server.json at ${filePath} is not valid JSON: ${(err as Error).message}.`,
    );
  }
}

type AuthStyle =
  | 'email-password'
  | 'okta-client-credentials'
  | 'oauth2-client-credentials'
  | 'user-key';

// ALLOWLIST (not a denylist): the exact env vars the REST-direct execute()
// reads as credentials, keyed by auth style. The n8n credential surface is
// derived ONLY from this set — `server.json#environmentVariables` (sourced from
// the MCP `.env.example`) may contain any number of MCP-server runtime settings
// (HTTP host/port, CORS, DNS-rebinding guards, OpenID, PORT…) that the n8n node
// never reads. A denylist is fail-open — every new server var leaks until
// someone blocks it (this recurred: MCP_OPENID_*/PORT in v1.2.19, MCP_HTTP_*/
// MCP_ALLOW* in v1.3.x). This allowlist is fail-closed: nothing the node can't
// use ever reaches the credential screen, regardless of what the generator adds
// to .env.example. `baseUrl` is emitted by the template separately (not an env
// var). See docs/n8n-adapter-contract.md. To support a new auth field, add it
// here AND to execute() (node.ts.hbs) AND to CREDENTIAL_PROP_NAME_MAP.
const NODE_READABLE_CREDENTIAL_ENV_VARS: Record<AuthStyle, readonly string[]> = {
  'email-password': ['MCP_AUTH_EMAIL', 'MCP_AUTH_PASSWORD'],
  'okta-client-credentials': [
    'OKTA_TOKEN_URL',
    'OKTA_CLIENT_ID',
    'OKTA_CLIENT_SECRET',
    'OKTA_SCOPE',
  ],
  // Generic OAuth2 client_credentials (the generator generalized the hardcoded
  // OKTA_* trio to a provider-agnostic MCP_SVC_* set — Okta is now just one
  // configured instance). Same grant as okta-client-credentials, different var
  // names. MCP_SVC_INTROSPECT_URL is deliberately excluded: it configures the
  // server's INBOUND bearer validation, not the node's OUTBOUND token fetch.
  'oauth2-client-credentials': [
    'MCP_SVC_TOKEN_URL',
    'MCP_SVC_CLIENT_ID',
    'MCP_SVC_CLIENT_SECRET',
    'MCP_SVC_SCOPE',
  ],
  // User-facing products (GoCertius / EAD Enterprise Suite): the n8n user signs in
  // as themselves with a single credential — a long-lived User Key, issued
  // out-of-band and exchanged at POST /user-keys/session for the short-lived
  // session JWT used as the Bearer. Epic 18: the email/password flow was deleted
  // from the server, so MCP_AUTH_EMAIL / MCP_AUTH_PASSWORD are no longer emitted
  // and no longer readable here. See the user-key block in node.ts.hbs and
  // docs/n8n-adapter-contract.md.
  'user-key': ['MCP_AUTH_USER_KEY'],
};

function detectAuthStyle(server: ServerJsonShape): AuthStyle {
  const names = new Set((server.packages?.[0]?.environmentVariables ?? []).map((v) => v.name));
  // A product that declares MCP_AUTH_USER_KEY is user-facing: the n8n user
  // authenticates as themselves with their own long-lived key. Checked BEFORE
  // MCP_SVC_* because such products also declare a MCP_SVC_* trio for their OWN
  // server-side use — inbound token introspection (GoCertius/EAD-ES do) — and that
  // is NOT how an n8n user signs in. Only a product with no user-key surface
  // (EAD Factory) is a pure service account.
  //
  // FR61: there is no default. A descriptor that declares none of the three
  // discriminators is a contract we cannot build a credential form from, so the
  // build fails loudly instead of emitting a form with zero authentication fields.
  if (names.has('MCP_AUTH_USER_KEY')) return 'user-key';
  if (names.has('MCP_SVC_TOKEN_URL')) return 'oauth2-client-credentials';
  if (names.has('OKTA_TOKEN_URL')) return 'okta-client-credentials';
  throw new BuildN8nNodeSpecError(
    'server_json',
    'Cannot determine the n8n authentication style: server.json declares none of ' +
      'MCP_AUTH_USER_KEY (user key), MCP_SVC_TOKEN_URL (OAuth2 client credentials) ' +
      'or OKTA_TOKEN_URL (Okta client credentials). The n8n credential form is derived ' +
      'exclusively from the emitted .env.example, so an unrecognised auth contract must ' +
      'fail the build rather than produce a credential with no authentication fields.',
  );
}

// Human-readable credential field display names. The generic
// toTitleCase(MCP_AUTH_EMAIL) → "Mcp Auth Email" leaks the env-var prefix into
// the UI; these friendlier labels match what consumers expect (and the n8n
// Creator Portal-approved v1.2.20 names).
const CREDENTIAL_DISPLAY_NAME_MAP: Record<string, string> = {
  MCP_AUTH_EMAIL: 'Auth Email',
  MCP_AUTH_PASSWORD: 'Auth Password',
  MCP_AUTH_USER_KEY: 'User Key',
  MCP_SVC_TOKEN_URL: 'OAuth Token URL',
  MCP_SVC_CLIENT_ID: 'Client ID',
  MCP_SVC_CLIENT_SECRET: 'Client Secret',
  MCP_SVC_SCOPE: 'Scope',
};

// Mirrors SECRET_SUFFIX_PATTERNS in generators/generate-environment-variables.ts,
// so a var is treated as a secret here even if .env.example omits `# isSecret:`.
const SECRET_ENV_SUFFIX_RE = /_SECRET$|_PASSWORD$|_TOKEN$|_KEY$/;

// Maps SCREAMING_SNAKE_CASE env-var names to camelCase n8n credential property
// names. n8n convention requires camelCase; env-var style names are surfaced
// to end users in error messages and the credential form.
const CREDENTIAL_PROP_NAME_MAP: Record<string, string> = {
  MCP_AUTH_EMAIL: 'email',
  MCP_AUTH_PASSWORD: 'password',
  MCP_AUTH_USER_KEY: 'userKey',
  OKTA_TOKEN_URL: 'oktaTokenUrl',
  OKTA_CLIENT_ID: 'oktaClientId',
  OKTA_CLIENT_SECRET: 'oktaClientSecret',
  OKTA_SCOPE: 'oktaScope',
  MCP_SVC_TOKEN_URL: 'mcpSvcTokenUrl',
  MCP_SVC_CLIENT_ID: 'mcpSvcClientId',
  MCP_SVC_CLIENT_SECRET: 'mcpSvcClientSecret',
  MCP_SVC_SCOPE: 'mcpSvcScope',
  API_BASE_URL: 'apiBaseUrl',
  SIGNATURE_API_BASE_URL: 'signatureApiBaseUrl',
};

function envToCamelCase(envName: string): string {
  if (CREDENTIAL_PROP_NAME_MAP[envName]) return CREDENTIAL_PROP_NAME_MAP[envName];
  // Generic fallback: MY_VAR_NAME → myVarName
  return envName.toLowerCase().replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function buildCredentials(server: ServerJsonShape, authStyle: AuthStyle): N8nCredentialField[] {
  // Epic 16: the oauth2-client-credentials credential extends n8n's oAuth2Api, which
  // supplies Client ID / Client Secret / Access Token URL / Scope from the base type.
  // No env-derived custom props are emitted (the template renders only baseUrl + the
  // hidden grantType/authentication), so there is nothing to build here.
  if (authStyle === 'oauth2-client-credentials') return [];
  const declared = new Map(
    (server.packages?.[0]?.environmentVariables ?? []).map((v) => [v.name, v]),
  );
  // Emit only allowlisted, node-readable fields, in a deterministic order.
  // Intersect with what the MCP actually declares so the form mirrors the
  // server's real auth inputs while staying fail-closed against everything else.
  const envFields = NODE_READABLE_CREDENTIAL_ENV_VARS[authStyle]
    .filter((envName) => declared.has(envName))
    .map((envName) => {
      const v = declared.get(envName)!;
      const field: N8nCredentialField = {
        envName,
        propName: envToCamelCase(envName),
        displayName:
          CREDENTIAL_DISPLAY_NAME_MAP[envName] ??
          toTitleCase(envName.toLowerCase().replace(/_/g, '-')),
        isSecret: v.isSecret === true || SECRET_ENV_SUFFIX_RE.test(envName),
        // FR61: requiredness comes from the emitted contract and is never inferred
        // from secrecy (MCP_API_BASE_URL is required and non-secret;
        // MCP_SVC_CLIENT_SECRET is secret and optional). Contrast isSecret above,
        // whose suffix rule is a deliberate fail-closed masking backstop.
        isRequired: v.isRequired === true,
      };
      if (v.description) field.description = v.description;
      return field;
    });
  return envFields;
}

// What n8n's own OAuth2 credential calls each service-account setting, in the order
// its form shows them. The labels are n8n's, not ours: they must match what the user
// sees on the credential, or the README sends them looking for a field that is not there.
const OAUTH2_FORM_FIELDS: ReadonlyArray<readonly [envName: string, n8nLabel: string]> = [
  ['MCP_SVC_TOKEN_URL', 'Access Token URL'],
  ['MCP_SVC_CLIENT_ID', 'Client ID'],
  ['MCP_SVC_CLIENT_SECRET', 'Client Secret'],
  ['MCP_SVC_SCOPE', 'Scope'],
];

/**
 * The OAuth2 form fields for the README. buildCredentials() returns nothing for this
 * style because n8n supplies the form, which left the README's "Credentials" table
 * with `API Base URL` alone — and that section is where the credential's
 * documentation link lands. Requiredness, secrecy and the description come from what
 * the product declares, as for every other credential field.
 */
function buildOAuth2Fields(server: ServerJsonShape, authStyle: AuthStyle): N8nOAuth2Field[] {
  if (authStyle !== 'oauth2-client-credentials') return [];
  const declared = new Map(
    (server.packages?.[0]?.environmentVariables ?? []).map((v) => [v.name, v]),
  );
  return OAUTH2_FORM_FIELDS.filter(([envName]) => declared.has(envName)).map(([envName, displayName]) => {
    const v = declared.get(envName)!;
    const field: N8nOAuth2Field = {
      displayName,
      isSecret: v.isSecret === true || SECRET_ENV_SUFFIX_RE.test(envName),
      isRequired: v.isRequired === true,
    };
    if (v.description) field.description = v.description;
    return field;
  });
}

// Story 12.2 (Epic 12): REST-direct architecture per ADR 0008.
// Extract HTTP method + URL template from the tool's source file.
//
// Priority order:
//   1. `// Sourced from operation: Foo_run (POST /path)` — auto-generated by @suite/generator
//   2. `// n8n-http: POST /path` — manual override for custom/handwritten tools
//   3. STUB — neither comment present; the tool is left out of the node
//
// Both are read from the comment the file OPENS with — every line before its first
// line of code — wherever in that comment they are. This used to look at the first 8
// lines of the file. The number was in our contract document and nowhere in
// generation's, and nothing checked it: when generation explained a tool in a longer
// comment the marker moved to line 9 or 10, the tool was taken for one with no REST
// call and it dropped out of the node. `session_info` went that way in July 2026
// (GoCertius 1.5.0, Suite 1.6.0): its marker moved from line 3 to line 9, and we read
// its absence as "the tool lost its annotation" — it had not. `dossier_certify` would
// have left GoCertius's and the Suite's nodes with generator @c66ba66 (2026-12-10);
// the released-operations check caught that one. How long an explanation is must not
// decide what the node offers.
const SOURCED_RE = /\/\/ Sourced from operation: \S+ \((\w+) ([^)]+)\)/;
const N8N_HTTP_RE = /\/\/ n8n-http: (\w+) (.+)/;

/** The comment a source file opens with: its lines up to the first line of code. */
export function leadingComment(content: string): string {
  // What follows a block comment's `*/` on its line: nothing, more comment, or code.
  const codeAfterClose = (text: string): boolean => {
    const rest = text.slice(text.indexOf('*/') + 2).trim();
    return rest !== '' && !rest.startsWith('//') && !rest.startsWith('/*');
  };
  const lines: string[] = [];
  let inBlock = false;
  for (const line of content.split('\n')) {
    const text = line.trim();
    if (inBlock) {
      lines.push(line);
      if (!text.includes('*/')) continue;
      inBlock = false;
      if (codeAfterClose(text)) break;
      continue;
    }
    if (text === '' || text.startsWith('//')) {
      lines.push(line);
      continue;
    }
    if (text.startsWith('/*')) {
      lines.push(line);
      if (!text.includes('*/')) inBlock = true;
      else if (codeAfterClose(text)) break;
      continue;
    }
    break;
  }
  return lines.join('\n');
}

// Operations a product's node leaves out although the tool declares a REST call.
// Each entry says why, because the default is the opposite: what generation marks
// for the node, the node offers.
//
// `session_info` (GoCertius, EAD Enterprise Suite): its marker is `GET /profile`, the
// call the node already offers as "Get Profile". What the tool adds is done by the
// server after that call (`userId`, `type`, `accountLoginType`), and its description
// is about that answer and about "this MCP session" — in the node it would be a
// second "Get Profile" described by a text that is not true there. It has been out of
// the node since 1.5.0 / 1.6.0 (replaced by `profile_get`, said in those release
// notes); until 2026-12 that was an accident of the 8-line reader above, and this
// entry is what keeps it so on purpose. Raised with generation.
export const PRODUCT_OMITTED_OPERATIONS: Record<string, Readonly<Record<string, string>>> = {
  gocertius: {
    session_info: 'the node already offers this call (GET /profile) as "Get Profile"; what session_info adds is shaped by the server',
  },
  'ead-enterprise-suite': {
    session_info: 'the node already offers this call (GET /profile) as "Get Profile"; what session_info adds is shaped by the server',
  },
};

interface ToolHttpInfo {
  httpMethod: string;
  httpUrlTemplate: string;
  customAnnotation: boolean;
  isStub?: boolean;
  stubSuffix?: string;
  /** Inputs the tool's source declares as acted on by the server only (see below). */
  declaredServerOnly: string[];
}

// Generation declares, in the comment a tool opens with, the inputs its REST call does
// not take: `// mcp-only-inputs: <name>[, <name>…]` (its DOWNSTREAM_CONTRACT.md, since
// its commit 9afe585, 2026-12-15; its own gate fails on a marked tool with an input
// that is neither part of the call nor declared). The node does not take its list of
// hidden inputs from that line — PRODUCT_SERVER_ONLY_INPUTS is the pipeline's, because
// hiding a field goes with rewording the texts that offer it, and that is read and
// approved here. The line is read to hold the two lists together: an input generation
// declares and the pipeline's list does not name stops the build (it would be a field
// that does nothing — the "File URL" of 2.1.3 / 2.1.2).
const MCP_ONLY_INPUTS_RE = /^\s*\/\/\s*mcp-only-inputs:\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*$/;

/** The inputs a tool source declares `mcp-only-inputs`, from its opening comment. */
export function declaredServerOnlyInputs(content: string): string[] {
  const names: string[] = [];
  for (const line of leadingComment(content).split('\n')) {
    const m = MCP_ONLY_INPUTS_RE.exec(line);
    if (m?.[1]) names.push(...m[1].split(',').map((n) => n.trim()));
  }
  return [...new Set(names)];
}

async function readToolHttpInfo(packageDir: string, toolName: string): Promise<ToolHttpInfo> {
  const toolFile = path.join(packageDir, 'src', 'tools', `${toolName}.ts`);
  try {
    const content = await fs.readFile(toolFile, 'utf8');
    const headerLines = leadingComment(content);
    const declaredServerOnly = declaredServerOnlyInputs(content);
    const sourced = SOURCED_RE.exec(headerLines);
    if (sourced?.[1] && sourced?.[2]) {
      return {
        httpMethod: sourced[1],
        httpUrlTemplate: sourced[2].trim(),
        customAnnotation: false,
        stubSuffix: '',
        declaredServerOnly,
      };
    }
    const manual = N8N_HTTP_RE.exec(headerLines);
    if (manual?.[1] && manual?.[2]) {
      return {
        httpMethod: manual[1],
        httpUrlTemplate: manual[2].trim(),
        customAnnotation: true,
        stubSuffix: '',
        declaredServerOnly,
      };
    }
  } catch {
    // File not found or unreadable — fall through to STUB
  }
  return {
    httpMethod: 'STUB',
    httpUrlTemplate: '',
    customAnnotation: true,
    isStub: true,
    stubSuffix: ', stub: true',
    declaredServerOnly: [],
  };
}

// Known sensible defaults for GoCertius/EAD field names.
// Applied after jsonSchemaToProperties so enum defaults show in the n8n UI.
type FieldPatch = {
  default?: string | number | boolean;
  description?: string;
  /** Rename displayName to avoid n8n AI tool schema collisions (e.g. field named 'description'). */
  displayName?: string;
  /** Mark as required in the n8n UI when the API requires the field even if the JSON schema says optional. */
  required?: boolean;
};

/**
 * Whether the node makes up the `id` of this operation when it is left empty: it does
 * for `_create` / `_add`, unless the id is part of the URL. There it names something
 * that exists already (`evidence_upload_url_create`), and a new UUID would ask the API
 * for a record nobody has. templates/n8n-adapter/node.ts.hbs applies the same rule.
 */
export function nodeGeneratesId(operation: string, urlTemplate: string): boolean {
  return /_(create|add)$/.test(operation) && !urlTemplate.includes('{id}');
}

// Until 2026-12-29 the "leave it empty" text went on every `id`, also on the ones the
// node never fills in (evidence_get, evidence_delete…).
const OWN_ID_DESCRIPTION = 'UUID of the record. Fill it in: the node does not generate it for this operation.';

// Generic defaults applied to all adapters.
const FIELD_DEFAULTS: Record<string, FieldPatch> = {
  id: {
    default: '',
    description: 'UUID v4 identifier. Leave empty — the node generates it automatically.',
  },
  // Story 13.2a tier 1 (Hugo, 2026-07-15): language is mandatory and visible, carrying
  // a valid default. gocertius / ead-enterprise-suite constrain it with an enum
  // (en_GB|es_ES|pt_PT), so the default below is always valid there. EAD Factory's
  // OpenAPI types it as a bare string and its APIs reject locales — see the
  // 'ead-factory' product override.
  language: {
    default: 'es_ES',
    required: true,
    description: 'Language used for generated documents and notices.',
  },
  evidenceType: { default: 'FILE' },
  // Story 13.2a tier 3 (Hugo, 2026-07-15): OTP / WhatsApp delivery can be MANDATORY
  // depending on how the signature is configured (an ADVANCED signature needs the
  // signatory's phone). The driver lives in a different operation, so n8n cannot show
  // these conditionally — they stay visible and state the condition instead.
  otpRequired: {
    description:
      'Require an OTP code to open/sign. REQUIRED (true) for signature types that authenticate the signatory by phone, e.g. ADVANCED — the signatory phone must then also be supplied.',
  },
  otpByDefault: {
    description: 'Apply OTP by default to participants that do not state their own setting.',
  },
  sendWaUrl: {
    description:
      'Deliver the access URL over WhatsApp. Needs the signatory phone (with phonePrefix) to be supplied.',
  },
  sendWaUrlByDefault: {
    description:
      'Deliver over WhatsApp by default for participants that do not state their own setting.',
  },
  phonePrefix: {
    description:
      'International dialling prefix for the phone (e.g. 34 for Spain). REQUIRED whenever a phone is used — OTP or WhatsApp delivery, and ADVANCED signatures.',
  },
  // Story 13.2a tier 1 (FR52): mandatory fields that CARRY A DEFAULT stay top-level
  // and required — "has a default" does not make a field optional. The default keeps
  // them always valid, so `required` never blocks the user.
  custodyType: {
    default: 'INTERNAL',
    required: true,
    description:
      'Who holds the file. INTERNAL = the platform stores and custodies it. EXTERNAL = it lives outside; only its hash is attested.',
  },
  signatureType: {
    required: true,
    description:
      'How the document is signed. INTERPOSITION = the platform mediates (e.g. OTP). ADVANCED = advanced electronic signature (requires the signatory phone).',
  },
  dossierTemplateId: {
    required: true,
    description:
      'UUID of the dossier template to use. Mandatory — the template also determines which of evidenceIds / filledFields you must supply.',
  },
  // Story 13.2a: sequence is visible top-level with its "parallel" default so nobody
  // is misled about the signing mode (the API default is parallel signing).
  sequence: {
    description:
      'Signing order. Leave at 0 for PARALLEL signing (all signatories sign at once — the API default). Set 1, 2, 3… only to require a sequential order.',
  },
  // Story 13.2a tier 3 (FR52): conditionally-required fields whose condition lives in a
  // DIFFERENT operation (a previous node in the workflow), which n8n displayOptions
  // cannot evaluate. They stay top-level and state the condition explicitly.
  phone: {
    description:
      'Signatory phone (e.g. +34600000000). REQUIRED when the document is signed with signatureType ADVANCED (set in the Add Document step); optional otherwise.',
  },
  phoneNumber: {
    description:
      'Phone number. REQUIRED when the signature request uses signatureType ADVANCED (set in the Create Signature Request step); optional otherwise.',
  },
  evidenceIds: {
    description:
      'Evidence UUIDs to include. REQUIRED by some dossier templates — which ones depends on the dossierTemplateId you chose.',
  },
  filledFields: {
    description:
      'Template field values. REQUIRED by some dossier templates — which ones depends on the dossierTemplateId you chose.',
  },
  // Story 13.2a (FR52): search/pagination is NOT secondary — it stays top-level and
  // documents how to fill it.
  page: {
    description: 'Zero-based page number for paginated results (e.g. 0 for the first page).',
  },
  size: { description: 'Page size — how many records to return (e.g. 20).' },
  sort: {
    description: 'Field to sort by (see the operation description for the accepted fields).',
  },
  order: { description: 'Sort direction / ordering for the results.' },
  service: { default: 'Telegram' },
  validityFrom: {
    default: '',
    description:
      'ISO 8601 datetime (e.g. 2026-01-01T00:00:00.000Z). Leave empty — defaults to now.',
  },
  validityTo: {
    default: '',
    description: 'ISO 8601 datetime. Leave empty — defaults to 1 year from now.',
  },
  useCaseId: {
    default: '',
    description:
      'UUID of the use case for this operation. Find it by calling case_file_list and reading useCaseId from any existing case file.',
  },
  description: {
    required: true,
    displayName: 'Item Description',
    description: 'Short plain-text description (e.g. "My case file"). Required by the API.',
  },
  reference: {
    description:
      'Optional user-defined reference code (max 32 chars, e.g. "EXP-2026-001"). Do not use a UUID.',
  },
  // 'content' is the notice body — tier 1 (FR52): mandatory everywhere. EAD Factory's
  // schema marks it optional (a gap); gocertius / ead-enterprise-suite already require
  // it. Must be valid HTML — plain text will not render.
  content: {
    required: true,
    description:
      'Must be valid HTML. Supported tags only: <p>, <strong>, <em>, <ul><li>, <ol><li>. No other tags or CSS. Example: <p>Your document is <strong>ready</strong> for review.</p>',
    displayName: 'Content (HTML)',
  },
};

// Product-specific overrides — applied on top of FIELD_DEFAULTS, keyed by mcpName.
const PRODUCT_OVERRIDES: Record<string, Record<string, FieldPatch>> = {
  gocertius: {
    useCaseId: {
      default: '063a016a-1d62-4b7b-a24f-7cf4d1d289bf',
      description:
        'UUID of the use case. Default is the general GoCertius use case (063a016a-1d62-4b7b-a24f-7cf4d1d289bf). Change only if you need a specific use case.',
    },
  },
  'ead-enterprise-suite': {
    useCaseId: {
      default: '063a016a-1d62-4b7b-a24f-7cf4d1d289bf',
      description:
        'UUID of the use case. Default is the general EAD Enterprise Suite use case (063a016a-1d62-4b7b-a24f-7cf4d1d289bf). Change only if you need a specific use case.',
    },
  },
  // Story 13.5 (FR55): copy-ready examples for EAD Factory's free-form JSON fields
  // so users supply the correct shape without reading external API docs.
  'ead-factory': {
    // Story 13.2a tier 1: EAD Factory's OpenAPI types both of these as a bare string
    // (no enum), and the two use DIFFERENT conventions — confirmed against
    // https://digitaltrust.gcloudfactory.com/notification-manager/notification-operations.html
    // and the signature flow, which rejects a locale with "Invalid language code".
    // The generic FIELD_DEFAULTS 'es_ES' is valid for gocertius / ead-enterprise-suite
    // (their enum is en_GB|es_ES|pt_PT) but would 400 every EAD Factory call, and as a
    // tier-1 field it is now sent on every request — so the default must be right.
    language: {
      default: 'es',
      required: true,
      description:
        'Language for the notice/signature emails. Two-letter code only — "es" or "en". NOT a locale: "es_ES" is rejected with "Invalid language code". (Report and certificate operations use a separate Language Code field, which does take "es_ES".)',
    },
    languageCode: {
      default: 'es_ES',
      required: true,
      description:
        'Language of the generated report/certificate. Locale form — e.g. "es_ES", "en_GB". (Distinct from the Language field on notice/signature operations, which takes a bare "es"/"en".)',
    },
    testimony: {
      description:
        'Qualified-timestamp providers, keyed by family (TSP=eIDAS timestamp, DLT=blockchain). ' +
        'Example: {"TSP":{"required":true,"providers":["EADTrust"]}}. Valid providers: EADTrust, EADTrustCompanySeal, Kepler, LACNet.',
    },
    requiredTestimonyProviders: {
      description:
        'Testimony providers required for this evidence (overrides tenant config). Example: ["EADTrust"], or [] for none.',
    },
    coordinates: {
      description:
        'On-page signature placement(s), in points from the bottom-left. Example: [{"x":100,"y":100,"page":1}]. ' +
        'REQUIRED when the document to sign is a PDF (or a Word converted with Convert To Pdf) — activation fails without it.',
    },
    data: {
      description:
        'Report data — the evidence groups (and their evidences) to include. Example: ' +
        '{"groups":[{"id":"<uuid>","code":"GRP-1","name":"Group 1","type":"FILE","capturedFrom":"2026-01-01T00:00:00Z","capturedUntil":"2026-01-01T00:00:00Z","evidences":[{"id":"<uuid>","title":"Evidence 1"}]}]}.',
    },
    metadata: {
      description:
        'Free key:value string map for extra attributes. Example: {"cliente":"ACME","expediente":"EXP-2026-001"}.',
    },
    filter: {
      description:
        'Search filter — flat fields become query parameters. Example for case files: ' +
        '{"status":"OPEN","page":0,"size":20}. Results are returned under "records".',
    },
  },
};

// Story 13.2a tier 3 (FR52): pre-flight guards, keyed by mcpName → operation.
// Each entry encodes "this field is mandatory when the server says <driver> is X".
// The driver always lives on a DIFFERENT operation (a previous node in the workflow),
// which is precisely why n8n's displayOptions cannot express it — see the tier-2 FINDING
// in epics.md. Rather than let the user hit an opaque API 400, execute() resolves the
// driver from the server when the field was left empty.
//
// Every lookupUrl/driver below is verified against the live INT API, not inferred:
//   - EAD Factory GET /signature-requests/{id} returns documents[] carrying both
//     `filename` and `signatureType` — one lookup answers both guards.
//   - EAD-ES's zShowSignatureRequestControllerRunResponse carries `signatureType` at the
//     top level, and its own signature_participant_create description states that
//     "For ADVANCED signatures, phonePrefix and phoneNumber are mandatory".
export const PRODUCT_PREFLIGHT_GUARDS: Record<string, Record<string, N8nPreflightGuard[]>> = {
  'ead-factory': {
    add_signatory_to_document: [
      {
        field: 'phone',
        lookupUrl: '/api/v1/private/signature-requests/{signatureRequestId}',
        arrayPath: 'documents',
        matchParam: 'documentId',
        driver: 'signatureType',
        equals: 'ADVANCED',
        message:
          'This document is signed with signatureType ADVANCED, so the signatory Phone is mandatory (the signatory is authenticated by phone). Set Phone — e.g. +34600000000 — or use INTERPOSITION on the Add Document step.',
      },
      {
        field: 'coordinates',
        lookupUrl: '/api/v1/private/signature-requests/{signatureRequestId}',
        arrayPath: 'documents',
        matchParam: 'documentId',
        driver: 'filename',
        matchesRe: '\\.pdf$',
        message:
          'The document to sign is a PDF, so Coordinates are mandatory — activating the request fails without them. Set the on-page placement, e.g. [{"x":100,"y":100,"page":1}].',
      },
    ],
  },
  'ead-enterprise-suite': {
    signature_participant_create: [
      {
        field: 'phoneNumber',
        lookupUrl: '/case-files/{caseFileId}/signature-requests/{requestId}',
        driver: 'signatureType',
        equals: 'ADVANCED',
        message:
          'This signature request uses signatureType ADVANCED, so Phone Number (and Phone Prefix) are mandatory — the signer receives the OTP there. Set them, or create the request with INTERPOSITION.',
      },
    ],
  },
};

// Story 13.9 (FR58): parameters that only apply to the vendor's MOBILE-APP API
// surface — device/location capture, which travels with `attestation`, plus the
// app's user agent. They cannot be satisfied from an n8n workflow and only produce
// errors, so the adapter does not emit them at all.
// NOTE: accessToken / purpose are deliberately NOT here — they belong to
// dossier_create / dossier_update, not to app capture (verified by inspection).
export const PRODUCT_EXCLUDED_FIELDS: Record<string, ReadonlySet<string>> = {
  gocertius: new Set([
    'attestation',
    'userAgent',
    'deviceManufacturer',
    'deviceModel',
    'deviceOS',
    'latitudeLocation',
    'longitudeLocation',
    'altitudeLocation',
    'locationAccuracy',
  ]),
  'ead-enterprise-suite': new Set([
    'attestation',
    'userAgent',
    'deviceManufacturer',
    'deviceModel',
    'deviceOS',
    'latitudeLocation',
    'longitudeLocation',
    'altitudeLocation',
    'locationAccuracy',
  ]),
};

// Inputs of a tool that its REST call does not take: the server's tool acts on them in
// its own code, around the call. The node makes the one REST call the tool is marked
// with, so such an input would be a field that does nothing — the node sends it in the
// body and the backend, which has never heard of it, lets it through unread. They are
// left out of the node, each with its reason, because the default is the opposite:
// every input of a marked tool is a field of the operation.
//
// `fileUrl` (GoCertius, EAD Enterprise Suite; evidence_create and
// signature_request_add_document): with it the server's tool downloads the file and
// PUTs it to the upload link the call returns. The published nodes (2.1.3 / 2.1.2 and
// before) showed it as "File URL", described as doing exactly that; filled in, it
// registered the evidence or the document and never uploaded a byte, and a signature
// document left that way stays PENDING and blocks the activation. Found 2026-12-15
// reading the node and the backend (no `fileUrl` anywhere in g-certius-back; its body
// validation accepts unknown properties). Hugo: "quita el campo file url".
//
// `file` (same two products; evidence_upload_url_create, new in generation's `0db82de`,
// 2026-12-29): with it the server's tool asks for the upload URL and PUTs the file to it.
// The REST call answers with the URL and nothing else, so in the node the workflow does
// the PUT, as after evidence_create. Never published as a field.
//
// Not versioned, unlike a retired operation: a saved workflow that carries a value for
// the field made, and makes, the same request as far as the backend is concerned.
export const PRODUCT_SERVER_ONLY_INPUTS: Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>> = {
  gocertius: {
    evidence_create: {
      fileUrl: 'the server downloads the file and uploads it itself; the REST call (POST /evidences) does not take it',
    },
    evidence_upload_url_create: {
      file: 'the server uploads the file itself with the URL it gets; the REST call takes only fileName and hash',
    },
    signature_request_add_document: {
      fileUrl: 'the server downloads the file, checks its hash and uploads it itself; the REST call does not take it',
    },
  },
  'ead-enterprise-suite': {
    evidence_create: {
      fileUrl: 'the server downloads the file and uploads it itself; the REST call (POST /evidences) does not take it',
    },
    evidence_upload_url_create: {
      file: 'the server uploads the file itself with the URL it gets; the REST call takes only fileName and hash',
    },
    signature_request_add_document: {
      fileUrl: 'the server downloads the file, checks its hash and uploads it itself; the REST call does not take it',
    },
  },
};

// Action verbs that lead an operation label. n8n UX guidelines want operation
// labels phrased verb-first ("Create Case File", "List Evidence"), not
// noun-first ("Case File Create"). Tool names are noun_first_verb_last
// (case_file_create), so we detect a trailing verb and move it to the front.
const OPERATION_VERBS: ReadonlySet<string> = new Set([
  'create',
  'get',
  'list',
  'update',
  'delete',
  'add',
  'remove',
  'seal',
  'certify',
  'link',
  'unlink',
  'send',
  'cancel',
  'activate',
  'assign',
  'set',
  'complete',
  'initiate',
  'login',
  'logout',
  'preview',
  'search',
  'upload',
]);
// Trailing prepositions guard: don't reorder "..._to_link" / "..._for_x" where
// the verb is followed by a preposition phrase, which would mangle the label.
const TRAILING_PREPOSITIONS: ReadonlySet<string> = new Set([
  'to',
  'for',
  'with',
  'by',
  'and',
  'of',
  'from',
  'into',
]);

// Produce a verb-first display label from a snake_case tool name.
//   case_file_create        → "Create Case File"
//   evidence_list           → "List Evidence"
//   activate_signature_...  → "Activate Signature Request" (already verb-first)
//   dossier_evidence_list_to_link → "Dossier Evidence List To Link" (guarded)
function verbFirstLabel(toolName: string, titleCaseFn: (s: string) => string): string {
  const tokens = toolName.split('_').filter((t) => t.length > 0);
  if (tokens.length < 2) return titleCaseFn(toolName.replace(/_/g, '-'));
  const first = tokens[0]!;
  const last = tokens[tokens.length - 1]!;
  const secondLast = tokens[tokens.length - 2]!;
  // Already verb-first → leave order untouched.
  if (OPERATION_VERBS.has(first)) return titleCaseFn(tokens.join('-'));
  // Trailing verb with no preposition before it → hoist to front.
  if (OPERATION_VERBS.has(last) && !TRAILING_PREPOSITIONS.has(secondLast)) {
    const reordered = [last, ...tokens.slice(0, tokens.length - 1)];
    return titleCaseFn(reordered.join('-'));
  }
  return titleCaseFn(tokens.join('-'));
}

// Story 18.4 (AC4): operations whose auto-generated id ALSO answers to a
// role-specific field name. Every name here is quoted from the emitted contract:
// signature_participant_create's description says the generated id "is the
// signatoryId if you passed role SIGNATORY or the validatorId if you passed role
// VALIDATOR"; `role` is z.enum(['SIGNATORY','OBSERVER','VALIDATOR']);
// assign_validator_to_signatory consumes signatoryId + validatorId. OBSERVER maps
// to nothing on purpose — the contract names no field for it.
const AUTO_ID_ROLE_MAP: ReadonlyArray<{
  operation: string;
  param: string;
  byValue: Record<string, string>;
}> = [
  {
    operation: 'signature_participant_create',
    param: 'role',
    byValue: { SIGNATORY: 'signatoryId', VALIDATOR: 'validatorId' },
  },
];

// --- Resource routing for the n8n resource+operation two-level UI pattern ---
// Story 18.4 (AC3): hoisted out of buildN8nNodeSpec to module scope so it is
// unit-testable (the managerAwareLabel precedent below), and typed so that the
// three tables cannot drift apart.
//
// RESOURCE_ORDER is NOT an ordering any more — since Story 15.3 (FR60) the
// dropdown is sorted by display name. It is a pure MEMBERSHIP ALLOWLIST: the
// resource list is built with `RESOURCE_ORDER.filter((r) => resourceMap.has(r))`,
// so a slug that detectResource returns but this array omits is dropped along
// with every operation under it — and those operations become unreachable in
// n8n, because the Operation dropdown is emitted per-resource. Deriving
// ResourceSlug from it makes "detection without membership" and "membership
// without a display name" both a tsc error instead of a story to remember.
export const RESOURCE_ORDER = [
  'caseFile',
  'evidence',
  'dossierEvidence',
  'dossier',
  'notification',
  'signature',
  'idVerification',
  'chat',
  'session',
  'useCase',
] as const;

export type ResourceSlug = (typeof RESOURCE_ORDER)[number];

export const RESOURCE_DISPLAY: Record<ResourceSlug, string> = {
  caseFile: 'Case File',
  evidence: 'Evidence',
  dossierEvidence: 'Dossier Evidence',
  dossier: 'Dossier',
  notification: 'Notification',
  signature: 'Signature',
  // 'Identity Verification' / 'idVerification' are read off the emitted contract:
  // the descriptions call it identity verification and the upstream permit flag is
  // permit.idVerifications. Before Story 18.4 there was no rule at all and the
  // Suite's three tools sat under the Signature dropdown.
  idVerification: 'Identity Verification',
  chat: 'Chat',
  session: 'Session',
  useCase: 'Use Case',
};

export function detectResource(opName: string): ResourceSlug {
  // Legacy EAD Factory evidence tools that don't carry the 'evidence_' prefix but
  // belong to the evidence manager (/digital-trust). Without this they fall through
  // to the 'signature' default — wrong for both the dropdown grouping and, under
  // Story 13.3, the per-manager base path.
  if (opName === 'generate_evidence' || opName === 'get_evidence') return 'evidence';
  if (opName.startsWith('dossier_evidence_')) return 'dossierEvidence';
  if (opName.startsWith('dossier_')) return 'dossier';
  if (opName.startsWith('evidence_') || opName.startsWith('large_evidence_')) return 'evidence';
  if (opName.startsWith('notification_')) return 'notification';
  if (opName.startsWith('case_file_')) return 'caseFile';
  if (opName.startsWith('use_case_')) return 'useCase';
  // Identity/session domain: session_login + profile_get (Epic 14 — /profile is how a
  // User-Key user resolves their userId, since session_info is keyed on the email).
  if (opName.startsWith('session_') || opName.startsWith('profile_')) return 'session';
  if (opName.startsWith('chat_')) return 'chat';
  // Must sit ABOVE the signature fallback.
  if (opName.startsWith('id_verification_')) return 'idVerification';
  return 'signature';
}

// Story 13.4 (FR54): "<Verb> <Object>" label with the intercalated manager word
// dropped. Strip the leading manager token; if only the verb remains, re-add the
// manager word as the object. Caller prefixes the manager initials.
//   ('evidence_case_file_search', 'evidence') → "Search Case File"
//   ('evidence_search', 'evidence')           → "Search Evidence"
//   ('create_signature_request', 'signature') → "Create Signature Request"
//   ('notification_request_create','notification') → "Create Request"
export function managerAwareLabel(name: string, resourceSlug: string): string {
  let core = name;
  if (name.startsWith(`${resourceSlug}_`)) {
    const rest = name.slice(resourceSlug.length + 1);
    core = rest.includes('_') ? rest : `${rest}_${resourceSlug}`;
  }
  return verbFirstLabel(core, toTitleCase);
}

// Story 13.2b (FR52) tier 4 — ALLOWLIST (not a denylist): the exact parameters that
// are GENUINELY SECONDARY and therefore render inside "Additional Fields".
// Everything else stays top-level.
//
// This MUST be an allowlist. The obvious rule — "the schema says optional, so hide
// it" — is fail-open, and generating the three real nodes proved it: EAD Factory's
// inputSchemas come from hey-api over an upstream OpenAPI that UNDER-DECLARES
// `required`, so that rule buried `code`/`owner`/`category` on
// evidence_case_file_create (the API 500s without them), `data` on
// evidence_case_file_report_generate, and entire request bodies (`patch`,
// `requestModel`, `signatureRequestBody`). With a denylist every newly-added or
// mis-declared field buries itself silently; with this allowlist the worst case is a
// node as verbose as the one already shipped. Same fail-closed reasoning as
// NODE_READABLE_CREDENTIAL_ENV_VARS above. See docs/n8n-adapter-contract.md.
//
// To hide a NEW field, add it here — and only after confirming the API cannot
// require it in any configuration. Deliberately NOT here (Hugo, 2026-07-15):
//   - OTP/WhatsApp delivery (otpRequired, sendWaUrl, phonePrefix…): can be mandatory
//     depending on the signature type → tier 3, visible with the condition stated.
//   - service/web/model (serviceTitle, webUrl, dashboardUrl…): visible.
//   - language: tier 1 — mandatory, visible, carrying a valid default.
// Matched on a normalized name (underscores dropped, lowercased) so snake_case and
// camelCase spellings of the same field cannot diverge.
const SECONDARY_FIELDS: ReadonlySet<string> = new Set(
  [
    // free-form extras — never load-bearing
    'metadata',
    'additionalData',
    // informational / user-defined
    'fileSize',
    'reference',
    // validity window: the API applies its own defaults when absent
    'validityFrom',
    'validityTo',
    // EAD Factory retention + delivery config
    'deletionDate',
    'deletionType',
    'collectMetadata',
    'embedAttachmentsEnabled',
    'autosend',
    'senderName',
    'senderAddress',
    'webhookUris',
  ].map((n) => n.replace(/_/g, '').toLowerCase()),
);

const normalizeFieldName = (name: string): string => name.replace(/_/g, '').toLowerCase();

const PATH_PARAM_RE = /\{(\w+)\}/g;

// Partition an operation's properties into top-level (tiers 1-3) and Additional
// Fields (tier 4). Collection items are sorted by displayName because n8n's
// node-param-collection-type-unsorted-items lint rule requires it.
export function splitAdditionalFields(
  properties: readonly N8nProperty[],
  urlTemplate: string,
  httpMethod: string,
): { topLevel: N8nProperty[]; additional: N8nProperty[] } {
  const pathParams = new Set<string>();
  for (const m of urlTemplate.matchAll(PATH_PARAM_RE)) pathParams.add(m[1]!);
  // A GET/DELETE carries no body: every parameter it takes IS a query/search
  // criterion, and FR52 says search is never secondary. Hiding them left an operation
  // like `notification_request_status` showing only page/size/sort while its actual
  // filters (ids, states, filters) sat behind "Add Field".
  const isBodyless = httpMethod === 'GET' || httpMethod === 'DELETE';
  const topLevel: N8nProperty[] = [];
  const additional: N8nProperty[] = [];
  for (const p of properties) {
    // Required and path params can never be hidden, even if listed as secondary.
    const pinnedTopLevel = p.required === true || isBodyless || pathParams.has(p.name);
    if (!pinnedTopLevel && SECONDARY_FIELDS.has(normalizeFieldName(p.name))) {
      additional.push(p);
    } else {
      topLevel.push(p);
    }
  }
  additional.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { topLevel, additional };
}

function buildOperation(
  tool: InspectorToolEntry,
  mcpName: string,
  urlTemplate: string,
  httpMethod: string,
  serverOnly: Readonly<Record<string, string>> = {},
): {
  op: Omit<N8nOperationSpec, 'httpMethod' | 'httpUrlTemplate' | 'customAnnotation'>;
  notes: string[];
  /** The inputs of `serverOnly` this tool really has, and that were left out. */
  leftOut: string[];
} {
  const { properties, unsupportedNotes } = jsonSchemaToProperties(
    tool.inputSchema as ToolInputSchema | null,
    { operationName: tool.name },
  );
  const productOverrides = PRODUCT_OVERRIDES[mcpName] ?? {};
  // Story 13.9 (FR58): drop app-only parameters before anything else — they never
  // reach the properties list, OPERATION_PROPERTY_NAMES, or the request body.
  const excludedFields = PRODUCT_EXCLUDED_FIELDS[mcpName];
  // Apply known defaults so the n8n UI shows sensible pre-filled values
  // Inputs only the server's tool acts on (PRODUCT_SERVER_ONLY_INPUTS): the same
  // treatment, operation by operation.
  const leftOut = properties.map((p) => p.name).filter((name) => name in serverOnly);
  const patchedProperties = properties
    .filter((p) => !excludedFields?.has(p.name) && !(p.name in serverOnly))
    .map((p) => {
      const patch: FieldPatch = { ...FIELD_DEFAULTS[p.name], ...productOverrides[p.name] };
      if (p.name === 'id' && !nodeGeneratesId(tool.name, urlTemplate)) {
        patch.description = p.description || OWN_ID_DESCRIPTION;
      }
      if (Object.keys(patch).length === 0) return p;
      return {
        ...p,
        ...(patch.default !== undefined && (p.default === '' || p.default === null)
          ? { default: patch.default }
          : {}),
        ...(patch.description ? { description: patch.description } : {}),
        ...(patch.required !== undefined ? { required: patch.required } : {}),
        ...(patch.displayName ? { displayName: patch.displayName } : {}),
      };
    })
    // Story 15.3 (FR60): re-apply the "Whether" rule AFTER the patches — FIELD_DEFAULTS
    // and PRODUCT_OVERRIDES replace descriptions wholesale, so a boolean whose copy is
    // written here (otpByDefault, sendWaUrlByDefault…) would otherwise slip past the
    // normalization done at schema-conversion time. This rule has no autofixer.
    .map((p) =>
      p.type === 'boolean'
        ? { ...p, description: whetherizeBooleanDescription(p.description) }
        : p,
    )
    .map((p) => (p.description ? { ...p, description: normalizeIdCasing(p.description) } : p));
  const { topLevel, additional } = splitAdditionalFields(patchedProperties, urlTemplate, httpMethod);
  return {
    op: {
      name: tool.name,
      displayName: verbFirstLabel(tool.name, toTitleCase),
      description: normalizeIdCasing(tool.description ?? ''),
      properties: topLevel,
      ...(additional.length > 0 ? { additionalFields: additional } : {}),
    },
    notes: unsupportedNotes,
    leftOut,
  };
}

function npmPackageName(scope: string, targetName: string): string {
  const normalizedScope = scope.startsWith('@') ? scope : `@${scope}`;
  return `${normalizedScope}/${targetName}`;
}

function resolveRepoUrl(distribution: DistributionConfig, server: ServerJsonShape): string {
  // server.json#repository.url is the canonical URL the MCP itself
  // declares (Story 1.6); fall back to a placeholder only if it's
  // somehow absent.
  const repo = server.repository;
  if (typeof repo === 'string' && repo.length > 0) return repo;
  if (repo && typeof repo === 'object' && typeof repo.url === 'string' && repo.url.length > 0) {
    return repo.url;
  }
  // distribution config doesn't carry the repo URL directly (that
  // lives in mcp-pipeline.yaml#repo_url, which this loader doesn't
  // expose). Best-effort fallback uses npm_package_name.
  const rawName = distribution.npm_package_name;
  const scopedName = rawName.startsWith('@') ? rawName : `${distribution.npm_scope}/${rawName}`;
  return `https://www.npmjs.com/package/${encodeURIComponent(scopedName)}`;
}

/**
 * The n8n credential's "API Base URL" description for user-key products (GoCertius,
 * EAD Enterprise Suite). A deliberate, bounded exception to FR62, decided by Hugo on
 * 2026-11-27 at generation's own suggestion (#264 §6).
 *
 * The authored `MCP_API_BASE_URL` description is written for the MCP server operator
 * ("Required only when MCP_AUTH_USER_KEY is also set … the server will not start
 * without both … inbound Bearer only"). In n8n's credential form there is no such
 * variable, no server to start and no Bearer mode, and the field it sits under is
 * marked required — so the authored text contradicts the form it is shown in. Every
 * OTHER surface (server.json, README, Docker Hub) keeps the authored
 * text; only this field and its row in the connector README use this one. EAD
 * Factory (oauth2-client-credentials) keeps its authored gateway-root description.
 */
export function userKeyBaseUrlDescription(displayName: string, defaultApiBaseUrl: string): string {
  return defaultApiBaseUrl
    ? `The ${displayName} API root. Pre-filled with the production host; change it only to reach another environment.`
    : `The ${displayName} API root.`;
}

/** Whether a JSON-schema node accepts a plain string, directly or through anyOf/oneOf. */
export function schemaAcceptsString(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const s = schema as { type?: unknown; anyOf?: unknown; oneOf?: unknown };
  if (s.type === 'string' || (Array.isArray(s.type) && s.type.includes('string'))) return true;
  for (const branch of [s.anyOf, s.oneOf]) {
    if (Array.isArray(branch) && branch.some((b) => schemaAcceptsString(b))) return true;
  }
  return false;
}

export async function buildN8nNodeSpec(
  input: BuildN8nNodeSpecInput,
): Promise<BuildN8nNodeSpecResult> {
  let distribution: DistributionConfig;
  try {
    distribution = await loadDistributionConfig(input.repoRoot, input.mcpName);
  } catch (err) {
    throw new BuildN8nNodeSpecError(
      'distribution_config',
      `Could not load .distribution.yaml for '${input.mcpName}': ${(err as Error).message}`,
    );
  }

  const server = await readServerJson(input.packageDir);

  // Spawn the MCP via inspector-harness to fetch the live tools/list.
  const command = input.inspectorCommand ?? 'node';
  const args = input.inspectorArgs ?? [await resolveMcpEntryRelPath(input.packageDir)];
  const resolvedArgs = args.map((a) =>
    path.isAbsolute(a) ? a : path.resolve(input.packageDir, a),
  );

  const probe = await runInspectorHarness({
    command,
    args: resolvedArgs,
    ...(typeof input.inspectorTimeoutMs === 'number'
      ? { timeoutMs: input.inspectorTimeoutMs }
      : {}),
  });

  if (probe.launch_error) {
    throw new BuildN8nNodeSpecError(
      'launch',
      `Could not launch MCP for '${input.mcpName}' (${command} ${args.join(' ')}): ${probe.launch_error}`,
    );
  }
  if (!probe.initialize_succeeded) {
    throw new BuildN8nNodeSpecError(
      'launch',
      `MCP for '${input.mcpName}' failed the initialize handshake: ${probe.initialize_error ?? 'unknown'}.`,
    );
  }
  if (probe.tools_list_error) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `MCP for '${input.mcpName}' returned tools/list error: ${probe.tools_list_error}.`,
    );
  }
  if (probe.tools_list.length === 0) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `MCP for '${input.mcpName}' exposes zero tools — refusing to generate an empty n8n node.`,
    );
  }

  const unsupportedNotes: string[] = [];
  const allOperations: N8nOperationSpec[] = [];
  const serverOnlyInputs = input.serverOnlyInputs ?? PRODUCT_SERVER_ONLY_INPUTS[input.mcpName] ?? {};
  /** Inputs really left out, as `operation` → names. */
  const inputsLeftOut = new Map<string, string[]>();
  /** Inputs generation declares `mcp-only-inputs`, as `tool` → names. */
  const declaredByGeneration = new Map<string, string[]>();
  for (const tool of probe.tools_list) {
    // httpInfo first: splitAdditionalFields needs the URL template to keep path
    // params top-level (Story 13.2b).
    const httpInfo = await readToolHttpInfo(input.packageDir, tool.name);
    const { op, notes, leftOut } = buildOperation(
      tool,
      input.mcpName,
      httpInfo.httpUrlTemplate,
      httpInfo.httpMethod,
      serverOnlyInputs[tool.name],
    );
    if (leftOut.length > 0) inputsLeftOut.set(tool.name, leftOut);
    if (httpInfo.declaredServerOnly.length > 0) declaredByGeneration.set(tool.name, httpInfo.declaredServerOnly);
    allOperations.push({
      ...op,
      httpMethod: httpInfo.httpMethod,
      httpUrlTemplate: httpInfo.httpUrlTemplate,
      customAnnotation: httpInfo.customAnnotation,
      ...(httpInfo.isStub ? { isStub: true } : {}),
      // stubSuffix is a pre-rendered string used in the Handlebars template to
      // avoid nested {{#if}} inside {{#each}} (which triggers Handlebars v4's
      // standalone-stripping quirk). See node.ts.hbs OPERATION_META section.
      stubSuffix: httpInfo.stubSuffix ?? '',
    });
    unsupportedNotes.push(...notes);
  }

  // Omit operations with no REST endpoint (STUBs) from the n8n node entirely.
  // The REST-direct adapter (Epic 12 ADR 0008) cannot execute a tool that has
  // no HTTP annotation — composite/custom-only tools like `evidence_upload` do
  // local hashing + multi-step orchestration with no single backing endpoint.
  // n8n Cloud verification rejects operations that always throw, so we drop them
  // rather than ship a throwing stub. Each omission is surfaced as a diagnostic
  // note so an accidentally-unannotated REST tool doesn't disappear silently.
  // See docs/n8n-adapter-contract.md.
  const omittedOnPurpose = input.omittedOperations ?? PRODUCT_OMITTED_OPERATIONS[input.mcpName] ?? {};
  const operations = allOperations.filter((op) => !op.isStub && !(op.name in omittedOnPurpose));
  const omittedStubs = allOperations.filter((op) => op.isStub);
  for (const op of allOperations) {
    if (op.isStub || !(op.name in omittedOnPurpose)) continue;
    unsupportedNotes.push(
      `Operation '${op.name}' declares a REST call (${op.httpMethod} ${op.httpUrlTemplate}) and is left out of the n8n node on purpose: ${omittedOnPurpose[op.name]}. See PRODUCT_OMITTED_OPERATIONS.`,
    );
  }
  for (const op of omittedStubs) {
    unsupportedNotes.push(
      `Operation '${op.name}' has no REST endpoint (no // n8n-http: annotation and no Sourced-from suffix) — OMITTED from the n8n node. ` +
        `If this is a real REST endpoint, restore its annotation in the MCP source; if it is intentionally custom-only (e.g. evidence_upload), this omission is expected.`,
    );
  }
  if (operations.length === 0) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `MCP for '${input.mcpName}' exposes ${allOperations.length} tools but ALL are non-REST stubs — refusing to generate an empty n8n node.`,
    );
  }

  // Inputs left out because only the server's tool acts on them. Said in the notes,
  // and an entry that left nothing out stops the build: the operation is not in the
  // node, or the tool no longer has that input, and a list that lies about what it
  // hides is how a field goes missing without anyone having decided it.
  const staleServerOnly: string[] = [];
  for (const [operation, inputs] of Object.entries(serverOnlyInputs)) {
    const inNode = operations.some((op) => op.name === operation);
    for (const [name, reason] of Object.entries(inputs)) {
      if (inNode && inputsLeftOut.get(operation)?.includes(name)) {
        unsupportedNotes.push(
          `Input '${name}' of '${operation}' is left out of the n8n node on purpose: ${reason}. See PRODUCT_SERVER_ONLY_INPUTS.`,
        );
      } else {
        staleServerOnly.push(
          inNode
            ? `'${name}' of '${operation}' — the tool has no such input any more`
            : `'${name}' of '${operation}' — '${operation}' is no operation of the node`,
        );
      }
    }
  }
  if (staleServerOnly.length > 0) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `PRODUCT_SERVER_ONLY_INPUTS for '${input.mcpName}' leaves out inputs that are not there:\n` +
        staleServerOnly.map((line) => `  - ${line}`).join('\n') +
        `\nRemove the entry, or correct it: the list has to say exactly what the node hides.`,
    );
  }

  // The other half: an input generation declares as the server's own, on an operation
  // of the node, that the list above does not name. The node would show it as a field
  // and it would do nothing.
  const undeclaredHere: string[] = [];
  for (const op of operations) {
    for (const name of declaredByGeneration.get(op.name) ?? []) {
      if (!(name in (serverOnlyInputs[op.name] ?? {}))) undeclaredHere.push(`'${name}' of '${op.name}'`);
    }
  }
  if (undeclaredHere.length > 0) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `Generation declares inputs the REST call does not take (// mcp-only-inputs:) that the n8n node for '${input.mcpName}' still shows as fields:\n` +
        undeclaredHere.map((line) => `  - ${line}`).join('\n') +
        `\nThe server acts on them in its own code; in the node they would do nothing. Add each to PRODUCT_SERVER_ONLY_INPUTS with its reason, ` +
        `and reword the texts that offer it (templates/n8n-adapter/wording/${input.mcpName}.json, \`absent_property\`).`,
    );
  }

  // --- n8n wording: texts authored for the MCP server, reworded for an n8n user ---
  // Applied to the live operations before anything derives from their descriptions.
  // The node description is reworded with them and used further down.
  const rawNodeDescription =
    distribution.n8n_connector_description ??
    server.description ??
    `${distribution.n8n_connector_display_name ?? toTitleCase(distribution.n8n_adapter_target_name.replace(/^n8n-nodes-/, ''))} connector for n8n.`;
  let nodeDescription: string;
  try {
    const wording = input.n8nWording === undefined ? await loadN8nWording(input.mcpName) : input.n8nWording;
    nodeDescription = applyN8nWording(wording, {
      mcpName: input.mcpName,
      description: rawNodeDescription,
      operations,
    });
  } catch (err) {
    if (err instanceof N8nWordingError) throw new BuildN8nNodeSpecError('node_repository', err.message);
    throw err;
  }

  // --- No text of the node sends its reader to a tool the node does not have ---
  // The server's descriptions recommend its own tools to each other, and some of those
  // are no operation of the node: the ones that chain several calls or read a local
  // file (no REST marker) and the ones left out on purpose. "Prefer
  // evidence_create_sealed" or "userId (from session_info)" is a dead end in n8n. It
  // went out that way in every published node until someone read the texts one by one
  // (2026-12-15: 11 operations of EAD Factory, 9 of GoCertius, 10 of the Suite), so it
  // is checked here, after the wording, and it stops the build: the sentence gets its
  // n8n wording, or the tool gets its marker upstream. Retired operations are not
  // read — their text is the one their last published version had.
  const nodeOperationNames = new Set(operations.map((op) => op.name));
  const deadEnds = absentToolMentions(
    operations,
    allOperations.map((op) => op.name).filter((name) => !nodeOperationNames.has(name)),
  );
  if (deadEnds.length > 0) {
    const where = deadEnds
      .map((m) => `  - ${m.property === undefined ? `'${m.operation}'` : `the field '${m.property}' of '${m.operation}'`} names '${m.tool}'`)
      .join('\n');
    throw new BuildN8nNodeSpecError(
      'node_repository',
      `The n8n node for '${input.mcpName}' sends its reader to ${new Set(deadEnds.map((m) => m.tool)).size} tool(s) it does not have:\n${where}\n` +
        `Each is a tool of the server that is no operation of the node. Read the sentence and give it its n8n wording in ` +
        `templates/n8n-adapter/wording/${input.mcpName}.json (with \`absent\` naming the tool), or — if the tool is one REST call ` +
        `and belongs in the node — ask generation for its marker (docs/n8n-adapter-contract.md, "Generator obligations").`,
    );
  }

  // The same for an input left out of the node: no text may still offer it ("Or pass
  // `fileUrl` and the file is uploaded for you"). An operation that has a field of
  // that name of its own is, of course, free to name it.
  const ghostFields = absentInputMentions(
    operations,
    [...new Set([...inputsLeftOut.values()].flat())],
  );
  if (ghostFields.length > 0) {
    const where = ghostFields
      .map((m) => `  - ${m.property === undefined ? `'${m.operation}'` : `the field '${m.property}' of '${m.operation}'`} names '${m.input}'`)
      .join('\n');
    throw new BuildN8nNodeSpecError(
      'node_repository',
      `The n8n node for '${input.mcpName}' still offers its reader an input it leaves out (PRODUCT_SERVER_ONLY_INPUTS):\n${where}\n` +
        `Read the sentence and give it its n8n wording in templates/n8n-adapter/wording/${input.mcpName}.json ` +
        `(with \`absent_property\` naming the input).`,
    );
  }

  // --- Resource grouping for the n8n resource+operation UI pattern ---
  // Operations are grouped by name prefix into logical resource domains.
  // Only generated for nodes with many operations (>=8) to avoid adding
  // a redundant dropdown to small nodes like EAD Factory.
  // RESOURCE_ORDER / RESOURCE_DISPLAY / detectResource live at module scope
  // (Story 18.4) so they can be unit-tested and so the type system ties them
  // together — see their definitions above managerAwareLabel.

  // The 'signature' return in detectResource is a FALLBACK, not a match: EAD Factory's
  // signature tools carry no common prefix (create_signature_request,
  // add_signatory_to_document, activate_signature_request…), so anything unrecognized
  // lands in Signature silently. That is fail-open: profile_get (Epic 14) was filed under
  // Signature for a whole release cycle and only surfaced when a human went looking for
  // it in the UI. Story 18.4 (FR59 house rule) makes it FATAL — the diagnostic note this
  // used to push went to .adapter-build.json#unsupported_notes, which nothing in src/
  // reads, so it was invisible in the flow that ships.
  //
  // Gated on the same >= 8 threshold that produces `resources` at all (below): under it
  // there is no Resource dropdown, the flat Operation list renders, and a fallback
  // grouping is neither visible nor harmful.
  const SIGNATURE_SHAPED_RE = /signat|document|observer|validator/i;
  const miscategorized = operations
    .filter((op) => detectResource(op.name) === 'signature' && !SIGNATURE_SHAPED_RE.test(op.name))
    .map((op) => op.name);
  if (operations.length >= 8 && miscategorized.length > 0) {
    throw new BuildN8nNodeSpecError(
      'tools_list',
      `Operations ${miscategorized.map((n) => `'${n}'`).join(', ')} matched no resource prefix and fell back to the 'Signature' resource — they would be buried under the wrong dropdown entry in n8n. Add an explicit rule to detectResource() in src/adapters/n8n-adapter/build-node-spec.ts (and its slug to RESOURCE_ORDER + RESOURCE_DISPLAY).`,
    );
  }

  // --- Story 13.4 (FR54): manager-aware naming for MULTI-MANAGER products ---
  // Gated on manager_api_base_paths (the multi-manager signal). Resource displays
  // become "<Module> Manager" and each operation is labelled "<Initials> <Verb>
  // <Object>" so operations stay unambiguous when the node is used as an AI tool
  // (no Resource context). Slugs are untouched. Single-API products are unaffected.
  const isMultiManager = !!distribution.manager_api_base_paths;
  // Partial by design: four managers against ten-plus slugs. The `?? RESOURCE_DISPLAY[r]`
  // fallback below covers every slug these two omit.
  const MANAGER_INITIALS: Partial<Record<ResourceSlug, string>> = {
    evidence: 'EM',
    signature: 'SM',
    notification: 'NM',
    chat: 'CM',
  };
  const RESOURCE_DISPLAY_MULTI: Partial<Record<ResourceSlug, string>> = {
    evidence: 'Evidence Manager',
    signature: 'Signature Manager',
    notification: 'Notice Manager',
    chat: 'Chat Manager',
  };
  const resourceDisplayName = (r: ResourceSlug): string =>
    (isMultiManager ? RESOURCE_DISPLAY_MULTI[r] : undefined) ?? RESOURCE_DISPLAY[r] ?? r;
  // "<Initials> <Verb> <Object>" via the module-level managerAwareLabel (unit-tested):
  // evidence_search → "EM Search Evidence"; evidence_case_file_search → "EM Search Case File".
  if (isMultiManager) {
    for (const op of operations) {
      const res = detectResource(op.name);
      const initials = MANAGER_INITIALS[res];
      if (initials) {
        // The initials are for the dropdown and for the node as an AI tool. The action
        // is listed under its manager's heading, and n8n writes it in sentence case:
        // with the initials it read "Em assign case file relationship".
        op.actionLabel = managerAwareLabel(op.name, res);
        op.displayName = `${initials} ${op.actionLabel}`;
      }
    }
  }

  const resourceMap = new Map<ResourceSlug, typeof operations>();
  for (const op of operations) {
    const res = detectResource(op.name);
    if (!resourceMap.has(res)) resourceMap.set(res, []);
    resourceMap.get(res)!.push(op);
  }
  // Story 15.3 (FR60): n8n requires both the Resource and Operation dropdowns to be
  // alphabetical by display name (node-param-options-type-unsorted-items, and its
  // @n8n/community-nodes/options-sorted-alphabetically twin). Sorting HERE rather than
  // leaving it to eslint --fix is deliberate: the two rules' autofixers disagree on the
  // comparator and ESLint bails out with "Circular fixes detected", leaving the node
  // unsorted and the gate red. Emitting sorted output means neither rule ever fires.
  // RESOURCE_ORDER still exists — it is the manager order used elsewhere — but the
  // dropdown no longer follows it.
  const byDisplayName = <T extends { displayName: string }>(a: T, b: T): number =>
    a.displayName.localeCompare(b.displayName, 'en');
  const computedResources =
    operations.length >= 8
      ? RESOURCE_ORDER.filter((r) => resourceMap.has(r))
          .map((r) => ({
            displayName: resourceDisplayName(r),
            value: r,
            operations: [...resourceMap.get(r)!].sort(byDisplayName),
          }))
          .sort(byDisplayName)
      : undefined;

  // --- Operations retired from the node, kept for the node versions that had them ---
  // See retired-operations.ts. They are NOT merged into `operations`: that list is
  // what the MCP exposes today (the gates call the MCP once per entry). They join the
  // per-operation tables below, because a node saved on an old version still runs them.
  let retiredOperations: readonly N8nRetiredOperation[];
  let pinnedDefaults: readonly N8nPinnedDefault[];
  try {
    retiredOperations = input.retiredOperations ?? (await loadRetiredOperations(input.mcpName));
    pinnedDefaults = input.pinnedDefaults ?? (await loadPinnedDefaults(input.mcpName));
  } catch (err) {
    if (err instanceof RetiredOperationsError) {
      throw new BuildN8nNodeSpecError('retired_operations', err.message);
    }
    throw err;
  }
  const liveNames = new Set(operations.map((op) => op.name));
  const revived = retiredOperations.filter((r) => liveNames.has(r.operation.name)).map((r) => r.operation.name);
  if (revived.length > 0) {
    throw new BuildN8nNodeSpecError(
      'retired_operations',
      `Operations ${revived.map((n) => `'${n}'`).join(', ')} are recorded as retired for '${input.mcpName}' but the MCP exposes them again. ` +
        `A node cannot offer one operation value twice. Decide which definition the old node versions keep and edit templates/n8n-adapter/retired-operations/${input.mcpName}.json accordingly.`,
    );
  }
  if (computedResources) {
    const noResource = retiredOperations.filter((r) => !r.resource).map((r) => r.operation.name);
    if (noResource.length > 0) {
      throw new BuildN8nNodeSpecError(
        'retired_operations',
        `Retired operations ${noResource.map((n) => `'${n}'`).join(', ')} of '${input.mcpName}' record no resource, but the node groups its operations by resource — they would be unreachable on the node versions that keep them.`,
      );
    }
  }

  // A pinned default must name a dropdown this node has and an option it offers on
  // every version the pin covers; otherwise the node would preselect something that
  // is not in its list.
  const pinProblems = pinnedDefaultProblems({
    operations,
    ...(computedResources ? { resources: computedResources } : {}),
    retiredOperations: [...retiredOperations],
    pinnedDefaults: [...pinnedDefaults],
  });
  if (pinProblems.length > 0) {
    throw new BuildN8nNodeSpecError(
      'retired_operations',
      `The dropdown defaults recorded for '${input.mcpName}' do not fit its node: ${pinProblems.join('; ')}. ` +
        `Fix the \`defaults\` list of templates/n8n-adapter/retired-operations/${input.mcpName}.json.`,
    );
  }

  // --- Auto-ID output field map ---
  const AUTO_ID_MAP: Record<string, string> = {
    case_file_create: 'caseFileId',
    evidence_create: 'evidenceId',
    evidence_group_create: 'evidenceGroupId',
    dossier_create: 'dossierId',
    dossier_group_certify: 'dossierId',
    notification_request_create: 'notificationRequestId',
    notification_receiver_add: 'receiverId',
    notification_document_add: 'documentId',
    chat_create: 'chatId',
    chat_certificate_create: 'certificateId',
    signature_request_create: 'requestId',
    signature_group_create: 'groupId',
    // Story 18.4 (AC4). The emitted description is explicit: "the id you generated IS
    // the participantId, and it is the signatoryId if you passed role SIGNATORY or the
    // validatorId if you passed role VALIDATOR". participantId is the name that is
    // always correct (signature_participant_update/delete consume it); the role-specific
    // alias is added on top, from AUTO_ID_ROLE_MAP below.
    signature_participant_create: 'participantId',
    // Story 18.4 (AC4). Same class of defect: the operation ends with '_create', takes a
    // caller-generated `id` and returns 201 with NO body, so the generated UUID is the
    // only handle a workflow ever gets. Its description names that handle verificationId,
    // and id_verification_contract_url's path param is literally verificationId.
    id_verification_video_create: 'verificationId',
  };
  const autoIdOutputFields = [
    ...operations
      .filter((op) => AUTO_ID_MAP[op.name])
      .map((op) => ({ operation: op.name, fieldName: AUTO_ID_MAP[op.name]! })),
    ...retiredOperations
      .filter((r) => r.autoIdField)
      .map((r) => ({ operation: r.operation.name, fieldName: r.autoIdField! })),
  ];
  // Story 18.4 (AC4): the same generated id ALSO answers to a role-specific name.
  // OBSERVER is deliberately absent — the contract names no field for it, and
  // inventing one is the fallback FR62 forbids.
  const autoIdRoleFields = AUTO_ID_ROLE_MAP.filter((rule) =>
    operations.some((op) => op.name === rule.operation),
  );

  // Story 13.1 (FR51): per-operation defaults for OPTIONAL body params. A boolean
  // 'false', a number '0', or a defaulted non-empty string (e.g. language 'es_ES')
  // would otherwise be transmitted on every call (n8n always returns the default from
  // getNodeParameter) and rejected by the API. Required params are excluded so real
  // missing-required gaps still error; '' and {} defaults are handled by the
  // empty-skip in execute() and are not emitted here.
  const optionalDefaults = operations
    .map((op) => ({
      operation: op.name,
      defaults: op.properties
        .filter((p) => !p.required)
        .filter(
          (p) =>
            typeof p.default === 'boolean' ||
            typeof p.default === 'number' ||
            (typeof p.default === 'string' && p.default !== ''),
        )
        .map((p) => ({ prop: p.name, valueJson: JSON.stringify(p.default) })),
    }))
    .concat(retiredOperations.map((r) => ({ operation: r.operation.name, defaults: r.optionalDefaults ?? [] })))
    .filter((o) => o.defaults.length > 0);

  // Properties of n8n type 'json' (arrays and objects: coordinates, ids, filter, page…).
  // n8n's JSON editor stores what the user typed as a STRING and getNodeParameter hands
  // that string back, so execute() must parse it before it goes on the wire — otherwise
  // the API receives `"coordinates": "[{…}]"` and refuses it (422 nestedValidation,
  // GoCertius 2.1.0 signature_coordinate_set, 2026-11-28). An expression that evaluates
  // to an array/object already arrives parsed, which is why every test that used one
  // passed. Covers both top-level properties and the Additional Fields collection.
  // Some json fields are json only because their schema is a UNION that includes a
  // plain string — `anyOf: [string, null]` for an id, a date or an enum (EAD Factory has
  // 15: notification_request_status.requestId, create_signature_request.
  // notificationProvider, signature_request_list.dateFrom…). Typed text there IS the value:
  // parsing `a7b7…` as JSON would fail and refuse what the API accepts. Those are listed in
  // `textNames`, and execute() sends their text as-is unless it opens with `{`, `[` or `"`.
  const schemaByTool = new Map(probe.tools_list.map((t) => [t.name, t.inputSchema as ToolInputSchema | null]));
  const jsonProperties = operations
    .map((op) => {
      const props = [...op.properties, ...(op.additionalFields ?? [])].filter((p) => p.type === 'json');
      const schemaProps = (schemaByTool.get(op.name)?.properties ?? {}) as Record<string, unknown>;
      return {
        operation: op.name,
        names: props.map((p) => p.name),
        textNames: props.filter((p) => schemaAcceptsString(schemaProps[p.name])).map((p) => p.name),
      };
    })
    .concat(
      retiredOperations.map((r) => ({
        operation: r.operation.name,
        names: r.jsonNames ?? [],
        textNames: r.jsonTextNames ?? [],
      })),
    )
    .filter((o) => o.names.length > 0);

  // Story 13.3 (FR53): per-operation API base-path prefix for MULTI-MANAGER products.
  // When .distribution.yaml declares manager_api_base_paths, each operation's manager
  // (its n8n resource slug, e.g. 'evidence'/'signature'/'notification') maps to a base
  // path the node appends after the credential's gateway-root base URL. A single
  // credential then serves every manager. Absent → single-API product, base URL used
  // as-is (empty prefix, unchanged behavior).
  const managerApiBasePaths = distribution.manager_api_base_paths;
  const operationBasePrefix = [
    ...(managerApiBasePaths
      ? operations
          .map((op) => ({ operation: op.name, prefix: managerApiBasePaths[detectResource(op.name)] }))
          .filter(
            (o): o is { operation: string; prefix: string } =>
              typeof o.prefix === 'string' && o.prefix.length > 0,
          )
      : []),
    ...retiredOperations
      .filter((r) => r.basePrefix)
      .map((r) => ({ operation: r.operation.name, prefix: r.basePrefix! })),
  ];

  // Story 13.2a tier 3 (FR52): emit only the guards whose operation this MCP exposes,
  // so a product never ships a guard for a tool it doesn't have.
  const productGuards = PRODUCT_PREFLIGHT_GUARDS[input.mcpName] ?? {};
  const preflightGuards = [
    ...operations
      .filter((op) => productGuards[op.name])
      .map((op) => ({ operation: op.name, guards: productGuards[op.name]! })),
    ...retiredOperations
      .filter((r) => r.preflightGuards && r.preflightGuards.length > 0)
      .map((r) => ({ operation: r.operation.name, guards: r.preflightGuards! })),
  ];

  const authStyle = detectAuthStyle(server);
  const credentials = buildCredentials(server, authStyle);
  const oauth2Fields = buildOAuth2Fields(server, authStyle);
  // Story 18.5: shared with the install-block generator. Read from the DECLARED
  // `.distribution.yaml#api_base_url` (it replaced a regex over session_login.ts).
  // `?? ''` preserves N8nNodeSpec's documented contract (types.ts: '' when nothing is
  // declared). EAD Factory now declares its gateway root, so its credential `baseUrl`
  // default changes from '' to that host on its next prep — expected by generation.
  const defaultApiBaseUrl = readEmittedEnvDefaults(distribution).MCP_API_BASE_URL ?? '';
  // AC5 (FR61): the credential's base-URL property is emitted by the template, not by
  // the env-var allowlist, so its requiredness has to be carried across as a scalar.
  // Derived from the DECLARED MCP_API_BASE_URL — goc/suite declare it required (the
  // user-key exchange has no built-in host), EAD Factory declares it optional, so its
  // credential renders exactly as before.
  const declaredBaseUrlVar = (server.packages?.[0]?.environmentVariables ?? []).find(
    (v) => v.name === 'MCP_API_BASE_URL',
  );
  const baseUrlRequired = declaredBaseUrlVar?.isRequired === true;
  // The authored description of the same variable, carried verbatim to the README
  // row (FR62). Previously that row said "Leave blank only if you know your
  // environment uses a different endpoint" — pipeline-invented copy that a
  // contract declaring the variable REQUIRED flatly contradicts. Absent when the
  // contract declares no description; we do not substitute our own.
  // EXCEPT on the user-key style — see userKeyBaseUrlDescription below.
  const authoredBaseUrlDescription = declaredBaseUrlVar?.description?.trim();
  // Story 18.7 (AC6): the connector README's "Upgrading" section, read
  // from the source repo's `.github/RELEASE_NOTES.md` — the same
  // "discover it from the tree we were handed" move as readEmittedEnvDefaults
  // above. An absent file is `undefined` and renders nothing; an unparseable one
  // throws, which a real publish has already caught in `setup` via
  // src/ci/check-release-notes.ts (prep-mcp swallows adapter failures, the
  // workflow does not).
  const upgradeNotes = (await readReleaseNotes(input.packageDir))?.n8nUpgrade;
  const bareTargetName = distribution.n8n_adapter_target_name.replace(/^n8n-nodes-/, '');
  const className = toPascalCase(bareTargetName);
  const resourceLabel = toTitleCase(bareTargetName);
  const connectorDisplayName = distribution.n8n_connector_display_name ?? resourceLabel;
  const baseUrlDescription =
    authStyle === 'user-key'
      ? userKeyBaseUrlDescription(connectorDisplayName, defaultApiBaseUrl)
      : authoredBaseUrlDescription;
  const paramName = className.charAt(0).toLowerCase() + className.slice(1);
  // Epic 16: n8n's linter requires OAuth2 credentials (extends oAuth2Api) to follow the
  // `<Name>OAuth2Api` naming convention — class ends with 'OAuth2Api', and the `name`/
  // `displayName` fields contain 'OAuth2' (@n8n/community-nodes/cred-class-oauth2-naming).
  const credSuffix = authStyle === 'oauth2-client-credentials' ? 'OAuth2Api' : 'Api';
  const credentialClassName = `${className}${credSuffix}`;
  const credentialParamName = `${paramName}${credSuffix}`;

  let nodeRepoUrl: string | undefined;
  try {
    nodeRepoUrl =
      input.n8nMirrorRepoUrl === undefined
        ? await loadN8nMirrorRepoUrl(input.repoRoot, input.mcpName)
        : (input.n8nMirrorRepoUrl ?? undefined);
  } catch (err) {
    throw new BuildN8nNodeSpecError('distribution_config', (err as Error).message);
  }

  const rawMcpPkgName = distribution.npm_package_name;
  const fullMcpPackageName = rawMcpPkgName.startsWith('@')
    ? rawMcpPkgName
    : `${distribution.npm_scope}/${rawMcpPkgName}`;

  const spec: N8nNodeSpec = {
    packageName: npmPackageName(distribution.npm_scope, distribution.n8n_adapter_target_name),
    sourceMcpPackageName: fullMcpPackageName,
    version: input.version,
    className,
    // Per-MCP overrides (Story 11.3): .distribution.yaml may supply
    // n8n_connector_display_name / n8n_connector_description to avoid the
    // generic TitleCase fallback ("Ead Factory" → "EAD Factory") and to
    // ensure the description uses connector framing ("EAD Factory connector
    // for n8n") rather than the default "n8n community node for ... MCP".
    displayName: connectorDisplayName,
    description: nodeDescription,
    nodeName: input.mcpName,
    paramName,
    resourceDisplayName: resourceLabel,
    operations,
    ...(retiredOperations.length > 0 ? { retiredOperations: [...retiredOperations] } : {}),
    ...(pinnedDefaults.length > 0 ? { pinnedDefaults: [...pinnedDefaults] } : {}),
    credentials,
    ...(oauth2Fields.length > 0 ? { oauth2Fields } : {}),
    credentialClassName,
    credentialParamName,
    sourceRepoUrl: resolveRepoUrl(distribution, server),
    ...(nodeRepoUrl ? { nodeRepoUrl } : {}),
    // Where a user gets credentials: the credential's documentationUrl and the README's
    // "Need credentials?" line. DECLARED by generation as `.distribution.yaml`
    // #credential_help_url (required by the schema). It used to be the first URL found in
    // any env-var description — right for GoCertius/Suite only by accident (their secret's
    // description ends with the same help URL), and wrong for EAD Factory, whose first
    // match was the example INT API host inside MCP_API_BASE_URL's description, so its
    // node told users to "sign up or log in" at an API endpoint.
    credentialAcquisitionUrl: distribution.credential_help_url,
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    defaultApiBaseUrl,
    baseUrlRequired,
    ...(baseUrlDescription ? { baseUrlDescription } : {}),
    // authStyle drives both the credential allowlist and the execute() token flow.
    authStyle,
    // n8n review (2026-07): prefer an SVG when generation provides one via the
    // n8n-only logo_svg_path (kept separate from logo_path, which stays a PNG — see
    // the schema comment). The node then ships icon.svg and the
    // templates emit file:icon.svg; otherwise it falls back to logo_path (icon.png).
    ...(distribution.logo_svg_path || distribution.logo_path
      ? {
          iconBundled: true,
          iconFile: distribution.logo_svg_path ? 'icon.svg' : 'icon.png',
          // The dark variant only pairs with an SVG: a themed PNG pair is not what n8n asks for.
          ...(distribution.logo_svg_path && distribution.logo_svg_dark_path ? { iconDarkFile: 'icon.dark.svg' } : {}),
        }
      : {}),
    ...(upgradeNotes ? { upgradeNotes } : {}),
    ...(computedResources ? { resources: computedResources } : {}),
    ...(autoIdOutputFields.length > 0 ? { autoIdOutputFields } : {}),
    ...(autoIdRoleFields.length > 0 ? { autoIdRoleFields } : {}),
    ...(optionalDefaults.length > 0 ? { optionalDefaults } : {}),
    ...(jsonProperties.length > 0 ? { jsonProperties } : {}),
    ...(operationBasePrefix.length > 0 ? { operationBasePrefix } : {}),
    ...(preflightGuards.length > 0 ? { preflightGuards } : {}),
    ...(distribution.query_param_style ? { queryParamStyle: distribution.query_param_style } : {}),
    hasChatCertificateGet: operations.some((op) => op.name === 'chat_certificate_get') || undefined,
    hasChat: operations.some((op) => op.name.startsWith('chat_')) || undefined,
  };

  return { spec, unsupportedNotes };
}
