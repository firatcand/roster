// #364 — security-boundary inventory suite (plans/tasks/364.plan.md §3.1/§3.3/§11/§13).
//
// T-AC3-CHAR (§11-A1) is a CHARACTERIZATION pin, not a compliance claim: it
// records the CURRENT runtime grant surface exactly, so the closed-write-surface
// residual is visible and its closure inherits this harness. All privilege
// checks are EFFECTIVE-privilege checks (has_table_privilege /
// has_any_column_privilege / has_function_privilege / has_sequence_privilege),
// which account for grants reachable through PUBLIC and inherited role
// membership — plus an explicit pg_auth_members pin that the runtime role is a
// member of no other role — so "nothing else, nowhere else" is proven against
// every reachable path, not only direct grantee rows.
//
// The direct-INSERT residual was pinned in THREE ownership classes (r1 blocker 1).
// ONE HAS SINCE CLOSED — this pin is doing exactly the job it was written for:
//   - #383-PR-B-owned: entities/events/facts — **CLOSED**. Its migration
//     registers exactly these in runtime_protected_tables (+ entity_merges) and
//     revokes INSERT from PUBLIC and every registered role, so they now sit in
//     EXPECTED_PROTECTED_REGISTRY and the semantic write path is the three
//     SECURITY DEFINER `*_cited` brokers.
//   - #397-owned: edges — 383.plan.md:751. STILL OPEN; `brain link` stays
//     uncited until #397 registers edges the same way.
//   - UNOWNED: documents/files/mounts — a #364-discovered residual whose
//     closure is tracked by issue #408 (no broker existed before #364).
//     STILL OPEN.
// Any NEW table appearing here without a tracked owner is a finding, not drift
// to be waved through. A class may only be retired by the owner that closes it,
// and retiring one is a deliberate edit here — never a loosened assertion.
//
// NOTE (CI): the dbOpts-gated tests in this file require a credentialed
// PostgreSQL (ROSTER_BRAIN_ADMIN_URL); they skip visibly without it and MUST
// run in the credentialed CI lane to count as proof.
//
// ===========================================================================
// SCOPE OF THE T-INV FILE-ACCESS AUDIT (T-INV-1 / 1W / 1S / 1P) — READ THIS
// BEFORE CITING IT. Owner descope decision, plans/tasks/364.plan.md §14.
// ===========================================================================
//
// WHAT THIS AUDIT CLAIMS. It enforces a KNOWN, ENUMERATED set of rules over
// `src/**`, each with a planted positive control in T-INV-1P proving the rule
// actually fires:
//   (1) RECOGNIZED-SHAPE INVENTORY (T-INV-1 / T-INV-1W). Filesystem access
//       written in a recognized shape — a single-quoted static import of
//       node:fs / node:fs/promises / fs-extra, consumed by a direct call, a
//       direct member call on a default/namespace binding, or the sanctioned
//       fs-extra default destructure — is DISCOVERED (never hand-enumerated),
//       classified read-vs-mutation (open calls per-call by their flags), and
//       matched EXACTLY against the classified allowlists below. Within that
//       recognized shape the audit is FAIL-CLOSED: an unclassified site, a
//       count drift, a stale allowlist entry, an fs export in none of the
//       read/mutation/inert families, an open call whose flags do not fully
//       consume, a non-call alias reference, and a dead import — named,
//       namespace, or default — each FAIL the audit by name. A new unclassified recognized-shape mutation still
//       fails loudly — that property is the point of the suite and does not
//       change with this descope.
//   (2) FORBIDDEN-SYNTAX RULES (T-INV-1S). A closed list of syntaxes that
//       would move access out of (1)'s recognized shape — double-quoted fs
//       imports, `require()`, dynamic `import()`, re-exports, namespace
//       bracket access, non-call namespace-member aliases (incl. optional
//       chains), whole-namespace aliases, and name-spoofed namespace
//       destructures — fails loudly so the inventory is re-hardened before it
//       can hide a write.
//   (3) POSITIVE CONTROLS (T-INV-1P). 20 planted syntaxes, written to tmp
//       fixtures and never checked in, prove every rule in (1) and (2) fires.
//
// WHAT THIS AUDIT DOES NOT CLAIM. It is NOT a proof that every filesystem
// mutation in `src/**` is detected. A PASS means "no drift in the recognized
// shape and none of the enumerated escapes"; it must never be read as "no
// other write can exist". The scanner is a text- and fragment-AST
// heuristic, not a whole-program TypeScript analysis, and five adversarial
// review rounds each found a new bypass past the previous round's fix. The
// classes known to be OUTSIDE its recognition, as of the descope decision:
//   a. COMMENT/STRING-BLIND ARGUMENT EXTRACTION. `callArgs` walks raw
//      characters, so a comment or string literal containing a paren or comma
//      inside a call's argument list mis-splits it —
//      `openSync(path, 0 /* ) */ | constants.O_WRONLY)` truncates and
//      `openSync(")", "w")` loses its flags — and the site can take the
//      read default instead of failing.
//   b. PARSE-ERROR-RECOVERY ASTs. `consumeFlagExpression` never inspects
//      `parseDiagnostics`, so a flags fragment TypeScript only recovers from
//      is classified from the recovery tree rather than refused.
//   c. SCOPE-BLIND CONST RESOLUTION. `nearestConstBefore` picks the textually
//      nearest preceding `const` by regex — not the binding in lexical scope
//      at the call — and is itself comment/string-blind.
//   d. NUMERIC-LITERAL NORMALIZATION. TypeScript normalizes `0x0`, `0b0`,
//      `0.0` and `0e0` to the text `"0"`, so the exact-literal-0 read rule
//      accepts spellings the rule's wording does not describe.
//   e. TEMPLATE-INTERPOLATION BLANKING. `blankNonCode` blanks `${…}`
//      interiors, so executable code written inside a template interpolation
//      is invisible to the reference and namespace-alias audits.
//   f. `$`-NAMED AND UNICODE-ESCAPED BINDINGS. The identifier patterns cover
//      `$` in binding names, but the re-export rule's `\w+` does not (so
//      `export * as $ns from 'node:fs'` is not matched), and no rule decodes
//      Unicode escapes in identifiers (a backslash-u-0066 spelling of `fs`) —
//      such a binding is neither scanned nor forbidden.
//   g. WHOLE-NAMESPACE ALIASING beyond the enumerated forms. The alias rules
//      are pattern-based; an alias produced through a shape none of them
//      describe (a call, a property of an object literal, an interpolation)
//      escapes both the counters and the forbidden-syntax list.
// An exotic write syntax drawn from these classes could therefore enter
// `src/**` unflagged.
//
// WHY IT SHIPS ANYWAY. This suite is a REGRESSION TRIPWIRE over the file
// boundary, not a completeness proof. In this ticket it earned its keep: the
// recognized-shape inventory is what surfaced the `brain fs get` unconfined
// default-path write and the `brain mount` unbounded read, both since
// hardened, and it is what keeps the classified allowlist (with its
// per-entry tag + justification) honest as `src/**` changes. Reaching real
// completeness needs a whole-file TypeScript-program scanner — real scopes,
// no raw-text argument extraction, `parseDiagnostics` fail-closed, resolved
// module bindings — which is a scanner rewrite the owner declined for this
// ticket (§14). Do not describe T-INV as fail-closed over all filesystem
// mutation; describe it as fail-closed over the recognized shape and the
// enumerated syntax rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import pg from 'pg';
import ts from 'typescript';
import { createBrainPool, withBrainClient } from '../src/lib/brain/connect.ts';
import { runMigrations } from '../src/lib/brain/migrate.ts';
import { ensureRuntimeRole } from '../src/lib/brain/roles.ts';
import { readCappedFileSync } from '../src/lib/bounded-read.ts';
import { MAX_REPORT_BYTES } from '../src/commands/run.ts';
import { HAS_DB, createFreshDb, runtimeClient } from './brain-helpers.ts';

const dbOpts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set' };
const ROOT = process.cwd();

// The exact partition of brain.* tables on a fully migrated fresh Brain.
// Registry-protected (brain_meta.runtime_protected_tables, 011/012/016): no INSERT.
// #383-PR-B's migration registers entities/events/facts (+ entity_merges, which
// was already broker-only by name) here, which is what makes their closure
// STRUCTURAL: applyGrants withholds INSERT from any registered table forever,
// rather than by a hardcoded exception it could later drop.
const EXPECTED_PROTECTED_REGISTRY = [
  'chunk_embeddings',
  'embedding_indexes',
  'entities',
  'entity_merges',
  'events',
  'facts',
  'ingest_intents',
  'logical_sources',
  'source_chunks',
  'source_extractions',
  'source_objects',
  'source_tombstones',
  'source_version_labels',
  'source_versions',
] as const;

// Broker-only by name (ROS-146): written solely through the merge broker.
// entity_merges left this class for the registry above when #383-PR-B landed —
// same posture, now enforced by the registry instead of by name.
const EXPECTED_BROKER_ONLY_TABLES = ['entity_aliases'] as const;

// The AC3 residual: tables still accepting DIRECT runtime column-level INSERT
// (roles.ts:363-389), split by closure owner (r1 blocker 1 — the classes are
// the deliverable; a shrink must retire the OWNED class that landed, and the
// UNOWNED class may only shrink via its own filed issue).
//
// CLOSED by #383-PR-B: entities/events/facts. That class is retired exactly as
// this pin's contract required — the migration registers them runtime-protected
// and revokes INSERT from PUBLIC and from every registered role, so the harness
// this file wrote in advance now proves the closure instead of the residual.
// The behavioral seals at the bottom flipped with it: the entities INSERT that
// was the positive control is now a refusal, and `edges` carries the control.
const RESIDUAL_397_OWNED = ['edges'] as const; // 383.plan.md:751
// TRACKING ISSUE: #408 (unowned documents/files/mounts direct-INSERT residual).
const RESIDUAL_UNOWNED = ['documents', 'files', 'mounts'] as const;
const EXPECTED_DIRECT_INSERT_TABLES = [
  ...RESIDUAL_397_OWNED,
  ...RESIDUAL_UNOWNED,
].sort();

// The complete broker EXECUTE surface in the brain/brain_evidence/brain_meta
// schemas, as reshaped by #383-PR-B:
//   - the three `*_cited` SECURITY DEFINER brokers are the ONLY semantic write
//     path now that entities/facts/events hold no direct INSERT;
//   - the uncited 3-arg `merge_entities` is DROPPED, not merely ungranted, so
//     no caller can reach a merge that skips the citation gate;
//   - `entities_set_canonical` has left this list entirely. It previously
//     carried default PUBLIC EXECUTE and was tolerated as inert (a trigger
//     function PostgreSQL refuses to invoke directly); the migration revokes
//     that grant, so "no brain function is PUBLIC-executable" is now uniform
//     with no grandfathered exception. The seal below tracks the change:
//     the refusal is now `permission denied`, which is a STRONGER refusal than
//     the structural one it replaces, and both are asserted.
const EXPECTED_BRAIN_EXECUTABLE = [
  'brain.append_event_cited(p_entity_id bigint, p_kind text, p_payload jsonb, p_actor text, p_source_version_id text)',
  'brain.canonical_id(start_id bigint)',
  'brain.merge_entities_cited(p_from bigint, p_into bigint, p_actor text, p_source_version_id text)',
  'brain.save_entity_cited(p_kind text, p_slug text, p_title text, p_fields jsonb, p_source text, p_confidence numeric, p_actor text, p_source_version_id text)',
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

test('T-AC3-CHAR — the runtime grant surface is exactly the characterized set (acceptance 3 partial; 383-B{entities,events,facts} CLOSED; residuals: 397{edges} / UNOWNED{documents,files,mounts})', dbOpts, async () => {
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

      // Every ordered comparison below pairs a DATABASE ordering against a
      // JavaScript one (`.sort()`, or a hand-maintained literal kept in that
      // order). JS sorts by UTF-16 code unit; a bare SQL `ORDER BY` sorts by the
      // database's collation, which on glibc ignores punctuation at the primary
      // level and orders lowercase first. The two agree for today's names only
      // because each pair happens to be decided on a letter before an underscore
      // or a case difference can matter — i.e. by value, not by construction.
      // COLLATE "C" is byte order, which is what JS does, so the two sides agree
      // by construction and a future name containing punctuation cannot flake.
      const allTables = (
        await rows<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname='brain' ORDER BY tablename COLLATE "C"`)
      ).map((r) => r.tablename);
      const registry = (
        await rows<{ table_name: string }>(`SELECT table_name FROM brain_meta.runtime_protected_tables ORDER BY table_name COLLATE "C"`)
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

      // EFFECTIVE DML matrix over EVERY relation (tables, partitions, views,
      // matviews) in the three schemas. has_table_privilege /
      // has_any_column_privilege resolve through PUBLIC grants and inherited
      // role membership, so a privilege reachable by ANY path shows up here.
      const dml = await rows<{
        rel: string;
        relkind: string;
        t_insert: boolean;
        c_insert: boolean;
        t_update: boolean;
        c_update: boolean;
        t_delete: boolean;
        t_truncate: boolean;
        t_references: boolean;
        t_trigger: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS rel,
                c.relkind::text AS relkind,
                has_table_privilege($1, c.oid, 'INSERT') AS t_insert,
                has_any_column_privilege($1, c.oid, 'INSERT') AS c_insert,
                has_table_privilege($1, c.oid, 'UPDATE') AS t_update,
                has_any_column_privilege($1, c.oid, 'UPDATE') AS c_update,
                has_table_privilege($1, c.oid, 'DELETE') AS t_delete,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS t_truncate,
                has_table_privilege($1, c.oid, 'REFERENCES') AS t_references,
                has_table_privilege($1, c.oid, 'TRIGGER') AS t_trigger
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('brain', 'brain_evidence', 'brain_meta')
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          ORDER BY (n.nspname || '.' || c.relname) COLLATE "C"`,
        [fresh.role],
      );
      assert.ok(dml.length > 20, 'the DML matrix must cover the full relation surface');
      // r2 blocker 1: foreign tables are IN the sweep (relkind 'f') and their
      // very existence in a Brain schema is a finding — a foreign table is a
      // remote-write conduit no grant model here can confine.
      assert.deepEqual(
        dml.filter((r) => r.relkind === 'f').map((r) => r.rel),
        [],
        'no foreign tables may exist in brain/brain_evidence/brain_meta',
      );
      const insertable = dml.filter((r) => r.c_insert).map((r) => r.rel);
      assert.deepEqual(
        insertable,
        EXPECTED_DIRECT_INSERT_TABLES.map((t) => `brain.${t}`),
        'EFFECTIVE INSERT reachability (incl. PUBLIC + role inheritance) is exactly the OPEN residual: '
          + `397-owned {${RESIDUAL_397_OWNED.join(',')}}, UNOWNED {${RESIDUAL_UNOWNED.join(',')}} `
          + '(tracking issue #408 — see file header). #383-PR-B CLOSED entities/events/facts; '
          + 'their reappearance here would be a REGRESSION of that closure, not new drift',
      );
      for (const row of dml) {
        assert.ok(!row.t_insert, `${row.rel}: table-level INSERT must not be reachable (all INSERT is column-scoped)`);
        assert.ok(!row.t_update && !row.c_update, `${row.rel}: UPDATE must not be reachable by any path`);
        assert.ok(!row.t_delete, `${row.rel}: DELETE must not be reachable by any path`);
        assert.ok(!row.t_truncate, `${row.rel}: TRUNCATE must not be reachable by any path`);
        assert.ok(!row.t_references, `${row.rel}: REFERENCES must not be reachable by any path`);
        assert.ok(!row.t_trigger, `${row.rel}: TRIGGER must not be reachable by any path`);
      }

      // Inheritance pin: the runtime role is a member of NO other role, so the
      // effective checks above exhaust every reachable privilege path.
      const memberships = await rows<{ granted: string }>(
        `SELECT r.rolname AS granted
           FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
          WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1)
          ORDER BY 1`,
        [fresh.role],
      );
      assert.deepEqual(
        memberships.map((r) => r.granted),
        [],
        'the runtime role must inherit from no other role',
      );

      // r2 blocker 1: the full sequence privilege triple. USAGE covers
      // nextval/currval, SELECT covers currval reads, UPDATE covers nextval AND
      // setval — the id-spoofing path — so all three are pinned to zero.
      const seqPrivs = await rows<{ n: string }>(
        `SELECT sequence_schema || '.' || sequence_name || ':' || priv AS n
           FROM information_schema.sequences
          CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) AS p(priv)
          WHERE sequence_schema IN ('brain', 'brain_evidence', 'brain_meta')
            AND has_sequence_privilege($1, sequence_schema || '.' || sequence_name, priv)`,
        [fresh.role],
      );
      assert.deepEqual(
        seqPrivs.map((r) => r.n),
        [],
        'zero sequence USAGE/SELECT/UPDATE — nextval, currval, and setval (id spoofing) all unreachable',
      );

      const executable = await rows<{ sig: string; nspname: string }>(
        `SELECT n.nspname, n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('brain', 'brain_evidence', 'brain_meta')
            AND has_function_privilege($1, p.oid, 'EXECUTE')
          ORDER BY (n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')') COLLATE "C"`,
        [fresh.role],
      );
      assert.deepEqual(
        executable.filter((r) => r.nspname === 'brain').map((r) => r.sig),
        [...EXPECTED_BRAIN_EXECUTABLE],
        'brain EXECUTE surface is exactly canonical_id + the three cited semantic brokers '
          + '(#383-PR-B: the uncited merge broker is dropped and the trigger fn is no longer PUBLIC-executable)',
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

      // brain_meta read-only-ness is subsumed by the effective DML matrix above
      // (every brain_meta relation asserted non-INSERTable/-UPDATEable/-DELETEable
      // through every reachable path).
    } finally {
      await admin.end();
    }

    // Behavioral seals over the characterization: the REMAINING residual INSERT
    // path really works (kept honest so the pin can never pass by describing a
    // residual that already closed), a protected table really refuses, and the
    // trigger fn is unreachable.
    const rt = await runtimeClient(fresh.url, password, fresh.role);
    try {
      // Positive control, now carried by `edges` — the #397-owned residual.
      // It was `entities` until #383-PR-B closed that class; a control on a
      // closed table would assert the opposite of the truth.
      const ok = await rt.query(
        `INSERT INTO brain.edges (src_id, dst_id, rel) VALUES (1, 2, 'char-pin') RETURNING id`,
      );
      assert.ok(ok.rows[0]!.id, 'positive control: the direct-INSERT residual is real, not a stale pin');
      // Negative control for the class #383-PR-B closed: a direct write to a
      // now-protected semantic table is refused by GRANT, before the citation
      // trigger is ever consulted.
      await assert.rejects(
        rt.query(`INSERT INTO brain.entities (kind, slug) VALUES ('person', 'char-pin') RETURNING id`),
        /permission denied/i,
        '#383-PR-B closure: entities refuses direct runtime INSERT',
      );
      // Real column lists per table: a statement that fails on an unknown
      // column would "reject" without proving anything about the grant.
      for (const [table, columns, values] of [
        ['facts', '(entity_id, key, value)', `(1, 'k', '"v"'::jsonb)`],
        ['events', '(entity_id, kind)', `(1, 'k')`],
      ] as const) {
        await assert.rejects(
          rt.query(`INSERT INTO brain.${table} ${columns} VALUES ${values}`),
          /permission denied/i,
          `#383-PR-B closure: ${table} refuses direct runtime INSERT`,
        );
      }
      const zeros = '0'.repeat(64);
      await assert.rejects(
        rt.query(
          `INSERT INTO brain.source_objects (object_id, sha256, object_key, size_bytes)
           VALUES ('sha256:${zeros}', '${zeros}', 'objects/00/${zeros}', 1)`,
        ),
        /permission denied/i,
        'registry-protected table refuses direct runtime INSERT',
      );
      // #383-PR-B revoked the trigger function's PUBLIC EXECUTE, so the refusal
      // is now a GRANT refusal rather than PostgreSQL's structural one. Both are
      // refusals; this is the stronger of the two, and pinning the exact reason
      // is what would catch the grant silently coming back.
      await assert.rejects(
        rt.query(`SELECT brain.entities_set_canonical()`),
        /permission denied/i,
        'the trigger function is not PUBLIC-executable after #383-PR-B',
      );
      // The uncited 3-arg merge broker is DROPPED, not merely ungranted.
      await assert.rejects(
        rt.query(`SELECT brain.merge_entities(1, 2, 'a')`),
        /does not exist/i,
        'the uncited merge broker is removed, so no caller can skip the citation gate',
      );
    } finally {
      await rt.end();
    }
  } finally {
    await pool.end();
    await fresh.drop();
  }
});

// ---------------------------------------------------------------------------
// Import-aware filesystem-usage discovery engine (T-INV-1 / T-INV-1W, §13-C1).
//
// SCOPE: this engine sees the RECOGNIZED SHAPE defined in the file header —
// single-quoted static imports of node:fs / node:fs/promises / fs-extra,
// consumed by direct calls, direct member calls on a default/namespace
// binding, or the sanctioned fs-extra default destructure. It is fail-closed
// WITHIN that shape and blind outside it (header classes a–g). It is not a
// whole-program analysis and does not prove that no other filesystem mutation
// exists in src/**.
//
// Inside the recognized shape the audited universe is DISCOVERED, not
// enumerated by hand: every identifier imported from those modules is
// classified as a read primitive, a mutation primitive, or explicitly inert —
// an identifier in none of the three families fails the audit, so a new fs API
// cannot enter src/** unclassified in this shape. Call occurrences of every
// watched identifier are then counted per module and compared EXACTLY against
// the classified allowlists below.
//
// Classification judgment rules (§12-B2/§13-C1):
//   confined-primitive-owner  the module IS a boundary implementation — its raw
//                             calls are the mechanism the rest of src consumes
//                             (workspace-io, evidence-read, bounded-read, the
//                             local ops ledger, atomicWriteFile, pending-apply's
//                             re-confined apply, lesson-materialize's dev/ino-
//                             verified lock).
//   argv-granted-external-read / argv-granted-output
//                             the path is the host-conveyed grant: the operator
//                             wrote it onto argv under the host's own permission
//                             system (§3.1 decision; bounded-read.ts:36-38).
//   install-surface           reads/writes the HOST tool's own config surface or
//                             packaged skill sources while performing the install
//                             the user invoked (install.ts, hook-install.ts,
//                             founder-skills sync, second-opinion preflight).
//   v1-legacy                 pre-v2 CWD-rooted surface retired with #361-#363;
//                             shrinking this set is the retirement's progress
//                             metric.
//   packaged-asset            reads shipped bytes from ROSTER_ROOT (templates,
//                             schema SQL, package.json).
//   test-only-fixture         no runtime caller in src (verified); exercised
//                             only by tests.
// Any occurrence that classification shows to be a genuine unconfined
// default-path access joins the §11-A2 disclosed hardening set or is filed.

const FS_MODULES = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises']);
const MUTATION_FAMILY = new Set([
  'writeFileSync', 'writeFile', 'writeSync', 'write', 'appendFileSync', 'appendFile',
  'createWriteStream', 'truncateSync', 'truncate', 'ftruncateSync', 'ftruncate',
  'copyFileSync', 'copyFile', 'cpSync', 'cp', 'renameSync', 'rename', 'linkSync', 'link',
  'symlinkSync', 'symlink', 'unlinkSync', 'unlink', 'rmSync', 'rm', 'rmdirSync', 'rmdir',
  'mkdirSync', 'mkdir', 'mkdtempSync', 'mkdtemp', 'chmodSync', 'chmod', 'fchmodSync',
  'fchmod', 'lchmodSync', 'chownSync', 'chown', 'fchownSync', 'lchownSync', 'lchown',
  'utimesSync', 'utimes', 'futimesSync', 'futimes', 'lutimesSync', 'lutimes',
]);
const FSEXTRA_MUTATION_FAMILY = new Set([
  'copy', 'copySync', 'ensureDir', 'ensureDirSync', 'outputFile', 'outputFileSync',
  'remove', 'removeSync', 'emptyDir', 'emptyDirSync', 'move', 'moveSync', 'ensureFile',
  'ensureFileSync', 'ensureLink', 'ensureLinkSync', 'ensureSymlink', 'ensureSymlinkSync',
  'outputJson', 'outputJsonSync', 'writeJson', 'writeJsonSync', 'mkdirp', 'mkdirpSync',
]);
const READ_FAMILY = new Set(['readFileSync', 'readFile', 'createReadStream']);
// openSync/open are classified PER CALL by their flags (a write/append/create
// open is a mutation, not a read) — see classifyOpenCalls.
const OPEN_FAMILY = new Set(['openSync', 'open']);
// Repo-owned capped readers: consuming them is the SANCTIONED way to read an
// argv-granted path, so their call sites are audited alongside the raw family.
const WRAPPER_READS = ['readCappedFileSync', 'readCappedStream'] as const;
// Inert: observation-only APIs plus fd-durability calls on already-owned
// descriptors. fsyncSync/fdatasyncSync persist bytes an audited write already
// produced — they cannot touch a path.
const INERT_FS_EXPORTS = new Set([
  'existsSync', 'lstatSync', 'statSync', 'fstatSync', 'readdirSync', 'readdir',
  'realpathSync', 'realpath', 'readlinkSync', 'readlink', 'closeSync', 'close',
  'readSync', 'read', 'stat', 'lstat', 'access', 'accessSync', 'constants',
  'opendirSync', 'opendir', 'globSync', 'fsyncSync', 'fdatasyncSync',
]);

type FsOccurrence = { file: string; name: string; count: number; kind: 'read' | 'mutation' };

function listSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) listSourceFiles(p, acc);
    else if (entry.endsWith('.ts')) acc.push(p);
  }
  return acc;
}

function countCalls(text: string, localName: string): number {
  const re = new RegExp(`${identPattern(localName)}\\s*\\(`, 'gu');
  let count = 0;
  while (re.exec(text) !== null) count += 1;
  return count;
}

// The balanced argument list of a call whose '(' is at parenIdx.
// KNOWN LIMIT (header class a): this walks raw characters and is comment- and
// string-blind, so a paren or comma inside a comment or string literal in the
// argument list mis-splits it. Documented, not fixed — see §14.
function callArgs(text: string, parenIdx: number): string[] {
  let depth = 0;
  const args: string[] = [];
  let cur = '';
  for (let i = parenIdx; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '(') {
      depth += 1;
      if (depth === 1) continue;
    } else if (c === ')') {
      depth -= 1;
      if (depth === 0) {
        args.push(cur);
        break;
      }
    } else if (c === ',' && depth === 1) {
      args.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  return args.map((s) => s.trim());
}

// The nearest `const <id> = <expr>;` whose definition PRECEDES callIdx — so a
// shadowed const name (two `const flags` in one file) resolves to the one
// textually nearest the call, not the first in the file.
// KNOWN LIMIT (header class c): textual position is not lexical scope, and the
// pattern is comment/string-blind, so a binding in a sibling scope or written
// inside a comment can be picked. Documented, not fixed — see §14.
function nearestConstBefore(text: string, id: string, callIdx: number): string | null {
  const re = new RegExp(`const\\s+${id}\\s*(?::[^=]+)?=\\s*([^;]+);`, 'g');
  let best: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index < callIdx) best = m[1]!;
    else break;
  }
  return best;
}

// Classify each openSync/open call as a read-open or a write-open by inspecting
// its flags argument (arg index 1). A missing flags arg defaults to O_RDONLY
// (read). A string literal with w/a/+ is a write; O_WRONLY/O_RDWR/O_CREAT/
// O_APPEND/O_TRUNC anywhere in the (optionally const-resolved) flags is a write.
// r2 blocker 3: flag classification FAILS CLOSED over the flags EXPRESSION it
// was handed. A flags expression that is neither a literal, nor contains a
// recognizable read/write token, nor resolves (recursively, depth-limited) to
// only-recognized terms, is 'unknown' — an AUDIT FAILURE naming the site,
// never a default-read (r2 blocker 3 / r3 blocker 1a strict term resolution).
// The expression itself is extracted by raw-character argument splitting, which
// is comment- and string-blind (header class a) and only recovers a fragment
// AST (header class b) — so this rule is fail-closed on what it sees, not on
// what a hostile author could write.

function classifyOpenCalls(
  text: string,
  localName: string,
): { read: number; write: number; unknown: number } {
  const result = { read: 0, write: 0, unknown: 0 };
  const re = new RegExp(`${identPattern(localName)}\\s*\\(`, 'gu');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    if (/typeof\s*$/.test(before)) continue; // a type position, not a call
    const parenIdx = m.index + m[0].length - 1;
    const flagExpr = callArgs(text, parenIdx)[1];
    result[classifyOpenFlags(text, flagExpr, m.index)] += 1;
  }
  return result;
}

// r4 blocker: flag classification is COMPLETE EXPRESSION CONSUMPTION. The flag
// argument is parsed with the TypeScript compiler API into a real AST and every
// node must be consumed by a closed rule — property access on a recognized
// container, a closed-taxonomy O_* name, a const resolvable (depth-limited) to
// an expression that itself fully consumes, a flag string literal, the exact
// numeric literal 0, and the operators `|` and `??` with parentheses. ANY other
// node — a numeric literal like 42 or 0x200 (no arithmetic blessing), an
// unknown identifier, an unknown O_* name, a call, a conditional, any other
// operator — fails the site. Nothing unconsumed may remain, so `O_RDONLY | 42`
// and `O_WRONLY | 0x200` are deterministic audit failures, never accidents of
// a regex.
const FLAG_WRITE_NAMES = new Set(['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_APPEND', 'O_TRUNC', 'O_TMPFILE']);
const FLAG_READ_NAMES = new Set(['O_RDONLY']);
const FLAG_NEUTRAL_NAMES = new Set([
  'O_NOFOLLOW', 'O_NONBLOCK', 'O_EXCL', 'O_SYNC', 'O_DSYNC', 'O_DIRECTORY',
  'O_NOCTTY', 'O_CLOEXEC', 'O_DIRECT', 'O_NOATIME', 'O_SYMLINK',
]);
const FLAG_CONTAINER_NAMES = new Set(['fsConstants', 'constants']);

type FlagResolution = { write: boolean; read: boolean; failed: boolean };

function classifyFlagName(name: string, out: FlagResolution): boolean {
  if (FLAG_WRITE_NAMES.has(name)) {
    out.write = true;
    return true;
  }
  if (FLAG_READ_NAMES.has(name)) {
    out.read = true;
    return true;
  }
  return FLAG_NEUTRAL_NAMES.has(name);
}

function consumeFlagNode(
  node: ts.Node,
  text: string,
  callIdx: number,
  depth: number,
  out: FlagResolution,
): void {
  if (out.failed) return;
  if (ts.isParenthesizedExpression(node)) {
    consumeFlagNode(node.expression, text, callIdx, depth, out);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op !== ts.SyntaxKind.BarToken && op !== ts.SyntaxKind.QuestionQuestionToken) {
      out.failed = true; // only `|` composition and the `?? 0` guard are legal
      return;
    }
    consumeFlagNode(node.left, text, callIdx, depth, out);
    consumeFlagNode(node.right, text, callIdx, depth, out);
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    if (!ts.isIdentifier(node.expression) || !FLAG_CONTAINER_NAMES.has(node.expression.text)) {
      out.failed = true; // only fsConstants./constants. containers are readable
      return;
    }
    if (!classifyFlagName(node.name.text, out)) out.failed = true;
    return;
  }
  if (ts.isIdentifier(node)) {
    if (node.text.length === 0) {
      out.failed = true; // parser error-recovery node — nothing legal remains
      return;
    }
    if (classifyFlagName(node.text, out)) return;
    const def = depth > 0 ? nearestConstBefore(text, node.text, callIdx) : null;
    if (def === null) {
      out.failed = true;
      return;
    }
    consumeFlagExpression(def, text, callIdx, depth - 1, out);
    return;
  }
  if (ts.isNumericLiteral(node)) {
    // The exact literal 0 is O_RDONLY; every other numeric literal — decimal,
    // hex, octal, binary — is an audit failure. No arithmetic blessing.
    // KNOWN LIMIT (header class d): TypeScript normalizes 0x0/0b0/0.0/0e0 to
    // the text "0", so those spellings also read as O_RDONLY. They denote the
    // same value, but the rule accepts more spellings than it describes.
    if (node.text === '0') out.read = true;
    else out.failed = true;
    return;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (/[wa+]/u.test(node.text)) out.write = true;
    else out.read = true;
    return;
  }
  out.failed = true; // any other node kind is unconsumed — fail the site
}

function consumeFlagExpression(
  expr: string,
  text: string,
  callIdx: number,
  depth: number,
  out: FlagResolution,
): void {
  if (out.failed) return;
  const source = ts.createSourceFile('flags.ts', `const __flags = (${expr});`, ts.ScriptTarget.Latest, true);
  const statement = source.statements[0];
  if (source.statements.length !== 1 || statement === undefined || !ts.isVariableStatement(statement)) {
    out.failed = true;
    return;
  }
  const initializer = statement.declarationList.declarations[0]?.initializer;
  if (initializer === undefined) {
    out.failed = true;
    return;
  }
  consumeFlagNode(initializer, text, callIdx, depth, out);
}

function classifyOpenFlags(
  text: string,
  flagExpr: string | undefined,
  callIdx: number,
): 'read' | 'write' | 'unknown' {
  if (flagExpr === undefined) return 'read'; // Node documents the default as O_RDONLY
  const resolution: FlagResolution = { write: false, read: false, failed: false };
  consumeFlagExpression(flagExpr, text, callIdx, 3, resolution);
  if (resolution.failed) return 'unknown'; // fail closed, even beside O_RDONLY
  if (resolution.write) return 'write';
  // A fully consumed expression with no write token is a read: either O_RDONLY
  // (explicit or the literal 0) or neutral-only flags OR'd onto the implicit 0.
  return 'read';
}

// r2 blocker 3: NON-CALL references of a watched fs identifier (aliasing like
// `const w = writeFileSync`, seam-object shorthand `{ openSync, ... }`) are
// counted and must match the classified REFERENCE_ALLOWLIST exactly — a new
// alias fails the audit instead of silently escaping the call counts. Excluded
// occurrence shapes: the import statement itself, direct calls, `typeof` (type
// positions), and `name:` key/type-member positions.
// Blank comments and string/template contents with SPACES (index-preserving)
// so the reference audit sees only code positions. A watched-name occurrence
// inside prose or a message is not a reference; an alias cannot live inside a
// string. Template-expression interiors are blanked too — an alias ASSIGNMENT
// cannot occur there, only a (rare) stringified function reference, accepted.
// KNOWN LIMIT (header class e): `${…}` interiors ARE executable code, so an
// alias or namespace reference written inside one is invisible to the audits
// that consume this. Documented, not fixed — see §14.
function blankNonCode(text: string): string {
  const out = text.split('');
  type State = 'code' | 'line' | 'block' | 'single' | 'double' | 'template';
  let state: State = 'code';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    const next = text[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') state = 'line';
      else if (c === '/' && next === '*') state = 'block';
      else if (c === "'") state = 'single';
      else if (c === '"') state = 'double';
      else if (c === '`') state = 'template';
      continue;
    }
    if (state === 'line') {
      if (c === '\n') state = 'code';
      else out[i] = ' ';
      continue;
    }
    if (state === 'block') {
      if (c === '*' && next === '/') {
        state = 'code';
        i += 1;
      } else if (c !== '\n') out[i] = ' ';
      continue;
    }
    // string states: blank contents, keep the delimiters; honor escapes.
    if (c === '\\') {
      out[i] = ' ';
      if (i + 1 < text.length) out[i + 1] = ' ';
      i += 1;
      continue;
    }
    if ((state === 'single' && c === "'") || (state === 'double' && c === '"') || (state === 'template' && c === '`')) {
      state = 'code';
      continue;
    }
    if (c !== '\n') out[i] = ' ';
  }
  return out.join('');
}

function countReferences(
  text: string,
  local: string,
  exemptRanges: readonly [number, number][],
): number {
  const code = blankNonCode(text);
  const re = new RegExp(identPattern(local), 'gu');
  let count = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const idx = m.index;
    if (exemptRanges.some(([start, end]) => idx >= start && idx < end)) continue;
    const after = code.slice(idx + local.length);
    if (/^\s*\(/u.test(after)) continue; // a call — counted elsewhere
    if (/^\s*:/u.test(after)) continue; // an object/type KEY position
    const before = code.slice(Math.max(0, idx - 12), idx);
    if (/typeof\s*$/u.test(before)) continue; // a type-only reference
    count += 1;
  }
  return count;
}

// Classified non-call reference sites (file → local name → exact count). Every
// entry is a seam-object function reference the repo's injectable-fs pattern
// requires (realBoundedFs / realEvidenceFs / the three workspace-io real-fs
// objects); anything else must be reworked or classified here deliberately.
const REFERENCE_ALLOWLIST: Record<string, Record<string, number>> = {
  'src/lib/bounded-read.ts': { openSync: 1 }, // realBoundedFs seam object
  'src/lib/brain/fs.ts': { writeSync: 1 }, // writeAllSync's injectable default (r2 blocker 5 seam)
  'src/lib/evidence-read.ts': { openSync: 1 }, // realEvidenceFs seam object
  'src/lib/workspace-io.ts': {
    // realWorkspaceReadFs + realWorkspaceDurabilityFs + realWorkspaceMutationFs
    openSync: 3,
    writeSync: 1,
    fchmodSync: 1,
    linkSync: 1,
    mkdirSync: 1,
    renameSync: 1,
    rmdirSync: 1,
    unlinkSync: 1,
  },
};

function scanSourceFsUsage(rootDir: string = join(ROOT, 'src')): { occurrences: FsOccurrence[]; unclassified: string[] } {
  const occurrences: FsOccurrence[] = [];
  const unclassified: string[] = [];
  const labelRoot = rootDir === join(ROOT, 'src') ? ROOT : rootDir;
  for (const abs of listSourceFiles(rootDir)) {
    const file = relative(labelRoot, abs);
    const text = readFileSync(abs, 'utf8');
    const imported = new Map<string, { orig: string; mod: string }>();
    // Ranges the reference audit must not count: the import statements
    // themselves and the sanctioned fs-extra default destructure.
    const exemptRanges: [number, number][] = [];
    const importRe = /import\s+(type\s+)?({[\s\S]*?}|[\w$]+|\*\s+as\s+[\w$]+)\s*from\s*'([^']+)'/g;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(text)) !== null) {
      const [, typeOnly, clause, mod] = m;
      exemptRanges.push([m.index, m.index + m[0].length]);
      const isFs = FS_MODULES.has(mod!);
      const isFsExtra = mod === 'fs-extra';
      if ((!isFs && !isFsExtra) || typeOnly) continue;
      if (clause!.startsWith('{')) {
        for (let spec of clause!.slice(1, -1).split(',')) {
          spec = spec.trim();
          if (spec.length === 0 || spec.startsWith('type ')) continue;
          const asMatch = spec.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
          imported.set(asMatch ? asMatch[2]! : spec, { orig: asMatch ? asMatch[1]! : spec, mod: mod! });
        }
      } else if (clause!.startsWith('*')) {
        imported.set(clause!.match(/\*\s+as\s+([\w$]+)$/)![1]!, { orig: '*', mod: mod! });
      } else {
        imported.set(clause!.trim(), { orig: 'default', mod: mod! });
      }
    }
    // Default bindings consumed by the sanctioned fs-extra destructure: their
    // names ARE audited (through the destructured specifiers), so the binding
    // itself legitimately has zero member calls and is exempt from the
    // dead-import rule below (src/lib/install.ts:5,27 is the live case).
    const destructuredDefaults = new Set<string>();
    for (const [local, info] of [...imported]) {
      if (info.orig !== 'default' || info.mod !== 'fs-extra') continue;
      const destructured = new RegExp(`const\\s*{([^}]*)}\\s*=\\s*${local}\\b`).exec(text);
      if (destructured) {
        destructuredDefaults.add(local);
        exemptRanges.push([destructured.index, destructured.index + destructured[0].length]);
        for (let spec of destructured[1]!.split(',')) {
          spec = spec.trim();
          if (spec.length === 0) continue;
          const renamed = spec.match(/^([\w$]+)\s*:\s*([\w$]+)$/);
          imported.set(renamed ? renamed[2]! : spec, { orig: renamed ? renamed[1]! : spec, mod: 'fs-extra' });
        }
      }
    }
    for (const [local, info] of imported) {
      if (info.orig === 'default' || info.orig === '*') {
        const memberRe = new RegExp(`${identPattern(local)}\\.([\\w$]+)\\s*\\(`, 'gu');
        const counts = new Map<string, number>();
        let mm: RegExpExecArray | null;
        while ((mm = memberRe.exec(text)) !== null) counts.set(mm[1]!, (counts.get(mm[1]!) ?? 0) + 1);
        for (const [name, count] of counts) {
          const mutation = info.mod === 'fs-extra' ? FSEXTRA_MUTATION_FAMILY : MUTATION_FAMILY;
          if (mutation.has(name)) occurrences.push({ file, name, count, kind: 'mutation' });
          else if (info.mod !== 'fs-extra' && OPEN_FAMILY.has(name)) {
            const split = classifyOpenCalls(text, `${local}.${name}`);
            if (split.read > 0) occurrences.push({ file, name, count: split.read, kind: 'read' });
            if (split.write > 0) occurrences.push({ file, name, count: split.write, kind: 'mutation' });
            if (split.unknown > 0) {
              unclassified.push(`${file}: ${local}.${name} has ${split.unknown} call(s) with UNRESOLVED flags — make the flags a literal/recognized-const or classify the site`);
            }
          } else if (info.mod !== 'fs-extra' && READ_FAMILY.has(name)) occurrences.push({ file, name, count, kind: 'read' });
          else if (!INERT_FS_EXPORTS.has(name)) unclassified.push(`${file}: ${local}.${name} (${count})`);
        }
        // r6 blocker 2: the dead-import rule covers NAMESPACE and DEFAULT
        // bindings too, not only watched named imports. An isolated
        // `import * as fsProbe from 'node:fs'` with no member call is a dead
        // import or the first half of an aliasing escape — either way it must
        // be removed or traced, not silently accepted. The sanctioned fs-extra
        // destructure is exempt (its names are audited individually); every
        // other consumption shape is already forbidden by T-INV-1S.
        if (counts.size === 0 && !destructuredDefaults.has(local)) {
          unclassified.push(
            `${file}: fs ${info.orig === '*' ? 'namespace' : 'default'} import '${local}' (from '${info.mod}') has zero member calls — dead import (remove) or an escape (trace it)`,
          );
        }
        continue;
      }
      const mutation = info.mod === 'fs-extra' ? FSEXTRA_MUTATION_FAMILY : MUTATION_FAMILY;
      const isOpen = info.mod !== 'fs-extra' && OPEN_FAMILY.has(info.orig);
      const isMutation = mutation.has(info.orig);
      const isRead = info.mod !== 'fs-extra' && READ_FAMILY.has(info.orig);
      if (!isOpen && !isMutation && !isRead) {
        if (!INERT_FS_EXPORTS.has(info.orig)) unclassified.push(`${file}: import ${info.orig}`);
        continue;
      }
      // r2 blocker 3: the reference audit — non-call uses (aliasing, seam
      // objects) must match the classified allowlist exactly.
      const refs = countReferences(text, local, exemptRanges);
      const allowedRefs = REFERENCE_ALLOWLIST[file]?.[local] ?? 0;
      if (refs !== allowedRefs) {
        unclassified.push(
          `${file}: ${local} has ${refs} non-call reference(s) (allowlisted: ${allowedRefs}) — an alias/seam escape; classify it in REFERENCE_ALLOWLIST or remove the alias`,
        );
      }
      if (isOpen) {
        // Per-call flag classification, keyed on the LOCAL name (covers both
        // bare `openSync(` and injected `fs.openSync(` call syntax).
        const split = classifyOpenCalls(text, local);
        if (split.read > 0) occurrences.push({ file, name: info.orig, count: split.read, kind: 'read' });
        if (split.write > 0) occurrences.push({ file, name: info.orig, count: split.write, kind: 'mutation' });
        if (split.unknown > 0) {
          unclassified.push(`${file}: ${local} has ${split.unknown} open call(s) with UNRESOLVED flags — make the flags a literal/recognized-const or classify the site`);
        }
        if (split.read + split.write + split.unknown === 0 && refs === 0) {
          unclassified.push(`${file}: imported ${info.orig} has zero calls and zero references — dead import (remove) or an escape (trace it)`);
        }
        continue;
      }
      const count = countCalls(text, local);
      if (count > 0) occurrences.push({ file, name: info.orig, count, kind: isMutation ? 'mutation' : 'read' });
      // r2 blocker 3: an imported watched fs function with ZERO direct calls is
      // itself a finding — a dead import or an aliasing escape (references are
      // audited above; zero of both means the import does nothing visible).
      else if (refs === 0) {
        unclassified.push(`${file}: imported ${info.orig} has zero calls and zero references — dead import (remove) or an escape (trace it)`);
      }
    }
    if (file !== 'src/lib/bounded-read.ts') {
      for (const wrapper of WRAPPER_READS) {
        if (!new RegExp(`import[\\s\\S]{0,300}\\b${wrapper}\\b[\\s\\S]{0,300}from`).test(text)) continue;
        const count = countCalls(text, wrapper);
        if (count > 0) occurrences.push({ file, name: wrapper, count, kind: 'read' });
      }
    }
  }
  return { occurrences, unclassified };
}

type AuditTag =
  | 'confined-primitive-owner'
  | 'argv-granted-external-read'
  // A NAMED FINDING (r1 blocker 4): an argv-granted read that is NOT yet bounded
  // or digest-verified. Not a silent blessing — recorded in the inventory and in
  // the plan DEVIATIONS as a candidate for the same bounded treatment as fs put.
  | 'argv-granted-unbounded'
  | 'argv-granted-output'
  | 'install-surface'
  | 'v1-legacy'
  | 'packaged-asset'
  | 'test-only-fixture';
type AuditAllowlist = Record<string, Record<string, { n: number; tag: AuditTag; why: string }>>;

function diffAgainstAllowlist(actual: FsOccurrence[], allow: AuditAllowlist): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const occ of actual) {
    const key = `${occ.file} :: ${occ.name}`;
    seen.add(key);
    const entry = allow[occ.file]?.[occ.name];
    if (entry === undefined) {
      problems.push(`UNCLASSIFIED ${key} x${occ.count} — classify it (tag + why) or route it through a confined primitive`);
    } else if (entry.n !== occ.count) {
      problems.push(`COUNT DRIFT ${key}: expected ${entry.n}, found ${occ.count} — re-audit the new/removed call site`);
    }
  }
  for (const [file, prims] of Object.entries(allow)) {
    for (const name of Object.keys(prims)) {
      const key = `${file} :: ${name}`;
      if (!seen.has(key)) problems.push(`STALE ALLOWLIST ${key} — the call site no longer exists; delete the entry`);
    }
  }
  return problems.sort();
}

// T-INV-1 (§3.1): the classified set of RECOGNIZED file-READ sites. Default
// reads of workspace data route through the confined primitives; the only
// external reads are the argv-granted sites; everything else is a classified
// owner. Closed over the recognized shape (file header), not over every
// conceivable read syntax.
const READ_ALLOWLIST: AuditAllowlist = {
  'src/commands/dream.ts': {
    readCappedFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'dream candidate --file, capped (dream.ts:170)' },
    readCappedStream: { n: 1, tag: 'argv-granted-external-read', why: 'dream candidate --stdin, capped (dream.ts:169)' },
  },
  'src/commands/migrate.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'v1→v2 migration engine reads the pre-confinement workspace' },
  },
  'src/commands/run.ts': {
    readCappedFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'run report --file, 128 KiB cap (run.ts:413, #323)' },
    readCappedStream: { n: 1, tag: 'argv-granted-external-read', why: 'run report --stdin, capped (run.ts:383)' },
    readFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'declare-artifact --file, digest-verified per #323 (run.ts:504)' },
  },
  'src/commands/second-opinion.ts': {
    readFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'review-artifact read; dev tooling quarantined per spec (second-opinion.ts:78)' },
  },
  'src/lib/agent-config-schema.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 agent front-matter reader' },
  },
  'src/lib/agent-env-fix-prompt.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 agent env fix prompt reader' },
  },
  'src/lib/agent-fanout.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 agent fanout reader' },
  },
  'src/lib/audit.ts': {
    readFileSync: { n: 10, tag: 'v1-legacy', why: 'v1 workspace audit (CWD-rooted)' },
  },
  'src/lib/bounded-read.ts': {
    openSync: { n: 1, tag: 'confined-primitive-owner', why: 'THE capped reader (cap+1 abandonment)' },
  },
  'src/lib/brain/fs.ts': {
    readCappedFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'brain fs put --file, 64 MiB cap (§11-A2 hardening — raw readFileSync → bounded reader)' },
    // the fs get leaf-safe WRITE-open is classified as a mutation (see WRITE_ALLOWLIST).
  },
  'src/lib/brain/import.ts': {
    // NAMED FINDING (r1 blocker 4): unbounded operator-named backup reads. NOT
    // bounded here because a legitimate whole-brain export can exceed any single
    // cap; reported for a file-vs-fix owner decision rather than silently fixed.
    readFileSync: { n: 2, tag: 'argv-granted-unbounded', why: 'brain import: operator-named backup dir (manifest + tables) — unbounded; tracked finding #409' },
  },
  'src/lib/brain/mount.ts': {
    readCappedFileSync: { n: 1, tag: 'argv-granted-external-read', why: 'brain mount source, 64 MiB cap (r1 blocker 4 disclosed hardening — raw readFileSync → bounded reader)' },
  },
  'src/lib/codex-preflight.ts': {
    readFileSync: { n: 2, tag: 'install-surface', why: 'reads ~/.codex config for subscription attestation' },
  },
  'src/lib/create-agent/fixture-loader.ts': {
    readFileSync: { n: 1, tag: 'test-only-fixture', why: 'no src caller (verified) — guided-agent fixtures loaded only by tests' },
  },
  'src/lib/doctor-agent-env-audit.ts': {
    readFileSync: { n: 3, tag: 'v1-legacy', why: 'v1 doctor agent-env audit' },
  },
  'src/lib/doctor-expert-routes.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'v1 doctor expert-route audit' },
  },
  'src/lib/doctor-scheduling-drift.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'v1 doctor scheduling-drift audit' },
  },
  'src/lib/doctor-secrets-audit.ts': {
    readFileSync: { n: 5, tag: 'v1-legacy', why: 'v1 doctor secret-hygiene audit (.env, templates, prompts)' },
  },
  'src/lib/env-merge.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 merged agent env reader' },
  },
  'src/lib/evidence-read.ts': {
    openSync: { n: 1, tag: 'confined-primitive-owner', why: 'THE hardened evidence reader (O_NOFOLLOW+fstat+bound)' },
  },
  'src/lib/fs-utils.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 read helper beside the self-owned symlink probe' },
  },
  'src/lib/hook-install.ts': {
    readFileSync: { n: 1, tag: 'install-surface', why: 'reads host settings.json during hook install' },
  },
  'src/lib/install.ts': {
    readFileSync: { n: 2, tag: 'install-surface', why: 'reads packaged skill sources while installing into host config dirs' },
  },
  'src/lib/migrate/execute.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'migration engine (one-way v1→v2, #361-#363 retire)' },
  },
  'src/lib/migrate/lock.ts': {
    openSync: { n: 1, tag: 'v1-legacy', why: "migration lock read-open ('r') probe" },
  },
  'src/lib/migrate/manifest.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'migration manifest reader' },
  },
  'src/lib/migrate/scan.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'migration scan over the v1 workspace' },
  },
  'src/lib/migrate/wrapper.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'migration wrapper/prompt reader' },
  },
  'src/lib/paths.ts': {
    readFileSync: { n: 2, tag: 'packaged-asset', why: 'package.json version from ROSTER_ROOT' },
  },
  'src/lib/persistence/local/ledger.ts': {
    openSync: { n: 4, tag: 'confined-primitive-owner', why: 'ops ledger read-opens (RO_NOFOLLOW + read probe) — 5 write-opens audited in WRITE_ALLOWLIST' },
    readFileSync: { n: 2, tag: 'confined-primitive-owner', why: 'fd-reads AFTER descriptor verification (never a path)' },
  },
  'src/lib/persistence/migrate-core.ts': {
    readFileSync: { n: 1, tag: 'packaged-asset', why: 'data/ops schema SQL from ROSTER_ROOT' },
  },
  // setup.ts's openSync is a create-only WRITE-open (wx) — audited in WRITE_ALLOWLIST.
  'src/lib/plan-ceilings.ts': {
    readFileSync: { n: 1, tag: 'packaged-asset', why: 'plan-ceilings data from ROSTER_ROOT' },
  },
  'src/lib/project-context.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'legacy project-context (CLAUDE.md) merge reads' },
  },
  'src/lib/scaffold-manifest.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 scaffold baseline manifest reader' },
  },
  'src/lib/scaffold-render.ts': {
    readFileSync: { n: 1, tag: 'packaged-asset', why: 'templates from ROSTER_ROOT' },
  },
  'src/lib/second-opinion/adapters.ts': {
    readFileSync: { n: 2, tag: 'install-surface', why: 'host-CLI config preflight (dev tooling)' },
  },
  'src/lib/second-opinion/claude-preflight.ts': {
    readFileSync: { n: 2, tag: 'install-surface', why: 'host-CLI config preflight (dev tooling)' },
  },
  'src/lib/upgrade.ts': {
    readFileSync: { n: 2, tag: 'v1-legacy', why: 'v1 scaffold upgrade reads (baseline + on-disk)' },
  },
  'src/lib/workspace-io.ts': {
    openSync: { n: 3, tag: 'confined-primitive-owner', why: 'v2 confined read-opens (O_RDONLY[+O_NOFOLLOW]) — 1 write-open audited in WRITE_ALLOWLIST' },
  },
  'src/lib/workspace-probe.ts': {
    readFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 workspace probe' },
  },
};

// T-INV-1W (§11-A2/§12-B2/§13-C1): the classified inventory of RECOGNIZED
// write sites — every mutation the engine can see, tagged and justified.
// Complete over the recognized shape (file header), not over every conceivable
// write syntax.
const WRITE_ALLOWLIST: AuditAllowlist = {
  'src/commands/doctor.ts': {
    chmodSync: { n: 2, tag: 'v1-legacy', why: 'v1 doctor --fix .env/agent-env permission repair (the .env write itself now publishes 0o600 via atomicWriteFile, NB1)' },
    symlinkSync: { n: 1, tag: 'v1-legacy', why: 'v1 doctor --fix hook link' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'v1 doctor --fix hook link replacement' },
  },
  'src/commands/migrate.ts': {
    cpSync: { n: 1, tag: 'v1-legacy', why: 'migration copy (no-dereference, errorOnExist; migrate.ts:181)' },
    mkdirSync: { n: 2, tag: 'v1-legacy', why: 'migration target dirs' },
    renameSync: { n: 1, tag: 'v1-legacy', why: 'migration atomic swap' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'migration tmp cleanup' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'migration report write' },
  },
  'src/lib/brain/export.ts': {
    mkdirSync: { n: 1, tag: 'argv-granted-output', why: 'brain export --out dir (operator-named; export.ts:227)' },
    writeFileSync: { n: 3, tag: 'argv-granted-output', why: 'manifest + tables + dump into the granted --out dir' },
  },
  'src/lib/brain/fs.ts': {
    openSync: { n: 1, tag: 'confined-primitive-owner', why: 'brain fs get output — leaf-safe WRITE-open (O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW|O_NONBLOCK) + fstat regular-file re-proof; §11-A2/§12-B2/r2 blocker 4' },
    // The byte write is writeAllSync's injected writeFn (default `= writeSync`,
    // classified in REFERENCE_ALLOWLIST) — no direct writeSync call remains.
  },
  'src/lib/brain/lesson-materialize.ts': {
    mkdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'dream-phase lock dir create (verified confinement posture)' },
    rmdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'lock release ONLY after lstat dev/ino identity re-proof; empty-dir rmdir (lesson-materialize.ts:275)' },
  },
  'src/lib/codex-install.ts': {
    mkdirSync: { n: 1, tag: 'v1-legacy', why: 'v1 codex schedule spec dir' },
  },
  'src/lib/doctor-agent-env-audit.ts': {
    renameSync: { n: 1, tag: 'v1-legacy', why: 'v1 doctor agent-env fix (atomic swap)' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 doctor agent-env fix' },
  },
  'src/lib/founder-skills/sync.ts': {
    rmSync: { n: 1, tag: 'install-surface', why: 'prune of roster-created skill dirs; realpath-verified, refuses symlinked base/leaf (sync.ts:104-113)' },
  },
  'src/lib/fs-utils.ts': {
    symlinkSync: { n: 1, tag: 'v1-legacy', why: 'self-owned symlink capability probe (created+removed in probeSymlinkSupport)' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'removes the probe link it just created' },
  },
  'src/lib/hook-install.ts': {
    chmodSync: { n: 3, tag: 'install-surface', why: 'hook script exec bits in host config dir' },
    copyFileSync: { n: 2, tag: 'install-surface', why: 'hook script + settings backup into host config dir' },
    mkdirSync: { n: 3, tag: 'install-surface', why: 'host hook dirs' },
    renameSync: { n: 1, tag: 'install-surface', why: 'atomic settings swap' },
    writeFileSync: { n: 1, tag: 'install-surface', why: 'settings tmp write before rename' },
  },
  'src/lib/install.ts': {
    copy: { n: 2, tag: 'install-surface', why: 'fs-extra copy of packaged skills/agents into host config dirs (install.ts:179)' },
    ensureDir: { n: 2, tag: 'install-surface', why: 'host skills/agents target dirs (install.ts:268)' },
    rm: { n: 1, tag: 'install-surface', why: 'replace-on-install of a previous skill dir (install.ts:163)' },
    writeFileSync: { n: 2, tag: 'install-surface', why: 'normalized SKILL.md + agent file writes (install.ts:146,:200)' },
  },
  'src/lib/migrate/execute.ts': {
    chmodSync: { n: 2, tag: 'v1-legacy', why: 'migration script perm restore' },
    copyFileSync: { n: 2, tag: 'v1-legacy', why: 'migration file copies' },
    mkdirSync: { n: 4, tag: 'v1-legacy', why: 'migration target dirs' },
    renameSync: { n: 1, tag: 'v1-legacy', why: 'migration atomic swap' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'migration tmp cleanup' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'migration write' },
  },
  'src/lib/migrate/lock.ts': {
    mkdirSync: { n: 1, tag: 'v1-legacy', why: 'migration lock dir' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'migration lock release' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'migration lock owner record' },
  },
  'src/lib/migrate/manifest.ts': {
    mkdirSync: { n: 1, tag: 'v1-legacy', why: 'migration manifest dir' },
    renameSync: { n: 1, tag: 'v1-legacy', why: 'manifest atomic swap' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'manifest tmp cleanup' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'manifest tmp write' },
  },
  'src/lib/pending-apply.ts': {
    mkdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'approve target dir after re-confinement' },
    renameSync: { n: 1, tag: 'confined-primitive-owner', why: 'approve rename after re-confinement (pending-apply.ts)' },
    unlinkSync: { n: 1, tag: 'confined-primitive-owner', why: 'reject unlink after re-confinement' },
  },
  'src/lib/persistence/local/ledger.ts': {
    openSync: { n: 5, tag: 'confined-primitive-owner', why: 'ops ledger write-opens (wx create-only + O_APPEND|O_CREAT segment append) — O_NOFOLLOW/O_EXCL discipline' },
    chmodSync: { n: 3, tag: 'confined-primitive-owner', why: 'owned-dir/file mode repair inside confinedLedgerDir' },
    fchmodSync: { n: 1, tag: 'confined-primitive-owner', why: 'fd-scoped mode on an owned descriptor' },
    ftruncateSync: { n: 1, tag: 'confined-primitive-owner', why: 'ledger recovery truncate on a verified fd (ledger.ts:1241)' },
    linkSync: { n: 1, tag: 'confined-primitive-owner', why: 'create-once publication (link(2) → O_EXCL → refuse)' },
    mkdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'ensureOwnedDir component create' },
    renameSync: { n: 2, tag: 'confined-primitive-owner', why: 'sidecar atomic swaps inside the confined tree' },
    unlinkSync: { n: 8, tag: 'confined-primitive-owner', why: 'lock/tmp/blob cleanup inside the confined tree' },
    writeSync: { n: 1, tag: 'confined-primitive-owner', why: 'fd write on an owned descriptor' },
  },
  'src/lib/persistence/setup-journal.ts': {
    unlinkSync: { n: 1, tag: 'confined-primitive-owner', why: 'journal removal at completed setup' },
  },
  'src/lib/persistence/setup.ts': {
    openSync: { n: 1, tag: 'confined-primitive-owner', why: 'setup journal create-only WRITE-open (wx)' },
    mkdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'ops tree create under ensureOwnedDir discipline' },
    unlinkSync: { n: 2, tag: 'confined-primitive-owner', why: 'journal/tmp cleanup' },
    writeSync: { n: 1, tag: 'confined-primitive-owner', why: 'journal fd write' },
  },
  'src/lib/project-context.ts': {
    symlinkSync: { n: 3, tag: 'v1-legacy', why: 'legacy CLAUDE.md/AGENTS.md link installs (project-context.ts:200-234)' },
    unlinkSync: { n: 2, tag: 'v1-legacy', why: 'legacy link replacement' },
    writeFileSync: { n: 4, tag: 'v1-legacy', why: 'legacy project context files (project-context.ts:262-286)' },
  },
  'src/lib/scaffold-manifest.ts': {
    mkdirSync: { n: 1, tag: 'v1-legacy', why: 'v1 scaffold baseline .roster dir' },
    renameSync: { n: 1, tag: 'v1-legacy', why: 'baseline atomic swap' },
    unlinkSync: { n: 1, tag: 'v1-legacy', why: 'baseline tmp cleanup' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'baseline tmp write' },
  },
  'src/lib/schedule-yaml.ts': {
    chmodSync: { n: 1, tag: 'confined-primitive-owner', why: 'atomicWriteFile: exact tmp mode BEFORE the rename (NB1 — no looser-mode publish window)' },
    mkdirSync: { n: 1, tag: 'confined-primitive-owner', why: 'atomicWriteFile parent create (confined caller contract)' },
    renameSync: { n: 1, tag: 'confined-primitive-owner', why: 'atomicWriteFile swap' },
    unlinkSync: { n: 1, tag: 'confined-primitive-owner', why: 'atomicWriteFile tmp cleanup' },
    writeFileSync: { n: 1, tag: 'confined-primitive-owner', why: 'atomicWriteFile tmp write — THE confined atomic writer' },
  },
  'src/lib/upgrade.ts': {
    mkdirSync: { n: 1, tag: 'v1-legacy', why: 'v1 scaffold upgrade target dirs (upgrade.ts:295)' },
    writeFileSync: { n: 1, tag: 'v1-legacy', why: 'v1 scaffold upgrade file write (upgrade.ts:296)' },
  },
  'src/lib/workspace-io.ts': {
    openSync: { n: 1, tag: 'confined-primitive-owner', why: 'v2 confined WRITE-open (O_CREAT|O_WRONLY) for the atomic temporary' },
    fchmodSync: { n: 1, tag: 'confined-primitive-owner', why: 'fd-scoped mode on an owned descriptor' },
    linkSync: { n: 4, tag: 'confined-primitive-owner', why: 'create-once publication chain' },
    mkdirSync: { n: 2, tag: 'confined-primitive-owner', why: 'anchored component create' },
    renameSync: { n: 3, tag: 'confined-primitive-owner', why: 'anchored atomic swaps' },
    rmdirSync: { n: 3, tag: 'confined-primitive-owner', why: 'anchored empty-dir removal' },
    unlinkSync: { n: 10, tag: 'confined-primitive-owner', why: 'anchored tmp/lock cleanup' },
    writeSync: { n: 1, tag: 'confined-primitive-owner', why: 'fd write on an owned descriptor — THE v2 write boundary' },
  },
};

const SCOPE_NOTE =
  'SCOPE: this audit covers filesystem access in the RECOGNIZED SHAPE only '
  + '(single-quoted static fs imports consumed by direct calls / direct member calls / the '
  + 'sanctioned fs-extra destructure). It is fail-closed within that shape and blind outside it — '
  + 'see the KNOWN UNRECOGNIZED CLASSES a-g in this file\'s header. A pass here is NOT a proof that '
  + 'src/** contains no other filesystem access.';

test('T-INV-1 — every RECOGNIZED file-READ site in src/** matches the classified allowlist (acceptance 1)', () => {
  const { occurrences, unclassified } = scanSourceFsUsage();
  assert.deepEqual(
    unclassified,
    [],
    `fs identifiers outside every classification family:\n${unclassified.join('\n')}\n\n${SCOPE_NOTE}`,
  );
  const problems = diffAgainstAllowlist(occurrences.filter((o) => o.kind === 'read'), READ_ALLOWLIST);
  assert.deepEqual(problems, [], `read-audit drift:\n${problems.join('\n')}\n\n${SCOPE_NOTE}`);
});

test('T-INV-1W — every RECOGNIZED file-WRITE site in src/** matches the classified allowlist (acceptance 1, §13-C1)', () => {
  const { occurrences } = scanSourceFsUsage();
  const problems = diffAgainstAllowlist(occurrences.filter((o) => o.kind === 'mutation'), WRITE_ALLOWLIST);
  assert.deepEqual(problems, [], `write-audit drift:\n${problems.join('\n')}\n\n${SCOPE_NOTE}`);
});

// r1 blocker 4 / r2 blocker 3 — the discovery scan reads fs usage through a
// single-quoted static-import regex and direct call syntax. An ENUMERATED list
// of syntaxes that would move access out of that shape is forbidden here —
// double-quoted imports, `require()`, dynamic `import()`, namespace bracket
// access, RE-EXPORTS, or destructuring an fs namespace outside the sanctioned
// fs-extra default pattern. Each rule below has a planted positive control in
// T-INV-1P, and a match fails loudly so the inventory is re-hardened before it
// can hide a write.
// THIS LIST IS ENUMERATED, NOT EXHAUSTIVE: it forbids the escape syntaxes the
// five review rounds identified, not every syntax a hostile author could
// invent. The residual classes are listed a-g in this file's header, and the
// rules below carry the very limitations named there (regex identifier
// patterns, comment/string blanking) — so a clean run means "none of the
// enumerated escapes is present", never "no escape is present".
// (Aliasing `const w = writeFileSync` is caught by the scan's own reference
// audit — countReferences vs REFERENCE_ALLOWLIST — proven by T-INV-1P.)
// r4: `$` is a legal identifier character but NOT a regex word character, so
// `\b`-based guards silently fail on $-named bindings. These helpers build
// identifier-boundary patterns that treat [A-Za-z0-9_$] as the word class and
// escape `$` in the identifier itself.
function escapeIdent(id: string): string {
  return id.replace(/[.$]/gu, '\\$&');
}

function identPattern(id: string): string {
  return `(?<![A-Za-z0-9_$])${escapeIdent(id)}(?![A-Za-z0-9_$])`;
}

function findUnscannedSyntax(rootDir: string, labelRoot: string = rootDir): string[] {
  const problems: string[] = [];
  const fsModulePattern = 'node:fs(?:/promises)?|fs(?:/promises)?|fs-extra';
  for (const abs of listSourceFiles(rootDir)) {
    const file = relative(labelRoot, abs);
    const text = readFileSync(abs, 'utf8');
    // Double-quoted static import of an fs module (the scan only reads single).
    if (new RegExp(`\\bfrom\\s+"(?:${fsModulePattern})"`, 'u').test(text)) {
      problems.push(`${file}: double-quoted fs import — the scan only parses single-quoted imports`);
    }
    // CommonJS require of an fs module.
    if (new RegExp(`\\brequire\\s*\\(\\s*['"](?:${fsModulePattern})['"]`, 'u').test(text)) {
      problems.push(`${file}: require() of an fs module — not statically classified`);
    }
    // Dynamic import of an fs module.
    if (new RegExp(`\\bimport\\s*\\(\\s*['"](?:${fsModulePattern})['"]`, 'u').test(text)) {
      problems.push(`${file}: dynamic import() of an fs module — not statically classified`);
    }
    // Re-export of an fs module's surface (named, star, or `* as ns` — r3
    // blocker 1c): a consumer would reach fs through THIS module, invisible to
    // the per-file import scan.
    if (new RegExp(`\\bexport\\s+(?:\\*(?:\\s+as\\s+\\w+)?|\\{[^}]*\\})\\s*from\\s*['"](?:${fsModulePattern})['"]`, 'u').test(text)) {
      problems.push(`${file}: re-export from an fs module — not statically classified`);
    }
    // Namespace bindings, keyed by what each binding RESOLVES to (r3 blocker
    // 1d): the module specifier and import form travel with the local name, so
    // an exemption can never be bought by picking a name (`import * as fsExtra
    // from 'node:fs'` is NOT the sanctioned fs-extra default pattern). r4:
    // binding names may contain `$`, member access may be optional-chained
    // (`fs?.writeFileSync`), and a BARE reference of the namespace binding (a
    // whole-namespace alias like `const g = fs`) is itself unscanned syntax.
    const nsBindings = new Map<string, { module: string; form: 'star' | 'default' }>();
    const importRanges: [number, number][] = [];
    const nsRe = new RegExp(`import\\s+(?:\\*\\s+as\\s+([\\w$]+)|([\\w$]+))\\s+from\\s+['"](${fsModulePattern})['"]`, 'gu');
    let nm: RegExpExecArray | null;
    while ((nm = nsRe.exec(text)) !== null) {
      nsBindings.set((nm[1] ?? nm[2])!, { module: nm[3]!, form: nm[1] !== undefined ? 'star' : 'default' });
      importRanges.push([nm.index, nm.index + nm[0].length]);
    }
    // References are judged over CODE positions only (comments/strings blanked)
    // so prose about `fs.writeFileSync` cannot false-positive.
    const code = blankNonCode(text);
    for (const [ns, binding] of nsBindings) {
      const guarded = identPattern(ns);
      // Bracket access, incl. optional-chained: fs['rmSync'] / fs?.['rmSync'].
      if (new RegExp(`${guarded}\\s*(?:\\?\\.)?\\s*\\[`, 'u').test(code)) {
        problems.push(`${file}: bracket access ${ns}[...] on an fs namespace — not statically classified`);
      }
      // Namespace-MEMBER alias (r3 blocker 1b / r4 optional chains): a member
      // access NOT immediately called escapes the member-call counter.
      const memberRe = new RegExp(`${guarded}\\s*(\\?\\.|\\.)\\s*([\\w$]+)`, 'gu');
      let mem: RegExpExecArray | null;
      while ((mem = memberRe.exec(code)) !== null) {
        const after = code.slice(mem.index + mem[0].length);
        if (mem[1] === '.' && /^\s*\(/u.test(after)) continue; // a direct member call — counted by the scan
        problems.push(`${file}: non-call member reference ${ns}${mem[1]}${mem[2]} on an fs namespace — an alias escape`);
      }
      // Destructuring an fs namespace binding. The ONE sanctioned pattern is a
      // single destructure of the DEFAULT import of 'fs-extra' (the scanner
      // classifies its names) — judged by the RESOLVED module + form, never by
      // the binding's name.
      const destructureRe = new RegExp(`(?:const|let|var)\\s*\\{[^}]*\\}\\s*=\\s*${guarded}`, 'gu');
      const destructures = [...code.matchAll(destructureRe)];
      const sanctionedCount = binding.module === 'fs-extra' && binding.form === 'default' ? 1 : 0;
      if (destructures.length > sanctionedCount) {
        problems.push(`${file}: destructuring the fs namespace '${ns}' (resolves to '${binding.module}') — not statically classified`);
      }
      const destructureRanges = destructures.map((d) => [d.index, d.index + d[0].length] as [number, number]);
      // Whole-namespace alias (r4): any BARE reference of the binding outside
      // the import statement, member/bracket accesses, and destructure sites —
      // `const g = fs;` hands the entire module to an unauditable name.
      const bareRe = new RegExp(guarded, 'gu');
      let bare: RegExpExecArray | null;
      while ((bare = bareRe.exec(code)) !== null) {
        const idx = bare.index;
        if (importRanges.some(([a, b]) => idx >= a && idx < b)) continue;
        if (destructureRanges.some(([a, b]) => idx >= a && idx < b)) continue;
        const after = code.slice(idx + ns.length);
        if (/^\s*(\?\.|\.|\[)/u.test(after)) continue; // member/bracket — governed above
        problems.push(`${file}: whole-namespace alias/reference of '${ns}' — hands the entire fs module to an unauditable binding`);
      }
    }
  }
  return problems;
}

test('T-INV-1S — no src fs access uses one of the ENUMERATED forbidden syntaxes (acceptance 1)', () => {
  const problems = findUnscannedSyntax(join(ROOT, 'src'), ROOT);
  assert.deepEqual(
    problems,
    [],
    `forbidden (enumerated) fs-access syntax in src/**:\n${problems.join('\n')}\n\n${SCOPE_NOTE}`,
  );
});

// r2 blocker 3 — PLANTED POSITIVE CONTROLS: every ENUMERATED forbidden syntax
// and every recognized-shape scan rule is proven LIVE against tmp fixtures
// (never checked in). A rule without a planted control is an assumption; these
// are the proofs (20 planted syntaxes as of r6). They prove the rules FIRE —
// they do not, and cannot, prove the rule set is complete (header classes a-g).
test('T-INV-1P — planted fixtures prove every enumerated audit rule actually fires (20 syntaxes, acceptance 1)', () => {
  const plant = mkdtempSync(join(tmpdir(), 'roster-364-audit-probe-'));
  try {
    const cases: readonly { name: string; source: string; expect: RegExp; via: 'syntax' | 'scan' }[] = [
      {
        name: 'double-quoted-import.ts',
        source: 'import { writeFileSync } from "node:fs";\nwriteFileSync("x", "y");\n',
        expect: /double-quoted fs import/u,
        via: 'syntax',
      },
      {
        name: 'require-fs.ts',
        source: "const fs2 = require('node:fs');\nfs2.writeFileSync('x', 'y');\n",
        expect: /require\(\) of an fs module/u,
        via: 'syntax',
      },
      {
        name: 'dynamic-import.ts',
        source: "const fs3 = await import('node:fs');\nfs3.writeFileSync('x', 'y');\n",
        expect: /dynamic import\(\) of an fs module/u,
        via: 'syntax',
      },
      {
        name: 're-export.ts',
        source: "export { rmSync } from 'node:fs';\n",
        expect: /re-export from an fs module/u,
        via: 'syntax',
      },
      {
        name: 'bracket-access.ts',
        source: "import * as fs4 from 'node:fs';\nfs4['rmSync']('x');\n",
        expect: /bracket access fs4/u,
        via: 'syntax',
      },
      {
        name: 'namespace-destructure.ts',
        source: "import * as fs5 from 'node:fs';\nconst { rmSync } = fs5;\nrmSync('x');\n",
        expect: /destructuring the fs namespace 'fs5'/u,
        via: 'syntax',
      },
      {
        name: 'alias.ts',
        source: "import { writeFileSync } from 'node:fs';\nconst w = writeFileSync;\nw('x', 'y');\n",
        expect: /writeFileSync has 1 non-call reference/u,
        via: 'scan',
      },
      {
        name: 'dead-import.ts',
        source: "import { unlinkSync } from 'node:fs';\nexport const nothing = 1;\n",
        expect: /imported unlinkSync has zero calls and zero references/u,
        via: 'scan',
      },
      {
        name: 'unresolved-flags.ts',
        source: "import { openSync } from 'node:fs';\nimport { FLAGS } from './elsewhere.ts';\nopenSync('x', FLAGS);\n",
        expect: /openSync has 1 open call\(s\) with UNRESOLVED flags/u,
        via: 'scan',
      },
      // r3 blocker 1a: a MIXED expression is unknown even beside O_RDONLY.
      {
        name: 'mixed-unresolved-flags.ts',
        source: "import { openSync, constants } from 'node:fs';\nimport { EXTRA } from './elsewhere.ts';\nopenSync('x', constants.O_RDONLY | EXTRA);\n",
        expect: /openSync has 1 open call\(s\) with UNRESOLVED flags/u,
        via: 'scan',
      },
      // r3 blocker 1b: a namespace-MEMBER alias escapes the member-call counter.
      {
        name: 'member-alias.ts',
        source: "import * as fs6 from 'node:fs';\nconst w = fs6.writeFileSync;\nw('x', 'y');\n",
        expect: /non-call member reference fs6\.writeFileSync/u,
        via: 'syntax',
      },
      // r3 blocker 1c: a namespace re-export re-surfaces the whole module.
      {
        name: 'star-as-re-export.ts',
        source: "export * as fs7 from 'node:fs';\n",
        expect: /re-export from an fs module/u,
        via: 'syntax',
      },
      // r3 blocker 1d: the destructure exemption keys on what the binding
      // RESOLVES to — naming a node:fs namespace `fsExtra` buys nothing.
      {
        name: 'name-spoofed-destructure.ts',
        source: "import * as fsExtra from 'node:fs';\nconst { writeFileSync } = fsExtra;\nwriteFileSync('x', 'y');\n",
        expect: /destructuring the fs namespace 'fsExtra' \(resolves to 'node:fs'\)/u,
        via: 'syntax',
      },
      // r4: a decimal numeric flag is an audit failure, never a read — 42 & 3
      // is O_RDWR-capable and no arithmetic is blessed.
      {
        name: 'decimal-flag.ts',
        source: "import { openSync, constants } from 'node:fs';\nopenSync('x', constants.O_RDONLY | 42);\n",
        expect: /openSync has 1 open call\(s\) with UNRESOLVED flags/u,
        via: 'scan',
      },
      // r4: a hex numeric flag fails DETERMINISTICALLY (not by regex accident).
      {
        name: 'hex-flag.ts',
        source: "import { openSync, constants } from 'node:fs';\nopenSync('x', constants.O_WRONLY | 0x200);\n",
        expect: /openSync has 1 open call\(s\) with UNRESOLVED flags/u,
        via: 'scan',
      },
      // r4: $-named namespace bindings are inside the enforcement.
      {
        name: 'dollar-binding.ts',
        source: "import * as $fs from 'node:fs';\nconst { rmSync } = $fs;\nrmSync('x');\n",
        expect: /destructuring the fs namespace '\$fs' \(resolves to 'node:fs'\)/u,
        via: 'syntax',
      },
      // r4: optional-chained member aliases are inside the enforcement.
      {
        name: 'optional-chain-alias.ts',
        source: "import * as fs8 from 'node:fs';\nconst w = fs8?.writeFileSync;\nw('x', 'y');\n",
        expect: /non-call member reference fs8\?\.writeFileSync/u,
        via: 'syntax',
      },
      // r4: a whole-namespace alias hands the module to an unauditable name.
      {
        name: 'whole-namespace-alias.ts',
        source: "import * as fs9 from 'node:fs';\nconst g = fs9;\ng.writeFileSync('x', 'y');\n",
        expect: /whole-namespace alias\/reference of 'fs9'/u,
        via: 'syntax',
      },
      // r6 blocker 2: a dead NAMESPACE import (the named-import dead-import
      // rule's blind spot) — no member call, no forbidden syntax, previously
      // silent. It is the first half of an aliasing escape, so it fails.
      {
        name: 'dead-namespace-import.ts',
        source: "import * as fsProbe from 'node:fs';\nexport const nothing = 1;\n",
        expect: /fs namespace import 'fsProbe' \(from 'node:fs'\) has zero member calls/u,
        via: 'scan',
      },
      // r6 blocker 2: the same rule for a DEFAULT binding, and proof the
      // exemption is keyed on the sanctioned destructure — not on the module.
      {
        name: 'dead-default-import.ts',
        source: "import fsx from 'fs-extra';\nexport const nothing = 1;\n",
        expect: /fs default import 'fsx' \(from 'fs-extra'\) has zero member calls/u,
        via: 'scan',
      },
    ];
    for (const probe of cases) {
      const dir = join(plant, probe.name.replace('.ts', ''));
      mkdirSync(dir);
      writeFileSync(join(dir, probe.name), probe.source);
      const findings = probe.via === 'syntax'
        ? findUnscannedSyntax(dir)
        : scanSourceFsUsage(dir).unclassified;
      assert.ok(
        findings.some((f) => probe.expect.test(f)),
        `planted '${probe.name}' must be caught (${probe.via}); findings: ${JSON.stringify(findings)}\n\n${SCOPE_NOTE}`,
      );
    }
  } finally {
    rmSync(plant, { recursive: true, force: true });
  }
});

// T-INV-3 (§3.3): the global negative — no RLS, no tenancy, no per-scope or
// per-agent credential model, one runtime-role producer. Extends
// test/brain-source-schema.test.ts:143/:157 (011 only) to EVERY migration and
// EVERY role-creation site.
function listFilesRecursive(dir: string, ext: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) listFilesRecursive(p, ext, acc);
    else if (entry.endsWith(ext)) acc.push(p);
  }
  return acc;
}

test('T-INV-3 — no RLS/tenancy/per-scope-credential surface across ALL migrations and role sites (acceptance 3/4)', () => {
  const sqlFiles = [
    ...listFilesRecursive(join(ROOT, 'data', 'brain', 'schema'), '.sql'),
    ...listFilesRecursive(join(ROOT, 'data', 'ops', 'schema'), '.sql'),
  ];
  assert.ok(sqlFiles.length >= 15, `expected the full migration surface, found ${sqlFiles.length} files`);
  for (const file of sqlFiles) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(ROOT, file);
    assert.doesNotMatch(text, /CREATE\s+POLICY/i, `${rel}: migrations must not create policies`);
    assert.doesNotMatch(text, /ROW\s+LEVEL\s+SECURITY/i, `${rel}: migrations must not enable/force RLS`);
    assert.doesNotMatch(text, /CREATE\s+ROLE/i, `${rel}: migrations must not create roles (roles.ts owns role lifecycle)`);
  }

  // Executed CREATE ROLE sites: exactly the two in src/lib/brain/roles.ts
  // (ensureWorkspaceRuntimeRole; ensureRuntimeRole — TEST-FIXTURE-ONLY, pinned
  // by test/static-boundaries.test.ts:331). The persistence/postgres occurrence
  // is a rendered OPERATOR HINT, never executed.
  const roleSites: Record<string, { code: number; comment: number }> = {};
  for (const abs of listSourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, abs);
    for (const line of readFileSync(abs, 'utf8').split('\n')) {
      if (!line.includes('CREATE ROLE')) continue;
      const bucket = (roleSites[rel] ??= { code: 0, comment: 0 });
      if (/^\s*(\/\/|--|\*)/.test(line)) bucket.comment += 1;
      else bucket.code += 1;
    }
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(roleSites).map(([f, b]) => [f, b.code])),
    {
      'src/lib/brain/roles.ts': 2,
      'src/lib/persistence/postgres/roles.ts': 1,
    },
    'a new CREATE ROLE site is a new credential surface — classify it deliberately',
  );
  const pgRolesText = readFileSync(join(ROOT, 'src/lib/persistence/postgres/roles.ts'), 'utf8');
  const hintLine = pgRolesText.split('\n').find((l) => l.includes('CREATE ROLE'))!;
  assert.ok(
    hintLine.trimStart().startsWith('return') && hintLine.includes('<choose-a-password>'),
    'the ops CREATE ROLE occurrence must stay a rendered operator hint (placeholder password, returned not queried)',
  );
  assert.ok(!hintLine.includes('query('), 'the hint line must not execute SQL');

  // One runtime-role name producer, keyed by WORKSPACE only — no per-scope,
  // per-agent, or per-binding derivation exists anywhere in src.
  const rolesText = readFileSync(join(ROOT, 'src/lib/brain/roles.ts'), 'utf8');
  assert.match(
    rolesText,
    /export function deriveWorkspaceRuntimeRoleName\(workspaceId: string, roleBase: string = RUNTIME_ROLE\): string/,
    'deriveWorkspaceRuntimeRoleName takes workspaceId+roleBase ONLY (no function/agent/scope parameter)',
  );
  let domainSepCount = 0;
  for (const abs of listSourceFiles(join(ROOT, 'src'))) {
    const text = readFileSync(abs, 'utf8');
    const re = /roster\.brain\.runtime-role\.v1/g;
    while (re.exec(text) !== null) domainSepCount += 1;
  }
  assert.equal(domainSepCount, 1, 'exactly ONE runtime-role derivation domain separator in src/**');
  for (const abs of listSourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, abs);
    const text = readFileSync(abs, 'utf8');
    assert.ok(!/CREATE\s+POLICY/i.test(text), `${rel}: no policy DDL anywhere in src`);
    assert.ok(!/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(text), `${rel}: no RLS DDL anywhere in src`);
  }
});

// ---------------------------------------------------------------------------
// Behavioral seals: T-INV-2 (grant exactness) and T-INV-5 (v2 default-read
// symlink refusal at the CLI wiring level).

const posixOnly = process.platform === 'win32' ? 'POSIX only (symlinks/FIFOs)' : false;
const BIN = join(ROOT, 'src', 'bin', 'roster.ts');

function runCli(cwd: string, args: readonly string[], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', BIN, ...args],
    {
      cwd,
      encoding: 'utf8' as const,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'] as const,
      timeout: 30_000,
    },
  );
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function scaffoldV2Workspace(root: string): void {
  for (const args of [
    ['init', 'boundary-ws', '--silent'],
    ['scaffold', 'function', 'gtm', '--purpose', 'Grow demand.', '--json'],
    ['scaffold', 'agent', 'social-manager', '--scope', 'function:gtm', '--purpose', 'Find conversations.', '--json'],
  ]) {
    const r = runCli(root, args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stdout}\n${r.stderr}`);
  }
}

test('T-INV-2 — the argv grant is exact: refuses non-files, reads exactly the named path, never re-roots (acceptance 1)', () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-grant-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    let r = runCli(ws, ['ops', 'setup', '--backend', 'local', '--name', 'grant-exactness', '--json']);
    assert.equal(r.status, 0, r.stderr);

    // (a) a directory at the granted path is refused, not walked.
    r = runCli(ws, ['run', 'report', '--run', 'r-grant-a', '--file', '.', '--json']);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /cannot read report file/u);

    // (b) the grant is the exact resolved operator path — OUTSIDE the workspace,
    // reached through a `..` segment; the confined default would refuse this,
    // the granted site must read precisely the named file and no sibling.
    writeFileSync(join(base, 'named-payload.txt'), 'named-payload-364\n');
    writeFileSync(join(base, 'sibling-payload.txt'), 'sibling-payload-364\n');
    r = runCli(ws, ['run', 'report', '--run', 'r-grant-b', '--file', '../named-payload.txt', '--json']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const show = runCli(ws, ['run', 'show', 'r-grant-b', '--json']);
    assert.equal(show.status, 0, show.stderr);
    const composed = JSON.parse(show.stdout) as { run: { report: { data: string } } };
    assert.equal(composed.run.report.data, 'named-payload-364\n', 'exactly the named bytes');
    assert.ok(!show.stdout.includes('sibling-payload-364'), 'no sibling read through the grant');

    // …and the same file via an absolute path carrying a `..` segment resolves
    // to the SAME file — no workspace re-rooting of a granted path.
    r = runCli(ws, ['run', 'report', '--run', 'r-grant-c', '--file', join(ws, '..', 'named-payload.txt'), '--json']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T-INV-2d — a granted FIFO with a controlled over-cap producer abandons at cap+1, never buffers unbounded input (§11-A8)', { skip: posixOnly }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-fifo-'));
  try {
    const fifo = join(base, 'report.fifo');
    const mk = spawnSync('mkfifo', [fifo]);
    assert.equal(mk.status, 0, 'mkfifo must succeed on POSIX');
    const cap = MAX_REPORT_BYTES;
    // Controlled producer: strictly more than cap+1 bytes, started before the
    // blocking open so the two rendezvous. §11-A8 records the open-blocking
    // exposure on an UNFED fifo as an accepted residual of the grant model —
    // this test proves only the bounded-allocation half.
    const producer = spawn('sh', ['-c', `head -c ${cap * 2} /dev/zero > '${fifo}'`], { stdio: 'ignore' });
    try {
      const read = readCappedFileSync(fifo, cap);
      assert.equal(read.state, 'over-cap', 'the read must classify the stream as over-cap');
      assert.equal((read as { state: 'over-cap'; size: number | null }).size, null, 'a streamed over-cap has no trustworthy size');
    } finally {
      producer.kill('SIGKILL');
      await new Promise((resolveExit) => producer.once('exit', resolveExit));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T-INV-2c — the workspace-confined read and the granted read are distinct contracts on purpose (DB-gated per §11-A4)', { ...dbOpts, timeout: 180_000 }, async () => {
  const { createEvidenceFixture } = await import('./support/brain-evidence-fixture.ts');
  const fixture = await createEvidenceFixture('boundary-grant-ws');
  const base = mkdtempSync(join(tmpdir(), 'roster-364-grantc-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    writeFileSync(
      join(ws, 'roster.yaml'),
      [
        'schema_version: 2',
        'workspace_id: boundary-grant-ws',
        'brain:',
        '  secrets_path: /boundary-grant-ws',
        '  storage:',
        '    bucket: boundary-grant-ws',
        '    region: eu-central-1',
        'functions: {}',
        'hosts:',
        '  codex: enabled',
        'tool_uses: []',
        '',
      ].join('\n'),
    );
    const payload = JSON.stringify({
      run_id: 'r-364-grant',
      agent: 'gtm/social-manager',
      started_at: '2026-08-12T00:00:00Z',
      ended_at: '2026-08-12T00:01:00Z',
      outcome: 'success',
      request_summary: 'grant exactness proof',
    });
    writeFileSync(join(base, 'outside-payload.json'), payload);
    const env = { ROSTER_BRAIN_URL: fixture.runtimeUrl };

    // Workspace-confined site: refuses to read outside the workspace even
    // though the SAME operator argv names the path (pool opens first — the
    // refusal is the READ boundary, not connectivity).
    const record = runCli(ws, ['brain', 'record', 'run', '--file', '../outside-payload.json', '--json'], env);
    assert.equal(record.status, 1, `expected confinement refusal:\n${record.stdout}\n${record.stderr}`);
    assert.match(record.stdout + record.stderr, /outside|confin|workspace/iu, 'refusal names the boundary');
    const recorded = await fixture.runtime.query(`SELECT count(*)::int AS n FROM brain_evidence.completed_runs`);
    assert.equal(recorded.rows[0]!.n, 0, 'nothing recorded through a refused read');

    // Granted site: the SAME file by absolute path is read exactly.
    let r = runCli(ws, ['ops', 'setup', '--backend', 'local', '--name', 'grant-c', '--json']);
    assert.equal(r.status, 0, r.stderr);
    r = runCli(ws, ['run', 'report', '--run', 'r-grant-pair', '--file', join(base, 'outside-payload.json'), '--json']);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
    await fixture.close();
  }
});

test('T-INV-5 — v2 default reads refuse an in-workspace symlinked component end-to-end (acceptance 1)', { skip: posixOnly, timeout: 120_000 }, () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-symlink-'));
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    scaffoldV2Workspace(ws);

    // Control: the clean workspace validates and yields a bundle.
    let r = runCli(ws, ['validate', '--json']);
    assert.equal(r.status, 0, `clean validate: ${r.stdout}\n${r.stderr}`);
    r = runCli(ws, ['context', 'gtm/social-manager', '--query', 'task', '--json']);
    assert.equal(r.status, 0, `clean context: ${r.stdout}\n${r.stderr}`);

    // (i) a symlinked directory COMPONENT (functions -> functions-real): every
    // default read refuses with SYMLINK_COMPONENT; context yields NO bundle.
    renameSync(join(ws, 'functions'), join(ws, 'functions-real'));
    symlinkSync('functions-real', join(ws, 'functions'));
    r = runCli(ws, ['validate', '--json']);
    assert.equal(r.status, 1, `symlinked functions must fail validate: ${r.stdout}`);
    assert.match(r.stdout, /SYMLINK_COMPONENT/u);
    r = runCli(ws, ['context', 'gtm/social-manager', '--query', 'task', '--json']);
    assert.equal(r.status, 1);
    const refusal = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal(refusal['code'], 'SYMLINK_COMPONENT');
    assert.ok(!('bundle' in refusal), 'no partial bundle through a refused read');
    unlinkSync(join(ws, 'functions'));
    renameSync(join(ws, 'functions-real'), join(ws, 'functions'));

    // (ii) the workspace MARKER itself as a symlink: refused as an unsafe
    // marker, never read through.
    renameSync(join(ws, 'roster.yaml'), join(ws, 'roster-real.yaml'));
    symlinkSync('roster-real.yaml', join(ws, 'roster.yaml'));
    r = runCli(ws, ['validate', '--json']);
    assert.equal(r.status, 1, `symlinked roster.yaml must fail validate: ${r.stdout}`);
    assert.match(r.stdout, /UNSAFE_WORKSPACE_MARKER/u);
    r = runCli(ws, ['context', 'gtm/social-manager', '--query', 'task', '--json']);
    assert.equal(r.status, 1, 'context must refuse a symlinked marker');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
