import { describe, expect, it } from 'vitest';
import {
  ALLOWED_LICENSES,
  distributionConfigSchema,
} from '../../../src/schemas/distribution-config.schema.js';

// Per-MCP publish config moved to .distribution.yaml in v1.1. This file
// tests the field-level validation that used to live in
// mcp-pipeline-config.schema.test.ts (license whitelist, reverse-DNS
// format, credential URL, scope/package alignment, etc.).

const validConfig = {
  distribution_schema_version: 1 as const,
  reverse_dns_name: 'io.github.g-digital-by-Garrigues/ead-factory',
  npm_scope: '@g-digital',
  npm_package_name: '@g-digital/mcp-ead-factory',
  docker_image_name: 'gdigital/ead-factory',
  license: 'MIT' as const,
  n8n_adapter_target_name: 'n8n-nodes-ead-factory',
  credential_help_url: 'https://eadtrust.example.com/onboarding',
  target_overrides: {},
};

describe('distributionConfigSchema — logo fields (generation-owned, pipeline reads)', () => {
  // Regression for a six-week release outage: generation started emitting
  // logo_svg_dark_path on 2026-07-22, the schema is .strict(), and nothing read a
  // product config again until 2026-09-02 — so prep/bump/publish failed for all three
  // products with "Unrecognized key(s) in object: 'logo_svg_dark_path'".
  it('accepts the full logo trio generation emits today (png + svg + dark svg)', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      logo_path: 'assets/logo-400x400.png',
      logo_svg_path: 'assets/logo.svg',
      logo_svg_dark_path: 'assets/logo.dark.svg',
    });
    expect(result.success).toBe(true);
  });

  // Same failure class, second instance: generation's 2026-11-27 propagation (generator
  // @3a1ff12) is the first to emit api_base_url, agreed on #255. Undeclared, every read of
  // all three products' .distribution.yaml fails again.
  it.each([
    ['a fixed host', 'https://api.example.test'],
    ['no fixed host (null)', null],
  ])('accepts api_base_url declaring %s', (_label, value) => {
    const result = distributionConfigSchema.safeParse({ ...validConfig, api_base_url: value });
    expect(result.success).toBe(true);
  });

  // Generator #145. `.strict()` rejects an undeclared key, so this has to land first.
  it('accepts a public https remote_mcp_url, and a config without one', () => {
    for (const extra of [{}, { remote_mcp_url: 'https://mcp.g-digital-fixture.io/mcp' }]) {
      expect(distributionConfigSchema.safeParse({ ...validConfig, ...extra }).success).toBe(true);
    }
  });

  it.each([
    'https://mcp-suite.example/mcp',
    'https://mcp.example.com/mcp',
    'https://localhost/mcp',
    'https://127.0.0.1/mcp',
    'http://mcp.g-digital-fixture.io/mcp',
    'https://user:pass@mcp.g-digital-fixture.io/mcp',
    'https://mcp.g-digital-fixture.io/mcp?key=1',
    'https://{host}.g-digital-fixture.io/mcp',
    'mcp.g-digital-fixture.io/mcp',
    '',
  ])('rejects %s as remote_mcp_url', (remote_mcp_url) => {
    expect(distributionConfigSchema.safeParse({ ...validConfig, remote_mcp_url }).success).toBe(false);
  });

  it('accepts a config cut before api_base_url existed', () => {
    expect(distributionConfigSchema.safeParse(validConfig).success).toBe(true);
  });

  it('rejects an api_base_url that is not a URL', () => {
    const result = distributionConfigSchema.safeParse({ ...validConfig, api_base_url: 'api.example.test' });
    expect(result.success).toBe(false);
  });

  it('still rejects an unknown key — the fix declares one field, it does not loosen .strict()', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      logo_svg_chartreuse_path: 'assets/logo.chartreuse.svg',
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues ?? [])).toContain('logo_svg_chartreuse_path');
  });
});

describe('distributionConfigSchema — valid fixtures', () => {
  it('parses minimal config with only required fields', () => {
    const result = distributionConfigSchema.safeParse(validConfig);
    expect(result.success).toBe(true);
  });

  it('parses a config with all optional fields populated', () => {
    const config = {
      ...validConfig,
      track_a_targets: 'default',
      track_b_targets: ['n8n', 'make-rom'],
      logo_path: 'assets/logo-400x400.png',
      logo_svg_path: 'assets/logo.svg',
      logo_svg_dark_path: 'assets/logo.dark.svg',
      bundled_skills: [
        '.claude/commands/create-internal-evidence.md',
        '.claude/commands/create-signature-request.md',
      ],
      tools: [
        { name: 'generate_evidence', description: 'Generates evidence.' },
      ],
      skip_targets: ['smithery'],
    };
    const result = distributionConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  it('accepts Apache-2.0 license', () => {
    const result = distributionConfigSchema.safeParse({ ...validConfig, license: 'Apache-2.0' });
    expect(result.success).toBe(true);
  });

  it('accepts npm_scope without @ prefix when npm_package_name is scoped', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      npm_scope: 'g-digital',
      npm_package_name: '@g-digital/mcp-ead-factory',
    });
    expect(result.success).toBe(true);
  });

  it('accepts track_a_targets as an explicit list of target names', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      track_a_targets: ['smithery', 'docker-mcp-catalog', 'cline'],
    });
    expect(result.success).toBe(true);
  });
});

describe('distributionConfigSchema — invalid fixtures', () => {
  it('rejects a config missing a required field (license)', () => {
    const { license: _omit, ...config } = validConfig;
    const result = distributionConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'license')).toBe(true);
    }
  });

  it('rejects a non-MIT/Apache-2 license and surfaces the canonical allowed values', () => {
    const result = distributionConfigSchema.safeParse({ ...validConfig, license: 'BSD-3-Clause' });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.join('.') === 'license');
      expect(issue).toBeDefined();
      expect(issue?.message).toContain(ALLOWED_LICENSES.join(', '));
    }
  });

  it('rejects a malformed reverse_dns_name (missing /name segment)', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      reverse_dns_name: 'io.github.g-digital-by-Garrigues',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.join('.') === 'reverse_dns_name')).toBe(true);
    }
  });

  it('rejects a credential_help_url that is not a valid URL', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      credential_help_url: 'not-a-url',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((i) => i.path.join('.') === 'credential_help_url'),
      ).toBe(true);
    }
  });

  it('rejects an npm_package_name whose scope does not match npm_scope', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      npm_scope: '@g-digital',
      npm_package_name: '@other-scope/mcp-ead-factory',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.join('.') === 'npm_package_name');
      expect(issue).toBeDefined();
      expect(issue?.message).toContain('npm_scope');
    }
  });

  it('rejects an unknown distribution_schema_version', () => {
    const result = distributionConfigSchema.safeParse({ ...validConfig, distribution_schema_version: 2 });
    expect(result.success).toBe(false);
  });

  // Story 11.3 (Epic 11): n8n connector display-name + description overrides.
  it('accepts valid n8n_connector_display_name and n8n_connector_description', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      n8n_connector_display_name: 'EAD Factory',
      n8n_connector_description:
        'EAD Factory connector for n8n — Digital Trust services from EAD Trust. 9 operations.',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.n8n_connector_display_name).toBe('EAD Factory');
      expect(result.data.n8n_connector_description).toContain('EAD Factory connector for n8n');
    }
  });

  it('accepts config without n8n_connector_display_name and n8n_connector_description (both optional)', () => {
    const result = distributionConfigSchema.safeParse(validConfig);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.n8n_connector_display_name).toBeUndefined();
      expect(result.data.n8n_connector_description).toBeUndefined();
    }
  });

  it('rejects n8n_connector_display_name as empty string', () => {
    const result = distributionConfigSchema.safeParse({
      ...validConfig,
      n8n_connector_display_name: '',
    });
    expect(result.success).toBe(false);
  });
});
