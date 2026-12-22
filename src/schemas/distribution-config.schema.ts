import { z } from 'zod';

// Schema for `.distribution.yaml` — the per-MCP publish config that lives
// at the root of each MCP's OWN public repo (e.g.
// g-digital-by-Garrigues/EAD-Factory-MCP). The pipeline clones that repo
// into pending-to-publish/<mcp_name>/ at workflow time (see
// actions/checkout-mcp-source/action.yml) and every consumer reads its
// per-MCP fields from there.
//
// This schema is the source of truth for those fields; the older
// mcp-pipeline.yaml registry now only carries `repo_url` per entry.

const KEBAB_CASE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const REVERSE_DNS = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+\/[A-Za-z][A-Za-z0-9-]*$/;
const NPM_SCOPE = /^@?[a-z0-9][a-z0-9._-]*$/;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const DOCKER_IMAGE_NAME = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const GIT_TAG_PREFIX = /^[A-Za-z0-9._-]+$/;

export const DEFAULT_GIT_TAG_PREFIX = 'v';

export const ALLOWED_LICENSES = ['MIT', 'Apache-2.0'] as const;
export type AllowedLicense = (typeof ALLOWED_LICENSES)[number];

const licenseSchema = z.enum(ALLOWED_LICENSES, {
  errorMap: () => ({
    message: `license must be one of: ${ALLOWED_LICENSES.join(', ')} (per FR14 Layer 1)`,
  }),
});

const trackATargetsSchema = z.union([
  z.literal('default'),
  z.array(z.string().regex(KEBAB_CASE)).min(1),
]);

const trackBTargetsSchema = z.array(z.string().regex(KEBAB_CASE));

const targetOverridesSchema = z.record(z.string(), z.unknown());

// Names reserved by RFC 2606 / RFC 6761, plus loopback. The hosted servers' plan uses
// `.example` addresses as stand-ins until the real ones are decided, and a version
// published to the official registry cannot be edited: a stand-in must stop here.
const PLACEHOLDER_HOST = /(^|\.)(example|invalid|test|localhost|example\.(com|net|org))$/i;

function isPublishableRemoteUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    !/[?#{}]/.test(value) &&
    url.hostname.includes('.') &&
    !/^[\d.]+$/.test(url.hostname) &&
    !PLACEHOLDER_HOST.test(url.hostname)
  );
}

const remoteMcpUrlSchema = z.string().refine(isPublishableRemoteUrl, {
  message:
    "remote_mcp_url must be the hosted server's public https URL (e.g. https://<host>/mcp), without credentials, " +
    'query, fragment or {placeholders}, and not a reserved name such as .example or localhost. Omit the field until the address is decided',
});

export const distributionConfigSchema = z
  .object({
    // Bumped when the .distribution.yaml shape changes in a non-backward
    // compatible way. v1 is the initial layout (post per-MCP-repo refactor).
    distribution_schema_version: z.literal(1),
    reverse_dns_name: z.string().regex(REVERSE_DNS, {
      message:
        "reverse_dns_name must match '<domain.tld>/<name>' (e.g., io.github.org/my-mcp)",
    }),
    npm_scope: z.string().regex(NPM_SCOPE, {
      message: "npm_scope must be a valid npm scope (e.g., '@g-digital' or 'g-digital')",
    }),
    npm_package_name: z.string().regex(NPM_PACKAGE_NAME, {
      message:
        "npm_package_name must be a valid npm package name (e.g., '@scope/name' or 'name')",
    }),
    docker_image_name: z.string().regex(DOCKER_IMAGE_NAME, {
      message: "docker_image_name must match '<org>/<image>' (e.g., gdigital/my-mcp)",
    }),
    license: licenseSchema,
    n8n_adapter_target_name: z.string().regex(KEBAB_CASE, {
      message: 'n8n_adapter_target_name must be a kebab-case string',
    }),
    credential_help_url: z.string().url({
      message: 'credential_help_url must be a valid URL',
    }),
    target_overrides: targetOverridesSchema,
    track_a_targets: trackATargetsSchema.optional(),
    track_b_targets: trackBTargetsSchema.optional(),
    // Per-MCP list of target ids the pipeline should NOT publish to.
    // Used to defer a store whose contract the pipeline doesn't yet
    // satisfy. Items should match canonical target ids from
    // src/schemas/target-ids.ts; an unknown id (e.g. `smithery`, retired
    // 2026-12 when Smithery closed its publishing) is simply ignored.
    skip_targets: z.array(z.string().min(1)).optional(),
    logo_path: z.string().min(1).optional(),
    // n8n verified-community review (2026-07) asks for SVG icons over PNG. This is
    // an n8n-ONLY, SVG-only pointer kept SEPARATE from logo_path on purpose:
    // logo_path is a PNG and stays one (it is the n8n fallback icon). When present,
    // the n8n adapter prefers this SVG (shipping `icon.svg` + `icon: 'file:icon.svg'`).
    logo_svg_path: z.string().min(1).optional(),
    // Dark-theme companion to logo_svg_path, emitted by generation since 2026-07-22 for
    // all three products. When a product carries both, the n8n node and its credential
    // declare `icon: { light, dark }` and ship `icon.svg` + `icon.dark.svg` — what
    // n8n's `icon-prefer-themed-variants` asks for. Generation had its half done in
    // July; the half that was missing until 2026-12 was ours (the templates).
    // One lesson stays attached to this field: the object is `.strict()`, and between
    // 2026-07-22 and 2026-09-02 a `.distribution.yaml` that carried it — before this
    // schema knew it — failed EVERY read with "Unrecognized key(s) in object:
    // 'logo_svg_dark_path'", taking prep/bump/publish down for all three products. A
    // field generation is going to emit has to be declared here BEFORE it propagates.
    logo_svg_dark_path: z.string().min(1).optional(),
    // The product's canonical API host, DECLARED by generation (agreed on #255,
    // 2026-09-15; first propagated with generator @3a1ff12, 2026-11-27). A string
    // when the product has one fixed host, YAML `null` when it has none. It is the
    // value `MCP_API_BASE_URL` pre-fills in install blocks and in the n8n
    // credential's `baseUrl` default (see src/utils/read-emitted-env-defaults.ts),
    // replacing the regex we used to run over the generator-owned
    // `src/tools/session_login.ts`. For a multi-manager product (EAD Factory) it is
    // the gateway ROOT; per-manager prefixes still come from manager_api_base_paths.
    // Optional so a tag cut before the field existed still parses; a product that
    // declares MCP_API_BASE_URL required and omits this fails loudly at the install
    // block, not here. Same `.strict()` lesson as logo_svg_dark_path above.
    api_base_url: z.string().url().nullable().optional(),
    // Public address of the MCP server EADTrust hosts for this product, declared by
    // generation (generator #145). It is the full MCP resource URL, the same value the
    // deployment carries in MCP_OAUTH_RESOURCE_URL. When present, server.json gets a
    // `remotes` entry next to the npm package; absent, nothing changes. Only for products
    // whose hosted server accepts a User Key (GoCertius, EAD Enterprise Suite).
    remote_mcp_url: remoteMcpUrlSchema.optional(),
    bundled_skills: z.array(z.string().min(1)).optional(),
    // Story 13.3 (FR53): per-manager API base-path prefixes for MULTI-MANAGER
    // products (e.g. EAD Factory: { evidence: '/digital-trust', signature:
    // '/signature-manager', notification: '/notifications' }). When present, the
    // generated n8n node treats the credential base URL as the gateway ROOT and
    // appends the prefix for the operation's manager, so ONE credential serves every
    // manager. Absent for single-API products (gocertius, ead-enterprise-suite) —
    // their credential base URL is used as-is. Keyed by the n8n resource/manager slug.
    manager_api_base_paths: z.record(z.string(), z.string()).optional(),
    // Story 13.6 (FR56): how GET query parameters are serialized. 'bracket' (default)
    // emits qs/NestJS-style `filter[key]=val`; 'flat' emits `key=val` (spreads a
    // top-level object like `filter` into flat params). EAD Factory's API only honours
    // flat params (bracketed ones are ignored → unfiltered results), so it sets 'flat';
    // products whose backend expects bracket notation omit this (default).
    query_param_style: z.enum(['bracket', 'flat']).optional(),
    // Static tool inventory, emitted by generation. Only the Docker MCP
    // Catalog publisher read it, and that store was retired on 2026-12-16
    // (Docker archived its registry repository). Still accepted, because
    // .distribution.yaml is generation's file and this reader rejects
    // unknown fields; nothing in the pipeline reads it any more.
    tools: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z][a-z0-9_]*$/, {
              message: 'tool name must be snake_case ASCII (e.g., generate_evidence)',
            }),
            description: z.string().min(1, {
              message: 'tool description cannot be empty',
            }),
          })
          .strict(),
      )
      .optional(),
    git_tag_prefix: z
      .string()
      .regex(GIT_TAG_PREFIX, {
        message:
          "git_tag_prefix must contain only letters, digits, '.', '_' or '-' (e.g., 'v' or 'ead-factory-v')",
      })
      .optional(),
    // Story 11.3 (Epic 11): override the auto-derived displayName and
    // description for the generated n8n adapter package. The auto-derived
    // displayName is TitleCase of n8n_adapter_target_name (e.g.
    // "ead-factory" → "Ead Factory"), which is undesirable for brands with
    // initialisms ("EAD Factory", "EAD Enterprise Suite"). These fields also
    // enforce connector framing ("EAD Factory connector for n8n") instead of
    // the default "n8n community node for ... MCP" fallback — required for
    // n8n Verified Community Node submission (framing rejects packages that
    // look like MCP proxy layers rather than first-party connectors).
    n8n_connector_display_name: z.string().min(1).optional(),
    n8n_connector_description: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.npm_package_name.startsWith('@')) {
      const normalizedScope = data.npm_scope.startsWith('@')
        ? data.npm_scope
        : `@${data.npm_scope}`;
      if (!data.npm_package_name.startsWith(`${normalizedScope}/`)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['npm_package_name'],
          message: `npm_package_name must start with '${normalizedScope}/' to match npm_scope`,
        });
      }
    }
  });

export type DistributionConfig = z.infer<typeof distributionConfigSchema>;
