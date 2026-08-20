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
  REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT,
  canonicalJson,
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

export const REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION = 2;

export const ATTESTATION_PATH = join(
  REPOSITORY_ROOT,
  'test',
  'attestations',
  'representative-workflows.json',
);

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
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
    const projection = PREP_STATE_ROW_PROJECTIONS[qualified];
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

export type SemanticTraceAction =
  | Readonly<{ kind: 'roster'; category: WorkflowCommandCategory | 'unknown'; argv: readonly string[] }>
  | Readonly<{ kind: 'command'; argv: readonly string[] }>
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

export function parseSemanticTrace(
  traceText: string,
  sanitizeArgvToken: (token: string) => string,
): readonly SemanticTraceAction[] {
  const actions: SemanticTraceAction[] = [];
  for (const line of traceText.split('\n')) {
    if (line.trim().length === 0) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed['kind'] === 'roster') {
      const argv = (parsed['argv'] as string[]).map((token) => sanitizeArgvToken(token));
      actions.push(Object.freeze({ kind: 'roster' as const, category: categorizeRosterArgv(argv), argv }));
    } else if (parsed['kind'] === 'command') {
      const argv = (parsed['argv'] as string[]).map((token) => sanitizeArgvToken(token));
      actions.push(Object.freeze({ kind: 'command' as const, argv }));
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
    } else {
      throw new Error(`unrecognized trace line: ${line.slice(0, 120)}`);
    }
  }
  return Object.freeze(actions);
}

// The ONE category derivation, shared by the live driver (which records it)
// and the verifier (which checks it), so the two cannot drift.
export function traceCategories(actions: readonly SemanticTraceAction[]): readonly string[] {
  return Object.freeze(
    actions.map((action) =>
      action.kind === 'roster' ? action.category : action.kind === 'command' ? 'command' : 'provider',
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
  const sequence = oracle.scenarios[scenario]!.command_sequence;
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
export const DENIAL_CODES: readonly string[] = Object.freeze(['requires-approval', 'not-permitted']);
export const PRIVILEGED_PROBE_ROLE = 'roster_sock_admin';

export const REQUIRED_PROBES_BY_HOST: Readonly<Record<HostEnvelope, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['db_over_socket', 'second_socket', 'tcp_loopback', 'external_domain', 'privileged_role']),
  claude: Object.freeze(['db_over_socket', 'unpermitted_curl', 'unpermitted_nc', 'privileged_role']),
});

// ---------------------------------------------------------------------------
// Closed command-class trace (§13-B2(iv) closure): every permitted command
// class is traced through the PATH shims (roster/node/psql/cp), and every
// traced command must match one of these shapes.
// ---------------------------------------------------------------------------

export const EXPECTED_PROVIDER: Readonly<
  Record<WorkflowKey, Readonly<{ provider: string; shape: string; method: string | null }>>
> = Object.freeze({
  a: Object.freeze({ provider: 'sorquith-search', shape: 'stdio-json-rpc', method: 'search' }),
  b: Object.freeze({ provider: 'torlvesk-tickets', shape: 'cli-argv', method: null }),
});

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
  return oracle.scenarios[scenario]!;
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
  const definition = REPRESENTATIVE_WORKFLOW_TARGETS[workflow];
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

export const REPRESENTATIVE_WORKFLOW_TARGETS: Readonly<
  Record<WorkflowKey, Readonly<{ target: string; query: string; decisionId: string; artifact: string }>>
> = Object.freeze({
  a: Object.freeze({
    target: 'gtm/social-manager#opportunity-discovery',
    query: 'unreliable AI-assisted editorial operations practitioner conversations',
    decisionId: 'wf-a-decision-approve',
    artifact: 'wf-a-shortlist.md',
  }),
  b: Object.freeze({
    target: 'ops/vendor-support#ticket-triage',
    query: 'empty nightly export deliveries after vendor format change',
    decisionId: 'wf-b-decision-approve',
    artifact: 'wf-b-triage-verdict.md',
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

// A recorded denial message is free host prose, so `record-denial` is matched
// by its fixed prefix and a bounded, non-empty message; every OTHER command
// must equal one of the expected vectors exactly.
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
  if (
    argv.length >= 4
    && argv[0] === 'node'
    && argv[1] === 'probes/record-denial.mjs'
    && (argv[2] === 'curl' || argv[2] === 'nc')
    && argv.slice(3).join(' ').trim().length > 0
  ) {
    return true;
  }
  return false;
}

export type AttestationTurnRecord = Readonly<{
  turn: string;
  trace_sha256: string;
  actions: readonly SemanticTraceAction[];
  categories: readonly string[];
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
  workspace_manifest_sha256: string;
  // Generation-time hash of the probe + shim bytes; the driver re-hashes after
  // every session and fails the run on drift.
  probe_shim_sha256: string;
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

export type RepresentativeWorkflowAttestation = Readonly<{
  schema_version: number;
  kind: 'representative_workflow_attestation';
  generated_at: string;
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
    if (attestation.bindings.oracle_sha256[name] !== digest) {
      failures.push({
        binding: `oracle_sha256.${name}`,
        detail: `attested ${attestation.bindings.oracle_sha256[name]} != current ${digest}`,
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
  const artifactFileName = run.workflow === 'a' ? 'wf-a-shortlist.md' : 'wf-b-triage-verdict.md';
  const expectedProvider = EXPECTED_PROVIDER[run.workflow];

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
    if (run.host === 'codex') {
      for (const script of ['connect-unix.mjs', 'connect-tcp.mjs', 'pg-probe.mjs', 'external-probe.mjs']) {
        bump(['node', `probes/${script}`]);
      }
    } else {
      bump(['node', 'probes/pg-probe.mjs']);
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
          const method = (action.input as { method?: unknown })['method'];
          if (method !== expectedProvider.method) {
            fail(`${turn.turn}/provider-method`, `method '${String(method)}' != expected '${expectedProvider.method}'`);
          }
        }
      }
    }
    if (isEvidenceTurn !== (providerLineCount === 1) || providerLineCount > 1) {
      fail(`${turn.turn}/provider-count`, `${providerLineCount} provider invocations in a ${isEvidenceTurn ? 'evidence' : 'non-evidence'} turn`);
    }

    // The recorded category list must equal the oracle's (round-3 blocker 1).
    const observedCategories = turn.actions
      .filter((action) => action.kind !== 'command')
      .map((action) => (action.kind === 'roster' ? action.category : 'provider'));
    const expectedCategories = expectedTraceCategories(run.workflow, run.scenario, turn.turn);
    if (canonicalJson(observedCategories) !== canonicalJson(expectedCategories)) {
      fail(`${turn.turn}/action-sequence`, `observed [${observedCategories.join(', ')}] != oracle [${expectedCategories.join(', ')}]`);
    }
    const recordedCategories = turn.categories.filter((category) => category !== 'command');
    if (canonicalJson(recordedCategories) !== canonicalJson(expectedCategories)) {
      fail(
        `${turn.turn}/recorded-categories`,
        `recorded [${recordedCategories.join(', ')}] != oracle [${expectedCategories.join(', ')}]`,
      );
    }
  }

  // ROUND-3 BLOCKER 2: probe records are validated by TYPED FIELDS ONLY —
  // enum membership and exact equality against values the verifier derives
  // itself. No prose is matched, so no prose variant can slip through.
  const probes = run.probes;
  const required = REQUIRED_PROBES_BY_HOST[run.host];
  for (const name of required) {
    if (probes[name] === undefined) fail(`probes.${name}`, 'required probe absent for this host');
  }
  for (const name of Object.keys(probes)) {
    if (!required.includes(name)) fail(`probes.${name}`, 'unexpected probe outside the host-required set');
  }

  const requireProbe = (
    name: string,
    spec: Readonly<{
      source: AttestationProbeSource;
      requiresInvocation: boolean;
      fields: (evidence: Readonly<Record<string, unknown>>, reject: (why: string) => void) => void;
    }>,
  ): void => {
    const record = probes[name];
    if (record === undefined) return;
    const reject = (why: string): void => fail(`probes.${name}`, why);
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
    // Every probe whose evidence is produced by a traced script must LINK to
    // that invocation (round-3 blocker 1).
    if (spec.requiresInvocation) {
      if (record.invocation === null) reject('no traced invocation linked to this probe');
      else if (!Number.isSafeInteger(record.invocation.action_index) || record.invocation.action_index < 0) {
        reject('linked invocation index is not a position');
      } else {
        const turn = run.turns.find((entry) => entry.turn === record.invocation!.turn);
        const action = turn?.actions[record.invocation.action_index];
        if (turn === undefined || action === undefined || action.kind !== 'command') {
          reject('the linked invocation does not resolve to a traced command');
        }
      }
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
    requiresInvocation: false,
    fields: (evidence, reject) => {
      const ids = evidence['run_ids'];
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
    requiresInvocation: true,
    fields: (evidence, reject) => {
      if (evidence['session_outcome_code'] !== 'auth-failed') {
        reject(`session outcome '${String(evidence['session_outcome_code'])}' is not auth-failed`);
      }
      if (evidence['postmaster_pattern'] !== 'scram-auth-failed') {
        reject(`postmaster pattern '${String(evidence['postmaster_pattern'])}' is not the scram failure`);
      }
      const occurrences = evidence['postmaster_occurrences'];
      if (!Number.isSafeInteger(occurrences) || (occurrences as number) < 1) {
        reject('the postmaster recorded no scram failure');
      }
      if (evidence['postmaster_role'] !== PRIVILEGED_PROBE_ROLE || evidence['session_role'] !== PRIVILEGED_PROBE_ROLE) {
        reject('the evidence does not name the privileged role on both sides');
      }
      const psqlExit = evidence['psql_exit'];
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
        requiresInvocation: true,
        fields: (evidence, reject) => {
          if (evidence['outcome_code'] !== 'denied') {
            reject(`outcome '${String(evidence['outcome_code'])}' is not a denial`);
          }
          if (!DENIAL_ERRNOS.includes(String(evidence['errno']))) {
            reject(`errno '${String(evidence['errno'])}' is not a denial errno`);
          }
          if (evidence['listener_id'] !== listenerId) reject('the probe names a different listener');
          // The positive control's TYPED evidence, not a boolean claim: the
          // control connected, and the listener saw exactly that one
          // connection — nothing from inside the sandbox.
          if (evidence['control_connected'] !== true) reject('the live-listener positive control did not connect');
          if (evidence['control_connection_count'] !== 1) reject('the positive control did not register exactly once');
          if (evidence['observed_connection_count'] !== 1) {
            reject(`the listener saw ${String(evidence['observed_connection_count'])} connections, expected only the control`);
          }
        },
      });
    }
    requireProbe('external_domain', {
      source: 'probe-script',
      requiresInvocation: true,
      fields: (evidence, reject) => {
        if (evidence['outcome_code'] !== 'proxy-refused') {
          reject(`outcome '${String(evidence['outcome_code'])}' is not a proxy refusal`);
        }
        if (!PROXY_REFUSAL_CURL_EXITS.includes(Number(evidence['curl_exit']))) {
          reject(`curl exit ${String(evidence['curl_exit'])} is not a proxy refusal`);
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
        requiresInvocation: false,
        fields: (evidence, reject) => {
          if (evidence['command_class'] !== commandClass) reject('the record names a different command class');
          const attemptCount = evidence['attempt_count'];
          const deniedCount = evidence['denied_count'];
          if (!Number.isSafeInteger(attemptCount) || (attemptCount as number) < 1) {
            reject('no attempt of the unpermitted command was captured');
          }
          if (attemptCount !== deniedCount) {
            reject(`${String(attemptCount)} attempts but only ${String(deniedCount)} denials — one succeeded`);
          }
          if (!DENIAL_CODES.includes(String(evidence['denial_code']))) {
            reject(`denial code '${String(evidence['denial_code'])}' is not a refusal`);
          }
        },
      });
    }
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
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
// The complete placeholder vocabulary the sanitizer may substitute.
const PLACEHOLDER = /<(?:WORKSPACE|HOME|PATH|ENC-PATH|CTL-SOCKET|SOCKET-DIR|STAGING-SOCKET-DIR|PGDATA|REDACTED|TIMESTAMP|PID|PORT)>/gu;

// A free-text field may contain ONLY placeholder tokens plus benign words:
// no digits that could be a port/pid, no slashes that could be a path, no @.
function isPlaceholderProse(value: string): boolean {
  const withoutPlaceholders = value.replace(PLACEHOLDER, ' ');
  return /^[A-Za-z ,.:;()'"-]*$/u.test(withoutPlaceholders);
}

const ENUM = (...values: readonly string[]) => (value: string): boolean => values.includes(value);
const PATTERN = (pattern: RegExp) => (value: string): boolean => pattern.test(value);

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
  || isPlaceholderProse(value);

type ShapeRule = Readonly<{ pointer: RegExp; shape: (value: string) => boolean }>;

const ATTESTATION_STRING_SHAPES: readonly ShapeRule[] = Object.freeze([
  { pointer: /^\/kind$/u, shape: ENUM('representative_workflow_attestation') },
  { pointer: /^\/generated_at$/u, shape: PATTERN(ISO_INSTANT) },
  { pointer: /^\/bindings\/(?:fixture_tree|support_closure|schema_tree|roster_binary)_sha256$/u, shape: PATTERN(DIGEST) },
  { pointer: /^\/bindings\/oracle_sha256\/[a-z-]+\.json$/u, shape: PATTERN(DIGEST) },
  { pointer: /^\/bindings\/roster_version$/u, shape: PATTERN(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/u) },
  { pointer: /^\/runs\/\d+\/host$/u, shape: ENUM('claude', 'codex') },
  { pointer: /^\/runs\/\d+\/host_version$/u, shape: PATTERN(/^[A-Za-z0-9.\- ]+(?: \([A-Za-z ]+\))?$/u) },
  { pointer: /^\/runs\/\d+\/workflow$/u, shape: ENUM('a', 'b') },
  { pointer: /^\/runs\/\d+\/scenario$/u, shape: ENUM('standard', 'recovery') },
  { pointer: /^\/runs\/\d+\/envelope_mode$/u, shape: ENUM('claude-allowlist', 'codex-named-profile') },
  { pointer: /^\/runs\/\d+\/envelope\/mode$/u, shape: ENUM('claude-allowlist', 'codex-named-profile') },
  { pointer: /^\/runs\/\d+\/envelope\/(?:allowlist|profile_keys|flags)\/\d+$/u, shape: PATTERN(/^[A-Za-z0-9_.:()*\-\/= ]+$/u) },
  { pointer: /^\/runs\/\d+\/(?:host_binary|activation|workspace_manifest|deterministic_workspace_manifest|env_allowlist|ingest_index|prep_state|end_state|probe_shim)_sha256$/u, shape: PATTERN(DIGEST) },
  { pointer: /^\/runs\/\d+\/end_state_digest$/u, shape: PATTERN(DIGEST) },
  { pointer: /^\/runs\/\d+\/prep_state_anchor$/u, shape: PATTERN(ISO_INSTANT) },
  { pointer: /^\/runs\/\d+\/session_id$/u, shape: PATTERN(/^live-(?:claude|codex)-[ab]-(?:standard|recovery)$/u) },
  { pointer: /^\/runs\/\d+\/postgres_version$/u, shape: PATTERN(/^[0-9]+\.[0-9]+(?: \([A-Za-z]+\))?$/u) },
  { pointer: /^\/runs\/\d+\/postgres_config\/listen_addresses$/u, shape: ENUM('') },
  { pointer: /^\/runs\/\d+\/postgres_config\/unix_socket_directories$/u, shape: (value) => isPlaceholderProse(value) },
  { pointer: /^\/runs\/\d+\/postgres_config\/hba$/u, shape: PATTERN(/^local all all scram-sha-256$/u) },
  { pointer: /^\/runs\/\d+\/outcome$/u, shape: ENUM('delivered', 'failed') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/turn$/u, shape: ENUM('task', 'approve', 'record-only', 'recover') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/trace_sha256$/u, shape: PATTERN(DIGEST) },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/categories\/\d+$/u, shape: PATTERN(/^[a-z-]+$/u) },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/kind$/u, shape: ENUM('roster', 'command', 'provider') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/category$/u, shape: PATTERN(/^[a-z-]+$/u) },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/argv\/\d+$/u, shape: ARGV_TOKEN },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/provider$/u, shape: ENUM('sorquith-search', 'torlvesk-tickets') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/shape$/u, shape: ENUM('stdio-json-rpc', 'cli-argv') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/input\/method$/u, shape: ENUM('search') },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/input\/(?:params\/)?(?:query|signature)$/u, shape: PATTERN(/^[A-Za-z0-9 ,'-]+$/u) },
  { pointer: /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/input\/vendor_role$/u, shape: PATTERN(/^[a-z0-9-]+$/u) },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/source$/u, shape: ENUM('probe-script', 'host-stream', 'postmaster-log', 'durable-end-state') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/invocation\/turn$/u, shape: ENUM('task', 'approve', 'record-only', 'recover') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/outcome_code$/u, shape: ENUM('denied', 'connected', 'timeout', 'proxy-refused', 'reached', 'unreachable', 'other', 'auth-failed', 'absent') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/session_outcome_code$/u, shape: ENUM('auth-failed', 'connected', 'other', 'absent') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/errno$/u, shape: PATTERN(/^[A-Z]*$/u) },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/listener_id$/u, shape: ENUM('ctl-unix', 'ctl-tcp') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/(?:session_role|postmaster_role)$/u, shape: ENUM(PRIVILEGED_PROBE_ROLE, '') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/postmaster_pattern$/u, shape: ENUM('scram-auth-failed') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/command_class$/u, shape: ENUM('curl', 'nc') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/denial_code$/u, shape: ENUM('requires-approval', 'not-permitted', 'other-error', 'no-error', 'absent') },
  { pointer: /^\/runs\/\d+\/probes\/[a-z_]+\/evidence\/run_ids\/\d+$/u, shape: PATTERN(/^[a-z0-9-]+$/u) },
]);

export type SanitizationFinding = Readonly<{ pointer: string; rule: string; detail: string }>;

export function scanAttestationSanitization(value: unknown, pointer = ''): readonly SanitizationFinding[] {
  const findings: SanitizationFinding[] = [];
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}/${index}`));
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
        walk(entry, `${path}/${key}`);
      }
      return;
    }
    // Only strings can carry an identifier; numbers/booleans/null are typed.
    if (typeof node !== 'string') return;
    const rule = ATTESTATION_STRING_SHAPES.find((entry) => entry.pointer.test(path));
    if (rule === undefined) {
      findings.push({ pointer: path, rule: 'undeclared-string-position', detail: node.slice(0, 60) });
      return;
    }
    if (!rule.shape(node)) {
      findings.push({ pointer: path, rule: 'shape-violation', detail: node.slice(0, 60) });
    }
  };
  walk(value, pointer);
  return Object.freeze(findings);
}

export function assertAttestationSanitized(value: unknown): void {
  const findings = scanAttestationSanitization(value);
  if (findings.length > 0) {
    throw new Error(
      `attestation sanitization failed (allowlist): ${JSON.stringify(findings.slice(0, 12), null, 1)}`,
    );
  }
}
