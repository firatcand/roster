import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { executeBrainIngest, executeBrainSave, executeBrainEvent, executeBrainRecord } from '../src/commands/brain.ts';
import { deriveWorkspaceRuntimeRoleName, RUNTIME_ROLE } from '../src/lib/brain/roles.ts';
import { deriveBrainWorkspaceAuthority, VerifiedBrainPool } from '../src/lib/brain/workspace-authority.ts';
import { createBrainPool } from '../src/lib/brain/connect.ts';
import { bootstrapBrainWorkspaceAuthority } from '../src/lib/brain/workspace-authority.ts';
import { RosterError } from '../src/lib/errors.ts';
import type { WorkspaceBrainConfig } from '../src/lib/workspace-record.ts';
import { ADMIN_URL, HAS_DB, createFreshDb, type FreshDb } from './brain-helpers.ts';
import { MemoryBrainObjectStore } from './support/brain-memory-object-store.ts';
import { mintStructuredRecordVersion } from './support/structured-record-fixture.ts';

const opts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set', timeout: 180_000 };
const WORKSPACE_ID = 'runtime-ingest-test';
const BUCKET = 'runtime-ingest-vault';
const RUNTIME_PASSWORD = `Aa0_${randomBytes(32).toString('base64url')}-A1_`;

function brainConfig(): WorkspaceBrainConfig {
  return {
    secrets_path: `/${WORKSPACE_ID}`,
    storage: { bucket: BUCKET, region: 'eu-central-1', force_path_style: false },
  };
}

type Fixture = {
  cwd: string;
  store: MemoryBrainObjectStore;
  env: NodeJS.ProcessEnv;
  // #383 PR B: save/event go through the cited brokers, so the accepted-path
  // vacuity guard needs a REAL structured-record citation. Minted once per
  // fixture through the production ingest path.
  cite: string;
  teardown: () => Promise<void>;
};

async function provision(): Promise<Fixture> {
  const fresh: FreshDb = await createFreshDb();
  const roleName = deriveWorkspaceRuntimeRoleName(WORKSPACE_ID, RUNTIME_ROLE);
  const authority = deriveBrainWorkspaceAuthority(WORKSPACE_ID, brainConfig());
  const bootstrapPool = createBrainPool('admin', fresh.url);
  try {
    await bootstrapBrainWorkspaceAuthority(bootstrapPool, authority, {
      runtimeRole: RUNTIME_ROLE,
      runtimePassword: RUNTIME_PASSWORD,
    });
  } finally {
    await bootstrapPool.end();
  }

  const cwd = mkdtempSync(join(tmpdir(), 'roster-brain-ingest-'));
  writeFileSync(join(cwd, 'roster.yaml'), [
    'schema_version: 2',
    `workspace_id: ${WORKSPACE_ID}`,
    'brain:',
    `  secrets_path: /${WORKSPACE_ID}`,
    '  storage:',
    `    bucket: ${BUCKET}`,
    '    region: eu-central-1',
    'functions: {}',
    'hosts:',
    '  codex: enabled',
    'tool_uses: []',
    '',
  ].join('\n'), 'utf8');

  const previous = { ...process.env };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ROSTER_BRAIN_ADMIN_URL: fresh.url,
    AWS_ACCESS_KEY_ID: 'AKIAINGESTFIXTURE001',
    AWS_SECRET_ACCESS_KEY: 'ingest-fixture-secret',
  };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);

  const cite = await mintStructuredRecordVersion(fresh.url, {
    stableKey: 'runtime-ingest/ordering-fixture',
  });

  return {
    cwd,
    store: new MemoryBrainObjectStore(authority.namespaceFingerprint),
    env,
    cite,
    teardown: async () => {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, previous);
      rmSync(cwd, { recursive: true, force: true });
      try {
        await fresh.drop();
      } finally {
        const admin = new pg.Client({ connectionString: ADMIN_URL });
        await admin.connect();
        try {
          const exists = await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [roleName]);
          if ((exists.rowCount ?? 0) > 0) {
            await admin.query(`REVOKE "${roleName}" FROM CURRENT_USER`);
            await admin.query(`DROP ROLE "${roleName}"`);
          }
        } finally {
          await admin.end();
        }
      }
    },
  };
}

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requestKey: 'ingest-request-1',
    source: { kind: 'structured-record', stableKey: 'acme-brief' },
    labels: [{ workspace: WORKSPACE_ID }],
    privacy: 'internal',
    trust: 'brain-extract-untrusted',
    actor: { actorId: 'ingest-fixture', assurance: 'caller-asserted' },
    mediaType: 'text/markdown',
    provenance: { origin: 'fixture' },
    ...overrides,
  });
}

type IngestPayload = {
  ok: boolean;
  verb: string;
  ingest: {
    intent_id: string;
    source_id: string;
    source_version_id: string;
    object_id: string;
    published_as_current: boolean;
  };
  extraction: { status: string; chunk_count: number; outcome: string };
};

async function ingest(
  fixture: Fixture,
  manifestJson: string,
  bytesFile: string,
): Promise<IngestPayload> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
  try {
    const code = await executeBrainIngest({
      cwd: fixture.cwd,
      json: true,
      manifest: manifestJson,
      bytesFile,
      makeObjectStore: () => fixture.store,
    });
    assert.equal(code, 0);
  } finally {
    console.log = log;
  }
  return JSON.parse(lines.at(-1)!) as IngestPayload;
}

// P3: real Postgres, hermetic object store, no network.
test('brain ingest mints an immutable source version and its extraction end to end', opts, async () => {
  const fixture = await provision();
  try {
    writeFileSync(join(fixture.cwd, 'brief.md'), '# Acme\n\nAlpha body.\n\n## Second\n\nBeta body.\n', 'utf8');
    const payload = await ingest(fixture, manifest(), 'brief.md');

    assert.equal(payload.ok, true);
    assert.equal(payload.verb, 'ingest');
    for (const id of [
      payload.ingest.intent_id,
      payload.ingest.source_id,
      payload.ingest.source_version_id,
      payload.ingest.object_id,
    ]) assert.match(id, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(payload.ingest.published_as_current, true);
    assert.equal(payload.extraction.status, 'complete');
    assert.equal(payload.extraction.outcome, 'extracted');
    assert.ok(payload.extraction.chunk_count > 0);

    // The bytes went to the double, and the version is durable and structured.
    assert.equal(fixture.store.createCalls.length, 1);
    const admin = new pg.Client({ connectionString: process.env['ROSTER_BRAIN_ADMIN_URL']! });
    await admin.connect();
    try {
      const version = await admin.query<{ source_kind: string }>(
        `SELECT s.source_kind FROM brain.source_versions v
           JOIN brain.logical_sources s ON s.source_id = v.source_id
          WHERE v.source_version_id = $1`,
        [payload.ingest.source_version_id],
      );
      assert.equal(version.rows[0]!.source_kind, 'structured-record');
    } finally {
      await admin.end();
    }

    // §10: no manifest echo, no chunk text, no object key, no bucket.
    assert.equal(Object.hasOwn(payload.ingest, 'object_key'), false);
    assert.equal(JSON.stringify(payload).includes(BUCKET), false);
    assert.equal(JSON.stringify(payload).includes('Alpha body'), false);
  } finally {
    await fixture.teardown();
  }
});

// P4: idempotency matrix.
test('brain ingest is idempotent on its request key and fails closed on a conflicting replay', opts, async () => {
  const fixture = await provision();
  try {
    writeFileSync(join(fixture.cwd, 'brief.md'), '# Acme\n\nFirst body.\n', 'utf8');
    const first = await ingest(fixture, manifest(), 'brief.md');

    // Identical manifest + identical bytes: same version, nothing new stored.
    const replay = await ingest(fixture, manifest(), 'brief.md');
    assert.equal(replay.ingest.source_version_id, first.ingest.source_version_id);
    assert.equal(replay.ingest.intent_id, first.ingest.intent_id);
    assert.equal(replay.extraction.outcome, 'unchanged');

    // Changed bytes under a NEW request key: a new version becomes current.
    writeFileSync(join(fixture.cwd, 'brief-v2.md'), '# Acme\n\nSecond body, revised.\n', 'utf8');
    const revised = await ingest(
      fixture,
      manifest({ requestKey: 'ingest-request-2' }),
      'brief-v2.md',
    );
    assert.notEqual(revised.ingest.source_version_id, first.ingest.source_version_id);
    assert.equal(revised.ingest.source_id, first.ingest.source_id, 'same logical source');
    assert.equal(revised.ingest.published_as_current, true);

    // Same request key, different content: refused, with no mutation.
    const admin = new pg.Client({ connectionString: process.env['ROSTER_BRAIN_ADMIN_URL']! });
    await admin.connect();
    let before: number;
    try {
      before = Number((await admin.query<{ c: string }>(
        `SELECT count(*) AS c FROM brain.source_versions`,
      )).rows[0]!.c);
    } finally {
      await admin.end();
    }

    writeFileSync(join(fixture.cwd, 'conflict.md'), '# Acme\n\nConflicting body.\n', 'utf8');
    await assert.rejects(
      executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest(),
        bytesFile: 'conflict.md',
        makeObjectStore: () => fixture.store,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RosterError, String(error));
        assert.equal(error.code, 'BRAIN_SOURCE_IDEMPOTENCY_CONFLICT');
        return true;
      },
    );

    const after = new pg.Client({ connectionString: process.env['ROSTER_BRAIN_ADMIN_URL']! });
    await after.connect();
    try {
      const count = Number((await after.query<{ c: string }>(
        `SELECT count(*) AS c FROM brain.source_versions`,
      )).rows[0]!.c);
      assert.equal(count, before, 'a conflicting replay mutates nothing');
    } finally {
      await after.end();
    }
  } finally {
    await fixture.teardown();
  }
});

// P5 at the CLI seam: the runtime credential structurally cannot ingest.
test('brain ingest refuses a runtime-credential admin URL before any object write', opts, async () => {
  const fixture = await provision();
  try {
    writeFileSync(join(fixture.cwd, 'brief.md'), '# Acme\n\nBody.\n', 'utf8');
    const roleName = deriveWorkspaceRuntimeRoleName(WORKSPACE_ID, RUNTIME_ROLE);
    const runtimeUrl = new URL(process.env['ROSTER_BRAIN_ADMIN_URL']!);
    runtimeUrl.username = roleName;
    runtimeUrl.password = RUNTIME_PASSWORD;
    process.env['ROSTER_BRAIN_ADMIN_URL'] = runtimeUrl.toString();

    await assert.rejects(
      executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest(),
        bytesFile: 'brief.md',
        makeObjectStore: () => fixture.store,
      }),
      (error: unknown) => {
        assert.ok(error instanceof RosterError, String(error));
        assert.equal(error.code, 'BRAIN_EXTRACTION_ADMIN_REQUIRED');
        return true;
      },
    );
    assert.deepEqual(fixture.store.createCalls, [], 'no object was written');
  } finally {
    await fixture.teardown();
  }
});

// ---------------------------------------------------------------------------
// NB4: T-ORD-1/2 are DB-gated (ROSTER_BRAIN_ADMIN_URL) — credentialed CI lane
// required to count as proof; they skip visibly without it.
// #364 T-ORD (plan §3.2/§11-A4): mismatch ordering proven with an ALL-STATEMENT
// classifying spy — `brain_meta.workspace_identity` reads are the handshake,
// EVERY other statement is content — plus the store-call log, so the acceptance
// sentence "rejection after only the protected-metadata handshake, before
// company-content reads, S3 access, or mutation" gets one observable per clause.

type StatementSpy = {
  createVerifiedPool: (cwd: string) => VerifiedBrainPool;
  handshake: string[];
  content: string[];
};

function allStatementSpy(authority: ReturnType<typeof deriveBrainWorkspaceAuthority>): StatementSpy {
  const handshake: string[] = [];
  const content: string[] = [];
  const createVerifiedPool = (_cwd: string): VerifiedBrainPool => {
    // Installed on the UNDERLYING pg.Pool so the authority handshake issued
    // inside VerifiedBrainPool.connect() is itself observable.
    const raw = new pg.Pool({ connectionString: process.env['ROSTER_BRAIN_ADMIN_URL']!, max: 4 });
    const rawConnect = raw.connect.bind(raw);
    (raw as unknown as { connect: typeof raw.connect }).connect = (async () => {
      const client = await (rawConnect as () => Promise<pg.PoolClient>)();
      const query = client.query.bind(client);
      (client as unknown as { query: typeof client.query }).query = ((
        text: unknown,
        values?: unknown,
      ) => {
        const sql = typeof text === 'string' ? text : String((text as { text?: string }).text ?? '');
        const flat = sql.replace(/\s+/gu, ' ').slice(0, 160);
        if (sql.includes('brain_meta.workspace_identity')) handshake.push(flat);
        else content.push(flat);
        return (query as (t: unknown, v?: unknown) => unknown)(text, values);
      }) as typeof client.query;
      return client;
    }) as typeof raw.connect;
    return new VerifiedBrainPool(raw, authority);
  };
  return { createVerifiedPool, handshake, content };
}

function imposterRegistry(cwd: string, workspaceId: string, bucket: string): void {
  writeFileSync(join(cwd, 'roster.yaml'), [
    'schema_version: 2',
    `workspace_id: ${workspaceId}`,
    'brain:',
    `  secrets_path: /${WORKSPACE_ID}`,
    '  storage:',
    `    bucket: ${bucket}`,
    '    region: eu-central-1',
    'functions: {}',
    'hosts:',
    '  codex: enabled',
    'tool_uses: []',
    '',
  ].join('\n'), 'utf8');
}

test('T-ORD-1 — ingest under identity/namespace mismatch: handshake-only, zero S3, zero DML (acceptance 2)', opts, async () => {
  const fixture = await provision();
  try {
    writeFileSync(join(fixture.cwd, 'brief.md'), '# Acme\n\nOrdering body.\n', 'utf8');

    // (a) foreign workspace id in the registry → BRAIN_WORKSPACE_MISMATCH.
    imposterRegistry(fixture.cwd, 'runtime-ingest-imposter', BUCKET);
    const foreignAuthority = deriveBrainWorkspaceAuthority('runtime-ingest-imposter', brainConfig());
    const spyA = allStatementSpy(foreignAuthority);
    await assert.rejects(
      executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest({ labels: [{ workspace: 'runtime-ingest-imposter' }] }),
        bytesFile: 'brief.md',
        makeObjectStore: () => fixture.store,
        createVerifiedPool: spyA.createVerifiedPool,
      }),
      (error: unknown) => (error as { code?: unknown }).code === 'BRAIN_WORKSPACE_MISMATCH',
    );
    assert.deepEqual(fixture.store.createCalls, [], 'zero S3 writes under identity mismatch');
    assert.deepEqual(fixture.store.readCalls, [], 'zero S3 reads under identity mismatch');
    assert.deepEqual(spyA.content, [], 'zero non-handshake statements under identity mismatch');
    assert.ok(spyA.handshake.length > 0, 'the spy must observe the handshake it proves stopped the flow');

    // (b) namespace flip (bucket change) → BRAIN_NAMESPACE_MISMATCH, same seals.
    imposterRegistry(fixture.cwd, WORKSPACE_ID, 'runtime-ingest-flipped');
    const flippedAuthority = deriveBrainWorkspaceAuthority(WORKSPACE_ID, {
      secrets_path: `/${WORKSPACE_ID}`,
      storage: { bucket: 'runtime-ingest-flipped', region: 'eu-central-1', force_path_style: false },
    });
    const spyB = allStatementSpy(flippedAuthority);
    // The store here carries the FLIPPED fingerprint (matching the flipped
    // pool authority) so the sync activation equality passes and the refusal
    // is proven to come from the PROTECTED-METADATA handshake itself.
    const flippedStore = new MemoryBrainObjectStore(flippedAuthority.namespaceFingerprint);
    await assert.rejects(
      executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest(),
        bytesFile: 'brief.md',
        makeObjectStore: () => flippedStore,
        createVerifiedPool: spyB.createVerifiedPool,
      }),
      (error: unknown) => (error as { code?: unknown }).code === 'BRAIN_NAMESPACE_MISMATCH',
    );
    assert.deepEqual(flippedStore.createCalls, []);
    assert.deepEqual(flippedStore.readCalls, []);
    assert.deepEqual(spyB.content, [], 'zero non-handshake statements under namespace mismatch');
    assert.ok(spyB.handshake.length > 0);

    // (c) activation guard: valid pool, but the STORE carries a foreign
    // namespace fingerprint → refused before any store METHOD call. This is the
    // pre-store ordering (activation.ts:89), distinct from the DB handshake.
    imposterRegistry(fixture.cwd, WORKSPACE_ID, BUCKET);
    const trueAuthority = deriveBrainWorkspaceAuthority(WORKSPACE_ID, brainConfig());
    const foreignStore = new MemoryBrainObjectStore(`sha256:${'2'.repeat(64)}`);
    const spyC = allStatementSpy(trueAuthority);
    await assert.rejects(
      executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest(),
        bytesFile: 'brief.md',
        makeObjectStore: () => foreignStore,
        createVerifiedPool: spyC.createVerifiedPool,
      }),
      (error: unknown) => (error as { code?: unknown }).code === 'BRAIN_EXTRACTION_NAMESPACE_MISMATCH',
    );
    assert.deepEqual(foreignStore.createCalls, [], 'the activation guard fires before ANY store method');
    assert.deepEqual(foreignStore.readCalls, []);
    // The activation guard is the PRE-DB ordering (§11-A4 distinguishes it from
    // the handshake ordering): it fires synchronously, before ANY statement —
    // including the handshake itself.
    assert.equal(spyC.handshake.length, 0, 'store-fingerprint refusal precedes even the handshake');
    assert.deepEqual(spyC.content, []);

    // Vacuity guard: the SAME spy shape fires on the accepted path.
    const spyOk = allStatementSpy(trueAuthority);
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
    try {
      const code = await executeBrainIngest({
        cwd: fixture.cwd,
        json: true,
        manifest: manifest(),
        bytesFile: 'brief.md',
        makeObjectStore: () => fixture.store,
        createVerifiedPool: spyOk.createVerifiedPool,
      });
      assert.equal(code, 0);
    } finally {
      console.log = log;
    }
    assert.ok(spyOk.handshake.length > 0, 'accepted path: handshake observed');
    assert.ok(spyOk.content.length > 0, 'accepted path: content statements observed — the spy cannot rot into vacuity');
    assert.equal(fixture.store.createCalls.length, 1, 'accepted path: exactly one object write');
  } finally {
    await fixture.teardown();
  }
});

test('T-ORD-2 — mutation verbs under mismatch issue no DML at the verb level (acceptance 2)', opts, async () => {
  const fixture = await provision();
  try {
    imposterRegistry(fixture.cwd, 'runtime-ingest-imposter', BUCKET);
    const foreignAuthority = deriveBrainWorkspaceAuthority('runtime-ingest-imposter', brainConfig());

    const verbs: readonly [string, (spy: StatementSpy) => Promise<number>][] = [
      // The citation is real but never reached: these verbs must refuse on the
      // workspace mismatch BEFORE any statement, which is what the spy proves.
      ['save', (spy) => executeBrainSave({
        cwd: fixture.cwd, json: true, kind: 'person', slug: 'ord-two', fields: [],
        sourceVersion: fixture.cite,
        createVerifiedPool: spy.createVerifiedPool,
      })],
      ['event', (spy) => executeBrainEvent({
        cwd: fixture.cwd, json: true, kind: 'note', payload: { body: 'ordering' },
        sourceVersion: fixture.cite,
        createVerifiedPool: spy.createVerifiedPool,
      })],
      ['record run', (spy) => executeBrainRecord({
        cwd: fixture.cwd, json: true, recordKind: 'run',
        payload: JSON.stringify({
          runId: 'run-ord-2',
          functionId: 'ordering',
          agentId: 'prober',
          planId: null,
          host: 'codex',
          hostVersion: '0.51.0',
          requestSummary: 'ordering proof payload',
          requestHash: `sha256:${'a'.repeat(64)}`,
          startedAt: '2026-08-12T10:00:00.000Z',
          completedAt: '2026-08-12T10:01:00.000Z',
          outcome: 'succeeded',
          privacy: 'internal',
          trust: 'host-asserted',
          sources: [],
          tools: [],
          actor: { actorId: 'ordering-fixture', assurance: 'host-attested', host: 'codex', sessionId: 'ord-2' },
          provenance: { via: 'cli' },
        }),
        createVerifiedPool: spy.createVerifiedPool,
      })],
    ];
    for (const [name, invoke] of verbs) {
      const spy = allStatementSpy(foreignAuthority);
      await assert.rejects(
        invoke(spy),
        (error: unknown) => (error as { code?: unknown }).code === 'BRAIN_WORKSPACE_MISMATCH',
        `brain ${name} must refuse before any caller statement`,
      );
      // Zero non-handshake statements subsumes "no brain./brain_evidence. DML".
      assert.deepEqual(spy.content, [], `brain ${name}: zero statements beyond the handshake`);
      assert.ok(spy.handshake.length > 0, `brain ${name}: handshake observed`);
    }

    // Vacuity guard: the accepted path drives content statements through the
    // same spy shape (admin credential holds INSERT, so save succeeds).
    imposterRegistry(fixture.cwd, WORKSPACE_ID, BUCKET);
    const trueAuthority = deriveBrainWorkspaceAuthority(WORKSPACE_ID, brainConfig());
    const spyOk = allStatementSpy(trueAuthority);
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')); };
    try {
      const code = await executeBrainSave({
        cwd: fixture.cwd, json: true, kind: 'person', slug: 'ord-accepted', fields: [],
        sourceVersion: fixture.cite,
        createVerifiedPool: spyOk.createVerifiedPool,
      });
      assert.equal(code, 0);
    } finally {
      console.log = log;
    }
    assert.ok(spyOk.content.length > 0, 'accepted path: the spy observes content statements');
  } finally {
    await fixture.teardown();
  }
});
