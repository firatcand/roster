import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import {
  initializeCleanBrain,
  readEffectiveConnectionParameters,
  rotateWorkspaceRuntimeCredential,
} from '../src/lib/brain/connect.ts';
import { createVerifiedBrainPool, deriveBrainWorkspaceAuthority } from '../src/lib/brain/workspace-authority.ts';
import { RosterError } from '../src/lib/errors.ts';
import { deriveWorkspaceRuntimeRoleName } from '../src/lib/brain/roles.ts';
import { isRosterError } from '../src/lib/errors.ts';
import { ADMIN_URL, HAS_DB, createFreshDb, type FreshDb } from './brain-helpers.ts';

const opts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set', timeout: 180_000 };


function conformingPassword(): string {
  return `Aa0_${randomBytes(32).toString('base64url')}-A1_`;
}

function urlFor(base: string, user: string, password: string, host?: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = password;
  if (host !== undefined) url.hostname = host;
  return url.toString();
}

function workspaceDir(WORKSPACE_ID: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'roster-brain-rotation-'));
  writeFileSync(join(cwd, 'roster.yaml'), [
    'schema_version: 2',
    `workspace_id: ${WORKSPACE_ID}`,
    'brain:',
    `  secrets_path: /${WORKSPACE_ID}`,
    '  storage:',
    `    bucket: ${WORKSPACE_ID}-vault`,
    '    region: eu-central-1',
    'functions: {}',
    'hosts:',
    '  codex: enabled',
    'tool_uses: []',
    '',
  ].join('\n'), 'utf8');
  return cwd;
}

type Fixture = {
  fresh: FreshDb;
  cwd: string;
  workspaceId: string;
  roleName: string;
  password: string;
  restore: () => void;
  cleanup: () => Promise<void>;
};

// Every fixture takes its OWN workspace id, so the derived runtime role is
// unique per test: a cluster role outlives the database that granted it, and a
// leftover unregistered role of the same name is a runtime-role collision.
async function provision(): Promise<Fixture> {
  const fresh = await createFreshDb();
  const workspaceId = `roster-brain-rotation-${randomBytes(6).toString('hex')}`;
  const roleName = deriveWorkspaceRuntimeRoleName(workspaceId);
  const cwd = workspaceDir(workspaceId);
  const password = conformingPassword();
  const saved = {
    runtime: process.env['ROSTER_BRAIN_URL'],
    admin: process.env['ROSTER_BRAIN_ADMIN_URL'],
    staged: process.env['ROSTER_BRAIN_URL_NEXT'],
  };
  const restore = (): void => {
    for (const [name, value] of [
      ['ROSTER_BRAIN_URL', saved.runtime],
      ['ROSTER_BRAIN_ADMIN_URL', saved.admin],
      ['ROSTER_BRAIN_URL_NEXT', saved.staged],
    ] as Array<[string, string | undefined]>) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  process.env['ROSTER_BRAIN_ADMIN_URL'] = fresh.url;
  process.env['ROSTER_BRAIN_URL'] = urlFor(fresh.url, roleName, password);
  delete process.env['ROSTER_BRAIN_URL_NEXT'];
  try {
    await initializeCleanBrain({ cwd, adminUrl: fresh.url });
  } catch (error) {
    restore();
    rmSync(cwd, { recursive: true, force: true });
    await fresh.drop();
    throw error;
  }
  return {
    fresh,
    cwd,
    workspaceId,
    roleName,
    password,
    restore,
    cleanup: async () => {
      restore();
      rmSync(cwd, { recursive: true, force: true });
      // The database goes first: a role still holding grants inside a live
      // database cannot be dropped.
      await fresh.drop();
      const root = new pg.Client({ connectionString: ADMIN_URL });
      await root.connect();
      try {
        await root.query(`DROP ROLE IF EXISTS "${roleName}"`);
      } catch {
        /* best-effort */
      } finally {
        await root.end();
      }
    },
  };
}

async function authenticates(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

function codeOf(error: unknown): string {
  return isRosterError(error) ? error.code : `unexpected:${String(error)}`;
}

async function refusal(fn: () => Promise<unknown>): Promise<{ code: string; reason: unknown }> {
  try {
    await fn();
  } catch (error) {
    return { code: codeOf(error), reason: isRosterError(error) ? error.details['reason'] : undefined };
  }
  throw new Error('expected the rotation to be refused');
}

// P10(g) — the load-bearing assumption behind modes 1 and 2, asserted directly on
// the CI server rather than assumed: an ordinary role may change its OWN password.
test('the runtime role can change its own password without any admin authority', opts, async () => {
  const fx = await provision();
  try {
    const next = conformingPassword();
    const client = new pg.Client({ connectionString: process.env['ROSTER_BRAIN_URL']! });
    await client.connect();
    try {
      await client.query(`ALTER ROLE CURRENT_USER PASSWORD '${next}'`);
    } finally {
      await client.end();
    }
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, next)), true);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), false);
  } finally {
    await fx.cleanup();
  }
});

// P10(a) — mode 1, plus P10(f): the receipt names no credential fragment.
test('runtime-self rotation makes the staged credential live and verifies it', opts, async () => {
  const fx = await provision();
  try {
    const staged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged);
    const result = await rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' });
    assert.deepEqual(result, {
      rotated: true,
      verified: true,
      roleName: fx.roleName,
      path: 'runtime-self',
      promoteFrom: 'ROSTER_BRAIN_URL_NEXT',
      promoteTo: 'ROSTER_BRAIN_URL',
      secretsPath: `/${fx.workspaceId}`,
      unchangedCheck: true,
    });
    assert.equal(JSON.stringify(result).includes(staged), false, 'the receipt carries no credential');
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), true);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), false);
  } finally {
    await fx.cleanup();
  }
});

// P10(b) — mode 2: a provider console reset leaves an interim password that the
// shipped runtime-credential contract would reject forever. Mode 2 adopts a
// conforming staged one in a single step.
test('provider-reset-adopt accepts a non-conforming interim credential and adopts a conforming one', opts, async () => {
  const fx = await provision();
  try {
    const interim = 'Neon-ISSUED!password#2026';
    assert.equal(/^[A-Za-z0-9_-]{43,128}$/.test(interim), false, 'the interim value is deliberately non-conforming');
    const root = new pg.Client({ connectionString: fx.fresh.url });
    await root.connect();
    try {
      await root.query(`ALTER ROLE "${fx.roleName}" PASSWORD '${interim}'`);
    } finally {
      await root.end();
    }
    process.env['ROSTER_BRAIN_URL'] = urlFor(fx.fresh.url, fx.roleName, interim);

    // Every other verb rejects the interim credential on shape alone.
    assert.equal(
      (await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }))).code,
      'BRAIN_RUNTIME_CREDENTIAL_INVALID',
    );

    const staged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged);
    const result = await rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'provider-reset-adopt' });
    assert.equal(result.path, 'provider-reset-adopt');
    assert.equal(result.unchangedCheck, true);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), true);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, interim)), false);
  } finally {
    await fx.cleanup();
  }
});

// P10(c) — mode 3 both ways: with authority the ALTER lands; without it the
// command refuses BEFORE attempting the ALTER, so the old password still works.
test('admin-alter rotates with authority and refuses without it, never attempting the ALTER', opts, async () => {
  const fx = await provision();
  const limitedAdmin = `rotadm_${randomBytes(6).toString('hex')}`;
  const limitedPassword = conformingPassword();
  try {
    const staged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged);
    const result = await rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'admin-alter' });
    assert.equal(result.path, 'admin-alter');
    // Mode 3 never learns the current password, so the differs-from-current rule
    // cannot be applied — and says so instead of implying it held.
    assert.equal(result.unchangedCheck, false);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), true);

    // A CREATEROLE admin WITHOUT admin option on the derived role must refuse.
    const root = new pg.Client({ connectionString: fx.fresh.url });
    await root.connect();
    try {
      await root.query(
        `CREATE ROLE "${limitedAdmin}" LOGIN CREATEROLE NOSUPERUSER PASSWORD '${limitedPassword}'`,
      );
      await root.query(`GRANT CONNECT ON DATABASE ${fx.fresh.db} TO "${limitedAdmin}"`);
      await root.query(`GRANT USAGE ON SCHEMA brain_meta TO "${limitedAdmin}"`);
      await root.query(
        `GRANT SELECT ON brain_meta.workspace_identity, brain_meta.runtime_roles TO "${limitedAdmin}"`,
      );
    } finally {
      await root.end();
    }
    process.env['ROSTER_BRAIN_ADMIN_URL'] = urlFor(fx.fresh.url, limitedAdmin, limitedPassword);
    const nextStaged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, nextStaged);
    const refused = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'admin-alter' }));
    assert.equal(refused.code, 'BRAIN_ROTATION_ADMIN_AUTHORITY_UNAVAILABLE');
    assert.equal(refused.reason, 'no-admin-option');
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), true, 'no ALTER was attempted');
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, nextStaged)), false);
  } finally {
    process.env['ROSTER_BRAIN_ADMIN_URL'] = fx.fresh.url;
    const root = new pg.Client({ connectionString: fx.fresh.url });
    await root.connect();
    try {
      await root.query(`DROP ROLE IF EXISTS "${limitedAdmin}"`);
    } catch {
      /* best-effort */
    } finally {
      await root.end();
    }
    await fx.cleanup();
  }
});

// P10(d)/(e) — the anti-repoint rule and the two staged-value refusals. Every
// case must leave the current credential untouched.
test('rotation refuses a repointed, unchanged, or foreign staged credential without altering anything', opts, async () => {
  const fx = await provision();
  const other = await createFreshDb();
  try {
    const staged = conformingPassword();
    const stillLive = async (): Promise<void> => {
      assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), true, 'no ALTER happened');
    };

    // A different DATABASE NAME is refused before any ALTER.
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(other.url, fx.roleName, staged);
    const repointed = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
    assert.equal(repointed.code, 'BRAIN_ROTATION_STAGED_CREDENTIAL_INVALID');
    assert.equal(repointed.reason, 'database-mismatch');
    await stillLive();

    // An unchanged password is refused before any ALTER.
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, fx.password);
    const unchanged = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
    assert.equal(unchanged.code, 'BRAIN_ROTATION_STAGED_CREDENTIAL_INVALID');
    assert.equal(unchanged.reason, 'unchanged');
    await stillLive();

    // A staged value for another role is refused before any ALTER.
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, 'someone_else', staged);
    const roleMismatch = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
    assert.equal(roleMismatch.code, 'BRAIN_ROTATION_STAGED_CREDENTIAL_INVALID');
    assert.equal(roleMismatch.reason, 'role-mismatch');
    await stillLive();

    // A different HOST STRING for the same database is ACCEPTED — managed
    // Postgres exposes one database through several hostnames (pooler vs direct),
    // and identity is proven by database name plus the stamped authority id.
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged, 'localhost');
    const rotated = await rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' });
    assert.equal(rotated.verified, true);
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), true);
  } finally {
    await other.drop();
    await fx.cleanup();
  }
});

// A PostgreSQL connection string is not a WHATWG URL: libpq QUERY PARAMETERS
// override userinfo. Every one of these staged values would pass a userinfo-only
// check, install a password nobody authenticates with, or connect as a different
// principal entirely — so each must be refused BEFORE any credential mutation.
test('rotation refuses a staged URL whose effective pg parameters differ from its userinfo', opts, async () => {
  const fx = await provision();
  try {
    const staged = conformingPassword();
    const base = urlFor(fx.fresh.url, fx.roleName, staged);
    const cases: Array<{ name: string; url: string; reason: string }> = [
      {
        name: 'query password overrides userinfo',
        url: `${base}?password=${encodeURIComponent(fx.password)}`,
        reason: 'connection-override',
      },
      {
        name: 'query user connects as another role',
        url: `${base}?user=someone_else`,
        reason: 'connection-override',
      },
      {
        name: 'query dbname repoints the database',
        url: `${base}?dbname=postgres`,
        reason: 'connection-override',
      },
      { name: 'query host repoints the server', url: `${base}?host=example.invalid`, reason: 'connection-override' },
      { name: 'query port repoints the server', url: `${base}?port=1`, reason: 'connection-override' },
      { name: 'unknown parameter', url: `${base}?options=-c%20search_path%3Devil`, reason: 'connection-override' },
      {
        name: 'percent-encoded database path',
        url: urlFor(fx.fresh.url, fx.roleName, staged).replace(/\/([^/?]+)$/u, '/$1%2Fweird'),
        reason: 'ambiguous-database',
      },
    ];
    for (const entry of cases) {
      process.env['ROSTER_BRAIN_URL_NEXT'] = entry.url;
      const refused = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
      assert.equal(refused.code, 'BRAIN_ROTATION_STAGED_CREDENTIAL_INVALID', entry.name);
      assert.equal(refused.reason, entry.reason, entry.name);
      // No ALTER was attempted: the ORIGINAL credential still authenticates and
      // neither the staged nor the overriding value does.
      assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), true, entry.name);
      assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), false, entry.name);
    }

    // The same hazard on the CURRENT url is refused too, before a socket opens.
    process.env['ROSTER_BRAIN_URL_NEXT'] = base;
    for (const [name, current] of [
      ['query password', `${urlFor(fx.fresh.url, fx.roleName, fx.password)}?password=${encodeURIComponent(staged)}`],
      ['query user', `${urlFor(fx.fresh.url, fx.roleName, fx.password)}?user=someone_else`],
    ] as Array<[string, string]>) {
      process.env['ROSTER_BRAIN_URL'] = current;
      const refused = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
      assert.equal(refused.code, 'BRAIN_RUNTIME_CREDENTIAL_INVALID', name);
      assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), true, name);
      assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, staged)), false, name);
    }
  } finally {
    await fx.cleanup();
  }
});

// The parser itself, over the exact divergences that motivated it.
test('effective pg connection parameters are read, not assumed from the URL shape', () => {
  const ok = readEffectiveConnectionParameters('postgresql://role:Aa0_bb@host:5432/db');
  assert.deepEqual(ok, { user: 'role', password: 'Aa0_bb', database: 'db' });
  assert.deepEqual(
    readEffectiveConnectionParameters('postgresql://role:NEW@host/db?sslmode=require'),
    { user: 'role', password: 'NEW', database: 'db' },
  );
  assert.equal(readEffectiveConnectionParameters('postgresql://role:NEW@host/db?password=OLD'), 'connection-override');
  assert.equal(readEffectiveConnectionParameters('postgresql://role:NEW@host/db?user=other'), 'connection-override');
  assert.equal(readEffectiveConnectionParameters('postgresql://role:NEW@host/db%2Fweird'), 'ambiguous-database');
  // pg resolves no database at all here, so the string is malformed rather than
  // ambiguous — there is nothing to disagree about.
  assert.equal(readEffectiveConnectionParameters('postgresql://role:NEW@host/'), 'malformed');
  assert.equal(readEffectiveConnectionParameters('mysql://role:NEW@host/db'), 'malformed');
  assert.equal(readEffectiveConnectionParameters('not-a-url'), 'malformed');
  // A malformed percent-escape makes decodeURIComponent THROW; it must come back
  // as a classified verdict, never as an uncaught URIError.
  assert.doesNotThrow(() => readEffectiveConnectionParameters('postgresql://role:%zz@host/db'));
  assert.equal(readEffectiveConnectionParameters('postgresql://role:%zz@host/db'), 'malformed');
  assert.equal(readEffectiveConnectionParameters('postgresql://ro%zz:NEW@host/db'), 'malformed');
});

// The precise verdict must survive the CURRENT-url path too: collapsing it to
// 'malformed' would leave the operator guessing which part of their URL pg reads
// differently from the userinfo they wrote.
test('the current-url path reports the specific rejection reason, not a generic one', opts, async () => {
  const fx = await provision();
  try {
    const staged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged);
    const base = urlFor(fx.fresh.url, fx.roleName, fx.password);
    const cases: Array<[string, string, string]> = [
      ['override', `${base}?password=${encodeURIComponent(staged)}`, 'connection-override'],
      ['ambiguous database', base.replace(/\/([^/?]+)$/u, '/$1%2Fweird'), 'ambiguous-database'],
      ['malformed escape', `postgresql://${fx.roleName}:%zz@127.0.0.1:5432/db`, 'malformed'],
    ];
    for (const [name, current, reason] of cases) {
      process.env['ROSTER_BRAIN_URL'] = current;
      const refused = await refusal(() => rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' }));
      assert.equal(refused.code, 'BRAIN_RUNTIME_CREDENTIAL_INVALID', name);
      assert.equal(refused.reason, reason, name);
      assert.equal(await authenticates(base), true, `${name}: no ALTER happened`);
    }
  } finally {
    await fx.cleanup();
  }
});

// P10(d), verification half. The database-NAME rule refuses a repointed staged
// URL before any ALTER, which makes BRAIN_DATABASE_AUTHORITY_MISMATCH
// unreachable at rotation-verification inside ONE cluster (two databases can
// never share a name). It stays the belt for a cross-cluster same-name
// deployment, so the branch is proven directly: the verification pool is the
// same VerifiedBrainPool rotation builds, and rotation rethrows a RosterError
// from verification unchanged rather than flattening it.
test('the rotation verification pool refuses a database whose stamped authority differs', opts, async () => {
  const fx = await provision();
  try {
    const staged = conformingPassword();
    process.env['ROSTER_BRAIN_URL_NEXT'] = urlFor(fx.fresh.url, fx.roleName, staged);
    await rotateWorkspaceRuntimeCredential({ cwd: fx.cwd, mode: 'runtime-self' });

    const authority = deriveBrainWorkspaceAuthority(fx.workspaceId, {
      secrets_path: `/${fx.workspaceId}`,
      storage: { bucket: `${fx.workspaceId}-vault`, region: 'eu-central-1', force_path_style: false },
    });
    const foreign = createVerifiedBrainPool({
      connectionString: urlFor(fx.fresh.url, fx.roleName, staged),
      authority,
      databaseAuthorityId: '00000000-0000-4000-8000-000000000000',
    });
    try {
      await assert.rejects(
        pool_query(foreign),
        (error: unknown) => error instanceof RosterError
          && error.code === 'BRAIN_DATABASE_AUTHORITY_MISMATCH',
      );
    } finally {
      await foreign.end();
    }
  } finally {
    await fx.cleanup();
  }
});

async function pool_query(pool: { query: (text: string) => Promise<unknown> }): Promise<unknown> {
  return await pool.query('SELECT current_user AS u');
}

// P10(f) — a SUCCESSFUL rotation driven through the CLI, with the whole
// transcript scanned: no connection string, no userinfo, no PASSWORD keyword,
// and neither the old nor the staged secret in any form.
test('a successful CLI rotation prints a receipt and never a credential', opts, async () => {
  const fx = await provision();
  try {
    const staged = conformingPassword();
    const stagedUrl = urlFor(fx.fresh.url, fx.roleName, staged);
    const env = { ...process.env, ROSTER_BRAIN_URL_NEXT: stagedUrl };
    for (const argv of [['brain', 'init', '--rotate-runtime-credential', '--json']]) {
      const result = spawnSync(process.execPath, [resolvePath(process.cwd(), 'bin/roster.js'), ...argv], {
        encoding: 'utf8', env, cwd: fx.cwd, timeout: 60_000,
      });
      assert.equal(result.status, 0, `${argv.join(' ')}: ${result.stdout}${result.stderr}`);
      const payload = JSON.parse(result.stdout) as Record<string, unknown>;
      assert.equal(payload['ok'], true);
      assert.equal(payload['rotated'], true);
      assert.equal(payload['verified'], true);
      assert.equal(payload['path'], 'runtime-self');
      assert.equal(payload['role_name'], fx.roleName);
      assert.equal(payload['promote_from'], 'ROSTER_BRAIN_URL_NEXT');

      const transcript = `${result.stdout}${result.stderr}`;
      for (const pattern of [
        /postgres(?:ql)?:\/\//iu,
        /:\/\/[^/@\s]*:[^/@\s]*@/u,
        /\bPASSWORD\b/u,
      ]) {
        assert.doesNotMatch(transcript, pattern, argv.join(' '));
      }
      for (const secret of [staged, fx.password, stagedUrl, fx.fresh.url]) {
        assert.equal(transcript.includes(secret), false, `${argv.join(' ')}: leaked a credential`);
      }
    }
    assert.equal(await authenticates(stagedUrl), true, 'the CLI rotation is real');
    assert.equal(await authenticates(urlFor(fx.fresh.url, fx.roleName, fx.password)), false);

    // The human-mode receipt is scanned too — it prints the promote instruction.
    process.env['ROSTER_BRAIN_URL'] = stagedUrl;
    const next = conformingPassword();
    const human = spawnSync(process.execPath, [resolvePath(process.cwd(), 'bin/roster.js'),
      'brain', 'init', '--rotate-runtime-credential'], {
      encoding: 'utf8',
      env: { ...process.env, ROSTER_BRAIN_URL: stagedUrl, ROSTER_BRAIN_URL_NEXT: urlFor(fx.fresh.url, fx.roleName, next) },
      cwd: fx.cwd,
      timeout: 60_000,
    });
    assert.equal(human.status, 0, `${human.stdout}${human.stderr}`);
    const humanTranscript = `${human.stdout}${human.stderr}`;
    assert.match(humanTranscript, /rotated \(runtime-self\) and verified/u);
    for (const secret of [next, staged, fx.password]) {
      assert.equal(humanTranscript.includes(secret), false, 'human receipt leaked a credential');
    }
  } finally {
    await fx.cleanup();
  }
});
