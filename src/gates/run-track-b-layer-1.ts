import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import type { ErrorReport } from '../schemas/error-report.schema.js';
import type { N8nNodeSpec } from '../adapters/n8n-adapter/types.js';
import { describeDropdown, nodeVersions, readReleasedNodeFacts } from '../adapters/n8n-adapter/retired-operations.js';
import { buildNodeVersionView, dropdownDefaults, isSignInOperation } from '../adapters/n8n-adapter/version-view.js';
import {
  describeN8nScanner,
  loadN8nScanner,
  tallyLintResult,
  type N8nLintResult,
  type N8nScanner,
} from '../adapters/n8n-adapter/load-n8n-scanner.js';

// Story 5.2: Track B — Layer 1 (structural lint).
//
// Cheap, deterministic, side-effect-free pass over the generated n8n
// node tree. Asserts the codegen produced a valid n8n-community-node
// package WITHOUT installing deps or running tsc (that's Layer 2).
// Lets a broken codegen change fail fast before we ship a half-baked
// node to npm.
//
// Checks (each maps to one ErrorReport):
//   - file_layout: all expected files exist
//   - package_json: n8n loader hints, source-MCP dep pinned, valid name
//   - node_class:   right class name, INodeType impl, every spec
//                   operation in the dropdown, OPERATION_PROPERTY_NAMES
//                   table complete
//   - credentials:  right class name, ICredentialType impl, every spec
//                   credential field present
//   - readme:       every operation and credential mentioned in a table
//
// Out of scope for v1: ESLint rules from eslint-plugin-n8n-nodes-base —
// can be layered on later. The checks here cover the breakage modes our
// own codegen can actually produce.

function gateError(
  check: string,
  fields: Omit<ErrorReport, 'stage' | 'layer' | 'target' | 'check'>,
): ErrorReport {
  return { stage: 'gate', layer: 1, target: 'n8n', check, ...fields };
}

export interface TrackBLayer1CheckResult {
  name: string;
  passed: boolean;
  error?: ErrorReport;
  /**
   * What the check actually looked at, when the check scans a population whose size
   * is not fixed by the codegen (e.g. "4 source files"). Action A4 of the Epic 17
   * retrospective: a green check that inspected nothing is this project's recurring
   * defect — `official_linter` reported `passed: true` from a catch block for a year,
   * and the scanner has its own "no files found → passed" path. Where the population
   * is a hardcoded list (file_layout's required files) there is nothing to report.
   */
  inspected?: string;
}

export interface TrackBLayer1Result {
  passed: boolean;
  mcpName: string;
  checks: TrackBLayer1CheckResult[];
  errors: ErrorReport[];
  log: {
    event: 'gate.track_b_layer_1_passed' | 'gate.track_b_layer_1_failed';
    pipeline_run_id?: string;
    /**
     * How many checks ran. The official linter is skipped when a structural check
     * has already failed, so this is 7 on a structural failure and 8 otherwise —
     * previously indistinguishable from a green run in the log.
     */
    checks_run: number;
    /** Per-check evidence, for the checks that scan a variable population. */
    inspected?: Record<string, string>;
  };
}

export interface RunTrackBLayer1Options {
  /** MCP id (kebab-case). */
  mcpName: string;
  /** Absolute path to the generated n8n node tree. */
  nodeDir: string;
  /** The N8nNodeSpec the codegen consumed — used as the truth source for the lint. */
  spec: N8nNodeSpec;
  pipelineRunId?: string;
  /**
   * When true, skip the @n8n/scan-community-package ESLint gate.
   * Useful in unit tests that don't want the import overhead.
   * Story 12.3 (Epic 12).
   */
  skipLinter?: boolean;
  /** n8n's scanner. Injected by tests; the gate loads the installed one. */
  loadScanner?: () => Promise<N8nScanner>;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function checkFileLayout(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const expected = [
    'package.json',
    'tsconfig.json',
    'README.md',
    'index.ts',
    path.posix.join('nodes', spec.className, `${spec.className}.node.ts`),
    path.posix.join('credentials', `${spec.credentialClassName}.credentials.ts`),
    // A node published from its own repository (n8n review 2026-12-03) is laid out
    // like n8n-nodes-starter: licence at the root, n8n's lint configuration, and the
    // workflow that publishes it. Without the last one the mirror cannot publish.
    ...(spec.nodeRepoUrl
      ? ['LICENSE', 'eslint.config.mjs', '.gitignore', '.github/workflows/ci.yml', '.github/workflows/publish.yml']
      : []),
  ];
  const missing: string[] = [];
  for (const rel of expected) {
    // eslint-disable-next-line no-await-in-loop
    const present = await fileExists(path.join(nodeDir, rel));
    if (!present) missing.push(rel);
  }
  if (missing.length === 0) return { name: 'file_layout', passed: true };
  return {
    name: 'file_layout',
    passed: false,
    error: gateError('file_layout', {
      observation: `Generated n8n node tree is missing required files: ${missing.join(', ')}.`,
      cause: 'The codegen pass did not write one or more expected files — likely a template error or partial write.',
      action: 'Re-run the n8n adapter generator and inspect for write failures; rebuild from a clean output dir.',
    }),
  };
}

async function readJson<T = unknown>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

interface PackageJsonShape {
  name?: string;
  version?: string;
  repository?: { url?: string; directory?: string };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  n8n?: {
    n8nNodesApiVersion?: number;
    nodes?: string[];
    credentials?: string[];
  };
}

// Reads the adapter-build summary `run-adapter-build.ts` drops next to
// the tree. Returns null when absent (older builds, tests) so the
// caller falls back to "expect the registry-pinned form".
async function readAdapterBuildSummary(
  nodeDir: string,
): Promise<{ dry_run?: boolean; source_substituted?: boolean } | null> {
  const summaryPath = path.join(nodeDir, '.adapter-build.json');
  try {
    return await readJson<{ dry_run?: boolean; source_substituted?: boolean }>(summaryPath);
  } catch {
    return null;
  }
}

async function checkPackageJson(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const pkgPath = path.join(nodeDir, 'package.json');
  let pkg: PackageJsonShape;
  try {
    pkg = await readJson<PackageJsonShape>(pkgPath);
  } catch (err) {
    return {
      name: 'package_json',
      passed: false,
      error: gateError('package_json', {
        observation: `package.json failed to parse: ${(err as Error).message}`,
        cause: 'The generated package.json is missing or malformed.',
        action: 'Inspect templates/n8n-adapter/package.json.hbs and the codegen output for syntax errors.',
        source_path: 'package.json',
      }),
    };
  }

  // `run-adapter-build.ts` rewrites the source-MCP dep to a local
  // `file:./<tarball>.tgz` URL whenever it runs in dry_run mode (so
  // Layer 2/3/publish-n8n can install without the source MCP being
  // live on the registry). Layer 1 has to recognise that legitimate
  // form; otherwise it would flag the dry-run path as drift. Source
  // of truth: .adapter-build.json#source_substituted, written by
  // run-adapter-build.ts.
  const buildSummary = await readAdapterBuildSummary(nodeDir);
  const substitutedSourceDepExpected = buildSummary?.dry_run === true && buildSummary?.source_substituted === true;

  const issues: string[] = [];
  if (pkg.name !== spec.packageName) {
    issues.push(`name='${pkg.name}' expected '${spec.packageName}'`);
  }
  if (pkg.version !== spec.version) {
    issues.push(`version='${pkg.version}' expected '${spec.version}'`);
  }
  if (pkg.n8n?.n8nNodesApiVersion !== 1) {
    issues.push("n8n.n8nNodesApiVersion must be 1");
  }
  const expectedNodePath = `dist/nodes/${spec.className}/${spec.className}.node.js`;
  if (!pkg.n8n?.nodes?.includes(expectedNodePath)) {
    issues.push(`n8n.nodes must include '${expectedNodePath}'`);
  }
  const expectedCredPath = `dist/credentials/${spec.credentialClassName}.credentials.js`;
  if (!pkg.n8n?.credentials?.includes(expectedCredPath)) {
    issues.push(`n8n.credentials must include '${expectedCredPath}'`);
  }
  // n8n Verified Community Node requirement: zero runtime dependencies.
  // @modelcontextprotocol/sdk and the source MCP are bundled by tsup
  // into dist/; they belong in devDependencies, not dependencies.
  const runtimeDepKeys = Object.keys(pkg.dependencies ?? {});
  if (runtimeDepKeys.length > 0) {
    issues.push(
      `dependencies must be empty (n8n Verified requires zero runtime deps); found: ${runtimeDepKeys.join(', ')}`,
    );
  }
  // Story 12.2 (Epic 12): REST-direct architecture — source MCP and SDK are
  // no longer bundled by tsup and must NOT be in devDependencies.
  // The gate now rejects them to prevent accidental re-introduction.
  if (pkg.devDependencies?.[spec.sourceMcpPackageName]) {
    issues.push(
      `devDependencies must NOT include '${spec.sourceMcpPackageName}' (REST-direct architecture: the source MCP is not bundled — remove from devDependencies).`,
    );
  }
  if (pkg.devDependencies?.['@modelcontextprotocol/sdk']) {
    issues.push(
      "devDependencies must NOT include '@modelcontextprotocol/sdk' (REST-direct architecture: SDK is not bundled — remove from devDependencies).",
    );
  }
  if (!pkg.peerDependencies?.['n8n-workflow']) {
    issues.push("peerDependencies must include 'n8n-workflow'");
  }
  if (spec.nodeRepoUrl) {
    // npm refuses a provenance publish whose `repository.url` is not the repository
    // doing the publishing, and n8n reads the source from that repository — so a
    // package still pointing at the MCP repo would fail at the last step, or pass and
    // send the reviewer to the wrong place.
    if (pkg.repository?.url !== spec.nodeRepoUrl) {
      issues.push(`repository.url must be the node's own repository '${spec.nodeRepoUrl}', got '${String(pkg.repository?.url)}'`);
    }
    if (pkg.repository?.directory !== undefined) {
      issues.push("repository.directory must be absent: the node is at the root of its own repository");
    }
    if (pkg.scripts?.build !== 'n8n-node build' || pkg.scripts?.lint !== 'n8n-node lint') {
      issues.push("scripts.build and scripts.lint must be n8n's CLI ('n8n-node build' / 'n8n-node lint'), as in n8n-nodes-starter");
    }
    if (!pkg.devDependencies?.['@n8n/node-cli']) {
      issues.push("devDependencies must include '@n8n/node-cli' (n8n requires it for nodes submitted for verification)");
    }
  }
  // peerDependencies.n8n-workflow must be '*' (n8n scan-community-package requirement)
  if (pkg.peerDependencies?.['n8n-workflow'] && pkg.peerDependencies['n8n-workflow'] !== '*') {
    issues.push(`peerDependencies['n8n-workflow'] must be '*', got '${pkg.peerDependencies['n8n-workflow']}'`);
  }

  if (issues.length === 0) return { name: 'package_json', passed: true };
  return {
    name: 'package_json',
    passed: false,
    error: gateError('package_json', {
      observation: `package.json structural lint failed: ${issues.join('; ')}.`,
      cause: 'The codegen produced a package.json that does not satisfy the n8n community-node contract or the pipeline pinning rules.',
      action: 'Update templates/n8n-adapter/package.json.hbs (or the spec builder) so each listed field matches the spec.',
      source_path: 'package.json',
    }),
  };
}

async function checkNodeClass(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const filePath = path.join(nodeDir, 'nodes', spec.className, `${spec.className}.node.ts`);
  let src: string;
  try {
    src = await fs.readFile(filePath, 'utf8');
  } catch {
    return {
      name: 'node_class',
      passed: false,
      error: gateError('node_class', {
        observation: `Node class file is missing at ${path.relative(nodeDir, filePath)}.`,
        cause: 'The codegen pass did not write the node class.',
        action: 'Re-run the n8n adapter generator and inspect for write failures.',
        source_path: path.relative(nodeDir, filePath),
      }),
    };
  }

  const issues: string[] = [];
  if (!src.includes(`export class ${spec.className} implements INodeType`)) {
    issues.push(`missing 'export class ${spec.className} implements INodeType'`);
  }
  if (!src.includes(`name: '${spec.paramName}'`)) {
    issues.push(`description.name must be '${spec.paramName}'`);
  }
  // `testedBy: '<method>'` trails the pair when the auth style needs a programmatic
  // credential test (user-key), so match the prefix rather than the whole literal.
  if (!new RegExp(`credentials: \\[\\{ name: '${spec.credentialParamName}', required: true(,|\\s*\\})`).test(src)) {
    issues.push(`description.credentials must reference '${spec.credentialParamName}'`);
  }
  // Story 5.8: require the AI-Tool flag so n8n's CLI generates a virtual
  // tool sibling at startup. Without it the node is invisible to AI
  // Agent nodes — the very regression we want this lint to catch if the
  // template ever drifts.
  if (!src.includes('usableAsTool: true')) {
    issues.push('description must include `usableAsTool: true` (Story 5.8 — needed so n8n AI Agent can consume the node)');
  }
  // Every operation must appear in the dropdown AND in OPERATION_PROPERTY_NAMES.
  for (const op of spec.operations) {
    if (!src.includes(`value: '${op.name}'`)) {
      issues.push(`Operation dropdown is missing value '${op.name}'`);
    }
    if (!src.includes(`'${op.name}':`)) {
      issues.push(`OPERATION_PROPERTY_NAMES is missing entry for '${op.name}'`);
    }
  }
  // Node versions (n8n review 2026-12-01). A product that retired an operation must
  // declare the extra node version, and the node versions that had the operation must
  // still offer and run it — otherwise workflows saved on them break on update.
  const declaredVersions = nodeVersions(spec.retiredOperations);
  const versionLiteral = declaredVersions.length === 1 ? '1' : `[${declaredVersions.join(', ')}]`;
  if (!src.includes(`\n    version: ${versionLiteral},\n`)) {
    issues.push(`description.version must be ${versionLiteral}`);
  }
  if (declaredVersions.length > 1 && !src.includes(`defaultVersion: ${declaredVersions[declaredVersions.length - 1]},`)) {
    issues.push(`description.defaultVersion must be ${declaredVersions[declaredVersions.length - 1]} (new nodes get the latest version)`);
  }
  for (const retired of spec.retiredOperations ?? []) {
    const name = retired.operation.name;
    const kept = declaredVersions.filter((v) => v <= retired.lastVersion).join(', ');
    // One block per Operation dropdown: its head (up to `options: [`) carries the
    // dropdown's own displayOptions, and its option list ends at the dropdown's default.
    const dropdowns = src
      .split("name: 'operation',")
      .slice(1)
      .map((block) => ({ head: block.split('options: [')[0]!, options: block.split("\n        default: '")[0]! }))
      .filter((d) => d.options.includes(`value: '${name}'`));
    if (dropdowns.length === 0) {
      issues.push(`Retired operation '${name}' is missing from the Operation dropdown of node version(s) ${kept}`);
    } else if (!dropdowns.every((d) => d.head.includes(`'@version': [${kept}]`))) {
      issues.push(`Retired operation '${name}' is offered outside node version(s) ${kept}`);
    }
    if (!src.includes(`  '${name}': { method: '${retired.operation.httpMethod}'`)) {
      issues.push(`OPERATION_META is missing retired operation '${name}' — node version(s) ${kept} could not run it`);
    }
    for (const field of retired.operation.properties) {
      if (!src.includes(`show: { '@version': [${kept}], operation: ['${name}'] }`)) {
        issues.push(`Field '${field.name}' of retired operation '${name}' is not scoped to node version(s) ${kept}`);
        break;
      }
    }
  }

  // An operation whose endpoint is the node's own sign-in must be answered with the
  // session the node already holds. Sent as the REST call its row describes it carries
  // no key and the API answers 401 — what "Login Session" did from the release that
  // added it until 2026-12, with every check here green.
  const signIns = [...spec.operations, ...(spec.retiredOperations ?? []).map((r) => r.operation)].filter((op) =>
    isSignInOperation(spec.authStyle, op),
  );
  for (const op of signIns) {
    const row = `  '${op.name}': { method: '${op.httpMethod}', urlTemplate: ${JSON.stringify(op.httpUrlTemplate)}, signIn: true }`;
    if (!src.includes(row)) {
      issues.push(
        `Operation '${op.name}' is the node's own sign-in (${op.httpMethod} ${op.httpUrlTemplate}) and is not marked signIn in OPERATION_META — it would be sent without the key and answer 401`,
      );
    }
  }
  if (signIns.length > 0 && !src.includes('\n        if (meta.signIn) {\n')) {
    issues.push('execute() does not answer the sign-in operation (no `if (meta.signIn)` branch) — it would be sent as a REST call');
  }

  // What each dropdown preselects is part of what a saved node runs (n8n does not store
  // a parameter left at its default), so the rendered node must preselect exactly what
  // the spec says — the first option, or the one the registry pins for that version.
  const rendered = readReleasedNodeFacts(src);
  if (!rendered) {
    issues.push('the Resource and Operation dropdowns could not be read back, so their defaults cannot be checked');
  } else {
    for (const expected of dropdownDefaults(buildNodeVersionView(spec))) {
      const found = rendered.defaults.find(
        (d) =>
          d.dropdown === expected.dropdown &&
          d.resource === expected.resource &&
          (d.versions ?? declaredVersions).join(',') === expected.versions.join(','),
      );
      const where = `${describeDropdown(expected)} (node version${expected.versions.length === 1 ? '' : 's'} ${expected.versions.join(', ')})`;
      if (!found) {
        issues.push(`${where} is missing`);
      } else if (found.value !== expected.value) {
        issues.push(`${where} must preselect '${expected.value}', found '${found.value}'`);
      }
    }
  }

  if (issues.length === 0) return { name: 'node_class', passed: true };
  return {
    name: 'node_class',
    passed: false,
    error: gateError('node_class', {
      observation: `Node class structural lint failed: ${issues.join('; ')}.`,
      cause: 'The generated <ClassName>.node.ts does not match the spec it was built from — codegen template likely drifted.',
      action: 'Diff templates/n8n-adapter/node.ts.hbs against the spec contract; ensure every operation in spec.operations is emitted in both the Operation dropdown and the OPERATION_PROPERTY_NAMES table.',
      source_path: path.relative(nodeDir, filePath),
    }),
  };
}

async function checkCredentialsClass(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { mcpName, nodeDir, spec } = opts;
  const filePath = path.join(nodeDir, 'credentials', `${spec.credentialClassName}.credentials.ts`);
  let src: string;
  try {
    src = await fs.readFile(filePath, 'utf8');
  } catch {
    return {
      name: 'credentials',
      passed: false,
      error: gateError('credentials', {
        observation: `Credentials class file is missing at ${path.relative(nodeDir, filePath)}.`,
        cause: 'The codegen pass did not write the credentials class.',
        action: 'Re-run the n8n adapter generator and inspect for write failures.',
        source_path: path.relative(nodeDir, filePath),
      }),
    };
  }

  const issues: string[] = [];
  if (!src.includes(`export class ${spec.credentialClassName} implements ICredentialType`)) {
    issues.push(`missing 'export class ${spec.credentialClassName} implements ICredentialType'`);
  }
  if (!src.includes(`name = '${spec.credentialParamName}'`)) {
    issues.push(`credential.name must be '${spec.credentialParamName}'`);
  }
  // The emitted property set must EQUAL the contract, in both directions. Expected:
  // `baseUrl` (the REST gateway root — emitted unconditionally by the template, never
  // an env var, so it is a member for every auth style) plus, for oauth2, the hidden
  // pair n8n's oAuth2Api base type is configured with; otherwise exactly what the spec
  // declares. `spec.credentials` IS allowlist ∩ declared (buildCredentials in
  // build-node-spec.ts), so this compares the artefact against the contract — never
  // the pipeline against a second copy of its own allowlist.
  const emitted = new Set(credentialPropNames(src));
  const expected = new Set<string>(
    spec.authStyle === 'oauth2-client-credentials'
      ? ['baseUrl', ...OAUTH2_HIDDEN_CRED_PROPS]
      : ['baseUrl', ...spec.credentials.map((c) => c.propName)],
  );

  // FR59/FR61 — fail closed on a credential nobody can authenticate with. Exempt:
  // `oauth2-client-credentials` legitimately emits no per-property authentication
  // field, because n8n's oAuth2Api base type supplies Client ID / Client Secret /
  // Access Token URL / Scope (buildCredentials returns [] for that style by design).
  // For every other style, a form whose only property is the API base URL is not a
  // credential — and before Epic 18 it scored 8/8, because the per-field loop below
  // is vacuous on an empty spec.credentials.
  if (spec.authStyle !== 'oauth2-client-credentials' && [...emitted].every((p) => p === 'baseUrl')) {
    issues.push(
      `the '${mcpName}' credential offers no way to authenticate: authStyle '${spec.authStyle}' ` +
      `emitted only [${[...emitted].join(', ')}] ('baseUrl' is the API root, not a credential). ` +
      `The auth-style allowlist intersected the variables the descriptor declares to the EMPTY SET`,
    );
  }

  for (const cred of spec.credentials) {
    // Check by propName (camelCase n8n field name) — env-var style names (envName)
    // are intentionally renamed to camelCase per n8n UX guidelines. Reported one by
    // one, by env var: a bare "sets differ" would make a partial-regeneration failure
    // far harder to read than naming the variable the operator can grep for.
    if (!emitted.has(cred.propName)) {
      issues.push(`credential property is missing for env var '${cred.envName}' (expected propName '${cred.propName}')`);
    }
  }

  // The other half of the equality: a property the contract no longer declares. The
  // n8n_ux_compliance backstop is a SUPERSET test and structurally cannot see this —
  // a stale `oktaTokenUrl` on a user-key credential is globally allowlisted and
  // locally wrong.
  const unexpected = [...emitted].filter((p) => !expected.has(p));
  if (unexpected.length > 0) {
    issues.push(
      `credential exposes ${unexpected.length} propert${unexpected.length === 1 ? 'y' : 'ies'} ` +
      `the contract does not declare: ${unexpected.join(', ')}. Expected exactly ` +
      `[${[...expected].join(', ')}]`,
    );
  }

  // FR61 (Story 18.1) — requiredness is CONTRACT TEXT, not decoration. The emitted
  // .env.example declares each variable required or optional; the pipeline carries
  // that across as `N8nCredentialField.isRequired` / `N8nNodeSpec.baseUrlRequired`
  // and the template renders it as `required: true`. Nothing verified the marker
  // survived, so dropping `{{#if this.isRequired}}` from credentials.ts.hbs emitted a
  // form that no longer expresses requiredness and still scored 8/8 (review F13).
  // Checked in BOTH directions: a marker the contract does not declare makes the form
  // stricter than the product (EAD Factory declares MCP_API_BASE_URL optional).
  const emittedRequired = requiredCredentialProps(src);
  if (emittedRequired === null) {
    issues.push(
      "could not locate the `properties: INodeProperties[] = [` array, so no `required: true` " +
      'marker could be verified against the contract',
    );
  } else {
    // `baseUrl` is not an N8nCredentialField (it is emitted by the template, not by
    // the env-var allowlist), so its requiredness travels as a scalar — see
    // N8nNodeSpec.baseUrlRequired.
    const contractRequired: Array<{ propName: string; label: string; required: boolean }> = [
      { propName: 'baseUrl', label: 'MCP_API_BASE_URL', required: spec.baseUrlRequired === true },
      ...spec.credentials.map((c) => ({
        propName: c.propName,
        label: c.envName,
        required: c.isRequired === true,
      })),
    ];
    for (const { propName, label, required } of contractRequired) {
      // A property that is missing outright is already reported above; do not
      // report the same regression twice under a second heading.
      if (!emitted.has(propName)) continue;
      const marked = emittedRequired.has(propName);
      if (required && !marked) {
        issues.push(
          `credential property '${propName}' is missing 'required: true' although the emitted ` +
          `contract declares '${label}' required`,
        );
      } else if (!required && marked) {
        issues.push(
          `credential property '${propName}' is marked 'required: true' although the emitted ` +
          `contract declares '${label}' optional`,
        );
      }
    }
  }

  if (issues.length === 0) {
    return {
      name: 'credentials',
      passed: true,
      // Action A4 (Epic 17 retro): this check scans a population the codegen does not
      // fix, and "0 properties checked" was indistinguishable from success. Counted
      // from the EMITTED file — counting spec.credentials.length would reintroduce
      // exactly the defect Story 18.2 closes.
      inspected: `${emitted.size} credential propert${emitted.size === 1 ? 'y' : 'ies'}`,
    };
  }
  return {
    name: 'credentials',
    passed: false,
    error: gateError('credentials', {
      observation: `Credentials class structural lint failed: ${issues.join('; ')}.`,
      cause: 'The emitted credentials class does not match the contract it was built from: it is missing an env-var field the source MCP declares, it carries a field the contract no longer declares, or it offers no authentication field at all.',
      action: 'Compare the emitted property set against spec.credentials in the .spec.json this gate was handed. An EMPTY intersection is a DESCRIPTOR problem, not a template one — check detectAuthStyle in build-node-spec.ts against the MCP .env.example (the detected auth style must match the variables the descriptor declares). A single missing or stale field is a codegen problem — diff templates/n8n-adapter/credentials.ts.hbs against spec.credentials.',
      source_path: path.relative(nodeDir, filePath),
    }),
  };
}

async function checkReadme(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const filePath = path.join(nodeDir, 'README.md');
  let src: string;
  try {
    src = await fs.readFile(filePath, 'utf8');
  } catch {
    return {
      name: 'readme',
      passed: false,
      error: gateError('readme', {
        observation: 'README.md is missing.',
        cause: 'The codegen pass did not write the README.',
        action: 'Re-run the n8n adapter generator.',
        source_path: 'README.md',
      }),
    };
  }
  const missing: string[] = [];
  for (const op of spec.operations) {
    if (!src.includes('`' + op.name + '`')) {
      missing.push(`operation '${op.name}'`);
    }
  }
  for (const cred of spec.credentials) {
    // A node with its own repository documents its credential by the field names
    // n8n shows ("User Key"), not by the server's environment variables.
    const shown = spec.nodeRepoUrl ? cred.displayName : cred.envName;
    if (!src.includes('`' + shown + '`')) {
      missing.push(`credential '${shown}'`);
    }
  }
  if (missing.length === 0) return { name: 'readme', passed: true };
  return {
    name: 'readme',
    passed: false,
    error: gateError('readme', {
      observation: `README.md does not mention: ${missing.join(', ')}.`,
      cause: 'The README template was generated against a different spec than the node + credentials classes — a partial regeneration likely.',
      action: 'Re-run the n8n adapter generator with clean=true (the default) so README.md is overwritten alongside the other files.',
      source_path: 'README.md',
    }),
  };
}

// Story 11.4 (Epic 11): language regression-guard.
//
// n8n's Verified Community Node program requires English-only content in all
// UI-visible strings. Our pre-audit (2026-05-27) found zero Spanish content in
// the 3 published packages, but a future upstream API update or generator change
// could silently re-introduce Spanish-origin strings. This check catches the
// regression at Track B Layer 1 (gate time, ~1s) before an OIDC-attested
// package reaches npm and then n8n's verified review queue.
//
// Checks:
//   - package.json#description: no Spanish accentuated chars, no known Spanish keywords
//   - package.json#keywords: same (catches drift from "digital-trust" → "evidencia")
//   - README.md first paragraph (lines 1-5): no Spanish content
//   - spec.operations[].description: each operation description
//   - spec.credentials[].description: each credential description
//
// The regex covers: (1) Spanish-only chars [áéíóúñÁÉÍÓÚÑ¿¡], (2) high-signal
// Spanish keywords that would never appear in legitimate English MCP tool
// descriptions (evidencia, expediente, firma/firmante, notificación,
// notificacion, expediente). The keyword list is intentionally short to avoid
// false positives on English words that superficially overlap.

const SPANISH_CHAR_RE = /[áéíóúñÁÉÍÓÚÑ¿¡]/;
const SPANISH_KEYWORD_RE =
  /\b(evidencia|expediente|firmante|firmamos|firma\b|notificación|notificacion|dossier de)\b/i;

function hasSpanish(s: string): boolean {
  return SPANISH_CHAR_RE.test(s) || SPANISH_KEYWORD_RE.test(s);
}

async function checkLanguage(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const violations: string[] = [];

  // Check package.json description + keywords
  try {
    const pkgRaw = await fs.readFile(path.join(nodeDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { description?: string; keywords?: string[] };
    if (pkg.description && hasSpanish(pkg.description)) {
      violations.push(`package.json#description: "${pkg.description.slice(0, 80)}"`);
    }
    for (const kw of pkg.keywords ?? []) {
      if (hasSpanish(kw)) violations.push(`package.json#keywords: "${kw}"`);
    }
  } catch { /* file issues caught by checkFileLayout */ }

  // Check README.md first paragraph (first 5 non-empty lines)
  try {
    const readme = await fs.readFile(path.join(nodeDir, 'README.md'), 'utf8');
    const firstLines = readme.split('\n').filter((l) => l.trim().length > 0).slice(0, 5).join(' ');
    if (hasSpanish(firstLines)) {
      violations.push(`README.md first paragraph: "${firstLines.slice(0, 120)}"`);
    }
  } catch { /* README absence caught by checkReadme */ }

  // Check operation descriptions
  for (const op of spec.operations) {
    if (op.description && hasSpanish(op.description)) {
      violations.push(`operation '${op.name}' description: "${op.description.slice(0, 80)}"`);
    }
  }

  // Check credential descriptions
  for (const cred of spec.credentials) {
    if (cred.description && hasSpanish(cred.description)) {
      violations.push(`credential '${cred.envName}' description: "${cred.description.slice(0, 80)}"`);
    }
  }

  if (violations.length === 0)
    return {
      name: 'language',
      passed: true,
      inspected: `${opts.spec.operations.length} operation${opts.spec.operations.length === 1 ? '' : 's'}`,
    };
  return {
    name: 'language',
    passed: false,
    error: gateError('language', {
      observation: `Spanish-language content detected in generated n8n adapter (${violations.length} violation(s)): ${violations.slice(0, 3).join('; ')}${violations.length > 3 ? ` (+ ${violations.length - 3} more)` : ''}.`,
      cause: 'n8n Verified Community Node program requires English-only content. A Spanish-origin tool description or keyword likely came from the upstream MCP source or the @suite/generator template.',
      action: 'Fix the Spanish strings at their source-of-truth (source MCP repo or @suite/generator template), NOT here. Then re-publish the source MCP and re-run the pipeline.',
    }),
  };
}

// Story 12.3 (Epic 12): official n8n linter gate. Story 15.1 (Epic 15): fail-closed.
//
// Runs `@n8n/scan-community-package` against the GENERATED adapter tree
// (before compilation — the ESLint rules operate on TypeScript source,
// not compiled JS). Placed after all structural checks so structural
// failures short-circuit before the slower ESLint run.
//
// FR59 — THIS GATE FAILS CLOSED. It used to `catch` an import failure and return
// `passed: true` "because the package isn't installed in this environment". The
// package was never a dependency, so the import ALWAYS threw and the gate ALWAYS
// reported green: FR28 ("the generated node passes the official n8n linter") went
// unverified across every release while every release report said the check passed.
// The n8n Creator Portal found 132 violations we had reported as clean. A gate that
// approves what it did not run is worse than no gate — it manufactures confidence.
// So: if the scanner cannot be loaded or cannot run, that IS a gate failure.
//
// The scanner has its own fail-open (`filesToLint.length === 0 → passed: true`), so
// a wrong nodeDir would score green. That case is detected and failed explicitly.
//
// `skipLinter` remains for unit tests that don't want the ESLint overhead. It is
// never set by the pipeline — grep before you reuse it.
//
// Deviations live ONLY here, named, with a reason. Anything not on this list blocks.
// It is empty, and that is its normal state. The last entry —
// `@n8n/community-nodes/icon-prefer-themed-variants` — was here "until the themed pair
// is wired end to end"; the node now declares `{ light, dark }` when the product ships
// both logos, so the rule has nothing left to say and no reason to be excused.
const LINTER_RULE_ALLOWLIST: ReadonlyMap<string, string> = new Map<string, string>([]);

// `n8n-nodes-base/node-class-description-icon-not-svg` used to be allowlisted here,
// on the grounds that we shipped PNG and had no SVG artwork. Both halves stopped
// being true on 2026-07-22: every product now ships `icon.svg` (Epic 17 / P3). An
// allowlist entry no longer needed is not harmless — it would let a silent
// regression back to PNG through the gate, which is exactly what the n8n reviewers
// rejected gocertius and ead-enterprise-suite for.

/**
 * Count the files the scanner will lint: `package.json` plus the shippable sources
 * under nodes/ and credentials/. Deliberately a walk rather than a glob dependency —
 * it mirrors SOURCE_FILE_PATTERNS closely enough to answer one question, "is there
 * anything here at all", and it is the number reported as the check's evidence.
 */
async function countScannableSources(nodeDir: string): Promise<number> {
  let count = 0;
  try {
    await fs.access(path.join(nodeDir, 'package.json'));
    count += 1;
  } catch {
    // Absent package.json is file_layout's finding to report, not this counter's.
  }
  for (const sub of ['nodes', 'credentials']) {
    const root = path.join(nodeDir, sub);
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(js|ts|json)$/.test(entry.name)) count += 1;
      }
    }
  }
  return count;
}

async function checkOfficialLinter(
  opts: RunTrackBLayer1Options,
): Promise<TrackBLayer1CheckResult> {
  if (opts.skipLinter) return { name: 'official_linter', passed: true };

  // Positive evidence BEFORE delegating: the scanner's own contract is to return
  // `passed: true` when its glob matches nothing, so an empty or wrongly-addressed
  // tree scores clean. Counting first means the count is available as evidence on the
  // pass paths below, and that a zero names the number rather than relying on the
  // scanner's message string, which changes between versions.
  //
  // Reachability, stated honestly: runTrackBLayer1 short-circuits this check when any
  // structural check has already failed, and file_layout requires the very files this
  // counter counts — so a zero here is unreachable through the gate today. It is a
  // guard for direct callers (and for a future reordering), not a live path. The
  // `checks_run` field on the result is what surfaces the short-circuit itself.
  const scannableCount = await countScannableSources(opts.nodeDir);
  if (scannableCount === 0) {
    return {
      name: 'official_linter',
      passed: false,
      inspected: '0 source files',
      error: gateError('official_linter', {
        observation: `No lintable source files under ${opts.nodeDir} (looked for package.json + nodes/ + credentials/).`,
        cause: 'The gate was pointed at a directory the adapter build never populated, or the build produced nothing. Handing this to the scanner would score it clean without reading a file.',
        action: 'Check that the adapter build wrote nodes/ and credentials/ under the node dir before the gate ran.',
      }),
    };
  }

  // Lint exactly the file set the n8n reviewers lint. Their scan resolves the
  // published package, follows its attestations back to the source repo, and lints
  // it with SOURCE_FILE_PATTERNS — package.json plus nodes/ and credentials/. The
  // scanner's DEFAULT pattern is broader than that and flags build tooling they never
  // see, so using the default would block us on findings that cannot get us
  // rejected. Mirror the reviewers instead. `loadN8nScanner` hands back their
  // patterns at every scanner version, and knows where each version keeps its code.
  let scanner: N8nScanner;
  try {
    scanner = await (opts.loadScanner ?? loadN8nScanner)();
  } catch (err) {
    return {
      name: 'official_linter',
      passed: false,
      error: gateError('official_linter', {
        observation: `Could not load @n8n/scan-community-package: ${(err as Error).message}`,
        cause: 'The official n8n linter is not installed, or it changed shape in a version this pipeline does not know, so the node could not be checked against the rules the n8n Creator Portal reviews against. This gate does not pass checks it cannot run.',
        action: 'Install the pipeline dependencies (`pnpm install`). @n8n/scan-community-package is a declared dependency — if it is missing, the install is incomplete or the dependency was dropped. If it is installed, its layout changed: teach src/adapters/n8n-adapter/load-n8n-scanner.ts the new entry point.',
      }),
    };
  }
  // Said on every path from here on: a green check names the rules it ran, so "the
  // gate passed" can never again mean "it passed rules n8n retired months ago".
  const lintedWith = describeN8nScanner(scanner);
  const inspected = `${scannableCount} source file${scannableCount === 1 ? '' : 's'}, ${lintedWith}`;

  let result: N8nLintResult;
  // The scanner hands the dir to ESLint as its `cwd`, which rejects a relative
  // path outright ("'cwd' must be an absolute path"). The pipeline invokes this gate
  // with a repo-relative nodeDir, so resolve before calling — every local run used an
  // absolute path and never hit it.
  const absNodeDir = path.resolve(opts.nodeDir);
  try {
    result = await scanner.lintDirectory(absNodeDir, scanner.sourceFilePatterns);
  } catch (err) {
    return {
      name: 'official_linter',
      passed: false,
      error: gateError('official_linter', {
        observation: `@n8n/scan-community-package ${scanner.version} threw an unexpected error: ${(err as Error).message}`,
        cause: 'The linter itself failed, likely a dependency or package-format issue.',
        action: 'Run @n8n/scan-community-package manually against the generated dir to diagnose.',
      }),
    };
  }

  // The scanner returns passed:true when its glob matched nothing. That is a
  // misconfiguration (wrong dir / empty tree), not a clean node.
  if (result.message === 'No files found to analyze') {
    return {
      name: 'official_linter',
      passed: false,
      error: gateError('official_linter', {
        observation: `@n8n/scan-community-package found no files to analyze in ${opts.nodeDir}.`,
        cause: 'The linter scored the node clean without reading a single file — its own fail-open path. The generated tree is empty or the gate was pointed at the wrong directory.',
        action: 'Check that the adapter build produced nodes/ and credentials/ under the node dir before the gate ran.',
      }),
    };
  }

  if (result.passed) return { name: 'official_linter', passed: true, inspected };

  // From here on the scanner said NO. Only `error` blocks — the scanner itself fails on
  // errorCount alone, so treating warnings as blocking would make this gate stricter
  // than the review it is meant to predict.
  const details = result.details ?? '';
  const tally = tallyLintResult(result);
  if (tally.errors.length === 0) {
    // A failed scan with no error to show for it: the scanner caught its own crash
    // (it reports that as a failed pass, `incomplete`), or it changed how it reports.
    // This used to fall through to "nothing blocking → pass". It is the opposite: the
    // node was not shown to be clean.
    return {
      name: 'official_linter',
      passed: false,
      inspected,
      error: gateError('official_linter', {
        observation: `@n8n/scan-community-package ${scanner.version} reported a failed scan without a single error this gate can read. It said: ${result.message ?? '(nothing)'}${details ? `\n\n${details.slice(0, 2000)}` : ''}`,
        cause: 'The scanner could not finish the analysis, or it reports its findings in a form this pipeline does not know. Either way the node was not checked, and this gate does not pass what it could not check.',
        action: `Run it by hand to see the failure: npx @n8n/scan-community-package@${scanner.version} ${absNodeDir}. If its output changed shape, teach tallyLintResult in src/adapters/n8n-adapter/load-n8n-scanner.ts to read it.`,
      }),
    };
  }
  const blocking = tally.errors.filter((id) => !LINTER_RULE_ALLOWLIST.has(id));
  if (blocking.length === 0) {
    // Every error is an accepted deviation — pass, but say what was tolerated rather
    // than swallowing it silently.
    const tolerated = [...new Set([...tally.errors, ...tally.warnings])];
    process.stderr.write(
      `[official_linter] Passing with accepted deviations: ${tolerated.join(', ')}\n`,
    );
    return { name: 'official_linter', passed: true, inspected };
  }

  const counts = new Map<string, number>();
  for (const id of blocking) counts.set(id, (counts.get(id) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `  ${String(n).padStart(3)} × ${id}`)
    .join('\n');

  return {
    name: 'official_linter',
    passed: false,
    inspected,
    error: gateError('official_linter', {
      observation: `@n8n/scan-community-package ${scanner.version} (${lintedWith}) found ${blocking.length} blocking violation(s):\n${summary}\n\n${details.slice(0, 4000)}`,
      cause: 'The generated n8n node breaks rules the n8n Creator Portal reviews against — it would be rejected on submission.',
      action: `Fix the pattern in templates/n8n-adapter/*.hbs or the spec builder so every product benefits. Reproduce with the version this gate ran: npx @n8n/scan-community-package@${scanner.version} ${absNodeDir} (a path must be absolute or start with ./ — a bare name is looked up on npm). A rule we consciously accept goes in LINTER_RULE_ALLOWLIST here, with a reason — never by weakening the gate.`,
    }),
  };
}

// n8n Creator Portal / Cloud verification rules that a generator regen of the
// MCP source can silently break (each maps to a real review rejection on
// EAD-ES v1.4.0). This gate is the durable guardrail: it fails the publish
// BEFORE shipping a node that violates the rules, instead of waiting for the
// human reviewer to catch it. See docs/n8n-adapter-contract.md.
//
//   - no_stub_operations:  no operation shown in the UI may be a STUB that
//                          always throws "not available in n8n Cloud" (a STUB
//                          means a source tool lost its // n8n-http: annotation)
//   - brand_casing:        node displayName must use canonical brand casing
//                          (EAD / GoCertius), never the toTitleCase fallback
//   - no_transport_creds:  credential screen must not expose MCP-server
//                          transport config (HTTP host/port, CORS, file-URL)
//   - credential_allowlist: every credential prop must be one the REST-direct
//                          execute() actually reads — backstops the allowlist in
//                          build-node-spec against any leak of MCP server config
//   - no_dead_chat:        nodes without chat ops must not ship chat code or
//                          advertise "certified chats" in the README
//   - label_casing:        no display label may read "IDS" (should be "IDs")
const BRAND_MISCASED: readonly string[] = ["Ead ", "Gocertius"];
const TRANSPORT_CRED_PROP_RE = /name:\s*'(mcpHttp\w*|mcpAllow\w*|mcpCors\w*|mcpTransport\w*)'/;
const STUB_OP_RE = /'([^']+)':\s*\{\s*method:\s*'STUB'[^}]*stub:\s*true/g;
// Epic 16: `oauth2-client-credentials` extends n8n's oAuth2Api, which supplies
// Client ID / Client Secret / Access Token URL / Scope from the base type. The
// emitted credential file adds only these two hidden fields on top (plus baseUrl,
// the REST gateway root). Mirrors templates/n8n-adapter/credentials.ts.hbs:38-49 —
// if that hidden pair ever changes, this constant and the allowlist below move with
// it, and so does the expected set in checkCredentialsClass.
const OAUTH2_HIDDEN_CRED_PROPS: readonly string[] = ['grantType', 'authentication'];
// The complete set of credential property names the REST-direct execute() reads
// across all auth styles: baseUrl (the gateway root, emitted by the template and
// never an env var) + userKey OR okta-* OR mcpSvc-* OR the OAuth2 hidden pair. Any
// credential prop outside this set is MCP-server config that leaked into the n8n
// form. Mirrors NODE_READABLE_CREDENTIAL_ENV_VARS in build-node-spec.ts.
//
// Epic 18 dropped 'email' and 'password': the products deleted that flow from the
// server, so MCP_AUTH_EMAIL / MCP_AUTH_PASSWORD are no longer emitted. The
// 'email-password' union member still exists in build-node-spec.ts and still
// renders, but detectAuthStyle throws rather than defaulting to it (FR61), so no
// product can select it — and from here on this gate would reject the credential it
// produces. That is the intended fail-closed posture, not an oversight: do NOT
// re-add the two names to turn a hypothetical green.
const ALLOWED_CREDENTIAL_PROPS: ReadonlySet<string> = new Set([
  'baseUrl',
  'userKey', // user-key: long-lived key exchanged for a session JWT
  'oktaTokenUrl', 'oktaClientId', 'oktaClientSecret', 'oktaScope',
  'mcpSvcTokenUrl', 'mcpSvcClientId', 'mcpSvcClientSecret', 'mcpSvcScope',
  ...OAUTH2_HIDDEN_CRED_PROPS,
]);
// Match the `name: '...'` of each credential property (the credentials class
// uses single-quoted prop names; the test-request body uses other strings).
const CRED_PROP_NAME_RE = /name:\s*'([a-zA-Z][a-zA-Z0-9]*)'/g;

/**
 * Every credential property name the emitted credentials class declares, in file
 * order. The single reader of CRED_PROP_NAME_RE: `credentials` (does the emitted
 * file match the contract?) and the `n8n_ux_compliance` allowlist backstop (is this
 * property node-readable at all?) must provably see the same property set.
 *
 * `matchAll`, never `exec` in a loop: CRED_PROP_NAME_RE is a module-scoped /g/
 * object, and `exec` would carry `lastIndex` from one check into the other.
 */
function credentialPropNames(src: string): string[] {
  return [...src.matchAll(CRED_PROP_NAME_RE)].map((m) => m[1]!);
}

// The head of the credential form array. Anchoring on it (rather than scanning the
// whole file) keeps the requiredness parse away from the `test: ICredentialTestRequest`
// literal below it.
const CRED_PROPERTIES_ARRAY_RE = /properties:\s*INodeProperties\[\]\s*=\s*\[/;
const CRED_PROP_REQUIRED_RE = /(^|[\s{,])required:\s*true\s*,/;

/** Index of the closing quote of the string literal opened at `openIdx`. */
function endOfStringLiteral(src: string, openIdx: number): number {
  const quote = src[openIdx];
  for (let i = openIdx + 1; i < src.length; i++) {
    if (src[i] === '\\') {
      i++;
      continue;
    }
    if (src[i] === quote) return i;
  }
  return src.length;
}

/**
 * Which emitted credential properties carry `required: true`.
 *
 * Returns `null` when the `properties: INodeProperties[] = [` array cannot be located
 * at all — the caller turns that into a gate failure rather than into "nothing is
 * required". FR59: a check that cannot read its evidence must fail, not pass.
 *
 * Brace-walks the array so the marker is attributed to the property block it is
 * inside; a file-wide `includes('required: true')` would be satisfied by ANY single
 * required field and is exactly the blind spot this closes. String literals are
 * skipped so a brace inside an authored description cannot desynchronise the walk.
 */
function requiredCredentialProps(src: string): Set<string> | null {
  const header = CRED_PROPERTIES_ARRAY_RE.exec(src);
  if (!header) return null;
  const required = new Set<string>();
  let depth = 0;
  let blockStart = -1;
  for (let i = header.index + header[0].length; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      i = endOfStringLiteral(src, i);
      continue;
    }
    if (ch === '{') {
      if (depth === 0) blockStart = i;
      depth++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0 && blockStart >= 0) {
        const block = src.slice(blockStart, i + 1);
        const name = /name:\s*'([a-zA-Z][a-zA-Z0-9]*)'/.exec(block);
        if (name && CRED_PROP_REQUIRED_RE.test(block)) required.add(name[1]!);
        blockStart = -1;
      }
      continue;
    }
    if (ch === ']' && depth === 0) break;
  }
  return required;
}

async function checkN8nUxCompliance(opts: RunTrackBLayer1Options): Promise<TrackBLayer1CheckResult> {
  const { nodeDir, spec } = opts;
  const nodePath = path.join(nodeDir, 'nodes', spec.className, `${spec.className}.node.ts`);
  const credPath = path.join(nodeDir, 'credentials', `${spec.credentialClassName}.credentials.ts`);
  const readmePath = path.join(nodeDir, 'README.md');
  let nodeSrc = '';
  let credSrc = '';
  let readmeSrc = '';
  try {
    nodeSrc = await fs.readFile(nodePath, 'utf8');
    credSrc = await fs.readFile(credPath, 'utf8');
    readmeSrc = await fs.readFile(readmePath, 'utf8');
  } catch (err) {
    return {
      name: 'n8n_ux_compliance',
      passed: false,
      error: gateError('n8n_ux_compliance', {
        observation: `Could not read generated files for UX compliance: ${(err as Error).message}.`,
        cause: 'The codegen did not produce the node/credentials/README files.',
        action: 'Ensure generate-n8n-node ran before this gate.',
      }),
    };
  }

  const issues: string[] = [];

  // 1. No STUB operations shown in the UI (issue 1 — notification_certificate_get).
  const stubbed: string[] = [];
  for (const m of nodeSrc.matchAll(STUB_OP_RE)) {
    if (m[1]) stubbed.push(m[1]);
  }
  if (stubbed.length > 0) {
    issues.push(
      `operations shown in the UI are STUBs that always throw at runtime: ${stubbed.join(', ')}. ` +
      `A STUB means the source tool file lost its '// n8n-http: METHOD /path' annotation. ` +
      `Restore the annotation in the MCP source (generator) or remove the tool.`,
    );
  }

  // 2. Brand displayName casing (issue 6 — "Ead" vs "EAD").
  const dispMatch = /displayName:\s*'([^']+)'/.exec(nodeSrc);
  const nodeDisplayName = dispMatch?.[1] ?? '';
  for (const bad of BRAND_MISCASED) {
    if (nodeDisplayName.includes(bad)) {
      issues.push(
        `node displayName '${nodeDisplayName}' uses mis-cased brand token '${bad.trim()}'. ` +
        `Set n8n_connector_display_name in .distribution.yaml or extend BRAND_TOKEN_CASING.`,
      );
    }
  }

  // 3. No MCP transport config on the credential screen (issue 3).
  const transportMatch = TRANSPORT_CRED_PROP_RE.exec(credSrc);
  if (transportMatch) {
    issues.push(
      `credential exposes MCP-server transport field '${transportMatch[1]}' which the REST-direct ` +
      `n8n node never uses. The credential surface is an allowlist — see build-node-spec.ts.`,
    );
  }

  // 3b. Credential allowlist backstop: every credential property must be one the
  // REST-direct execute() actually reads. Catches any leak of MCP server config
  // beyond the known transport prefixes (the recurring [HIGH] from v1.2.19/v1.3.x).
  const leakedProps: string[] = [];
  for (const prop of credentialPropNames(credSrc)) {
    if (!ALLOWED_CREDENTIAL_PROPS.has(prop)) leakedProps.push(prop);
  }
  if (leakedProps.length > 0) {
    issues.push(
      `credential exposes ${leakedProps.length} field(s) the REST-direct node never reads: ` +
      `${[...new Set(leakedProps)].join(', ')}. Only ${[...ALLOWED_CREDENTIAL_PROPS].join(', ')} are node-readable. ` +
      `Add real auth fields to NODE_READABLE_CREDENTIAL_ENV_VARS in build-node-spec.ts; everything else is MCP server config.`,
    );
  }

  // 4. No dead chat code / copy when this node has no chat operations (issue 2).
  if (!spec.hasChat) {
    if (nodeSrc.includes('chat_certificate_get')) {
      issues.push(`node has no chat operations but ships chat_certificate_get code (dead code).`);
    }
    if (/certified chats|chat certification/i.test(readmeSrc)) {
      issues.push(`README advertises chat capabilities this node cannot perform (no chat operations).`);
    }
  }

  // 5. Display labels must read "IDs", not "IDS" (issue 5). Property displayNames
  // are JSON-encoded (double quotes); the node displayName uses single quotes.
  if (/displayName:\s*(['"])[^'"]*\bIDS\b[^'"]*\1/.test(nodeSrc)) {
    issues.push(`a field displayName reads "IDS"; the n8n UX guideline plural of ID is "IDs".`);
  }

  if (issues.length === 0)
    return {
      name: 'n8n_ux_compliance',
      passed: true,
      inspected: `${opts.spec.operations.length} operation${opts.spec.operations.length === 1 ? '' : 's'}`,
    };
  return {
    name: 'n8n_ux_compliance',
    passed: false,
    error: gateError('n8n_ux_compliance', {
      observation: `n8n Creator Portal / Cloud compliance failed: ${issues.join(' | ')}`,
      cause: 'A generator regen or template change produced a node that violates n8n Cloud verification rules.',
      action: 'See docs/n8n-adapter-contract.md for the source↔adapter contract; fix in the pipeline or file a generator issue per the routing table.',
      source_path: path.relative(nodeDir, nodePath),
    }),
  };
}

export async function runTrackBLayer1(
  opts: RunTrackBLayer1Options,
): Promise<TrackBLayer1Result> {
  const checks: TrackBLayer1CheckResult[] = [];
  checks.push(await checkFileLayout(opts));
  checks.push(await checkPackageJson(opts));
  checks.push(await checkNodeClass(opts));
  checks.push(await checkCredentialsClass(opts));
  checks.push(await checkReadme(opts));
  checks.push(await checkLanguage(opts));
  checks.push(await checkN8nUxCompliance(opts));

  // Official n8n linter — runs after structural checks to avoid noise.
  // Short-circuit: skip if any structural check already failed.
  const structuralPassed = checks.every((c) => c.passed);
  if (structuralPassed) {
    checks.push(await checkOfficialLinter(opts));
  }

  const errors = checks.filter((c) => !c.passed).map((c) => c.error!);
  const passed = errors.length === 0;
  const inspected = checks
    .filter((c) => c.inspected !== undefined)
    .map((c) => [c.name, c.inspected!] as const);
  return {
    passed,
    mcpName: opts.mcpName,
    checks,
    errors,
    log: {
      event: passed ? 'gate.track_b_layer_1_passed' : 'gate.track_b_layer_1_failed',
      ...(opts.pipelineRunId ? { pipeline_run_id: opts.pipelineRunId } : {}),
      checks_run: checks.length,
      ...(inspected.length > 0 ? { inspected: Object.fromEntries(inspected) } : {}),
    },
  };
}

// CLI entry: read the spec from `<repoRoot>/pending-to-publish/<mcp>/.n8n-adapter-spec.json`
// (the path the adapter codegen will eventually checkpoint to) plus the
// node dir. For v1 the CLI is mostly used by the workflow job.
async function main(): Promise<number> {
  const mcpName = process.argv[2];
  const nodeDir = process.argv[3];
  const specPath = process.argv[4];
  if (!mcpName || !nodeDir || !specPath) {
    process.stderr.write('Usage: tsx src/gates/run-track-b-layer-1.ts <mcp-name> <node-dir> <spec-json>\n');
    return 2;
  }
  let spec: N8nNodeSpec;
  try {
    spec = await readJson<N8nNodeSpec>(specPath);
  } catch (err) {
    process.stderr.write(`Could not read spec at ${specPath}: ${(err as Error).message}\n`);
    return 2;
  }
  const result = await runTrackBLayer1({
    mcpName,
    nodeDir,
    spec,
    ...(process.env.PIPELINE_RUN_ID ? { pipelineRunId: process.env.PIPELINE_RUN_ID } : {}),
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return result.passed ? 0 : 1;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  void main().then((code) => process.exit(code));
}
