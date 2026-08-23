import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, cpSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CLAUDE_PROJECT_INSTRUCTIONS_PATH,
  CLAUDE_PROJECT_RULE_PATH,
  CODEX_PROJECT_INSTRUCTIONS_PATH,
  CODEX_ROSTER_SKILL_PATH,
  createGeneratedManifest,
  GENERATED_MANIFEST_PATH,
  HOST_ADAPTER_LIFECYCLE_CAPABILITIES,
  installV2ProjectActivation,
  inspectGeneratedAdapterMetadata,
  parseGeneratedMarkdown,
  parseGeneratedManifest,
  renderClaudeProjectInstructions,
  renderGeneratedMarkdown,
  renderGeneratedManifest,
  renderRosterBootstrap,
  resolveActivationAssurance,
} from '../src/lib/generated-artifacts.ts';
import { appendKeysToEnvFile, deriveV2DoctorHosts } from '../src/commands/doctor.ts';
import { RosterError } from '../src/lib/errors.ts';

const BIN = resolve('src/bin/roster.ts');

type Run = { status: number; stdout: string; stderr: string };
type Homes = { root: string; claude: string; codex: string; gemini: string; cleanup: () => void };

function makeHomes(present: ReadonlyArray<'claude' | 'codex' | 'gemini'>): Homes {
  const root = mkdtempSync(join(tmpdir(), 'roster-doctor-cli-'));
  const claude = join(root, 'claude');
  const codex = join(root, 'codex');
  const gemini = join(root, 'gemini');
  for (const key of present) mkdirSync(join(root, key), { recursive: true });
  // Seed a valid chatgpt-subscription auth.json for the codex preflight
  // (wired into doctor as part of ROS-38). Without this, doctor's safety
  // audit reports a billing-safety failure for every test that includes
  // 'codex' in `present`, masking the actual assertion under test.
  if (present.includes('codex')) {
    writeFileSync(
      join(codex, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null }),
      'utf8',
    );
  }
  return { root, claude, codex, gemini, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function runCli(args: readonly string[], envOverrides: Record<string, string>): Run {
  const out = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', BIN, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, ...envOverrides, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    },
  );
  return { status: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
}

function envFor(h: Homes): Record<string, string> {
  return {
    ROSTER_CLAUDE_HOME: h.claude,
    ROSTER_CODEX_HOME: h.codex,
    ROSTER_GEMINI_HOME: h.gemini,
  };
}

test('doctor after install --all exits 0 and shows no MISSING/STALE', () => {
  const h = makeHomes(['claude', 'codex', 'gemini']);
  try {
    const install = runCli(['install', '--all', '--silent'], envFor(h));
    assert.equal(install.status, 0, `install failed: ${install.stderr}`);

    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.doesNotMatch(doc.stdout, /MISSING/);
    assert.doesNotMatch(doc.stdout, /STALE/);
    assert.match(doc.stdout, /\bOK\b/, 'per-row OK label printed for clean items');
    assert.match(doc.stdout, /up to date/i);
  } finally {
    h.cleanup();
  }
});

test('doctor exits 1 and reports MISSING after a skill dir is deleted', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    rmSync(join(h.claude, 'skills', 'chief-of-staff'), { recursive: true, force: true });

    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 1, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stdout, /MISSING/);
    assert.match(doc.stdout, /chief-of-staff/);
    assert.match(doc.stdout, /roster install/);
  } finally {
    h.cleanup();
  }
});

test('doctor exits 1 and reports STALE after a skill file is modified', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    writeFileSync(join(h.claude, 'skills', 'chief-of-staff', 'SKILL.md'), '# tampered\n');

    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 1, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stdout, /STALE/);
    assert.match(doc.stdout, /chief-of-staff/);
  } finally {
    h.cleanup();
  }
});

test('doctor --json after clean install: valid JSON, ok=true, all items ok', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const doc = runCli(['doctor', '--json'], envFor(h));
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}`);
    const payload = JSON.parse(doc.stdout) as {
      ok: boolean;
      tools: Array<{ items: Array<{ status: string }> }>;
    };
    assert.equal(payload.ok, true);
    assert.ok(payload.tools.length > 0);
    for (const t of payload.tools) {
      assert.ok(t.items.length > 0);
      for (const item of t.items) assert.equal(item.status, 'ok');
    }
  } finally {
    h.cleanup();
  }
});

test('doctor --json after deleting a skill: ok=false, item missing', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    rmSync(join(h.claude, 'skills', 'chief-of-staff'), { recursive: true, force: true });

    const doc = runCli(['doctor', '--json'], envFor(h));
    assert.equal(doc.status, 1);
    const payload = JSON.parse(doc.stdout) as {
      ok: boolean;
      tools: Array<{ items: Array<{ name: string; kind: string; status: string }> }>;
    };
    assert.equal(payload.ok, false);
    const deletedItem = payload.tools.flatMap((t) => t.items).find((i) => i.kind === 'skill' && i.name === 'chief-of-staff');
    assert.ok(deletedItem);
    assert.equal(deletedItem.status, 'missing');
  } finally {
    h.cleanup();
  }
});

test('doctor with no tools detected exits 3 and prints structured hint with install links', () => {
  const h = makeHomes([]);
  try {
    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 3, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stderr, /no AI tools/i);
    assert.match(doc.stderr, /Claude Code/);
    assert.match(doc.stderr, /https:\/\/claude\.ai\/code/);
    assert.match(doc.stderr, /Codex CLI/);
    assert.match(doc.stderr, /Gemini CLI/);
    // No stack trace without --debug.
    assert.doesNotMatch(doc.stderr, /\bat\s+.+:\d+:\d+\)/);
  } finally {
    h.cleanup();
  }
});

test('doctor --debug with no tools includes a stack trace on stderr', () => {
  const h = makeHomes([]);
  try {
    const doc = runCli(['doctor', '--debug'], envFor(h));
    assert.equal(doc.status, 3, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stderr, /\bat\s+/, 'stack frame present');
  } finally {
    h.cleanup();
  }
});

test('doctor --json with no tools detected: exits 3, valid JSON with empty tools', () => {
  const h = makeHomes([]);
  try {
    const doc = runCli(['doctor', '--json'], envFor(h));
    assert.equal(doc.status, 3, `stderr: ${doc.stderr}`);
    const payload = JSON.parse(doc.stdout) as { ok: boolean; tools: unknown[]; note?: string };
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.tools, []);
    assert.equal(payload.note, 'no tools detected');
  } finally {
    h.cleanup();
  }
});

test('doctor never prompts — symlinked skill + no inherited TTY exits cleanly', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));

    const skillTarget = join(h.claude, 'skills', 'chief-of-staff');
    const replica = join(h.root, 'chief-of-staff-replica');
    cpSync(skillTarget, replica, { recursive: true });
    rmSync(skillTarget, { recursive: true, force: true });
    symlinkSync(replica, skillTarget, 'dir');

    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.doesNotMatch(doc.stdout, /MISSING/);
    assert.doesNotMatch(doc.stdout, /STALE/);
  } finally {
    h.cleanup();
  }
});

test('--help mentions --json', () => {
  const r = runCli(['--help'], {});
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--json/);
});

// ui-handoff install_mode keeps the cron-drift audit silent (only --via-cron
// codex entries are auditable against crontab). The pre-ROS-38 test fixture
// used via-cron and relied on no drift check; the new doctor flags drift when
// a registered via-cron entry has no matching crontab marker.
const validScheduleYaml = `version: 1
schedules:
  - name: cold-outreach-daily
    agent: sdr
    plan: cold-outreach
    cron: "0 9 * * 1-5"
    tool: codex
    install_mode: ui-handoff
    status: pending-ui-install
    subscription_attestation:
      auth_mode: chatgpt
      env_policy: cleared
      codex_home: /Users/test/.codex
`;

const invalidScheduleYaml = `version: 1
schedules:
  - name: bad
    agent: sdr
    plan: cold-outreach
    cron: "0 9 * * 8"
    tool: gemini
    install_mode: via-cron
    status: installed
`;

function writeSchedules(cwd: string, fn: string, content: string): void {
  mkdirSync(join(cwd, 'roster', fn), { recursive: true });
  writeFileSync(join(cwd, 'roster', fn, 'schedules.yaml'), content, 'utf8');
}

function runCliInCwd(args: readonly string[], env: Record<string, string>, cwd: string): Run {
  const out = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', BIN, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, ...env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
      cwd,
    },
  );
  return { status: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
}

test('doctor with valid schedules.yaml exits 0 and shows Scheduling OK', () => {
  const h = makeHomes(['claude']);
  try {
    const install = runCli(['install', '--all', '--silent'], envFor(h));
    assert.equal(install.status, 0);

    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-sched-ok-'));
    try {
      writeSchedules(ws, 'gtm', validScheduleYaml);
      const doc = runCliInCwd(['doctor'], envFor(h), ws);
      assert.equal(doc.status, 0, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
      assert.match(doc.stdout, /Scheduling/);
      assert.match(doc.stdout, /schedules\.yaml.*OK/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor with invalid schedules.yaml exits 1 and shows Scheduling FAIL', () => {
  const h = makeHomes(['claude']);
  try {
    const install = runCli(['install', '--all', '--silent'], envFor(h));
    assert.equal(install.status, 0);

    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-sched-fail-'));
    try {
      writeSchedules(ws, 'gtm', invalidScheduleYaml);
      const doc = runCliInCwd(['doctor'], envFor(h), ws);
      assert.equal(doc.status, 1, `stdout: ${doc.stdout}`);
      assert.match(doc.stdout, /Scheduling/);
      assert.match(doc.stdout, /FAIL/);
      assert.match(doc.stdout, /tool: must be one of/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor --json includes scheduling payload', () => {
  const h = makeHomes(['claude']);
  try {
    const install = runCli(['install', '--all', '--silent'], envFor(h));
    assert.equal(install.status, 0);

    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-sched-json-'));
    try {
      writeSchedules(ws, 'gtm', validScheduleYaml);
      const doc = runCliInCwd(['doctor', '--json'], envFor(h), ws);
      assert.equal(doc.status, 0);
      const payload = JSON.parse(doc.stdout) as { ok: boolean; scheduling?: { ok: boolean; files: unknown[] } };
      assert.equal(payload.ok, true);
      assert.ok(payload.scheduling);
      assert.equal(payload.scheduling!.ok, true);
      assert.equal(payload.scheduling!.files.length, 1);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor with no schedules.yaml files: no Scheduling section, exit 0', () => {
  const h = makeHomes(['claude']);
  try {
    const install = runCli(['install', '--all', '--silent'], envFor(h));
    assert.equal(install.status, 0);

    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-no-sched-'));
    try {
      const doc = runCliInCwd(['doctor'], envFor(h), ws);
      assert.equal(doc.status, 0);
      assert.doesNotMatch(doc.stdout, /Scheduling/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// ROS-33 — Codex Windows workaround surfaced under the Codex tool block.
// Driven by ROSTER_PLATFORM=win32 so the test runs on any host.
// ──────────────────────────────────────────────────────────────────────────────

test('doctor on win32: emits Codex workaround notice under the Codex tool block', () => {
  const h = makeHomes(['claude', 'codex']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));

    const env = { ...envFor(h), ROSTER_PLATFORM: 'win32' };
    const doc = runCli(['doctor'], env);
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stdout, /codex-windows-19399/);
    assert.match(doc.stdout, /runtime injection ACTIVE/);
    assert.match(doc.stdout, /github\.com\/openai\/codex\/issues\/19399/);
  } finally {
    h.cleanup();
  }
});

test('doctor on win32 --json: workarounds array contains codex-windows-19399', () => {
  const h = makeHomes(['claude', 'codex']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));

    const env = { ...envFor(h), ROSTER_PLATFORM: 'win32' };
    const doc = runCli(['doctor', '--json'], env);
    assert.equal(doc.status, 0);
    const payload = JSON.parse(doc.stdout) as {
      workarounds?: Array<{ id: string; toolKey: string; status: string; reference: string }>;
    };
    assert.ok(Array.isArray(payload.workarounds), 'workarounds present in JSON');
    const w = payload.workarounds!.find((x) => x.id === 'codex-windows-19399');
    assert.ok(w, 'codex-windows-19399 workaround in payload');
    assert.equal(w.toolKey, 'codex');
    assert.equal(w.status, 'active');
    assert.match(w.reference, /openai\/codex\/issues\/19399/);
  } finally {
    h.cleanup();
  }
});

test('doctor on non-win32: emits no workaround notice', () => {
  const h = makeHomes(['claude', 'codex']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));

    const env = { ...envFor(h), ROSTER_PLATFORM: 'darwin' };
    const doc = runCli(['doctor'], env);
    assert.equal(doc.status, 0);
    assert.doesNotMatch(doc.stdout, /codex-windows-19399/, 'no workaround on darwin');
  } finally {
    h.cleanup();
  }
});

// ──────────────────────────────────────────────────────────────────────
// #364 §11-A2 — appendKeysToEnvFile hardening: bounded no-follow read +
// confined atomic write, with the 0o600 permission always re-asserted.
// ──────────────────────────────────────────────────────────────────────

test('appendKeysToEnvFile: creates a new .env atomically at 0o600 and appends only missing keys', () => {
  if (process.platform === 'win32') return;
  const ws = mkdtempSync(join(tmpdir(), 'roster-env-append-new-'));
  try {
    const envPath = join(ws, '.env');
    const first = appendKeysToEnvFile(ws, ['ALPHA', 'BETA']);
    assert.deepEqual(first.added.sort(), ['ALPHA', 'BETA']);
    assert.equal((statSync(envPath).mode & 0o777).toString(8), '600', '.env must be created 0o600');
    assert.match(readFileSync(envPath, 'utf8'), /^ALPHA=\nBETA=\n$/);

    const second = appendKeysToEnvFile(ws, ['ALPHA', 'GAMMA']);
    assert.deepEqual(second.added, ['GAMMA']);
    assert.deepEqual(second.skipped, ['ALPHA']);
    assert.match(readFileSync(envPath, 'utf8'), /GAMMA=/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('appendKeysToEnvFile: re-asserts 0o600 on an existing loosened .env (atomic rename never weakens it)', () => {
  if (process.platform === 'win32') return;
  const ws = mkdtempSync(join(tmpdir(), 'roster-env-append-perm-'));
  try {
    const envPath = join(ws, '.env');
    writeFileSync(envPath, 'EXISTING=1\n');
    chmodSync(envPath, 0o644);
    appendKeysToEnvFile(ws, ['NEWKEY']);
    assert.equal((statSync(envPath).mode & 0o777).toString(8), '600', 'an existing 0644 .env must be tightened to 0600');
    assert.match(readFileSync(envPath, 'utf8'), /EXISTING=1\nNEWKEY=\n$/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('appendKeysToEnvFile: refuses a symlinked .env instead of following it', () => {
  if (process.platform === 'win32') return;
  const ws = mkdtempSync(join(tmpdir(), 'roster-env-append-symlink-'));
  const decoyDir = mkdtempSync(join(tmpdir(), 'roster-env-decoy-'));
  try {
    const decoy = join(decoyDir, 'secrets.env');
    writeFileSync(decoy, 'STOLEN=1\n');
    symlinkSync(decoy, join(ws, '.env'));
    assert.throws(
      () => appendKeysToEnvFile(ws, ['INJECT']),
      (error: unknown) => error instanceof RosterError && error.code === 'UNSAFE_ENV_FILE',
    );
    // The symlink target was never written through.
    assert.equal(readFileSync(decoy, 'utf8'), 'STOLEN=1\n', 'the decoy must be untouched');
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(decoyDir, { recursive: true, force: true });
  }
});

// ──────────────────────────────────────────────────────────────────────
// ROS-38 — --fix tests
// ──────────────────────────────────────────────────────────────────────

test('doctor with .env mode 0644 → exit 1; doctor --fix → exit 0 + mode flips to 0600', () => {
  if (process.platform === 'win32') return;
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-fix-env-'));
    try {
      const envPath = join(ws, '.env');
      writeFileSync(envPath, 'API_KEY=secret\n');
      chmodSync(envPath, 0o644);

      const before = runCliInCwd(['doctor'], envFor(h), ws);
      assert.equal(before.status, 1, `expected fail before fix: ${before.stdout}`);
      assert.match(before.stdout, /\.env permissions/);

      const fix = runCliInCwd(['doctor', '--fix'], envFor(h), ws);
      assert.equal(fix.status, 0, `expected ok after fix: ${fix.stdout}`);
      const finalMode = statSync(envPath).mode & 0o777;
      assert.equal(finalMode.toString(8), '600', `.env should be 0600, got 0${finalMode.toString(8)}`);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor with 0666 agent .env → exit 1; doctor --fix → exit 0 + agent .env flipped to 0600 (ROS-85)', () => {
  if (process.platform === 'win32') return;
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-fix-agent-env-'));
    try {
      // Workspace .env locked down — otherwise the workspace check would
      // dominate the failure signal and we couldn't isolate agent-env logic.
      const wsEnv = join(ws, '.env');
      writeFileSync(wsEnv, 'A=1\n');
      chmodSync(wsEnv, 0o600);

      // Two agent .env files: one warn (0644), one fail (0666).
      const warnDir = join(ws, 'gtm', 'enricher');
      const failDir = join(ws, 'ops', 'janitor');
      mkdirSync(warnDir, { recursive: true });
      mkdirSync(failDir, { recursive: true });
      const warnEnv = join(warnDir, '.env');
      const failEnv = join(failDir, '.env');
      writeFileSync(warnEnv, 'B=2\n');
      writeFileSync(failEnv, 'C=3\n');
      chmodSync(warnEnv, 0o644);
      chmodSync(failEnv, 0o666);

      const before = runCliInCwd(['doctor'], envFor(h), ws);
      assert.equal(before.status, 1, `expected fail before fix: ${before.stdout}`);
      assert.match(before.stdout, /agent \.env perms/);

      const fix = runCliInCwd(['doctor', '--fix'], envFor(h), ws);
      assert.equal(fix.status, 0, `expected ok after fix: ${fix.stdout}`);
      assert.equal((statSync(warnEnv).mode & 0o777).toString(8), '600');
      assert.equal((statSync(failEnv).mode & 0o777).toString(8), '600');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

// #386 pinning test. An unreadable sibling used to classify the directory as
// `unsafe`, so doctor refused before auditing anything. It now classifies as
// `none`, reaching the same v1 audit path every other non-workspace directory
// already reached. This pins that the newly-reachable --fix grants no new
// mutation capability: every fixer is gated on a pre-existing artifact, so the
// only change here is the mode of the .env the caller placed themselves.
test('doctor --fix in a non-workspace dir with an unreadable sibling only chmods a pre-existing loose .env (#386)', () => {
  if (process.platform === 'win32') return;
  if (process.getuid && process.getuid() === 0) return;
  const h = makeHomes(['claude']);
  const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-fix-386-'));
  const candidate = join(ws, 'private-cache');
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const envPath = join(ws, '.env');
    writeFileSync(envPath, 'API_KEY=secret\n');
    chmodSync(envPath, 0o644);
    mkdirSync(candidate);
    chmodSync(candidate, 0o000);

    const before = runCliInCwd(['doctor'], envFor(h), ws);
    assert.equal(
      before.status,
      1,
      `expected fail (loose .env), not UNSAFE_WORKSPACE_MARKER: ${before.stdout}\n${before.stderr}`,
    );
    assert.doesNotMatch(before.stderr, /UNSAFE_WORKSPACE_MARKER/);

    const fix = runCliInCwd(['doctor', '--fix'], envFor(h), ws);
    assert.equal(fix.status, 0, `expected ok after fix: ${fix.stdout}`);
    assert.equal((statSync(envPath).mode & 0o777).toString(8), '600');
    assert.deepEqual(readdirSync(ws).sort(), ['.env', 'private-cache']);
  } finally {
    chmodSync(candidate, 0o755);
    rmSync(ws, { recursive: true, force: true });
    h.cleanup();
  }
});

test('doctor --fix NEVER unsets exported ANTHROPIC_API_KEY (billing-safety contract)', () => {
  const h = makeHomes(['claude', 'codex']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const env = { ...envFor(h), ANTHROPIC_API_KEY: 'sk-ant-test-leaked-key-xxx' };
    const doc = runCli(['doctor', '--fix', '--json'], env);
    // Status MUST stay non-zero — the env var is a billing-safety leak.
    // If --fix ever silently unsets it (a future "helpful" extension), this
    // assertion fails loudly.
    assert.equal(doc.status, 1, 'doctor must keep exit=1 on billing-safety leak even with --fix');
    const payload = JSON.parse(doc.stdout) as {
      ok: boolean;
      safety: { codexPreflight: { status: string; failures?: Array<{ check: string }> } };
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.safety.codexPreflight.status, 'fail');
    const failures = payload.safety.codexPreflight.failures ?? [];
    assert.ok(failures.some((f) => f.check === 'env_anthropic_api_key'), 'preflight still reports the leak');
    // Cross-verify: the env var is still set on this process (we didn't accidentally clear it).
    // (Doctor runs in a child process, so the parent env is untouched regardless;
    // this test pins the assertion to the child-process safety contract.)
  } finally {
    h.cleanup();
  }
});

test('doctor --json payload includes safety, secrets, scheduling_drift sections', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-json-payload-'));
    try {
      const doc = runCliInCwd(['doctor', '--json'], envFor(h), ws);
      const payload = JSON.parse(doc.stdout) as {
        safety?: { bannedPatterns: { status: string } };
        secrets?: { envPermissions: { status: string } };
        scheduling_drift?: { cronDrift: { status: string } };
      };
      assert.ok(payload.safety, 'safety section present');
      assert.ok(payload.secrets, 'secrets section present');
      assert.ok(payload.scheduling_drift, 'scheduling_drift section present');
      assert.ok(typeof payload.safety!.bannedPatterns.status === 'string');
      assert.ok(typeof payload.secrets!.envPermissions.status === 'string');
      assert.ok(typeof payload.scheduling_drift!.cronDrift.status === 'string');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor --json: payload.fix has stable shape (applied:false when --fix not used)', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--silent'], envFor(h));
    const ws = mkdtempSync(join(tmpdir(), 'roster-doctor-fix-shape-'));
    try {
      const noFix = runCliInCwd(['doctor', '--json'], envFor(h), ws);
      const a = JSON.parse(noFix.stdout) as { fix: { applied: boolean; fixed: string[]; failed: unknown[] } };
      // Codex 2nd-pass [MINOR/9]: fix MUST be an object, never null — otherwise
      // `.fix.fixed[]` jq-style scripts break across runs.
      assert.equal(a.fix.applied, false);
      assert.ok(Array.isArray(a.fix.fixed));
      assert.equal(a.fix.fixed.length, 0);
      assert.ok(Array.isArray(a.fix.failed));

      const withFix = runCliInCwd(['doctor', '--fix', '--json'], envFor(h), ws);
      const b = JSON.parse(withFix.stdout) as { fix: { applied: boolean } };
      assert.equal(b.fix.applied, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    h.cleanup();
  }
});

test('doctor --help mentions --fix', () => {
  const r = runCli(['--help'], {});
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--fix/);
});

// ROS-109: doctor scope awareness + shadow collision detection.

function makeWorkspaceDir(root: string): string {
  const ws = mkdtempSync(join(root, 'ws-'));
  writeFileSync(join(ws, 'roster.yaml'), 'schema_version: 2\nworkspace_id: test\ntool_uses: []\nfunctions: {}\nhosts: {}\n');
  writeFileSync(join(ws, 'ROSTER.md'), renderRosterBootstrap());
  return ws;
}

test('ROS-109: doctor outside a workspace defaults to user scope', () => {
  const h = makeHomes(['claude']);
  try {
    runCli(['install', '--all', '--scope', 'user', '--yes', '--silent'], envFor(h));
    const doc = runCli(['doctor'], envFor(h));
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}`);
    assert.match(doc.stdout, /Install scope: user/);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor audits structural and generated activation without legacy project parity', () => {
  const h = makeHomes(['claude']);
  try {
    const ws = makeWorkspaceDir(h.root);
    const env = { ...envFor(h), PATH: '' };
    runCliInCwd(['install', '--tool', 'claude', '--scope', 'project', '--yes', '--silent'], env, ws);
    const doc = runCliInCwd(['doctor'], env, ws);
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}\nstdout: ${doc.stdout}`);
    assert.match(doc.stdout, /Roster v2 workspace/);
    assert.match(doc.stdout, /claude activation: advisory \(assurance: advisory-manual\)/);
    assert.match(
      doc.stdout,
      /shadow scan: .*\.claude\/rules\/\*\* — Codex configured fallback filenames and nested-directory host files are not scanned/,
    );
    assert.doesNotMatch(doc.stdout, /Install scope|Shadow collisions|Scheduling/);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor stays on the v2 structural contract even with quarantined --scope user', () => {
  const h = makeHomes(['claude']);
  try {
    const ws = makeWorkspaceDir(h.root);
    // Install to user scope so there's something to audit.
    runCli(['install', '--all', '--scope', 'user', '--yes', '--silent'], envFor(h));
    const doc = runCliInCwd(['doctor', '--scope', 'user'], envFor(h), ws);
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}`);
    assert.match(doc.stdout, /Roster v2 workspace/);
    assert.doesNotMatch(doc.stdout, /Install scope: user/);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor marks legacy shadow parity not-applicable', () => {
  const h = makeHomes(['claude']);
  try {
    const ws = makeWorkspaceDir(h.root);
    // Install at user scope.
    runCli(['install', '--all', '--scope', 'user', '--yes', '--silent'], envFor(h));
    // ALSO install at project scope — same skill names land in the workspace.
    runCliInCwd(['install', '--tool', 'claude', '--scope', 'project', '--yes', '--silent'], envFor(h), ws);

    const doc = runCliInCwd(['doctor', '--json'], envFor(h), ws);
    assert.equal(doc.status, 0, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      not_applicable: Record<string, { status: string }>;
    };
    assert.equal(payload.not_applicable['user-project-shadowing']?.status, 'not-applicable');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor --json includes structural, generated assurance, and not-applicable sections', () => {
  const h = makeHomes(['claude']);
  try {
    const ws = makeWorkspaceDir(h.root);
    const env = { ...envFor(h), PATH: '' };
    runCliInCwd(['install', '--tool', 'claude', '--scope', 'project', '--yes', '--silent'], env, ws);

    const doc = runCliInCwd(['doctor', '--json'], env, ws);
    assert.equal(doc.status, 0, `stderr: ${doc.stderr}`);
    const payload = JSON.parse(doc.stdout) as {
      workspace: { kind: string };
      structural: { ok: boolean };
      generated: {
        versions: {
          generator_version: string;
          protocol_version: number;
          recorded_generator_versions: string[];
          mixed: boolean;
        };
        lifecycle_capabilities: Array<{ id: string; status: string }>;
        hosts: { claude?: { activation_assurance: string; activation_capability: string } };
        shadows: unknown[];
      };
      rosterVersion: string;
      not_applicable: Record<string, { status: string }>;
    };
    assert.equal(payload.workspace.kind, 'v2');
    assert.equal(payload.structural.ok, true);
    assert.equal(payload.generated.hosts.claude?.activation_assurance, 'advisory-manual');
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.deepEqual(payload.generated.lifecycle_capabilities, HOST_ADAPTER_LIFECYCLE_CAPABILITIES);
    assert.equal(payload.generated.versions.generator_version, payload.rosterVersion);
    assert.equal(payload.generated.versions.protocol_version, 2);
    assert.deepEqual(payload.generated.versions.recorded_generator_versions, [payload.rosterVersion]);
    assert.equal(payload.generated.versions.mixed, false);
    assert.deepEqual(payload.generated.shadows, []);
    assert.equal(payload.not_applicable.scheduling?.status, 'not-applicable');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor derives assurance from current files and the locally detected host', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    const installed = installV2ProjectActivation({
      root: ws,
      host: 'codex',
    });
    assert.equal(installed.assurance, 'advisory-manual');
    const env = { ...envFor(h), PATH: '/usr/bin:/bin' };

    const absentHost = runCliInCwd(['doctor', '--json'], env, ws);
    assert.equal(absentHost.status, 0, absentHost.stderr);
    const absentPayload = JSON.parse(absentHost.stdout) as {
      generated: {
        manifest_status: string;
        hosts: {
          codex?: {
            activation_assurance: string;
            activation_capability: string;
            detected_host_version: string | null;
          };
        };
      };
    };
    assert.equal(absentPayload.generated.manifest_status, 'ok');
    assert.equal(absentPayload.generated.hosts.codex?.activation_assurance, 'advisory-manual');
    assert.equal(absentPayload.generated.hosts.codex?.activation_capability, 'advisory');
    assert.equal(absentPayload.generated.hosts.codex?.detected_host_version, null);

    const bin = join(h.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.144.1"\n');
    chmodSync(join(bin, 'codex'), 0o755);
    const detectedEnv = { ...envFor(h), PATH: `${bin}:/usr/bin:/bin` };
    const detectedHost = runCliInCwd(['doctor', '--json'], detectedEnv, ws);
    assert.equal(detectedHost.status, 0, detectedHost.stderr);
    const detectedPayload = JSON.parse(detectedHost.stdout) as {
      generated: { hosts: { codex?: { activation_assurance: string; activation_capability: string } } };
    };
    assert.equal(detectedPayload.generated.hosts.codex?.activation_assurance, 'auto-loaded');
    assert.equal(detectedPayload.generated.hosts.codex?.activation_capability, 'supported');

    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.144.2"\n');
    const outOfRangeHost = runCliInCwd(['doctor', '--json'], detectedEnv, ws);
    assert.equal(outOfRangeHost.status, 0, outOfRangeHost.stderr);
    const outOfRangePayload = JSON.parse(outOfRangeHost.stdout) as {
      generated: {
        hosts: {
          codex?: {
            activation_assurance: string;
            activation_capability: string;
            detected_host_version: string | null;
          };
        };
      };
    };
    assert.equal(outOfRangePayload.generated.hosts.codex?.activation_assurance, 'advisory-manual');
    assert.equal(outOfRangePayload.generated.hosts.codex?.activation_capability, 'advisory');
    assert.equal(outOfRangePayload.generated.hosts.codex?.detected_host_version, 'codex-cli 0.144.2');
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.144.1"\n');

    const agentsPath = join(ws, 'AGENTS.md');
    const parsedAgents = parseGeneratedMarkdown(readFileSync(agentsPath, 'utf8'))!;
    const { content_hash: _contentHash, ...agentsHeader } = parsedAgents.header;
    writeFileSync(
      agentsPath,
      renderGeneratedMarkdown(agentsHeader, `${parsedAgents.body}\nForged instruction.\n`, parsedAgents.prefix),
    );
    const noncanonical = runCliInCwd(['doctor', '--json'], detectedEnv, ws);
    assert.equal(noncanonical.status, 1, noncanonical.stderr);
    const noncanonicalPayload = JSON.parse(noncanonical.stdout) as {
      generated: {
        manifest_status: string;
        hosts: { codex?: { activation_assurance: string; activation_capability: string } };
      };
    };
    assert.equal(noncanonicalPayload.generated.manifest_status, 'drift');
    assert.equal(noncanonicalPayload.generated.hosts.codex?.activation_assurance, 'advisory-manual');
    assert.equal(noncanonicalPayload.generated.hosts.codex?.activation_capability, 'drifted');

    rmSync(agentsPath);
    assert.equal(statSync(join(ws, CODEX_ROSTER_SKILL_PATH)).isFile(), true);
    const missingFile = runCliInCwd(['doctor', '--json'], env, ws);
    assert.equal(missingFile.status, 1, missingFile.stderr);
    const missingPayload = JSON.parse(missingFile.stdout) as {
      generated: {
        manifest_status: string;
        files: Array<{ path: string }>;
        hosts: { codex?: { activation_assurance: string; activation_capability: string } };
      };
    };
    assert.equal(missingPayload.generated.manifest_status, 'drift');
    assert.equal(missingPayload.generated.hosts.codex?.activation_assurance, 'missing');
    assert.equal(missingPayload.generated.hosts.codex?.activation_capability, 'missing');
    assert.equal(
      missingPayload.generated.files.some((entry) => entry.path === CODEX_ROSTER_SKILL_PATH),
      true,
    );
  } finally {
    h.cleanup();
  }
});

test('v2 doctor emits one shared lifecycle and independent supported activation for both hosts', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    const hostVersions = { claude: '2.1.220 (Claude Code)', codex: 'codex-cli 0.144.1' };
    assert.equal(installV2ProjectActivation({
      root: ws,
      host: 'claude',
      hostVersions,
    }).ok, true);
    assert.equal(installV2ProjectActivation({
      root: ws,
      host: 'codex',
      hostVersions,
    }).ok, true);

    const bin = join(h.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.220 (Claude Code)"\n');
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.144.1"\n');
    chmodSync(join(bin, 'claude'), 0o755);
    chmodSync(join(bin, 'codex'), 0o755);
    const doc = runCliInCwd(['doctor', '--json'], {
      ...envFor(h),
      PATH: `${bin}:/usr/bin:/bin`,
    }, ws);
    assert.equal(doc.status, 0, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: {
        lifecycle_capabilities: Array<{ id: string; status: string }>;
        hosts: Record<string, { activation_capability: string; lifecycle_capabilities?: unknown }>;
      };
    };
    assert.deepEqual(payload.generated.lifecycle_capabilities, HOST_ADAPTER_LIFECYCLE_CAPABILITIES);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'supported');
    assert.equal(payload.generated.hosts.codex?.activation_capability, 'supported');
    assert.equal(payload.generated.hosts.claude?.lifecycle_capabilities, undefined);
    assert.equal(payload.generated.hosts.codex?.lifecycle_capabilities, undefined);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor marks shared ROSTER.md drift on every viable enabled activation', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    const hostVersions = { claude: '2.1.220 (Claude Code)', codex: 'codex-cli 0.144.1' };
    installV2ProjectActivation({ root: ws, host: 'claude', hostVersions });
    installV2ProjectActivation({ root: ws, host: 'codex', hostVersions });

    const rosterPath = join(ws, 'ROSTER.md');
    const parsed = parseGeneratedMarkdown(readFileSync(rosterPath, 'utf8'))!;
    const { content_hash: _contentHash, ...header } = parsed.header;
    writeFileSync(rosterPath, renderGeneratedMarkdown(header, `${parsed.body}\nForged lifecycle.\n`, parsed.prefix));

    const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: { hosts: Record<string, { activation_capability: string }> };
    };
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
    assert.equal(payload.generated.hosts.codex?.activation_capability, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor preserves Claude and Codex fallback assurance asymmetry', () => {
  const h = makeHomes([]);
  try {
    const claudeWs = makeWorkspaceDir(h.root);
    mkdirSync(join(claudeWs, '.claude'), { recursive: true });
    writeFileSync(join(claudeWs, CLAUDE_PROJECT_INSTRUCTIONS_PATH), '# Authored Claude policy\n');
    assert.equal(installV2ProjectActivation({
      root: claudeWs,
      host: 'claude',
      hostVersion: '2.1.220 (Claude Code)',
    }).ok, true);

    const bin = join(h.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.220 (Claude Code)"\n');
    chmodSync(join(bin, 'claude'), 0o755);
    const supported = runCliInCwd(['doctor', '--json'], {
      ...envFor(h),
      PATH: `${bin}:/usr/bin:/bin`,
    }, claudeWs);
    assert.equal(supported.status, 0, supported.stderr);
    const supportedPayload = JSON.parse(supported.stdout) as {
      generated: { hosts: { claude?: { activation_capability: string } } };
    };
    assert.equal(supportedPayload.generated.hosts.claude?.activation_capability, 'supported');

    const advisory = runCliInCwd(['doctor', '--json'], {
      ...envFor(h),
      PATH: '/usr/bin:/bin',
    }, claudeWs);
    const advisoryPayload = JSON.parse(advisory.stdout) as {
      generated: { hosts: { claude?: { activation_capability: string } } };
    };
    assert.equal(advisoryPayload.generated.hosts.claude?.activation_capability, 'advisory');

    const codexWs = makeWorkspaceDir(h.root);
    writeFileSync(join(codexWs, CODEX_PROJECT_INSTRUCTIONS_PATH), '# Authored Codex policy\n');
    assert.equal(installV2ProjectActivation({
      root: codexWs,
      host: 'codex',
      hostVersion: 'codex-cli 0.144.1',
    }).ok, true);
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.144.1"\n');
    chmodSync(join(bin, 'codex'), 0o755);
    const codex = runCliInCwd(['doctor', '--json'], {
      ...envFor(h),
      PATH: `${bin}:/usr/bin:/bin`,
    }, codexWs);
    assert.equal(codex.status, 0, codex.stderr);
    const codexPayload = JSON.parse(codex.stdout) as {
      generated: { hosts: { codex?: { activation_capability: string } } };
    };
    assert.equal(codexPayload.generated.hosts.codex?.activation_capability, 'advisory');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports redundant Claude generated activations as drifted', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    const assurance = resolveActivationAssurance({
      host: 'claude',
      artifact: 'claude-project-rule',
    });
    mkdirSync(join(ws, '.claude/rules'), { recursive: true });
    writeFileSync(
      join(ws, CLAUDE_PROJECT_RULE_PATH),
      renderClaudeProjectInstructions('claude-project-rule', assurance),
    );

    const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: { hosts: { claude?: { activation_capability: string } } };
    };
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
  } finally {
    h.cleanup();
  }
});

// #365: versions and shadows in the generated block, and their composition
// through the #359 dreamer truth table (which is consumed unchanged).

function rehashOldVersion(text: string, version: string): string {
  const parsed = parseGeneratedMarkdown(text)!;
  const { content_hash: _contentHash, ...header } = parsed.header;
  return renderGeneratedMarkdown({ ...header, generator_version: version }, parsed.body, parsed.prefix);
}

function syncManifestFileHashes(ws: string): void {
  const manifestPath = join(ws, GENERATED_MANIFEST_PATH);
  const manifest = parseGeneratedManifest(readFileSync(manifestPath, 'utf8'))!;
  const { manifest_hash: _manifestHash, ...draft } = manifest;
  writeFileSync(manifestPath, renderGeneratedManifest(createGeneratedManifest({
    ...draft,
    files: draft.files.map((entry) => {
      const parsed = parseGeneratedMarkdown(readFileSync(join(ws, ...entry.path.split('/')), 'utf8'))!;
      return { ...entry, content_hash: parsed.header.content_hash };
    }),
  })));
}

type V2DoctorPayload = {
  structural: { ok: boolean };
  generated: {
    versions: { recorded_generator_versions: string[]; mixed: boolean };
    hosts: Record<string, { activation_capability: string } | undefined>;
    shadows: Array<{ path: string; surface_host: string; kind: string }>;
  };
  rosterVersion: string;
  dreamer_activation: Record<string, unknown> & { verdict: string };
};

function v2Doctor(h: Homes, ws: string): { status: number; payload: V2DoctorPayload } {
  const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
  return { status: doc.status, payload: JSON.parse(doc.stdout) as V2DoctorPayload };
}

test('v2 doctor reports mixed generator versions and isolates drift to the stale host', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'codex' }).ok, true);
    const agentsPath = join(ws, CODEX_PROJECT_INSTRUCTIONS_PATH);
    writeFileSync(agentsPath, rehashOldVersion(readFileSync(agentsPath, 'utf8'), '0.0.0-prior'));
    syncManifestFileHashes(ws);

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.generated.versions.mixed, true);
    assert.deepEqual(
      payload.generated.versions.recorded_generator_versions,
      ['0.0.0-prior', payload.rosterVersion],
    );
    assert.equal(payload.generated.hosts.codex?.activation_capability, 'drifted');
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.equal(payload.dreamer_activation.verdict, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor composes a stale file alone to drifted, never blocked', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    const activationPath = join(ws, CLAUDE_PROJECT_INSTRUCTIONS_PATH);
    writeFileSync(activationPath, rehashOldVersion(readFileSync(activationPath, 'utf8'), '0.0.0-prior'));
    syncManifestFileHashes(ws);

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
    assert.deepEqual(payload.generated.shadows, []);
    assert.equal(payload.dreamer_activation.verdict, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor composes a shadow alone to drifted without duplicating it in dreamer_activation', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    writeFileSync(join(ws, 'CLAUDE.md'), readFileSync(join(ws, CLAUDE_PROJECT_INSTRUCTIONS_PATH)));

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.structural.ok, false);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
    assert.deepEqual(
      payload.generated.shadows.map((shadow) => [shadow.path, shadow.kind, shadow.surface_host]),
      [['CLAUDE.md', 'duplicate', 'claude']],
    );
    assert.equal(payload.dreamer_activation.verdict, 'drifted');
    assert.equal('shadows' in payload.dreamer_activation, false);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor fails structural on a GEMINI.md shadow without drifting either host', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    writeFileSync(join(ws, 'GEMINI.md'), readFileSync(join(ws, 'ROSTER.md')));

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.structural.ok, false);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.deepEqual(
      payload.generated.shadows.map((shadow) => [shadow.path, shadow.kind, shadow.surface_host]),
      [['GEMINI.md', 'unsupported-host', 'gemini']],
    );
  } finally {
    h.cleanup();
  }
});

test('v2 doctor keeps an enabled host intact when the shadow surface host is disabled', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    writeFileSync(join(ws, 'AGENTS.override.md'), readFileSync(join(ws, CLAUDE_PROJECT_INSTRUCTIONS_PATH)));

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.structural.ok, false);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.equal('codex' in payload.generated.hosts, false);
    assert.deepEqual(
      payload.generated.shadows.map((shadow) => [shadow.path, shadow.surface_host]),
      [['AGENTS.override.md', 'codex']],
    );
  } finally {
    h.cleanup();
  }
});

test('v2 doctor keeps the inactive dreamer verdict ahead of drift in a no-host workspace', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    runCliInCwd(['update', '--json'], { ...envFor(h), PATH: '' }, ws);
    writeFileSync(join(ws, 'CLAUDE.md'), readFileSync(join(ws, 'ROSTER.md')));

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.equal(payload.structural.ok, false);
    assert.equal(payload.generated.shadows.length, 1);
    assert.equal(payload.dreamer_activation.verdict, 'inactive');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports a diverted rules root as a blocking shadow, never empty metadata', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    const outsideDir = join(h.root, 'outside-rules');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'injected.md'), '# injected rule\n');
    symlinkSync(outsideDir, join(ws, '.claude', 'rules'));

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 1);
    assert.deepEqual(
      payload.generated.shadows.map((shadow) => [shadow.path, shadow.kind, shadow.surface_host]),
      [['.claude/rules', 'unreadable', 'claude']],
    );
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
    assert.ok(
      payload.generated.versions.recorded_generator_versions.length > 0,
      'metadata inspection did not collapse to the empty fallback',
    );
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports zero shadows for authored host memory files', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    const authored = '# My project memory\n';
    const quoting = '# Docs\n\nRoster stamps `<!-- roster:generated` on generated files.\n';
    writeFileSync(join(ws, 'CLAUDE.md'), authored);
    writeFileSync(join(ws, 'CLAUDE.local.md'), quoting);

    const { status, payload } = v2Doctor(h, ws);
    assert.equal(status, 0);
    assert.deepEqual(payload.generated.shadows, []);
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.equal(readFileSync(join(ws, 'CLAUDE.md'), 'utf8'), authored);
    assert.equal(readFileSync(join(ws, 'CLAUDE.local.md'), 'utf8'), quoting);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor drifts a host on unreadable auto-load paths at error severity only', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    const decoy = join(h.root, 'decoy-memory.md');
    writeFileSync(decoy, '# decoy\n');

    symlinkSync(decoy, join(ws, 'CLAUDE.local.md'));
    const localOnly = v2Doctor(h, ws);
    assert.equal(localOnly.status, 0);
    assert.equal(localOnly.payload.generated.hosts.claude?.activation_capability, 'advisory');
    assert.deepEqual(
      localOnly.payload.generated.shadows.map((shadow) => [shadow.path, shadow.kind]),
      [['CLAUDE.local.md', 'unreadable']],
    );

    symlinkSync(decoy, join(ws, 'CLAUDE.md'));
    const both = v2Doctor(h, ws);
    assert.equal(both.status, 1);
    assert.equal(both.payload.generated.hosts.claude?.activation_capability, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor isolates a disabled-host leftover from the enabled host capability', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    const hostVersions = { claude: '2.1.220 (Claude Code)', codex: 'codex-cli 0.144.1' };
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude', hostVersions }).ok, true);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'codex', hostVersions }).ok, true);
    writeFileSync(join(ws, 'roster.yaml'), [
      'schema_version: 2',
      'workspace_id: test',
      'tool_uses: []',
      'functions: {}',
      'hosts:',
      '  claude: enabled',
      '',
    ].join('\n'));

    const bin = join(h.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.220 (Claude Code)"\n');
    chmodSync(join(bin, 'claude'), 0o755);

    const doc = runCliInCwd(['doctor', '--json'], {
      ...envFor(h),
      PATH: `${bin}:/usr/bin:/bin`,
    }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: { hosts: Record<string, unknown> };
      structural: { ok: boolean };
    };
    assert.equal(payload.structural.ok, false);
    assert.equal(
      (payload.generated.hosts.claude as { activation_capability?: string } | undefined)?.activation_capability,
      'supported',
    );
    assert.equal('codex' in payload.generated.hosts, false);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports a viable Codex fallback with stale host metadata as drifted', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    writeFileSync(join(ws, CODEX_PROJECT_INSTRUCTIONS_PATH), '# Authored Codex policy\n');
    assert.equal(installV2ProjectActivation({
      root: ws,
      host: 'codex',
      hostVersion: 'codex-cli 0.144.1',
    }).ok, true);

    const manifestPath = join(ws, GENERATED_MANIFEST_PATH);
    const stored = parseGeneratedManifest(readFileSync(manifestPath, 'utf8'))!;
    const { manifest_hash: _manifestHash, ...draft } = stored;
    const host = stored.hosts.codex!;
    writeFileSync(manifestPath, renderGeneratedManifest(createGeneratedManifest({
      ...draft,
      hosts: {
        ...draft.hosts,
        codex: { ...host, artifacts: [] },
      },
    })));

    const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: { hosts: { codex?: { activation_assurance: string; activation_capability: string } } };
    };
    assert.equal(payload.generated.hosts.codex?.activation_assurance, 'advisory-manual');
    assert.equal(payload.generated.hosts.codex?.activation_capability, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor host derivation fails closed when current activation inspection fails', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({
      root: ws,
      host: 'claude',
      hostVersion: '2.1.220 (Claude Code)',
    }).ok, true);
    const hosts = deriveV2DoctorHosts({
      enabledHosts: ['claude'],
      generatedMetadata: inspectGeneratedAdapterMetadata(ws),
      currentManifest: null,
      hostVersions: { claude: '2.1.220 (Claude Code)' },
    });
    assert.deepEqual(hosts.claude, {
      status: 'enabled',
      activation_assurance: 'missing',
      artifacts: [],
      attestation_fixture: null,
      detected_host_version: '2.1.220 (Claude Code)',
      activation_capability: 'drifted',
    });
  } finally {
    h.cleanup();
  }
});

test('v2 doctor keeps structured host status and redacts machine paths for unreadable activation', {
  skip: process.platform === 'win32',
}, () => {
  const h = makeHomes([]);
  let claudeDir: string | null = null;
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    claudeDir = join(ws, '.claude');
    chmodSync(claudeDir, 0o000);

    const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      generated: { hosts: { claude?: { activation_capability: string } } };
      structural: { diagnostics: Array<{ code: string; path?: string; details: Record<string, unknown> }> };
    };
    assert.doesNotMatch(
      JSON.stringify(payload.structural.diagnostics),
      new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    assert.equal(payload.generated.hosts.claude?.activation_capability, 'drifted');
    assert.ok(payload.structural.diagnostics.some((entry) =>
      entry.code === 'FILESYSTEM_ACCESS_FAILED'
      && entry.path === CLAUDE_PROJECT_RULE_PATH
      && entry.details['cause'] === 'EACCES'
    ));
    assert.ok(payload.structural.diagnostics
      .filter((entry) => entry.details['cause'] === 'EACCES')
      .every((entry) => entry.code === 'FILESYSTEM_ACCESS_FAILED'));
  } finally {
    if (claudeDir !== null) chmodSync(claudeDir, 0o700);
    h.cleanup();
  }
});

test('v2 doctor sanitizes a nested wrong-type activation parent without calling it an access failure', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    assert.equal(installV2ProjectActivation({ root: ws, host: 'claude' }).ok, true);
    rmSync(join(ws, '.claude'), { recursive: true });
    writeFileSync(join(ws, '.claude'), 'wrong type\n');

    const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '/usr/bin:/bin' }, ws);
    assert.equal(doc.status, 1, doc.stderr);
    const payload = JSON.parse(doc.stdout) as {
      structural: { diagnostics: Array<{ code: string; path?: string; details: Record<string, unknown> }> };
    };
    const serialized = JSON.stringify(payload.structural.diagnostics);
    assert.doesNotMatch(serialized, new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(payload.structural.diagnostics.some((entry) =>
      entry.code === 'NOT_REGULAR_FILE'
      && (entry.path === CLAUDE_PROJECT_INSTRUCTIONS_PATH || entry.path === CLAUDE_PROJECT_RULE_PATH)
    ));
    assert.equal(
      payload.structural.diagnostics.some((entry) => entry.code === 'FILESYSTEM_ACCESS_FAILED'),
      false,
    );
  } finally {
    h.cleanup();
  }
});

test('ROS-109: doctor --scope foo exits 1 with usage error', () => {
  const h = makeHomes(['claude']);
  try {
    const r = runCli(['doctor', '--scope', 'foo'], envFor(h));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /scope/i);
  } finally {
    h.cleanup();
  }
});

// #359 acceptance 4: the doctor answers ONE verdict per workspace state, and the
// table is first-match-wins, so each fixture below must also prove it outranks
// the rows beneath it. Every fixture points ROSTER_{CLAUDE,CODEX}_HOME at temp
// scopes: the either-scope skill rule reads the user's real config otherwise.
type DreamerActivation = {
  verdict: string;
  runtime_verified: boolean;
  brain: string;
  structural_ok: boolean;
  instructions: string;
  hosts: Record<string, { activation: string; skill_files: string }>;
  detail: string;
};

function dreamerActivationOf(h: Homes, ws: string): DreamerActivation {
  const doc = runCliInCwd(['doctor', '--json'], { ...envFor(h), PATH: '' }, ws);
  const payload = JSON.parse(doc.stdout) as { dreamer_activation: DreamerActivation };
  return payload.dreamer_activation;
}

function activatedWorkspace(h: Homes): string {
  const ws = makeWorkspaceDir(h.root);
  runCliInCwd(
    ['install', '--tool', 'claude', '--scope', 'project', '--yes', '--silent'],
    { ...envFor(h), PATH: '' },
    ws,
  );
  return ws;
}

function writeDreamerSkill(dir: string): void {
  mkdirSync(join(dir, 'dreamer'), { recursive: true });
  writeFileSync(join(dir, 'dreamer', 'SKILL.md'), '# dreamer\n');
}

test('v2 doctor reports dreamer activation: a workspace enabling no host is inactive', () => {
  const h = makeHomes([]);
  try {
    const ws = makeWorkspaceDir(h.root);
    // A canonical zero-host manifest: every other input is green, so only the
    // empty host set can produce this verdict -- which is the point. Without the
    // early row the vacuous quantifiers below would answer `static-coherent`.
    runCliInCwd(['update', '--json'], { ...envFor(h), PATH: '' }, ws);
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.verdict, 'inactive');
    assert.equal(activation.instructions, 'current');
    assert.equal(activation.structural_ok, true);
    assert.deepEqual(activation.hosts, {});
    assert.equal(activation.runtime_verified, false);
    assert.match(activation.detail, /roster brain doctor/);
    assert.match(activation.detail, /Static file audit only/);
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: a half-declared Brain is blocked', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    writeFileSync(
      join(ws, 'roster.yaml'),
      'schema_version: 2\nworkspace_id: test\ntool_uses: []\nfunctions: {}\n'
      + 'hosts: { claude: enabled }\nbrain:\n  secrets_path: op://vault/item\n',
    );
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.brain, 'partial');
    assert.equal(activation.verdict, 'blocked');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: a symlinked activation file is blocked, not drifted', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    const decoy = join(h.root, 'decoy.md');
    writeFileSync(decoy, '# decoy\n');
    rmSync(join(ws, CLAUDE_PROJECT_INSTRUCTIONS_PATH));
    symlinkSync(decoy, join(ws, CLAUDE_PROJECT_INSTRUCTIONS_PATH));
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.structural_ok, false);
    // The host activation IS drifted here; row 2 outranking row 4 is what makes
    // the verdict name the workspace problem rather than its symptom.
    assert.equal(activation.hosts.claude?.activation, 'drifted');
    assert.equal(activation.verdict, 'blocked');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: an unsafe MANIFEST is blocked, not "no instructions"', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    // The manifest is not in the generated-path identity table, so an unreadable
    // one collapses to `manifest.state = invalid` -- byte-identical, from the
    // truth table's side, to a workspace that was simply never activated. It is
    // not: the instructions may be perfectly current behind an unsafe path.
    const decoy = join(h.root, 'decoy-manifest.json');
    writeFileSync(decoy, '{}\n');
    rmSync(join(ws, GENERATED_MANIFEST_PATH));
    symlinkSync(decoy, join(ws, GENERATED_MANIFEST_PATH));
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.instructions, 'missing');
    assert.equal(activation.hosts.claude?.skill_files, 'present');
    // Without the unsafe-code term this fixture reports `files-only`.
    assert.equal(activation.structural_ok, false);
    assert.equal(activation.verdict, 'blocked');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: skill files with no instructions are files-only', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    rmSync(join(ws, GENERATED_MANIFEST_PATH));
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.instructions, 'missing');
    assert.equal(activation.hosts.claude?.skill_files, 'present');
    assert.equal(activation.verdict, 'files-only');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: no instructions and no skill files is inactive', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    rmSync(join(ws, GENERATED_MANIFEST_PATH));
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.instructions, 'missing');
    assert.equal(activation.hosts.claude?.skill_files, 'absent');
    assert.equal(activation.verdict, 'inactive');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: a hand-edited ROSTER.md is drifted', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    const rosterPath = join(ws, 'ROSTER.md');
    writeFileSync(rosterPath, `${readFileSync(rosterPath, 'utf8')}\nForged lifecycle.\n`);
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.instructions, 'drifted');
    assert.equal(activation.hosts.claude?.skill_files, 'present');
    assert.equal(activation.verdict, 'drifted');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: current instructions with no skill are files-missing', () => {
  const h = makeHomes([]);
  try {
    const ws = activatedWorkspace(h);
    const activation = dreamerActivationOf(h, ws);
    assert.equal(activation.instructions, 'current');
    assert.equal(activation.hosts.claude?.skill_files, 'absent');
    assert.equal(activation.verdict, 'files-missing');
  } finally {
    h.cleanup();
  }
});

test('v2 doctor reports dreamer activation: static-coherent from EITHER skill scope', () => {
  const project = makeHomes([]);
  try {
    const ws = activatedWorkspace(project);
    writeDreamerSkill(join(ws, '.claude', 'skills'));
    const activation = dreamerActivationOf(project, ws);
    assert.equal(activation.verdict, 'static-coherent');
    assert.equal(activation.runtime_verified, false);
  } finally {
    project.cleanup();
  }

  const user = makeHomes([]);
  try {
    const ws = activatedWorkspace(user);
    // No project-scope skill at all: a skill installed at user scope loads for
    // the host just the same, so either scope has to satisfy the rule.
    writeDreamerSkill(join(user.claude, 'skills'));
    const activation = dreamerActivationOf(user, ws);
    assert.equal(activation.hosts.claude?.skill_files, 'present');
    assert.equal(activation.verdict, 'static-coherent');
  } finally {
    user.cleanup();
  }
});
