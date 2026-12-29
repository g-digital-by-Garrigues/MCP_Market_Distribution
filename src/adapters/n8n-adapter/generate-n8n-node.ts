import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Handlebars from 'handlebars';
import type { N8nNodeSpec } from './types.js';
import { buildNodeVersionView } from './version-view.js';

// Story 5.1c: render the Handlebars templates under templates/n8n-adapter/
// against a `N8nNodeSpec` and write the resulting n8n community node
// source tree to disk. Output layout follows n8n's loader convention:
//   <outputDir>/
//   ├── package.json
//   ├── tsconfig.json
//   ├── README.md
//   ├── index.ts
//   ├── nodes/<ClassName>/<ClassName>.node.ts
//   └── credentials/<ClassName>Api.credentials.ts
//
// The orchestrator is intentionally pure: caller passes the spec + a
// destination path; we write the files atomically (mkdir-p, then write)
// and return the list of relative paths we wrote so callers can pipe it
// into a release report.

const TEMPLATES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'templates',
  'n8n-adapter',
);

// Register Handlebars helpers once. `json` is the workhorse — wraps a
// value in JSON.stringify so single quotes inside descriptions don't
// blow up TS. SafeString avoids Handlebars double-escaping the result.
let helpersRegistered = false;
function registerHelpers(): void {
  if (helpersRegistered) return;
  Handlebars.registerHelper('json', (value: unknown) => new Handlebars.SafeString(JSON.stringify(value)));
  // Story 12.2 (Epic 12): 'eq' helper for authStyle comparisons in node.ts.hbs
  Handlebars.registerHelper('eq', (a: unknown, b: unknown) => a === b);
  // 'safe' helper: returns a SafeString so the value is NOT HTML-escaped.
  // Used for pre-rendered string fragments like stubSuffix (', stub: true' or '').
  Handlebars.registerHelper('safe', (value: unknown) => new Handlebars.SafeString(String(value ?? '')));
  // Story 18.4 (FR62): 'mdCell' encodes an authored string for a markdown TABLE
  // CELL — the one README surface whose syntax the text can collide with. The
  // emitted tool descriptions document enum states inline ('COMPLETED|IN_PROCESS
  // |ERROR'), and a bare '|' splits the 2-column Operations row into 5 cells, so
  // every renderer drops the surplus and the sentence is truncated mid-word in
  // the published connector README.
  //
  // Two of the three transforms are an ENCODING, one is not, and the difference
  // matters to whoever reads this next:
  //   - backslash and '|' are ESCAPED, and unescaping restores the authored bytes;
  //   - '\r?\n' -> ' ' is a deliberate LOSSY FLATTENING with no inverse, forced by
  //     the markdown grammar (a table row IS one line). A reader cannot recover
  //     where the line breaks were, so never treat mdCell output as a round-trip
  //     of the authored text.
  // The flattening is a no-op on the descriptions emitted today — the three
  // published connector READMEs have no spilled line in their Operations table,
  // so no description carries a newline — and it exists so that the day one does,
  // the table survives instead of the row being torn in half.
  // Order matters — backslashes first (otherwise the '\' we add for '|' would be
  // re-escaped), then the delimiter, then newlines.
  // SafeString follows the 'safe' precedent above; templates are compiled with
  // noEscape so a raw string would behave identically, but the type states intent.
  Handlebars.registerHelper(
    'mdCell',
    (value: unknown) =>
      new Handlebars.SafeString(
        String(value ?? '')
          .replace(/\\/g, '\\\\')
          .replace(/\|/g, '\\|')
          .replace(/\r?\n/g, ' '),
      ),
  );
  helpersRegistered = true;
}

interface CompiledTemplates {
  packageJson: HandlebarsTemplateDelegate<unknown>;
  tsconfig: HandlebarsTemplateDelegate<unknown>;
  tsupConfig: HandlebarsTemplateDelegate<unknown>;
  readme: HandlebarsTemplateDelegate<unknown>;
  index: HandlebarsTemplateDelegate<unknown>;
  node: HandlebarsTemplateDelegate<unknown>;
  credentials: HandlebarsTemplateDelegate<unknown>;
  nodeJson: HandlebarsTemplateDelegate<unknown>;
  // mcp-server-entry.ts.hbs removed in Story 12.2 (Epic 12):
  // REST-direct architecture no longer bundles the MCP subprocess.
}

let cachedTemplates: CompiledTemplates | null = null;

async function loadTemplate(name: string): Promise<HandlebarsTemplateDelegate<unknown>> {
  const raw = await fs.readFile(path.join(TEMPLATES_DIR, name), 'utf8');
  return Handlebars.compile(raw, { noEscape: true });
}

async function loadTemplates(): Promise<CompiledTemplates> {
  registerHelpers();
  if (cachedTemplates) return cachedTemplates;
  const [packageJson, tsconfig, tsupConfig, readme, index, node, credentials, nodeJson] = await Promise.all([
    loadTemplate('package.json.hbs'),
    loadTemplate('tsconfig.json.hbs'),
    loadTemplate('tsup.config.ts.hbs'),
    loadTemplate('README.md.hbs'),
    loadTemplate('index.ts.hbs'),
    loadTemplate('node.ts.hbs'),
    loadTemplate('credentials.ts.hbs'),
    loadTemplate('node.json.hbs'),
  ]);
  cachedTemplates = { packageJson, tsconfig, tsupConfig, readme, index, node, credentials, nodeJson };
  return cachedTemplates;
}

export interface GenerateN8nNodeOptions {
  spec: N8nNodeSpec;
  /** Absolute path where the n8n node source tree should be written. */
  outputDir: string;
  /**
   * Absolute path to the source MCP's logo PNG to bundle as the n8n
   * node icon. When set (and spec.iconBundled === true), the generator
   * copies this file to `nodes/<className>/icon.png` and the template
   * emits `icon: 'file:icon.png'` on the n8n description. n8n's
   * catalogue UI + workflow editor render this thumbnail next to the
   * displayName instead of the generic-box default.
   */
  sourceLogoAbsPath?: string;
  /**
   * Absolute path to the logo's dark-theme variant. Copied next to the icon as
   * `spec.iconDarkFile` when the spec declares one. Unlike the icon itself this is
   * not best-effort: a spec that declares a dark icon makes the node reference it, so
   * a missing file fails the build instead of shipping a broken reference.
   */
  sourceLogoDarkAbsPath?: string;
  /**
   * Absolute path to the source MCP's LICENSE. Written into the tree only for a node
   * with its own repository (`spec.nodeRepoUrl`), where the README's licence link has
   * to resolve at the repository root.
   */
  sourceLicenseAbsPath?: string;
  /**
   * The front-page text of a node with its own repository: what the product is and
   * why to use it, written for an n8n user. Defaults to
   * `templates/n8n-adapter/about/<mcp>.md`. Injected by tests.
   */
  aboutMarkdown?: string;
  /** Optional: clear the output dir first. Defaults to true. */
  clean?: boolean;
}

const MIRROR_TEMPLATES_DIR = path.join(TEMPLATES_DIR, 'mirror');
const REPO_ROOT = path.resolve(TEMPLATES_DIR, '..', '..');

// The AI-agent guide a node's README points at. It lives in this repository's docs;
// a node with its own repository carries a copy, so its README links to a file beside
// it instead of sending the reader to the pipeline's repository.
const AGENT_GUIDES: Readonly<Record<string, string>> = {
  gocertius: 'docs/n8n-agent-workflows/gocertius-ead-system-prompt.md',
  'ead-enterprise-suite': 'docs/n8n-agent-workflows/gocertius-ead-system-prompt.md',
};
const AGENT_GUIDE_REL = 'docs/ai-agent-system-prompt.md';

// The two README lines that point at the full guide, exactly as they have always been
// rendered for a node published from the MCP repo.
const LEGACY_GUIDE_LINE = "**\u2192 Full system prompt and workflow guide:** [`@g-digital/n8n-agent-system-prompt`](https://www.npmjs.com/package/@g-digital/mcp-gocertius) \u2014 see the `docs/n8n-agent-workflows/gocertius-ead-system-prompt.md` in [MCP_Market_Distribution](https://github.com/g-digital-by-Garrigues/MCP_Market_Distribution/blob/main/docs/n8n-agent-workflows/gocertius-ead-system-prompt.md).";
const LEGACY_GUIDE_SNIPPET_LINE = "See the full lifecycle guide at: https://github.com/g-digital-by-Garrigues/MCP_Market_Distribution/blob/main/docs/n8n-agent-workflows/gocertius-ead-system-prompt.md";

/**
 * The per-operation base prefixes, grouped by prefix in order of first appearance.
 *
 * node.ts.hbs writes them manager by manager and derives the per-operation lookup at
 * load time. Written as `'<operation>': '<prefix>'` pairs they tripped n8n's lint:
 * `@n8n/community-nodes/no-hardcoded-secrets` flags a string of 16 characters or more
 * that contains a `/` when the name it is assigned to looks like a credential, and
 * `'signature_certificate_generate': '/signature-manager'` is exactly that ("certificate";
 * "key", "auth" and "token" would do it too). The rule is an error in the lint a node's
 * own repository runs and n8n's reviewers run. Empty when the product has no prefixes:
 * the template then renders the empty table it always has.
 */
export function groupByBasePrefix(
  entries: N8nNodeSpec['operationBasePrefix'],
): Array<{ prefix: string; operations: string[] }> {
  const groups = new Map<string, string[]>();
  for (const { operation, prefix } of entries ?? []) {
    const group = groups.get(prefix);
    if (group) group.push(operation);
    else groups.set(prefix, [operation]);
  }
  return [...groups].map(([prefix, operations]) => ({ prefix, operations }));
}

/**
 * The two README lines that tell an AI agent what the node covers, built from the
 * operations it has. They used to be one fixed text written for GoCertius and the
 * Suite, so EAD Factory's README promised "dossier certification" and told the agent
 * to poll after `evidence_seal` and `dossier_certify` — operations it does not have —
 * and never named the one of its own that is asynchronous, `evidence_group_close`.
 * For GoCertius and the Suite the result is the text they have always carried.
 */
function agentLines(spec: N8nNodeSpec): { agentCoverage: string; agentAsyncAfter: string } {
  const has = (name: string): boolean => spec.operations.some((op) => op.name === name);
  const any = (re: RegExp): boolean => spec.operations.some((op) => re.test(op.name));
  const withChat = (items: string[], chat: string): string => {
    const base = items.join(', ');
    if (!spec.hasChat) return base;
    return base ? `${base}, and ${chat}` : chat;
  };
  return {
    agentCoverage: withChat(
      [
        ...(any(/evidence/) ? ['evidence creation'] : []),
        ...(any(/^notification_/) ? ['certified notifications'] : []),
        ...(any(/signature/) ? ['signature processes'] : []),
        ...(has('dossier_certify') ? ['dossier certification'] : []),
      ],
      'certified chats',
    ),
    agentAsyncAfter: withChat(
      [
        ...(has('evidence_seal') ? ['evidence_seal'] : []),
        ...(has('evidence_group_close') ? ['evidence_group_close'] : []),
        ...(has('dossier_certify') ? ['dossier_certify'] : []),
        ...(has('activate_signature_request') ? ['signature activation'] : []),
      ],
      'chat certification',
    ),
  };
}

/** What README.md.hbs needs beyond the spec: the opening text, the guide links and the agent lines. */
async function buildReadmeView(
  spec: N8nNodeSpec,
  aboutMarkdown: string | undefined,
): Promise<{
  aboutMarkdown?: string;
  agentGuideBlock: string;
  agentGuideSnippetLine: string;
  agentCoverage: string;
  agentAsyncAfter: string;
}> {
  if (!spec.nodeRepoUrl) {
    return {
      ...agentLines(spec),
      agentGuideBlock: `${LEGACY_GUIDE_LINE}\n\n`,
      agentGuideSnippetLine: `${LEGACY_GUIDE_SNIPPET_LINE}\n`,
    };
  }
  const hasGuide = AGENT_GUIDES[spec.nodeName] !== undefined;
  return {
    ...agentLines(spec),
    aboutMarkdown: aboutMarkdown ?? (await loadAbout(spec)),
    agentGuideBlock: hasGuide
      ? `**→ Full system prompt and workflow guide:** [\`${AGENT_GUIDE_REL}\`](./${AGENT_GUIDE_REL}).\n\n`
      : '',
    agentGuideSnippetLine: hasGuide
      ? `See the full lifecycle guide at: ${spec.nodeRepoUrl}/blob/main/${AGENT_GUIDE_REL}\n`
      : '',
  };
}
const ABOUT_DIR = path.join(TEMPLATES_DIR, 'about');

/**
 * The README of a node with its own repository is that repository's front page, so
 * it opens with the product, not with a one-line package description. The text is
 * authored per product — commercial copy, approved by the product owner — and kept in
 * templates/n8n-adapter/about/<mcp>.md. It says what the product does for an n8n user.
 * It does not say how the package is built or where its code is maintained: that is
 * our plumbing, not the reader's concern (Hugo, 2026-12-03).
 *
 * Required: a front page with no text of its own is what this replaces.
 */
async function loadAbout(spec: N8nNodeSpec): Promise<string> {
  const aboutPath = path.join(ABOUT_DIR, `${spec.nodeName}.md`);
  try {
    return (await fs.readFile(aboutPath, 'utf8')).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throw new Error(
      `'${spec.nodeName}' publishes its n8n node from its own repository, so its README is a front page and needs its opening text: write templates/n8n-adapter/about/${spec.nodeName}.md (what the product does for an n8n user; see gocertius.md).`,
    );
  }
}

/**
 * What a repository needs at its root and a folder inside another repository does
 * not: the licence, the lint configuration n8n's CLI demands byte for byte in strict
 * mode, an ignore file, and the two workflows. They are part of the generated tree —
 * so they also sit, inert, in the MCP repo's `n8n-node/` — because the mirror is
 * defined as an exact copy of that folder. Anything the mirror had on top of it
 * would be a difference nobody generated and nothing checks.
 */
async function mirrorOnlyFiles(
  spec: N8nNodeSpec,
  sourceLicenseAbsPath: string | undefined,
): Promise<Array<{ rel: string; content: string }>> {
  const read = (name: string): Promise<string> => fs.readFile(path.join(MIRROR_TEMPLATES_DIR, name), 'utf8');
  registerHelpers();
  const publishWorkflow = Handlebars.compile(await read('publish.yml.hbs'), { noEscape: true });
  const files = [
    { rel: 'eslint.config.mjs', content: await read('eslint.config.mjs') },
    { rel: '.gitignore', content: await read('gitignore') },
    { rel: '.github/workflows/ci.yml', content: await read('ci.yml') },
    { rel: '.github/workflows/publish.yml', content: publishWorkflow(spec) },
  ];
  if (sourceLicenseAbsPath) {
    try {
      files.push({ rel: 'LICENSE', content: await fs.readFile(sourceLicenseAbsPath, 'utf8') });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return files;
}

/**
 * A node with its own repository does not present itself as a by-product of an MCP
 * server (Hugo, 2026-12-03): nothing a user or a reviewer reads in it says "MCP" —
 * README, descriptions shown in n8n, package metadata, source comments. Two things are
 * exempt because they are facts, not presentation: the names of fields the node really
 * has (the text must say exactly what the user sees), and the two lines of the publish
 * workflow that name the pipeline's repository and its `mcp_name` input.
 *
 * It fails the build instead of rewording on its own: a text authored upstream that
 * mentions the MCP needs a human to decide what n8n shows, in
 * templates/n8n-adapter/wording/<mcp>.json (see n8n-wording.ts).
 */
export function assertNoMcpMention(files: ReadonlyArray<{ rel: string; content: string }>, spec: N8nNodeSpec): void {
  const fieldNames = new Set<string>();
  const collect = (...names: Array<string | undefined>): void => {
    for (const n of names) if (n && /mcp/i.test(n)) fieldNames.add(n);
  };
  for (const op of [...spec.operations, ...(spec.retiredOperations ?? []).map((r) => r.operation)]) {
    for (const p of [...op.properties, ...(op.additionalFields ?? [])]) collect(p.name, p.displayName);
  }
  for (const c of spec.credentials) collect(c.propName, c.displayName);
  const withoutFieldNames = (line: string): string =>
    [...fieldNames].sort((a, b) => b.length - a.length).reduce((text, name) => text.split(name).join(''), line);

  const PIPELINE_REFERENCE = /^\s*(uses: g-digital-by-Garrigues\/MCP_Market_Distribution\/\.github\/workflows\/publish\.yml@main|mcp_name: [a-z0-9-]+)\s*$/;
  const found: string[] = [];
  for (const { rel, content } of files) {
    const isPublishWorkflow = rel === '.github/workflows/publish.yml';
    content.split('\n').forEach((line, i) => {
      if (isPublishWorkflow && PIPELINE_REFERENCE.test(line)) return;
      if (/mcp/i.test(withoutFieldNames(line))) {
        const at = line.search(/mcp/i);
        found.push(`${rel}:${i + 1}: …${line.slice(Math.max(0, at - 50), at + 50).trim()}…`);
      }
    });
  }
  if (found.length === 0) return;
  throw new Error(
    `The n8n node of '${spec.nodeName}' is published from its own repository and must not mention MCP in anything a user or reviewer reads, but it does in ${found.length} place${found.length === 1 ? '' : 's'}:\n  ${found.slice(0, 12).join('\n  ')}${found.length > 12 ? `\n  … and ${found.length - 12} more` : ''}\n` +
      `If the text is the pipeline's, reword the template. If it is in the README's "Upgrading" section, it comes from the N8N_UPGRADE span of the product's .github/RELEASE_NOTES.md: name the fields as n8n shows them. If it was authored upstream (an operation or node description), add its n8n wording to templates/n8n-adapter/wording/${spec.nodeName}.json.`,
  );
}

export interface GenerateN8nNodeResult {
  /** Files written, relative to outputDir, sorted lexicographically. */
  filesWritten: string[];
}

export async function generateN8nNode(opts: GenerateN8nNodeOptions): Promise<GenerateN8nNodeResult> {
  const { spec, outputDir, clean = true } = opts;
  if (clean) {
    await fs.rm(outputDir, { recursive: true, force: true });
  }
  await fs.mkdir(outputDir, { recursive: true });

  const tpl = await loadTemplates();
  // The node template renders its version list and per-version dropdowns from a view
  // derived here, so the spec keeps describing WHAT the node offers and not how
  // n8n's versioning is spelled.
  const nodeContext = {
    // nodeGeneratesId: only a node that has such an operation carries the check.
    createWithIdInPath: spec.operations.some(
      (op) => /_(create|add)$/.test(op.name) && op.httpUrlTemplate.includes('{id}'),
    ),
    ...spec,
    ...buildNodeVersionView(spec),
    operationsByBasePrefix: groupByBasePrefix(spec.operationBasePrefix),
  };

  const writes: Array<{ rel: string; content: string }> = [
    { rel: 'package.json', content: tpl.packageJson(spec) },
    { rel: 'tsconfig.json', content: tpl.tsconfig(spec) },
    // A node with its own repository is built with n8n's CLI, as n8n-nodes-starter
    // is: n8n's lint, run over a whole repository, reads tsup.config.ts as two
    // hardcoded secrets (its `entry` map) and fails.
    ...(spec.nodeRepoUrl ? [] : [{ rel: 'tsup.config.ts', content: tpl.tsupConfig(spec) }]),
    { rel: 'README.md', content: tpl.readme({ ...spec, ...(await buildReadmeView(spec, opts.aboutMarkdown)) }) },
    ...(spec.nodeRepoUrl && AGENT_GUIDES[spec.nodeName]
      ? [{ rel: AGENT_GUIDE_REL, content: await fs.readFile(path.join(REPO_ROOT, AGENT_GUIDES[spec.nodeName]!), 'utf8') }]
      : []),
    { rel: 'index.ts', content: tpl.index(spec) },
    {
      rel: path.posix.join('nodes', spec.className, `${spec.className}.node.ts`),
      content: tpl.node(nodeContext),
    },
    {
      rel: path.posix.join('credentials', `${spec.credentialClassName}.credentials.ts`),
      content: tpl.credentials(spec),
    },
    {
      rel: path.posix.join('nodes', spec.className, `${spec.className}.node.json`),
      content: tpl.nodeJson(nodeContext),
    },
    ...(spec.nodeRepoUrl ? await mirrorOnlyFiles(spec, opts.sourceLicenseAbsPath) : []),
  ];

  if (spec.nodeRepoUrl) assertNoMcpMention(writes, spec);

  // Sorted so the `filesWritten` output is deterministic regardless of
  // platform fs.readdir ordering — tests can snapshot it.
  writes.sort((a, b) => a.rel.localeCompare(b.rel));

  for (const { rel, content } of writes) {
    const absolute = path.join(outputDir, rel);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
  }

  const filesWritten = writes.map((w) => w.rel);

  // Icon: copy the source MCP's logo to nodes/<Class>/icon.<ext> so
  // n8n's `description.icon = 'file:icon.<ext>'` resolves at runtime.
  // We normalise the destination filename to `spec.iconFile` (icon.png or
  // icon.svg — n8n review 2026-07 prefers SVG), so the manifest reference is
  // deterministic and matches what the templates emit. Best-effort: when
  // sourceLogoAbsPath is unset OR the source file is missing, we silently skip —
  // the template falls back to no-icon and n8n shows the generic box (still
  // functional, just less branded).
  // Story 15.2: the credential class needs its own `icon` too (the n8n linter's
  // cred-class-field-icon-missing / icon-validation), and n8n resolves a credential
  // icon relative to the credential file — so the logo is copied to BOTH places
  // rather than reached for across directories.
  if (spec.iconBundled && opts.sourceLogoAbsPath) {
    const iconName = spec.iconFile ?? 'icon.png';
    const iconRels = [
      path.posix.join('nodes', spec.className, iconName),
      path.posix.join('credentials', iconName),
    ];
    for (const iconRel of iconRels) {
      const iconAbs = path.join(outputDir, iconRel);
      try {
        await fs.mkdir(path.dirname(iconAbs), { recursive: true });
        await fs.copyFile(opts.sourceLogoAbsPath, iconAbs);
        filesWritten.push(iconRel);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    if (spec.iconDarkFile) {
      if (!opts.sourceLogoDarkAbsPath) {
        throw new Error(
          `The node of '${spec.nodeName}' declares a dark icon (${spec.iconDarkFile}) but no dark logo was given to copy. It comes from .distribution.yaml#logo_svg_dark_path.`,
        );
      }
      for (const dir of [path.posix.join('nodes', spec.className), 'credentials']) {
        const rel = path.posix.join(dir, spec.iconDarkFile);
        await fs.mkdir(path.dirname(path.join(outputDir, rel)), { recursive: true });
        // No ENOENT escape here: the templates already reference this file.
        await fs.copyFile(opts.sourceLogoDarkAbsPath, path.join(outputDir, rel));
        filesWritten.push(rel);
      }
    }
    filesWritten.sort((a, b) => a.localeCompare(b));
  }

  return { filesWritten };
}

/**
 * Copies the generated TypeScript source files from outputDir into
 * <packageDir>/n8n-node/ so that the source MCP repository contains
 * the exact TypeScript that produced the published npm package.
 *
 * This satisfies the n8n Creator Portal source-verifiability requirement:
 * npm view <pkg> repository must resolve to a repo whose source tree builds
 * the published package. The package.json.hbs sets "directory": "n8n-node"
 * on the repository field to point reviewers at this subdirectory.
 *
 * Files copied: all .ts, .json (non-dist), and source assets.
 * Files excluded: dist/, node_modules/, *.js, .spec.json.
 */
export async function copyN8nNodeSource(
  outputDir: string,
  packageDir: string,
  opts: { preserve?: readonly string[] } = {},
): Promise<void> {
  const targetDir = path.join(packageDir, 'n8n-node');
  // Files the generator does not produce but the folder keeps across regenerations
  // — the lockfile of a node with its own repository, written by `/prep-mcp`.
  const preserved: Array<{ rel: string; content: Buffer }> = [];
  for (const rel of opts.preserve ?? []) {
    try {
      preserved.push({ rel, content: await fs.readFile(path.join(targetDir, rel)) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.mkdir(targetDir, { recursive: true });

  // Walk outputDir and copy source files (no compiled output)
  async function copyDir(src: string, dest: string): Promise<void> {
    const entries = await fs.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      // Skip compiled output and dependencies
      if (['dist', 'node_modules', '.adapter-build.json', '.spec.json'].includes(entry.name)) continue;
      if (entry.isDirectory()) {
        await fs.mkdir(destPath, { recursive: true });
        await copyDir(srcPath, destPath);
      } else if (entry.isFile()) {
        // Copy TypeScript source, JSON config, and asset files — not compiled JS/maps.
        // Plus the root files of a node with its own repository (licence, ignore
        // file, lint configuration, workflows): everything the generator writes is
        // source, and only what it does not write is left out (a dry-run tarball).
        const ext = path.extname(entry.name);
        const isSource = ['.ts', '.json', '.png', '.svg', '.md', '.mjs', '.yml'].includes(ext);
        const isRootFile = entry.name === 'LICENSE' || entry.name === '.gitignore';
        if ((isSource || isRootFile) && !entry.name.endsWith('.js')) {
          await fs.copyFile(srcPath, destPath);
        }
      }
    }
  }

  await copyDir(outputDir, targetDir);
  for (const { rel, content } of preserved) {
    await fs.writeFile(path.join(targetDir, rel), content);
  }
}
