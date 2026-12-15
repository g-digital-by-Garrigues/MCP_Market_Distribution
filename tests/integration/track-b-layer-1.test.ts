import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runTrackBLayer1 } from '../../src/gates/run-track-b-layer-1.js';
import { generateN8nNode } from '../../src/adapters/n8n-adapter/generate-n8n-node.js';
import type { N8nScanner } from '../../src/adapters/n8n-adapter/load-n8n-scanner.js';
import { normalizeGeneratedNode } from '../../src/adapters/n8n-adapter/normalize-generated-node.js';
import type { N8nNodeSpec } from '../../src/adapters/n8n-adapter/types.js';
import { POST_E18_ENV_VARS } from '../fixtures/env-sets/post-e18-user-key.js';

/** The single upstream credential the post-E18 contract declares, read from the
 *  fixture 18.1 pinned to GoCertius_MCP origin/main:.env.example — so the gate
 *  fixture and the emitted contract cannot drift apart. */
const USER_KEY = POST_E18_ENV_VARS.find((v) => v.name === 'MCP_AUTH_USER_KEY')!;

function sampleSpec(): N8nNodeSpec {
  return {
    packageName: '@g-digital/n8n-nodes-multi-tool',
    sourceMcpPackageName: '@g-digital/mcp-multi-tool',
    version: '1.0.0',
    className: 'MultiTool',
    displayName: 'Multi Tool',
    description: 'A test multi-tool MCP node.',
    nodeName: 'multi-tool',
    paramName: 'multiTool',
    resourceDisplayName: 'Multi Tool',
    credentialClassName: 'MultiToolApi',
    credentialParamName: 'multiToolApi',
    sourceRepoUrl: 'https://github.com/test/test-mcp',
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    // Epic 18: the products this gate guards (GoCertius / EAD Enterprise Suite)
    // collapsed to a single upstream credential. The fixture follows the emitted
    // contract, not the deleted email/password flow — a gate fixture built from a
    // style no product can select would only ever prove the gate accepts fiction.
    authStyle: 'user-key',
    // n8n requires an icon on BOTH the node and the credential class
    // (@n8n/community-nodes/icon-validation, cred-class-field-icon-missing). Every
    // real product bundles its logo, so the fixture must too — a spec with
    // iconBundled unset generates a node the official linter rejects, which is the
    // gate working, not a fixture quirk.
    iconBundled: true,
    // Every product ships SVG since Epic 17 / P3, and `node-class-description-icon-not-svg`
    // is no longer allowlisted in the gate — a PNG fixture would now (correctly) fail.
    iconFile: 'icon.svg',
    defaultApiBaseUrl: '',
    credentialAcquisitionUrl: '',
    operations: [
      {
        name: 'get_widget',
        displayName: 'Get Widget',
        description: 'Fetch a widget by id.',
        httpMethod: 'GET',
        httpUrlTemplate: '/widgets/{widget_id}',
        properties: [
          {
            name: 'widget_id',
            displayName: 'Widget Id',
            type: 'string',
            default: '',
            required: true,
            showForOperation: 'get_widget',
          },
        ],
      },
      {
        name: 'list_widgets',
        displayName: 'List Widgets',
        description: 'List widgets.',
        httpMethod: 'GET',
        httpUrlTemplate: '/widgets',
        properties: [],
      },
    ],
    // Derived from the pinned contract fixture rather than hand-written, so this
    // fixture and the emitted .env.example cannot drift apart (Story 18.2).
    credentials: [
      {
        envName: USER_KEY.name,
        propName: 'userKey',
        displayName: 'User Key',
        isSecret: USER_KEY.isSecret,
        isRequired: USER_KEY.isRequired,
      },
    ],
  };
}

/** Minimal valid SVG — stands in for the product logo the real builds copy in. */
const TINY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>\n',
  'utf8',
);

/** Smallest valid PNG — used only to prove the gate now rejects a raster icon. */
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Run a block with NODE_ENV unset.
 *
 * eslint-plugin-n8n-nodes-base changes behaviour when NODE_ENV === 'test': its
 * `getNodeFilename()` returns a hardcoded "Test.node.ts" instead of reading the real
 * path, which makes the trigger-node rules match and rename the node to
 * "<Name>Trigger". Vitest sets NODE_ENV=test, so linting inside a test lints a
 * fiction. The pipeline never runs under NODE_ENV=test, so this restores production
 * conditions rather than working around a rule.
 */
async function withProductionNodeEnv<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    return await fn();
  } finally {
    if (previous !== undefined) process.env.NODE_ENV = previous;
  }
}

describe('Track B — Layer 1 (structural lint)', () => {
  let nodeDir: string;
  let logoPath: string;
  beforeEach(async () => {
    nodeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'track-b-l1-'));
    logoPath = path.join(nodeDir, '..', `logo-${path.basename(nodeDir)}.svg`);
    await fs.writeFile(logoPath, TINY_SVG);
  });
  afterEach(async () => {
    await fs.rm(nodeDir, { recursive: true, force: true });
    await fs.rm(logoPath, { force: true });
  });

  it('happy path: passes every check against a freshly generated node tree', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    // Mirror run-adapter-build: the official linter is a real check now (Story 15.1
    // — it used to pass by catching its own import failure), and production always
    // normalizes before the gate runs. Skipping this here would test a tree that is
    // never shipped.
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(nodeDir);
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    });
    expect(result.passed).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.checks.every((c) => c.passed)).toBe(true);
    expect(result.log.event).toBe('gate.track_b_layer_1_passed');
  });

  // Action A4 of the Epic 17 retrospective: a green check must say what it looked at.
  it('reports what it inspected, so a green gate cannot mean "nothing was checked"', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(nodeDir);
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    });
    expect(result.passed).toBe(true);
    expect(result.log.checks_run).toBe(result.checks.length);
    expect(result.log.checks_run).toBeGreaterThan(0);

    const linter = result.checks.find((c) => c.name === 'official_linter');
    // The scanner's own contract returns passed:true when its glob matches nothing, so
    // the count is the only thing separating "clean" from "never read a file".
    // …and it names the rules it ran: a green check that passed rules n8n had retired
    // five months earlier is how EAD Factory's node got through on 2026-12-14.
    expect(linter?.inspected).toMatch(/^[1-9]\d* source files?, n8n rules \d+\.\d+\.\d+$/);
    expect(result.log.inspected?.official_linter).toBe(linter?.inspected);
    expect(result.log.inspected?.language).toMatch(/operations?$/);
  });

  it('makes a SKIPPED check visible: an empty tree runs 7 checks, not 8', async () => {
    // The orchestration short-circuits the official linter when any structural check
    // fails ("avoid noise"), which is sound — but before checks_run existed, a failed
    // gate and a fully-checked gate were indistinguishable in the log. The count is
    // what separates "7 checks ran and one failed" from "8 checks ran".
    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'track-b-l1-empty-'));
    try {
      const spec = sampleSpec();
      const result = await withProductionNodeEnv(() =>
        runTrackBLayer1({ mcpName: 'multi-tool', nodeDir: emptyDir, spec }),
      );
      expect(result.passed).toBe(false);
      expect(result.checks.find((c) => c.name === 'official_linter')).toBeUndefined();
      expect(result.log.checks_run).toBe(result.checks.length);
      expect(result.log.checks_run).toBe(7);
      expect(result.log.event).toBe('gate.track_b_layer_1_failed');
    } finally {
      await fs.rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('BLOCKS a raster icon — node-class-description-icon-not-svg is no longer allowlisted', async () => {
    // The allowlist used to tolerate this rule ("we ship PNG and have no SVG artwork").
    // Both halves stopped being true on 2026-07-22, and a stale entry is not harmless:
    // shipping PNG is precisely what got gocertius and ead-enterprise-suite bounced by
    // the n8n reviewers. Prove the gate now catches a regression back to raster.
    const pngLogo = path.join(nodeDir, '..', `logo-raster-${path.basename(nodeDir)}.png`);
    await fs.writeFile(pngLogo, ONE_PX_PNG);
    try {
      const spec = { ...sampleSpec(), iconFile: 'icon.png' };
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: pngLogo });
      const result = await withProductionNodeEnv(async () => {
        await normalizeGeneratedNode(nodeDir);
        return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
      });
      const linter = result.checks.find((c) => c.name === 'official_linter');
      expect(linter?.passed).toBe(false);
      expect(linter?.error?.observation ?? '').toContain(
        'n8n-nodes-base/node-class-description-icon-not-svg',
      );
      expect(result.passed).toBe(false);
    } finally {
      await fs.rm(pngLogo, { force: true });
    }
  });

  it('BLOCKS what looks like a hardcoded secret — the rule the locked scanner did not have', async () => {
    // The known-bad tree for every refresh of the scanner. On 2026-12-14 the lockfile
    // still resolved n8n's rules 0.25.0, which have no `no-hardcoded-secrets`; n8n's
    // current rules do, and they failed EAD Factory's node on a table whose key read
    // like a credential and whose value read like a token — while this gate passed
    // it. The line below is that table's line. If this test goes green-on-bad again,
    // the gate is running rules older than the ones n8n reviews with.
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const nodesDir = path.join(nodeDir, 'nodes');
    const nodeFile = (await fs.readdir(nodesDir, { recursive: true })).find((f) =>
      f.endsWith('.node.ts'),
    );
    expect(nodeFile).toBeDefined();
    await fs.appendFile(
      path.join(nodesDir, nodeFile!),
      "\nexport const KNOWN_BAD: Record<string, string> = {\n  'signature_certificate_generate': '/signature-manager',\n};\n",
    );
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(nodeDir);
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    });
    const linter = result.checks.find((c) => c.name === 'official_linter');
    expect(linter?.passed).toBe(false);
    expect(linter?.error?.observation ?? '').toContain('@n8n/community-nodes/no-hardcoded-secrets');
    expect(result.passed).toBe(false);
  });

  it('BLOCKS an error from a rule that has no plugin prefix (no-console)', async () => {
    // Found on 2026-12-15 while adding the compiled-package lint. n8n's scan sets the
    // core ESLint rule `no-console` to `error`. This gate recognised a rule id only in
    // the form `plugin/rule`, so it did not see that error at all: the scanner said
    // "failed", our list of blocking findings came out empty, and the check passed
    // with "non-blocking findings". The scanner's verdict is the verdict.
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const nodesDir = path.join(nodeDir, 'nodes');
    const nodeFile = (await fs.readdir(nodesDir, { recursive: true })).find((f) => f.endsWith('.node.ts'));
    expect(nodeFile).toBeDefined();
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(nodeDir);
      await fs.appendFile(path.join(nodesDir, nodeFile!), "\nconsole.log('left behind');\n");
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    });
    const linter = result.checks.find((c) => c.name === 'official_linter');
    expect(linter?.passed).toBe(false);
    expect(linter?.error?.observation ?? '').toContain('1 × no-console');
    expect(result.passed).toBe(false);
  });

  it('FAILS when the scanner reports a failed scan with no finding in it', async () => {
    // What n8n's scanner returns when it catches its own crash: passed:false, a
    // message, `incomplete`, and nothing else. "No blocking finding" used to be read
    // as a pass. A scan that did not finish checked nothing (FR59).
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const crashed: N8nScanner = {
      version: '9.9.9',
      rulesVersion: '9.9.9',
      sourceFilePatterns: ['package.json', '{nodes,credentials}/**/*.{js,ts,json}'],
      buildScanConfig: async () => ({}),
      lintDirectory: async () => ({ passed: false, message: 'Analysis failed: ESLint ran out of memory', incomplete: true }),
    };
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, loadScanner: async () => crashed });
    const linter = result.checks.find((c) => c.name === 'official_linter');
    expect(linter?.passed).toBe(false);
    expect(linter?.error?.observation ?? '').toContain('Analysis failed: ESLint ran out of memory');
    expect(linter?.error?.cause ?? '').toContain('was not checked');
    expect(result.passed).toBe(false);
  });

  it('passes a node with the light/dark icon pair without excusing any rule', async () => {
    // `icon-prefer-themed-variants` was the last rule on the gate's list of accepted
    // deviations. With the pair declared there is nothing left to excuse, and the list
    // is empty: this is the tree the gate sees for the three products.
    const darkLogo = path.join(nodeDir, '..', `logo-dark-${path.basename(nodeDir)}.svg`);
    await fs.writeFile(darkLogo, TINY_SVG);
    try {
      const spec = { ...sampleSpec(), iconDarkFile: 'icon.dark.svg' };
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath, sourceLogoDarkAbsPath: darkLogo });
      const result = await withProductionNodeEnv(async () => {
        await normalizeGeneratedNode(nodeDir);
        return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
      });
      expect(result.errors).toEqual([]);
      expect(result.passed).toBe(true);
      const node = await fs.readFile(path.join(nodeDir, 'nodes', 'MultiTool', 'MultiTool.node.ts'), 'utf8');
      expect(node).toContain("icon: { light: 'file:icon.svg', dark: 'file:icon.dark.svg' }");
    } finally {
      await fs.rm(darkLogo, { force: true });
    }
  });

  it('runs the official linter when handed a RELATIVE nodeDir (the pipeline always does)', async () => {
    // Regression: the gate passed nodeDir straight to the scanner, which hands it to
    // ESLint as `cwd` — and ESLint rejects a relative path ("'cwd' must be an absolute
    // path"). Every local run used an absolute path, so this only surfaced in CI, on a
    // real publish: gocertius v1.5.0 shipped its MCP server to every store while the
    // n8n node failed this gate.
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const relativeNodeDir = path.relative(process.cwd(), nodeDir);
    expect(path.isAbsolute(relativeNodeDir)).toBe(false);
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(relativeNodeDir);
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir: relativeNodeDir, spec });
    });
    const linter = result.checks.find((c) => c.name === 'official_linter');
    expect(linter?.error?.observation ?? '').not.toContain('absolute path');
    expect(linter?.passed).toBe(true);
  });

  it('fails file_layout when a generated file is missing', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    await fs.rm(path.join(nodeDir, 'index.ts'));
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const layoutError = result.errors.find((e) => e.check === 'file_layout');
    expect(layoutError).toBeDefined();
    expect(layoutError!.observation).toContain('index.ts');
    expect(layoutError!.stage).toBe('gate');
    expect(layoutError!.layer).toBe(1);
    expect(layoutError!.target).toBe('n8n');
  });

  // Story 12.2 (Epic 12): REST-direct architecture — new gate behaviors
  it('fails package_json when source-MCP appears in devDependencies (REST-direct: not bundled)', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const pkgPath = path.join(nodeDir, 'package.json');
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    // Simulate old-architecture artifact: source MCP accidentally in devDeps
    pkg.devDependencies[spec.sourceMcpPackageName] = '1.0.0';
    await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2));
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const pkgError = result.errors.find((e) => e.check === 'package_json');
    expect(pkgError).toBeDefined();
    expect(pkgError!.observation).toContain('must NOT include');
    expect(pkgError!.observation).toContain(spec.sourceMcpPackageName);
  });

  it('accepts a file:./<tarball>.tgz source-MCP dep when .adapter-build.json signals dry-run substitution', async () => {
    // Regression guard: dry-run mode previously rewrote the source-MCP
    // dep to a file: URL. In REST-direct, this path should no longer
    // exist — the gate should PASS if no source-MCP dep is present at all
    // (which is what the generator now produces).
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    // Don't inject any sourceMcpPackageName dep — the generator no longer adds it.
    await fs.writeFile(
      path.join(nodeDir, '.adapter-build.json'),
      JSON.stringify({ dry_run: true, source_substituted: true }),
    );
    const result = await withProductionNodeEnv(async () => {
      await normalizeGeneratedNode(nodeDir);
      return runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    });
    expect(result.passed).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("fails node_class when the usableAsTool flag is missing (Story 5.8 regression)", async () => {
    // Without `usableAsTool: true` n8n's CLI does NOT auto-generate the
    // virtual `<Name>Tool` sibling, so the node is invisible to AI Agent
    // nodes. Simulate a template drift that drops the flag — Layer 1
    // must catch it before publish.
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const nodePath = path.join(nodeDir, 'nodes', 'MultiTool', 'MultiTool.node.ts');
    const original = await fs.readFile(nodePath, 'utf8');
    const tampered = original.replace(/usableAsTool: true,?\s*\n/, '');
    await fs.writeFile(nodePath, tampered);
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const nodeError = result.errors.find((e) => e.check === 'node_class');
    expect(nodeError).toBeDefined();
    expect(nodeError!.observation).toContain('usableAsTool');
  });

  it("fails node_class when an operation is missing from OPERATION_PROPERTY_NAMES", async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    // Surgically strip get_widget from the OPERATION_PROPERTY_NAMES table
    // (and the dropdown, just to amplify) to simulate a template drift bug.
    const nodePath = path.join(nodeDir, 'nodes', 'MultiTool', 'MultiTool.node.ts');
    const original = await fs.readFile(nodePath, 'utf8');
    const tampered = original
      .replace(/'get_widget':[^\n]*\n/, '')
      .replace(/value: 'get_widget',?/g, '');
    await fs.writeFile(nodePath, tampered);
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const nodeError = result.errors.find((e) => e.check === 'node_class');
    expect(nodeError).toBeDefined();
    expect(nodeError!.observation).toContain("get_widget");
  });

  it('fails credentials when one of the spec env vars is absent from the credentials class', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const credPath = path.join(nodeDir, 'credentials', 'MultiToolApi.credentials.ts');
    const original = await fs.readFile(credPath, 'utf8');
    // The sample fixture has propName: 'userKey' so the generated file has name: 'userKey'
    const tampered = original.replace(/name: 'userKey'/, "name: 'wrongName'");
    await fs.writeFile(credPath, tampered);
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const credError = result.errors.find((e) => e.check === 'credentials');
    expect(credError).toBeDefined();
    // The missing half names the ENV VAR, which is what the operator greps for.
    expect(credError!.observation).toContain('MCP_AUTH_USER_KEY');
  });

  it('fails readme when an operation is not mentioned in the README', async () => {
    const spec = sampleSpec();
    await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
    const readmePath = path.join(nodeDir, 'README.md');
    const original = await fs.readFile(readmePath, 'utf8');
    // Replace ALL get_widget mentions (table row AND any other reference).
    const tampered = original.replace(/`get_widget`/g, '`removed_widget`');
    await fs.writeFile(readmePath, tampered);
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    const readmeError = result.errors.find((e) => e.check === 'readme');
    expect(readmeError).toBeDefined();
    expect(readmeError!.observation).toContain('get_widget');
  });

  it('emits log.event = track_b_layer_1_failed when any check fails', async () => {
    const spec = sampleSpec();
    // No files generated — every check fails.
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    expect(result.passed).toBe(false);
    expect(result.log.event).toBe('gate.track_b_layer_1_failed');
    // All 5 checks should have errored.
    expect(result.errors.length).toBeGreaterThanOrEqual(5);
  });

  it('every emitted ErrorReport carries the canonical Track B shape (stage=gate, layer=1, target=n8n)', async () => {
    const spec = sampleSpec();
    const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec });
    for (const e of result.errors) {
      expect(e.stage).toBe('gate');
      expect(e.layer).toBe(1);
      expect(e.target).toBe('n8n');
      expect(e.check.length).toBeGreaterThan(0);
      expect(e.observation.length).toBeGreaterThan(0);
      expect(e.cause.length).toBeGreaterThan(0);
      expect(e.action.length).toBeGreaterThan(0);
    }
  });

  // The n8n UX compliance gate is the regen guardrail: each case mirrors a real
  // n8n Cloud verification rejection on EAD-ES v1.4.0. These prove the gate
  // CATCHES the violation so a future generator regen can't silently ship it.
  describe('n8n UX compliance gate (regen guardrail)', () => {
    it('fails when an operation shown in the UI is a STUB (issue 1: notification_certificate_get)', async () => {
      const spec = sampleSpec();
      spec.operations.push({
        name: 'notification_certificate_get',
        displayName: 'Get Notification Certificate',
        description: 'Generate a certificate.',
        httpMethod: 'STUB',
        httpUrlTemplate: '',
        isStub: true,
        stubSuffix: ', stub: true',
        properties: [],
      });
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('notification_certificate_get');
      expect(result.passed).toBe(false);
    });

    it('fails when node displayName uses mis-cased brand token (issue 6: Ead vs EAD)', async () => {
      const spec = sampleSpec();
      spec.displayName = 'Ead Enterprise Suite';
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('Ead');
    });

    it('fails when the credential exposes MCP transport config (issue 3)', async () => {
      const spec = sampleSpec();
      spec.credentials.push({
        envName: 'MCP_HTTP_HOST', propName: 'mcpHttpHost', displayName: 'Mcp Http Host', isSecret: false,
      });
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('mcpHttpHost');
    });

    it('fails when a credential prop is not in the node-readable allowlist (any MCP config leak)', async () => {
      const spec = sampleSpec();
      // A leaked field that is NOT one of the transport prefixes — only the
      // allowlist backstop catches it (the recurring [HIGH] class).
      spec.credentials.push({
        envName: 'MCP_OPENID_ISSUER', propName: 'mcpOpenidIssuer', displayName: 'Mcp Openid Issuer', isSecret: false,
      });
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('mcpOpenidIssuer');
    });

    it('fails when a chat-less node ships chat code (issue 2)', async () => {
      const spec = sampleSpec();
      spec.hasChatCertificateGet = true; // forces chat code into the template output
      // spec.hasChat stays undefined → gate flags the dead code
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('chat');
    });

    it('fails when a field displayName reads "IDS" instead of "IDs" (issue 5)', async () => {
      const spec = sampleSpec();
      spec.operations[0]!.properties.push({
        name: 'evidence_ids', displayName: 'Evidence IDS', type: 'string', default: '',
        showForOperation: 'get_widget',
      });
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const err = result.errors.find((e) => e.check === 'n8n_ux_compliance');
      expect(err).toBeDefined();
      expect(err!.observation).toContain('IDS');
    });

    it('passes a clean node with no violations', async () => {
      const spec = sampleSpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const uxCheck = result.checks.find((c) => c.name === 'n8n_ux_compliance');
      expect(uxCheck).toBeDefined();
      expect(uxCheck!.passed).toBe(true);
    });
  });

  // Epic 18 / Story 18.2 (FR59 + FR61). Before this block the `credentials` check
  // had exactly one per-field assertion — `for (const cred of spec.credentials)` —
  // which is vacuous on an empty array. A user-key product whose allowlist
  // intersected the declared env vars to nothing therefore generated a credential
  // form containing only the API base URL and scored 8/8. These four cases pin the
  // two directions of the equality plus the OAuth2 exemption.
  describe('credential gate fails closed (Epic 18)', () => {
    /** A user-key spec: the post-E18 shape of GoCertius / EAD Enterprise Suite.
     *  `sampleSpec()` already is one since Task 2; the alias keeps these cases
     *  readable and independent of the shared fixture's future. */
    const userKeySpec = (): N8nNodeSpec => sampleSpec();

    /** EAD Factory's shape: n8n's oAuth2Api base type supplies the auth fields. */
    function oauth2Spec(): N8nNodeSpec {
      return {
        ...sampleSpec(),
        authStyle: 'oauth2-client-credentials',
        credentialClassName: 'MultiToolOAuth2Api',
        credentialParamName: 'multiToolOAuth2Api',
        credentials: [],
      };
    }

    async function tamperCredential(className: string, from: RegExp, to: string): Promise<void> {
      const credPath = path.join(nodeDir, 'credentials', `${className}.credentials.ts`);
      const original = await fs.readFile(credPath, 'utf8');
      const tampered = original.replace(from, to);
      expect(tampered).not.toBe(original);
      await fs.writeFile(credPath, tampered);
    }

    // AC1 / FR61. The regression exactly as it would have shipped.
    it('FAILS when a non-oauth2 credential offers no way to authenticate (only baseUrl)', async () => {
      const spec: N8nNodeSpec = { ...userKeySpec(), credentials: [] };
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      // Name the product, the auth style and what was actually emitted — the gate
      // cannot name the missing env var (the allowlist lives in build-node-spec and
      // is deliberately not exported), so it must at least say whose form is empty.
      expect(credError!.observation).toContain('multi-tool');
      expect(credError!.observation).toContain('user-key');
      expect(credError!.observation).toContain('baseUrl');
      expect(result.passed).toBe(false);
      // A structural failure short-circuits the official linter: 7 checks, not 8.
      expect(result.log.checks_run).toBe(7);
    });

    // AC2, the unexpected half. `oktaTokenUrl` stays in ALLOWED_CREDENTIAL_PROPS, so
    // the n8n_ux_compliance superset backstop can never see it — only the equality can.
    it('FAILS when the emitted file carries a stale property the spec no longer declares', async () => {
      const spec = userKeySpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      await tamperCredential(
        spec.credentialClassName,
        /name: 'userKey',/,
        "name: 'userKey',\n    },\n    {\n      displayName: 'Okta Token Url',\n      name: 'oktaTokenUrl',",
      );
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      expect(credError!.observation).toContain('oktaTokenUrl');
      // The UX allowlist backstop is blind to it — this is the case only AC2 catches.
      expect(result.errors.find((e) => e.check === 'n8n_ux_compliance')).toBeUndefined();
      expect(result.passed).toBe(false);
    });

    // AC2, the cheaper variant: after Task 4 this one fails twice over. Assert the
    // `credentials` error specifically so the test still means something if the
    // allowlist is ever widened again.
    it('FAILS on a stale `password` property left behind by the deleted email/password flow', async () => {
      const spec = userKeySpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      await tamperCredential(
        spec.credentialClassName,
        /name: 'userKey',/,
        "name: 'userKey',\n    },\n    {\n      displayName: 'Auth Password',\n      name: 'password',",
      );
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      expect(credError!.observation).toContain('password');
      expect(result.passed).toBe(false);
    });

    // AC4. EAD Factory: buildCredentials returns [] by design; the authentication
    // fields come from n8n's oAuth2Api base type. AC1 must not fire here.
    it('PASSES an oauth2-client-credentials credential with no per-property auth field (EAD Factory)', async () => {
      const spec = oauth2Spec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credCheck = result.checks.find((c) => c.name === 'credentials');
      expect(credCheck).toBeDefined();
      expect(credCheck!.passed).toBe(true);
      expect(result.errors.find((e) => e.check === 'credentials')).toBeUndefined();
      // AC5: the check says what it looked at — baseUrl + the two hidden fields.
      expect(credCheck!.inspected).toBe('3 credential properties');
    });

    // AC5. A green `credentials` check must report the population it scanned.
    it('reports how many credential properties it inspected on the success path', async () => {
      const spec = userKeySpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credCheck = result.checks.find((c) => c.name === 'credentials');
      expect(credCheck!.passed).toBe(true);
      expect(credCheck!.inspected).toBe('2 credential properties');
      expect(result.log.inspected?.credentials).toBe('2 credential properties');
    });
  });

  // Epic 18 / Story 18.1 (FR61) — remediation of review finding F13. The block above
  // pins the credential property NAME set in both directions, but nothing looked at
  // the `required: true` marker, which is the entire point of carrying `isRequired`
  // across from the emitted .env.example. A template regression that dropped
  // `{{#if this.isRequired}}` (or the `baseUrlRequired` arm) emitted a form that no
  // longer expresses requiredness and still scored 8/8 — a gate that cannot verify
  // the thing it exists for.
  describe('credential requiredness matches the emitted contract (Epic 18 / F13)', () => {
    async function tamper(className: string, from: string, to: string): Promise<void> {
      const credPath = path.join(nodeDir, 'credentials', `${className}.credentials.ts`);
      const original = await fs.readFile(credPath, 'utf8');
      expect(original).toContain(from);
      await fs.writeFile(credPath, original.replace(from, to));
    }

    /** The contract fixture declares MCP_AUTH_USER_KEY required AND MCP_API_BASE_URL
     *  required (post-e18-user-key.ts), so the real GoCertius/Suite shape carries both
     *  markers. `sampleSpec()` omits baseUrlRequired; this adds it. */
    function requiredSpec(): N8nNodeSpec {
      const spec = sampleSpec();
      return { ...spec, baseUrlRequired: true };
    }

    it('PASSES when both emitted `required: true` markers match the contract', async () => {
      const spec = requiredSpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      expect(result.errors.find((e) => e.check === 'credentials')).toBeUndefined();
    });

    it('FAILS when the auth field loses its `required: true` marker', async () => {
      const spec = requiredSpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      await tamper(
        spec.credentialClassName,
        "typeOptions: { password: true },\n      required: true,\n",
        "typeOptions: { password: true },\n",
      );
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      expect(credError!.observation).toContain('userKey');
      expect(credError!.observation).toContain('MCP_AUTH_USER_KEY');
      expect(result.passed).toBe(false);
    });

    it('FAILS when the base URL loses its `required: true` marker', async () => {
      const spec = requiredSpec();
      await generateN8nNode({ spec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      await tamper(
        spec.credentialClassName,
        "name: 'baseUrl',\n      type: 'string',\n      required: true,\n",
        "name: 'baseUrl',\n      type: 'string',\n",
      );
      const result = await runTrackBLayer1({ mcpName: 'multi-tool', nodeDir, spec, skipLinter: true });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      expect(credError!.observation).toContain('baseUrl');
      expect(result.passed).toBe(false);
    });

    // The other direction: EAD Factory declares MCP_API_BASE_URL optional, and an
    // emitted `required: true` there would silently make the form stricter than the
    // contract the product ships.
    it('FAILS when the emitted file marks a field the contract declares optional', async () => {
      const emittedSpec = requiredSpec();
      await generateN8nNode({ spec: emittedSpec, outputDir: nodeDir, sourceLogoAbsPath: logoPath });
      // Same artefact, but the contract the gate is handed says both are optional.
      const contractSpec: N8nNodeSpec = {
        ...emittedSpec,
        baseUrlRequired: false,
        credentials: emittedSpec.credentials.map((c) => ({ ...c, isRequired: false })),
      };
      const result = await runTrackBLayer1({
        mcpName: 'multi-tool',
        nodeDir,
        spec: contractSpec,
        skipLinter: true,
      });
      const credError = result.errors.find((e) => e.check === 'credentials');
      expect(credError).toBeDefined();
      expect(credError!.observation).toContain('baseUrl');
      expect(credError!.observation).toContain('userKey');
      expect(result.passed).toBe(false);
    });
  });
});
