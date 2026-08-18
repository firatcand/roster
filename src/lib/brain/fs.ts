import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, writeSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import type pg from 'pg';
import { RosterError, EXIT_ERROR } from '../errors.ts';
import { readCappedFileSync } from '../bounded-read.ts';
import { MAX_SOURCE_BYTES } from './source-contracts.ts';
import { assertSafeSegment } from '../persistence/safe-path.ts';
import { createS3FileStore, ConditionalWriteFailed, type FileStore } from './s3.ts';
import { createS3NetworkBoundary, type S3NetworkPolicyDeps } from './s3-network-policy.ts';
import type { BrainObjectStoreConfig } from './object-store.ts';

export { assertSafeSegment };

// #364 (§11-A2): the input file of `fs put` is an argv-granted external read —
// the grant is the exact path the host wrote onto the CLI (bounded-read.ts:36).
// It is read through the SAME capped reader as `run report`/`declare-artifact`
// (bounded, symlink-tolerant on a host-named path, abandons an unbounded pipe at
// cap+1) with an explicit 64 MiB ceiling — the Roster-wide single-blob limit —
// instead of an unbounded readFileSync that would buffer a multi-GiB file whole.
export const MAX_BRAIN_FS_PUT_BYTES = MAX_SOURCE_BYTES;

// #364 (§11-A2/§12-B2): the LEAF-SAFE confined writer for `fs get` output. This
// module OWNS the write discipline — O_NOFOLLOW refuses a planted symlink at the
// destination leaf (a hostile symlink can never divert the fetched bytes to an
// out-of-band path), O_CREAT|O_TRUNC creates or overwrites a regular file. When
// `--out` is OMITTED the destination is the default `./<filename>` confined to
// the current directory: the filename is an assertSafeSegment (no '/' or '..'),
// so its resolved parent must equal the cwd. An explicit `--out` is the granted
// case — any directory the operator names — but still leaf-symlink-safe.
// NB2: O_NOFOLLOW is the kernel-atomic leaf-symlink refusal, but it is not
// defined on every platform (notably Windows). Rather than SILENTLY drop the
// protection when the constant is absent, `HAS_O_NOFOLLOW` records its absence
// so a best-effort pre-open lstat guard runs instead — documented, not hidden.
const HAS_O_NOFOLLOW = (fsConstants.O_NOFOLLOW ?? 0) !== 0;
// r2 blocker 4: O_NONBLOCK (where available) keeps the OPEN itself from
// blocking on a planted FIFO — a reader-less FIFO fails the write-open with
// ENXIO immediately, and a FIFO that has a reader is caught by the fstat
// regular-file re-proof below. On a regular file O_NONBLOCK is inert.
const OUTPUT_WRITE_FLAGS =
  fsConstants.O_WRONLY
  | fsConstants.O_CREAT
  | fsConstants.O_TRUNC
  | (fsConstants.O_NOFOLLOW ?? 0)
  | (fsConstants.O_NONBLOCK ?? 0);

function outputUnsafe(header: string, body: string): RosterError {
  return new RosterError({
    header,
    body,
    remedy: 'Remove the link or choose a different --out path, then retry.',
    exitCode: EXIT_ERROR,
    code: 'BRAIN_FS_OUTPUT_UNSAFE',
  });
}

function writeOutputLeafSafe(outPath: string, granted: boolean, bytes: Buffer): void {
  if (!granted && dirname(outPath) !== process.cwd()) {
    throw new RosterError({
      header: 'Refusing to write the fetched file outside the current directory',
      body: 'The default output path must resolve to a file in the current directory.',
      remedy: "Pass an explicit '--out <path>' to write elsewhere.",
      exitCode: EXIT_ERROR,
      code: 'BRAIN_FS_OUTPUT_UNSAFE',
    });
  }
  // On a platform without O_NOFOLLOW the open cannot refuse a symlink leaf, so a
  // best-effort lstat check does it explicitly (TOCTOU-racy, but never silently
  // following a link). Where O_NOFOLLOW exists, the open itself is authoritative.
  if (!HAS_O_NOFOLLOW) {
    try {
      if (lstatSync(outPath).isSymbolicLink()) {
        throw outputUnsafe(
          'Refusing to write the fetched file through a symlink',
          'The output path is a symbolic link; a symlink at the destination is never followed.',
        );
      }
    } catch (err) {
      if (err instanceof RosterError) throw err;
      // ENOENT is expected (fresh file); any other stat error surfaces as-is.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  let fd: number;
  try {
    fd = openSync(outPath, OUTPUT_WRITE_FLAGS, 0o644);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw outputUnsafe(
        'Refusing to write the fetched file through a symlink',
        'The output path is a symbolic link; a symlink at the destination is never followed.',
      );
    }
    // ENXIO: a reader-less FIFO under O_NONBLOCK — a non-regular destination.
    if (code === 'ENXIO') {
      throw outputUnsafe(
        'Refusing to write the fetched file to a non-regular destination',
        'The output path is not a regular file (a FIFO or device); fetched bytes are never diverted through one.',
      );
    }
    throw err;
  }
  try {
    // r2 blocker 4: the descriptor must prove a REGULAR file (the
    // evidence-read.ts house pattern) — a FIFO with a reader, a device, or any
    // other non-regular leaf opened successfully is refused before a byte is
    // written.
    if (!fstatSync(fd).isFile()) {
      throw outputUnsafe(
        'Refusing to write the fetched file to a non-regular destination',
        'The output path is not a regular file (a FIFO or device); fetched bytes are never diverted through one.',
      );
    }
    writeAllSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

// r2 blocker 5: the write loop with an explicit ZERO-PROGRESS guard. writeSync
// may write fewer bytes than requested (loop to completion), but a return of 0
// means no forward progress is possible — refusing immediately keeps the loop
// finite and BRAIN_FS_OUTPUT_INCOMPLETE reachable. Exported with an injectable
// writeSync seam so the partial/zero paths are unit-provable.
export function writeAllSync(
  fd: number,
  bytes: Buffer,
  writeFn: (fd: number, buffer: Buffer, offset: number, length: number) => number = writeSync,
): number {
  let written = 0;
  while (written < bytes.length) {
    const n = writeFn(fd, bytes, written, bytes.length - written);
    if (n <= 0) {
      throw new RosterError({
        header: 'Incomplete write of the fetched file',
        body: `Wrote ${written} of ${bytes.length} bytes before the write stopped making progress.`,
        remedy: 'Check available disk space and retry.',
        exitCode: EXIT_ERROR,
        code: 'BRAIN_FS_OUTPUT_INCOMPLETE',
      });
    }
    written += n;
  }
  return written;
}

// The `brain fs` verbs: S3 holds the bytes, the brain.files ledger records every
// event. Files hang off the brain's existing kind/slug entity taxonomy, so a
// mounted document is reachable through everything the brain already exposes.

export type FileAddress = { kind: string; slug: string; filename: string };
export type FilesTarget = { bucket: string; prefix: string };

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function deriveKey(prefix: string, addr: FileAddress): string {
  return `${prefix}files/${addr.kind}/${addr.slug}/${addr.filename}`;
}

export function sourceUri(bucket: string, key: string): string {
  return `s3://${bucket}/${key}`;
}

// #383: the file store is derived from the TRACKED roster.yaml namespace, never
// from brain_meta.config — that setter is fail-closed and the tracked namespace
// is the one the workspace-authority fingerprint covers. deriveKey concatenates
// the prefix verbatim, so a tracked root_prefix (never trailing-slashed) gains
// the separator here and existing keys stay byte-identical.
export function brainFilesTarget(config: BrainObjectStoreConfig): FilesTarget {
  return {
    bucket: config.bucket,
    prefix: config.rootPrefix === undefined ? '' : `${config.rootPrefix}/`,
  };
}

// The tracked namespace is dialed through the SAME exact-origin boundary the
// content-addressed object store uses (#383, §1.1(c)): deriveS3Origin fails
// closed on a plaintext or userinfo-bearing endpoint and on a missing region,
// the guarded lookup refuses a non-global or rebinding DNS answer, and the
// handler refuses any protocol/host/port/Host-header drift the SDK introduces.
export async function createBrainFilesStore(
  config: BrainObjectStoreConfig,
  deps: S3NetworkPolicyDeps = {},
): Promise<FileStore> {
  const { requestHandler } = createS3NetworkBoundary(config, deps);
  return await createS3FileStore(
    {
      bucket: config.bucket,
      region: config.region,
      endpoint: config.endpoint ?? null,
      prefix: brainFilesTarget(config).prefix,
      forcePathStyle: config.forcePathStyle,
    },
    process.env,
    { requestHandler },
  );
}

// The advisory-lock key for a file address. put and rm serialize on this so a
// concurrent pair can't interleave their S3 write/delete with the other's
// ledger commit. It is the ADDRESS (not the source_path URI) because rm must
// lock BEFORE it reads the head — and the head's URI is unknown until read, and
// may sit under an old bucket after a config change.
function addressLockKey(kind: string, slug: string, filename: string): string {
  return `brain.files:${kind}/${slug}/${filename}`;
}

// Extensions we chunk + index. Everything else is stored as an opaque pointer.
const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.text', '.csv', '.tsv', '.json', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.log', '.rst', '.ini', '.toml', '.conf',
]);

const CONTENT_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.text': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.log': 'text/plain',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.zip': 'application/zip',
};

function contentTypeFor(filename: string): string {
  return CONTENT_TYPES[extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

// Indexable = a text extension AND no NUL byte in the first 8 KiB (a cheap
// binary sniff). Kept as a pure predicate for the extraction pipeline's own
// sniffing; `fs put` no longer chunks anything (#383 §7.4). Removal, if it stays
// unused, is #363's.
export function isIndexableText(filename: string, bytes: Buffer): boolean {
  if (!TEXT_EXTS.has(extname(filename).toLowerCase())) return false;
  const window = bytes.subarray(0, 8192);
  return !window.includes(0);
}

export type PutSpec = {
  kind: string;
  slug: string;
  file: string;
  filename?: string;
  actor?: string;
};

export type PutFileResult = {
  op: 'put';
  s3Key: string;
  sourcePath: string;
  contentHash: string;
  sizeBytes: number;
  entityExists: boolean;
  supersededUri: string | null;
};

// Store bytes in object storage (durable first), then record the ledger row in
// one transaction. Object-first means nothing in the ledger can point at bytes
// that never landed; a crash between the two leaves an object with no ledger
// row, which the file-drift check surfaces and a re-run heals.
//
// #383 (§7.4): `fs put` no longer chunk-indexes. Extraction and indexing belong
// to `roster brain ingest` (the 012 extraction pipeline), which cites an
// immutable source version; a ledger-only put writes no brain.mounts and no
// brain.documents rows, so `mount_id` is always NULL here. The column and the
// legacy mount tables stay until #363 removes them.
export async function putFile(
  client: pg.PoolClient | pg.Client,
  store: FileStore,
  target: FilesTarget,
  spec: PutSpec,
): Promise<PutFileResult> {
  const filename = spec.filename ?? basename(spec.file);
  assertSafeSegment('kind', spec.kind);
  assertSafeSegment('slug', spec.slug);
  assertSafeSegment('filename', filename);

  const localPath = resolve(spec.file);
  const read = readCappedFileSync(localPath, MAX_BRAIN_FS_PUT_BYTES);
  if (read.state === 'unreadable') {
    throw new RosterError({
      header: `Cannot read ${spec.kind}/${spec.slug}/${filename}`,
      body: `The file '${spec.file}' could not be read: ${read.error}.`,
      remedy: 'Check the path and permissions, then retry.',
      exitCode: EXIT_ERROR,
      code: 'BRAIN_FS_INPUT_UNREADABLE',
    });
  }
  if (read.state === 'over-cap') {
    throw new RosterError({
      header: `File too large for ${spec.kind}/${spec.slug}/${filename}`,
      body: `The input exceeds the ${MAX_BRAIN_FS_PUT_BYTES}-byte (64 MiB) limit for a single brain file.`,
      remedy: 'Split or compress the file, then retry.',
      exitCode: EXIT_ERROR,
      code: 'BRAIN_FS_INPUT_TOO_LARGE',
    });
  }
  const bytes = read.bytes;
  const key = deriveKey(target.prefix, { kind: spec.kind, slug: spec.slug, filename });
  const uri = sourceUri(target.bucket, key);
  const contentHash = sha256(bytes);
  const contentType = contentTypeFor(filename);

  await client.query('BEGIN');
  try {
    // Take the per-address advisory lock BEFORE the S3 write, so the whole
    // operation (S3 put + ledger insert) serializes per address against both
    // other puts AND concurrent rm. Without this, two concurrent writers to one
    // address could order their S3 write/delete and ledger commit differently,
    // leaving current_files pointing at bytes not in S3. The lock is
    // cluster-wide (serializes across processes); it is released at COMMIT. The
    // trade-off — an open txn spanning the S3 call — only contends for
    // concurrent writers to the SAME file, which is rare.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      addressLockKey(spec.kind, spec.slug, filename),
    ]);

    // Conditional write: create-only if absent, CAS against the live etag if it
    // already exists — so we never clobber a concurrent writer's object.
    const live = await store.head(key);
    let etag: string;
    try {
      const put = live
        ? await store.put(key, bytes, { ifMatch: live.etag, contentType })
        : await store.put(key, bytes, { ifNoneMatch: '*', contentType });
      etag = put.etag;
    } catch (err) {
      if (err instanceof ConditionalWriteFailed) {
        throw new RosterError({
          header: `Concurrent write to ${spec.kind}/${spec.slug}/${filename}`,
          body: `The S3 object changed while this put was in flight.`,
          remedy: `Re-run 'roster brain fs put' to retry.`,
          exitCode: EXIT_ERROR,
        });
      }
      throw err;
    }

    // Config-change guard: if this address' previous current row lived at a
    // DIFFERENT source_path (bucket/prefix changed), tombstone the old URI in the
    // same transaction. The view already self-corrects on the address, but the
    // explicit tombstone keeps the ledger honest and lets doctor flag the now
    // orphaned old S3 object.
    const prev = await client.query<{ source_path: string; bucket: string; s3_key: string }>(
      `SELECT source_path, bucket, s3_key FROM brain.current_files
        WHERE kind = $1 AND slug = $2 AND filename = $3`,
      [spec.kind, spec.slug, filename],
    );
    let supersededUri: string | null = null;
    if (prev.rowCount !== 0 && prev.rows[0]!.source_path !== uri) {
      const old = prev.rows[0]!;
      supersededUri = old.source_path;
      await client.query(
        `INSERT INTO brain.files (kind, slug, filename, op, source_path, bucket, s3_key, actor)
         VALUES ($1, $2, $3, 'rm', $4, $5, $6, $7)`,
        [spec.kind, spec.slug, filename, old.source_path, old.bucket, old.s3_key, spec.actor ?? null],
      );
    }

    await client.query(
      `INSERT INTO brain.files
         (kind, slug, filename, op, source_path, bucket, s3_key, size_bytes, content_hash, etag, content_type, mount_id, actor)
       VALUES ($1, $2, $3, 'put', $4, $5, $6, $7, $8, $9, $10, NULL, $11)`,
      [spec.kind, spec.slug, filename, uri, target.bucket, key, bytes.length, contentHash, etag, contentType, spec.actor ?? null],
    );

    const ent = await client.query(
      `SELECT 1 FROM brain.entities WHERE kind = $1 AND slug = $2 LIMIT 1`,
      [spec.kind, spec.slug],
    );
    const entityExists = ent.rowCount !== 0;

    await client.query('COMMIT');
    return {
      op: 'put',
      s3Key: key,
      sourcePath: uri,
      contentHash,
      sizeBytes: bytes.length,
      entityExists,
      supersededUri,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

export type GetSpec = {
  kind: string;
  slug: string;
  filename: string;
  out?: string;
  expectedBucket?: string;
};
export type GetFileResult = { outPath: string; hashMatches: boolean; bytes: number };

function notFound(addr: FileAddress): RosterError {
  return new RosterError({
    header: `No current file ${addr.kind}/${addr.slug}/${addr.filename}`,
    body: `The brain has no current (non-removed) file at that address.`,
    remedy: `List files with 'roster brain fs ls --kind ${addr.kind} --slug ${addr.slug}'.`,
    exitCode: EXIT_ERROR,
  });
}

// Reads run under the SAME per-address advisory lock as put/rm, held across the
// S3 fetch. So a concurrent rm can't delete the object between the head read and
// the fetch: get either sees the current bytes or (if rm won the lock first) the
// tombstone → a clean "no current file". A null fetch UNDER the lock therefore
// means genuine drift (the object vanished out-of-band), not a lost race — which
// is what makes the "run doctor" message trustworthy.
export async function getFile(
  client: pg.PoolClient | pg.Client,
  store: FileStore,
  spec: GetSpec,
): Promise<GetFileResult> {
  const addr = { kind: spec.kind, slug: spec.slug, filename: spec.filename };
  return withAddressLock(client, spec.kind, spec.slug, spec.filename, async () => {
    const row = await client.query<{ s3_key: string; content_hash: string | null; bucket: string }>(
      `SELECT s3_key, content_hash, bucket FROM brain.current_files
        WHERE kind = $1 AND slug = $2 AND filename = $3`,
      [spec.kind, spec.slug, spec.filename],
    );
    if (row.rowCount === 0) throw notFound(addr);
    // #383: the store is bound to the TRACKED namespace, so a ledger row left
    // behind by a previously-configured bucket is refused precisely instead of
    // being read out of a foreign namespace. The bucket name is never echoed.
    if (spec.expectedBucket !== undefined && row.rows[0]!.bucket !== spec.expectedBucket) {
      throw new RosterError({
        header: `File ${spec.kind}/${spec.slug}/${spec.filename} lives outside this workspace namespace`,
        body: 'The ledger records this file under an object-storage namespace this workspace no longer declares.',
        remedy: 'Re-upload the file into the tracked brain.storage namespace, or restore the previous tracked namespace.',
        exitCode: EXIT_ERROR,
        code: 'BRAIN_FS_FOREIGN_BUCKET',
        details: { kind: spec.kind, slug: spec.slug, filename: spec.filename },
      });
    }

    const obj = await store.get(row.rows[0]!.s3_key);
    if (obj === null) {
      throw new RosterError({
        header: `File bytes missing for ${spec.kind}/${spec.slug}/${spec.filename}`,
        body: `The ledger has this file but the S3 object is gone (drift).`,
        remedy: `Run 'roster brain doctor' to reconcile.`,
        exitCode: EXIT_ERROR,
      });
    }

    const outPath = resolve(spec.out ?? `./${spec.filename}`);
    writeOutputLeafSafe(outPath, spec.out !== undefined, obj.body);
    const hashMatches = row.rows[0]!.content_hash === sha256(obj.body);
    return { outPath, hashMatches, bytes: obj.body.length };
  });
}

export type FileEntry = {
  kind: string;
  slug: string;
  filename: string;
  sourcePath: string;
  sizeBytes: number | null;
  indexed: boolean;
};

export async function listFiles(
  client: pg.PoolClient | pg.Client,
  filter: { kind?: string; slug?: string },
): Promise<FileEntry[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.kind !== undefined) {
    params.push(filter.kind);
    where.push(`kind = $${params.length}`);
  }
  if (filter.slug !== undefined) {
    params.push(filter.slug);
    where.push(`slug = $${params.length}`);
  }
  const r = await client.query<{
    kind: string;
    slug: string;
    filename: string;
    source_path: string;
    size_bytes: string | null;
    mount_id: string | null;
  }>(
    `SELECT kind, slug, filename, source_path, size_bytes, mount_id
       FROM brain.current_files
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY kind, slug, filename`,
    params,
  );
  return r.rows.map((row) => ({
    kind: row.kind,
    slug: row.slug,
    filename: row.filename,
    sourcePath: row.source_path,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    indexed: row.mount_id !== null,
  }));
}

export type RmSpec = { kind: string; slug: string; filename: string; actor?: string };
export type RmFileResult = { op: 'rm'; sourcePath: string; s3Deleted: boolean };

type LedgerHead = { op: string; source_path: string; bucket: string; s3_key: string };

// Run `fn` inside a transaction holding the per-address advisory xact lock (auto
// released at COMMIT/ROLLBACK — pool-safe, unlike a session lock). Serializes
// against put/get/rm on the same address.
async function withAddressLock<T>(
  client: pg.PoolClient | pg.Client,
  kind: string,
  slug: string,
  filename: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [addressLockKey(kind, slug, filename)]);
    const out = await fn();
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function readHead(client: pg.PoolClient | pg.Client, spec: RmSpec): Promise<LedgerHead | null> {
  const r = await client.query<LedgerHead>(
    `SELECT op, source_path, bucket, s3_key FROM brain.files
      WHERE kind = $1 AND slug = $2 AND filename = $3
      ORDER BY id DESC LIMIT 1`,
    [spec.kind, spec.slug, spec.filename],
  );
  return r.rowCount === 0 ? null : r.rows[0]!;
}

// Remove a file in TWO locked transactions so the ledger truth is durable before
// any bytes are destroyed:
//
//   Phase 1 — tombstone (durable). Append an op='rm' row (unless already
//     tombstoned) and COMMIT. After this the file is gone from every reader's
//     view, whether or not the S3 delete ever succeeds.
//   Phase 2 — delete bytes. Re-acquire the lock, RE-READ the head, and delete
//     the object only if the head is still a tombstone. If a put re-added the
//     file between phases, the head is now a 'put' and we leave its bytes alone.
//
// Splitting the phases (vs. delete-before-commit) means a crash/commit-failure
// can never strand current_files pointing at deleted bytes: the worst case is a
// committed tombstone with an orphaned S3 object, which doctor flags and a re-run
// (phase 2 again) cleans up. Both phases use auto-released xact locks — no
// session-lock lifetime to leak onto a pooled connection.
export async function rmFile(
  client: pg.PoolClient | pg.Client,
  store: FileStore,
  spec: RmSpec,
): Promise<RmFileResult> {
  const addr = { kind: spec.kind, slug: spec.slug, filename: spec.filename };

  // Phase 1: durable tombstone.
  const head = await withAddressLock(client, spec.kind, spec.slug, spec.filename, async () => {
    const h = await readHead(client, spec);
    if (h === null) throw notFound(addr);
    if (h.op === 'put') {
      await client.query(
        `INSERT INTO brain.files (kind, slug, filename, op, source_path, bucket, s3_key, actor)
         VALUES ($1, $2, $3, 'rm', $4, $5, $6, $7)`,
        [spec.kind, spec.slug, spec.filename, h.source_path, h.bucket, h.s3_key, spec.actor ?? null],
      );
    }
    return h;
  });

  // Phase 2: best-effort delete, re-checked under the lock.
  const s3Deleted = await withAddressLock(client, spec.kind, spec.slug, spec.filename, async () => {
    const h = await readHead(client, spec);
    // Only delete when the current head is still a tombstone — a concurrent put
    // may have re-added the file, and its bytes must survive.
    if (h !== null && h.op === 'rm') {
      return tryDelete(store, h.s3_key);
    }
    return false;
  });

  return { op: 'rm', sourcePath: head.source_path, s3Deleted };
}

// The provider's own message can carry the bucket, endpoint, key, or a request
// URL, none of which may reach a transcript (#383 §10) — only the error CLASS is
// reported. This whole byte-deletion phase is removed in PR B, which makes
// `fs rm` a pure ledger tombstone with no object-storage access at all.
async function tryDelete(store: FileStore, key: string): Promise<boolean> {
  try {
    await store.del(key);
    return true;
  } catch (err) {
    const kind = err instanceof Error && err.name.length > 0 ? err.name : 'Error';
    process.stderr.write(
      `roster brain fs rm: tombstoned in the ledger, but the object delete failed (${kind}); ` +
        `run 'roster brain doctor' — the orphan will be flagged and a re-run retries the delete\n`,
    );
    return false;
  }
}
