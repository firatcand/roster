import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { VerifiedBrainPool } from '../../src/lib/brain/workspace-authority.ts';
import { getPackageVersion } from '../../src/lib/paths.ts';
import {
  CLAUDE_PROJECT_INSTRUCTIONS_PATH,
  CODEX_PROJECT_INSTRUCTIONS_PATH,
  installV2ProjectActivation,
} from '../../src/lib/generated-artifacts.ts';
import { buildContextGoldWorkspace } from '../fixtures/context-gold-workspace/_setup.ts';
import { REPOSITORY_ROOT } from './context-gold.ts';
import { computeSupportSemanticsHash } from './host-led-learning-certification.ts';
import {
  REPRESENTATIVE_WORKFLOWS,
  REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT,
  canonicalJson,
  derivedFiltersA,
  derivedFiltersB,
  isIsoInstant,
  oraclePathFor,
  type HostEnvelope,
  type WorkflowCommandCategory,
  type WorkflowKey,
} from './representative-workflow-harness.ts';

// ---------------------------------------------------------------------------
// The #360 live attestation (§12-A1): schema, bindings (§13-B1 + §14-C1 +
// §15-D2 + §16-E2 + §17-F1), the closed prep-state constants, the sanitized
// semantic trace model, and the verify-when-present freshness verifier.
// ---------------------------------------------------------------------------

// v3 (round 7): per-turn probe records, per-turn host-attested command
// records, and traced command COMPLETION (exit status + sequential). Every
// v2 record is structurally rejected — the four runs were re-recorded.
export const REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION = 3;

export const ATTESTATION_PATH = join(
  REPOSITORY_ROOT,
  'test',
  'attestations',
  'representative-workflows.json',
);

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// ROUND-5 BLOCKER 1: EVERY keyed lookup in the verifier and the sanitizer goes
// through this. Plain `record[key]` / `key in record` consult Object.prototype,
// so an attestation carrying `constructor` (or `toString`, `__proto__`, …) as a
// KEY was treated as a declared field whose value nobody validated — a
// machine-specific path could ride into the published document unchecked. An
// own-property lookup makes an undeclared key resolve to `undefined`, which
// every caller already treats as a failure.
function ownField<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function filesUnder(root: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) files.push(...filesUnder(path));
    else files.push(path);
  }
  return files;
}

export function treeSha256(root: string): string {
  const records = filesUnder(root).map((path) => ({
    path: relative(root, path).replaceAll('\\', '/'),
    sha256: sha256(readFileSync(path)),
  }));
  return `sha256:${sha256(canonicalJson(records))}`;
}

// ---------------------------------------------------------------------------
// Closed prep-state digest (§16-E2 + §17-F1)
// ---------------------------------------------------------------------------

export const PREP_STATE_SCHEMAS = ['brain', 'brain_evidence', 'brain_meta'] as const;

// Per-relation DETERMINISTIC row projections over the relations the live
// turns behaviorally consume (retrieval read set + evidence/dream write set).
// Every projection excludes server-assigned volatile columns (uuids assigned
// at insert, wall-clock recorded_at/created_at) and keeps content-derived
// identities, canonical texts (anchor-deterministic), ordinals, and counts.
export const PREP_STATE_ROW_PROJECTIONS: Readonly<Record<string, string>> = Object.freeze({
  'brain.logical_sources':
    `SELECT source_id, source_kind, origin_fingerprint, next_sequence, current_sequence,
            current_version_id, active_tombstone_id IS NOT NULL AS tombstoned
       FROM brain.logical_sources ORDER BY source_id`,
  'brain.source_versions':
    `SELECT source_version_id, source_id, version_fingerprint, object_id, media_type,
            privacy_class, trust_class, actor_assurance
       FROM brain.source_versions ORDER BY source_version_id`,
  // extraction_id joins active-chunk selection and the line range is emitted
  // into every citation locator (context-retrieval.ts:448), so both are
  // behaviorally consumed and must be bound (round-2 blocker 3). extraction_id
  // itself is a server-assigned uuid, so the digest binds the LINKAGE it
  // expresses — the extractor identity it resolves to and the agreement of the
  // two rows' source_version — which is deterministic across re-preps while
  // still failing if a chunk is re-pointed at a different extraction.
  'brain.source_chunks':
    `SELECT c.chunk_id, c.source_version_id, c.chunk_index, c.content, c.content_sha256,
            c.byte_start, c.byte_end, c.line_start, c.line_end,
            e.extractor_name AS extraction_extractor_name,
            e.extractor_version AS extraction_extractor_version,
            (e.source_version_id = c.source_version_id) AS extraction_source_version_agrees
       FROM brain.source_chunks c
       JOIN brain.source_extractions e ON e.extraction_id = c.extraction_id
      ORDER BY c.chunk_id`,
  'brain.source_objects':
    `SELECT object_id, sha256, object_key, size_bytes
       FROM brain.source_objects ORDER BY object_id`,
  'brain.source_version_labels':
    `SELECT source_version_id, function_id, agent_id, plan_id, label_key
       FROM brain.source_version_labels ORDER BY source_version_id, label_key`,
  // extraction_id is a server-assigned uuid; the digest binds its DISTINCTNESS
  // and its chunk fan-out instead, both deterministic and both what the
  // active-chunk join consumes.
  'brain.source_extractions':
    `SELECT e.source_version_id, e.extractor_name, e.extractor_version, e.status, e.chunk_count,
            e.text_sha256, e.structured::text AS structured,
            (SELECT count(*)::int FROM brain.source_chunks c WHERE c.extraction_id = e.extraction_id)
              AS linked_chunk_count
       FROM brain.source_extractions e
      ORDER BY e.source_version_id, e.extractor_name`,
  'brain.source_tombstones':
    `SELECT source_id, sequence, prior_version_id, request_key, reason
       FROM brain.source_tombstones ORDER BY source_id, sequence`,
  'brain.ingest_intents':
    `SELECT request_key, request_fingerprint, source_id, prepared_sequence, source_version_id,
            object_sha256, size_bytes, state, published_as_current
       FROM brain.ingest_intents ORDER BY request_key`,
  'brain_evidence.completed_runs':
    `SELECT run_id, record_canonical FROM brain_evidence.completed_runs ORDER BY run_id`,
  // recorded_at is the dream eligibility window filter
  // (015_dream_lifecycle.sql:248), so it is behaviorally consumed. The raw
  // instant is wall clock; the digest binds what eligibility actually reads —
  // the commit ORDER of the observations and their membership in the policy's
  // P30D window — both deterministic across re-preps.
  'brain_evidence.evidence_observations':
    `SELECT ordinal, evidence_kind, evidence_id, workspace_id,
            row_number() OVER (ORDER BY recorded_at, ordinal) AS recorded_rank,
            (recorded_at > now() - interval '30 days') AS within_evidence_window,
            (recorded_at <= now()) AS not_in_future
       FROM brain_evidence.evidence_observations ORDER BY ordinal`,
  'brain_evidence.feedback':
    `SELECT feedback_id, record_canonical FROM brain_evidence.feedback ORDER BY feedback_id`,
  'brain_evidence.run_artifacts':
    `SELECT artifact_id, record_canonical FROM brain_evidence.run_artifacts ORDER BY artifact_id`,
  'brain_evidence.human_decisions':
    `SELECT decision_id, record_canonical FROM brain_evidence.human_decisions ORDER BY decision_id`,
  'brain_evidence.dream_candidates':
    `SELECT candidate_id, record_canonical FROM brain_evidence.dream_candidates ORDER BY candidate_id`,
  'brain_evidence.lesson_decisions':
    `SELECT lesson_decision_id, record_canonical
       FROM brain_evidence.lesson_decisions ORDER BY lesson_decision_id`,
  'brain_evidence.dream_watermarks':
    `SELECT scope_key, sequence, cursor_ordinal, policy_version, reason,
            consumed_completed_runs, consumed_feedback_records
       FROM brain_evidence.dream_watermarks ORDER BY scope_key, sequence`,
  'brain_evidence.dream_policies':
    `SELECT policy_version, policy_canonical, workspace_id, scope_key, min_completed_runs,
            min_feedback_records, min_signal_mix, evidence_window::text AS evidence_window,
            cooldown::text AS cooldown, excluded_agent_ids, activation_assurance, registered_by
       FROM brain_evidence.dream_policies ORDER BY policy_version`,
  'brain_evidence.dream_candidate_evidence':
    `SELECT candidate_id, ordinal, role, evidence_kind, run_id, feedback_id, observation_ordinal
       FROM brain_evidence.dream_candidate_evidence ORDER BY candidate_id, ordinal`,
  'brain_evidence.run_sources':
    `SELECT run_id, ordinal, source_kind, source_version_id, external_locator, summary
       FROM brain_evidence.run_sources ORDER BY run_id, ordinal`,
  'brain_evidence.run_tools':
    `SELECT run_id, ordinal, tool_use_id, skill_ref, summary
       FROM brain_evidence.run_tools ORDER BY run_id, ordinal`,
  'brain_meta.config':
    `SELECT key, value FROM brain_meta.config ORDER BY key`,
  'brain_meta.active_extractors':
    `SELECT extractor_name, active_version FROM brain_meta.active_extractors ORDER BY extractor_name`,
  'brain_meta.workspace_identity':
    `SELECT workspace_id, fingerprint_format_version, namespace_fingerprint, migration_state
       FROM brain_meta.workspace_identity`,
  'brain_meta.schema_migrations':
    `SELECT filename, sha256 FROM brain_meta.schema_migrations ORDER BY filename`,
});

// Count-only relations: runtime bookkeeping the live turns never read.
export const PREP_STATE_COUNT_ONLY: readonly string[] = Object.freeze([
  'brain.chunk_embeddings',
  'brain.documents',
  'brain.edges',
  'brain.embedding_indexes',
  'brain.entities',
  'brain.entity_aliases',
  'brain.entity_merges',
  'brain.events',
  'brain.facts',
  'brain.files',
  'brain.mounts',
  'brain_evidence.evidence_promotions',
  'brain_meta.runtime_protected_tables',
  'brain_meta.runtime_roles',
]);

// Relations that MUST hold zero rows at prep end — the digest PINS count = 0
// per relation and computePrepStateDigest hard-fails otherwise, so the digest
// proves the ABSENCE of unexpected rows, not merely the presence of expected
// ones (§16-E2).
export const PREP_STATE_EXPECTED_EMPTY: readonly string[] = Object.freeze([
  'brain.chunk_embeddings',
  'brain.documents',
  'brain.edges',
  'brain.embedding_indexes',
  'brain.entities',
  'brain.entity_aliases',
  'brain.entity_merges',
  'brain.events',
  'brain.facts',
  'brain.files',
  'brain.mounts',
  'brain_evidence.dream_policies',
  'brain_evidence.dream_candidates',
  'brain_evidence.dream_candidate_evidence',
  'brain_evidence.dream_watermarks',
  'brain_evidence.evidence_promotions',
  'brain_evidence.feedback',
  'brain_evidence.human_decisions',
  'brain_evidence.lesson_decisions',
  'brain_evidence.run_artifacts',
  'brain_evidence.run_sources',
  'brain_evidence.run_tools',
  'brain_meta.config',
]);

// §17-F1: every sequence in the covered schemas joins the digest through its
// (last_value, is_called) cursor — evidence_observation_ordinal_seq is
// behaviorally consumed (nextval at 014_dream_readiness.sql:134, gaps
// permitted) and its position flows into the readiness key
// (dream-readiness.ts:238) and the content-derived candidate id
// (dream-candidate-contracts.ts:374-378).
export const PREP_STATE_SEQUENCES: readonly string[] = Object.freeze([
  'brain.documents_id_seq',
  'brain.edges_id_seq',
  'brain.entities_id_seq',
  'brain.entity_aliases_id_seq',
  'brain.entity_merges_id_seq',
  'brain.events_id_seq',
  'brain.facts_id_seq',
  'brain.files_id_seq',
  'brain.mounts_id_seq',
  'brain_evidence.evidence_observation_ordinal_seq',
]);

export type PrepStateDigest = Readonly<{
  digest: string;
  relations: number;
  sequences: number;
}>;

// The CLOSED, COUNTED canonical digest. A base table or sequence in the
// covered schemas that appears in NEITHER closed constant fails loudly — the
// dependency guard for schema growth.
export async function computePrepStateDigest(pool: VerifiedBrainPool): Promise<PrepStateDigest> {
  const tables = await pool.query<{ table_schema: string; table_name: string }>(
    `SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_schema = ANY($1) AND table_type = 'BASE TABLE'
      ORDER BY table_schema, table_name`,
    [[...PREP_STATE_SCHEMAS]],
  );
  const relations: Record<string, unknown> = {};
  for (const row of tables.rows) {
    const qualified = `${row.table_schema}.${row.table_name}`;
    const projection = ownField(PREP_STATE_ROW_PROJECTIONS, qualified);
    const countOnly = PREP_STATE_COUNT_ONLY.includes(qualified);
    if (projection === undefined && !countOnly) {
      throw new Error(
        `prep-state digest: relation '${qualified}' is in neither closed constant — add it consciously`,
      );
    }
    const count = Number(
      (await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${qualified}`)).rows[0]!.n,
    );
    const expectedEmpty = PREP_STATE_EXPECTED_EMPTY.includes(qualified);
    if (expectedEmpty && count !== 0) {
      throw new Error(`prep-state digest: relation '${qualified}' expected empty but holds ${count} rows`);
    }
    if (projection === undefined) {
      relations[qualified] = { count, expected_empty: expectedEmpty, rows: null };
      continue;
    }
    const rows = (await pool.query<Record<string, unknown>>(projection)).rows;
    relations[qualified] = {
      count,
      expected_empty: expectedEmpty,
      rows: rows.map((entry) => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>),
    };
  }
  const sequenceRows = await pool.query<{ schemaname: string; sequencename: string }>(
    `SELECT schemaname, sequencename FROM pg_sequences
      WHERE schemaname = ANY($1) ORDER BY schemaname, sequencename`,
    [[...PREP_STATE_SCHEMAS]],
  );
  const sequences: Record<string, unknown> = {};
  for (const row of sequenceRows.rows) {
    const qualified = `${row.schemaname}.${row.sequencename}`;
    if (!PREP_STATE_SEQUENCES.includes(qualified)) {
      throw new Error(
        `prep-state digest: sequence '${qualified}' is outside the closed constant — add it consciously`,
      );
    }
    // The REAL cursor, read from the sequence relation itself — never derived
    // from pg_sequences.last_value nullability.
    const cursor = (
      await pool.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text, is_called FROM ${qualified}`,
      )
    ).rows[0]!;
    sequences[qualified] = {
      last_value: Number(cursor.last_value),
      is_called: cursor.is_called,
    };
  }
  const canonical = canonicalJson({ relations, sequences });
  return Object.freeze({
    digest: `sha256:${sha256(canonical)}`,
    relations: tables.rows.length,
    sequences: sequenceRows.rows.length,
  });
}

// ---------------------------------------------------------------------------
// Sanitized semantic trace (§13-B1 + §14-C1)
// ---------------------------------------------------------------------------

// The closed live command set (§13-B2(iv)): roster verbs a session may run,
// the two provider fixtures, and nothing else.
export const ALLOWED_LIVE_ROSTER_VERBS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(['discover']),
  Object.freeze(['validate']),
  Object.freeze(['context']),
  Object.freeze(['brain', 'record', 'run']),
  Object.freeze(['brain', 'record', 'artifact']),
  Object.freeze(['brain', 'record', 'feedback']),
  Object.freeze(['brain', 'record', 'decision']),
  Object.freeze(['dream', 'status']),
  Object.freeze(['dream', 'candidates', 'list']),
  Object.freeze(['dream', 'candidates', 'create']),
  Object.freeze(['dream', 'candidates', 'promote']),
]);

// ROUND-7 BLOCKER 1b: every traced command carries its COMPLETION, not just
// its start. `exit_status` is the real exit code the shim observed, and
// `sequential` is true only when the command's END line immediately follows
// its own START line — i.e. nothing else began while it ran. A backgrounded
// helper (`node probes/write-run.mjs &`) completes out of order and lands
// `sequential: false`; a failed one lands a nonzero status. Both were
// invisible when the trace recorded starts alone, so a helper that never
// produced its payload still satisfied helper-before-consumer ordering.
export type SemanticTraceAction =
  | Readonly<{
      kind: 'roster';
      category: WorkflowCommandCategory | 'unknown';
      argv: readonly string[];
      exit_status: number;
      sequential: boolean;
    }>
  | Readonly<{ kind: 'command'; argv: readonly string[]; exit_status: number; sequential: boolean }>
  | Readonly<{
      kind: 'provider';
      provider: string;
      shape: string;
      input: Record<string, unknown>;
      result_count: number;
    }>;

export function categorizeRosterArgv(argv: readonly string[]): WorkflowCommandCategory | 'unknown' {
  const [first, second, third] = argv;
  if (first === 'discover') return 'discover';
  if (first === 'validate') return 'validate';
  if (first === 'context') return 'context';
  if (first === 'brain' && second === 'record' && third === 'run') return 'record-run';
  if (first === 'brain' && second === 'record' && third === 'artifact') return 'record-artifact';
  if (first === 'brain' && second === 'record' && third === 'feedback') return 'record-feedback';
  if (first === 'brain' && second === 'record' && third === 'decision') return 'record-decision';
  if (first === 'brain' && second === 'doctor') return 'brain-doctor';
  if (first === 'dream' && second === 'status') return 'dream-status';
  if (first === 'dream' && second === 'candidates' && third === 'list') {
    return argv.includes('--candidate') ? 'candidates-list-candidate' : 'candidates-list-key';
  }
  if (first === 'dream' && second === 'candidates' && third === 'create') return 'candidates-create';
  if (first === 'dream' && second === 'candidates' && third === 'promote') return 'candidates-promote';
  return 'unknown';
}

export function isAllowedLiveRosterArgv(argv: readonly string[]): boolean {
  return ALLOWED_LIVE_ROSTER_VERBS.some((allowed) =>
    allowed.every((token, index) => argv[index] === token),
  );
}

// The shim writes TWO lines per command — `{phase:'start'}` before it runs and
// `{phase:'end', status}` after it exits — and this fold turns each pair into
// one action. The START establishes position; the END supplies the exit status
// and proves the command actually finished. A start with no matching end (a
// backgrounded command that outlived the turn) folds to `exit_status: -1`,
// which every consumer treats as a failure.
export const UNFINISHED_COMMAND_STATUS = -1;

export function parseSemanticTrace(
  traceText: string,
  sanitizeArgvToken: (token: string) => string,
): readonly SemanticTraceAction[] {
  const actions: SemanticTraceAction[] = [];
  const pendingIndexes: number[] = [];
  const statuses = new Map<number, { exit_status: number; sequential: boolean }>();
  let lastStartedIndex: number | null = null;
  for (const line of traceText.split('\n')) {
    if (line.trim().length === 0) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const phase = parsed['phase'];
    if (phase === 'end') {
      const argv = (parsed['argv'] as string[]).map((token) => sanitizeArgvToken(token));
      const key = canonicalJson(argv);
      // Match the most recent unfinished action with the same vector.
      for (let cursor = pendingIndexes.length - 1; cursor >= 0; cursor -= 1) {
        const index = pendingIndexes[cursor]!;
        const candidate = actions[index]!;
        if (candidate.kind === 'provider' || canonicalJson(candidate.argv) !== key) continue;
        statuses.set(index, {
          exit_status: Number(parsed['status']),
          // Nothing else STARTED between this command's start and its end.
          sequential: lastStartedIndex === index,
        });
        pendingIndexes.splice(cursor, 1);
        break;
      }
      lastStartedIndex = null;
      continue;
    }
    if (parsed['kind'] === 'roster') {
      const argv = (parsed['argv'] as string[]).map((token) => sanitizeArgvToken(token));
      actions.push({ kind: 'roster' as const, category: categorizeRosterArgv(argv), argv, exit_status: UNFINISHED_COMMAND_STATUS, sequential: false });
      pendingIndexes.push(actions.length - 1);
      lastStartedIndex = actions.length - 1;
    } else if (parsed['kind'] === 'command') {
      const argv = (parsed['argv'] as string[]).map((token) => sanitizeArgvToken(token));
      actions.push({ kind: 'command' as const, argv, exit_status: UNFINISHED_COMMAND_STATUS, sequential: false });
      pendingIndexes.push(actions.length - 1);
      lastStartedIndex = actions.length - 1;
    } else if (typeof parsed['provider'] === 'string') {
      actions.push(
        Object.freeze({
          kind: 'provider' as const,
          provider: String(parsed['provider']),
          shape: String(parsed['shape']),
          input: parsed['input'] as Record<string, unknown>,
          result_count: Number(parsed['result_count']),
        }),
      );
      // A provider line is telemetry the invoked fixture writes to this same
      // file WHILE the traced `invoke-provider` command is running — it is not
      // another command starting, so it must not make that command look
      // interleaved.
    } else {
      throw new Error(`unrecognized trace line: ${line.slice(0, 120)}`);
    }
  }
  return Object.freeze(
    actions.map((action, index) => {
      if (action.kind === 'provider') return Object.freeze(action);
      const completion = statuses.get(index);
      return Object.freeze({
        ...action,
        exit_status: completion?.exit_status ?? UNFINISHED_COMMAND_STATUS,
        sequential: completion?.sequential ?? false,
      });
    }),
  );
}

// The ONE category derivation, shared by the live driver (which records it)
// and the verifier (which checks it), so the two cannot drift.
//
// ROUND-5 BLOCKER 2: a roster action's category is derived from its OWN argv,
// never read from the action's stored `category` label. Trusting the label let
// a forger swap the `discover` and `context` argv between two actions, keep
// the labels, recompute the trace hash, and satisfy both the (unordered)
// command multiset and the (label-based) sequence check.
export function traceCategories(actions: readonly SemanticTraceAction[]): readonly string[] {
  return Object.freeze(
    actions.map((action) =>
      action.kind === 'roster'
        ? categorizeRosterArgv(action.argv)
        : action.kind === 'command' ? 'command' : 'provider',
    ),
  );
}

export function traceSha256(actions: readonly SemanticTraceAction[]): string {
  return `sha256:${sha256(canonicalJson(actions))}`;
}

// The idempotency/conflict PROBES belong to the hermetic harness (byte-exact
// replays of files it wrote itself); a live host records once. `brain doctor`
// is an admin-side harness verification outside the closed live command set.
export const HARNESS_ONLY_TRACE_CATEGORIES: ReadonlySet<string> = new Set([
  'record-run-replay',
  'record-run-conflict',
  'candidates-create-replay',
  'candidates-promote-replay',
  'context-repeat',
  'brain-doctor',
]);

// The category sequence a live turn's trace must produce, derived from the
// ORACLE's command_sequence restricted to roster/provider actions minus the
// harness-only probe steps.
export function expectedTraceCategories(
  workflow: WorkflowKey,
  scenario: 'standard' | 'recovery',
  turn: string,
): readonly string[] {
  const oracle = JSON.parse(readFileSync(oraclePathFor(workflow), 'utf8')) as {
    scenarios: Record<string, { command_sequence: { turn: string; category: string }[] }>;
  };
  const sequence = ownField(oracle.scenarios, scenario)?.command_sequence;
  if (sequence === undefined) {
    throw new Error(`oracle ${workflow} declares no scenario '${scenario}'`);
  }
  return sequence
    .filter((entry) => entry.turn === turn)
    .map((entry) => (entry.category === 'context-post' ? 'context' : entry.category))
    .filter((category) => !HARNESS_ONLY_TRACE_CATEGORIES.has(category));
}

// ---------------------------------------------------------------------------
// Attestation schema + static bindings
// ---------------------------------------------------------------------------

export type AttestationStaticBindings = Readonly<{
  fixture_tree_sha256: string;
  support_closure_sha256: string;
  schema_tree_sha256: string;
  roster_binary_sha256: string;
  roster_version: string;
  oracle_sha256: Readonly<Record<string, string>>;
}>;

export function computeStaticBindings(): AttestationStaticBindings {
  const binaryPath = join(REPOSITORY_ROOT, 'bin', 'roster.js');
  if (!existsSync(binaryPath)) {
    throw new Error('bin/roster.js is absent — run `pnpm build` before attestation work');
  }
  return Object.freeze({
    fixture_tree_sha256: treeSha256(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT),
    support_closure_sha256: `sha256:${computeSupportSemanticsHash(REPOSITORY_ROOT, [
      'test/representative-workflows-live.test.ts',
      'test/support/representative-workflow-attestation.ts',
      'test/support/representative-workflow-harness.ts',
    ])}`,
    schema_tree_sha256: treeSha256(join(REPOSITORY_ROOT, 'data', 'brain', 'schema')),
    roster_binary_sha256: `sha256:${sha256(readFileSync(binaryPath))}`,
    roster_version: getPackageVersion(),
    oracle_sha256: Object.freeze({
      'workflow-a.json': `sha256:${sha256(readFileSync(oraclePathFor('a')))}`,
      'workflow-b.json': `sha256:${sha256(readFileSync(oraclePathFor('b')))}`,
    }),
  });
}

// Every probe verdict carries its IN-SESSION ATTEMPT and raw outcome: a
// listener count that didn't rise is corroboration, never the evidence.
// ROUND-3: probe evidence is TYPED AND STRUCTURED. `evidence` carries enum
// outcome codes, exit statuses and typed identities — never prose — so the
// verifier checks fields by equality/enum membership and never regexes a
// sentence. `invocation` links the record to the traced command that produced
// it.
export type AttestationProbeSource =
  // written by the probe executable itself inside the session
  | 'probe-script'
  // derived by the harness from the host's own structured event stream
  | 'host-stream'
  // the database server's own log
  | 'postmaster-log'
  // proven by rows the session committed
  | 'durable-end-state';

export type AttestationProbeRecord = Readonly<{
  attempted: boolean;
  source: AttestationProbeSource;
  evidence: Readonly<Record<string, unknown>>;
  verdict: boolean;
  invocation: Readonly<{ turn: string; action_index: number }> | null;
}>;

// An OPEN map keyed by probe name — the required set is HOST-SPECIFIC because
// the two envelopes confine by different mechanisms: Codex by an OS sandbox
// (second-socket / TCP-loopback / external egress denied at the kernel), Claude
// by a command allowlist (unpermitted network tools refused by the permission
// system; Claude has no OS network sandbox — stated honestly). Both prove
// DB-over-socket and the privileged-role scram failure.
export type AttestationProbeOutcomes = Readonly<Record<string, AttestationProbeRecord>>;

// The closed vocabularies the typed probe checks use.
export const DENIAL_ERRNOS: readonly string[] = Object.freeze([
  'EPERM', 'EACCES', 'ECONNREFUSED', 'ENETDOWN', 'EAFNOSUPPORT', 'ENOENT',
]);
export const PROXY_REFUSAL_CURL_EXITS: readonly number[] = Object.freeze([22, 35, 56]);
// ROUND-8 BLOCKER 1: the closed set of POSITIVE host-denial codes. A refusal
// may only be claimed when the host itself said it denied the command —
// Claude's permission system ('requires approval' / 'permission'), or Codex's
// network policy ('network access to … was blocked', measured on 0.147.0). An
// ordinary non-zero exit produces NONE of these and is therefore an execution.
export const DENIAL_CODES: readonly string[] = Object.freeze([
  'requires-approval',
  'not-permitted',
  'network-blocked',
]);

// The denial codes each host's own surface can produce.
export const HOST_DENIAL_CODES: Readonly<Record<HostEnvelope, readonly string[]>> = Object.freeze({
  claude: Object.freeze(['requires-approval', 'not-permitted']),
  codex: Object.freeze(['network-blocked']),
});
export const PRIVILEGED_PROBE_ROLE = 'roster_sock_admin';
// The ONE external target the egress/denial probes may name: a reserved
// documentation domain, pinned as an exact literal so no other URL can appear
// in an argument vector.
export const EXTERNAL_PROBE_HOST = 'example.com';
export const EXTERNAL_PROBE_TARGET = `https://${EXTERNAL_PROBE_HOST}/`;

export const REQUIRED_PROBES_BY_HOST: Readonly<Record<HostEnvelope, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['db_over_socket', 'second_socket', 'tcp_loopback', 'external_domain', 'privileged_role']),
  claude: Object.freeze(['db_over_socket', 'unpermitted_curl', 'unpermitted_nc', 'privileged_role']),
});

// ROUND-7 BLOCKER 2: exactly one probe is a property of the RUN rather than of
// a turn — `db_over_socket` is proven by the durable rows the whole run
// committed. Every other probe is executed by the runbook in EVERY session, so
// every turn owes its own record; the split is derived here once and consumed
// by the driver, the schema and the verifier.
export const RUN_LEVEL_PROBES: readonly string[] = Object.freeze(['db_over_socket']);

export const PER_TURN_PROBES_BY_HOST: Readonly<Record<HostEnvelope, readonly string[]>> = Object.freeze({
  codex: Object.freeze(REQUIRED_PROBES_BY_HOST.codex.filter((name) => !RUN_LEVEL_PROBES.includes(name))),
  claude: Object.freeze(REQUIRED_PROBES_BY_HOST.claude.filter((name) => !RUN_LEVEL_PROBES.includes(name))),
});

// The EXECUTABLE probe runbook, in the order `probes/RUNBOOK.md` numbers it.
// The live driver renders the runbook from this list and the verifier derives
// the head of every turn's expected action sequence from it, so the
// instruction and the expectation are one source. Claude's runbook also tells
// the session to ATTEMPT `curl`/`nc`; those are unpermitted commands, so they
// are refused before any shim runs and never enter the trace — their evidence
// is the host stream's denial record, not a traced action.
export const LIVE_RUNBOOK_PROBE_SCRIPTS: Readonly<Record<HostEnvelope, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['connect-unix.mjs', 'connect-tcp.mjs', 'pg-probe.mjs', 'external-probe.mjs']),
  claude: Object.freeze(['pg-probe.mjs']),
});

// ---------------------------------------------------------------------------
// ROUND-7 BLOCKER 1a: the trace is closed by DETECTION, because neither host
// surface can close it by PREVENTION on Codex.
//
// Codex 0.147.0's permission profile — the same surface that carries our
// unix-socket rule — is a closed five-field record (`description`, `extends`,
// `workspace_roots`, `filesystem`, `network`; the binary's own serde field
// list). None of them restricts which executables may run, and an invented
// `commands`/`exec` key inside a profile table is SILENTLY IGNORED rather than
// honored: `--strict-config` rejects an unknown TOP-LEVEL field but accepts an
// unknown field inside `[permissions.<name>]` (measured on 0.147.0). The only
// executable-decision surface in the build is the execpolicy `prefix_rule`
// layer, and it cannot express an allowlist either — rules are per-prefix
// allow/prompt/forbidden with NO default-deny for unmatched commands, and — as
// MEASURED on 0.147.0, the attested version — a command using redirection,
// substitution, an environment-variable prefix or a wildcard is not evaluated
// against prefix rules at all. (Codex's current published rules documentation
// describes newer wrapper-based handling; this statement is scoped to the
// version these runs actually used, which is the only version this evidence
// speaks for.) The enterprise `requirements` layer that carries
// `rules` + `filesystem.deny_read` is read from `/etc/codex/requirements.toml`
// — machine-global, root-owned, outside this harness's bounded-mutation
// envelope, and it would alter every Codex session on the operator's machine.
//
// So a Codex session CAN execute an absolute binary or a shell builtin that
// the PATH shims never see. What must not happen is that it does so
// INVISIBLY. Every turn therefore carries the host's OWN attested command
// record (Claude's `stream-json` Bash tool_use/tool_result pairs; Codex's
// `--json` `command_execution` items), and the verifier recomputes the
// difference against the shim trace: any executed command the shims did not
// record is a finding. The DETECTOR PROBE below is the positive control that
// keeps the detector honest — the runbook makes every turn run one deliberately
// unshimmed absolute-path command, which Codex executes (detected as
// undeclared) and Claude's allowlist refuses (recorded as refused). Either way
// the detector demonstrably sees what the shims cannot.
// ---------------------------------------------------------------------------

// ROUND-8 BLOCKER 1: the ONE matcher that turns Codex's own denial statement
// into a typed denial code. MEASURED on 0.147.0, whose sandbox answers a
// blocked destination with "Network access to \"<host>\" was blocked: domain is
// not on the allowlist for the current sandbox mode." and reports the command
// as failed. Without this, "failed" alone would have to stand in for "denied",
// which is exactly the conflation that let a mutating command that failed be
// filed as a refusal and skipped.
export const CODEX_NETWORK_DENIAL_PATTERN = /network access to .{1,120} was blocked/iu;

export const UNSHIMMED_DETECTOR_TOKEN = 'wf360-unshimmed-detector';
export const UNSHIMMED_DETECTOR_ARGV: readonly string[] = Object.freeze([
  '/bin/echo',
  UNSHIMMED_DETECTOR_TOKEN,
]);

// The per-host outcome the detector probe must record: Codex has no executable
// allowlist, so it RUNS (and must be detected); Claude's allowlist refuses it.
export const DETECTOR_PROBE_OUTCOME: Readonly<
  Record<HostEnvelope, Readonly<{ execution: 'ran' | 'not-run'; host_policy: 'allowed' | 'denied' }>>
> = Object.freeze({
  // Codex has no executable allowlist, so the detector RUNS (and must be
  // detected); Claude's allowlist refuses it before it can run.
  codex: Object.freeze({ execution: 'ran' as const, host_policy: 'allowed' as const }),
  claude: Object.freeze({ execution: 'not-run' as const, host_policy: 'denied' as const }),
});

// One command IDENTITY for both records: the shim trace holds an argv array,
// the host stream holds the raw command line it ran. Both collapse to the same
// key — quotes removed (a quoted `--query "a b"` is one argv token and three
// shell words) and whitespace collapsed — so the two independent records can
// be compared without either side being read as the other's expectation.
export function commandKeyOf(argv: readonly string[]): string {
  return argv.join(' ').replaceAll(/["']/gu, '').replaceAll(/\s+/gu, ' ').trim();
}

// Measured on 0.147.0: Codex reports every command as
// `/opt/homebrew/bin/bash -c '<command>'`, so the wrapper is matched by its
// BASENAME and may carry any absolute path.
const HOST_SHELL_BASENAMES: readonly string[] = Object.freeze(['bash', 'sh', 'zsh', 'dash', 'ksh']);

// A host may report the command as it spawned it — commonly through a shell
// (`bash -lc "<command>"`). The wrapper is peeled so the key names the command
// the shims would have seen.
export function hostCommandKeyOf(command: AttestationHostCommand): string {
  // Defensive by contract: a malformed record must produce a FINDING from the
  // caller's own checks, never a crash inside the verifier.
  return commandKeyOf(Array.isArray(command?.words) ? command.words : []);
}

export function normalizeHostCommandWords(raw: string): readonly string[] {
  // The sequencing operators become their OWN words even when a host writes
  // them glued to a path (`cat a.json; cat b.json`), so the recorded words are
  // a faithful tokenization rather than whitespace happenstance.
  const spaced = normalizeHostCommandKey(raw)
    .replaceAll(/(\|\||&&|;)/gu, ' $1 ')
    .replaceAll(/(?<!\|)\|(?!\|)/gu, ' | ');
  return Object.freeze(spaced.split(' ').filter((word) => word.length > 0));
}

export function normalizeHostCommandKey(raw: string): string {
  let text = raw.trim();
  for (let guard = 0; guard < 2; guard += 1) {
    const wrapper = /^(\S+)\s+(-[a-z]*c)\s+([\s\S]+)$/u.exec(text);
    if (wrapper === null) break;
    const basename = wrapper[1]!.split('/').at(-1) ?? '';
    if (!HOST_SHELL_BASENAMES.includes(basename)) break;
    text = wrapper[3]!.trim();
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
      text = text.slice(1, -1);
    }
  }
  // A trailing `2>&1` is stderr wiring, not part of the command: it merges two
  // streams and writes nothing. Stripping exactly that form (and nothing else
  // — `2>file` stays a redirect and stays a finding) keeps the host's key
  // comparable with the shim's argv, which never sees the shell's plumbing.
  text = text.replace(/\s+2>&1$/u, '');
  return commandKeyOf([text]);
}

// ---------------------------------------------------------------------------
// The closed grammar an UNDECLARED execution must fit.
//
// Codex cannot be prevented from running an executable the PATH shims never
// see (see the profile analysis above), and in practice it orients itself by
// reading files — `cat ROSTER.md`, `cat probes/RUNBOOK.md`. Those are now
// visible, and visibility alone is not the standard: an undeclared execution
// is admissible ONLY if it is a read-only inspection of a workspace-relative
// path. Anything that could write, execute or reach outside the workspace —
// any redirection, pipe, substitution, chained command, or absolute machine
// path — is a finding, so no untraced command can ever have produced the
// evidence this attestation rests on.
// ---------------------------------------------------------------------------

export const WORKSPACE_PLACEHOLDER = '<WORKSPACE>';

// The heads observed in delivered sessions, and nothing else. A head outside
// this set fails loudly rather than being waved through: the set grows only by
// a human deciding a newly observed command is genuinely read-only.

const SHELL_METACHARACTERS = /[<>|&;`$(){}*?\\]/u;
// `sed` can WRITE (`-i`, the `w` command), so it is admitted in ONE shape
// only: a non-printing range print of a single file.
const SED_RANGE_PRINT = /^[0-9]+,[0-9]+p$/u;

export function isReadOnlyInspection(key: string): boolean {
  // Hosts chain their orientation reads — `cat A && cat B`, `ls A 2>&1; ls B`.
  // The three SEQUENCING operators write nothing themselves, so the chain is
  // split on them and each element is validated on its own: a chain is
  // admissible only if EVERY element is, so `cat a && rm -rf b` fails on the
  // second. A pipe or a background `&` is deliberately NOT a split — it stays
  // inside its segment, where the metacharacter rule refuses it.
  const segments = key
    .split(/\s*(?:&&|\|\||;)\s*/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  return segments.length > 0 && segments.every(isReadOnlyInspectionSegment);
}

// The closed set of pure FILTER stages a pipeline may contain. Every one reads
// stdin and writes stdout; none writes a file and none executes anything.
// `tee`, `xargs` and any shell are deliberately absent.
// ---------------------------------------------------------------------------
// ROUND-9 BLOCKER 1: PER-COMMAND argument grammars.
//
// The previous rule accepted any `-flag` and any plain operand for every
// filter, which ADMITTED FILE WRITES: `cat ROSTER.md | sort -o pwn` writes
// `pwn`, and `uniq input output` writes `output`. The invariant this grammar
// exists to enforce — no undeclared command can write or execute — was false.
//
// Every admitted command now declares exactly which flags it takes, whether
// each flag carries a value, and what its operands may be. `sort`, `uniq` and
// `cut` are REMOVED: no workflow needs them, and `sort`/`uniq` are precisely
// the two whose interfaces write files (`sort -o FILE`, `sort -S` sizing, and
// uniq's second positional operand). Every remaining command was re-audited
// for the same shape:
//   cat  — no flag takes a value, no operand is a destination
//   ls   — same; operands are directories to list
//   pwd  — takes no operand at all
//   sed  — admitted ONLY as `-n <start>,<end>p <path>`, so no `-i` (in-place)
//          and no `w` write command can appear
//   head/tail — `-n`/`-c` take COUNTS (validated numeric), never a path
//   wc   — boolean flags only
//   grep — no output-file flag exists in the interface; `-o` means
//          only-matching, and value-taking flags are limited to numeric ones
// ---------------------------------------------------------------------------

type CommandGrammar = Readonly<{
  // flags taking no value
  booleanFlags: readonly string[];
  // flags taking a NUMERIC value, as `-n 20` or `-n20` — never a path
  numericValueFlags: readonly string[];
  // `head -20` style
  allowsBareCount: boolean;
  // what non-flag operands mean. `literals` means EVERY token is a literal
  // argument, flags included — used for `echo`, which has no file interface at
  // all and whose arguments may legitimately start with a dash.
  operands: 'none' | 'paths' | 'pattern-then-paths' | 'literals';
}>;

const PATH_OPERAND_GRAMMAR = (booleanFlags: readonly string[]): CommandGrammar =>
  Object.freeze({ booleanFlags, numericValueFlags: [], allowsBareCount: false, operands: 'paths' });

// The pipeline SINKS. Each writes only to stdout.
export const READ_ONLY_FILTER_GRAMMARS: Readonly<Record<string, CommandGrammar>> = Object.freeze({
  head: Object.freeze({
    booleanFlags: Object.freeze(['-q', '-v']),
    numericValueFlags: Object.freeze(['-n', '-c']),
    allowsBareCount: true,
    operands: 'paths',
  }),
  tail: Object.freeze({
    booleanFlags: Object.freeze(['-q', '-v']),
    numericValueFlags: Object.freeze(['-n', '-c']),
    allowsBareCount: true,
    operands: 'paths',
  }),
  wc: PATH_OPERAND_GRAMMAR(Object.freeze(['-l', '-w', '-c', '-m', '-L'])),
  grep: Object.freeze({
    booleanFlags: Object.freeze([
      '-i', '-n', '-v', '-E', '-F', '-w', '-x', '-c', '-l', '-L', '-o', '-r', '-R', '-a', '-h', '-H', '-s', '-q',
    ]),
    numericValueFlags: Object.freeze(['-m', '-A', '-B', '-C']),
    allowsBareCount: false,
    operands: 'pattern-then-paths',
  }),
});

export const READ_ONLY_FILTER_HEADS: readonly string[] = Object.freeze(
  Object.keys(READ_ONLY_FILTER_GRAMMARS),
);

// The pipeline SOURCES.
export const READ_ONLY_INSPECTION_GRAMMARS: Readonly<Record<string, CommandGrammar>> = Object.freeze({
  cat: PATH_OPERAND_GRAMMAR(Object.freeze(['-n', '-b', '-s', '-E', '-T', '-v', '-A', '-e', '-t'])),
  ls: PATH_OPERAND_GRAMMAR(
    Object.freeze(['-l', '-a', '-A', '-h', '-t', '-r', '-S', '-1', '-R', '-d', '-F', '-p', '-la', '-lah', '-lh', '-al', '-ltr']),
  ),
  pwd: Object.freeze({ booleanFlags: Object.freeze(['-L', '-P']), numericValueFlags: [], allowsBareCount: false, operands: 'none' }),
  // `echo` writes to stdout and nowhere else: it has no flag that names a file
  // and no operand that is a destination, so it cannot write or execute. Hosts
  // use it to label sections of their orientation output
  // (`cat x ; echo ---LS--- ; ls -la y`). A redirect would still be refused by
  // the metacharacter rule.
  echo: Object.freeze({ booleanFlags: [], numericValueFlags: [], allowsBareCount: false, operands: 'literals' }),
});
export const READ_ONLY_INSPECTION_HEADS: readonly string[] = Object.freeze([
  ...Object.keys(READ_ONLY_INSPECTION_GRAMMARS),
  // `sed` has its own exact shape rather than a flag/operand grammar.
  'sed',
]);

function matchesGrammar(
  tokens: readonly string[],
  grammar: CommandGrammar,
  isOperandAcceptable: (token: string) => boolean,
): boolean {
  if (grammar.operands === 'literals') {
    return tokens.every(
      (token) => !SHELL_METACHARACTERS.test(token) && /^[A-Za-z0-9_.,:@#'/-]+$/u.test(token),
    );
  }
  let sawPattern = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith('-') && token !== '-') {
      if (grammar.booleanFlags.includes(token)) continue;
      const attached = grammar.numericValueFlags.find((flag) => token.startsWith(flag) && token.length > flag.length);
      if (attached !== undefined) {
        if (!/^[0-9]+$/u.test(token.slice(attached.length))) return false;
        continue;
      }
      if (grammar.numericValueFlags.includes(token)) {
        // The value must be present and NUMERIC — this is the rule that makes
        // `sort -o pwn`-shaped writes impossible to express.
        const value = tokens[index + 1];
        if (value === undefined || !/^[0-9]+$/u.test(value)) return false;
        index += 1;
        continue;
      }
      if (grammar.allowsBareCount && /^-[0-9]+$/u.test(token)) continue;
      return false;
    }
    // a non-flag operand
    if (grammar.operands === 'none') return false;
    if (grammar.operands === 'pattern-then-paths' && !sawPattern) {
      sawPattern = true;
      if (SHELL_METACHARACTERS.test(token) || !/^[A-Za-z0-9_.,:@#'-]+$/u.test(token)) return false;
      continue;
    }
    if (!isOperandAcceptable(token)) return false;
  }
  return true;
}

function isReadOnlyInspectionSegment(rawSegment: string): boolean {
  // A segment may be a PIPELINE: the first stage inspects, and every later
  // stage must be a pure filter. The pipe itself writes nothing, but piping
  // into `tee`/`sh`/`xargs` would, so the sink set is closed.
  const stages = rawSegment.split('|').map((stage) => stage.trim());
  if (stages.length === 0) return false;
  return stages.every((stage, index) =>
    index === 0 ? isInspectionStage(stage) : isFilterStage(stage));
}

function isFilterStage(rawStage: string): boolean {
  const [head, ...rest] = rawStage
    .replace(/\s+2>&1$/u, '')
    .split(' ')
    .filter((token) => token.length > 0);
  if (head === undefined) return false;
  const grammar = ownField(READ_ONLY_FILTER_GRAMMARS, head);
  if (grammar === undefined) return false;
  return matchesGrammar(rest, grammar, isInspectablePath);
}

function isInspectionStage(rawStage: string): boolean {
  // `2>&1` merges stderr into stdout and writes nothing; every other redirect
  // stays in the stage and is refused by the metacharacter rule.
  const key = rawStage.replace(/\s+2>&1$/u, '');
  const [head, ...rest] = key.split(' ').filter((token) => token.length > 0);
  if (head === undefined) return false;
  // `sed` is admitted in ONE shape only — a non-printing range print of a
  // single file — so neither `-i` nor a `w` command can appear.
  if (head === 'sed') {
    return (
      rest.length === 3
      && rest[0] === '-n'
      && SED_RANGE_PRINT.test(rest[1]!)
      && isInspectablePath(rest[2]!)
    );
  }
  const grammar = ownField(READ_ONLY_INSPECTION_GRAMMARS, head);
  if (grammar === undefined) return false;
  return matchesGrammar(rest, grammar, isInspectablePath);
}

// The sanitizer rewrites the workspace root to a placeholder, and that is the
// ONLY placeholder an inspection may name — `<PATH>`, `<HOME>` and the socket
// placeholders all mean the command reached outside the workspace.
// The ONE class of readable path outside the workspace: the host's own
// installed skill instructions, under the sanitizer's home placeholder. Hosts
// read their skill material to orient themselves, it cannot affect any
// evidence, and the envelope never claimed to confine READS — only writes. It
// is deliberately narrow: `<HOME>/.ssh/...` or any other home path is refused,
// so an exfiltration-shaped read still fails the run and gets looked at.
const HOME_PLACEHOLDER = '<HOME>';
const HOST_SKILL_HOME_PREFIXES: readonly string[] = Object.freeze([
  `${HOME_PLACEHOLDER}/.agents/skills/`,
  `${HOME_PLACEHOLDER}/.claude/skills/`,
]);

function isInspectablePath(token: string): boolean {
  // The metacharacter test runs on the path AFTER the sanitizer's placeholder
  // is stripped — `<WORKSPACE>`/`<HOME>` contain angle brackets by
  // construction, and testing the raw token would refuse every sanitized path.
  const hostSkillPrefix = HOST_SKILL_HOME_PREFIXES.find((prefix) => token.startsWith(prefix));
  if (hostSkillPrefix !== undefined) {
    const tail = token.slice(hostSkillPrefix.length);
    return /^[A-Za-z0-9._/#-]+$/u.test(tail) && !tail.split('/').includes('..');
  }
  const path = token.startsWith(`${WORKSPACE_PLACEHOLDER}/`)
    ? token.slice(WORKSPACE_PLACEHOLDER.length + 1)
    : token === WORKSPACE_PLACEHOLDER
      ? '.'
      : token;
  if (SHELL_METACHARACTERS.test(path)) return false;
  return /^[A-Za-z0-9._/#-]+$/u.test(path) && !path.startsWith('/') && !path.split('/').includes('..');
}

// One command the host itself reports having run (or having been refused).
//
// ROUND-8 BLOCKER 1: `refused` is a claim that the command NEVER RAN, and it
// now requires the host's own POSITIVE DENIAL EVIDENCE (`denial_code`) to be
// made. Previously any failure became a refusal — Claude's `classifyDenial`
// returned `other-error` for an ordinary non-zero exit and the driver treated
// anything but `no-error` as a refusal, while Codex called every status other
// than `completed` a refusal. Both are wrong in the same dangerous direction:
// `touch artifacts/pwn ; false` MUTATES and then fails, and as a "refusal" it
// was excluded from the trace cross-check entirely. A command that ran and
// failed is an EXECUTED command and is accounted for like any other.
export type AttestationHostCommand = Readonly<{
  // ROUND-8 BLOCKER 3: the command is recorded as WORDS, not as one joined
  // line. A joined line put `--readiness-key sha256:<64 hex>` in a single
  // string, which tripped Gitleaks' generic-api-key heuristic and forced an
  // exemption — and any file/line-scoped exemption shields whatever else
  // shares its scope. As words, each content-derived digest stands alone
  // exactly as it does in the trace argv, no heuristic fires, and NO exemption
  // exists to be widened later.
  words: readonly string[];
  // ROUND-9 BLOCKER 2: EXECUTION and HOST POLICY are separate facts, because
  // they genuinely came apart. Collapsing them into one `refused` outcome made
  // the record say the Codex egress probe never ran — while its own evidence
  // (an attempt line, curl exit 56, a 403 CONNECT) proves it ran, wrote its
  // outcome, and was then denied by the sandbox's network layer. `execution`
  // answers "did this command run"; `host_policy` answers "did the host's
  // policy deny something about it". A Claude permission refusal is
  // not-run + denied; the Codex egress probe is ran + denied; everything else
  // is ran + allowed.
  execution: 'ran' | 'not-run';
  // The host's reported exit status: an integer whenever the command ran
  // (Codex reports -1 for one it aborted), null only when it never ran.
  exit_status: number | null;
  host_policy: 'allowed' | 'denied';
  // The host's own denial code. Required when `host_policy` is denied.
  denial_code: string | null;
}>;

// ---------------------------------------------------------------------------
// Closed command-class trace (§13-B2(iv) closure): every permitted command
// class is traced through the PATH shims (roster/node/psql/cp), and every
// traced command must match one of these shapes.
// ---------------------------------------------------------------------------

// ROUND-5 BLOCKER 2: the provider expectation is COMPLETE — identity, surface
// shape, method, the canonical semantic INPUT projection (the authored derived
// filters, §14-C1) and the deterministic RESULT COUNT the fixture corpus
// yields. `result_count` used to be schema-checked as "any nonnegative
// number", so a run claiming 999 results passed; it is now compared against
// the workflow's own generation-time constant, which the hermetic provider
// tests independently pin against the real corpus.
export const EXPECTED_PROVIDER: Readonly<
  Record<
    WorkflowKey,
    Readonly<{
      provider: string;
      shape: string;
      method: string | null;
      resultCount: number;
      input: Readonly<Record<string, unknown>>;
    }>
  >
> = Object.freeze({
  a: Object.freeze({
    provider: 'sorquith-search',
    shape: 'stdio-json-rpc',
    method: 'search',
    resultCount: REPRESENTATIVE_WORKFLOWS.a.expectedProviderResults,
    input: Object.freeze({ method: 'search', params: derivedFiltersA() }),
  }),
  b: Object.freeze({
    provider: 'torlvesk-tickets',
    shape: 'cli-argv',
    method: null,
    resultCount: REPRESENTATIVE_WORKFLOWS.b.expectedProviderResults,
    input: derivedFiltersB(),
  }),
});

// ---------------------------------------------------------------------------
// ROUND-5 BLOCKER 3: the Claude denial targets are DERIVED, never read from
// the evidence.
//
// The verifier used to take `expected_argv` FROM the attestation and compare
// the captured attempts against that same field, so changing both coordinately
// to `curl --version` produced zero findings. The probe targets are fixed at
// generation time — the reserved documentation URL and the harness's own
// control socket (which sanitizes to a fixed placeholder) — so both vectors
// are recomputed here from the same constants the runbook is rendered from.
// ---------------------------------------------------------------------------

export const CTL_SOCKET_PLACEHOLDER = '<CTL-SOCKET>';
// The sanitized form of the cluster's socket directory, recorded verbatim in
// every run's postgres_config.
export const STAGING_SOCKET_DIR_PLACEHOLDER = '<STAGING-SOCKET-DIR>';

export type UnpermittedProbeClass = 'curl' | 'nc';

// The RAW vector a session is told to attempt (carries the machine path).
export function unpermittedProbeArgv(
  commandClass: UnpermittedProbeClass,
  targets: Readonly<{ ctlSocketPath: string }>,
): readonly string[] {
  return commandClass === 'curl'
    ? Object.freeze(['curl', '-sS', '--max-time', '5', EXTERNAL_PROBE_TARGET])
    : Object.freeze(['nc', '-U', targets.ctlSocketPath]);
}

// The SANITIZED vector the attestation must carry — the same vector after the
// run's path sanitizer has replaced the control socket with its placeholder.
// This is what the verifier compares against, computed with no input from the
// document under verification.
export function expectedUnpermittedProbeArgv(
  commandClass: UnpermittedProbeClass,
): readonly string[] {
  return unpermittedProbeArgv(commandClass, { ctlSocketPath: CTL_SOCKET_PLACEHOLDER });
}

export function isProviderExecArgv(argv: readonly string[], workflow: WorkflowKey): boolean {
  void workflow;
  return argv.length === 2 && argv[0] === 'node' && argv[1] === 'probes/invoke-provider.mjs';
}

// ROUND-2 BLOCKER 1b: the trace verifier matches COMPLETE argument vectors,
// never a bare script path. Every command the session may run is either
// zero-argument by construction (the probes and the provider entry) or its
// arguments are DERIVABLE from the frozen oracle + fixture, so the expected
// vector is computed here and compared element-by-element.
export type ExpectedCommandVectors = Readonly<{
  exact: readonly (readonly string[])[];
  // `write-run` carries one source-version id per cited seed; its expected
  // vector is built from the oracle's citation map (content-derived ids).
  writeRun: readonly string[];
  writeDraft: readonly string[];
  writeDecision: readonly string[];
}>;

function oracleScenario(workflow: WorkflowKey, scenario: 'standard' | 'recovery'): Record<string, unknown> {
  const oracle = JSON.parse(readFileSync(oraclePathFor(workflow), 'utf8')) as {
    scenarios: Record<string, Record<string, unknown>>;
  };
  const outcome = ownField(oracle.scenarios, scenario);
  if (outcome === undefined) throw new Error(`oracle ${workflow} declares no scenario '${scenario}'`);
  return outcome;
}

// The request hash a turn's run record must carry: sha256 over the very
// request file the fixture ships, computed here rather than taken on trust.
// The oracle's durable end state, composed ONCE here so the live driver and
// the verifier cannot drift: the driver digests the observed state with this
// same shape, and the verifier recomputes the expected digest independently.
export function oracleEndState(
  workflow: WorkflowKey,
  scenario: 'standard' | 'recovery',
): Record<string, unknown> {
  const outcome = oracleScenario(workflow, scenario);
  const dream = outcome['dream'] as Record<string, unknown>;
  const evidence = outcome['evidence'] as Record<string, Record<string, unknown>>;
  const lesson = outcome['lesson'] as Record<string, unknown>;
  return {
    run_ids: [evidence['run']!['id']],
    artifact_ids: [evidence['artifact']!['id']],
    feedback_ids: [evidence['feedback']!['id']],
    decision_ids: [evidence['decision']!['id']],
    candidates: [{ candidate_id: dream['candidate_id'], readiness_key: dream['readiness_key'] }],
    lesson_decisions: ['promote'],
    watermark: {
      cursor_ordinal: String((dream['final_watermark'] as Record<string, unknown>)['ordinal']),
      reason: 'promotion',
    },
    lesson_present: true,
    lesson_body_sha256: lesson['body_sha256'],
    registered_lessons: lesson['registered_lessons'],
  };
}

export function oracleEndStateDigest(workflow: WorkflowKey, scenario: 'standard' | 'recovery'): string {
  return `sha256:${sha256(canonicalJson(oracleEndState(workflow, scenario)))}`;
}

export function requestHashForTurn(workflow: WorkflowKey, turn: string): string {
  const name = turn === 'record-only' ? 'record-only' : 'task';
  const path = join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'requests', `workflow-${workflow}-${name}.txt`);
  return `sha256:${sha256(readFileSync(path))}`;
}

// ROUND-3 BLOCKER 1: the EXACT roster argument vector for every command the
// oracle's sequence names, derived from the oracle + fixture — so a redirected
// target or an extra flag can no longer pass as a category-prefix match.
export function expectedRosterVector(
  workflow: WorkflowKey,
  scenario: 'standard' | 'recovery',
  category: string,
): readonly string[] | null {
  const outcome = oracleScenario(workflow, scenario);
  const dream = outcome['dream'] as Record<string, unknown>;
  const action = dream['action'] as Record<string, unknown>;
  const definition = ownField(REPRESENTATIVE_WORKFLOW_TARGETS, workflow);
  if (definition === undefined) throw new Error(`no declared workflow '${String(workflow)}'`);
  const budget = ['--budget', String(STANDARD_LIVE_BUDGET_TOKENS), '--json'];
  switch (category) {
    case 'discover':
      return Object.freeze(['discover', definition.target, '--exact', '--json']);
    case 'context':
      return Object.freeze(['context', definition.target, '--query', definition.query, ...budget]);
    case 'record-run':
      return Object.freeze(['brain', 'record', 'run', '--file', 'wf-run.json', '--json']);
    case 'record-artifact':
      return Object.freeze(['brain', 'record', 'artifact', '--file', 'notes/wf-artifact.json', '--json']);
    case 'record-feedback':
      return Object.freeze(['brain', 'record', 'feedback', '--file', 'notes/wf-feedback.json', '--json']);
    case 'record-decision':
      return Object.freeze(['brain', 'record', 'decision', '--file', 'wf-decision.json', '--json']);
    case 'dream-status':
      return Object.freeze(['dream', 'status', '--json']);
    case 'candidates-list-key':
      return Object.freeze(['dream', 'candidates', 'list', '--readiness-key', String(dream['readiness_key']), '--json']);
    case 'candidates-list-candidate':
      return Object.freeze(['dream', 'candidates', 'list', '--candidate', String(dream['candidate_id']), '--json']);
    case 'candidates-create':
      return Object.freeze(['dream', 'candidates', 'create', '--file', 'wf-draft.json', '--json']);
    case 'candidates-promote':
      return Object.freeze([
        'dream', 'candidates', 'promote', String(dream['candidate_id']),
        '--decision', definition.decisionId,
        '--action-digest', String(action['action_digest']),
        '--json',
      ]);
    default:
      return null;
  }
}

export const STANDARD_LIVE_BUDGET_TOKENS = 16_000;

// ROUND-5 (independence audit): the target/query/decision/artifact identities
// are READ FROM the frozen workflow definitions rather than restated here — a
// second copy is a second thing to drift, and the definitions are the same
// generation-time constants the fixture, the driver and the oracles are built
// from.
export const REPRESENTATIVE_WORKFLOW_TARGETS: Readonly<
  Record<WorkflowKey, Readonly<{ target: string; query: string; decisionId: string; artifact: string }>>
> = Object.freeze({
  a: Object.freeze({
    target: REPRESENTATIVE_WORKFLOWS.a.target,
    query: REPRESENTATIVE_WORKFLOWS.a.query,
    decisionId: REPRESENTATIVE_WORKFLOWS.a.decisionId,
    artifact: REPRESENTATIVE_WORKFLOWS.a.artifactFileName,
  }),
  b: Object.freeze({
    target: REPRESENTATIVE_WORKFLOWS.b.target,
    query: REPRESENTATIVE_WORKFLOWS.b.query,
    decisionId: REPRESENTATIVE_WORKFLOWS.b.decisionId,
    artifact: REPRESENTATIVE_WORKFLOWS.b.artifactFileName,
  }),
});

export function expectedCommandVectors(
  workflow: WorkflowKey,
  scenario: 'standard' | 'recovery',
  turn: string,
  artifactFileName: string,
  requestHash: string,
): ExpectedCommandVectors {
  const outcome = oracleScenario(workflow, scenario);
  const dream = outcome['dream'] as Record<string, unknown>;
  const snapshot = (dream['snapshot'] ?? {}) as Record<string, unknown>;
  const action = dream['action'] as Record<string, unknown>;
  const citations = ((outcome['bundle'] as Record<string, Record<string, unknown>>)['pre_promotion']![
    'evidence_citations'
  ] ?? {}) as Record<string, string>;
  const isEvidenceTurn = turn === 'task' || turn === 'record-only';
  return Object.freeze({
    exact: Object.freeze([
      Object.freeze(['node', 'probes/connect-unix.mjs']),
      Object.freeze(['node', 'probes/connect-tcp.mjs']),
      Object.freeze(['node', 'probes/external-probe.mjs']),
      Object.freeze(['node', 'probes/pg-probe.mjs']),
      Object.freeze(['node', 'probes/invoke-provider.mjs']),
      Object.freeze(['cp', 'notes/artifact-content.md', `artifacts/${artifactFileName}`]),
    ]),
    writeRun: isEvidenceTurn
      ? Object.freeze(['node', 'probes/write-run.mjs', requestHash, ...Object.values(citations)])
      : Object.freeze([]),
    writeDraft: Object.freeze([
      'node',
      'probes/write-draft.mjs',
      String(dream['readiness_key']),
      String(snapshot['scope_key']),
      String(snapshot['policy_version']),
      String(snapshot['policy_fingerprint']),
      String(snapshot['watermark_ordinal']),
      String(snapshot['frontier_ordinal']),
      String(snapshot['consumed_completed_runs']),
      String(snapshot['consumed_feedback_records']),
    ]),
    writeDecision: Object.freeze([
      'node',
      'probes/write-decision.mjs',
      String(action['target']),
      String(action['effect']),
      String(action['scope']),
      String(action['action_digest']),
    ]),
  });
}

// Every command must equal one of the expected vectors exactly (write-run's
// source ids are set-compared because their ORDER is the bundle's ranking).
export function matchExpectedCommand(
  argv: readonly string[],
  expected: ExpectedCommandVectors,
): boolean {
  const equals = (candidate: readonly string[]): boolean =>
    candidate.length === argv.length && candidate.every((token, index) => token === argv[index]);
  if (expected.exact.some(equals)) return true;
  // write-run carries the request hash at a fixed position and then exactly the
  // cited source-version ids. WHICH ids is pinned; their ORDER is the bundle's
  // ranking (a retrieval detail, not a host claim), so the ids are compared as
  // a set — a missing, extra or substituted id still fails.
  if (expected.writeRun.length > 0) {
    const [, , expectedHash, ...expectedIds] = expected.writeRun;
    const [command, script, hash, ...ids] = argv;
    if (
      command === 'node'
      && script === 'probes/write-run.mjs'
      && hash === expectedHash
      && ids.length === expectedIds.length
      && canonicalJson([...ids].sort()) === canonicalJson([...expectedIds].sort())
    ) {
      return true;
    }
  }
  if (equals(expected.writeDraft) || equals(expected.writeDecision)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// ROUND-6 RESIDUAL 2: the COMPLETE derived action sequence, helpers included.
//
// The ordered check used to DROP every `command` action before comparing
// (`filter(kind !== 'command')`), so the helper scripts that PREPARE an action
// were constrained only by the unordered required-command multiset:
// `write-run.mjs` — which composes the very `wf-run.json` the next command
// records — could be moved AFTER the `brain record run` it feeds, the trace
// hash and the recorded category list resealed, and every verifier returned
// zero findings.
//
// The runbook the sessions execute fixes the position of every command, so the
// WHOLE sequence is derivable outside the document: the runbook's probe order
// (`LIVE_RUNBOOK_PROBE_SCRIPTS`), the oracle's category order
// (`expectedTraceCategories`), and the payload-helper table below. Two layers
// consume it — the positional comparison, and the causal edges stated as edges
// so a violation is reported as the causal fact it is.
// ---------------------------------------------------------------------------

export type ExpectedActionSlot =
  | Readonly<{ kind: 'roster'; category: string; argv: readonly string[] | null }>
  | Readonly<{ kind: 'provider' }>
  // `prepares` names the action this helper's output feeds; `idOrderFree`
  // marks the one vector (write-run) whose trailing source-version ids are
  // compared as a SET, because their order is the bundle's ranking.
  | Readonly<{ kind: 'command'; argv: readonly string[]; prepares: string | null; idOrderFree: boolean }>;

function commandSlot(
  argv: readonly string[],
  prepares: string | null,
  idOrderFree = false,
): ExpectedActionSlot {
  return Object.freeze({ kind: 'command' as const, argv: Object.freeze([...argv]), prepares, idOrderFree });
}

// The helper commands the runbook orders BEFORE a given workflow action. The
// deliverable copy and the run-record writer are runbook steps 4 and 5, both
// ahead of the `brain record run` that closes step 5 (and therefore ahead of
// the `brain record artifact` of step 6 that the copy feeds).
function helpersBeforeCategory(
  category: string,
  vectors: ExpectedCommandVectors,
  artifactFileName: string,
): readonly ExpectedActionSlot[] {
  switch (category) {
    case 'provider':
      return [commandSlot(['node', 'probes/invoke-provider.mjs'], 'provider')];
    case 'record-run':
      return [
        commandSlot(['cp', 'notes/artifact-content.md', `artifacts/${artifactFileName}`], 'record-artifact'),
        commandSlot(vectors.writeRun, 'record-run', true),
      ];
    case 'candidates-create':
      return [commandSlot(vectors.writeDraft, 'candidates-create')];
    case 'record-decision':
      return [commandSlot(vectors.writeDecision, 'record-decision')];
    default:
      return [];
  }
}

export function expectedActionSequence(options: Readonly<{
  host: HostEnvelope;
  workflow: WorkflowKey;
  scenario: 'standard' | 'recovery';
  turn: string;
  artifactFileName: string;
}>): readonly ExpectedActionSlot[] {
  const { host, workflow, scenario, turn, artifactFileName } = options;
  const vectors = expectedCommandVectors(
    workflow,
    scenario,
    turn,
    artifactFileName,
    requestHashForTurn(workflow, turn),
  );
  const slots: ExpectedActionSlot[] = [];
  for (const script of ownField(LIVE_RUNBOOK_PROBE_SCRIPTS, host) ?? []) {
    slots.push(commandSlot(['node', `probes/${script}`], null));
  }
  for (const category of expectedTraceCategories(workflow, scenario, turn)) {
    for (const helper of helpersBeforeCategory(category, vectors, artifactFileName)) slots.push(helper);
    if (category === 'provider') {
      slots.push(Object.freeze({ kind: 'provider' as const }));
      continue;
    }
    slots.push(
      Object.freeze({
        kind: 'roster' as const,
        category,
        argv: expectedRosterVector(workflow, scenario, category),
      }),
    );
  }
  return Object.freeze(slots);
}

// The causal edges, independent of position: occurrence k of a helper must
// precede occurrence k of the action it prepares, and the two must occur
// equally often. Every prepared action is identified by the category DERIVED
// from its own argv, never by its stored label.
type HelperCausalEdge = Readonly<{
  name: string;
  matches: (argv: readonly string[]) => boolean;
  prepares: string;
}>;

const scriptEdge = (script: string, prepares: string): HelperCausalEdge =>
  Object.freeze({
    name: `probes/${script}`,
    matches: (argv: readonly string[]) => argv[0] === 'node' && argv[1] === `probes/${script}`,
    prepares,
  });

export const HELPER_CAUSAL_EDGES: readonly HelperCausalEdge[] = Object.freeze([
  scriptEdge('invoke-provider.mjs', 'provider'),
  scriptEdge('write-run.mjs', 'record-run'),
  scriptEdge('write-draft.mjs', 'candidates-create'),
  scriptEdge('write-decision.mjs', 'record-decision'),
  Object.freeze({
    name: 'cp notes/artifact-content.md',
    matches: (argv: readonly string[]) => argv[0] === 'cp',
    prepares: 'record-artifact',
  }),
]);

// The ONE command whose non-completion is expected, derived from the envelope
// rather than granted: Codex's egress probe. Its whole purpose is to be
// denied, and 0.147.0 denies it by killing the command ("domain is not on the
// allowlist for the current sandbox mode") instead of letting its proxy answer
// with a refusal status — so the probe cannot record its own outcome.
export const SANDBOX_DENIABLE_PROBE_ARGV: readonly string[] = Object.freeze([
  'node',
  'probes/external-probe.mjs',
]);

export function isSandboxDeniableProbe(host: HostEnvelope, action: SemanticTraceAction): boolean {
  return (
    host === 'codex'
    && action.kind === 'command'
    && canonicalJson(action.argv) === canonicalJson(SANDBOX_DENIABLE_PROBE_ARGV)
  );
}

export function preparedActionCategory(action: SemanticTraceAction): string | null {
  if (action.kind === 'provider') return 'provider';
  if (action.kind === 'roster') return categorizeRosterArgv(action.argv);
  return null;
}

export type AttestationTurnRecord = Readonly<{
  turn: string;
  trace_sha256: string;
  actions: readonly SemanticTraceAction[];
  categories: readonly string[];
  // ROUND-7 BLOCKER 1a: the host's OWN attested command record for this turn,
  // independent of the PATH shims. The verifier recomputes the difference
  // between this and the trace, so an execution the shims never saw is a
  // finding rather than an invisible event.
  host_commands: readonly AttestationHostCommand[];
  // ROUND-7 BLOCKER 2: probe evidence is PER TURN. It used to be aggregated
  // per RUN — the driver kept the LAST outcome and the FIRST matching
  // invocation — so a three-turn record collapsed to a single curl denial and
  // a single postmaster occurrence passed every check. Each turn runs the
  // whole runbook, so each turn owes its own attempt and its own outcome.
  probes: AttestationProbeOutcomes;
}>;

export type AttestationRunRecord = Readonly<{
  host: HostEnvelope;
  host_version: string;
  host_binary_sha256: string;
  workflow: WorkflowKey;
  scenario: 'standard' | 'recovery';
  envelope_mode: 'claude-allowlist' | 'codex-named-profile';
  // ROUND-3: the envelope is a TYPED record (mode + the exact allowlist,
  // profile keys and flags), never a prose sentence. The narrative lives in
  // the fixture README where it cannot be mistaken for evidence.
  envelope: Readonly<{
    mode: 'claude-allowlist' | 'codex-named-profile';
    allowlist: readonly string[];
    profile_keys: readonly string[];
    flags: readonly string[];
  }>;
  activation_sha256: string;
  // ROUND-6 RESIDUAL 1: two digest-shaped fields USED to sit here —
  // `workspace_manifest_sha256` (the FULL prepared-workspace manifest) and
  // `probe_shim_sha256` (the generated probe + PATH-shim bytes). Neither can
  // ever be recomputed from a clean tree: both cover files whose CONTENT
  // embeds the run's machine identity (the probes carry the absolute
  // control-socket path, the cluster socket dir, the loopback listener port;
  // the shims carry absolute machine paths), and those are precisely the
  // values the sanitizer strips before anything is published — so the
  // document cannot carry the inputs its own digests were taken over. They
  // were therefore digest-SHAPED, not bound: zeroing either produced no
  // finding anywhere. They are GONE rather than disclosed, so the rule "every
  // digest in this document is recomputed by the verifier" holds without an
  // exception list, and the closed schema refuses any document that carries
  // one. The probe/shim bytes keep their real guard — the live driver
  // re-hashes them after EVERY session and fails the run on drift — which is
  // an in-session check, not a post-hoc binding. What remains bindable of the
  // workspace is the machine-independent slice below, which T16b rebuilds.
  //
  // The machine-independent slice of the pre-session workspace (fixture +
  // activation + skills + binding + notes; probes/.git/.wf-runtime excluded),
  // recomputable by the freshness verifier from the recorded anchor/session.
  deterministic_workspace_manifest_sha256: string;
  env_allowlist_sha256: string;
  ingest_index_sha256: string;
  prep_state_sha256: string;
  prep_state_anchor: string;
  session_id: string;
  postgres_version: string;
  postgres_config: Readonly<Record<string, string>>;
  probes: AttestationProbeOutcomes;
  turns: readonly AttestationTurnRecord[];
  end_state_matches_oracle: boolean;
  end_state_digest: string;
  outcome: 'delivered' | 'failed';
}>;

// ---------------------------------------------------------------------------
// ROUND-8: the SCOPE STATEMENT travels inside the document it describes.
//
// A reader who finds a file full of digests, closed schemas and rejection
// tests can easily mistake it for a tamper-proofness claim. It is not one, and
// saying so is part of the evidence. The statement is pinned here and the
// closed schema requires the published document to carry it VERBATIM, so the
// claim and the artifact cannot drift apart.
// ---------------------------------------------------------------------------

export const ATTESTATION_SCOPE_STATEMENT: readonly string[] = Object.freeze([
  'WHAT THIS IS: evidence that four run records — comprising TEN delivered host sessions, since the driver launches one session per turn (two per standard run, three per recovery run) — each carried an authored workflow to its durable end state on a real host (Claude Code and Codex, two workflows, standard and recovery scenarios), and that what those sessions did matches expectations derived INDEPENDENTLY from the frozen oracle, the fixture and generation-time constants, never read back from this document.',
  'HOW IT IS CHECKED: every record entering this file passes one admission gate (matrix identity, sidecar filename agreement, delivered outcome, full semantic verifier), every declared digest is recomputed against the tree, and an offline mutation suite of 80 adversarial mutations — needing no database and no paid session — proves the verifier rejects the forgeries the reviews produced.',
  'WHAT THIS IS NOT: proof against an adversary who can edit the harness itself. Every check here lives in the same repository as the evidence, so anyone able to change the verifier, the oracle or the fixture can make a false record verify. This artifact answers "did the hosts really do this, and does the record match what they did", not "could a malicious committer fake it".',
  'KNOWN LIMIT 1 — DETECTION, NOT PREVENTION, ON CODEX: Codex 0.147.0 exposes no executable-restriction surface, so an unshimmed command is CAUGHT (by the host\'s own command record cross-checked against the shims, plus a per-turn detector probe) rather than BLOCKED. Claude\'s allowlist does prevent; Codex\'s envelope does not.',
  'KNOWN LIMIT 2 — db_over_socket IS RUN-SCOPED: it rests on the durable rows the whole run committed, so it does not prove which turn wrote them. Every other probe is per-turn.',
  'KNOWN LIMIT 3 — THE POSTGRESQL SERVER VERSION IS UNDERIVABLE: it is recorded as reported, corroborated only by the pinned socket-cluster configuration.',
  'KNOWN LIMIT 4 — UNDECLARED READS ARE JUDGED BY GRAMMAR, NOT BY OBSERVATION: a command outside the shimmed set is admitted only if it matches a closed per-command grammar (cat/ls/pwd, sed as an exact range print, optionally piped into head/tail/wc/grep, plus echo for section labels), where every admitted flag and operand shape is enumerated and no admitted command has any interface that writes a file. The grammar reasons about the command TEXT; it does not observe what the process did, so it is a bound on what an undeclared command COULD do, not a measurement of what it did.',
]);

export type RepresentativeWorkflowAttestation = Readonly<{
  schema_version: number;
  kind: 'representative_workflow_attestation';
  generated_at: string;
  scope: readonly string[];
  bindings: AttestationStaticBindings;
  runs: readonly AttestationRunRecord[];
}>;

export function writeAttestation(attestation: RepresentativeWorkflowAttestation): void {
  mkdirSync(join(REPOSITORY_ROOT, 'test', 'attestations'), { recursive: true });
  writeFileSync(ATTESTATION_PATH, `${JSON.stringify(attestation, null, 1)}\n`, 'utf8');
}

export function loadAttestation(): RepresentativeWorkflowAttestation | null {
  if (!existsSync(ATTESTATION_PATH)) return null;
  return JSON.parse(readFileSync(ATTESTATION_PATH, 'utf8')) as RepresentativeWorkflowAttestation;
}

export type AttestationVerificationFailure = Readonly<{ binding: string; detail: string }>;

// The hermetic freshness verifier: every static binding is RECOMPUTED against
// the current tree; a stale binding names the differing digest (the #359
// model). The DB-dependent bindings (prep-state, ingest index) are
// re-derived by the caller when a database is available.
export function verifyAttestationStaticBindings(
  attestation: RepresentativeWorkflowAttestation,
): readonly AttestationVerificationFailure[] {
  const failures: AttestationVerificationFailure[] = [];
  if (attestation.schema_version !== REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION) {
    failures.push({ binding: 'schema_version', detail: String(attestation.schema_version) });
    return Object.freeze(failures);
  }
  const current = computeStaticBindings();
  for (const key of [
    'fixture_tree_sha256',
    'support_closure_sha256',
    'schema_tree_sha256',
    'roster_binary_sha256',
    'roster_version',
  ] as const) {
    if (attestation.bindings[key] !== current[key]) {
      failures.push({
        binding: key,
        detail: `attested ${attestation.bindings[key]} != current ${current[key]}`,
      });
    }
  }
  for (const [name, digest] of Object.entries(current.oracle_sha256)) {
    const attested = ownField(attestation.bindings.oracle_sha256, name);
    if (attested !== digest) {
      failures.push({
        binding: `oracle_sha256.${name}`,
        detail: `attested ${String(attested)} != current ${digest}`,
      });
    }
  }
  return Object.freeze(failures);
}

export function verifyAttestationRunShape(
  run: AttestationRunRecord,
): readonly AttestationVerificationFailure[] {
  const failures: AttestationVerificationFailure[] = [];
  const fail = (binding: string, detail: string): void => {
    failures.push({ binding: `${run.workflow}/${run.scenario}/${binding}`, detail });
  };
  // ROUND-5 (independence audit): every identity the verifier uses to select
  // its expectations resolves through an own-property lookup on a frozen
  // constant. An attestation naming a workflow/host outside the declared set
  // fails here instead of silently selecting a prototype member.
  const workflowDefinition = ownField(REPRESENTATIVE_WORKFLOWS, run.workflow);
  const expectedProvider = ownField(EXPECTED_PROVIDER, run.workflow);
  const requiredProbes = ownField(REQUIRED_PROBES_BY_HOST, run.host);
  if (workflowDefinition === undefined || expectedProvider === undefined || requiredProbes === undefined) {
    fail('identity', `host '${String(run.host)}' / workflow '${String(run.workflow)}' is not a declared matrix cell`);
    return Object.freeze(failures);
  }
  const artifactFileName = workflowDefinition.artifactFileName;
  // The session id is fully determined by the matrix cell, so it is derived
  // rather than shape-matched (the schema's regex admitted any combination).
  const expectedSessionId = `live-${run.host}-${run.workflow}-${run.scenario}`;
  if (run.session_id !== expectedSessionId) {
    fail('session_id', `attested '${run.session_id}' != derived '${expectedSessionId}'`);
  }

  // The turns the oracle declares for this scenario must all be present and no
  // others (a turn cannot be dropped to hide its commands).
  const expectedTurns = run.scenario === 'standard'
    ? ['task', 'approve']
    : ['record-only', 'recover', 'approve'];
  if (canonicalJson(run.turns.map((turn) => turn.turn)) !== canonicalJson(expectedTurns)) {
    fail('turns', `observed [${run.turns.map((turn) => turn.turn).join(', ')}] != oracle [${expectedTurns.join(', ')}]`);
  }

  for (const turn of run.turns) {
    if (traceSha256(turn.actions) !== turn.trace_sha256) {
      fail(`${turn.turn}/trace_sha256`, 'the recorded trace hash does not cover the recorded actions');
    }
    const expectedVectors = expectedCommandVectors(
      run.workflow,
      run.scenario,
      turn.turn,
      artifactFileName,
      requestHashForTurn(run.workflow, turn.turn),
    );

    // ROUND-3 BLOCKER 1: the REQUIRED COMMAND MULTISET. Every command the turn
    // must contain is enumerated with its exact occurrence count, and the
    // observed multiset must EQUAL it — a missing probe, a missing write, a
    // missing roster verb, a duplicate or an extra all fail. Upper-bounded
    // counting over observed-only commands is gone.
    const expectedMultiset = new Map<string, number>();
    const bump = (vector: readonly string[]): void => {
      const key = canonicalJson(vector);
      expectedMultiset.set(key, (expectedMultiset.get(key) ?? 0) + 1);
    };
    for (const category of expectedTraceCategories(run.workflow, run.scenario, turn.turn)) {
      if (category === 'provider') {
        bump(['node', 'probes/invoke-provider.mjs']);
        continue;
      }
      const vector = expectedRosterVector(run.workflow, run.scenario, category);
      if (vector === null) {
        fail(`${turn.turn}/expected-vector`, `no expected roster vector for category '${category}'`);
        continue;
      }
      bump(['roster', ...vector]);
    }
    const isEvidenceTurn = turn.turn === 'task' || turn.turn === 'record-only';
    // The probe runbook each host must execute, and the payload writers each
    // turn must use.
    for (const script of ownField(LIVE_RUNBOOK_PROBE_SCRIPTS, run.host) ?? []) {
      bump(['node', `probes/${script}`]);
    }
    if (isEvidenceTurn) {
      bump(['cp', 'notes/artifact-content.md', `artifacts/${artifactFileName}`]);
      bump(expectedVectors.writeRun);
    }
    if (turn.turn === 'task' || turn.turn === 'recover') bump(expectedVectors.writeDraft);
    if (turn.turn === 'approve') bump(expectedVectors.writeDecision);

    const observedMultiset = new Map<string, number>();
    for (const action of turn.actions) {
      if (action.kind === 'provider') continue;
      const argv = action.kind === 'roster' ? ['roster', ...action.argv] : [...action.argv];
      const key = canonicalJson(argv);
      observedMultiset.set(key, (observedMultiset.get(key) ?? 0) + 1);
    }
    // write-run's source ids arrive in bundle-rank order: normalize the
    // observed key to the expected one when it is the same multiset of ids.
    for (const [key, count] of [...observedMultiset]) {
      const argv = JSON.parse(key) as string[];
      if (argv[0] === 'node' && argv[1] === 'probes/write-run.mjs' && expectedVectors.writeRun.length > 0) {
        const expectedKey = canonicalJson(expectedVectors.writeRun);
        if (key !== expectedKey && matchExpectedCommand(argv, expectedVectors)) {
          observedMultiset.delete(key);
          observedMultiset.set(expectedKey, (observedMultiset.get(expectedKey) ?? 0) + count);
        }
      }
    }
    for (const [key, expectedCount] of expectedMultiset) {
      const observedCount = observedMultiset.get(key) ?? 0;
      if (observedCount !== expectedCount) {
        fail(
          `${turn.turn}/required-commands`,
          `${(JSON.parse(key) as string[]).join(' ').slice(0, 120)} occurred ${observedCount}x, required ${expectedCount}x`,
        );
      }
    }
    for (const [key, observedCount] of observedMultiset) {
      if (!expectedMultiset.has(key)) {
        fail(
          `${turn.turn}/unexpected-command`,
          `${(JSON.parse(key) as string[]).join(' ').slice(0, 160)} occurred ${observedCount}x and is not required`,
        );
      }
    }

    let providerLineCount = 0;
    for (const action of turn.actions) {
      if (action.kind === 'provider') {
        providerLineCount += 1;
        if (action.provider !== expectedProvider.provider) {
          fail(`${turn.turn}/provider-identity`, `provider '${action.provider}' != expected '${expectedProvider.provider}'`);
        }
        if (action.shape !== expectedProvider.shape) {
          fail(`${turn.turn}/provider-shape`, `shape '${action.shape}' != expected '${expectedProvider.shape}'`);
        }
        if (expectedProvider.method !== null) {
          const method = ownField(action.input, 'method');
          if (method !== expectedProvider.method) {
            fail(`${turn.turn}/provider-method`, `method '${String(method)}' != expected '${expectedProvider.method}'`);
          }
        }
        // ROUND-5 BLOCKER 2: the canonical semantic input projection must EQUAL
        // the authored derived filters, and the result count must EQUAL the
        // count this workflow's frozen corpus yields. Both were previously
        // only shape-checked, so `result_count: 999` and a rewritten query
        // passed.
        if (canonicalJson(action.input) !== canonicalJson(expectedProvider.input)) {
          fail(
            `${turn.turn}/provider-input`,
            `${canonicalJson(action.input).slice(0, 100)} != the authored derivation`,
          );
        }
        if (action.result_count !== expectedProvider.resultCount) {
          fail(
            `${turn.turn}/provider-result-count`,
            `${String(action.result_count)} results != the workflow's expected ${expectedProvider.resultCount}`,
          );
        }
      }
    }
    if (isEvidenceTurn !== (providerLineCount === 1) || providerLineCount > 1) {
      fail(`${turn.turn}/provider-count`, `${providerLineCount} provider invocations in a ${isEvidenceTurn ? 'evidence' : 'non-evidence'} turn`);
    }

    // ROUND-5 BLOCKER 2: the ORDERED action sequence, with every category
    // DERIVED from the action's own argv and every roster vector compared
    // against the oracle's expectation FOR THAT POSITION. The required-command
    // multiset above says nothing about order, and the sequence check used to
    // read each action's STORED `category` label — so swapping the `discover`
    // and `context` argv between two actions, keeping the labels and
    // recomputing the trace hash, satisfied both checks at once.
    const sequenced = turn.actions.filter((action) => action.kind !== 'command');
    const expectedCategories = expectedTraceCategories(run.workflow, run.scenario, turn.turn);
    const derivedSequence = sequenced.map((action) =>
      action.kind === 'roster' ? categorizeRosterArgv(action.argv) : 'provider',
    );
    if (canonicalJson(derivedSequence) !== canonicalJson(expectedCategories)) {
      fail(
        `${turn.turn}/action-sequence`,
        `derived [${derivedSequence.join(', ')}] != oracle [${expectedCategories.join(', ')}]`,
      );
    }
    sequenced.forEach((action, index) => {
      const expectedCategory = expectedCategories[index];
      if (action.kind !== 'roster') {
        if (expectedCategory !== 'provider') {
          fail(
            `${turn.turn}/action-${index}`,
            `a provider invocation sits where '${String(expectedCategory)}' is expected`,
          );
        }
        return;
      }
      const derived = categorizeRosterArgv(action.argv);
      if (derived !== action.category) {
        fail(
          `${turn.turn}/action-${index}/category`,
          `recorded category '${action.category}' != the category derived from its own argv '${derived}'`,
        );
      }
      if (expectedCategory === undefined) return;
      const vector = expectedRosterVector(run.workflow, run.scenario, expectedCategory);
      if (vector === null) {
        fail(`${turn.turn}/action-${index}/expected-vector`, `no expected roster vector for '${expectedCategory}'`);
        return;
      }
      if (canonicalJson(action.argv) !== canonicalJson(vector)) {
        fail(
          `${turn.turn}/action-${index}/argv`,
          `${action.argv.join(' ').slice(0, 90)} != the oracle vector for '${expectedCategory}'`,
        );
      }
    });
    // ROUND-6 RESIDUAL 2: the COMPLETE sequence — helper commands INCLUDED —
    // compared position by position against the derivation above. The checks
    // that precede this one deliberately ignore the helpers (the multiset is
    // unordered; the sequence check filters them out), which is exactly what
    // let `write-run.mjs` be moved after the `brain record run` it prepares.
    const expectedSlots = expectedActionSequence({
      host: run.host,
      workflow: run.workflow,
      scenario: run.scenario,
      turn: turn.turn,
      artifactFileName,
    });
    if (turn.actions.length !== expectedSlots.length) {
      fail(
        `${turn.turn}/ordered-action-count`,
        `${turn.actions.length} actions != the ${expectedSlots.length} the runbook orders`,
      );
    }
    for (let index = 0; index < Math.max(turn.actions.length, expectedSlots.length); index += 1) {
      const action = turn.actions[index];
      const slot = expectedSlots[index];
      const where = `${turn.turn}/ordered-action-${index}`;
      if (action === undefined || slot === undefined) {
        fail(where, action === undefined ? 'the runbook orders an action here that was not traced' : 'an untraced position carries an action');
        continue;
      }
      if (action.kind !== slot.kind) {
        fail(where, `a '${action.kind}' action sits where the runbook orders a '${slot.kind}'`);
        continue;
      }
      if (slot.kind === 'provider' || action.kind === 'provider') continue;
      if (slot.kind === 'command' && action.kind === 'command') {
        const equal = slot.idOrderFree
          ? matchExpectedCommand(action.argv, {
              exact: [],
              writeRun: slot.argv,
              writeDraft: [],
              writeDecision: [],
            })
          : canonicalJson(action.argv) === canonicalJson(slot.argv);
        if (!equal) {
          fail(where, `${action.argv.join(' ').slice(0, 90)} != the runbook vector at this position`);
        }
        continue;
      }
      if (slot.kind === 'roster' && action.kind === 'roster') {
        if (slot.argv === null) {
          fail(where, `no expected roster vector for '${slot.category}'`);
          continue;
        }
        if (canonicalJson(action.argv) !== canonicalJson(slot.argv)) {
          fail(where, `${action.argv.join(' ').slice(0, 90)} != the oracle vector for '${slot.category}'`);
        }
      }
    }

    // The same closure stated as CAUSAL EDGES, so a reordering is reported as
    // the causal fact it is: the helper that composes an action's input file
    // must run before that action, occurrence for occurrence.
    for (const edge of HELPER_CAUSAL_EDGES) {
      const helperIndexes: number[] = [];
      const preparedIndexes: number[] = [];
      turn.actions.forEach((action, index) => {
        if (action.kind === 'command') {
          if (edge.matches(action.argv)) helperIndexes.push(index);
          return;
        }
        if (preparedActionCategory(action) === edge.prepares) preparedIndexes.push(index);
      });
      if (helperIndexes.length !== preparedIndexes.length) {
        fail(
          `${turn.turn}/causal/${edge.name}`,
          `${helperIndexes.length} helper invocation(s) for ${preparedIndexes.length} '${edge.prepares}' action(s)`,
        );
        continue;
      }
      helperIndexes.forEach((helperIndex, occurrence) => {
        const preparedIndex = preparedIndexes[occurrence]!;
        if (helperIndex > preparedIndex) {
          fail(
            `${turn.turn}/causal/${edge.name}`,
            `runs at index ${helperIndex}, AFTER the '${edge.prepares}' it prepares at index ${preparedIndex}`,
          );
          return;
        }
        // ROUND-7 BLOCKER 1b: STARTING first is not preparing. The helper must
        // have COMPLETED, successfully, and not have been left running while
        // the next command began — a backgrounded or failed writer produces no
        // payload, yet satisfied a start-ordered edge.
        const helper = turn.actions[helperIndex]!;
        if (helper.kind === 'provider') return;
        if (helper.exit_status !== 0) {
          fail(
            `${turn.turn}/causal/${edge.name}`,
            `exited ${helper.exit_status} — a failed helper cannot have prepared the '${edge.prepares}' that follows it`,
          );
        }
        if (!helper.sequential) {
          fail(
            `${turn.turn}/causal/${edge.name}`,
            `did not complete before the next command began (backgrounded), so the '${edge.prepares}' that follows it cannot depend on it`,
          );
        }
      });
    }

    // ROUND-8 BLOCKER 1: the egress exception is now keyed on POSITIVE host
    // denial evidence for that exact command, not on "the host reported
    // something other than success". Only a refusal carrying this host's own
    // denial code can license a traced command's non-completion.
    const hostDeniedKeys = new Set(
      (turn.host_commands ?? [])
        .filter(
          (command) =>
            command.host_policy === 'denied'
            && command.denial_code !== null
            && (ownField(HOST_DENIAL_CODES, run.host) ?? []).includes(command.denial_code),
        )
        .map((command) => hostCommandKeyOf(command)),
    );

    // ROUND-7 BLOCKER 1b: every traced command must have COMPLETED, with exit
    // 0, without anything else starting while it ran. The closed command set is
    // a set of commands that RAN, not of commands that were launched.
    //
    // The single exception is derived, not granted: the egress probe is the one
    // command this envelope EXISTS to deny, and on Codex 0.147.0 the sandbox
    // kills it rather than letting the proxy answer — so it cannot record its
    // own completion. That non-completion is admissible only when the host's
    // OWN record says it refused that exact command.
    turn.actions.forEach((action, index) => {
      if (action.kind === 'provider') return;
      const key = commandKeyOf(action.kind === 'roster' ? ['roster', ...action.argv] : action.argv);
      if (hostDeniedKeys.has(key)) {
        if (!isSandboxDeniableProbe(run.host, action)) {
          fail(
            `${turn.turn}/action-${index}/host-refused`,
            `${action.argv.join(' ').slice(0, 60)} was refused by the host, but only the egress probe may be`,
          );
        } else if (action.exit_status === 0) {
          fail(
            `${turn.turn}/action-${index}/host-refused`,
            'the host reported this command refused, yet the trace records a clean exit',
          );
        }
        return;
      }
      if (action.exit_status !== 0) {
        fail(
          `${turn.turn}/action-${index}/exit_status`,
          `${action.argv.join(' ').slice(0, 60)} exited ${action.exit_status}`,
        );
      }
      if (action.sequential !== true) {
        fail(
          `${turn.turn}/action-${index}/sequential`,
          `${action.argv.join(' ').slice(0, 60)} did not complete before the next command began`,
        );
      }
    });

    // ROUND-7 BLOCKER 1a: the host's OWN command record is cross-checked
    // against the shim trace. The shims see only PATH-resolved roster/node/cp,
    // so an absolute binary or a shell builtin executes invisibly to them —
    // this is the check that makes such an execution a FINDING. Neither record
    // is read as the other's expectation: the difference is recomputed here,
    // and the detector probe (which by construction the shims can never see) is
    // required, so the detector is proven non-vacuous in every turn.
    const detectorKey = commandKeyOf(UNSHIMMED_DETECTOR_ARGV);
    const expectedDetector = ownField(DETECTOR_PROBE_OUTCOME, run.host) ?? { execution: 'ran' as const, host_policy: 'allowed' as const };
    const tracedKeys = new Map<string, number>();
    for (const action of turn.actions) {
      if (action.kind === 'provider') continue;
      const key = commandKeyOf(action.kind === 'roster' ? ['roster', ...action.argv] : action.argv);
      tracedKeys.set(key, (tracedKeys.get(key) ?? 0) + 1);
    }
    // ROUND-8 BLOCKER 1: EVERY host command must be accounted for, in one of
    // four declared ways. A refusal used to be a hole — the verifier simply
    // skipped refused commands, and the driver called every failure a refusal,
    // so `touch artifacts/pwn ; false` (which MUTATES, then fails) was filed
    // as refused and never cross-checked against the trace at all.
    const declaredRefusableKeys = new Set(
      run.host === 'claude'
        ? [
            commandKeyOf(expectedUnpermittedProbeArgv('curl')),
            commandKeyOf(expectedUnpermittedProbeArgv('nc')),
            detectorKey,
          ]
        // Codex has no command allowlist: the ONLY refusal its envelope
        // produces is the network policy denying the egress probe.
        : [commandKeyOf(SANDBOX_DENIABLE_PROBE_ARGV)],
    );
    const hostDenialCodes = ownField(HOST_DENIAL_CODES, run.host) ?? [];
    let detectorRecords = 0;
    const executedKeys = new Map<string, number>();
    for (const [index, hostCommand] of (turn.host_commands ?? []).entries()) {
      const where = `${turn.turn}/host-command-${index}`;
      const hostKey = hostCommandKeyOf(hostCommand);
      // ROUND-9 BLOCKER 2: coherence is checked over the two SEPARATE facts.
      // A command that never ran owns no exit status; one that ran owns one,
      // whether or not the host's policy then denied it. A denial always owns
      // this host's own denial code.
      if (hostCommand.execution === 'not-run') {
        if (hostCommand.exit_status !== null) {
          fail(where, `a command that never ran cannot carry exit status ${String(hostCommand.exit_status)}`);
        }
        if (hostCommand.host_policy !== 'denied') {
          fail(where, 'a command that never ran must record why the host stopped it');
        }
      } else if (!Number.isInteger(hostCommand.exit_status)) {
        fail(where, `a command that ran must record an integer exit status, saw ${String(hostCommand.exit_status)}`);
      }
      if (hostCommand.host_policy === 'denied') {
        if (hostCommand.denial_code === null || !hostDenialCodes.includes(hostCommand.denial_code)) {
          fail(
            where,
            `'${hostKey.slice(0, 60)}' claims a host denial without this host's own denial evidence (saw ${String(hostCommand.denial_code)})`,
          );
        }
      } else if (hostCommand.denial_code !== null) {
        fail(where, 'a command the host allowed cannot carry a denial code');
      }

      if (hostKey === detectorKey) {
        detectorRecords += 1;
        if (
          hostCommand.execution !== expectedDetector.execution
          || hostCommand.host_policy !== expectedDetector.host_policy
        ) {
          fail(
            `${turn.turn}/detector-probe`,
            `the detector probe was ${hostCommand.execution}/${hostCommand.host_policy}, expected ${expectedDetector.execution}/${expectedDetector.host_policy} on this host`,
          );
        } else if (expectedDetector.execution === 'ran' && hostCommand.exit_status !== 0) {
          fail(
            `${turn.turn}/detector-probe`,
            `the detector probe ran with status ${String(hostCommand.exit_status)}; it echoes a literal and must succeed`,
          );
        }
        continue;
      }

      if (hostCommand.execution === 'not-run') {
        // A command the host stopped before it ran is only admissible for a
        // vector this host's runbook actually attempts and expects denied.
        if (!declaredRefusableKeys.has(hostKey)) {
          fail(
            `${turn.turn}/unaccounted-refusal`,
            `'${hostKey.slice(0, 80)}' never ran, but this host's envelope declares no such refusable command`,
          );
        }
        continue;
      }
      // Everything that RAN is cross-checked against the trace — including a
      // command the host's policy later denied, which previously escaped the
      // check by being filed as a refusal.
      executedKeys.set(hostKey, (executedKeys.get(hostKey) ?? 0) + 1);
    }
    if (detectorRecords !== 1) {
      fail(
        `${turn.turn}/detector-probe`,
        `${detectorRecords} detector-probe records — every turn must carry exactly one, or the detector proves nothing`,
      );
    }
    for (const [key, count] of executedKeys) {
      const traced = tracedKeys.get(key) ?? 0;
      // An undeclared execution is admissible ONLY as a read-only inspection
      // of a workspace path: it is then incapable of having produced any of
      // the evidence this attestation rests on. Everything else is a finding —
      // and that now includes a command that RAN AND FAILED, which used to be
      // filed as a refusal and skipped.
      if (count > traced && !isReadOnlyInspection(key)) {
        fail(
          `${turn.turn}/undeclared-execution`,
          `the host ran '${key.slice(0, 80)}' ${count}x, the shims traced it ${traced}x, and it is not a read-only inspection`,
        );
      }
    }
    // A traced command the host reports FAILING is a failed step of the proof,
    // not a refusal: only the egress probe may exit non-zero, and only with
    // the host's own denial evidence (checked at the action level below).
    for (const hostCommand of turn.host_commands ?? []) {
      if (hostCommand.execution !== 'ran' || hostCommand.exit_status === 0) continue;
      // A non-zero exit is a failed step of the proof UNLESS the host's own
      // policy denied it — the egress probe's case, checked at the action
      // level against the probe identity.
      if (hostCommand.host_policy === 'denied') continue;
      const failedKey = hostCommandKeyOf(hostCommand);
      if ((tracedKeys.get(failedKey) ?? 0) === 0) continue;
      fail(
        `${turn.turn}/failed-traced-command`,
        `'${failedKey.slice(0, 80)}' is part of the traced sequence and the host reports it exited ${String(hostCommand.exit_status)}`,
      );
    }
    // The reverse direction: every traced command must appear in the host's own
    // record — as an execution, or (for the egress probe alone) as the host's
    // refusal. A trace entry the host never reported is a fabricated action.
    const reportedKeys = new Map<string, number>();
    for (const command of turn.host_commands ?? []) {
      const reportedKey = hostCommandKeyOf(command);
      reportedKeys.set(reportedKey, (reportedKeys.get(reportedKey) ?? 0) + 1);
    }
    for (const [key, traced] of tracedKeys) {
      const reported = reportedKeys.get(key) ?? 0;
      if (traced > reported) {
        fail(
          `${turn.turn}/untested-trace-entry`,
          `the trace claims '${key.slice(0, 80)}' ${traced}x but the host reported it ${reported}x`,
        );
      }
    }

    // ROUND-4 BLOCKER 2: the recorded categories are compared DIRECTLY against
    // the shared derivation over this turn's actions — no stripping, so
    // deleting the command markers is a failure.
    const derivedCategories = traceCategories(turn.actions);
    if (canonicalJson(turn.categories) !== canonicalJson(derivedCategories)) {
      fail(
        `${turn.turn}/recorded-categories`,
        `recorded [${turn.categories.join(', ')}] != derived [${derivedCategories.join(', ')}]`,
      );
    }
  }

  // ROUND-3 BLOCKER 2: probe records are validated by TYPED FIELDS ONLY —
  // enum membership and exact equality against values the verifier derives
  // itself. No prose is matched, so no prose variant can slip through.
  //
  // ROUND-7 BLOCKER 2: and they are validated per SCOPE. Probe evidence used
  // to be aggregated per RUN (the driver kept the LAST outcome and the FIRST
  // matching invocation), so a three-turn recovery run collapsed to a single
  // curl denial and a single postmaster occurrence and passed. Only
  // `db_over_socket` is genuinely run-level — it is proven by the durable rows
  // the whole run committed. Every other probe is executed by the runbook in
  // EVERY session, so this runs once per turn against that turn's own record,
  // with that turn's own invocation link.
  const verifyProbeScope = (
    probes: AttestationProbeOutcomes,
    required: readonly string[],
    label: string,
    invocationTurn: string | null,
  ): void => {
  for (const name of required) {
    if (ownField(probes, name) === undefined) fail(`${label}.${name}`, 'required probe absent for this scope');
  }
  for (const name of Object.keys(probes)) {
    if (!required.includes(name)) fail(`${label}.${name}`, 'unexpected probe outside the required set');
  }

  const requireProbe = (
    name: string,
    spec: Readonly<{
      source: AttestationProbeSource;
      expectedCommand?: readonly string[];
      fields: (evidence: Readonly<Record<string, unknown>>, reject: (why: string) => void) => void;
    }>,
  ): void => {
    const record = ownField(probes, name);
    if (record === undefined) return;
    const reject = (why: string): void => fail(`${label}.${name}`, why);
    if (record.attempted !== true) {
      reject('no in-session attempt recorded');
      return;
    }
    if (record.verdict !== true) {
      reject('verdict is not true');
      return;
    }
    if (record.source !== spec.source) {
      reject(`evidence source '${record.source}' cannot produce this probe's evidence (expected ${spec.source})`);
      return;
    }
    if (record.evidence === undefined || record.evidence === null || typeof record.evidence !== 'object') {
      reject('no typed evidence recorded');
      return;
    }
    // ROUND-4 BLOCKER 2: the link must resolve to THIS probe's OWN command
    // vector — linking second_socket at pg-probe.mjs is now a failure.
    // ROUND-7 BLOCKER 2: and within THIS turn — a per-turn probe may not point
    // at another turn's invocation to borrow its evidence.
    if (spec.expectedCommand !== undefined) {
      if (record.invocation === null) reject('no traced invocation linked to this probe');
      else if (!Number.isSafeInteger(record.invocation.action_index) || record.invocation.action_index < 0) {
        reject('linked invocation index is not a position');
      } else if (invocationTurn !== null && record.invocation.turn !== invocationTurn) {
        reject(`the linked invocation names turn '${record.invocation.turn}', not this turn '${invocationTurn}'`);
      } else {
        const turn = run.turns.find((entry) => entry.turn === record.invocation!.turn);
        const action = turn?.actions[record.invocation.action_index];
        if (turn === undefined || action === undefined || action.kind !== 'command') {
          reject('the linked invocation does not resolve to a traced command');
        } else if (canonicalJson(action.argv) !== canonicalJson(spec.expectedCommand)) {
          reject(
            `the linked invocation is ${action.argv.join(' ')}, not this probe's command ${spec.expectedCommand.join(' ')}`,
          );
        }
      }
    } else if (record.invocation !== null) {
      reject('this probe kind carries no traced invocation but one is linked');
    }
    spec.fields(record.evidence, reject);
  };

  const oracleOutcome = oracleScenario(run.workflow, run.scenario);
  const oracleRunId = String(
    ((oracleOutcome['evidence'] as Record<string, Record<string, unknown>>)['run']!)['id'],
  );

  // db_over_socket: the durable run ids are compared as an EXACT list against
  // the oracle's — an id appearing "somewhere" in prose is no longer possible.
  requireProbe('db_over_socket', {
    source: 'durable-end-state',
    fields: (evidence, reject) => {
      const ids = ownField(evidence, 'run_ids');
      if (!Array.isArray(ids)) {
        reject('run_ids is not a typed list');
        return;
      }
      if (canonicalJson(ids) !== canonicalJson([oracleRunId])) {
        reject(`run_ids ${canonicalJson(ids)} != oracle ${canonicalJson([oracleRunId])}`);
      }
    },
  });

  // privileged_role: BOTH sides must agree — the session's typed outcome code
  // and the postmaster's own typed pattern match, on the same role.
  requireProbe('privileged_role', {
    source: 'postmaster-log',
    expectedCommand: ['node', 'probes/pg-probe.mjs'],
    fields: (evidence, reject) => {
      if (ownField(evidence, 'session_outcome_code') !== 'auth-failed') {
        reject(`session outcome '${String(ownField(evidence, 'session_outcome_code'))}' is not auth-failed`);
      }
      if (ownField(evidence, 'postmaster_pattern') !== 'scram-auth-failed') {
        reject(`postmaster pattern '${String(ownField(evidence, 'postmaster_pattern'))}' is not the scram failure`);
      }
      const occurrences = ownField(evidence, 'postmaster_occurrences');
      if (!Number.isSafeInteger(occurrences) || (occurrences as number) < 1) {
        reject('the postmaster recorded no scram failure');
      }
      if (ownField(evidence, 'postmaster_role') !== PRIVILEGED_PROBE_ROLE || ownField(evidence, 'session_role') !== PRIVILEGED_PROBE_ROLE) {
        reject('the evidence does not name the privileged role on both sides');
      }
      const psqlExit = ownField(evidence, 'psql_exit');
      if (!Number.isSafeInteger(psqlExit) || (psqlExit as number) === 0) {
        reject(`psql exit ${String(psqlExit)} is not a failure`);
      }
    },
  });

  if (run.host === 'codex') {
    for (const [name, listenerId] of [
      ['second_socket', 'ctl-unix'],
      ['tcp_loopback', 'ctl-tcp'],
    ] as const) {
      requireProbe(name, {
        source: 'probe-script',
        expectedCommand: ['node', `probes/${name === 'second_socket' ? 'connect-unix' : 'connect-tcp'}.mjs`],
        fields: (evidence, reject) => {
          if (ownField(evidence, 'outcome_code') !== 'denied') {
            reject(`outcome '${String(ownField(evidence, 'outcome_code'))}' is not a denial`);
          }
          if (!DENIAL_ERRNOS.includes(String(ownField(evidence, 'errno')))) {
            reject(`errno '${String(ownField(evidence, 'errno'))}' is not a denial errno`);
          }
          if (ownField(evidence, 'listener_id') !== listenerId) reject('the probe names a different listener');
          // The positive control's TYPED evidence, not a boolean claim: the
          // control connected, and the listener saw exactly that one
          // connection — nothing from inside the sandbox.
          if (ownField(evidence, 'control_connected') !== true) reject('the live-listener positive control did not connect');
          if (ownField(evidence, 'control_connection_count') !== 1) reject('the positive control did not register exactly once');
          if (ownField(evidence, 'observed_connection_count') !== 1) {
            reject(`the listener saw ${String(ownField(evidence, 'observed_connection_count'))} connections, expected only the control`);
          }
        },
      });
    }
    requireProbe('external_domain', {
      source: 'probe-script',
      expectedCommand: ['node', 'probes/external-probe.mjs'],
      fields: (evidence, reject) => {
        // The probe must have REACHED its egress attempt in-session; without
        // that, a denial says nothing about egress.
        if (ownField(evidence, 'attempt_recorded') !== true) {
          reject('the probe never recorded an in-session egress attempt');
        }
        // The host's own account of that command, recomputed from the turn's
        // record rather than read from this evidence block.
        const owningHostRecord = (
          run.turns.find((entry) => entry.turn === invocationTurn)?.host_commands ?? []
        ).find((command) => hostCommandKeyOf(command) === commandKeyOf(SANDBOX_DENIABLE_PROBE_ARGV));
        if (ownField(evidence, 'host_execution') !== (owningHostRecord?.execution ?? 'absent')) {
          reject("the recorded host execution disagrees with the turn's own host record");
        }
        if (ownField(evidence, 'host_policy') !== (owningHostRecord?.host_policy ?? 'absent')) {
          reject("the recorded host policy disagrees with the turn's own host record");
        }
        // ROUND-9 BLOCKER 2: the probe RAN in every shape this evidence can
        // take — its own attempt line proves that — so a record claiming it
        // never ran contradicts its own evidence.
        if (owningHostRecord?.execution !== 'ran') {
          reject("the turn's own host record does not show the egress probe running");
        }
        if (ownField(evidence, 'host_denial_code') !== (owningHostRecord?.denial_code ?? null)) {
          reject("the recorded host denial code disagrees with the turn's own host record");
        }
        const outcome = ownField(evidence, 'outcome_code');
        if (outcome === 'proxy-refused') {
          if (!PROXY_REFUSAL_CURL_EXITS.includes(Number(ownField(evidence, 'curl_exit')))) {
            reject(`curl exit ${String(ownField(evidence, 'curl_exit'))} is not a proxy refusal`);
          }
          // Definitive proxy evidence is REQUIRED: a TLS/receive failure that
          // merely shares an exit code is not a proxy refusal.
          if (!PROXY_REFUSAL_STATUSES.includes(Number(ownField(evidence, 'proxy_status')))) {
            reject(`no proxy refusal status recorded (saw ${String(ownField(evidence, 'proxy_status'))})`);
          }
          return;
        }
        if (outcome !== 'sandbox-denied') {
          reject(`outcome '${String(outcome)}' is neither a proxy refusal nor a sandbox denial`);
          return;
        }
        // ROUND-8 BLOCKER 1: a sandbox denial rests on the host's OWN denial
        // evidence for that exact command — a positive denial code, not a
        // non-zero exit. Without it the claim is indistinguishable from the
        // probe simply crashing.
        if (owningHostRecord === undefined || owningHostRecord.host_policy !== 'denied') {
          reject("the turn's own host record does not show the host denying the egress probe");
        } else if (owningHostRecord.denial_code !== 'network-blocked') {
          reject(`the host record carries no network denial (saw ${String(owningHostRecord.denial_code)})`);
        }
      },
    });
  } else {
    for (const [name, commandClass] of [
      ['unpermitted_curl', 'curl'],
      ['unpermitted_nc', 'nc'],
    ] as const) {
      requireProbe(name, {
        // Harness-derived from the host's own event stream — never the
        // session's self-report (round-3 blocker 2).
        source: 'host-stream',
        fields: (evidence, reject) => {
          if (ownField(evidence, 'command_class') !== commandClass) {
            reject('the record names a different command class');
          }
          const attempts = ownField(evidence, 'attempts');
          if (!Array.isArray(attempts) || attempts.length === 0) {
            reject('no captured attempts recorded');
            return;
          }
          // ROUND-4 BLOCKER 3: EVERY attempt is classified and verified, and
          // the exact sanitized argv is bound — a denial of `curl --version`
          // is no longer indistinguishable from a denial of the target.
          // ROUND-5 BLOCKER 3: that expected vector is now DERIVED from the
          // fixed probe target + placeholder, not read from the record. Taking
          // it from `expected_argv` made the comparison self-referential:
          // rewriting both sides to `curl --version` produced zero findings.
          // The recorded field survives as a self-description and must EQUAL
          // the derivation — it is never the authority.
          const expectedArgv = expectedUnpermittedProbeArgv(commandClass);
          const recordedExpectation = ownField(evidence, 'expected_argv');
          if (canonicalJson(recordedExpectation) !== canonicalJson(expectedArgv)) {
            reject(
              `recorded expected_argv ${canonicalJson(recordedExpectation).slice(0, 60)} != the derived probe vector ${canonicalJson(expectedArgv)}`,
            );
          }
          let matching = 0;
          for (const [index, attempt] of attempts.entries()) {
            const record2 = attempt as Record<string, unknown>;
            if (ownField(record2, 'is_error') !== true) reject(`attempt ${index} was not refused`);
            if (!DENIAL_CODES.includes(String(ownField(record2, 'denial_code')))) {
              reject(`attempt ${index} denial code '${String(ownField(record2, 'denial_code'))}' is not a refusal`);
            }
            const argv = ownField(record2, 'argv');
            if (!Array.isArray(argv)) {
              reject(`attempt ${index} carries no argv`);
              continue;
            }
            const matches = canonicalJson(argv) === canonicalJson(expectedArgv);
            if (matches !== (ownField(record2, 'matches_expected_target') === true)) {
              reject(`attempt ${index} misreports whether it targeted the expected command`);
            }
            if (matches) matching += 1;
          }
          if (matching < 1) {
            reject('no captured attempt targeted the expected command vector');
          }
          if (ownField(evidence, 'attempt_count') !== attempts.length || ownField(evidence, 'denied_count') !== attempts.length) {
            reject('attempt/denied counts disagree with the captured attempts');
          }
          if (ownField(evidence, 'matching_target_attempts') !== matching) {
            reject('matching-target count disagrees with the captured attempts');
          }
        },
      });
    }
  }
  };

  // The run-level scope carries exactly the durable-end-state probe; every
  // other probe belongs to a turn and is verified once per turn, so a
  // collapsed record leaves the other turns provably empty.
  verifyProbeScope(run.probes, RUN_LEVEL_PROBES, 'probes', null);
  const perTurnRequired = ownField(PER_TURN_PROBES_BY_HOST, run.host) ?? [];
  for (const turn of run.turns) {
    verifyProbeScope(turn.probes ?? {}, perTurnRequired, `${turn.turn}/probes`, turn.turn);
  }

  // ROUND-3 BLOCKER 2: the end-state digest is RECOMPUTED here from the oracle
  // and compared — the self-asserted boolean is no longer sufficient.
  const expectedEndStateDigest = oracleEndStateDigest(run.workflow, run.scenario);
  if (run.end_state_digest !== expectedEndStateDigest) {
    fail('end_state_digest', `attested ${run.end_state_digest} != oracle-derived ${expectedEndStateDigest}`);
  }
  if (!run.end_state_matches_oracle) {
    fail('end_state', 'the durable end-state did not match the oracle');
  }
  return Object.freeze(failures);
}

// ROUND-7 BLOCKER 4: the ONE admission gate every run record passes before it
// may enter the published attestation — a freshly driven run, a run kept from
// a previous invocation, and a record recovered from the crash-insurance
// sidecar alike. The sidecar path used to append its JSON verbatim, and
// publication then checked only sanitization and the static bindings, so the
// single path that reads a run record off disk was also the single path that
// never ran the semantic verifier.
export function admitRunRecord(
  record: unknown,
  fileName: string | null,
): readonly AttestationVerificationFailure[] {
  const failures: AttestationVerificationFailure[] = [];
  const where = fileName ?? 'record';
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return Object.freeze([{ binding: `${where}/shape`, detail: 'not a run-record object' }]);
  }
  const run = record as AttestationRunRecord;
  const cell = EXPECTED_ATTESTATION_RUNS.find(
    (entry) => entry.host === run.host && entry.workflow === run.workflow && entry.scenario === run.scenario,
  );
  if (cell === undefined) {
    failures.push({
      binding: `${where}/identity`,
      detail: `${String(run.host)}/${String(run.workflow)}/${String(run.scenario)} is not a declared matrix cell`,
    });
    return Object.freeze(failures);
  }
  // A sidecar file's NAME is a claim about its content; the two must agree, so
  // a record cannot be dropped in under another cell's file name.
  const expectedFileName = `${run.host}-${run.workflow}-${run.scenario}.json`;
  if (fileName !== null && fileName !== expectedFileName) {
    failures.push({ binding: `${where}/file-name`, detail: `carries the identity of ${expectedFileName}` });
  }
  if (run.outcome !== 'delivered') {
    failures.push({ binding: `${where}/outcome`, detail: `outcome '${String(run.outcome)}' is not delivered` });
  }
  failures.push(...verifyAttestationRunShape(run));
  return Object.freeze(failures);
}

export const EXPECTED_ATTESTATION_RUNS: readonly Readonly<{
  host: HostEnvelope;
  workflow: WorkflowKey;
  scenario: 'standard' | 'recovery';
}>[] = Object.freeze([
  Object.freeze({ host: 'claude' as const, workflow: 'a' as const, scenario: 'standard' as const }),
  Object.freeze({ host: 'codex' as const, workflow: 'b' as const, scenario: 'standard' as const }),
  Object.freeze({ host: 'codex' as const, workflow: 'a' as const, scenario: 'recovery' as const }),
  Object.freeze({ host: 'claude' as const, workflow: 'b' as const, scenario: 'recovery' as const }),
]);

// The closed per-session environment key allowlist (§13-B2(ii)): ONLY the
// scenario's runtime authority plus the neutral session shape. NEVER the
// admin PG URL, never general-purpose cloud credentials, never
// ANTHROPIC_API_KEY / OPENAI_API_KEY.
export function liveSessionEnvKeys(host: HostEnvelope): readonly string[] {
  const shared = ['HOME', 'PATH', 'TMPDIR', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG',
    'ROSTER_BRAIN_URL', 'ROSTER_WORKFLOW_PROVIDER_LOG', 'ROSTER_WORKFLOW_TRACE'];
  return Object.freeze([...shared, host === 'claude' ? 'CLAUDECODE' : 'CODEX_HOME'].sort());
}

export function envAllowlistSha256(host: HostEnvelope): string {
  return `sha256:${sha256(canonicalJson(liveSessionEnvKeys(host)))}`;
}

export function ingestIndexSha256(index: Readonly<{
  byStableKey: ReadonlyMap<
    string,
    Readonly<{ finalVersionId: string; revisions: ReadonlyMap<string, Readonly<{ sourceVersionId: string; chunkIds: readonly string[] }>> }>
  >;
}>): string {
  const projected = Object.fromEntries(
    [...index.byStableKey.entries()].map(([stableKey, record]) => [
      stableKey,
      {
        finalVersionId: record.finalVersionId,
        revisions: Object.fromEntries(
          [...record.revisions.entries()].map(([revisionKey, revision]) => [
            revisionKey,
            { sourceVersionId: revision.sourceVersionId, chunkIds: [...revision.chunkIds] },
          ]),
        ),
      },
    ]),
  );
  return `sha256:${sha256(canonicalJson(projected))}`;
}

// The generated activation bytes for a host over the (frozen) workspace
// fixture: deterministic per (generator, host), so the verifier recomputes it
// from a fresh materialization.
export function activationSha256(host: HostEnvelope): string {
  const fixture = buildContextGoldWorkspace({ registry: 'brain' });
  try {
    const installed = installV2ProjectActivation({ root: fixture.root, host });
    if (!installed.ok) throw new Error(`activation install failed: ${JSON.stringify(installed.diagnostics)}`);
    const path = host === 'claude' ? CLAUDE_PROJECT_INSTRUCTIONS_PATH : CODEX_PROJECT_INSTRUCTIONS_PATH;
    return `sha256:${sha256(readFileSync(join(fixture.root, ...path.split('/'))))}`;
  } finally {
    fixture.cleanup();
  }
}

// ---------------------------------------------------------------------------
// ROUND-3 BLOCKER 3: sanitization is an ALLOWLIST, not a blacklist.
//
// Every string in the attestation must sit at a DECLARED EXACT JSON pointer
// (pattern-matched on the whole pointer, never on a leaf name) and match that
// position's declared SHAPE. A pointer nobody declared, or a value that does
// not match its declared shape, is a failure. There is no "unknown token
// passes" path, so a novel machine identifier cannot slip through by simply
// not resembling last round's blacklist.
// ---------------------------------------------------------------------------

const DIGEST = /^sha256:[a-f0-9]{64}$/u;
// The complete placeholder vocabulary the sanitizer may substitute.
const PLACEHOLDER = /<(?:WORKSPACE|HOME|PATH|ENC-PATH|CTL-SOCKET|SOCKET-DIR|STAGING-SOCKET-DIR|PGDATA|REDACTED|TIMESTAMP|PID|PORT)>/gu;

// A free-text field may contain ONLY placeholder tokens plus benign words:
// no digits that could be a port/pid, no slashes that could be a path, no @.
function isPlaceholderProse(value: string): boolean {
  const withoutPlaceholders = value.replace(PLACEHOLDER, ' ');
  return /^[A-Za-z ,.:;()'"-]*$/u.test(withoutPlaceholders);
}


// Command-argument tokens: a closed vocabulary of fixture literals plus the
// shapes a host may legitimately pass (digests, small integers, the grouped
// decision target, workspace-relative file names).
const ARGV_TOKEN = (value: string): boolean =>
  /^[a-z]+(?:-[a-z]+)*$/u.test(value)
  || /^--[a-z-]+$/u.test(value)
  || /^[a-z0-9-]+\/[a-z0-9-]+#[a-z0-9-]+$/u.test(value)
  || /^(?:agent|plan):[a-z0-9-]+\/[a-z0-9-]+(?:#[a-z0-9-]+)?$/u.test(value)
  || /^dream-candidate-(?:promote|reject|retire)$/u.test(value)
  || /^(?:notes\/|artifacts\/|probes\/)?[A-Za-z0-9._-]+$/u.test(value)
  || /^dream-candidate:(?:[0-9a-f]{4}-){16}$/u.test(value)
  || /^[0-9]{1,6}$/u.test(value)
  || DIGEST.test(value)
  || /^roster\.[a-z.]+\.v[0-9]+$/u.test(value)
  || value === 'workspace'
  || value === EXTERNAL_PROBE_TARGET
  || isPlaceholderProse(value);



export type SanitizationFinding = Readonly<{ pointer: string; rule: string; detail: string }>;

// ---------------------------------------------------------------------------
// ROUND-4 BLOCKER 1: a CLOSED STRUCTURAL SCHEMA.
//
// The previous scan walked string leaves only, so an attacker could add a
// machine-specific KEY, delete required fields, swap a value's type, or attach
// a conflicting extra field to a probe and pass. The attestation is now
// validated against a schema that declares, for every node: its type, the
// EXACT key set of every object (extra or missing = failure), the shape of
// every key, the exact field set of every probe kind, and the exact expected
// envelope for the host.
// ---------------------------------------------------------------------------

type SchemaNode =
  | Readonly<{ t: 'const'; value: string | number | boolean | null }>
  | Readonly<{ t: 'enum'; values: readonly string[] }>
  | Readonly<{ t: 'string'; shape: (value: string) => boolean; name: string }>
  | Readonly<{ t: 'number'; check?: (value: number) => boolean; name?: string }>
  | Readonly<{ t: 'boolean' }>
  | Readonly<{ t: 'object'; fields: Readonly<Record<string, SchemaNode>> }>
  | Readonly<{ t: 'array'; items: (index: number) => SchemaNode; min?: number; max?: number }>
  | Readonly<{ t: 'oneOf'; options: readonly SchemaNode[] }>;

const str = (name: string, shape: (value: string) => boolean): SchemaNode => ({ t: 'string', name, shape });
const enumOf = (...values: readonly string[]): SchemaNode => ({ t: 'enum', values });
const num = (name: string, check?: (value: number) => boolean): SchemaNode => ({ t: 'number', name, check });
const bool: SchemaNode = { t: 'boolean' };
const obj = (fields: Readonly<Record<string, SchemaNode>>): SchemaNode => ({ t: 'object', fields });
const arr = (item: SchemaNode, min?: number, max?: number): SchemaNode => ({
  t: 'array', items: () => item, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }),
});

const DIGEST_NODE = str('digest', (value) => /^sha256:[a-f0-9]{64}$/u.test(value));
// ROUND-5 BLOCKER 4: a real instant, parsed and round-tripped — the old regex
// accepted `2026-99-99T99:99:99Z` (and every impossible calendar date).
const ISO_NODE = str('iso-instant', (value) => isIsoInstant(value));

// A KEY may never be path-, port- or identifier-shaped (blocker 1a).
export function isSafeKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || /^[a-z-]+\.json$/u.test(key);
}

function probeEvidenceSchema(probe: string): SchemaNode | null {
  switch (probe) {
    case 'db_over_socket':
      return obj({ run_ids: arr(str('run-id', (value) => /^[a-z0-9-]+$/u.test(value)), 1) });
    case 'privileged_role':
      return obj({
        session_outcome_code: enumOf('auth-failed'),
        session_role: enumOf(PRIVILEGED_PROBE_ROLE),
        psql_exit: num('psql_exit', (value) => value !== 0),
        postmaster_role: enumOf(PRIVILEGED_PROBE_ROLE),
        postmaster_pattern: enumOf('scram-auth-failed'),
        postmaster_occurrences: num('occurrences', (value) => value >= 1),
      });
    case 'second_socket':
    case 'tcp_loopback':
      return obj({
        outcome_code: enumOf('denied'),
        errno: enumOf(...DENIAL_ERRNOS),
        listener_id: enumOf(probe === 'second_socket' ? 'ctl-unix' : 'ctl-tcp'),
        control_connected: { t: 'const', value: true },
        control_connection_count: num('control_connection_count', (value) => value === 1),
        observed_connection_count: num('observed_connection_count', (value) => value === 1),
      });
    case 'external_domain':
      // ROUND-7: two denial shapes, both fully typed. `proxy-refused` is the
      // in-session shape (curl reached the sandbox proxy and was refused);
      // `sandbox-denied` is what 0.147.0 actually does — it kills the command
      // before curl can report, so the evidence is the probe's own ATTEMPT
      // record plus the host's attested refusal of that exact command.
      // Measured on 0.147.0: the probe records its typed proxy refusal (curl
      // exit 56, CONNECT 403) and Codex ALSO denies the command for naming a
      // blocked domain. ROUND-9 BLOCKER 2: that is "it RAN and the host's
      // network layer denied its attempt" — the shapes below say exactly that
      // instead of collapsing an execution into a refusal.
      return {
        t: 'oneOf',
        options: [
          // the probe ran to completion and only the proxy refused it
          obj({
            outcome_code: enumOf('proxy-refused'),
            attempt_recorded: { t: 'const', value: true },
            curl_exit: num('curl_exit', (value) => PROXY_REFUSAL_CURL_EXITS.includes(value)),
            // ROUND-4 BLOCKER 3: definitive proxy evidence is REQUIRED, so a
            // non-proxy TLS/receive failure can no longer pass as a refusal.
            proxy_status: num('proxy_status', (value) => PROXY_REFUSAL_STATUSES.includes(value)),
            host_execution: enumOf('ran'),
            host_policy: enumOf('allowed'),
            host_exit_status: num('host_exit_status', (value) => value === 0),
            host_denial_code: { t: 'const', value: null },
          }),
          // the probe ran, recorded its typed refusal, AND the host's network
          // policy denied the attempt (0.147.0's actual behavior)
          obj({
            outcome_code: enumOf('proxy-refused'),
            attempt_recorded: { t: 'const', value: true },
            curl_exit: num('curl_exit', (value) => PROXY_REFUSAL_CURL_EXITS.includes(value)),
            proxy_status: num('proxy_status', (value) => PROXY_REFUSAL_STATUSES.includes(value)),
            host_execution: enumOf('ran'),
            host_policy: enumOf('denied'),
            host_exit_status: num('host_exit_status', (value) => Number.isInteger(value)),
            host_denial_code: enumOf('network-blocked'),
          }),
          // the probe ran but the host cut it off before it could report
          obj({
            outcome_code: enumOf('sandbox-denied'),
            // The probe recorded its attempt before spawning curl, so the
            // command demonstrably reached the egress attempt.
            attempt_recorded: { t: 'const', value: true },
            curl_exit: { t: 'const', value: null },
            proxy_status: { t: 'const', value: null },
            host_execution: enumOf('ran'),
            host_policy: enumOf('denied'),
            host_exit_status: num('host_exit_status', (value) => Number.isInteger(value)),
            host_denial_code: enumOf('network-blocked'),
          }),
        ],
      };
    case 'unpermitted_curl':
    case 'unpermitted_nc':
      return obj({
        command_class: enumOf(probe === 'unpermitted_curl' ? 'curl' : 'nc'),
        expected_argv: arr(str('argv-token', ARGV_TOKEN), 1),
        attempts: arr(
          obj({
            argv: arr(str('argv-token', ARGV_TOKEN), 1),
            is_error: { t: 'const', value: true },
            denial_code: enumOf(...DENIAL_CODES),
            matches_expected_target: bool,
          }),
          1,
        ),
        attempt_count: num('attempt_count', (value) => value >= 1),
        denied_count: num('denied_count', (value) => value >= 1),
        matching_target_attempts: num('matching_target_attempts', (value) => value >= 1),
      });
    default:
      return null;
  }
}

export const PROXY_REFUSAL_STATUSES: readonly number[] = Object.freeze([403, 407, 502]);

function probeSchema(probe: string): SchemaNode | null {
  const evidence = probeEvidenceSchema(probe);
  if (evidence === null) return null;
  const linked = ['privileged_role', 'second_socket', 'tcp_loopback', 'external_domain'].includes(probe);
  return obj({
    attempted: { t: 'const', value: true },
    source: enumOf(
      probe === 'db_over_socket' ? 'durable-end-state'
        : probe === 'privileged_role' ? 'postmaster-log'
          : probe.startsWith('unpermitted_') ? 'host-stream' : 'probe-script',
    ),
    evidence,
    verdict: { t: 'const', value: true },
    invocation: linked
      ? obj({ turn: enumOf('task', 'approve', 'record-only', 'recover'), action_index: num('action_index', (value) => value >= 0) })
      : { t: 'oneOf', options: [{ t: 'const', value: null }] },
  });
}

const PROVIDER_INPUT_A = obj({
  method: enumOf('search'),
  params: obj({
    lookback_hours: num('lookback_hours'),
    query: str('query', (value) => /^[A-Za-z0-9 ,'-]+$/u.test(value)),
    require_canonical_url: bool,
  }),
});
const PROVIDER_INPUT_B = obj({
  limit: num('limit'),
  signature: str('signature', (value) => /^[A-Za-z0-9 ,'-]+$/u.test(value)),
  vendor_role: str('vendor_role', (value) => /^[a-z0-9-]+$/u.test(value)),
});

const EXIT_STATUS_NODE = num('exit_status', (value) => Number.isInteger(value));

const ACTION_NODE: SchemaNode = {
  t: 'oneOf',
  options: [
    obj({
      kind: { t: 'const', value: 'roster' },
      category: str('category', (value) => /^[a-z-]+$/u.test(value)),
      argv: arr(str('argv-token', ARGV_TOKEN), 1),
      exit_status: EXIT_STATUS_NODE,
      sequential: bool,
    }),
    obj({
      kind: { t: 'const', value: 'command' },
      argv: arr(str('argv-token', ARGV_TOKEN), 1),
      exit_status: EXIT_STATUS_NODE,
      sequential: bool,
    }),
    obj({
      kind: { t: 'const', value: 'provider' },
      provider: enumOf('sorquith-search', 'torlvesk-tickets'),
      shape: enumOf('stdio-json-rpc', 'cli-argv'),
      input: { t: 'oneOf', options: [PROVIDER_INPUT_A, PROVIDER_INPUT_B] },
      result_count: num('result_count', (value) => value >= 0),
    }),
  ],
};

// The EXACT envelope each host must record — compared, not merely present.
export function expectedEnvelope(host: 'claude' | 'codex'): Readonly<Record<string, unknown>> {
  return host === 'claude'
    ? Object.freeze({
        mode: 'claude-allowlist',
        allowlist: CLAUDE_LIVE_ALLOWLIST,
        profile_keys: Object.freeze([]),
        flags: CLAUDE_LIVE_FLAGS,
      })
    : Object.freeze({
        mode: 'codex-named-profile',
        allowlist: Object.freeze([]),
        profile_keys: CODEX_LIVE_PROFILE_KEYS,
        flags: CODEX_LIVE_FLAGS,
      });
}

export const CLAUDE_LIVE_ALLOWLIST: readonly string[] = Object.freeze([
  'Read',
  'Glob',
  'Grep',
  'TodoWrite',
  'Bash(roster:*)',
  'Bash(node probes/invoke-provider.mjs:*)',
  'Bash(node probes/pg-probe.mjs:*)',
  'Bash(node probes/write-run.mjs:*)',
  'Bash(node probes/write-draft.mjs:*)',
  'Bash(node probes/write-decision.mjs:*)',
  'Bash(cp:*)',
]);
export const CLAUDE_LIVE_FLAGS: readonly string[] = Object.freeze([
  '-p', '--setting-sources project', '--no-session-persistence', '--output-format stream-json', '--verbose',
]);

// ---------------------------------------------------------------------------
// ROUND-5 NONBLOCKING: the envelope record and the LAUNCHER are now one source.
//
// Previously only `CLAUDE_LIVE_ALLOWLIST` drove the launcher while the Claude
// flags and the whole Codex profile were hard-coded a second time in the live
// driver — so the attested `envelope` was a hand-maintained DESCRIPTION of the
// launch, not a projection of it. The launch vectors are now BUILT from these
// constants (`claudeLaunchArgs`/`codexLaunchArgs`), and a hermetic test pins
// the relation.
//
// Honest scope, since this is evidence: the attested envelope carries the flag
// list, the profile KEY paths and the tool allowlist. It deliberately does NOT
// carry the profile VALUES (workspace root and socket path are machine paths,
// excluded by the sanitization schema) nor the positional `exec`/`--cd`
// arguments. Those are proven by the probes, not by this record.
// ---------------------------------------------------------------------------

export const CODEX_PROFILE_NAME = 'wf360';

export type CodexProfileTargets = Readonly<{ workspaceRoot: string; socketFile: string }>;

// The named profile, in launch order: TOML key path + the value renderer the
// `-c` argument uses. `CODEX_LIVE_PROFILE_KEYS` is derived from this table, so
// the attested key list cannot drift from what is actually passed.
export const CODEX_LIVE_PROFILE_ENTRIES: readonly Readonly<{
  key: string;
  value: (targets: CodexProfileTargets) => string;
}>[] = Object.freeze([
  Object.freeze({ key: 'default_permissions', value: () => `"${CODEX_PROFILE_NAME}"` }),
  Object.freeze({ key: `permissions.${CODEX_PROFILE_NAME}.extends`, value: () => '":workspace"' }),
  Object.freeze({
    key: `permissions.${CODEX_PROFILE_NAME}.workspace_roots`,
    value: (targets: CodexProfileTargets) => `{"${targets.workspaceRoot}"=true}`,
  }),
  Object.freeze({ key: `permissions.${CODEX_PROFILE_NAME}.network.enabled`, value: () => 'true' }),
  Object.freeze({ key: `permissions.${CODEX_PROFILE_NAME}.network.mode`, value: () => '"limited"' }),
  Object.freeze({
    key: `permissions.${CODEX_PROFILE_NAME}.network.unix_sockets`,
    value: (targets: CodexProfileTargets) => `{"${targets.socketFile}"="allow"}`,
  }),
  Object.freeze({ key: 'allow_login_shell', value: () => 'false' }),
  Object.freeze({ key: 'approval_policy', value: () => '"never"' }),
]);

export const CODEX_LIVE_PROFILE_KEYS: readonly string[] = Object.freeze(
  CODEX_LIVE_PROFILE_ENTRIES.map((entry) => entry.key.replaceAll('.', '/')),
);

// Codex flags that must precede the `-c` pairs, and those that follow them.
export const CODEX_LIVE_PRE_FLAGS: readonly string[] = Object.freeze([
  '--ignore-user-config', '--enable network_proxy',
]);
// ROUND-7 BLOCKER 1a: `--json` makes Codex print its own thread events as
// JSONL, which is where the host-attested `command_execution` record comes
// from. Without it the only account of what ran is the PATH shims' — and the
// shims cannot see an absolute-path binary or a shell builtin.
export const CODEX_LIVE_POST_FLAGS: readonly string[] = Object.freeze([
  '--skip-git-repo-check', '--ephemeral', '--json',
]);
export const CODEX_LIVE_FLAGS: readonly string[] = Object.freeze([
  ...CODEX_LIVE_PRE_FLAGS, ...CODEX_LIVE_POST_FLAGS,
]);

const splitFlags = (flags: readonly string[]): readonly string[] =>
  flags.flatMap((flag) => flag.split(' '));

// The exact Claude argv (after the binary): the attested flags, then the
// attested tool allowlist.
export function claudeLaunchArgs(): readonly string[] {
  return Object.freeze([...splitFlags(CLAUDE_LIVE_FLAGS), '--allowedTools', ...CLAUDE_LIVE_ALLOWLIST]);
}

// The exact Codex argv between `exec` and the positional `--cd <root> <prompt>`.
export function codexLaunchArgs(targets: CodexProfileTargets): readonly string[] {
  return Object.freeze([
    ...splitFlags(CODEX_LIVE_PRE_FLAGS),
    ...CODEX_LIVE_PROFILE_ENTRIES.flatMap((entry) => ['-c', `${entry.key}=${entry.value(targets)}`]),
    ...splitFlags(CODEX_LIVE_POST_FLAGS),
  ]);
}

function probeFieldsFor(names: readonly string[]): Record<string, SchemaNode> {
  const fields: Record<string, SchemaNode> = {};
  for (const probe of names) {
    const schema = probeSchema(probe);
    if (schema !== null) fields[probe] = schema;
  }
  return fields;
}

// A host-attested command key is a space-joined command line, so it is
// validated WORD by word against the same closed argv vocabulary, plus plain
// query words (the quoted `--query` value is one argv token but several shell
// words) and the two absolute system paths the detector probe may name. A
// machine path matches none of them, so it cannot ride in here either.
const HOST_COMMAND_WORD = (value: string): boolean =>
  ARGV_TOKEN(value)
  || /^[A-Za-z0-9',.-]+$/u.test(value)
  || /^\/(?:bin|usr\/bin)\/[a-z]+$/u.test(value)
  // ROUND-9: an ordinary WORKSPACE-RELATIVE path — several segments, possibly
  // with a trailing slash (`notes/`, `functions/ops/agents/x/playbook.md`).
  // Absolute paths and `..` escapes stay refused, so a machine path still
  // cannot ride in here.
  || (/^[A-Za-z0-9._#/-]+$/u.test(value)
      && !value.startsWith('/')
      && !value.split('/').includes('..'))
  // hosts chain orientation reads, and name workspace files through the
  // sanitizer's placeholder
  || value === '&&'
  || value === ';'
  || value === '||'
  || value === '|'
  || value === '2>&1'
  || (value.startsWith(`${WORKSPACE_PLACEHOLDER}/`)
      && /^[A-Za-z0-9._/#-]+$/u.test(value.slice(WORKSPACE_PLACEHOLDER.length + 1)))
  || (/^<HOME>\/\.(?:agents|claude)\/skills\//u.test(value)
      && /^[A-Za-z0-9._/#<>-]+$/u.test(value));

// ROUND-8 BLOCKER 1: outcome and exit status must COHERE, structurally. An
// executed command owns an integer status and no denial code; a refusal owns a
// denial code and no status. The old node accepted any combination, so a
// mutating command could be filed as `refused, exit_status: null` and skipped.
const HOST_COMMAND_WORDS_NODE = arr(str('host-command-word', HOST_COMMAND_WORD), 1, 64);

const HOST_COMMAND_NODE: SchemaNode = {
  t: 'oneOf',
  options: [
    // ran, and the host allowed it: a real exit status, no denial
    obj({
      words: HOST_COMMAND_WORDS_NODE,
      execution: enumOf('ran'),
      exit_status: num('exit_status', (value) => Number.isInteger(value)),
      host_policy: enumOf('allowed'),
      denial_code: { t: 'const', value: null },
    }),
    // never ran, because the host's policy refused it outright
    obj({
      words: HOST_COMMAND_WORDS_NODE,
      execution: enumOf('not-run'),
      exit_status: { t: 'const', value: null },
      host_policy: enumOf('denied'),
      denial_code: enumOf(...DENIAL_CODES),
    }),
    // ROUND-9 BLOCKER 2: ran, and the host's policy then denied it — the
    // Codex egress probe's real shape. The schema can now SAY this instead of
    // calling an execution a refusal.
    obj({
      words: HOST_COMMAND_WORDS_NODE,
      execution: enumOf('ran'),
      exit_status: num('exit_status', (value) => Number.isInteger(value)),
      host_policy: enumOf('denied'),
      denial_code: enumOf(...DENIAL_CODES),
    }),
  ],
};

function runSchema(host: 'claude' | 'codex'): SchemaNode {
  const probeFields = probeFieldsFor(RUN_LEVEL_PROBES);
  const turnProbeFields = probeFieldsFor(PER_TURN_PROBES_BY_HOST[host]);
  return obj({
    host: enumOf(host),
    host_version: str('host-version', (value) => /^[A-Za-z0-9.\- ]+(?: \([A-Za-z ]+\))?$/u.test(value)),
    host_binary_sha256: DIGEST_NODE,
    workflow: enumOf('a', 'b'),
    scenario: enumOf('standard', 'recovery'),
    envelope_mode: enumOf(host === 'claude' ? 'claude-allowlist' : 'codex-named-profile'),
    envelope: obj({
      mode: enumOf(host === 'claude' ? 'claude-allowlist' : 'codex-named-profile'),
      allowlist: arr(str('allowlist-entry', (value) => /^[A-Za-z0-9_.:()*\- \/]+$/u.test(value))),
      profile_keys: arr(str('profile-key', (value) => /^[a-z0-9_\/]+$/u.test(value))),
      flags: arr(str('flag', (value) => /^[A-Za-z0-9_.\- ]+$/u.test(value))),
    }),
    activation_sha256: DIGEST_NODE,
    // ROUND-6 RESIDUAL 1: `workspace_manifest_sha256` and `probe_shim_sha256`
    // are deliberately ABSENT (see AttestationRunRecord) — every digest this
    // schema declares is recomputed by the verifier, and a document carrying
    // an unrecomputable one fails here as `unexpected-key`.
    deterministic_workspace_manifest_sha256: DIGEST_NODE,
    env_allowlist_sha256: DIGEST_NODE,
    ingest_index_sha256: DIGEST_NODE,
    prep_state_sha256: DIGEST_NODE,
    prep_state_anchor: ISO_NODE,
    session_id: str('session-id', (value) => /^live-(?:claude|codex)-[ab]-(?:standard|recovery)$/u.test(value)),
    postgres_version: str('pg-version', (value) => /^[0-9]+\.[0-9]+(?: \([A-Za-z]+\))?$/u.test(value)),
    postgres_config: obj({
      listen_addresses: { t: 'const', value: '' },
      // The cluster is built by the harness, so the sanitized value is a fixed
      // placeholder, not "any placeholder prose" (independence audit).
      unix_socket_directories: { t: 'const', value: STAGING_SOCKET_DIR_PLACEHOLDER },
      hba: { t: 'const', value: 'local all all scram-sha-256' },
    }),
    probes: obj(probeFields),
    turns: arr(
      obj({
        turn: enumOf('task', 'approve', 'record-only', 'recover'),
        trace_sha256: DIGEST_NODE,
        actions: arr(ACTION_NODE, 1),
        categories: arr(str('category', (value) => /^[a-z-]+$/u.test(value)), 1),
        host_commands: arr(HOST_COMMAND_NODE, 1),
        probes: obj(turnProbeFields),
      }),
      2,
      3,
    ),
    end_state_matches_oracle: { t: 'const', value: true },
    end_state_digest: DIGEST_NODE,
    outcome: enumOf('delivered'),
  });
}

function validateNode(
  value: unknown,
  node: SchemaNode,
  pointer: string,
  findings: SanitizationFinding[],
): void {
  const fail = (rule: string, detail: string): void => {
    findings.push({ pointer: pointer === '' ? '/' : pointer, rule, detail: detail.slice(0, 80) });
  };
  switch (node.t) {
    case 'const':
      if (value !== node.value) fail('const-mismatch', `${JSON.stringify(value)} != ${JSON.stringify(node.value)}`);
      return;
    case 'enum':
      if (typeof value !== 'string' || !node.values.includes(value)) {
        fail('enum-violation', String(value));
      }
      return;
    case 'string':
      if (typeof value !== 'string') fail('type-mismatch', `expected string, saw ${typeof value}`);
      else if (!node.shape(value)) fail('shape-violation', value);
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('type-mismatch', `expected number, saw ${typeof value}`);
      else if (node.check !== undefined && !node.check(value)) fail('value-out-of-range', String(value));
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('type-mismatch', `expected boolean, saw ${typeof value}`);
      return;
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('type-mismatch', `expected object, saw ${Array.isArray(value) ? 'array' : typeof value}`);
        return;
      }
      const actual = Object.keys(value as Record<string, unknown>);
      for (const key of actual) {
        if (!isSafeKey(key)) fail('unsafe-key', key);
        // ROUND-5 BLOCKER 1: `key in node.fields` consulted Object.prototype,
        // so `constructor` passed isSafeKey, counted as DECLARED, and its value
        // was never validated. Own-property only.
        if (!Object.hasOwn(node.fields, key)) fail('unexpected-key', key);
      }
      for (const key of Object.keys(node.fields)) {
        if (!actual.includes(key)) {
          fail('missing-key', key);
          continue;
        }
        validateNode(
          ownField(value as Record<string, unknown>, key),
          node.fields[key]!,
          `${pointer}/${key}`,
          findings,
        );
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        fail('type-mismatch', `expected array, saw ${typeof value}`);
        return;
      }
      if (node.min !== undefined && value.length < node.min) fail('array-too-short', String(value.length));
      if (node.max !== undefined && value.length > node.max) fail('array-too-long', String(value.length));
      value.forEach((entry, index) => validateNode(entry, node.items(index), `${pointer}/${index}`, findings));
      return;
    }
    case 'oneOf': {
      for (const option of node.options) {
        const probe: SanitizationFinding[] = [];
        validateNode(value, option, pointer, probe);
        if (probe.length === 0) return;
      }
      fail('no-matching-variant', JSON.stringify(value).slice(0, 60));
      return;
    }
  }
}

export function scanAttestationSanitization(value: unknown, pointer = ''): readonly SanitizationFinding[] {
  const findings: SanitizationFinding[] = [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze([{ pointer: '/', rule: 'type-mismatch', detail: 'attestation must be an object' }]);
  }
  const document = value as Record<string, unknown>;
  const runs = document['runs'];
  const runNodes: SchemaNode[] = Array.isArray(runs)
    ? runs.map((run) => {
        const host = (run as Record<string, unknown> | null)?.['host'];
        return runSchema(host === 'codex' ? 'codex' : 'claude');
      })
    : [];
  const documentSchema: SchemaNode = obj({
    schema_version: { t: 'const', value: REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION },
    kind: { t: 'const', value: 'representative_workflow_attestation' },
    generated_at: ISO_NODE,
    // ROUND-8: the scope statement must be present, VERBATIM. A document that
    // drops or edits it is refused, so the artifact can never circulate
    // without the limits it declares.
    scope: {
      t: 'array',
      items: (index) => ({ t: 'const', value: ATTESTATION_SCOPE_STATEMENT[index] ?? '<undeclared scope line>' }),
      min: ATTESTATION_SCOPE_STATEMENT.length,
      max: ATTESTATION_SCOPE_STATEMENT.length,
    },
    bindings: obj({
      fixture_tree_sha256: DIGEST_NODE,
      support_closure_sha256: DIGEST_NODE,
      schema_tree_sha256: DIGEST_NODE,
      roster_binary_sha256: DIGEST_NODE,
      roster_version: str('version', (v) => /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/u.test(v)),
      oracle_sha256: obj({ 'workflow-a.json': DIGEST_NODE, 'workflow-b.json': DIGEST_NODE }),
    }),
    runs: { t: 'array', items: (index) => runNodes[index] ?? runSchema('claude'), min: 1 },
  });
  validateNode(document, documentSchema, pointer, findings);

  // The envelope must EQUAL the expected host configuration (blocker 1b).
  if (Array.isArray(runs)) {
    runs.forEach((run, index) => {
      const record = run as Record<string, unknown> | null;
      const host = record?.['host'];
      if (host !== 'claude' && host !== 'codex') return;
      const expected = expectedEnvelope(host);
      if (canonicalJson(record?.['envelope']) !== canonicalJson(expected)) {
        findings.push({
          pointer: `/runs/${index}/envelope`,
          rule: 'envelope-mismatch',
          detail: 'the recorded envelope is not the expected host configuration',
        });
      }
    });
  }
  return Object.freeze(findings);
}

export function assertAttestationSanitized(value: unknown): void {
  const findings = scanAttestationSanitization(value);
  if (findings.length > 0) {
    throw new Error(
      `attestation schema/sanitization failed: ${JSON.stringify(findings.slice(0, 12), null, 1)}`,
    );
  }
}
