import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assessScannerFreshness,
  describeVerdict,
  readLockedVersion,
  readSpecifier,
} from '../../../src/ci/check-n8n-scanner-freshness.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const TAGS = { stable: '1.5.1', latest: '1.6.1', beta: '1.6.1' };

describe('is the locked n8n scanner the one n8n ships', () => {
  it('is fresh when the lockfile holds what the tag points at', () => {
    const verdict = assessScannerFreshness({ specifier: 'stable', locked: '1.5.1', distTags: TAGS });
    expect(verdict).toEqual({ status: 'fresh', locked: '1.5.1', tag: 'stable', published: '1.5.1' });
  });

  it('is STALE on the situation of 2026-12-14: the tag moved, the lockfile did not', () => {
    const verdict = assessScannerFreshness({
      specifier: 'latest',
      locked: '0.27.1',
      distTags: TAGS,
    });
    expect(verdict.status).toBe('stale');
    const text = describeVerdict(verdict);
    expect(text).toContain('0.27.1');
    expect(text).toContain('1.6.1');
    // It says what to do, not only that something is wrong.
    expect(text).toContain('pnpm install');
  });

  it('follows the tag package.json names, not a tag of its own choosing', () => {
    // Locked on the stable version while the specifier says `latest`: stale against
    // `latest`, even though `stable` matches.
    expect(
      assessScannerFreshness({ specifier: 'latest', locked: '1.5.1', distTags: TAGS }).status,
    ).toBe('stale');
  });

  it.each([
    ['the scanner is not declared', { specifier: undefined, locked: '1.5.1', distTags: TAGS }],
    ['it is pinned to a version', { specifier: '1.5.1', locked: '1.5.1', distTags: TAGS }],
    ['it is pinned to a range', { specifier: '^1.5.0', locked: '1.5.1', distTags: TAGS }],
    ['the lockfile could not be read', { specifier: 'stable', locked: undefined, distTags: TAGS }],
    ['npm could not be read', { specifier: 'stable', locked: '1.5.1', distTags: undefined }],
    ['npm no longer has the tag', { specifier: 'stable', locked: '1.5.1', distTags: { latest: '2.0.0' } }],
  ])('does not pass when it cannot tell — %s', (_label, input) => {
    const verdict = assessScannerFreshness(input);
    expect(verdict.status).toBe('unknown');
    expect(describeVerdict(verdict)).toContain('could not tell');
  });

  it("reads this repository's own package.json and lockfile", () => {
    const specifier = readSpecifier(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const locked = readLockedVersion(readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'));
    expect(specifier).toBe('stable');
    // Without the peer suffix pnpm writes after the version: `1.5.1(n8n-workflow@…)`.
    expect(locked).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
