// Types for the n8n community-node adapter (Track B, Epic 5 / FR27).
//
// The adapter converts an MCP server (tools + credentials + metadata) into
// an n8n community node TypeScript source tree. The intermediate shape is
// an `N8nNodeSpec` — a fully-resolved, validated description of what the
// generator should emit. The Handlebars templates consume this spec; the
// json-schema-to-properties converter feeds it. Keeping the spec separate
// from the IO layer lets us unit-test conversion logic without touching
// the filesystem.
//
// n8n shape recap (single node, multiple operations — the convention for
// MCPs that share credentials across their tools):
//   Resource (constant, hidden) → MCP name
//   Operation (dropdown)        → one entry per MCP tool
//   Operation-scoped properties → derived from each tool's inputSchema
//
// Property types we emit map to n8n's INodeProperties.type union; we
// intentionally support only the subset needed for the v1 MCPs (string,
// number, boolean, options, json) and defer collection/fixedCollection
// until a real MCP needs them.

export type N8nPropertyType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'options'
  | 'json';

export interface N8nPropertyOption {
  /** Human-readable label shown in n8n's UI. */
  name: string;
  /** Wire value sent on execute(). */
  value: string | number;
  /** Optional per-option help text. */
  description?: string;
}

export interface N8nProperty {
  /** Camel-case parameter id used in execute() — matches the JSON-Schema property name. */
  name: string;
  /** Title-case label rendered in the n8n UI. */
  displayName: string;
  type: N8nPropertyType;
  default: string | number | boolean | Record<string, unknown> | unknown[];
  description?: string;
  placeholder?: string;
  required?: boolean;
  options?: N8nPropertyOption[];
  /**
   * When set, the property only renders for the named operation(s). The
   * orchestrator fills this in with the parent tool's name so each
   * operation's inputs show conditionally — n8n's standard pattern.
   */
  showForOperation?: string;
  /**
   * Free-form numeric constraints surfaced from the source JSON Schema.
   * n8n's typeOptions accepts minValue/maxValue for `type: 'number'`.
   */
  numberConstraints?: {
    minValue?: number;
    maxValue?: number;
    numberPrecision?: number;
  };
}

/**
 * One tier-3 pre-flight condition: "`field` is mandatory when the server says `driver` is X".
 * Consumed by execute() in node.ts.hbs — see N8nNodeSpec.preflightGuards.
 */
export interface N8nPreflightGuard {
  /** The parameter that may turn out to be mandatory (e.g. 'phone', 'coordinates'). */
  field: string;
  /**
   * URL template of the GET that reveals the driver, relative to the same base +
   * manager prefix as the operation itself. Its `{placeholders}` are filled from the
   * operation's own path params.
   */
  lookupUrl: string;
  /** Optional: pick the array element whose `id` equals the `matchParam` path param. */
  arrayPath?: string;
  /** Path-param name whose value identifies the element inside `arrayPath`. */
  matchParam?: string;
  /** Property holding the driver value (e.g. 'signatureType', 'filename'). */
  driver: string;
  /** Condition: driver === equals. Mutually exclusive with `matchesRe`. */
  equals?: string;
  /** Condition: case-insensitive regex over the driver (e.g. '\\.pdf$'). */
  matchesRe?: string;
  /** The error the user gets instead of the API's opaque rejection. */
  message: string;
}

export interface N8nOperationSpec {
  /** Tool name as exposed by the MCP (snake_case ASCII per the schema). */
  name: string;
  /** Title-case label shown in n8n's Operation dropdown. */
  displayName: string;
  /**
   * What the operation is called where no resource is in view — n8n's actions panel,
   * the name a node takes on the canvas: verb and object ("Create Evidence"), which
   * n8n's own autofix then writes in sentence case. Separate from `displayName`
   * because the dropdown sits under its resource and names only the action there
   * (see `nameWithinResource` in version-view.ts), and because a multi-manager
   * product prefixes `displayName` with the manager's initials, which sentence case
   * turned into "Em assign case file relationship". Absent: `displayName` is used.
   */
  actionLabel?: string;
  /** Concise description (≤ 1 sentence) shown beneath the dropdown. */
  description: string;
  /** Properties scoped to this operation (already tagged with showForOperation=name). */
  properties: N8nProperty[];
  /**
   * Story 13.2b (FR52) tier 4: genuinely secondary parameters, rendered inside an
   * "Additional Fields" collection instead of top-level. The collection wrapper
   * itself is emitted by node.ts.hbs; this array holds its items, pre-sorted by
   * displayName (n8n's node-param-collection-type-unsorted-items lint rule).
   * Absent when every parameter of the operation stays top-level.
   */
  additionalFields?: N8nProperty[];
  /**
   * HTTP method for the REST-direct call (e.g. 'GET', 'POST').
   * Extracted from the `// Sourced from operation:` comment in the
   * source MCP's `src/tools/<tool>.ts`. 'STUB' means the tool is
   * custom/handwritten and lacks an annotation — it will throw a
   * "use self-hosted" error at runtime.
   * Story 12.2 (Epic 12): REST-direct architecture per ADR 0008.
   */
  httpMethod: string;
  /**
   * URL template for the REST call, e.g. `/case-files/{caseFileId}`.
   * Path parameters are replaced by matching input property names.
   * Empty string when httpMethod === 'STUB'.
   */
  httpUrlTemplate: string;
  /**
   * True when the URL was annotated via `// n8n-http:` comment (custom
   * tool) rather than auto-extracted from `// Sourced from operation:`.
   */
  customAnnotation?: boolean;
  /**
   * True when neither comment was found — the generated node will throw
   * a "use self-hosted" error if this operation is invoked in n8n Cloud.
   */
  isStub?: boolean;
  /**
   * Pre-rendered suffix for the Handlebars template (avoids nested
   * {{#if}} inside {{#each}} which triggers Handlebars standalone-
   * stripping quirks in v4). Either `', stub: true'` or `''`.
   */
  stubSuffix?: string;
}

/**
 * An operation the product stopped exposing, kept in the node for the node versions
 * that already had it.
 *
 * n8n saves each node of a workflow with the node version it was built on
 * (`typeVersion`), and keeps using that version after the package is updated. An
 * operation that simply disappears from the package leaves those saved nodes with an
 * operation value that no longer exists — which is what n8n's review refuses. So the
 * node declares a new version instead: the versions up to `lastVersion` keep the
 * operation, exactly as it was, and later versions do not offer it.
 *
 * Everything here is a SNAPSHOT of the last node that had the operation, taken with
 * `snapshot-retired-operations.ts` and stored in
 * `templates/n8n-adapter/retired-operations/<mcp>.json`. It cannot be rebuilt at
 * release time: the product no longer emits the tool it came from.
 */
export interface N8nRetiredOperation {
  /** Last node version (`typeVersion`) that offers the operation. */
  lastVersion: number;
  /** Product version whose node first shipped without it. Provenance only. */
  retiredIn: string;
  /** Resource it sat under. Absent for a node with a flat Operation dropdown. */
  resource?: { value: string; displayName: string };
  /** The operation as that node rendered it — its fields, method and URL. */
  operation: N8nOperationSpec;
  /** Its rows of the per-operation tables execute() reads, frozen with it. */
  optionalDefaults?: Array<{ prop: string; valueJson: string }>;
  jsonNames?: string[];
  jsonTextNames?: string[];
  basePrefix?: string;
  autoIdField?: string;
  preflightGuards?: N8nPreflightGuard[];
}

/**
 * The option a Resource or Operation dropdown preselects, fixed for the node versions
 * that were released with it.
 *
 * n8n does not store a parameter left at its default: a node saved with the preselected
 * operation carries no `operation` at all and runs whatever the package's default is
 * when it executes. Left alone, the default is the first option in alphabetical order,
 * so a new operation that sorts first changes what those saved nodes do — the EAD
 * Enterprise Suite's Evidence resource went from "Complete Large Evidence Upload"
 * (2.0.0) to "Cancel Large Evidence Upload" (2.1.0) that way.
 *
 * Stored beside the retired operations, in the `defaults` list of
 * `templates/n8n-adapter/retired-operations/<mcp>.json`.
 */
export interface N8nPinnedDefault {
  /** Which dropdown the pin is for. */
  dropdown: 'resource' | 'operation';
  /**
   * For the Operation dropdown of a resource-grouped node: the resource it belongs
   * to. Absent for the Resource dropdown, and for the one Operation dropdown of a node
   * that has no resources.
   */
  resource?: string;
  /**
   * Last node version (`typeVersion`) the pin applies to. Absent: every version no
   * nearer pin covers, including the ones the node gains later — a choice of what a
   * new node should offer first, rather than a record of what an old one did.
   */
  lastVersion?: number;
  /** The option value that stays preselected. */
  value: string;
  /**
   * The value a released node version preselected before this pin, when the pin
   * changes it. Without it the build refuses the change: moving a released default is
   * only ever done on purpose, and this is where the purpose is written down.
   */
  replaces?: string;
  /** Which release shipped it, or who decided it and why. Provenance only. */
  reason: string;
}

/**
 * A named resource group used for the n8n resource+operation two-level UI
 * pattern (e.g. Evidence → Create, Get, List). Computed in build-node-spec.ts
 * from operation name prefixes and consumed by node.ts.hbs.
 */
export interface N8nNodeResource {
  /** Title-case label shown in n8n's Resource dropdown (e.g. 'Case File'). */
  displayName: string;
  /** camelCase value used in displayOptions (e.g. 'caseFile'). */
  value: string;
  /** Operations belonging to this resource, in declaration order. */
  operations: N8nOperationSpec[];
}

/**
 * One field of n8n's own OAuth2 credential, as the README documents it. The node's
 * credential class adds none of these — n8n's oAuth2Api supplies the form — so a
 * reader of the "Credentials" section would otherwise find only `API Base URL`.
 */
export interface N8nOAuth2Field {
  /** The label n8n shows on the credential form (e.g. `Access Token URL`). */
  displayName: string;
  isSecret: boolean;
  isRequired: boolean;
  /** What the product declares about the setting behind this field. */
  description?: string;
}

export interface N8nCredentialField {
  /** Env-var name as the MCP expects it (e.g., OKTA_CLIENT_ID). */
  envName: string;
  /**
   * camelCase property name used in the n8n credential form and in execute()
   * (e.g. oktaClientId). n8n convention requires camelCase, not SCREAMING_SNAKE_CASE.
   */
  propName: string;
  /** Display name shown in n8n's credential editor. */
  displayName: string;
  /** Whether this field is a secret (renders masked, stored encrypted). */
  isSecret: boolean;
  /**
   * Whether the emitted contract declares this variable mandatory
   * (`# isRequired: true` in the MCP's .env.example). Renders `required: true` on
   * the n8n credential property. Optional member: an unset value behaves exactly
   * like `false`, so pre-existing spec literals stay valid. Never inferred from
   * `isSecret` — the two are independent in the emitted contract (FR61).
   */
  isRequired?: boolean;
  /** Optional explanation surfaced to the user creating the credential. */
  description?: string;
}

export interface N8nNodeSpec {
  /**
   * npm package name for the generated n8n node, e.g.
   * `@g-digital/n8n-nodes-ead-factory`. Derived from
   * `.distribution.yaml#npm_scope + n8n_adapter_target_name`.
   */
  packageName: string;
  /**
   * npm package name of the SOURCE MCP (e.g. `@g-digital/mcp-ead-factory`).
   * Retained for README generation and provenance; no longer bundled
   * into the n8n node (REST-direct architecture per ADR 0008).
   */
  sourceMcpPackageName: string;
  /** Version aligned with the source MCP's version (FR32). */
  version: string;
  /** TitleCase class name used for the node + credential classes. */
  className: string;
  /** Title-case node label shown in n8n's Nodes panel. */
  displayName: string;
  /** Short description shown beneath displayName. */
  description: string;
  /** kebab-case id for `.node.json#group` and search; reused as the resource value. */
  nodeName: string;
  /** camelCase n8n parameter id (`description.name`) — required by n8n. */
  paramName: string;
  /** Display label for the (single) resource. */
  resourceDisplayName: string;
  /** Operations the node exposes (one per MCP tool). */
  operations: N8nOperationSpec[];
  /**
   * Operations the product no longer exposes, still offered by the node versions that
   * had them. When present the node declares `version: [1, …, N]`, N being one past
   * the highest `lastVersion`; absent, it stays `version: 1`. Kept apart from
   * `operations` on purpose: that list is what the MCP exposes today, and the gates
   * that call the MCP per operation iterate it.
   */
  retiredOperations?: N8nRetiredOperation[];
  /**
   * Dropdown defaults fixed for the node versions that were released with them.
   * Absent: every dropdown preselects its first option.
   */
  pinnedDefaults?: N8nPinnedDefault[];
  /** Credential-class fields derived from server.json#environmentVariables. */
  credentials: N8nCredentialField[];
  /**
   * 'oauth2-client-credentials' only: the fields of n8n's OAuth2 form that the user
   * fills in, for the README. Absent for every other style, whose fields are all in
   * `credentials`.
   */
  oauth2Fields?: N8nOAuth2Field[];
  /** Credential class name (always `<className>Api`). */
  credentialClassName: string;
  /** camelCase credential id used by n8n, e.g. `eadFactoryApi`. */
  credentialParamName: string;
  /**
   * Repo URL of the MCP source — surfaced in the generated package.json's
   * homepage + repository.url so n8n consumers can find docs.
   */
  sourceRepoUrl: string;
  /**
   * The dedicated repository this node is published from — an exact copy of the MCP
   * repo's `n8n-node/` folder (see n8n-mirror.ts). When set, the package points at
   * it (`repository`, `homepage`, the credential and codex documentation links), the
   * tree carries what a repository needs at its root (licence, workflows, lint
   * configuration) and it is built with n8n's own CLI, as n8n-nodes-starter is.
   * Absent: the node is published from the MCP repo and rendered as before.
   */
  nodeRepoUrl?: string;
  /**
   * URL where users can sign up / obtain credentials for this service.
   * Extracted from the first https URL found in server.json env var descriptions.
   * Shown in the README credentials section and credential field descriptions.
   * Empty string when no URL is found.
   */
  credentialAcquisitionUrl: string;
  /**
   * Author block for the generated package.json.
   * Object format avoids the no-template-placeholders linter rule that flags
   * "Name <email>" angle-bracket syntax as an unresolved placeholder.
   */
  author: { name: string; email: string };
  /**
   * When set, the generator copies the source MCP's logo into
   * `<output>/nodes/<className>/icon.<ext>` and emits
   * `icon: 'file:icon.<ext>'` on the node's description so the n8n
   * catalogue + workflow editor render the MCP's logo instead of a
   * generic box. Set from `.distribution.yaml#logo_path` by
   * `build-node-spec.ts`; left undefined when the source MCP ships no
   * logo.
   */
  iconBundled?: boolean;
  /**
   * Destination icon filename (`icon.png` or `icon.svg`), derived from the
   * extension of `.distribution.yaml#logo_path`. n8n's verified-community review
   * asks for SVG over PNG; when generation repoints `logo_path` at an `.svg`, the
   * node ships `icon.svg` and the templates emit `file:icon.svg`. Defaults to
   * `icon.png` (back-compat) when unset. Only meaningful alongside `iconBundled`.
   */
  iconFile?: string;
  /**
   * Destination filename of the icon's dark-theme variant (`icon.dark.svg`). Set when
   * `.distribution.yaml` carries both `logo_svg_path` and `logo_svg_dark_path`; the
   * node and its credential then declare `icon: { light, dark }`, which is what n8n
   * asks for (rule `@n8n/community-nodes/icon-prefer-themed-variants`). Absent: one
   * icon for both themes, as before. Only meaningful alongside `iconBundled`.
   */
  iconDarkFile?: string;
  /**
   * Default (production) API base URL, as declared by generation in
   * `.distribution.yaml#api_base_url`. Used as the default in the credential
   * form so n8n users connecting to production don't need to fill it in.
   * Empty string when the contract declares none (`null` or absent).
   */
  defaultApiBaseUrl: string;
  /**
   * Whether the emitted contract declares `MCP_API_BASE_URL` mandatory. Renders
   * `required: true` on the template-emitted `baseUrl` credential property.
   * `MCP_API_BASE_URL` is deliberately NOT an allowlisted credential env var — the
   * base URL already has its own property — so its requiredness travels as this
   * scalar rather than as an N8nCredentialField. Optional: unset behaves as false,
   * which is what EAD Factory (`# isRequired: false`) needs to stay byte-identical.
   */
  baseUrlRequired?: boolean;
  /**
   * The AUTHORED description of `MCP_API_BASE_URL`, carried verbatim from the
   * emitted `.env.example` (FR62: the pipeline transports contract text, it does
   * not write it). The connector README used to state its own version of this
   * ("Leave blank only if you know your environment uses a different endpoint"),
   * which contradicted a contract that declares the variable required.
   *
   * `MCP_API_BASE_URL` is deliberately NOT an allowlisted credential env var, so
   * like `baseUrlRequired` its description travels as a scalar. Absent when the
   * contract declares none — the README then renders the same em dash it renders
   * for any other credential row without a description, rather than prose of ours.
   *
   * Exception (2026-11-27): user-key products get a short n8n-specific text — see
   * `userKeyBaseUrlDescription` in build-node-spec.ts for why and how narrow it is.
   */
  baseUrlDescription?: string;
  /**
   * Story 18.7 (AC6): the "Upgrading" section of the connector README,
   * taken VERBATIM from the span between `<!-- N8N_UPGRADE -->` and
   * `<!-- /N8N_UPGRADE -->` in the source repo's `.github/RELEASE_NOTES.md`.
   *
   * Authored by the operator on the bump branch, never composed here (FR62):
   * the pipeline carries the bytes, it does not write them. Optional, and
   * spread conditionally into the spec so the key is ABSENT (not `undefined`)
   * when the product ships no note — EAD Factory has none, and its published
   * README must stay byte-identical.
   */
  upgradeNotes?: string;
  /**
   * Resource groups for the n8n resource+operation two-level UI pattern.
   * When present, the template renders one resource dropdown + one operation
   * dropdown per resource (scoped via displayOptions.show.resource).
   * When absent (e.g. small nodes with < 10 operations), the flat single
   * operation dropdown is rendered instead.
   */
  resources?: N8nNodeResource[];
  /**
   * Per-operation auto-generated ID field names, used to inject the
   * generated UUID into the output under a semantic field name.
   * Computed from AUTO_ID_MAP in build-node-spec.ts for operations in the spec.
   */
  autoIdOutputFields?: Array<{ operation: string; fieldName: string }>;
  /**
   * Story 18.4 (AC4): per-operation, per-ROLE alias for the auto-generated id,
   * injected in ADDITION to `autoIdOutputFields`. Derived from the emitted
   * description of `signature_participant_create`: "the id you generated IS the
   * participantId, and it is the signatoryId if you passed role SIGNATORY or the
   * validatorId if you passed role VALIDATOR". `param` is the request field the
   * role is read from at execute() time; a value with no entry in `byValue`
   * (OBSERVER) adds nothing — the contract names no field for it.
   *
   * Optional: a required member would have to be added at every N8nNodeSpec
   * literal in tests/ (tsconfig includes tests/**\/*) for no behavioural gain.
   */
  autoIdRoleFields?: Array<{ operation: string; param: string; byValue: Record<string, string> }>;
  /**
   * Story 13.1 (FR51): per-operation default values for OPTIONAL body parameters.
   * At execute() time a value equal to its default is treated as "unset" and omitted
   * from the request. Required params (incl. path params) are excluded here, so a
   * genuinely missing required field still surfaces as an API error. Empty-string and
   * empty-object defaults are already handled by the empty-skip and are not listed.
   * `valueJson` is a JSON-stringified literal for direct emission into the node.
   */
  optionalDefaults?: Array<{
    operation: string;
    defaults: Array<{ prop: string; valueJson: string }>;
  }>;
  /**
   * Per-operation names of properties whose n8n type is 'json' (top-level and
   * Additional Fields). execute() parses a string value of these before sending it:
   * n8n's JSON editor stores the typed text as a string. Absent when no operation
   * has one.
   */
  jsonProperties?: Array<{
    operation: string;
    names: string[];
    /** Subset of `names` whose schema also accepts a plain string: typed text is sent as-is. */
    textNames: string[];
  }>;
  /**
   * Story 13.3 (FR53): per-operation API base-path prefix for MULTI-MANAGER products.
   * When set, execute() builds `${baseUrl}${prefix}${urlTemplate}` so one credential
   * (gateway root) serves every manager. Empty/absent for single-API products.
   */
  operationBasePrefix?: Array<{ operation: string; prefix: string }>;
  /**
   * Story 13.2a tier 3 (FR52): pre-flight guards. A tier-3 parameter is mandatory only in
   * a configuration the node cannot see locally — its driver lives on a DIFFERENT operation
   * (set by a previous node), so n8n's `displayOptions` cannot express it and the user only
   * learns about it through an opaque API 400. When such a field is left empty, execute()
   * fetches the server's own state once and raises an explanatory NodeOperationError.
   *
   * Costs nothing when the field is filled in: the lookup only runs for guards whose field
   * is actually empty. Guards are best-effort — a failed or unrecognised lookup never blocks
   * the request, it just falls through to the real API call.
   */
  preflightGuards?: Array<{
    operation: string;
    guards: N8nPreflightGuard[];
  }>;
  /**
   * Story 13.6 (FR56): GET query-parameter serialization style. 'flat' spreads a
   * top-level object (e.g. `filter`) into `key=val` params; 'bracket' (default when
   * absent) uses qs-style `filter[key]=val`. Set 'flat' for APIs that ignore bracketed
   * params (e.g. EAD Factory).
   */
  queryParamStyle?: 'bracket' | 'flat';
  /** True when this node has a chat_certificate_get operation that needs the
   * documentUrl secondary fetch. Used to conditionalize the special-case block
   * in node.ts.hbs (EAD-ES doesn't have chat ops; GoCertius does). */
  hasChatCertificateGet?: boolean;
  /** True when this node exposes any chat_* operation. Gates chat-specific
   * copy in README.md.hbs so nodes without chat (EAD-ES) don't advertise
   * "certified chats" capabilities they can't perform. */
  hasChat?: boolean;
  /**
   * Authentication style for the REST-direct execute() body.
   * 'user-key' → POST /user-keys/session with a long-lived User Key in the body
   *   → short-lived session JWT used as the Bearer (GoCertius / EAD Enterprise
   *   Suite; Epic 18 collapsed these products to this single flow).
   * 'okta-client-credentials' → POST OKTA_TOKEN_URL with
   *   grant_type=client_credentials → Bearer access_token.
   * 'oauth2-client-credentials' → n8n's native oAuth2Api acquires the
   *   client_credentials token (Epic 16; EAD Factory).
   * 'email-password' → POST /session with email+password → Bearer JWT. No emitted
   *   product declares MCP_AUTH_EMAIL any more, so detection never selects it.
   * Detected from server env vars: MCP_AUTH_USER_KEY → 'user-key'; else
   * MCP_SVC_TOKEN_URL → 'oauth2-client-credentials'; else OKTA_TOKEN_URL →
   * 'okta-client-credentials'; else the build fails (FR61 — no silent default).
   * Story 12.2 (Epic 12): REST-direct architecture per ADR 0008.
   */
  authStyle:
    | 'email-password'
    | 'okta-client-credentials'
    | 'oauth2-client-credentials'
    | 'user-key';
}
