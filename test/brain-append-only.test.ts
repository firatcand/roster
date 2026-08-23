import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createBrainPool, withBrainClient } from '../src/lib/brain/connect.ts';
import { runMigrations } from '../src/lib/brain/migrate.ts';
import { ensureRuntimeRole } from '../src/lib/brain/roles.ts';
import { HAS_DB, createFreshDb, runtimeClient, type FreshDb } from './brain-helpers.ts';
import { mintStructuredRecordVersion } from './support/structured-record-fixture.ts';

const opts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set' };

type Setup = { fresh: FreshDb; password: string; cite: string; teardown: () => Promise<void> };

async function provision(): Promise<Setup> {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await runMigrations(pool);
    const role = await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    assert.ok(role.password, 'role should be created with a password');
    const cite = await mintStructuredRecordVersion(fresh.url);
    return {
      fresh,
      password: role.password!,
      cite,
      teardown: async () => {
        await fresh.drop();
      },
    };
  } catch (err) {
    await fresh.drop();
    throw err;
  } finally {
    await pool.end();
  }
}

test('runtime role rejected on UPDATE / DELETE / TRUNCATE / DROP (case 1)', opts, async () => {
  const { fresh, password, cite, teardown } = await provision();
  const admin = new pg.Client({ connectionString: fresh.url });
  await admin.connect();
  await admin.query(
    `INSERT INTO brain.entities (kind, slug, title, source_version_id) VALUES ('person', 'a', 't', $1)`,
    [cite],
  );
  await admin.end();

  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    await assert.rejects(rt.query(`UPDATE brain.entities SET title = 'x'`), /permission denied/i);
    await assert.rejects(rt.query(`DELETE FROM brain.entities`), /permission denied/i);
    await assert.rejects(rt.query(`TRUNCATE brain.entities`), /(permission denied|must be owner)/i);
    await assert.rejects(rt.query(`DROP TABLE brain.entities`), /(permission denied|must be owner)/i);
  } finally {
    await rt.end();
    await teardown();
  }
});

test('runtime cannot CREATE TABLE brain.evil (case 2)', opts, async () => {
  const { fresh, password, teardown } = await provision();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    await assert.rejects(rt.query(`CREATE TABLE brain.evil (id int)`), /permission denied/i);
  } finally {
    await rt.end();
    await teardown();
  }
});

// #383 PR B re-classes this case. The UNIQUE(kind, slug) constraint is a TABLE
// property, so it is exercised on the admin path with citations (the broker's
// ON CONFLICT DO NOTHING + re-SELECT would never raise). The runtime half is now
// strictly stronger than the old duplicate-key proof: a raw runtime INSERT into
// brain.entities is refused on PRIVILEGE, before any trigger fires.
test('UNIQUE(kind, slug) rejects duplicate entity insert (case 5)', opts, async () => {
  const { fresh, password, cite, teardown } = await provision();
  const admin = new pg.Client({ connectionString: fresh.url });
  await admin.connect();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    await admin.query(
      `INSERT INTO brain.entities (kind, slug, title, source_version_id) VALUES ('person', 'dup', 'one', $1)`,
      [cite],
    );
    await assert.rejects(
      admin.query(
        `INSERT INTO brain.entities (kind, slug, title, source_version_id) VALUES ('person', 'dup', 'two', $1)`,
        [cite],
      ),
      /duplicate key|unique/i,
    );
    await assert.rejects(
      rt.query(`INSERT INTO brain.entities (kind, slug, title) VALUES ('person', 'raw', 'nope')`),
      /permission denied/i,
    );
  } finally {
    await admin.end();
    await rt.end();
    await teardown();
  }
});

// #383 PR B re-classes this case too. `id GENERATED ALWAYS` is a table property
// and is proven on the admin path; the runtime half becomes the stronger claim
// that a raw runtime INSERT of ANY column shape is refused on privilege, so no
// spoofed column can even reach the citation trigger.
test('runtime cannot spoof id / recorded_at (case 6)', opts, async () => {
  const { fresh, password, cite, teardown } = await provision();
  const admin = new pg.Client({ connectionString: fresh.url });
  await admin.connect();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    await assert.rejects(
      admin.query(
        `INSERT INTO brain.entities (id, kind, slug, source_version_id) VALUES (999, 'person', 'spoof', $1)`,
        [cite],
      ),
      /cannot insert|GENERATED ALWAYS/i,
    );
    for (const shape of [
      `INSERT INTO brain.entities (id, kind, slug) VALUES (999, 'person', 'spoof')`,
      `INSERT INTO brain.entities (recorded_at, kind, slug) VALUES (now(), 'person', 'spoof2')`,
      `INSERT INTO brain.entities (kind, slug) VALUES ('person', 'clean')`,
    ]) {
      await assert.rejects(rt.query(shape), /permission denied|cannot insert|GENERATED ALWAYS/i, shape);
    }
    const ok = await admin.query(
      `INSERT INTO brain.entities (kind, slug, source_version_id) VALUES ('person', 'clean', $1)
         RETURNING id, recorded_at`,
      [cite],
    );
    assert.ok(ok.rows[0]!.id);
    assert.ok(ok.rows[0]!.recorded_at);
  } finally {
    await admin.end();
    await rt.end();
    await teardown();
  }
});

test('runtime cannot read/write brain_meta.schema_migrations (case 7)', opts, async () => {
  const { fresh, password, teardown } = await provision();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    await assert.rejects(rt.query(`SELECT * FROM brain_meta.schema_migrations`), /permission denied/i);
    await assert.rejects(
      rt.query(`INSERT INTO brain_meta.schema_migrations (filename, sha256) VALUES ('x', 'y')`),
      /permission denied/i,
    );
  } finally {
    await rt.end();
    await teardown();
  }
});

// NB4: these #364 refusals are DB-gated (ROSTER_BRAIN_ADMIN_URL) — credentialed
// CI lane required to count as proof; they skip visibly without it.
// #364 §3.3 — named runtime refusals, one test per acceptance noun (labels,
// identity) so the review gate can point at exactly the clause it discharges.
test('runtime cannot forge a scope label on a source version (source_version_labels)', opts, async () => {
  const { fresh, password, teardown } = await provision();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    // function_id NULL derives label_key='workspace' — the widest scope. The
    // runtime role holds SELECT only on this registry-protected table, so the
    // INSERT is refused by GRANT before the FK or the generated column matter.
    await assert.rejects(
      rt.query(
        `INSERT INTO brain.source_version_labels (source_version_id, function_id, agent_id, plan_id)
         VALUES ('sha256:${'0'.repeat(64)}', NULL, NULL, NULL)`,
      ),
      /permission denied/i,
      "a 'workspace' scope label cannot be forged onto a foreign source version",
    );
    // A narrower forged label is refused the same way.
    await assert.rejects(
      rt.query(
        `INSERT INTO brain.source_version_labels (source_version_id, function_id)
         VALUES ('sha256:${'0'.repeat(64)}', 'gtm')`,
      ),
      /permission denied/i,
    );
  } finally {
    await rt.end();
    await teardown();
  }
});

test('runtime cannot mutate the protected workspace identity (workspace_identity)', opts, async () => {
  const { fresh, password, teardown } = await provision();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    // The runtime role holds COLUMN-level SELECT on workspace_identity and no
    // INSERT/UPDATE/DELETE — provenance and identity are read-only to it.
    await assert.rejects(
      rt.query(
        `INSERT INTO brain_meta.workspace_identity
           (singleton, workspace_id, fingerprint_format_version, namespace_fingerprint, database_authority_id, migration_state)
         VALUES (true, 'evil', 1, 'sha256:${'0'.repeat(64)}', gen_random_uuid(), 'ready')`,
      ),
      /permission denied/i,
      'runtime cannot insert a second workspace identity',
    );
    await assert.rejects(
      rt.query(`UPDATE brain_meta.workspace_identity SET workspace_id = 'evil'`),
      /permission denied/i,
      'runtime cannot rewrite the protected workspace identity',
    );
    await assert.rejects(
      rt.query(`DELETE FROM brain_meta.workspace_identity`),
      /permission denied/i,
      'runtime cannot delete the protected workspace identity',
    );
  } finally {
    await rt.end();
    await teardown();
  }
});

// #383 PR B: the runtime role writes facts THROUGH brain.save_entity_cited and
// still reads brain.current_facts. Two broker calls carrying the same field key
// preserve the original latest-value-wins assertion.
test('runtime writes facts through the cited broker and reads current_facts', opts, async () => {
  const { fresh, password, cite, teardown } = await provision();
  const rt = await runtimeClient(fresh.url, password, fresh.role);
  try {
    const first = await rt.query<{ entity_id: string }>(
      `SELECT entity_id FROM brain.save_entity_cited('person', 'v', NULL,
         '[{"key":"role","value":"a"}]'::jsonb, NULL, NULL, NULL, $1)`,
      [cite],
    );
    const eid = first.rows[0]!.entity_id;
    await rt.query(
      `SELECT entity_id FROM brain.save_entity_cited('person', 'v', NULL,
         '[{"key":"role","value":"b"}]'::jsonb, NULL, NULL, NULL, $1)`,
      [cite],
    );
    const cur = await rt.query(`SELECT value FROM brain.current_facts WHERE entity_id = $1 AND key = 'role'`, [eid]);
    assert.equal(cur.rows[0]!.value, 'b');
  } finally {
    await rt.end();
    await teardown();
  }
});
