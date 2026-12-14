import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { copyN8nNodeSource, generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import {
  applyMirrorRouting,
  compareTrees,
  describeDifference,
  isIdentical,
  ownerRepoOf,
  syncMirror,
} from '../../../../src/adapters/n8n-adapter/n8n-mirror.js';
import type { N8nNodeSpec } from '../../../../src/adapters/n8n-adapter/types.js';
import { runTrackBLayer1 } from '../../../../src/gates/run-track-b-layer-1.js';
import { mcpEntrySchema } from '../../../../src/schemas/mcp-pipeline-config.schema.js';

// n8n review of GoCertius 2.1.2 (2026-12-03): "[MEDIUM] Node package lives in a
// subdirectory of a multi-purpose repository … Our verification tooling expects each
// published package to have its own dedicated repository laid out like
// n8n-nodes-starter." and "[LOW] Codex nodeVersion doesn't match the node version …
// set "nodeVersion": "2.0"."
//
// The node keeps living in the MCP repo's n8n-node/ folder; its own repository is an
// exact copy of that folder, and the package is published from there. These tests pin
// what makes that safe: who may publish, that the copy is exact, and what the tree of
// such a node carries.

// Parsed package.json / codex files, read loosely: the assertions name the fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIRROR = 'https://github.com/g-digital-by-Garrigues/n8n-nodes-test';
const SOURCE = 'https://github.com/g-digital-by-Garrigues/Test_MCP';

function spec(overrides: Partial<N8nNodeSpec> = {}): N8nNodeSpec {
  return {
    packageName: '@g-digital/n8n-nodes-test',
    sourceMcpPackageName: '@g-digital/mcp-test',
    version: '2.1.3',
    className: 'Test',
    displayName: 'Test',
    description: 'Test connector for n8n.',
    nodeName: 'test',
    paramName: 'test',
    resourceDisplayName: 'Test',
    credentialClassName: 'TestApi',
    credentialParamName: 'testApi',
    sourceRepoUrl: SOURCE,
    credentialAcquisitionUrl: 'https://example.com/get-an-account',
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    authStyle: 'user-key',
    defaultApiBaseUrl: 'https://api.example.com',
    credentials: [
      { envName: 'MCP_AUTH_USER_KEY', propName: 'userKey', displayName: 'User Key', isSecret: true, isRequired: true },
    ],
    operations: [
      {
        name: 'thing_get',
        displayName: 'Get Thing',
        description: 'Gets a thing.',
        httpMethod: 'GET',
        httpUrlTemplate: '/things/{id}',
        properties: [
          { name: 'id', displayName: 'ID', type: 'string', default: '', required: true, showForOperation: 'thing_get' },
        ],
      },
    ],
    ...overrides,
  };
}

describe('ownerRepoOf', () => {
  it('reduces a GitHub URL to owner/repo, case-insensitively', () => {
    expect(ownerRepoOf(MIRROR)).toBe('g-digital-by-garrigues/n8n-nodes-test');
    expect(ownerRepoOf(`${MIRROR}.git`)).toBe('g-digital-by-garrigues/n8n-nodes-test');
    expect(ownerRepoOf(`${MIRROR}/`)).toBe('g-digital-by-garrigues/n8n-nodes-test');
  });
});

describe('the registry accepts only a URL n8n and npm can both follow', () => {
  const entry = (n8n_mirror_repo_url: string) =>
    mcpEntrySchema.safeParse({ repo_url: SOURCE, n8n_mirror_repo_url }).success;

  it('accepts a plain GitHub repository URL, and no mirror at all', () => {
    expect(entry(MIRROR)).toBe(true);
    expect(mcpEntrySchema.safeParse({ repo_url: SOURCE }).success).toBe(true);
  });

  it.each([
    ['another host — n8n resolves the source from github.com only', 'https://gitlab.com/garrigues/n8n-nodes-test'],
    ['a .git suffix — npm compares repository.url with the publishing repo', `${MIRROR}.git`],
    ['a trailing slash', `${MIRROR}/`],
    ['a path inside a repository — the point is a repository of its own', `${SOURCE}/tree/main/n8n-node`],
  ])('refuses %s', (_why, url) => {
    expect(entry(url)).toBe(false);
  });
});

describe('applyMirrorRouting — who may publish the node', () => {
  const all = (): Set<string> => new Set(['npm', 'docker-hub', 'mcp-publisher', 'n8n']);

  it('changes nothing for a product without a mirror', () => {
    const run = all();
    expect(applyMirrorRouting(run, { mirrorRepoUrl: undefined, callerRepository: 'x/y', dryRun: false })).toEqual({
      callerIsMirror: false,
    });
    expect([...run]).toEqual(['npm', 'docker-hub', 'mcp-publisher', 'n8n']);
  });

  it('lets the mirror publish the node and only the node', () => {
    const run = all();
    const result = applyMirrorRouting(run, {
      mirrorRepoUrl: MIRROR,
      callerRepository: 'g-digital-by-Garrigues/n8n-nodes-test',
      dryRun: false,
    });
    expect(result.callerIsMirror).toBe(true);
    expect([...run]).toEqual(['n8n']);
  });

  it('keeps the node out of a real publish started anywhere else', () => {
    const run = all();
    applyMirrorRouting(run, { mirrorRepoUrl: MIRROR, callerRepository: 'g-digital-by-Garrigues/Test_MCP', dryRun: false });
    expect([...run]).toEqual(['npm', 'docker-hub', 'mcp-publisher']);
  });

  it('does not resurrect a node the ledger already recorded as published', () => {
    const run = new Set(['smithery']); // n8n succeeded earlier, so it is not due
    applyMirrorRouting(run, {
      mirrorRepoUrl: MIRROR,
      callerRepository: 'g-digital-by-Garrigues/n8n-nodes-test',
      dryRun: false,
    });
    expect([...run]).toEqual([]);
  });

  it('leaves a dry-run alone: the gates run, nothing is published', () => {
    const run = all();
    applyMirrorRouting(run, { mirrorRepoUrl: MIRROR, callerRepository: 'g-digital-by-Garrigues/MCP_Market_Distribution', dryRun: true });
    expect(run.has('n8n')).toBe(true);
    expect(run.has('npm')).toBe(true);
  });
});

describe('the mirror is an exact copy of the folder', () => {
  let root: string;
  let source: string;
  let mirror: string;
  const write = async (dir: string, rel: string, content: string): Promise<void> => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  };
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-mirror-'));
    source = path.join(root, 'n8n-node');
    mirror = path.join(root, 'mirror');
    await write(source, 'package.json', '{"version":"2.1.3"}');
    await write(source, 'nodes/Test/Test.node.ts', 'export const a = 1;\n');
    await write(source, '.github/workflows/publish.yml', 'name: Publish\n');
    await write(mirror, '.git/HEAD', 'ref: refs/heads/main\n');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reports what is missing, what is extra and what differs', async () => {
    await write(mirror, 'package.json', '{"version":"2.1.2"}');
    await write(mirror, 'tsup.config.ts', '// left over from the previous layout\n');
    const diff = await compareTrees(source, mirror);
    expect(diff).toEqual({
      missing: ['.github/workflows/publish.yml', 'nodes/Test/Test.node.ts'],
      extra: ['tsup.config.ts'],
      changed: ['package.json'],
    });
    expect(isIdentical(diff)).toBe(false);
    expect(describeDifference(diff)).toContain('only in the mirror: tsup.config.ts');
  });

  it('sync makes them identical: adds, overwrites and removes, and leaves .git alone', async () => {
    await write(mirror, 'package.json', '{"version":"2.1.2"}');
    await write(mirror, 'old/dir/leftover.ts', '// gone from the folder\n');
    await syncMirror(source, mirror);
    expect(isIdentical(await compareTrees(source, mirror))).toBe(true);
    expect(await fs.readFile(path.join(mirror, '.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    await expect(fs.stat(path.join(mirror, 'old'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a second sync changes nothing', async () => {
    await syncMirror(source, mirror);
    expect(isIdentical(await syncMirror(source, mirror))).toBe(true);
  });

  it('build output and installed dependencies are never part of the comparison', async () => {
    await syncMirror(source, mirror);
    await write(source, 'node_modules/x/index.js', 'x');
    await write(mirror, 'dist/nodes/Test/Test.node.js', 'y');
    expect(isIdentical(await compareTrees(source, mirror))).toBe(true);
  });

  it('a one-byte difference is a difference', async () => {
    await syncMirror(source, mirror);
    await write(mirror, 'nodes/Test/Test.node.ts', 'export const a = 2;\n');
    expect((await compareTrees(source, mirror)).changed).toEqual(['nodes/Test/Test.node.ts']);
  });
});

describe('the tree of a node with its own repository', () => {
  let outputDir: string;
  let licensePath: string;
  beforeEach(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-mirror-tree-'));
    licensePath = path.join(outputDir, '..', `LICENSE-${path.basename(outputDir)}`);
    await fs.writeFile(licensePath, 'MIT License\n\nCopyright (c) g-digital\n');
  });
  afterEach(async () => {
    await fs.rm(outputDir, { recursive: true, force: true });
    await fs.rm(licensePath, { force: true });
  });
  const read = (rel: string): Promise<string> => fs.readFile(path.join(outputDir, rel), 'utf8');
  // The front-page text is per product and lives in templates/n8n-adapter/about/;
  // the fictional product of these tests brings its own.
  const ABOUT = '**Trust services for your n8n workflows.** Test certifies things.\n\n## Why Test\n\n- Because.';
  const render = async (s: N8nNodeSpec): Promise<string[]> =>
    (await generateN8nNode({ spec: s, outputDir, sourceLicenseAbsPath: licensePath, aboutMarkdown: ABOUT }))
      .filesWritten;

  it('points the package at its own repository — what npm and n8n both check', async () => {
    await render(spec({ nodeRepoUrl: MIRROR }));
    const pkg = JSON.parse(await read('package.json')) as Json;
    expect(pkg.repository).toEqual({ type: 'git', url: MIRROR });
    expect(pkg.homepage).toBe(`${MIRROR}#readme`);
    // Everything the user is sent to is the node's own repository.
    expect(pkg.bugs).toEqual({ url: `${MIRROR}/issues` });
    expect(pkg.name).toBe('@g-digital/n8n-nodes-test');
  });

  it('is built and linted with n8n\'s CLI, as n8n-nodes-starter is', async () => {
    const files = await render(spec({ nodeRepoUrl: MIRROR }));
    const pkg = JSON.parse(await read('package.json')) as Json;
    expect(pkg.scripts.build).toBe('n8n-node build');
    expect(pkg.scripts.lint).toBe('n8n-node lint');
    expect(pkg.devDependencies['@n8n/node-cli']).toBeDefined();
    expect(pkg.devDependencies.tsup).toBeUndefined();
    expect(pkg.devDependencies.copyfiles).toBeUndefined();
    // n8n-workflow is a peer only, as in the starter. Pinned as a devDependency at
    // ^1.79 it resolved to 1.x beside the 3.x that n8n's CLI brings, and 1.x drags in
    // an isolated-vm with no build for Node 26: `npm ci` failed in the mirror's first
    // CI run (2026-12-03), where `lts/*` had become Node 26.
    expect(pkg.devDependencies['n8n-workflow']).toBeUndefined();
    expect(pkg.peerDependencies['n8n-workflow']).toBe('*');
    // tsup.config.ts is what n8n's lint reads as two hardcoded secrets.
    expect(files).not.toContain('tsup.config.ts');
    // The codex file is not a TypeScript input: tsc only emits it when it is listed.
    expect(JSON.parse(await read('tsconfig.json')).include).toContain('nodes/**/*.json');
  });

  it('carries the lint configuration n8n\'s strict mode demands, byte for byte', async () => {
    await render(spec({ nodeRepoUrl: MIRROR }));
    expect(await read('eslint.config.mjs')).toBe(
      "import { config } from '@n8n/node-cli/eslint';\n\nexport default config;\n",
    );
  });

  it('carries what a repository needs at its root', async () => {
    const files = await render(spec({ nodeRepoUrl: MIRROR }));
    expect(files).toEqual(
      expect.arrayContaining(['LICENSE', '.gitignore', '.github/workflows/ci.yml', '.github/workflows/publish.yml']),
    );
    expect(await read('LICENSE')).toContain('MIT License');
    expect(await read('.gitignore')).toBe('dist\nnode_modules\n');
  });

  it('publishes through the pipeline, node track only, with the permissions provenance needs', async () => {
    await render(spec({ nodeRepoUrl: MIRROR }));
    const workflow = await read('.github/workflows/publish.yml');
    expect(workflow).toContain('uses: g-digital-by-Garrigues/MCP_Market_Distribution/.github/workflows/publish.yml@main');
    expect(workflow).toContain('mcp_name: test');
    expect(workflow).toContain('track: b');
    expect(workflow).toContain('id-token: write');
    // GitHub expressions must survive the template engine untouched.
    expect(workflow).toContain('version: ${{ needs.prepare.outputs.version }}');
    expect(workflow).toContain('dry_run: ${{ inputs.dry_run == true }}');
    expect(workflow).not.toContain('\\{{');
  });

  it('sends the credential and codex documentation links to its own README', async () => {
    await render(spec({ nodeRepoUrl: MIRROR }));
    expect(await read('credentials/TestApi.credentials.ts')).toContain(`documentationUrl = '${MIRROR}#credentials';`);
    const codex = JSON.parse(await read('nodes/Test/Test.node.json')) as Json;
    expect(codex.resources.credentialDocumentation[0].url).toBe(`${MIRROR}#credentials`);
    expect(codex.resources.primaryDocumentation[0].url).toBe(`${MIRROR}#readme`);
  });

  it('opens its README with the product, in place of the one-line package description', async () => {
    await render(spec({ nodeRepoUrl: MIRROR }));
    const readme = await read('README.md');
    expect(readme.startsWith(`# Test — n8n connector\n\n${ABOUT}\n\n## Install`)).toBe(true);
    expect(readme).not.toContain('> Test connector for n8n.');
    expect(readme).toContain('\n## Credentials\n'); // the anchor the documentation links land on
  });

  it('says nothing in its README about how the package is built or where its code lives', async () => {
    // Hugo, 2026-12-03: "no hace falta mencionar ni el provenance ni que es un
    // subproducto de un mcp". The earlier draft closed with an "About this repository"
    // section that did both.
    await render(spec({ nodeRepoUrl: MIRROR }));
    const readme = await read('README.md');
    expect(readme).not.toContain('About this repository');
    expect(readme).not.toMatch(/provenance/i);
    expect(readme).not.toContain(SOURCE);
  });

  it('refuses to render a front page with no text of its own', async () => {
    await expect(
      generateN8nNode({ spec: spec({ nodeRepoUrl: MIRROR }), outputDir, sourceLicenseAbsPath: licensePath }),
    ).rejects.toThrow(/templates\/n8n-adapter\/about\/test\.md/);
  });

  it.each(['gocertius', 'ead-enterprise-suite', 'ead-factory'])(
    '%s has its front-page text, and it sells the product, not the plumbing',
    async (mcp) => {
      const about = await fs.readFile(path.join(REPO_ROOT, `templates/n8n-adapter/about/${mcp}.md`), 'utf8');
      expect(about).toMatch(/^\*\*Digital Trust services for your n8n workflows and AI agents\.\*\*/);
      for (const word of [/provenance/i, /\bMCP\b/, /mirror/i, /generated/i]) expect(about).not.toMatch(word);
      // It becomes part of a README whose top-level heading is the title.
      expect(about).not.toMatch(/^# /m);
    },
  );

  it('is rendered exactly as before when the node has no repository of its own', async () => {
    const files = await render(spec());
    expect(files).toContain('tsup.config.ts');
    for (const absent of ['LICENSE', '.gitignore', 'eslint.config.mjs', '.github/workflows/publish.yml']) {
      expect(files).not.toContain(absent);
    }
    const pkg = JSON.parse(await read('package.json')) as Json;
    expect(pkg.repository).toEqual({ type: 'git', url: SOURCE, directory: 'n8n-node' });
    expect(pkg.scripts.build).toContain('tsup');
    expect(pkg.bugs).toBeUndefined();
    const readme = await read('README.md');
    expect(readme.startsWith('# Test — n8n connector\n\n> Test connector for n8n.\n\nInstall this connector')).toBe(true);
    expect(readme).not.toContain(ABOUT);
    expect(await read('credentials/TestApi.credentials.ts')).toContain(`${SOURCE}/tree/main/n8n-node#credentials`);
  });

  describe('codex nodeVersion (n8n: "set nodeVersion to 2.0")', () => {
    const codexVersion = async (s: N8nNodeSpec): Promise<string> => {
      await render(s);
      return (JSON.parse(await read('nodes/Test/Test.node.json')) as { nodeVersion: string }).nodeVersion;
    };
    it('is 1.0 for a node with a single version', async () => {
      expect(await codexVersion(spec())).toBe('1.0');
    });
    it('follows the latest node version once an operation has been retired', async () => {
      const retired = {
        lastVersion: 1,
        retiredIn: '2.1.0',
        operation: { ...spec().operations[0]!, name: 'thing_delete', displayName: 'Delete Thing',
          properties: [{ ...spec().operations[0]!.properties[0]!, showForOperation: 'thing_delete' }] },
      };
      expect(await codexVersion(spec({ retiredOperations: [retired] }))).toBe('2.0');
    });
  });

  describe('copying the tree into the MCP repo folder', () => {
    let packageDir: string;
    beforeEach(async () => {
      packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8n-mirror-pkg-'));
    });
    afterEach(async () => {
      await fs.rm(packageDir, { recursive: true, force: true });
    });

    it('takes the root files along, so the folder and the mirror can be the same', async () => {
      const files = await render(spec({ nodeRepoUrl: MIRROR }));
      await copyN8nNodeSource(outputDir, packageDir);
      const diff = await compareTrees(outputDir, path.join(packageDir, 'n8n-node'));
      expect(isIdentical(diff), describeDifference(diff)).toBe(true);
      expect(files.length).toBeGreaterThan(8);
    });

    it('keeps the lockfile across a regeneration, and nothing else it did not write', async () => {
      await render(spec({ nodeRepoUrl: MIRROR }));
      const folder = path.join(packageDir, 'n8n-node');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'package-lock.json'), '{"lockfileVersion":3}');
      await fs.writeFile(path.join(folder, 'stale.ts'), '// from an older layout\n');
      await copyN8nNodeSource(outputDir, packageDir, { preserve: ['package-lock.json'] });
      expect(await fs.readFile(path.join(folder, 'package-lock.json'), 'utf8')).toBe('{"lockfileVersion":3}');
      await expect(fs.stat(path.join(folder, 'stale.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('Layer 1 gate', () => {
    const check = async (s: N8nNodeSpec, name: string) => {
      const result = await runTrackBLayer1({ mcpName: 'test', nodeDir: outputDir, spec: s, skipLinter: true });
      return result.checks.find((c) => c.name === name)!;
    };

    it('passes the tree the generator renders', async () => {
      const s = spec({ nodeRepoUrl: MIRROR });
      await render(s);
      expect((await check(s, 'file_layout')).passed).toBe(true);
      expect((await check(s, 'package_json')).passed).toBe(true);
    });

    it('fails a package that still points at the MCP repo — npm would refuse it at the last step', async () => {
      const s = spec({ nodeRepoUrl: MIRROR });
      await render(s);
      const pkgPath = path.join(outputDir, 'package.json');
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as Json;
      pkg.repository = { type: 'git', url: SOURCE, directory: 'n8n-node' };
      await fs.writeFile(pkgPath, JSON.stringify(pkg));
      const result = await check(s, 'package_json');
      expect(result.passed).toBe(false);
      expect(JSON.stringify(result.error)).toContain("repository.url must be the node's own repository");
      expect(JSON.stringify(result.error)).toContain('repository.directory must be absent');
    });

    it('fails a tree without the workflow that publishes it', async () => {
      const s = spec({ nodeRepoUrl: MIRROR });
      await render(s);
      await fs.rm(path.join(outputDir, '.github'), { recursive: true });
      const result = await check(s, 'file_layout');
      expect(result.passed).toBe(false);
      expect(JSON.stringify(result.error)).toContain('.github/workflows/publish.yml');
    });
  });
});

describe('the real registry', () => {
  it('declares a mirror for each of the three products', async () => {
    const { loadN8nMirrorRepoUrl } = await import('../../../../src/adapters/n8n-adapter/n8n-mirror.js');
    expect(await loadN8nMirrorRepoUrl(REPO_ROOT, 'gocertius')).toBe(
      'https://github.com/g-digital-by-Garrigues/n8n-nodes-gocertius',
    );
    expect(await loadN8nMirrorRepoUrl(REPO_ROOT, 'ead-enterprise-suite')).toBe(
      'https://github.com/g-digital-by-Garrigues/n8n-nodes-ead-enterprise-suite',
    );
    expect(await loadN8nMirrorRepoUrl(REPO_ROOT, 'ead-factory')).toBe(
      'https://github.com/g-digital-by-Garrigues/n8n-nodes-ead-factory',
    );
    expect(await loadN8nMirrorRepoUrl(REPO_ROOT, 'no-such-product')).toBeUndefined();
  });
});
