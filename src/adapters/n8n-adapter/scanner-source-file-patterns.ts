/**
 * The file set the n8n reviewers' scan lints: `package.json` plus the shippable
 * node and credential sources.
 *
 * `@n8n/scan-community-package` exports this as `SOURCE_FILE_PATTERNS`, but only
 * from 0.29.x onwards — and the dependency follows a dist-tag, not a version, so
 * the loader (`load-n8n-scanner.ts`) has to cope with the export being absent.
 * Falling back to this literal keeps the gate mirroring the reviewers at every
 * scanner version; falling back to the scanner's own default (every `.js`, `.ts`
 * and `.json` in the folder) would not, because it also sweeps in build tooling
 * like `tsup.config.ts` that the reviewers never see and that cannot get a node
 * rejected.
 *
 * Prefer the scanner's own export whenever it is present — this is the fallback,
 * not the source of truth.
 */
export const SOURCE_FILE_PATTERNS_FALLBACK: readonly string[] = [
  'package.json',
  '{nodes,credentials}/**/*.{js,ts,json}',
];
