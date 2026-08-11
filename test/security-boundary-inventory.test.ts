// #364 — security-boundary inventory suite (plans/tasks/364.plan.md §3.1/§3.3/§11/§13).
//
// T-AC3-CHAR (§11-A1) is a CHARACTERIZATION pin, not a compliance claim: it
// records the CURRENT runtime grant surface exactly, so the closed-write-surface
// residual is visible and its closure inherits this harness. Closure targets:
//   - #383-PR-B (parked): RBC brokers + revocation of the direct column-level
//     INSERT grants below — when it lands, EXPECTED_DIRECT_INSERT_TABLES shrinks
//     and this pin must be updated deliberately.
//   - #397: `brain.edges` keeps runtime INSERT until its cited broker lands
//     (383.plan.md:751).
// Any NEW table appearing here without a tracked owner is a finding, not drift
// to be waved through.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createBrainPool, withBrainClient } from '../src/lib/brain/connect.ts';
import { runMigrations } from '../src/lib/brain/migrate.ts';
import { ensureRuntimeRole } from '../src/lib/brain/roles.ts';
import { HAS_DB, createFreshDb, runtimeClient } from './brain-helpers.ts';

const dbOpts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set' };

// The exact partition of brain.* tables on a fully migrated fresh Brain.
// Registry-protected (brain_meta.runtime_protected_tables, 011/012): no INSERT.
const EXPECTED_PROTECTED_REGISTRY = [
  'chunk_embeddings',
  'embedding_indexes',
  'ingest_intents',
  'logical_sources',
  'source_chunks',
  'source_extractions',
  'source_objects',
  'source_tombstones',
  'source_version_labels',
  'source_versions',
] as const;

// Broker-only by name (ROS-146): written solely through brain.merge_entities().
const EXPECTED_BROKER_ONLY_TABLES = ['entity_aliases', 'entity_merges'] as const;

// The AC3 residual: tables still accepting DIRECT runtime column-level INSERT
// (roles.ts:363-389). This list is the #383-B closure target; `edges` is #397's.
const EXPECTED_DIRECT_INSERT_TABLES = [
  'documents',
  'edges',
  'entities',
  'events',
  'facts',
  'files',
  'mounts',
] as const;

// The complete broker EXECUTE surface in the brain/brain_evidence/brain_meta
// schemas. `entities_set_canonical` carries default PUBLIC EXECUTE but is a
// trigger function — direct invocation is refused by PostgreSQL itself (proven
// below), so it adds no reachable surface.
const EXPECTED_BRAIN_EXECUTABLE = [
  'brain.canonical_id(start_id bigint)',
  'brain.entities_set_canonical()',
  'brain.merge_entities(p_from bigint, p_into bigint, p_actor text)',
] as const;

const EXPECTED_EVIDENCE_EXECUTABLE = [
  'brain_evidence.decide_lesson_candidate(p_record_canonical text)',
  'brain_evidence.dream_effective_policy(p_scope_key text)',
  'brain_evidence.dream_eligible(p_scope_key text, p_evaluated_at timestamp with time zone, p_floor_ordinal bigint)',
  'brain_evidence.hold_dream_subject_lock(p_candidate_id text)',
  'brain_evidence.record_completed_run(p_record_canonical text)',
  'brain_evidence.record_dream_candidate(p_record_canonical text)',
  'brain_evidence.record_feedback(p_record_canonical text)',
  'brain_evidence.record_human_decision(p_record_canonical text)',
  'brain_evidence.record_run_artifact(p_record_canonical text)',
  'brain_evidence.verify_dream_subject_governor(p_candidate_id text)',
] as const;

test('T-AC3-CHAR — the runtime grant surface is exactly the characterized set (acceptance 3 partial; residuals #383-B/#397)', dbOpts, async () => {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  let password = '';
  try {
    await runMigrations(pool);
    const role = await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    assert.ok(role.password, 'runtime role must be created with a password');
    password = role.password!;

    const admin = new pg.Client({ connectionString: fresh.url });
    await admin.connect();
    try {
      const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
        (await admin.query<T>(sql, params)).rows;

      const allTables = (
        await rows<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname='brain' ORDER BY 1`)
      ).map((r) => r.tablename);
      const registry = (
        await rows<{ table_name: string }>(`SELECT table_name FROM brain_meta.runtime_protected_tables ORDER BY 1`)
      ).map((r) => r.table_name);
      assert.deepEqual(registry, [...EXPECTED_PROTECTED_REGISTRY], 'protected registry drifted — update the pin deliberately');

      const partition = [
        ...EXPECTED_PROTECTED_REGISTRY,
        ...EXPECTED_BROKER_ONLY_TABLES,
        ...EXPECTED_DIRECT_INSERT_TABLES,
      ].sort();
      assert.deepEqual(
        allTables,
        partition,
        'every brain table must be classified: registry-protected, broker-only, or direct-INSERT (a new unclassified table is a finding)',
      );

      const nonSelectCols = await rows<{ table_schema: string; table_name: string; privilege_type: string }>(
        `SELECT DISTINCT table_schema, table_name, privilege_type
           FROM information_schema.column_privileges
          WHERE grantee = $1 AND privilege_type <> 'SELECT'
          ORDER BY 1, 2, 3`,
        [fresh.role],
      );
      assert.deepEqual(
        nonSelectCols.map((r) => `${r.table_schema}.${r.table_name}:${r.privilege_type}`),
        EXPECTED_DIRECT_INSERT_TABLES.map((t) => `brain.${t}:INSERT`),
        'direct runtime DML is exactly column-level INSERT on the residual set — nothing else, nowhere else',
      );

      const nonSelectTables = await rows<{ n: string }>(
        `SELECT table_schema || '.' || table_name || ':' || privilege_type AS n
           FROM information_schema.table_privileges
          WHERE grantee = $1 AND privilege_type <> 'SELECT'
          ORDER BY 1`,
        [fresh.role],
      );
      assert.deepEqual(nonSelectTables, [], 'zero table-level non-SELECT privileges (all INSERT is column-scoped)');

      const seqUsage = await rows<{ n: string }>(
        `SELECT sequence_schema || '.' || sequence_name AS n
           FROM information_schema.sequences
          WHERE sequence_schema IN ('brain', 'brain_evidence', 'brain_meta')
            AND has_sequence_privilege($1, sequence_schema || '.' || sequence_name, 'USAGE')`,
        [fresh.role],
      );
      assert.deepEqual(seqUsage, [], 'zero sequence USAGE — id spoofing stays impossible');

      const executable = await rows<{ sig: string; nspname: string }>(
        `SELECT n.nspname, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('brain', 'brain_evidence', 'brain_meta')
            AND has_function_privilege($1, p.oid, 'EXECUTE')
          ORDER BY sig`,
        [fresh.role],
      );
      assert.deepEqual(
        executable.filter((r) => r.nspname === 'brain').map((r) => r.sig),
        [...EXPECTED_BRAIN_EXECUTABLE],
        'brain EXECUTE surface is exactly canonical_id + merge broker (+ inert trigger fn)',
      );
      assert.deepEqual(
        executable.filter((r) => r.nspname === 'brain_evidence').map((r) => r.sig),
        [...EXPECTED_EVIDENCE_EXECUTABLE],
        'brain_evidence EXECUTE surface is exactly the four record brokers, four dream brokers, and two read fns',
      );
      assert.deepEqual(
        executable.filter((r) => r.nspname === 'brain_meta').map((r) => r.sig),
        [],
        'zero EXECUTE in brain_meta',
      );
      assert.ok(
        !executable.some((r) => r.sig.includes('advance_dream_watermark')),
        'advance_dream_watermark stays granted to nobody (reached only inside decide_lesson_candidate)',
      );

      const metaNonSelect = await rows<{ n: string }>(
        `SELECT table_name || ':' || privilege_type AS n FROM (
           SELECT table_name, privilege_type FROM information_schema.table_privileges
            WHERE grantee = $1 AND table_schema = 'brain_meta' AND privilege_type <> 'SELECT'
           UNION ALL
           SELECT table_name, privilege_type FROM information_schema.column_privileges
            WHERE grantee = $1 AND table_schema = 'brain_meta' AND privilege_type <> 'SELECT'
         ) x ORDER BY 1`,
        [fresh.role],
      );
      assert.deepEqual(metaNonSelect, [], 'brain_meta is read-only to the runtime (identity columns SELECT-only)');
    } finally {
      await admin.end();
    }

    // Behavioral seals over the characterization: the residual INSERT path
    // really works (brain-append-only:69's finding, kept honest), a protected
    // table really refuses, and the PUBLIC-executable trigger fn is uninvocable.
    const rt = await runtimeClient(fresh.url, password, fresh.role);
    try {
      const ok = await rt.query(`INSERT INTO brain.entities (kind, slug) VALUES ('person', 'char-pin') RETURNING id`);
      assert.ok(ok.rows[0]!.id, 'positive control: the direct-INSERT residual is real, not a stale pin');
      const zeros = '0'.repeat(64);
      await assert.rejects(
        rt.query(
          `INSERT INTO brain.source_objects (object_id, sha256, object_key, size_bytes)
           VALUES ('sha256:${zeros}', '${zeros}', 'objects/00/${zeros}', 1)`,
        ),
        /permission denied/i,
        'registry-protected table refuses direct runtime INSERT',
      );
      await assert.rejects(
        rt.query(`SELECT brain.entities_set_canonical()`),
        /trigger functions can only be called as triggers/i,
        'the PUBLIC-executable trigger function is structurally uninvocable',
      );
    } finally {
      await rt.end();
    }
  } finally {
    await pool.end();
    await fresh.drop();
  }
});
