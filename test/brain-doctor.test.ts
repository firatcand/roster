import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createBrainPool, withBrainClient } from '../src/lib/brain/connect.ts';
import { runMigrations } from '../src/lib/brain/migrate.ts';
import { ensureRuntimeRole, applyGrants } from '../src/lib/brain/roles.ts';
import { runDoctor } from '../src/lib/brain/doctor.ts';
import { HAS_DB, createFreshDb, seedWorkspaceIdentity, type FreshDb } from './brain-helpers.ts';

const opts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set' };

type Setup = { fresh: FreshDb; teardown: () => Promise<void> };

async function provision(): Promise<Setup> {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  let provisioned = false;
  try {
    await runMigrations(pool);
    await seedWorkspaceIdentity(pool);
    await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    provisioned = true;
  } finally {
    // pg rejects a second end(), so the pool is closed on exactly one
    // path — and always BEFORE the drop, whose pg_terminate_backend cuts
    // every backend still attached to the database. An idle pooled client
    // cut that way reports on the Pool, not to any caller (#383).
    await pool.end();
    if (!provisioned) await fresh.drop();
  }
  return {
    fresh,
    teardown: async () => {
      await fresh.drop();
    },
  };
}

// Transfer every brain + brain_meta object (both schemas, all tables/views, all
// functions) to `role` — the shape a managed-Postgres owner (Neon's neondb_owner)
// has. Scoped to brain objects (a blanket REASSIGN OWNED trips on postgres-pinned
// system objects). `role` is a test-controlled identifier.
function giveAllBrainObjectsTo(role: string): string {
  return `DO $do$ DECLARE o record; BEGIN
    FOR o IN SELECT nspname FROM pg_namespace WHERE nspname IN ('brain','brain_meta','brain_evidence') LOOP
      EXECUTE format('ALTER SCHEMA %I OWNER TO %I', o.nspname, '${role}'); END LOOP;
    FOR o IN SELECT n.nspname AS s, c.relname AS r FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname IN ('brain','brain_meta','brain_evidence') AND c.relkind IN ('r','p','v','m') LOOP
      EXECUTE format('ALTER TABLE %I.%I OWNER TO %I', o.s, o.r, '${role}'); END LOOP;
    FOR o IN SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname IN ('brain','brain_meta','brain_evidence') LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO %I', o.f, '${role}'); END LOOP;
  END $do$;`;
}

test('doctor green on a healthy DB (case 9)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.roleExists, true);
    assert.ok(report.tables.includes('entities'));
    assert.deepEqual(report.pending, []);
    // #383 (AC-3): the report reads protected metadata only. Both company-content
    // and object-storage checks are gone; #366 owns their v2 replacements.
    assert.equal(report.object_storage_contacted, false);
    assert.equal(report.company_content_read, false);
    assert.deepEqual(report.checks.filter((c) => c.name.startsWith('canonical-id-no-drift')), []);
    assert.deepEqual(report.checks.filter((c) => c.name.startsWith('s3-file-drift')), []);
    // #383 PR B (AC-2/AC-7): the semantic write path is broker-only and PUBLIC
    // executes no brain function.
    const brokerOnly = report.checks.find((c) => c.name.startsWith('brain-semantic-broker-only'));
    assert.equal(brokerOnly?.ok, true, brokerOnly?.detail);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when an out-of-band GRANT DELETE is applied (case 9)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT DELETE ON brain.entities TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const mutating = report.checks.find((c) => c.name === `no-mutating-table-privs [${fresh.role}]`);
    assert.equal(mutating!.ok, false);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when a schema CREATE grant is applied (case 9)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT CREATE ON SCHEMA brain TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const create = report.checks.find((c) => c.name === `no-schema-create [${fresh.role}]`);
    assert.equal(create!.ok, false);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor accepts only the protected workspace identity handshake columns', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    const healthy = await runDoctor(pool, fresh.role);
    assert.equal(healthy.ok, true, JSON.stringify(healthy.checks.filter((c) => !c.ok)));

    await pool.query(
      `REVOKE SELECT (database_authority_id) ON brain_meta.workspace_identity FROM ${fresh.role}`,
    );
    const missing = await runDoctor(pool, fresh.role);
    assert.equal(missing.ok, false);
    const missingMetadata = missing.checks.find(
      (c) => c.name === `brain-meta-config-read-only [${fresh.role}]`,
    );
    assert.match(missingMetadata!.detail, /missing SELECT on brain_meta\.workspace_identity\.database_authority_id/u);

    await pool.query(
      `GRANT SELECT (database_authority_id) ON brain_meta.workspace_identity TO ${fresh.role}`,
    );
    await pool.query(`GRANT SELECT (singleton) ON brain_meta.workspace_identity TO ${fresh.role}`);
    const dirty = await runDoctor(pool, fresh.role);
    assert.equal(dirty.ok, false);
    const metadata = dirty.checks.find(
      (c) => c.name === `brain-meta-config-read-only [${fresh.role}]`,
    );
    assert.equal(metadata!.ok, false);
    assert.match(metadata!.detail, /workspace_identity\.singleton SELECT/);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when out-of-band column-level GRANT UPDATE(title) is applied (case 2)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT UPDATE (title) ON brain.entities TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const colUpdate = report.checks.find((c) => c.name === `no-column-update-privs [${fresh.role}]`);
    assert.equal(colUpdate!.ok, false);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when table-level GRANT INSERT is applied (case 2)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT INSERT ON brain.entities TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const tableInsert = report.checks.find((c) => c.name === `no-table-insert-privs [${fresh.role}]`);
    assert.equal(tableInsert!.ok, false);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when sequence USAGE is granted (case 2)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    const seq = await pool.query<{ seq: string }>(
      `SELECT pg_get_serial_sequence('brain.entities', 'id') AS seq`,
    );
    await pool.query(`GRANT USAGE ON SEQUENCE ${seq.rows[0]!.seq} TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const seqCheck = report.checks.find((c) => c.name === `no-sequence-privs [${fresh.role}]`);
    assert.equal(seqCheck!.ok, false);
  } finally {
    await pool.end();
    await teardown();
  }
});

test('doctor red when another role is granted membership of the runtime role (case 2/inbound)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const intruder = `${fresh.role}_intruder`;
  try {
    await pool.query(`CREATE ROLE ${intruder} LOGIN`);
    await pool.query(`GRANT ${fresh.role} TO ${intruder}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const inbound = report.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inbound!.ok, false);
    assert.match(inbound!.detail, new RegExp(intruder));
  } finally {
    await pool.query(`DROP ROLE IF EXISTS ${intruder}`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

// ROS-161: an inbound member that already has ≥ the runtime role's privileges is
// not an escalation, so it must NOT trip the check. Managed Postgres (Neon)
// forces the DB owner into every role; the whitelist is superuser OR the
// brain-schema owner.
test('doctor: a SUPERUSER inbound member of the runtime role is not flagged (ROS-161)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const su = `${fresh.role}_su`;
  try {
    await pool.query(`CREATE ROLE ${su} SUPERUSER`);
    await pool.query(`GRANT ${fresh.role} TO ${su}`);
    const report = await runDoctor(pool, fresh.role);
    const inbound = report.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inbound!.ok, true, inbound!.detail);
  } finally {
    await pool.query(`REVOKE ${fresh.role} FROM ${su}`).catch(() => {});
    await pool.query(`DROP ROLE IF EXISTS ${su}`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

test('doctor: a non-superuser member that owns the ENTIRE brain is whitelisted (ROS-161, the real owner case)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const owner = `${fresh.role}_objowner`;
  try {
    await pool.query(`CREATE ROLE ${owner} NOSUPERUSER`);
    await pool.query(giveAllBrainObjectsTo(owner));
    await pool.query(`GRANT ${fresh.role} TO ${owner}`);
    const report = await runDoctor(pool, fresh.role);
    const inbound = report.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inbound!.ok, true, inbound!.detail);
  } finally {
    // owner now owns the brain objects; drop them (DB is torn down next) so DROP ROLE succeeds.
    await pool.query(`DROP OWNED BY ${owner} CASCADE`).catch(() => {});
    await pool.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

test('doctor: owning only the brain SCHEMA (not its tables) does NOT whitelist a member (ROS-161)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const owner = `${fresh.role}_schemaowner`;
  try {
    await pool.query(`CREATE ROLE ${owner} NOSUPERUSER`);
    // Schema ownership only — the tables stay owned by the admin. Membership WOULD
    // grant this role table access it lacks, so it must remain a violation.
    await pool.query(`ALTER SCHEMA brain OWNER TO ${owner}`);
    await pool.query(`GRANT ${fresh.role} TO ${owner}`);
    const report = await runDoctor(pool, fresh.role);
    const inbound = report.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inbound!.ok, false, 'schema ownership alone must not whitelist');
    assert.match(inbound!.detail, new RegExp(owner));
  } finally {
    await pool.query(`ALTER SCHEMA brain OWNER TO CURRENT_USER`).catch(() => {});
    await pool.query(`REVOKE ${fresh.role} FROM ${owner}`).catch(() => {});
    await pool.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

// Pins the contract: an ALMOST-complete owner (owns everything but ONE object) is
// still flagged. Guards against a regression that drops one of the EXISTS clauses.
test('doctor: an owner missing even one brain object is still flagged (ROS-161)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const owner = `${fresh.role}_partial`;
  try {
    await pool.query(`CREATE ROLE ${owner} NOSUPERUSER`);
    await pool.query(giveAllBrainObjectsTo(owner));
    // Take one table back — owner is no longer a full owner (relation-EXISTS trips).
    await pool.query(`ALTER TABLE brain.entities OWNER TO CURRENT_USER`);
    await pool.query(`GRANT ${fresh.role} TO ${owner}`);
    const report = await runDoctor(pool, fresh.role);
    const inbound = report.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inbound!.ok, false, 'a member missing even one brain object must stay flagged');
  } finally {
    await pool.query(`ALTER TABLE brain.entities OWNER TO ${owner}`).catch(() => {}); // so DROP OWNED clears it
    await pool.query(`DROP OWNED BY ${owner} CASCADE`).catch(() => {});
    await pool.query(`DROP ROLE IF EXISTS ${owner}`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

test('doctor red when the runtime role is given REPLICATION (case 3/attrs)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`ALTER ROLE ${fresh.role} REPLICATION`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const attrs = report.checks.find((c) => c.name === `no-superuser-attrs [${fresh.role}]`);
    assert.equal(attrs!.ok, false);
  } finally {
    await pool.query(`ALTER ROLE ${fresh.role} NOREPLICATION`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

test('doctor red when the runtime role owns a brain schema (case 3/ownership)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`ALTER SCHEMA brain OWNER TO ${fresh.role}`);
    const report = await runDoctor(pool, fresh.role);
    assert.equal(report.ok, false);
    const owned = report.checks.find((c) => c.name === `no-owned-objects [${fresh.role}]`);
    assert.equal(owned!.ok, false);
    assert.match(owned!.detail, /schema brain/);
  } finally {
    await pool.query(`ALTER SCHEMA brain OWNER TO CURRENT_USER`).catch(() => {});
    await pool.end();
    await teardown();
  }
});

test('applyGrants completely strips stale column-UPDATE + sequence USAGE from a reused role (case 1)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT UPDATE (title) ON brain.entities TO ${fresh.role}`);
    const seq = await pool.query<{ seq: string }>(
      `SELECT pg_get_serial_sequence('brain.entities', 'id') AS seq`,
    );
    await pool.query(`GRANT USAGE ON SEQUENCE ${seq.rows[0]!.seq} TO ${fresh.role}`);

    const dirty = await runDoctor(pool, fresh.role);
    assert.equal(dirty.ok, false, 'precondition: role should be dirty before applyGrants');

    await withBrainClient(pool, (c) => applyGrants(c, fresh.role));

    const clean = await runDoctor(pool, fresh.role);
    assert.equal(clean.ok, true, JSON.stringify(clean.checks.filter((c) => !c.ok)));
  } finally {
    await pool.end();
    await teardown();
  }
});

test('applyGrants revokes stale UPDATE/DELETE from a reused role (case 3)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await pool.query(`GRANT UPDATE, DELETE ON brain.entities TO ${fresh.role}`);
    const dirty = await runDoctor(pool, fresh.role);
    assert.equal(dirty.ok, false, 'precondition: role should be dirty before applyGrants');

    await withBrainClient(pool, (c) => applyGrants(c, fresh.role));

    const clean = await runDoctor(pool, fresh.role);
    assert.equal(clean.ok, true, JSON.stringify(clean.checks.filter((c) => !c.ok)));
  } finally {
    await pool.end();
    await teardown();
  }
});

// ROS-154: managed Postgres (Neon/PG16+) auto-grants a freshly created role
// back to the creator WITH ADMIN OPTION. The grant is reproduced OUT-OF-BAND
// BEFORE any strip runs (on Neon a re-grant after the strip is impossible, so
// provisioning first would test an unreachable state). The local test admin is
// typically a superuser, which is why the create path shows no auto-grant here;
// the strip code is identical on both paths. Note: on a real Neon backend this
// suite leaks rbrw_* login roles — the admin intentionally cannot drop them.
test('ensureRuntimeRole strips a Neon-style creator auto-grant; init self-heals to green (ROS-154)', opts, async () => {
  const fresh = await createFreshDb();
  const pool = createBrainPool('admin', fresh.url);
  try {
    await runMigrations(pool);
    await seedWorkspaceIdentity(pool);
    await pool.query(
      `CREATE ROLE ${fresh.role} LOGIN
         NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
    await pool.query(`GRANT ${fresh.role} TO CURRENT_USER WITH ADMIN OPTION`);

    // ROS-161: CURRENT_USER (the admin) is a superuser AND owns the brain schema,
    // so this creator membership is whitelisted — doctor is already green. init
    // still strips the (same-grantor, revocable) grant as defense in depth.
    const before = await runDoctor(pool, fresh.role);
    const inboundBefore = before.checks.find((c) => c.name === `no-inbound-members [${fresh.role}]`);
    assert.equal(inboundBefore!.ok, true, 'a superuser/owner creator member is whitelisted (ROS-161)');

    const result = await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    assert.equal(result.creatorGrantRemains, false, 'a same-grantor membership must be revocable');

    const healed = await runDoctor(pool, fresh.role);
    assert.equal(healed.ok, true, JSON.stringify(healed.checks.filter((c) => !c.ok)));
    const inbound = await pool.query(
      `SELECT 1 FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid WHERE r.rolname = $1`,
      [fresh.role],
    );
    assert.equal(inbound.rowCount, 0, 'creator membership must be revoked');
    const pinned = await pool.query(
      `SELECT 1 FROM pg_roles
        WHERE rolname = $1 AND rolconfig @> ARRAY['pg_trgm.similarity_threshold=0.3']`,
      [fresh.role],
    );
    assert.equal(pinned.rowCount, 1, 'pg_trgm threshold must be pinned on the role');

    await withBrainClient(pool, (c) => ensureRuntimeRole(c, fresh.role));
    const again = await runDoctor(pool, fresh.role);
    assert.equal(again.ok, true, 're-init on a stripped brain must stay green');
  } finally {
    await pool.end();
    await fresh.drop();
  }
});

// ROS-154: a local superuser admin can still ALTER ROLE after the strip, so a
// green re-init alone would not prove the guard exists. Record the SQL that
// applyGrants issues on a second run and assert the pg_trgm ALTER is skipped —
// on Neon that statement is the one that would throw once admin is gone.
test('applyGrants skips the pg_trgm ALTER when the threshold is already pinned (ROS-154)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  try {
    const recorded: string[] = [];
    await withBrainClient(pool, async (c) => {
      const recording = {
        query: (...args: unknown[]) => {
          if (typeof args[0] === 'string') recorded.push(args[0]);
          return (c.query as (...a: unknown[]) => unknown)(...args);
        },
      } as unknown as pg.PoolClient;
      await applyGrants(recording, fresh.role);
    });
    assert.equal(
      recorded.some((q) => q.includes('ALTER ROLE') && q.includes('pg_trgm')),
      false,
      'second applyGrants must not re-run the pg_trgm ALTER',
    );
    const pinned = await pool.query(
      `SELECT 1 FROM pg_roles
        WHERE rolname = $1 AND rolconfig @> ARRAY['pg_trgm.similarity_threshold=0.3']`,
      [fresh.role],
    );
    assert.equal(pinned.rowCount, 1, 'the pin from provision must persist');
  } finally {
    await pool.end();
    await teardown();
  }
});

// ROS-154 round 2 (Codex finding, verified empirically): stock PG16 records the
// CREATEROLE auto-grant with the BOOTSTRAP superuser as grantor, so the creator
// can neither REVOKE it directly (silent warning no-op) nor via GRANTED BY
// (permission denied). init still reports the truth (creatorGrantRemains=true).
// ROS-161: but that admin OWNS the brain schema (it ran the migrations), so the
// membership is whitelisted and doctor is GREEN despite the grant remaining —
// exactly the managed-Postgres (Neon) case this whitelist exists for.
test('stock-PG16 bootstrap-granted membership remains, but doctor passes — member owns the brain schema (ROS-161)', opts, async () => {
  const suffix = Math.random().toString(36).slice(2, 10);
  const admin = `fadmin_${suffix}`;
  const db = `brain_fadmin_${suffix}`;
  const password = `pw_${suffix}`;
  const rootUrl = process.env.ROSTER_BRAIN_ADMIN_URL!;
  const root = new pg.Client({ connectionString: rootUrl });
  await root.connect();
  const rootIsSuper = (await root.query<{ s: boolean }>(`SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user`)).rows[0]!.s;
  const versionNum = Number((await root.query<{ v: string }>(`SHOW server_version_num`)).rows[0]!.v);
  if (!rootIsSuper || versionNum < 160000) {
    // Needs a superuser to stage the scenario (managed backends like Neon have
    // none — their path is the self-heal test above) and PG16+ semantics for
    // the CREATEROLE auto-grant (PG15 records no bootstrap-granted membership).
    await root.end();
    return;
  }
  try {
    await root.query(`CREATE ROLE ${admin} LOGIN CREATEROLE PASSWORD '${password}'`);
    await root.query(`CREATE DATABASE ${db} OWNER ${admin}`);
    const dbUrl = new URL(rootUrl);
    dbUrl.pathname = '/' + db;
    // vector is not a trusted extension — pre-create both as superuser so the
    // non-superuser admin's migrations pass the IF NOT EXISTS checks.
    const rootOnDb = new pg.Client({ connectionString: dbUrl.toString() });
    await rootOnDb.connect();
    try {
      await rootOnDb.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
      await rootOnDb.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    } finally {
      await rootOnDb.end();
    }

    const adminUrl = new URL(dbUrl.toString());
    adminUrl.username = admin;
    adminUrl.password = password;
    const runtimeRole = `rbrw_${suffix}`;
    const pool = createBrainPool('admin', adminUrl.toString());
    try {
      await runMigrations(pool);
      await seedWorkspaceIdentity(pool);
      const result = await withBrainClient(pool, (c) => ensureRuntimeRole(c, runtimeRole));
      assert.equal(result.created, true);
      assert.equal(result.creatorGrantRemains, true, 'bootstrap-granted membership must be reported as remaining');

      const grantor = await pool.query<{ g: string }>(
        `SELECT g.rolname AS g FROM pg_auth_members am
           JOIN pg_roles r ON r.oid = am.roleid
           JOIN pg_roles g ON g.oid = am.grantor
          WHERE r.rolname = $1`,
        [runtimeRole],
      );
      assert.notEqual(grantor.rows[0]?.g, admin, 'precondition: the auto-grant grantor is not the creator');

      // ROS-161: the bootstrap membership physically remains (creatorGrantRemains
      // stayed true above), but its member is the brain-schema owner, so the check
      // whitelists it and doctor is green.
      const report = await runDoctor(pool, runtimeRole);
      const inbound = report.checks.find((c) => c.name === `no-inbound-members [${runtimeRole}]`);
      assert.equal(inbound!.ok, true, inbound!.detail);
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));

      const again = await withBrainClient(pool, (c) => ensureRuntimeRole(c, runtimeRole));
      assert.equal(again.creatorGrantRemains, true, 're-init keeps reporting the truth without throwing');
    } finally {
      await pool.end();
    }
  } finally {
    try {
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [db],
      );
      await root.query(`DROP DATABASE IF EXISTS ${db}`);
      await root.query(`DROP ROLE IF EXISTS rbrw_${suffix}`);
      await root.query(`DROP ROLE IF EXISTS ${admin}`);
    } finally {
      await root.end();
    }
  }
});

// #383 PR B: the broker-only check must catch a raw semantic INSERT grant, an
// unapproved executable surface, and a PUBLIC-executable brain function — the
// last one including the `proacl IS NULL` default, which is what round-2 B4 was
// about.
test('doctor red when the semantic write path is reopened (case 2/#383)', opts, async () => {
  const { fresh, teardown } = await provision();
  const pool = createBrainPool('admin', fresh.url);
  const brokerOnly = (report: { checks: { name: string; ok: boolean; detail: string }[] }) =>
    report.checks.find((c) => c.name === `brain-semantic-broker-only [${fresh.role}]`)!;
  try {
    assert.equal(brokerOnly(await runDoctor(pool, fresh.role)).ok, true);

    await pool.query(`GRANT INSERT (kind, slug) ON brain.entities TO ${fresh.role}`);
    const columnGrant = brokerOnly(await runDoctor(pool, fresh.role));
    assert.equal(columnGrant.ok, false, columnGrant.detail);
    assert.match(columnGrant.detail, /brain\.entities\.(kind|slug) INSERT/u);
    await pool.query(`REVOKE INSERT ON brain.entities FROM ${fresh.role}`);
    assert.equal(brokerOnly(await runDoctor(pool, fresh.role)).ok, true);

    // A NULL proacl means the PostgreSQL default is in force, i.e. PUBLIC CAN
    // execute — the exact case a naive "no explicit PUBLIC grant" check misses.
    await pool.query(
      `CREATE FUNCTION brain.unrevoked_helper() RETURNS integer LANGUAGE sql AS $fn$ SELECT 1 $fn$`,
    );
    const publicExecute = brokerOnly(await runDoctor(pool, fresh.role));
    assert.equal(publicExecute.ok, false, publicExecute.detail);
    assert.match(publicExecute.detail, /PUBLIC EXECUTE on brain\.unrevoked_helper\(\)/u);
    assert.match(publicExecute.detail, /unexpected EXECUTE on brain\.unrevoked_helper\(\)/u);
    await pool.query(`DROP FUNCTION brain.unrevoked_helper()`);
    assert.equal(brokerOnly(await runDoctor(pool, fresh.role)).ok, true);

    // A missing broker reads as a finding, never a cast exception.
    await pool.query(
      `ALTER FUNCTION brain.append_event_cited(bigint, text, jsonb, text, text) RENAME TO append_event_moved`,
    );
    const missing = brokerOnly(await runDoctor(pool, fresh.role));
    assert.equal(missing.ok, false, missing.detail);
    assert.match(missing.detail, /missing EXECUTE on brain\.append_event_cited/u);
    await pool.query(
      `ALTER FUNCTION brain.append_event_moved(bigint, text, jsonb, text, text) RENAME TO append_event_cited`,
    );

    // The check was once armed by save_entity_cited's mere existence, so removing
    // THAT broker deleted the whole audit while doctor stayed green. It is armed
    // by the migration ledger now: dropping the old sentinel must go RED.
    await pool.query(
      `DROP FUNCTION brain.save_entity_cited(text, text, text, jsonb, text, numeric, text, text)`,
    );
    const report = await runDoctor(pool, fresh.role);
    const sentinelGone = report.checks.find((c) => c.name === `brain-semantic-broker-only [${fresh.role}]`);
    assert.ok(sentinelGone, 'the audit must still run once its migration has been applied');
    assert.equal(sentinelGone.ok, false, sentinelGone.detail);
    assert.match(sentinelGone.detail, /missing EXECUTE on brain\.save_entity_cited/u);
    assert.equal(report.ok, false, 'doctor must be red when an expected broker is gone');
  } finally {
    await pool.end();
    await teardown();
  }
});
