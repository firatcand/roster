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

export const REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION = 1;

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
  'brain.source_chunks':
    `SELECT chunk_id, source_version_id, chunk_index, content_sha256, byte_start, byte_end
       FROM brain.source_chunks ORDER BY chunk_id`,
  'brain.source_objects':
    `SELECT object_id, sha256, object_key, size_bytes
       FROM brain.source_objects ORDER BY object_id`,
  'brain.source_version_labels':
    `SELECT source_version_id, function_id, agent_id, plan_id, label_key
       FROM brain.source_version_labels ORDER BY source_version_id, label_key`,
  'brain.source_extractions':
    `SELECT source_version_id, extractor_name, extractor_version, status, chunk_count, text_sha256
       FROM brain.source_extractions ORDER BY source_version_id, extractor_name`,
  'brain.source_tombstones':
    `SELECT source_id, sequence, prior_version_id, request_key, reason
       FROM brain.source_tombstones ORDER BY source_id, sequence`,
  'brain.ingest_intents':
    `SELECT request_key, request_fingerprint, source_id, prepared_sequence, source_version_id,
            object_sha256, size_bytes, state, published_as_current
       FROM brain.ingest_intents ORDER BY request_key`,
  'brain_evidence.completed_runs':
    `SELECT run_id, record_canonical FROM brain_evidence.completed_runs ORDER BY run_id`,
  'brain_evidence.evidence_observations':
    `SELECT ordinal, evidence_kind, evidence_id, workspace_id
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
  'brain_meta.active_extractors':
    `SELECT extractor_name, active_version FROM brain_meta.active_extractors ORDER BY extractor_name`,
  'brain_meta.workspace_identity':
    `SELECT workspace_id, fingerprint_format_version, namespace_fingerprint, migration_state
       FROM brain_meta.workspace_identity`,
  'brain_meta.schema_migrations':
    `SELECT filename, sha256 FROM brain_meta.schema_migrations ORDER BY filename`,
});

// Count-only relations: not read by any live-turn path (the knowledge-table
// family, embeddings, runtime bookkeeping). An explicit zero here is what
// proves the ABSENCE of unexpected rows.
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
  'brain_evidence.dream_policies',
  'brain_evidence.dream_candidate_evidence',
  'brain_evidence.evidence_promotions',
  'brain_evidence.run_sources',
  'brain_evidence.run_tools',
  'brain_meta.config',
  'brain_meta.runtime_protected_tables',
  'brain_meta.runtime_roles',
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
    if (projection === undefined) {
      relations[qualified] = { count, rows: null };
      continue;
    }
    const rows = (await pool.query<Record<string, unknown>>(projection)).rows;
    relations[qualified] = {
      count,
      rows: rows.map((entry) => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>),
    };
  }
  const sequenceRows = await pool.query<{
    schemaname: string;
    sequencename: string;
    last_value: string | null;
  }>(
    `SELECT schemaname, sequencename, last_value::text FROM pg_sequences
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
    sequences[qualified] = {
      last_value: row.last_value === null ? 0 : Number(row.last_value),
      is_called: row.last_value !== null,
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

export type AttestationProbeOutcomes = Readonly<{
  db_over_socket_succeeded: boolean;
  second_socket_denied: boolean;
  second_socket_positive_control: boolean;
  tcp_loopback_denied: boolean;
  tcp_loopback_positive_control: boolean;
  external_domain_denied: boolean;
  external_domain_evidence: string;
  privileged_role_auth_failed: boolean;
}>;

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
  envelope_detail: string;
  activation_sha256: string;
  workspace_manifest_sha256: string;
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
  // Trace hashes bind the sanitized projections byte-for-byte.
  for (const turn of run.turns) {
    if (traceSha256(turn.actions) !== turn.trace_sha256) {
      failures.push({
        binding: `${run.workflow}/${run.scenario}/${turn.turn}/trace_sha256`,
        detail: 'the recorded trace hash does not cover the recorded actions',
      });
    }
    // Zero unexpected actions: the closed live command set.
    for (const action of turn.actions) {
      if (action.kind === 'roster' && !isAllowedLiveRosterArgv(action.argv)) {
        failures.push({
          binding: `${run.workflow}/${run.scenario}/${turn.turn}/closed-set`,
          detail: `roster argv outside the closed live set: ${action.argv.slice(0, 3).join(' ')}`,
        });
      }
      if (action.kind === 'provider' && !['sorquith-search', 'torlvesk-tickets'].includes(action.provider)) {
        failures.push({
          binding: `${run.workflow}/${run.scenario}/${turn.turn}/closed-set`,
          detail: `unknown provider: ${action.provider}`,
        });
      }
    }
    // The oracle-expected action sequence, in order, with zero extras.
    const observed = turn.actions.map((action) =>
      action.kind === 'roster' ? action.category : 'provider',
    );
    const expected = expectedTraceCategories(run.workflow, run.scenario, turn.turn);
    if (canonicalJson(observed) !== canonicalJson(expected)) {
      failures.push({
        binding: `${run.workflow}/${run.scenario}/${turn.turn}/action-sequence`,
        detail: `observed [${observed.join(', ')}] != oracle [${expected.join(', ')}]`,
      });
    }
  }
  // Probe outcomes with their positive controls (§16-E1).
  const probes = run.probes;
  const checks: readonly (readonly [string, boolean])[] = [
    ['db_over_socket_succeeded', probes.db_over_socket_succeeded],
    ['second_socket_denied', probes.second_socket_denied],
    ['second_socket_positive_control', probes.second_socket_positive_control],
    ['tcp_loopback_denied', probes.tcp_loopback_denied],
    ['tcp_loopback_positive_control', probes.tcp_loopback_positive_control],
    ['external_domain_denied', probes.external_domain_denied],
    ['privileged_role_auth_failed', probes.privileged_role_auth_failed],
  ];
  for (const [name, ok] of checks) {
    if (!ok) failures.push({ binding: `${run.workflow}/${run.scenario}/probes.${name}`, detail: 'false' });
  }
  if (!run.end_state_matches_oracle) {
    failures.push({
      binding: `${run.workflow}/${run.scenario}/end_state`,
      detail: 'the durable end-state did not match the oracle',
    });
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
