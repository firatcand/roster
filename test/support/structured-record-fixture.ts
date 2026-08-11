import { createHash } from 'node:crypto';
import { createBrainPool } from '../../src/lib/brain/connect.ts';
import { fingerprintBrainNamespace, type WorkspaceBrainConfig } from '../../src/lib/workspace-record.ts';
import { ingestBrainSource, readBrainIngestIntent } from '../../src/lib/brain/source-lifecycle.ts';
import type { SourceIngestInput } from '../../src/lib/brain/source-contracts.ts';
import {
  createVerifiedBrainPool,
  type BrainWorkspaceAuthority,
} from '../../src/lib/brain/workspace-authority.ts';
import { MemoryBrainObjectStore } from './brain-memory-object-store.ts';

// #383 PR B: every semantic write must cite an immutable structured-record
// source version, so every PG-gated fixture that seeds entities/facts/events/
// merges needs one. Citations are minted through the PRODUCTION pipeline —
// ingestBrainSource — and never by hand: forged lifecycle rows would derive
// source ids without the workspace, break the fingerprint/id equalities the
// product maintains, skip ingest intents and retrieval labels, and leave every
// citation test proving behaviour against state the product cannot produce.
//
// ingestBrainSource needs a VerifiedBrainPool, which needs the protected
// workspace identity. The legacy fixtures below run `runMigrations` directly, so
// this module installs (or adopts) that singleton handshake itself — the same
// role `seedWorkspaceIdentity` plays for `runDoctor` — instead of restructuring
// role provisioning, which is #363's.

const FIXTURE_WORKSPACE_ID = 'brain-fixture-workspace';

// A REAL namespace fingerprint, derived the way the product derives it from a
// synthetic-but-valid storage config — not an underivable literal. A fixture
// identity that could never have come out of `deriveBrainWorkspaceAuthority` is
// the same class of forgery as a hand-written lifecycle row.
const FIXTURE_BRAIN_CONFIG: WorkspaceBrainConfig = {
  secrets_path: `/${FIXTURE_WORKSPACE_ID}`,
  storage: {
    bucket: `${FIXTURE_WORKSPACE_ID}-vault`,
    region: 'eu-central-1',
    force_path_style: false,
  },
};

export type MintOptions = {
  stableKey?: string;
  payload?: unknown;
  // 'structured-record' is the only kind a citation may name; the other kinds
  // exist so a test can prove the kind check refuses them.
  sourceKind?: 'inline-text' | 'structured-record' | 'produced-artifact';
  workspacePath?: string;
};

type Identity = { authority: BrainWorkspaceAuthority; databaseAuthorityId: string };

async function adoptWorkspaceIdentity(adminUrl: string): Promise<Identity> {
  const pool = createBrainPool('admin', adminUrl);
  try {
    const namespace = fingerprintBrainNamespace(FIXTURE_BRAIN_CONFIG);
    // Born ready when the fixture installs it. RETURNING tells us whether this
    // call is the installer, which is the ONLY case allowed to decide the
    // migration state.
    const installed = await pool.query(
      `INSERT INTO brain_meta.workspace_identity (
         singleton, workspace_id, fingerprint_format_version, namespace_fingerprint,
         database_authority_id, migration_state
       ) VALUES (true, $1, $2, $3, gen_random_uuid(), 'ready')
       ON CONFLICT (singleton) DO NOTHING
       RETURNING workspace_id`,
      [FIXTURE_WORKSPACE_ID, namespace.format_version, namespace.fingerprint],
    );
    // Adopt whatever the row actually holds: a fixture that already seeded its
    // own identity keeps it, and the object store is bound to that namespace.
    const row = (await pool.query<{
      workspace_id: string;
      fingerprint_format_version: number;
      namespace_fingerprint: string;
      database_authority_id: string;
      migration_state: string;
    }>(
      `SELECT workspace_id, fingerprint_format_version, namespace_fingerprint,
              database_authority_id, migration_state
         FROM brain_meta.workspace_identity`,
    )).rows[0]!;
    // Finalizing someone else's identity would let the fixture declare a Brain
    // ready that its owner deliberately left mid-migration. Refuse instead.
    if ((installed.rowCount ?? 0) === 0 && row.migration_state !== 'ready') {
      throw new Error(
        `structured-record fixture refuses to adopt a workspace identity in migration_state='${row.migration_state}'`
        + ' — only an identity the fixture itself installs may be finalized',
      );
    }
    return {
      authority: {
        workspaceId: row.workspace_id,
        fingerprintFormatVersion: Number(row.fingerprint_format_version),
        namespaceFingerprint: row.namespace_fingerprint,
      },
      databaseAuthorityId: row.database_authority_id,
    };
  } finally {
    await pool.end();
  }
}

function ingestInput(
  workspaceId: string,
  options: MintOptions,
): SourceIngestInput {
  const sourceKind = options.sourceKind ?? 'structured-record';
  const stableKey = options.stableKey ?? 'roster.test.structured-record';
  const body = JSON.stringify(options.payload ?? { stableKey });
  return {
    requestKey: `roster-test/${sourceKind}/${stableKey}`,
    source: options.workspacePath === undefined
      ? { kind: sourceKind, stableKey }
      : { kind: 'workspace-file', workspacePath: options.workspacePath },
    bytes: Buffer.from(body, 'utf8'),
    labels: [{ workspace: workspaceId }],
    privacy: 'internal',
    // The product ties `brain-structured` trust to a structured record; a
    // workspace file is host-asserted. Getting this wrong is refused by the
    // contract, which is itself proof the fixture rides the real path.
    trust: options.workspacePath === undefined ? 'brain-structured' : 'host-asserted',
    actor: {
      actorId: 'roster-test-fixture',
      assurance: 'host-attested',
      host: 'codex',
      sessionId: 'structured-record-fixture',
    },
    mediaType: options.workspacePath === undefined ? 'application/json' : 'text/markdown',
    provenance: { fixture: 'structured-record-fixture', stable_key: stableKey },
  };
}

// Mints (idempotently, on the request key) one immutable source version through
// the production ingest path and returns its id. The durable intent is verified
// on every call, so a corrupt or partially-written lifecycle state can never
// silently back a citation test.
export async function mintStructuredRecordVersion(
  adminUrl: string,
  options: MintOptions = {},
): Promise<string> {
  const identity = await adoptWorkspaceIdentity(adminUrl);
  const pool = createVerifiedBrainPool({
    connectionString: adminUrl,
    authority: identity.authority,
    databaseAuthorityId: identity.databaseAuthorityId,
  });
  try {
    const store = new MemoryBrainObjectStore(identity.authority.namespaceFingerprint);
    const result = await ingestBrainSource(
      { pool, objectStore: store },
      ingestInput(identity.authority.workspaceId, options),
    );
    const intent = await readBrainIngestIntent(pool, result.intentId);
    if (intent === null || intent.databaseIntegrity !== 'verified') {
      throw new Error(
        `structured-record fixture minted a citation whose durable intent is ${intent?.databaseIntegrity ?? 'absent'}`,
      );
    }
    return result.sourceVersionId;
  } finally {
    await pool.end();
  }
}

// A citation that resolves to a REAL source version whose logical source is not
// a structured record — the RBC03 case. `workspace-file` is the origin kind the
// product uses for authored files, so this is a real, product-possible source.
export async function mintWorkspaceFileVersion(
  adminUrl: string,
  workspacePath = 'fixtures/not-a-structured-record.md',
): Promise<string> {
  return await mintStructuredRecordVersion(adminUrl, {
    stableKey: workspacePath,
    workspacePath,
  });
}

// A well-formed citation that does not exist at all — the RBC02 case.
export function unknownSourceVersionId(seed = 'roster.test.unknown'): string {
  return `sha256:${createHash('sha256').update(`unknown-source-version/${seed}`, 'utf8').digest('hex')}`;
}
