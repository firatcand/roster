import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createBrainPool, withBrainClient } from '../src/lib/brain/connect.ts';
import { loadMigrations, runMigrations, schemaDir } from '../src/lib/brain/migrate.ts';
import { ensureRuntimeRole } from '../src/lib/brain/roles.ts';
import { saveEntity } from '../src/lib/brain/save.ts';
import { appendEvent } from '../src/lib/brain/event.ts';
import { mergeEntities } from '../src/lib/brain/merge.ts';
import { isRosterError } from '../src/lib/errors.ts';
import { HAS_DB, createFreshDb, runtimeClient, type FreshDb } from './brain-helpers.ts';
import {
  mintStructuredRecordVersion,
  mintWorkspaceFileVersion,
  unknownSourceVersionId,
} from './support/structured-record-fixture.ts';

const opts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set', timeout: 180_000 };

const CITED_TABLES = ['entities', 'facts', 'events', 'entity_merges'] as const;

const BROKERS = [
  'brain.require_structured_record_citation()',
  'brain.save_entity_cited(text, text, text, jsonb, text, numeric, text, text)',
  'brain.append_event_cited(bigint, text, jsonb, text, text)',
  'brain.merge_entities_cited(bigint, bigint, text, text)',
] as const;

type Setup = {
  fresh: FreshDb;
  admin: pg.Client;
  runtime: pg.Client;
  cite: string;
  teardown: () => Promise<void>;
};

async function provision(): Promise<Setup> {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  let password: string;
  try {
    await runMigrations(pool);
    const role = await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    password = role.password!;
  } catch (error) {
    await pool.end();
    await fresh.drop();
    throw error;
  } finally {
    await pool.end();
  }
  const admin = new pg.Client({ connectionString: fresh.url });
  await admin.connect();
  const cite = await mintStructuredRecordVersion(fresh.url);
  const runtime = await runtimeClient(fresh.url, password, fresh.role);
  return {
    fresh,
    admin,
    runtime,
    cite,
    teardown: async () => {
      await runtime.end();
      await admin.end();
      await fresh.drop();
    },
  };
}

function sqlState(error: unknown): string {
  return String((error as { code?: unknown }).code ?? '');
}

async function stateOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('expected the operation to be refused');
}

// The citation fixture must mint state the PRODUCT can actually produce, or
// every test below proves behaviour against corrupt lifecycle rows. It rides
// ingestBrainSource, so this asserts the durable intent verifies and the
// identity/provenance the pipeline maintains is all present.
test('the citation fixture mints a product-possible, verified source version', opts, async () => {
  const fx = await provision();
  try {
    const row = await fx.admin.query<{
      source_kind: string;
      trust_class: string;
      intents: string;
      labels: string;
      objects: string;
      current_version_id: string;
    }>(
      `SELECT s.source_kind, v.trust_class,
              (SELECT count(*)::text FROM brain.ingest_intents i WHERE i.source_id = s.source_id) AS intents,
              (SELECT count(*)::text FROM brain.source_version_labels l
                WHERE l.source_version_id = v.source_version_id) AS labels,
              (SELECT count(*)::text FROM brain.source_objects o WHERE o.object_id = v.object_id) AS objects,
              s.current_version_id
         FROM brain.source_versions v
         JOIN brain.logical_sources s ON s.source_id = v.source_id
        WHERE v.source_version_id = $1`,
      [fx.cite],
    );
    assert.equal(row.rowCount, 1, 'the minted version exists');
    assert.equal(row.rows[0]!.source_kind, 'structured-record');
    assert.equal(row.rows[0]!.trust_class, 'brain-structured');
    assert.equal(row.rows[0]!.intents, '1', 'the ingest intent the pipeline writes is present');
    assert.ok(Number(row.rows[0]!.labels) >= 1, 'retrieval labels are present');
    assert.equal(row.rows[0]!.objects, '1', 'the immutable object row is present');
    assert.equal(row.rows[0]!.current_version_id, fx.cite, 'the version is published as current');

    // Idempotent on the request key: minting the same material twice is one
    // version, exactly as a re-run of `roster brain ingest` would be.
    assert.equal(await mintStructuredRecordVersion(fx.fresh.url), fx.cite);
    const versions = await fx.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM brain.source_versions`,
    );
    assert.equal(versions.rows[0]!.n, '1');
  } finally {
    await fx.teardown();
  }
});

// A fixture may finalize only an identity it installed itself. Flipping an
// adopted 'migrating' Brain to 'ready' would declare a workspace ready that its
// owner deliberately left mid-migration.
test('the citation fixture refuses to finalize a workspace identity it did not install', opts, async () => {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO brain_meta.workspace_identity (
         singleton, workspace_id, fingerprint_format_version, namespace_fingerprint,
         database_authority_id, migration_state
       ) VALUES (true, 'someone-elses-workspace', 1, $1, gen_random_uuid(), 'migrating')`,
      [`sha256:${'e'.repeat(64)}`],
    );
    await assert.rejects(
      mintStructuredRecordVersion(fresh.url),
      /refuses to adopt a workspace identity in migration_state='migrating'/u,
    );
    const after = await pool.query<{ migration_state: string }>(
      `SELECT migration_state FROM brain_meta.workspace_identity`,
    );
    assert.equal(after.rows[0]!.migration_state, 'migrating', 'the adopted identity is untouched');
  } finally {
    await pool.end();
    await fresh.drop();
  }
});

// P9 — the full RBC matrix, from both raise sites (the insert-only trigger and
// each broker guard) and through the TypeScript mapping.
test('citations are enforced by SQLSTATE from the trigger, the brokers, and the CLI layer', opts, async () => {
  const fx = await provision();
  try {
    const wrongKind = await mintWorkspaceFileVersion(fx.fresh.url);
    const unknown = unknownSourceVersionId();

    // The three brokers persist a citation that FK-resolves.
    const saved = await saveEntity(fx.runtime, {
      kind: 'org',
      slug: 'acme',
      title: 'Acme',
      fields: [{ key: 'hq', value: 'SF' }],
      sourceVersionId: fx.cite,
    });
    await appendEvent(fx.runtime, { kind: 'metric', slug: 'acme', sourceVersionId: fx.cite });
    const persisted = await fx.runtime.query<{ entity: string; fact: string; event: string }>(
      `SELECT (SELECT source_version_id FROM brain.entities WHERE id = $1) AS entity,
              (SELECT source_version_id FROM brain.facts WHERE entity_id = $1 LIMIT 1) AS fact,
              (SELECT source_version_id FROM brain.events WHERE entity_id = $1 LIMIT 1) AS event`,
      [saved.entityId],
    );
    assert.deepEqual(persisted.rows[0], { entity: fx.cite, fact: fx.cite, event: fx.cite });

    // A direct runtime INSERT is refused by PRIVILEGE, before any trigger fires.
    assert.equal(
      await stateOf(() => fx.runtime.query(
        `INSERT INTO brain.entities (kind, slug, source_version_id) VALUES ('org', 'raw', $1)`,
        [fx.cite],
      )),
      '42501',
    );

    // Broker guards: RBC01 / RBC02 / RBC03.
    assert.equal(
      await stateOf(() => fx.runtime.query(
        `SELECT entity_id FROM brain.save_entity_cited('org', 'g1', NULL, '[]'::jsonb, NULL, NULL, NULL, NULL)`,
      )),
      'RBC01',
    );
    assert.equal(
      await stateOf(() => fx.runtime.query(
        `SELECT entity_id FROM brain.save_entity_cited('org', 'g2', NULL, '[]'::jsonb, NULL, NULL, NULL, $1)`,
        [unknown],
      )),
      'RBC02',
    );
    assert.equal(
      await stateOf(() => fx.runtime.query(
        `SELECT entity_id FROM brain.save_entity_cited('org', 'g3', NULL, '[]'::jsonb, NULL, NULL, NULL, $1)`,
        [wrongKind],
      )),
      'RBC03',
    );
    assert.equal(
      await stateOf(() => fx.runtime.query(
        `SELECT brain.append_event_cited(NULL, 'metric', NULL, NULL, $1)`,
        [wrongKind],
      )),
      'RBC03',
    );

    // The TRIGGER decides all three for a raw ADMIN insert — the case a derived
    // projection table could never refuse, and the case where an absent version
    // must NOT be left to fall through to the FK.
    assert.equal(
      await stateOf(() => fx.admin.query(
        `INSERT INTO brain.entities (kind, slug) VALUES ('org', 'admin-uncited')`,
      )),
      'RBC01',
    );
    assert.equal(
      await stateOf(() => fx.admin.query(
        `INSERT INTO brain.entities (kind, slug, source_version_id) VALUES ('org', 'admin-unknown', $1)`,
        [unknown],
      )),
      'RBC02',
    );
    assert.equal(
      await stateOf(() => fx.admin.query(
        `INSERT INTO brain.entities (kind, slug, source_version_id) VALUES ('org', 'admin-wrong', $1)`,
        [wrongKind],
      )),
      'RBC03',
    );
    for (const table of ['facts', 'events', 'entity_merges'] as const) {
      const columns = table === 'facts'
        ? `(entity_id, key) VALUES (${saved.entityId}, 'k')`
        : table === 'events'
          ? `(entity_id, kind) VALUES (${saved.entityId}, 'ev')`
          : `(from_id, into_id) VALUES (${saved.entityId}, ${saved.entityId})`;
      assert.equal(
        await stateOf(() => fx.admin.query(`INSERT INTO brain.${table} ${columns}`)),
        'RBC01',
        table,
      );
    }

    // The CLI layer maps the three SQLSTATEs onto distinct BRAIN_CITATION_INVALID
    // reasons without string-matching a message.
    const reasons: string[] = [];
    for (const citation of [null, unknown, wrongKind]) {
      try {
        await saveEntity(fx.runtime, {
          kind: 'org',
          slug: 'mapped',
          fields: [],
          sourceVersionId: citation as unknown as string,
        });
        throw new Error('expected a citation refusal');
      } catch (error) {
        assert.ok(isRosterError(error), String(error));
        assert.equal(error.code, 'BRAIN_CITATION_INVALID');
        reasons.push(String(error.details['reason']));
      }
    }
    assert.deepEqual(reasons, ['missing', 'unknown-version', 'not-structured-record']);

    // The FK is catalog-asserted belt-and-braces, never the diagnostic path.
    const fk = await fx.admin.query<{ table_name: string }>(
      `SELECT c.conrelid::regclass::text AS table_name
         FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.confrelid = 'brain.source_versions'::regclass
          AND c.conrelid = ANY ($1::regclass[])
        ORDER BY 1`,
      [CITED_TABLES.map((t) => `brain.${t}`)],
    );
    assert.deepEqual(
      fk.rows.map((row) => row.table_name).sort(),
      ['brain.entities', 'brain.entity_merges', 'brain.events', 'brain.facts'],
    );

    // The uncited broker is gone, and no projection table was re-introduced.
    const gone = await fx.admin.query<{ merge: string | null; projection: string | null }>(
      `SELECT to_regprocedure('brain.merge_entities(bigint, bigint, text)')::text AS merge,
              to_regclass('brain.structured_record_versions')::text AS projection`,
    );
    assert.deepEqual(gone.rows[0], { merge: null, projection: null });
  } finally {
    await fx.teardown();
  }
});

// P2 (PR B half) + P1 (PR B half): the four cited tables are registered
// runtime-protected, so the INSERT grant is withheld structurally, and the
// migration's DO block closes the DDL-broker grant for every registered role.
test('the cited tables are runtime-protected and the DDL broker is unreachable', opts, async () => {
  const fx = await provision();
  try {
    const registered = await fx.admin.query<{ table_name: string }>(
      `SELECT table_name FROM brain_meta.runtime_protected_tables
        WHERE table_name = ANY ($1) ORDER BY table_name`,
      [[...CITED_TABLES]],
    );
    assert.deepEqual(registered.rows.map((row) => row.table_name), [...CITED_TABLES].sort());

    for (const table of CITED_TABLES) {
      const privileges = await fx.runtime.query<{ ins: boolean; upd: boolean; del: boolean; sel: boolean }>(
        `SELECT has_table_privilege(current_user, $1, 'INSERT') AS ins,
                has_table_privilege(current_user, $1, 'UPDATE') AS upd,
                has_table_privilege(current_user, $1, 'DELETE') AS del,
                has_table_privilege(current_user, $1, 'SELECT') AS sel`,
        [`brain.${table}`],
      );
      assert.deepEqual(privileges.rows[0], { ins: false, upd: false, del: false, sel: true }, table);
      const columns = await fx.runtime.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM pg_attribute a
          WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT')`,
        [`brain.${table}`],
      );
      assert.equal(columns.rows[0]!.n, '0', `${table}: no column-level INSERT`);
    }

    const ddl = await fx.runtime.query<{ ok: boolean }>(
      `SELECT has_function_privilege(current_user, 'brain.create_table(text, jsonb)', 'EXECUTE') AS ok`,
    );
    assert.equal(ddl.rows[0]!.ok, false, 'the DDL broker is unreachable from the runtime role');
  } finally {
    await fx.teardown();
  }
});

// P11 — the merge is still recorded, with aliases and the canonical refresh
// intact, and the merge row now carries its citation.
test('merge records a cited entity_merges row with aliases and canonical refresh intact', opts, async () => {
  const fx = await provision();
  try {
    const from = await saveEntity(fx.runtime, {
      kind: 'org', slug: 'acme-old', title: 'Acme Old', fields: [], sourceVersionId: fx.cite,
    });
    const into = await saveEntity(fx.runtime, {
      kind: 'org', slug: 'acme', title: 'Acme', fields: [], sourceVersionId: fx.cite,
    });
    const merged = await mergeEntities(fx.runtime, {
      fromSlug: 'acme-old', intoSlug: 'acme', kind: 'org', actor: 'tester', sourceVersionId: fx.cite,
    });
    assert.equal(merged.canonicalId, into.entityId);
    assert.equal(merged.aliasesAdded, 2);

    const row = await fx.runtime.query<{ source_version_id: string; from_id: string; into_id: string }>(
      `SELECT source_version_id, from_id::text AS from_id, into_id::text AS into_id
         FROM brain.entity_merges WHERE id = $1`,
      [merged.mergeId],
    );
    assert.deepEqual(row.rows[0], {
      source_version_id: fx.cite,
      from_id: from.entityId,
      into_id: into.entityId,
    });

    // COLLATE "C" is load-bearing, not decoration. These two aliases differ only
    // in case and in the separator (space vs hyphen) — exactly the pair a
    // LINGUISTIC collation reorders: glibc's en_US.UTF-8 ignores punctuation at
    // the primary level, so both reduce to "acmeold" and the tie falls to the
    // case level, where lowercase sorts first. A bare `ORDER BY alias` therefore
    // yields ['Acme Old','acme-old'] under a byte-order collation and the exact
    // reverse under glibc's — which is how this passed on macOS (Darwin's libc
    // collation is byte order whatever the locale is named) and failed on CI.
    // Byte order is identical on every platform and collation provider.
    const aliases = await fx.runtime.query<{ alias: string }>(
      `SELECT alias FROM brain.entity_aliases WHERE entity_id = $1 ORDER BY alias COLLATE "C"`,
      [into.entityId],
    );
    assert.deepEqual(aliases.rows.map((r) => r.alias), ['Acme Old', 'acme-old']);

    const canonical = await fx.runtime.query<{ cached: string; derived: string }>(
      `SELECT canonical_id::text AS cached, brain.canonical_id(id)::text AS derived
         FROM brain.entities WHERE id = $1`,
      [from.entityId],
    );
    assert.deepEqual(canonical.rows[0], { cached: into.entityId, derived: into.entityId });
  } finally {
    await fx.teardown();
  }
});

// P13 — PUBLIC holds EXECUTE on nothing the migration creates. `proacl IS NULL`
// means the PostgreSQL default is still in force (PUBLIC CAN execute), so the
// NULL clause is part of the assertion, not an escape from it.
test('PUBLIC has no EXECUTE on any function the runtime-operations migration creates', opts, async () => {
  const fx = await provision();
  try {
    for (const signature of BROKERS) {
      const acl = await fx.admin.query<{ has_acl: boolean; public_execute: boolean }>(
        `SELECT p.proacl IS NOT NULL AS has_acl,
                EXISTS (
                  SELECT 1 FROM aclexplode(p.proacl) a
                   WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
                ) AS public_execute
           FROM pg_proc p
          WHERE p.oid = $1::regprocedure`,
        [signature],
      );
      assert.equal(acl.rows[0]!.has_acl, true, `${signature}: a NULL proacl leaves the PUBLIC default in force`);
      assert.equal(acl.rows[0]!.public_execute, false, `${signature}: PUBLIC must hold no EXECUTE`);
    }

    // Behavioural half: a throwaway role holding only USAGE on the schema.
    const probe = `probe_${fx.fresh.role.slice(-8)}`;
    await fx.admin.query(`CREATE ROLE "${probe}" LOGIN PASSWORD 'probe-only-fixture-password'`);
    await fx.admin.query(`GRANT USAGE ON SCHEMA brain TO "${probe}"`);
    const probeUrl = new URL(fx.fresh.url);
    probeUrl.username = probe;
    probeUrl.password = 'probe-only-fixture-password';
    const probeClient = new pg.Client({ connectionString: probeUrl.toString() });
    await probeClient.connect();
    try {
      for (const call of [
        [`SELECT entity_id FROM brain.save_entity_cited('org','p',NULL,'[]'::jsonb,NULL,NULL,NULL,$1)`, [fx.cite]],
        [`SELECT brain.append_event_cited(NULL, 'ev', NULL, NULL, $1)`, [fx.cite]],
        [`SELECT merge_id FROM brain.merge_entities_cited(1, 2, NULL, $1)`, [fx.cite]],
      ] as Array<[string, unknown[]]>) {
        await assert.rejects(
          probeClient.query(call[0], call[1]),
          /permission denied for function/iu,
          call[0],
        );
      }
    } finally {
      await probeClient.end();
      await fx.admin.query(`REVOKE USAGE ON SCHEMA brain FROM "${probe}"`);
      await fx.admin.query(`DROP ROLE IF EXISTS "${probe}"`);
    }
  } finally {
    await fx.teardown();
  }
});

// P12 — the upgrade regression a NOT VALID CHECK would have broken: legacy
// uncited rows survive the migration AND can still be merged, because the gate
// is a BEFORE INSERT trigger and does not fire on brain.refresh_canonical's
// UPDATE over the predecessor closure.
test('a pre-upgrade uncited entity survives the migration and can still be merged', opts, async () => {
  const files = loadMigrations(schemaDir());
  const legacy = files.slice(0, -1);
  const staged = mkdtempSync(join(tmpdir(), 'roster-brain-precite-'));
  for (const file of legacy) cpSync(join(schemaDir(), file.filename), join(staged, file.filename));
  assert.deepEqual(readdirSync(staged).sort(), legacy.map((file) => file.filename).sort());

  const fresh = await createFreshDb();
  try {
    const before = createBrainPool('admin', fresh.url);
    try {
      await runMigrations(before, staged);
      await before.query(
        `INSERT INTO brain.entities (kind, slug, title) VALUES ('org', 'legacy-a', 'Legacy A'), ('org', 'legacy-b', 'Legacy B')`,
      );
    } finally {
      await before.end();
    }

    const after = createBrainPool('admin', fresh.url);
    try {
      const applied = await runMigrations(after);
      assert.deepEqual(applied.applied, [files.at(-1)!.filename]);

      const survivors = await after.query<{ slug: string; source_version_id: string | null }>(
        `SELECT slug, source_version_id FROM brain.entities ORDER BY slug`,
      );
      assert.deepEqual(survivors.rows, [
        { slug: 'legacy-a', source_version_id: null },
        { slug: 'legacy-b', source_version_id: null },
      ]);

      const cite = await mintStructuredRecordVersion(fresh.url, { stableKey: 'roster.test.upgrade' });
      const client = await after.connect();
      let fromId: string;
      let intoId: string;
      try {
        const ids = await client.query<{ id: string; slug: string }>(
          `SELECT id::text AS id, slug FROM brain.entities ORDER BY slug`,
        );
        fromId = ids.rows[0]!.id;
        intoId = ids.rows[1]!.id;
        await client.query(
          `SELECT merge_id FROM brain.merge_entities_cited($1, $2, 'tester', $3)`,
          [fromId, intoId, cite],
        );
      } finally {
        client.release();
      }

      // refresh_canonical(p_from) rewrites the predecessor closure, so the merge
      // SOURCE moved; both entities resolve to the target through canonical_id().
      const resolved = await after.query<{ slug: string; cached: string; derived: string }>(
        `SELECT slug, canonical_id::text AS cached, brain.canonical_id(id)::text AS derived
           FROM brain.entities ORDER BY slug`,
      );
      assert.equal(resolved.rows[0]!.cached, intoId, 'the merge source canonical_id changed');
      assert.equal(resolved.rows[0]!.derived, intoId);
      assert.equal(resolved.rows[1]!.derived, intoId);

      const mergeRow = await after.query<{ source_version_id: string }>(
        `SELECT source_version_id FROM brain.entity_merges`,
      );
      assert.equal(mergeRow.rows[0]!.source_version_id, cite);
    } finally {
      await after.end();
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
    await fresh.drop();
  }
});
