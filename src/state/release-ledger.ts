import { safeStableStringify } from '../utils/stable-stringify.js';
import {
  emptyLedger,
  releaseLedgerSchema,
  type ReleaseLedger,
  type ReleaseLedgerAttempt,
  type ReleaseLedgerTargetEntry,
} from '../schemas/release-ledger.schema.js';
import type { PublisherOutput } from '../schemas/publisher-output.schema.js';
import { TRACK_A_TARGET_IDS, TRACK_B_TARGET_IDS } from '../schemas/target-ids.js';

// Story 4.8: pure functions that drive the orphan-branch state ledger.
// The git read/write side-effects live in CLI shims (read-ledger /
// write-ledger) so this module stays unit-testable without disk or
// network.

const ALL_TARGETS = [...TRACK_A_TARGET_IDS, ...TRACK_B_TARGET_IDS];

export function parseLedger(raw: string): ReleaseLedger {
  return releaseLedgerSchema.parse(JSON.parse(raw));
}

export function serializeLedger(ledger: ReleaseLedger): string {
  // safeStableStringify gives us byte-equality across runs — critical
  // for git diffs to be minimal and easy to review on the orphan branch.
  return safeStableStringify(ledger) + '\n';
}

// Merge a PublisherOutput into the ledger as a new attempt for that
// target. Pure function — never throws on unknown targets (we record
// them, since the ledger is the durable record and the canonical-target
// list may evolve faster than this code).
export function mergePublisherOutput(
  ledger: ReleaseLedger,
  output: PublisherOutput,
  pipelineRunId: string,
  nowIso: string,
): ReleaseLedger {
  if (output.status === 'failed' && output.dry_run) {
    // Dry-run failures don't belong in the durable ledger — they're
    // local validation feedback, not state we should remember.
    return ledger;
  }

  const previous = ledger.targets[output.target];
  const attempt: ReleaseLedgerAttempt = {
    attempt: (previous?.attempts.length ?? 0) + 1,
    at: nowIso,
    status: output.status,
    target_url: output.target_url,
    duration_ms: output.duration_ms,
    pipeline_run_id: pipelineRunId,
    ...(output.error?.message ? { error_message: output.error.message } : {}),
  };

  // Once a target reaches 'succeeded' or 'skipped' we never overwrite
  // that — a subsequent failed re-attempt is recorded as history but
  // the top-level `status` stays at succeeded. This is the idempotency
  // invariant Story 4.8's AC depends on.
  const isTerminalSuccess = previous?.status === 'succeeded' || previous?.status === 'skipped';
  const newStatus = isTerminalSuccess ? previous!.status : output.status;

  const newEntry: ReleaseLedgerTargetEntry = {
    status: newStatus,
    target_url: isTerminalSuccess ? previous!.target_url : output.target_url,
    version_published: isTerminalSuccess
      ? previous!.version_published
      : output.version_published,
    last_attempt_at: nowIso,
    attempts: [...(previous?.attempts ?? []), attempt],
  };

  return {
    ...ledger,
    updated_at: nowIso,
    targets: { ...ledger.targets, [output.target]: newEntry },
  };
}

// Aggregate the per-target slots into the overall release status. Called
// by the write-ledger CLI after all PublisherOutputs are merged.
export function recomputeOverallStatus(ledger: ReleaseLedger): ReleaseLedger['status'] {
  const targets = Object.values(ledger.targets);
  if (targets.length === 0) return 'in_progress';
  const terminal = targets.filter((t) => t.status === 'succeeded' || t.status === 'skipped');
  const failed = targets.filter((t) => t.status === 'failed');
  const pending = targets.filter((t) => t.status === 'pending');
  if (pending.length > 0) return 'in_progress';
  if (failed.length === 0) return 'complete';
  if (terminal.length === 0) return 'failed';
  return 'partial';
}

// Read by the ledger-read CLI to decide which targets to skip on a
// retry. A target is "needs run" if:
//   - it doesn't exist in the ledger yet (first attempt)
//   - or its status is 'failed' (terminal-non-success → retry)
//   - or its status is 'pending' (interrupted run)
// A target is "skip" if status is 'succeeded' or 'skipped'.
export function targetsToRun(
  ledger: ReleaseLedger,
  /** Optional filter — only consider these targets (used when /retry-publish?step=X). */
  filter?: readonly string[],
): readonly string[] {
  const candidates = filter ?? ALL_TARGETS;
  return candidates.filter((id) => {
    const entry = ledger.targets[id];
    if (!entry) return true;
    return entry.status !== 'succeeded' && entry.status !== 'skipped';
  });
}

/**
 * Which publishers a run should fire, from the ledger and the dispatch inputs.
 *
 * - `step=gate` → none (gate-only run).
 * - `step=<target id>` → exactly that target, EVEN IF the ledger says it succeeded.
 *   An explicit single-target retry is a deliberate operator request, and some
 *   publishers do useful work on an already-published version: publish-docker-hub
 *   refreshes the repository page ("/retry-publish?step=docker-hub refreshes the page
 *   even though <version> is already pushed"). While the ledger was always empty
 *   (2026-05-22 → 2026-11-28, see resolveLedgerRepository) every retry ran anyway;
 *   once it started recording successes, that documented recovery path would have
 *   silently become a no-op. `skip_targets` still wins — the caller applies it after.
 * - `step=all|publish|''`, optionally narrowed by `track=a|b` → every target in scope
 *   that the ledger has not recorded as succeeded/skipped.
 * - On a dry-run the ledger narrows nothing. A dry-run publishes nothing, so "already
 *   published" is no reason to leave a target out of the rehearsal — and the n8n
 *   target carries the node's generation and its three gates with it. The regression
 *   sweep is a dry-run of each product at the version its `main` declares, which is
 *   normally a published one: from the day the ledger started recording successes
 *   (2026-11-28) the sweep stopped building any node at all, and stayed green.
 */
export function resolveRunTargets(
  ledger: ReleaseLedger,
  retryStep?: string,
  retryTrack?: string,
  dryRun = false,
): readonly string[] {
  const PHASE_KEYWORDS = new Set(['gate', 'publish', 'all']);
  if (retryStep === 'gate') return [];
  if (retryStep && !PHASE_KEYWORDS.has(retryStep)) return [retryStep];
  const history: ReleaseLedger = dryRun ? { ...ledger, targets: {} } : ledger;
  if (retryTrack === 'a') return targetsToRun(history, TRACK_A_TARGET_IDS);
  if (retryTrack === 'b') return targetsToRun(history, TRACK_B_TARGET_IDS);
  return targetsToRun(history);
}

export { emptyLedger };

/**
 * Where the `releases/state` ledger lives: the PIPELINE repo, always.
 *
 * Both scripts used to clone `GITHUB_REPOSITORY`. That was right while publish.yml
 * ran in this repo; since the v1.1 per-repo model each product's own workflow calls
 * publish.yml as a reusable workflow, and inside a reusable workflow
 * `GITHUB_REPOSITORY` is the CALLER — the product repo, which has no ledger. So from
 * 2026-05-22 on, every read found nothing ("proceeding with empty ledger") and every
 * write failed silently (`continue-on-error`): no re-run ever skipped an
 * already-published target. Found on 2026-11-28, when a full re-dispatch of
 * GoCertius 2.1.0 tried `npm publish` again ("cannot publish over 2.1.0").
 *
 * publish.yml sets LEDGER_REPOSITORY explicitly, next to the other hardcoded
 * `repository: g-digital-by-Garrigues/MCP_Market_Distribution` checkouts.
 * GITHUB_REPOSITORY stays as the fallback for runs that start in this repo.
 */
export function resolveLedgerRepository(env: NodeJS.ProcessEnv): string {
  return env.LEDGER_REPOSITORY?.trim() || env.GITHUB_REPOSITORY?.trim() || '';
}
