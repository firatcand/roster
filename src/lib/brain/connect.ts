import type pg from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';
import {
  BRAIN_ENV_BINDING,
  createRolePool,
  resolveRoleUrl,
  type PersistenceRole,
} from '../persistence/pool.ts';
import { EXIT_ERROR, isRosterError, RosterError } from '../errors.ts';
import { readWorkspaceRegistry } from '../workspace-registry.ts';
import { isWorkspaceFailure, workspaceFailure } from '../workspace-diagnostics.ts';
import {
  assertBrainActivationComplete,
  assertBrainAdminCredential,
  BRAIN_ACTIVATION_ENV,
} from '../brain-activation-config.ts';
import type { BrainRotationMode } from '../brain-args.ts';
import { deriveWorkspaceRuntimeRoleName, RUNTIME_ROLE } from './roles.ts';
import {
  bootstrapBrainWorkspaceAuthority,
  createDiagnosticBrainPool,
  createVerifiedBrainPool as createAuthorityVerifiedBrainPool,
  deriveBrainWorkspaceAuthority,
  type BrainAuthorityBootstrapResult,
  type BrainWorkspaceAuthority,
  type DiagnosticBrainPool,
  type VerifiedBrainPool,
} from './workspace-authority.ts';

export type BrainRole = PersistenceRole;

export function resolveBrainUrl(role: BrainRole): string {
  return resolveRoleUrl(BRAIN_ENV_BINDING, role);
}

export function createBrainPool(role: BrainRole, urlOverride?: string): pg.Pool {
  return createRolePool(BRAIN_ENV_BINDING, role, urlOverride);
}

function createVerifiedBrainPool(
  role: BrainRole,
  authority: BrainWorkspaceAuthority,
  urlOverride?: string,
  databaseAuthorityId?: string,
): VerifiedBrainPool {
  return createAuthorityVerifiedBrainPool({
    connectionString: urlOverride ?? resolveBrainUrl(role),
    authority,
    ...(databaseAuthorityId === undefined ? {} : { databaseAuthorityId }),
  });
}

function requireBrainConfig(cwd: string) {
  const registry = readWorkspaceRegistry(cwd).registry;
  if (registry.brain === undefined) {
    throw workspaceFailure(
      'BRAIN_NOT_CONFIGURED',
      'This workspace has no tracked Brain configuration.',
      'Add the non-secret brain block to roster.yaml before using its database.',
      { path: 'roster.yaml' },
    );
  }
  return { workspaceId: registry.workspace_id, brain: registry.brain };
}

function runtimeCredentialFailure(
  expectedRole: string,
  secretsPath: string,
  reason:
    | 'missing'
    | 'malformed'
    | 'role-mismatch'
    | 'password-invalid'
    | 'verification-failed'
    | ConnectionParameterRejection,
): RosterError {
  return new RosterError({
    header: 'Brain runtime credential rejected',
    body: `The ambient ROSTER_BRAIN_URL does not satisfy this workspace runtime-role contract. Expected role "${expectedRole}" from Infisical path "${secretsPath}".`,
    remedy: 'Store a PostgreSQL URL with the expected role and a 43–128 character base64url password under the tracked Infisical path, then retry.',
    exitCode: EXIT_ERROR,
    code: 'BRAIN_RUNTIME_CREDENTIAL_INVALID',
    details: {
      reason,
      role_name: expectedRole,
      secrets_path: secretsPath,
    },
  });
}

function resolveRuntimeCredential(expectedRole: string, secretsPath: string): {
  connectionString: string;
  password: string;
} {
  const connectionString = process.env[BRAIN_ENV_BINDING.runtime];
  if (typeof connectionString !== 'string' || connectionString.length === 0) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'missing');
  }
  let parsed: URL;
  let username: string;
  let password: string;
  try {
    parsed = new URL(connectionString);
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'malformed');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'malformed');
  }
  if (username !== expectedRole) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'role-mismatch');
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(password)) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'password-invalid');
  }
  return { connectionString, password };
}

export function resolveBrainDoctorRoleName(cwd: string, roleBase: string = RUNTIME_ROLE): string {
  try {
    const workspace = requireBrainConfig(cwd);
    return deriveWorkspaceRuntimeRoleName(workspace.workspaceId, roleBase);
  } catch (error) {
    if (isWorkspaceFailure(error) && error.code === 'WORKSPACE_NOT_FOUND') return roleBase;
    throw error;
  }
}

// #356: the runtime seam every Brain runtime verb should open. Authority is
// derived from the tracked workspace record, so complete Brain configuration
// (including the S3 namespace the fingerprint covers) is structurally required
// before a single evidence row can be written. Callers close it in `finally`.
export function openVerifiedRuntimePool(
  cwd: string,
  roleBase: string = RUNTIME_ROLE,
): VerifiedBrainPool {
  const workspace = assertBrainActivationComplete(cwd, 'runtime');
  const authority = deriveBrainWorkspaceAuthority(workspace.workspaceId, workspace.brain);
  const expectedRole = deriveWorkspaceRuntimeRoleName(workspace.workspaceId, roleBase);
  const credential = resolveRuntimeCredential(expectedRole, workspace.brain.secrets_path);
  return createVerifiedBrainPool('runtime', authority, credential.connectionString);
}

// #383: `ingest` and every other administrative Brain verb run on the admin
// credential — the runtime role structurally holds no INSERT on the protected
// 011/012 lifecycle tables — but still through verified workspace authority.
export function openVerifiedAdminPool(cwd: string): VerifiedBrainPool {
  const workspace = assertBrainActivationComplete(cwd, 'admin');
  const authority = deriveBrainWorkspaceAuthority(workspace.workspaceId, workspace.brain);
  return createVerifiedBrainPool('admin', authority);
}

export function openBrainDiagnosticPool(cwd: string): DiagnosticBrainPool {
  const workspace = assertBrainActivationComplete(cwd, 'admin');
  const authority = deriveBrainWorkspaceAuthority(workspace.workspaceId, workspace.brain);
  return createDiagnosticBrainPool({
    connectionString: resolveBrainUrl('admin'),
    authority,
  });
}

type InitializeCleanBrainOptions = {
  cwd: string;
  adminUrl?: string;
  role?: string;
};

type InitializeCleanBrainResult = {
  bootstrap: BrainAuthorityBootstrapResult;
  adminRole: string;
};

export async function initializeCleanBrain(
  options: InitializeCleanBrainOptions,
): Promise<InitializeCleanBrainResult> {
  const workspace = assertBrainActivationComplete(options.cwd, 'admin+runtime');
  const authority = deriveBrainWorkspaceAuthority(workspace.workspaceId, workspace.brain);
  const roleBase = options.role ?? RUNTIME_ROLE;
  const expectedRole = deriveWorkspaceRuntimeRoleName(workspace.workspaceId, roleBase);
  const runtimeCredential = resolveRuntimeCredential(expectedRole, workspace.brain.secrets_path);
  if (options.adminUrl === undefined) assertBrainAdminCredential(workspace.brain.secrets_path);
  const adminUrl = options.adminUrl ?? resolveBrainUrl('admin');
  const bootstrapPool = createBrainPool('admin', adminUrl);
  let bootstrap: BrainAuthorityBootstrapResult;
  try {
    bootstrap = await bootstrapBrainWorkspaceAuthority(
      bootstrapPool,
      authority,
      { runtimeRole: roleBase, runtimePassword: runtimeCredential.password },
    );
  } finally {
    await bootstrapPool.end();
  }

  const verifiedAdminPool = createVerifiedBrainPool(
    'admin',
    authority,
    adminUrl,
    bootstrap.databaseAuthorityId,
  );
  let adminRole: string;
  try {
    adminRole = (await verifiedAdminPool.query<{ u: string }>(
      'SELECT quote_ident(current_user) AS u',
    )).rows[0]!.u;
  } finally {
    await verifiedAdminPool.end();
  }

  const verifiedRuntimePool = createVerifiedBrainPool(
    'runtime',
    authority,
    runtimeCredential.connectionString,
    bootstrap.databaseAuthorityId,
  );
  try {
    const runtimeRole = (await verifiedRuntimePool.query<{ u: string }>(
      'SELECT current_user AS u',
    )).rows[0]?.u;
    if (runtimeRole !== expectedRole) {
      throw runtimeCredentialFailure(expectedRole, workspace.brain.secrets_path, 'verification-failed');
    }
  } catch (error) {
    if (isRosterError(error)) throw error;
    throw runtimeCredentialFailure(expectedRole, workspace.brain.secrets_path, 'verification-failed');
  } finally {
    await verifiedRuntimePool.end();
  }
  return { bootstrap, adminRole };
}

export { withPoolClient as withBrainClient } from '../persistence/pool.ts';

// --- runtime credential rotation (#383 AC-6) ---------------------------------

export type BrainRotationResult = {
  rotated: true;
  verified: true;
  roleName: string;
  path: BrainRotationMode;
  promoteFrom: string;
  promoteTo: string;
  secretsPath: string;
  unchangedCheck: boolean;
};

type StagedCredentialReason =
  | 'missing'
  | 'malformed'
  | 'role-mismatch'
  | 'password-invalid'
  | 'database-mismatch'
  | 'connection-override'
  | 'ambiguous-database'
  | 'unchanged';

// A PostgreSQL connection string is NOT a WHATWG URL: libpq query parameters
// OVERRIDE userinfo, so `postgresql://expected:NEW@host/db?password=OLD`
// authenticates as OLD and `?user=other` connects as another role entirely —
// values a WHATWG-only check would never see. Rotation must validate what pg
// will ACTUALLY use, or it can install NEW, then verify (or fail) against a
// different principal while telling the operator the staged value is live.
//
// So: parse with pg's own machinery, refuse any parameter that can override a
// connection component (conservatively — only an explicit allowlist survives),
// and refuse a database path pg and WHATWG read differently (`%2F` is decoded by
// one and retained by the other).
const ALLOWED_CONNECTION_PARAMS: ReadonlySet<string> = new Set(['sslmode', 'application_name']);

export type EffectiveConnectionParameters = {
  user: string;
  password: string;
  database: string;
};

export type ConnectionParameterRejection =
  | 'malformed'
  | 'connection-override'
  | 'ambiguous-database';

export function readEffectiveConnectionParameters(
  raw: string,
): EffectiveConnectionParameters | ConnectionParameterRejection {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'malformed';
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return 'malformed';
  for (const name of new Set(url.searchParams.keys())) {
    if (!ALLOWED_CONNECTION_PARAMS.has(name)) return 'connection-override';
  }
  // `%zz` makes decodeURIComponent throw URIError; that is a malformed URL, not
  // a crash, so it is classified here rather than escaping to the caller.
  let declaredUser: string;
  let declaredPassword: string;
  try {
    declaredUser = decodeURIComponent(url.username);
    declaredPassword = decodeURIComponent(url.password);
  } catch {
    return 'malformed';
  }

  let effective: ReturnType<typeof parseConnectionString>;
  try {
    effective = parseConnectionString(raw);
  } catch {
    return 'malformed';
  }
  const user = effective.user;
  const password = effective.password;
  const database = effective.database;
  if (typeof user !== 'string' || typeof password !== 'string' || typeof database !== 'string') {
    return 'malformed';
  }
  // Belt for any override spelling the allowlist above has not enumerated: what
  // pg resolves must equal what the userinfo plainly says.
  if (user !== declaredUser || password !== declaredPassword) {
    return 'connection-override';
  }
  // The database name must be one unambiguous path segment that pg and WHATWG
  // agree on: `%2F` is retained by pg and decoded by WHATWG, so a percent-encoded
  // path is refused rather than interpreted.
  const path = url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname;
  if (path.length === 0 || path.includes('/') || path.includes('%') || path !== database) {
    return 'ambiguous-database';
  }
  return { user, password, database };
}

// Neither the staged value nor any fragment of it is ever carried into an error:
// only the reason, the derived role name (already public output), the tracked
// secrets path, and the variable NAME.
function stagedCredentialFailure(
  expectedRole: string,
  secretsPath: string,
  reason: StagedCredentialReason,
): RosterError {
  return new RosterError({
    header: 'Staged Brain runtime credential rejected',
    body: `The staged ${BRAIN_ACTIVATION_ENV.stagedRuntimeUrl} does not satisfy this workspace runtime-role contract.`,
    remedy: `Stage a PostgreSQL URL for role "${expectedRole}" on the same database, with a 43–128 character base64url password, then retry.`,
    exitCode: EXIT_ERROR,
    code: 'BRAIN_ROTATION_STAGED_CREDENTIAL_INVALID',
    details: {
      reason,
      role_name: expectedRole,
      secrets_path: secretsPath,
      staged_env: BRAIN_ACTIVATION_ENV.stagedRuntimeUrl,
    },
  });
}

function rotationFailed(roleName: string, path: BrainRotationMode): RosterError {
  return new RosterError({
    header: 'Brain runtime credential rotation failed',
    body: 'The PostgreSQL server refused the runtime-role password change.',
    remedy: 'Reset the role with your provider’s own control, then rerun with --recovery-provider-reset.',
    exitCode: EXIT_ERROR,
    code: 'BRAIN_ROTATION_FAILED',
    details: { role_name: roleName, path },
  });
}

// The old password is already gone and Roster never possessed it, so there is
// nothing to roll back: say plainly that the staged value is now live.
function rotationVerificationFailed(roleName: string, path: BrainRotationMode): RosterError {
  return new RosterError({
    header: 'Brain runtime credential rotation could not be verified',
    body: `The password change was issued but the staged credential did not authenticate against the same Brain database.`,
    remedy: `The staged ${BRAIN_ACTIVATION_ENV.stagedRuntimeUrl} value is now the live credential — promote it in your secret store immediately, then run roster brain doctor.`,
    exitCode: EXIT_ERROR,
    code: 'BRAIN_ROTATION_VERIFICATION_FAILED',
    details: { role_name: roleName, path },
  });
}

function adminAuthorityUnavailable(
  roleName: string,
  reason: 'no-admin-option' | 'no-createrole',
): RosterError {
  return new RosterError({
    header: 'Brain admin authority over the runtime role is unavailable',
    body: 'This platform revoked the admin’s authority over the derived runtime role at initialization.',
    remedy: 'Reset the role with your provider’s own control, then run roster brain init --rotate-runtime-credential --recovery-provider-reset.',
    exitCode: EXIT_ERROR,
    code: 'BRAIN_ROTATION_ADMIN_AUTHORITY_UNAVAILABLE',
    details: { role_name: roleName, reason },
  });
}

type StagedCredential = { connectionString: string; password: string; database: string };

function resolveStagedCredential(expectedRole: string, secretsPath: string): StagedCredential {
  const raw = process.env[BRAIN_ACTIVATION_ENV.stagedRuntimeUrl];
  if (typeof raw !== 'string' || raw.length === 0) {
    throw stagedCredentialFailure(expectedRole, secretsPath, 'missing');
  }
  const effective = readEffectiveConnectionParameters(raw);
  if (typeof effective === 'string') {
    throw stagedCredentialFailure(expectedRole, secretsPath, effective);
  }
  if (effective.user !== expectedRole) {
    throw stagedCredentialFailure(expectedRole, secretsPath, 'role-mismatch');
  }
  // The staged value must satisfy the SHIPPED runtime-credential contract, in
  // every mode: a value that fails it would be rejected by every other verb the
  // moment the operator promotes it.
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(effective.password)) {
    throw stagedCredentialFailure(expectedRole, secretsPath, 'password-invalid');
  }
  return { connectionString: raw, password: effective.password, database: effective.database };
}

// The CURRENT url carries the same hazard: `?password=OLD` makes the
// differs-from-staged rule compare a value nothing authenticates with, and
// `?user=other` would ALTER whichever role pg actually connected as. Both are
// refused before a socket is opened rather than caught after.
function assertCurrentCredentialIsUnambiguous(
  connectionString: string,
  expectedRole: string,
  secretsPath: string,
): EffectiveConnectionParameters {
  const effective = readEffectiveConnectionParameters(connectionString);
  if (typeof effective === 'string') {
    // The precise verdict is the operator's only clue about WHICH part of their
    // URL pg would have read differently, so it is preserved rather than
    // flattened into a generic 'malformed'.
    throw runtimeCredentialFailure(expectedRole, secretsPath, effective);
  }
  if (effective.user !== expectedRole) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'role-mismatch');
  }
  return effective;
}

// Mode 2 only. A provider console reset issues a password in the PROVIDER's
// shape, which resolveRuntimeCredential would reject forever — so exactly one
// rule (the base64url shape) is relaxed, and only here. Role identity is still
// proven, and the staged value is still validated strictly.
function resolveInterimRuntimeCredential(expectedRole: string, secretsPath: string): {
  connectionString: string;
  password: string;
} {
  const connectionString = process.env[BRAIN_ENV_BINDING.runtime];
  if (typeof connectionString !== 'string' || connectionString.length === 0) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'missing');
  }
  let parsed: URL;
  let username: string;
  let password: string;
  try {
    parsed = new URL(connectionString);
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'malformed');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'malformed');
  }
  if (username !== expectedRole) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'role-mismatch');
  }
  if (password.length === 0 || password.length > 512 || /[\s\p{Cc}]/u.test(password)) {
    throw runtimeCredentialFailure(expectedRole, secretsPath, 'password-invalid');
  }
  return { connectionString, password };
}

function quotedLiteral(value: string): string {
  return "'" + value.replace(/'/gu, "''") + "'";
}

type RotationSession = {
  database: string;
  databaseAuthorityId: string;
  currentUser: string;
};

async function readRotationSession(pool: VerifiedBrainPool): Promise<RotationSession> {
  const row = (await pool.query<{ db: string; authority: string; user_name: string }>(
    `SELECT current_database() AS db,
            (SELECT database_authority_id FROM brain_meta.workspace_identity) AS authority,
            current_user AS user_name`,
  )).rows[0]!;
  return { database: row.db, databaseAuthorityId: row.authority, currentUser: row.user_name };
}

// The staged URL must address the SAME database — proven the way the codebase
// already proves it across two connection strings: the database NAME read from
// the live ALTER session, then the stamped database_authority_id re-verified on
// the staged connection. Host and port are deliberately not compared: managed
// Postgres exposes one database through several hostnames (pooler vs. direct),
// and host equality is unsound anyway (same host, different database passes it).
async function verifyRotatedCredential(
  staged: StagedCredential,
  authority: BrainWorkspaceAuthority,
  session: RotationSession,
  expectedRole: string,
  path: BrainRotationMode,
): Promise<void> {
  const pool = createVerifiedBrainPool(
    'runtime',
    authority,
    staged.connectionString,
    session.databaseAuthorityId,
  );
  try {
    const user = (await pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u;
    if (user !== expectedRole) throw rotationVerificationFailed(expectedRole, path);
  } catch (error) {
    if (isRosterError(error)) throw error;
    throw rotationVerificationFailed(expectedRole, path);
  } finally {
    await pool.end();
  }
}

type RotateOptions = {
  cwd: string;
  mode: BrainRotationMode;
  role?: string;
};

export async function rotateWorkspaceRuntimeCredential(
  options: RotateOptions,
): Promise<BrainRotationResult> {
  const roleBase = options.role ?? RUNTIME_ROLE;
  const workspace = assertBrainActivationComplete(
    options.cwd,
    options.mode === 'admin-alter' ? 'admin' : 'runtime',
  );
  const authority = deriveBrainWorkspaceAuthority(workspace.workspaceId, workspace.brain);
  const expectedRole = deriveWorkspaceRuntimeRoleName(workspace.workspaceId, roleBase);
  const secretsPath = workspace.brain.secrets_path;

  const result: BrainRotationResult = {
    rotated: true,
    verified: true,
    roleName: expectedRole,
    path: options.mode,
    promoteFrom: BRAIN_ACTIVATION_ENV.stagedRuntimeUrl,
    promoteTo: BRAIN_ENV_BINDING.runtime,
    secretsPath,
    // Mode 3 never learns the current password, so the differs-from-current rule
    // cannot be applied — say so rather than implying it held.
    unchangedCheck: options.mode !== 'admin-alter',
  };

  if (options.mode === 'admin-alter') {
    await rotateThroughAdmin(authority, expectedRole, secretsPath);
    return result;
  }
  await rotateAsRuntimeSelf(options.mode, authority, expectedRole, secretsPath);
  return result;
}

// Modes 1 and 2: an ordinary PostgreSQL role may ALWAYS change its OWN password,
// so no CREATEROLE, ADMIN OPTION, or superuser is involved and stripCreatorGrant's
// one-way door is irrelevant.
async function rotateAsRuntimeSelf(
  mode: Exclude<BrainRotationMode, 'admin-alter'>,
  authority: BrainWorkspaceAuthority,
  expectedRole: string,
  secretsPath: string,
): Promise<void> {
  const resolved = mode === 'provider-reset-adopt'
    ? resolveInterimRuntimeCredential(expectedRole, secretsPath)
    : resolveRuntimeCredential(expectedRole, secretsPath);
  const current = {
    connectionString: resolved.connectionString,
    password: assertCurrentCredentialIsUnambiguous(
      resolved.connectionString,
      expectedRole,
      secretsPath,
    ).password,
  };
  const staged = resolveStagedCredential(expectedRole, secretsPath);
  if (current.password === staged.password) {
    throw stagedCredentialFailure(expectedRole, secretsPath, 'unchanged');
  }
  const pool = createVerifiedBrainPool('runtime', authority, current.connectionString);
  let session: RotationSession;
  try {
    session = await readRotationSession(pool);
    if (session.currentUser !== expectedRole) {
      throw runtimeCredentialFailure(expectedRole, secretsPath, 'verification-failed');
    }
    if (session.database !== staged.database) {
      throw stagedCredentialFailure(expectedRole, secretsPath, 'database-mismatch');
    }
    try {
      await pool.query(`ALTER ROLE CURRENT_USER PASSWORD ${quotedLiteral(staged.password)}`);
    } catch {
      throw rotationFailed(expectedRole, mode);
    }
  } finally {
    await pool.end();
  }
  await verifyRotatedCredential(staged, authority, session, expectedRole, mode);
}

// Mode 3: kept for self-hosted PostgreSQL and stock-PG16 deployments where the
// admin still holds authority over the derived role. Absent authority is REFUSED
// before the ALTER is attempted, so a raw "permission denied for role …" never
// reaches the transcript and the failure keeps a stable code.
async function rotateThroughAdmin(
  authority: BrainWorkspaceAuthority,
  expectedRole: string,
  secretsPath: string,
): Promise<void> {
  const staged = resolveStagedCredential(expectedRole, secretsPath);
  const pool = createVerifiedBrainPool('admin', authority);
  let session: RotationSession;
  try {
    session = await readRotationSession(pool);
    const registered = await pool.query(
      `SELECT 1 FROM brain_meta.runtime_roles WHERE rolname = $1`,
      [expectedRole],
    );
    if ((registered.rowCount ?? 0) !== 1) {
      throw adminAuthorityUnavailable(expectedRole, 'no-admin-option');
    }
    if (session.database !== staged.database) {
      throw stagedCredentialFailure(expectedRole, secretsPath, 'database-mismatch');
    }
    const capability = (await pool.query<{
      is_superuser: boolean;
      can_create_role: boolean;
      has_admin_option: boolean;
    }>(
      `SELECT
         (SELECT r.rolsuper      FROM pg_roles r WHERE r.rolname = current_user) AS is_superuser,
         (SELECT r.rolcreaterole FROM pg_roles r WHERE r.rolname = current_user) AS can_create_role,
         EXISTS (SELECT 1 FROM pg_auth_members am
                   JOIN pg_roles gr ON gr.oid = am.roleid
                   JOIN pg_roles mr ON mr.oid = am.member
                  WHERE gr.rolname = $1 AND mr.rolname = current_user AND am.admin_option) AS has_admin_option`,
      [expectedRole],
    )).rows[0]!;
    if (!capability.is_superuser) {
      // PG16: a CREATEROLE role may alter only roles it holds ADMIN OPTION on.
      if (!capability.can_create_role) throw adminAuthorityUnavailable(expectedRole, 'no-createrole');
      if (!capability.has_admin_option) throw adminAuthorityUnavailable(expectedRole, 'no-admin-option');
    }
    try {
      await pool.query(
        `ALTER ROLE "${expectedRole}" PASSWORD ${quotedLiteral(staged.password)}`,
      );
    } catch {
      throw rotationFailed(expectedRole, 'admin-alter');
    }
  } finally {
    await pool.end();
  }
  await verifyRotatedCredential(staged, authority, session, expectedRole, 'admin-alter');
}
