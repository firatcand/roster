// #364 — planted-canary sweeps (plans/tasks/364.plan.md §3.5, §11-A6, §12-B5,
// §13-C2). Channel contract:
//   - SHAPED canaries transit the sanitizer → [REDACTED], never the value.
//   - The UNSHAPED canary matches no rule → its appearance anywhere is a leak.
//   - The ONE closed exception (#323, merged contract pinned by
//     test/cli-run.test.ts:715 and docs/adr/0004): the raw durable ledger
//     record and its raw readback via composeRun/`run show` carry the
//     operator's own report bytes verbatim. T-CAN-1 asserts canary PRESENCE in
//     exactly those two surfaces (characterization, explicitly NOT claimed as
//     AC6-compliant) and ABSENCE everywhere else. The §13-C2 escalation is
//     RESOLVED, not pending: the owner decided that `roster run show`
//     sanitizes by default with verbatim readback behind an explicit flag,
//     and that change is tracked by issue #410 — #364 characterizes the
//     shipped behavior and does not implement #410.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { looksSecret } from '../src/lib/persistence/sanitize-index.ts';
import {
  ALL_SHAPED,
  SHAPED_CANARIES,
  extractTarball,
  listRegularFiles,
  packTarball,
  sweepTextsForCanaries,
  sweepTreeForCanaries,
  unshapedCanary,
} from './support/security-canaries.ts';

const ROOT = process.cwd();
const BIN = resolve(ROOT, 'src', 'bin', 'roster.ts');

test('canary vocabulary is falsifiable: every shaped canary is redaction-recognized, the unshaped one is not', () => {
  for (const [name, canary] of Object.entries(SHAPED_CANARIES)) {
    assert.ok(looksSecret(canary), `shaped canary '${name}' must match a sanitize-index rule`);
  }
  assert.ok(!looksSecret(unshapedCanary('vocab')), 'the unshaped canary must match NO redaction rule');
});

// ---------------------------------------------------------------------------
// Shared secret-shape scanner for shipped bytes (T-CAN-3 / T-CAN-4). The digest
// exemption is LOCATION-AWARE (r1 NB3): a 40/64-hex run is masked ONLY when it
// sits in a digest-POINTER position — an explicit `sha256:` algo prefix, the
// value of a `*hash`/`digest`/`checksum` key, or a github(usercontent) commit
// path. A BARE hex run outside any such position stays visible to the
// `bare-long-hex` rule, so a real 64-hex secret parked as a plain value is not
// hidden by a blanket strip-all-hex.
const DIGEST_POINTER_RE =
  /(sha256:|(?:content_hash|tree_hash|fixture_hash|hash|digest|checksum|sha256|sha1|sha|revision|commit)\s*["']?\s*[:=]\s*["']?|github(?:usercontent)?\.com\/[^\s"']*\/(?:commit\/|blob\/|tree\/|raw\/)?)([0-9a-fA-F]{40,64})/g;

function maskDigestPointers(text: string): string {
  return text.replace(DIGEST_POINTER_RE, (_match, prefix: string) => `${prefix}DIGEST-EXEMPT`);
}
const SHIPPED_SHAPE_RULES: readonly Readonly<{ rule: string; re: RegExp }>[] = [
  { rule: 'github-token', re: /gh[posur]_[A-Za-z0-9]{20,}/ },
  { rule: 'aws-access-key', re: /(AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASCA)[0-9A-Z]{16}/ },
  { rule: 'slack-token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { rule: 'provider-key', re: /(^|[^A-Za-z0-9])(sk|rk)-[A-Za-z0-9_-]{16,}/ },
  { rule: 'jwt', re: /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/ },
  { rule: 'bare-long-hex', re: /[0-9a-fA-F]{32,}/ },
  { rule: 'userinfo-url', re: /\/\/[^\s/@"']+:[^\s/@"']*@/ },
  { rule: 'connection-string', re: /\b(?:postgres|postgresql|mysql|mongodb|redis|amqp)(?:\+[a-z]+)?:\/\/[^\s"'<>]*@/i },
  { rule: 'private-key-block', re: /-----BEGIN [A-Z0-9 ]+-----/ },
];

// The ONLY sanctioned credential-shaped bytes in the shipped surface: the
// documented placeholder connection strings in templates/env.example, whose
// password segment is EXACTLY the literal '...' — the exemption validates that
// shape per OCCURRENCE, so a real credential parked in the same position (any
// password other than the literal dots) still fails. Usernames are either a
// plain identifier or an `<angle-bracket>` documentation placeholder — the
// all-matches scan (r2 blocker 2b) surfaced the `<owner>`/`<runtime-role>`
// lines the old first-match check never reached.
function isDocumentedPlaceholder(file: string, rule: string, match: string): boolean {
  if (!file.endsWith(join('templates', 'env.example'))) return false;
  if (rule !== 'userinfo-url' && rule !== 'connection-string') return false;
  return /\/\/(?:[A-Za-z0-9_]+|<[a-z-]+>):\.\.\.@/.test(match);
}

function scanShippedBytesText(label: string, text: string): string[] {
  const findings: string[] = [];
  const stripped = maskDigestPointers(text);
  for (const { rule, re } of SHIPPED_SHAPE_RULES) {
    // r2 blocker 2b: EVERY match per rule per file is examined. The documented
    // placeholder exemption applies per-OCCURRENCE (exact shape + location), so
    // an exempt first match can never hide a later real credential of the same
    // shape in the same file.
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const match of stripped.matchAll(global)) {
      if (isDocumentedPlaceholder(label, rule, match[0])) continue;
      findings.push(`${label} :: ${rule} :: ${match[0].slice(0, 60)}`);
    }
  }
  return findings;
}

function scanShippedBytes(files: readonly string[], labelRoot: string): string[] {
  const findings: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    findings.push(...scanShippedBytesText(relative(labelRoot, file), text));
  }
  return findings;
}

test('the digest exemption is location-aware: a bare 64-hex secret is NOT masked, a pointer digest IS (r1 NB3)', () => {
  const hex64 = 'a'.repeat(64);
  // Pointer positions ARE masked (legitimate digests).
  for (const pointer of [
    `sha256:${hex64}`,
    `content_hash: "${hex64}"`,
    `fixture_hash: "${hex64}"`,
    `"digest":"${hex64}"`,
    `githubusercontent.com/firatcand/roster/${'b'.repeat(40)}`,
  ]) {
    assert.ok(!maskDigestPointers(pointer).includes(hex64.slice(0, 40)), `pointer must be masked: ${pointer.slice(0, 30)}`);
  }
  // A BARE hex run outside a pointer position is NOT masked — it stays visible
  // to bare-long-hex, so a real secret cannot hide as a plain value.
  const bare = `token = ${hex64}`;
  assert.ok(maskDigestPointers(bare).includes(hex64), 'a bare hex value must remain visible to the scanner');
  assert.deepEqual(
    scanShippedBytesText('injected.txt', `SECRET=${hex64}`),
    ['injected.txt :: bare-long-hex :: ' + hex64.slice(0, 60)],
    'a bare 64-hex outside a pointer must be flagged',
  );
});

// r3 blocker 2 — planted filename-origin controls: the sweep must catch a
// canary in the NAME of a symlink, of a directory, and of an intermediate path
// component, regardless of content-skip decisions.
test('the tree sweep catches canary-bearing names on symlinks, directories, and path components (r3 planted controls)', { skip: process.platform === 'win32' ? 'POSIX only (symlinks)' : false }, () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-namesweep-'));
  try {
    const canary = unshapedCanary('namesweep');
    // (a) a canary-named SYMLINK (dangling — content is never read from it).
    symlinkSync(join(base, 'nowhere'), join(base, `link-${canary}`));
    // (b) a canary-named DIRECTORY (empty).
    mkdirSync(join(base, `dir-${canary}`));
    // (c) a canary in an INTERMEDIATE path component with a clean file inside.
    mkdirSync(join(base, `mid-${canary}`, 'inner'), { recursive: true });
    writeFileSync(join(base, `mid-${canary}`, 'inner', 'clean.txt'), 'clean bytes\n');

    const hits = sweepTreeForCanaries([base], [canary]);
    const filenameHits = hits.filter((h) => h.origin === 'filename').map((h) => h.where);
    assert.ok(filenameHits.some((w) => w.includes(`link-${canary}`)), 'a canary-named symlink must be caught');
    assert.ok(filenameHits.some((w) => w.includes(`dir-${canary}`)), 'a canary-named directory must be caught');
    assert.ok(
      filenameHits.some((w) => w.includes(`mid-${canary}`)),
      'a canary in an intermediate path component must be caught',
    );
    assert.equal(hits.filter((h) => h.origin === 'content').length, 0, 'no content hit exists in this fixture');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// r5 blocker 3 — planted control: the sweep must REFUSE an unreadable subtree
// rather than report a clean result it never verified.
test('the tree sweep fails loudly on an unreadable subtree instead of skipping it (r5 planted control)', {
  skip: process.platform === 'win32'
    ? 'POSIX only (mode bits)'
    : (process.getuid?.() === 0 ? 'root bypasses directory permissions' : false),
}, () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-unreadable-'));
  const blocked = join(base, 'blocked');
  try {
    mkdirSync(blocked);
    writeFileSync(join(blocked, 'hidden.txt'), 'clean bytes\n');
    // Sanity: readable → a clean sweep.
    assert.deepEqual(sweepTreeForCanaries([base], [unshapedCanary('unreadable')]), []);
    chmodSync(blocked, 0o000);
    assert.throws(
      () => sweepTreeForCanaries([base], [unshapedCanary('unreadable')]),
      /canary sweep could not read .*blocked.* leaves the absence claim unproven/s,
      'an unreadable subtree must fail the sweep, not silently pass it',
    );
  } finally {
    chmodSync(blocked, 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});

test('the placeholder exemption cannot hide a later real credential of the same shape (r2 blocker 2b planted control)', () => {
  // The EXACT documented placeholder line, then a REAL-shaped credential of the
  // SAME rule class later in the same file, under the exempted label. The
  // all-matches scan must flag the second occurrence.
  const text = [
    'ROSTER_BRAIN_URL=postgresql://roster_brain_rw:...@db.internal:5432/brain',
    '# planted later in the same file:',
    'LEAKED=postgresql://roster_brain_rw:hunter2secret@db.internal:5432/brain',
  ].join('\n');
  const findings = scanShippedBytesText('templates/env.example', text);
  assert.ok(
    findings.some((f) => f.includes('userinfo-url') || f.includes('connection-string')),
    `the planted real credential after the exempt placeholder must be flagged; findings: ${JSON.stringify(findings)}`,
  );
  // And the placeholder ALONE stays exempt (no false positive introduced).
  const placeholderOnly = scanShippedBytesText(
    'templates/env.example',
    'ROSTER_BRAIN_URL=postgresql://roster_brain_rw:...@db.internal:5432/brain\n',
  );
  assert.deepEqual(placeholderOnly, [], 'the documented placeholder alone must remain exempt');
});

test('T-CAN-4 — migrations, templates, skills, and agents ship secret-shape-free (acceptance 6)', () => {
  const files = ['data', 'templates', 'skills', 'agents'].flatMap((top) => listRegularFiles(join(ROOT, top)));
  assert.ok(files.length > 50, `expected the full shipped surface, saw ${files.length} files`);
  const findings = scanShippedBytes(files, ROOT);
  assert.deepEqual(findings, [], `secret-shaped bytes in shipped sources:\n${findings.join('\n')}`);
});

test('T-CAN-3 — npm pack tarball CONTENTS are secret-shape-free (acceptance 6; membership-only was security.test.ts:380)', { timeout: 180_000 }, () => {
  assert.ok(
    (() => {
      try {
        readFileSync(join(ROOT, 'bin', 'roster.js'));
        return true;
      } catch {
        return false;
      }
    })(),
    'bin/roster.js missing — run `pnpm build` before this suite (same requirement as test/security.test.ts:431)',
  );
  const scratch = mkdtempSync(join(tmpdir(), 'roster-364-pack-'));
  try {
    const tarball = packTarball(ROOT, scratch);
    const extracted = join(scratch, 'x');
    mkdirSync(extracted);
    extractTarball(tarball, extracted);
    const packageDir = join(extracted, 'package');
    const files = listRegularFiles(packageDir);
    assert.ok(files.length > 60, `expected the full packed file set, saw ${files.length}`);
    const findings = scanShippedBytes(files, extracted);
    assert.deepEqual(findings, [], `secret-shaped bytes inside the published tarball:\n${findings.join('\n')}`);
    // The real tarball carries no canary.
    const packCanary = unshapedCanary('pack');
    const canaryHits = sweepTreeForCanaries([packageDir], [...ALL_SHAPED, packCanary]);
    assert.deepEqual(canaryHits, [], 'canary values inside the tarball');

    // POSITIVE CONTROL (r1 NB3): actually PLANT the canary into the extracted
    // tree and prove the sweep DETECTS it — so the absence assertion above is
    // not vacuous. Planted into the extracted copy (never the repo), removed
    // with the scratch dir.
    const plantedPath = join(packageDir, 'planted-canary-probe.txt');
    writeFileSync(plantedPath, `leak ${packCanary} and ${SHAPED_CANARIES.awsAccessKeyId}\n`);
    const plantedHits = sweepTreeForCanaries([packageDir], [packCanary, SHAPED_CANARIES.awsAccessKeyId]);
    assert.ok(
      plantedHits.some((h) => h.canary === packCanary) && plantedHits.some((h) => h.where.includes('planted-canary-probe')),
      'the pack-contents sweep must detect a planted canary (proves the absence assertion is live)',
    );
    // And the shape scanner catches the planted shaped credential too.
    assert.ok(
      scanShippedBytesText('planted-canary-probe.txt', readFileSync(plantedPath, 'utf8'))
        .some((f) => f.includes('aws-access-key')),
      'the shape scanner must catch a planted AWS-shaped credential',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T-CAN-1 — CLI/system channels (hermetic).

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

test('T-CAN-1 — planted canaries never leave their contract channels across CLI/system surfaces (acceptance 6 partial per §13-C2)', { timeout: 120_000 }, () => {
  const base = mkdtempSync(join(tmpdir(), 'roster-364-can1-'));
  const ws = join(base, 'ws');
  mkdirSync(ws);
  try {
    const reportCanaries = [
      SHAPED_CANARIES.awsAccessKeyId,
      SHAPED_CANARIES.githubToken,
      SHAPED_CANARIES.jwt,
      SHAPED_CANARIES.hexDigest,
    ];
    const envCanary = unshapedCanary('dotenv');
    const credCanary = unshapedCanary('ambient-cred');
    const awsEnvCanary = unshapedCanary('aws-secret');
    const pendingCanary = unshapedCanary('pending-body');
    const everyCanary = [...ALL_SHAPED, envCanary, credCanary, awsEnvCanary, pendingCanary];

    let r = runCli(ws, ['init', 'canary-ws', '--silent']);
    assert.equal(r.status, 0, r.stderr);
    r = runCli(ws, ['ops', 'setup', '--backend', 'local', '--name', 'canary-ws', '--json']);
    assert.equal(r.status, 0, r.stderr);

    // Planted inputs (baseline-excluded from the leak sweep by exact path).
    const dotenvPath = join(ws, '.env');
    writeFileSync(dotenvPath, `SECRET_TOKEN=${SHAPED_CANARIES.awsAccessKeyId}\nPROVIDER_KEY=${envCanary}\n`);
    // Deterministic planted state (r3 NB2): 0o644 regardless of umask, so the
    // doctor .env-permissions finding — and its exit code — are exact.
    chmodSync(dotenvPath, 0o644);
    const pendingDir = join(ws, 'roster', 'ops-fn', 'pending');
    mkdirSync(pendingDir, { recursive: true });
    const pendingPath = join(pendingDir, 'decision-plant.md');
    writeFileSync(pendingPath, `---\ntitle: Planted decision item\n---\nBody carries ${pendingCanary} and ${SHAPED_CANARIES.hexDigest}.\n`);
    const reportPath = join(base, 'report.txt');
    writeFileSync(reportPath, `agent report\naws ${reportCanaries[0]} gh ${reportCanaries[1]}\njwt ${reportCanaries[2]}\nhex ${reportCanaries[3]}\n`);

    // Drive every channel, capturing stdout+stderr of each invocation. r2 NB2:
    // every swept command asserts its EXPECTED status AND a well-formed --json
    // envelope, so a command that silently degraded (crash, empty output, wrong
    // exit) can never make a canary-absence sweep vacuously pass.
    const captured: { label: string; text: string }[] = [];
    const drive = (
      label: string,
      args: readonly string[],
      expect: { status: number | number[]; json?: 'object' | 'array' },
      env: Record<string, string> = {},
    ) => {
      const res = runCli(ws, args, env);
      captured.push({ label, text: res.stdout + res.stderr });
      const allowed = Array.isArray(expect.status) ? expect.status : [expect.status];
      assert.ok(
        allowed.includes(res.status),
        `${label}: exit ${res.status} not in {${allowed.join(',')}}\n${res.stdout}\n${res.stderr}`,
      );
      if (expect.json !== undefined) {
        let parsed: unknown;
        assert.doesNotThrow(() => { parsed = JSON.parse(res.stdout); }, `${label}: stdout is not JSON: ${res.stdout}`);
        // r3 NB2: 'object' means an actual non-null plain object — null and
        // scalars are refused, not silently accepted as objects.
        if (expect.json === 'array') {
          assert.ok(Array.isArray(parsed), `${label}: expected a JSON array`);
        } else {
          assert.ok(
            typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed),
            `${label}: expected a non-null JSON object, got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed}`,
          );
        }
      }
      return res;
    };

    drive('validate', ['validate', '--json'], { status: 0, json: 'object' });
    // r3 NB2 / r4 NB2: the planted .env is pinned to a deterministic 0o644, so
    // on POSIX doctor's .env-permissions finding is guaranteed and its exit is
    // EXACTLY 1. Windows has no POSIX mode audit — doctor exits 0 there, so the
    // pin is platform-gated rather than falsely universal.
    drive('doctor', ['doctor', '--json'], { status: process.platform === 'win32' ? 0 : 1, json: 'object' });
    drive('review', ['review', '--json'], { status: 0, json: 'array' });
    drive('run-report', ['run', 'report', '--run', 'r-canary', '--file', reportPath, '--json'], { status: 0, json: 'object' });
    const show = drive('run-show', ['run', 'show', 'r-canary', '--json'], { status: 0, json: 'object' });
    drive('run-list', ['run', 'list', '--json'], { status: 0, json: 'object' });
    // Ambient-credential failure path: a Brain-configured workspace whose URL
    // carries the credential canary; connection fails, envelope must not echo.
    const rosterYaml = join(ws, 'roster.yaml');
    const yaml = readFileSync(rosterYaml, 'utf8');
    writeFileSync(
      rosterYaml,
      `${yaml.trimEnd()}\nbrain:\n  secrets_path: /canary-ws\n  storage:\n    bucket: canary-ws-vault\n    region: eu-central-1\n`,
    );
    const brainDoctor = drive('brain-doctor-failure', ['brain', 'doctor', '--json'], { status: 1, json: 'object' }, {
      ROSTER_BRAIN_URL: `postgresql://runtime_user:${credCanary}@canary-364-db.invalid:5432/brain`,
      AWS_ACCESS_KEY_ID: SHAPED_CANARIES.awsAccessKeyId,
      AWS_SECRET_ACCESS_KEY: awsEnvCanary,
    });
    // The failure envelope is the documented error shape, not a stack dump.
    const failureEnvelope = JSON.parse(brainDoctor.stdout) as Record<string, unknown>;
    assert.equal(failureEnvelope['ok'], false, 'brain doctor failure must be a structured error envelope');

    // (1) The §13-C2 exception is EXACTLY two surfaces (r1 blocker 2). Surface
    // one: within `run show --json`, ONLY the `run.report.data` field (the raw
    // report projection) may carry the canary. Presence is asserted THERE, and
    // absence is asserted over the ENTIRE remaining payload — diagnostics,
    // lifecycle, events, artifacts, sanitizedText, metadata — by deleting the
    // one licensed field and sweeping the serialized remainder.
    const composed = JSON.parse(show.stdout) as {
      run: { report: { data: string; sanitizedText: string | null } };
    };
    for (const canary of reportCanaries) {
      assert.ok(composed.run.report.data.includes(canary), `raw readback must carry the operator's own bytes (${canary})`);
    }
    const remainder = JSON.parse(show.stdout) as { run: { report: Record<string, unknown> } };
    delete remainder.run.report['data'];
    const remainderText = JSON.stringify(remainder);
    for (const canary of everyCanary) {
      assert.ok(
        !remainderText.includes(canary),
        `run show carried a canary OUTSIDE run.report.data (${canary}) — the exception is one field, not the payload`,
      );
    }

    // (2) Every OTHER captured channel is canary-free for EVERY canary.
    const nonRawChannels = captured.filter((c) => c.label !== 'run-show');
    const outputHits = sweepTextsForCanaries(nonRawChannels, everyCanary);
    assert.deepEqual(outputHits, [], `canary leaked into CLI output:\n${JSON.stringify(outputHits, null, 2)}`);

    // (3) Durable state — surface two: within .roster/ops/**, ONLY the raw
    // durable run-event record for the report (kind='run-event',
    // payload.kind='report') may carry a report canary, and within that record
    // ONLY payload.data. Every canary-bearing file must be a parseable JSONL
    // ledger file; every canary-bearing LINE must be that exact record shape;
    // and deleting payload.data must remove every canary from the line — so a
    // leak into a sanitized index projection, meta.json, checkpoint, or any
    // sibling field of the same record fails.
    const hits = sweepTreeForCanaries([ws], everyCanary, { excludePaths: [dotenvPath, pendingPath] });
    // r2 blocker 2a: a canary-bearing FILENAME is never legitimate anywhere —
    // the raw-record license covers record CONTENT only.
    const filenameHits = hits.filter((h) => h.origin === 'filename');
    assert.deepEqual(filenameHits, [], `canary in a file NAME:\n${JSON.stringify(filenameHits, null, 2)}`);
    // r2 blocker 2a: EXACT path containment — the resolved file must sit
    // strictly beneath the workspace's .roster/ops directory (prefix + path
    // separator), so `.roster/ops-copy/**` or any lookalike fails.
    const ledgerPrefix = join(ws, '.roster', 'ops') + sep;
    const canaryFiles = [...new Set(hits.filter((h) => h.origin === 'content').map((h) => h.where))];
    for (const file of canaryFiles) {
      assert.ok(
        resolve(file).startsWith(ledgerPrefix),
        `canary in durable workspace state outside .roster/ops/: ${file}`,
      );
      // Every content hit must be TRACED to an actual canary-bearing JSONL line
      // proven to be the raw run-event/report record — a hit that cannot be
      // traced to such a line is a failure, not a pass.
      const lines = readFileSync(file, 'utf8').split('\n');
      let tracedLines = 0;
      for (const [index, line] of lines.entries()) {
        const carried = everyCanary.filter((c) => line.includes(c));
        if (carried.length === 0) continue;
        tracedLines += 1;
        assert.ok(
          carried.every((c) => reportCanaries.includes(c)),
          `${file}:${index + 1} carries a non-report canary (${carried.join(',')}) — only attested report bytes may persist`,
        );
        let record: { kind?: unknown; payload?: { kind?: unknown; data?: unknown } };
        try {
          record = JSON.parse(line) as typeof record;
        } catch {
          assert.fail(`${file}:${index + 1} carries a canary but is not a parseable ledger record`);
        }
        assert.equal(record.kind, 'run-event', `${file}:${index + 1}: canary outside a run-event record`);
        assert.equal(record.payload?.kind, 'report', `${file}:${index + 1}: canary outside the raw report event`);
        delete record.payload!.data;
        const rest = JSON.stringify(record);
        for (const canary of carried) {
          assert.ok(
            !rest.includes(canary),
            `${file}:${index + 1}: canary present outside payload.data of the raw report record`,
          );
        }
      }
      assert.ok(tracedLines > 0, `${file}: a content canary hit could not be traced to any canary-bearing line`);
    }
    // Positive control: the raw record really holds every attested report byte.
    for (const canary of reportCanaries) {
      assert.ok(
        hits.some((h) => h.canary === canary && h.origin === 'content'),
        `positive control: the raw ledger record must hold the attested report bytes (${canary})`,
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// NB4: the DB-gated T-CAN-2 below requires a credentialed PostgreSQL
// (ROSTER_BRAIN_ADMIN_URL) and MUST run in the credentialed CI lane to count as
// proof; it skips visibly without it.
// T-CAN-2 (DB-gated) — Brain channels: the embedding provider payload and the
// context bundle. §11-A6: RUN reindexChunkEmbeddings with a CAPTURE adapter and
// include the POSITIVE control (the adapter received the non-secret content)
// before asserting the secret canary's absence — no vacuous pass. The
// credential-canary-in-brain-output channel is covered by T-CAN-1's
// brain-doctor-failure invocation and test/brain-runtime-privacy.ts.

import { HAS_DB } from './brain-helpers.ts';
import {
  createRetrievalCorpus,
  ingestCorpusSource,
  RETRIEVAL_WORKSPACE_ID,
} from './support/brain-retrieval-corpus.ts';
import {
  BRAIN_RUNTIME_URL_ENV,
  retrieveBrainContextEvidence,
} from '../src/lib/brain/context-retrieval.ts';
import { reindexChunkEmbeddings } from '../src/lib/brain/embedding-index.ts';
import type { EmbeddingProvider, EmbeddingResolution } from '../src/lib/brain/embedding-provider.ts';
import type { ContextRetrievalRequest } from '../src/lib/workspace-context.ts';
import { createHash } from 'node:crypto';

const dbOpts = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set', timeout: 240_000 };
const EMBED_DIMENSIONS = 8;

function captureProvider(): EmbeddingProvider & { seen: string[] } {
  const seen: string[] = [];
  return {
    provider: 'canary-capture',
    model: 'canary-capture-model',
    dimensions: EMBED_DIMENSIONS,
    specVersion: 1,
    get seen() {
      return seen;
    },
    async embed(texts: readonly string[]): Promise<number[][]> {
      seen.push(...texts);
      return texts.map((text) => {
        const seed = createHash('sha256').update(text).digest();
        return Array.from({ length: EMBED_DIMENSIONS }, (_u, i) => (seed[i % 32]! - 128) / 128);
      });
    },
  } as EmbeddingProvider & { seen: string[] };
}

const CAN2_TARGET = { functionId: 'gtm', agentId: 'social-manager', planId: 'opportunity-discovery' };
// The proven membership baseline (acceptance 1 / crafted-value suite): this
// prose matches the two selectors below.
const CAN2_EVIDENCE_TEXT = 'Reliable operations evidence about strong examples and steady company positioning.';

function can2Request(corpus: Awaited<ReturnType<typeof createRetrievalCorpus>>): ContextRetrievalRequest {
  return {
    workspaceId: RETRIEVAL_WORKSPACE_ID,
    brainAuthority: {
      workspaceId: corpus.authority.workspaceId,
      fingerprintFormatVersion: corpus.authority.fingerprintFormatVersion,
      namespaceFingerprint: corpus.authority.namespaceFingerprint,
    },
    target: CAN2_TARGET,
    planClosureQualifiedIds: ['gtm/social-manager#opportunity-discovery'],
    selectors: [
      { selector: 'strong-examples', origins: ['plan-selector'], required: true, descriptions: ['Successful replies.'] },
      { selector: 'company-positioning', origins: ['plan-selector'], required: false, descriptions: ['Positioning.'] },
    ],
    query: 'reliable operations evidence',
    stepHint: null,
    budgetTokens: 12_000,
    includeLegacyUnverified: false,
  };
}

test('T-CAN-2 — secret-class content never reaches the embedding provider or the context bundle (acceptance 6)', dbOpts, async () => {
  const corpus = await createRetrievalCorpus();
  const inScope = [{
    workspace: RETRIEVAL_WORKSPACE_ID,
    function: CAN2_TARGET.functionId,
    agent: CAN2_TARGET.agentId,
    plan: CAN2_TARGET.planId,
  }] as const;
  const secretCanary = unshapedCanary('secret-content');
  const internalCanary = unshapedCanary('internal-content');
  try {
    // Internal source (embeddable, retrievable) carrying its own marker; secret
    // source carrying the unshaped canary (must be excluded everywhere).
    await ingestCorpusSource(corpus, {
      stableKey: 'can2-internal',
      body: `${CAN2_EVIDENCE_TEXT} Internal marker ${internalCanary}.`,
      labels: [...inScope],
      privacy: 'internal',
    });
    await ingestCorpusSource(corpus, {
      stableKey: 'can2-secret',
      body: `${CAN2_EVIDENCE_TEXT} Secret marker ${secretCanary}.`,
      labels: [...inScope],
      privacy: 'secret',
    });

    // (1) Embedding provider payloads: run the reindex with the capture adapter.
    const provider = captureProvider();
    const resolution: EmbeddingResolution = { status: 'resolved', provider };
    const report = await reindexChunkEmbeddings(corpus.activation, resolution);
    assert.equal(report.embeddings, 'resolved');
    // POSITIVE control: the adapter DID receive the non-secret content — the
    // exclusion assertion below is therefore not vacuous.
    assert.ok(
      provider.seen.some((text) => text.includes(internalCanary)),
      'the capture adapter must have received the internal chunk content',
    );
    // The secret canary never reached the provider.
    assert.ok(
      !provider.seen.some((text) => text.includes(secretCanary)),
      'secret-class content must never reach the embedding provider',
    );

    // (2) Context bundle: retrieve and prove the secret canary is absent from
    // the serialized bundle AND the diagnostics/report.
    const evidence = await retrieveBrainContextEvidence(can2Request(corpus), {
      env: { [BRAIN_RUNTIME_URL_ENV]: corpus.db.url },
    });
    const serialized = JSON.stringify(evidence);
    // POSITIVE control: the internal source IS retrieved and its marker appears
    // in the bundle — so the secret-absence assertion is not vacuously true.
    assert.equal(evidence.status, 'available');
    assert.ok(serialized.includes(internalCanary), 'the internal source must be present in the bundle (retrieval works)');
    assert.ok(!serialized.includes(secretCanary), 'the secret canary must never appear in the context evidence bundle');
    assert.ok(!JSON.stringify(evidence.report).includes(secretCanary), 'the secret canary must never appear in the retrieval report');
  } finally {
    await corpus.close();
  }
});
