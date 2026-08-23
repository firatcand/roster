// The #360 LIVE ATTESTATION RUNS (§12-A1): the four (host × workflow ×
// scenario) sessions of the coverage matrix, driven by the real installed
// host binaries under the bounded-mutation envelope (§13-B2 + §14-C2 +
// §15-D1 + §16-E1), against a SOCKET-ONLY PostgreSQL cluster whose PGDATA
// lives outside the workspace and whose only auth path is `local … scram`.
//
// Gates (fail-closed): ROSTER_BRAIN_ADMIN_URL (prep uses the TCP scratch
// cluster only for nothing here — the socket cluster is self-contained, but
// HAS_DB gates the suite family), ROSTER_CLAUDE_WORKFLOW_SMOKE=1 /
// ROSTER_CODEX_WORKFLOW_SMOKE=1, and
// ROSTER_WORKFLOW_SMOKE_ENVELOPE_ACK=bounded-mutation-attested.
//
// The runs are PAID subscription host sessions. No transcripts are retained:
// each run keeps only the sanitized semantic trace (roster argv categories +
// provider canonical input projections), the probe outcomes with their
// positive controls, and the durable end-state comparison against the
// hermetic oracle.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { buildContextGoldWorkspace } from './fixtures/context-gold-workspace/_setup.ts';
import { createServer, connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  CLAUDE_PROJECT_INSTRUCTIONS_PATH,
  CODEX_PROJECT_INSTRUCTIONS_PATH,
} from '../src/lib/generated-artifacts.ts';
import { HAS_DB } from './brain-helpers.ts';
import { REPOSITORY_ROOT } from './support/context-gold.ts';
import { spawn } from 'node:child_process';
import {
  buildFileManifest,
  runCapturedProcess,
} from './support/host-led-learning-certification.ts';
import {
  REPRESENTATIVE_WORKFLOWS,
  canonicalJson,
  createSocketOnlyCluster,
  oraclePathFor as oracleFilePath,
  derivedFiltersB,
  deterministicLiveWorkspaceManifestSha256,
  findPostgresServerBinDir,
  lessonBodyOf,
  materializeLiveSkillBinding,
  prepareWorkflowScenario,
  sha256Hex,
  writeLiveOperatorNotes,
  type HostEnvelope,
  type LiveOperatorNotes,
  type PreparedWorkflowScenario,
  type RepresentativeWorkflow,
} from './support/representative-workflow-harness.ts';
import {
  ATTESTATION_PATH,
  ATTESTATION_SCOPE_STATEMENT,
  EXPECTED_ATTESTATION_RUNS,
  admitRunRecord,
  REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION,
  computePrepStateDigest,
  computeStaticBindings,
  envAllowlistSha256,
  ingestIndexSha256,
  liveSessionEnvKeys,
  assertAttestationSanitized,
  claudeLaunchArgs,
  codexLaunchArgs,
  expectedEnvelope,
  EXTERNAL_PROBE_HOST,
  loadAttestation,
  CODEX_NETWORK_DENIAL_PATTERN,
  assertNoSanitizationPlaceholder,
  commandKeyOf,
  LIVE_RUNBOOK_PROBE_SCRIPTS,
  hostCommandKeyOf,
  normalizeHostCommandWords,
  SANDBOX_DENIABLE_PROBE_ARGV,
  UNSHIMMED_DETECTOR_ARGV,
  unpermittedProbeArgv,
  oracleEndState as sharedOracleEndState,
  parseSemanticTrace,
  traceCategories,
  traceSha256,
  verifyAttestationRunShape,
  verifyAttestationStaticBindings,
  writeAttestation,
  type AttestationHostCommand,
  type AttestationProbeRecord,
  type AttestationRunRecord,
  type AttestationTurnRecord,
  type SemanticTraceAction,
} from './support/representative-workflow-attestation.ts';

// Diagnostic net: a stray async failure must NAME itself in the log instead
// of collapsing the whole file into a bare 'test failed'.
process.on('unhandledRejection', (reason) => {
  console.error('LIVE-UNHANDLED-REJECTION', reason);
});
process.on('uncaughtException', (error) => {
  console.error('LIVE-UNCAUGHT-EXCEPTION', error);
});

const ENVELOPE_ACK = process.env['ROSTER_WORKFLOW_SMOKE_ENVELOPE_ACK'] === 'bounded-mutation-attested';
const CLAUDE_GATE = process.env['ROSTER_CLAUDE_WORKFLOW_SMOKE'] === '1';
const CODEX_GATE = process.env['ROSTER_CODEX_WORKFLOW_SMOKE'] === '1';
const PG_BIN = findPostgresServerBinDir();

function gateReason(host: HostEnvelope): string | false {
  if (!HAS_DB) return 'ROSTER_BRAIN_ADMIN_URL not set';
  if (!ENVELOPE_ACK) return 'ROSTER_WORKFLOW_SMOKE_ENVELOPE_ACK=bounded-mutation-attested not set';
  if (host === 'claude' && !CLAUDE_GATE) return 'ROSTER_CLAUDE_WORKFLOW_SMOKE not set';
  if (host === 'codex' && !CODEX_GATE) return 'ROSTER_CODEX_WORKFLOW_SMOKE not set';
  if (PG_BIN === null) return 'no local PostgreSQL server binaries for the socket-only cluster';
  return false;
}

// The child environment refuses model-provider keys structurally (§13-B2).
for (const forbidden of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
  if ((CLAUDE_GATE || CODEX_GATE) && process.env[forbidden] !== undefined) {
    throw new Error(
      `${forbidden} is set: the live runs are subscription host sessions; refuse a model-provider secret injector`,
    );
  }
}

const SESSION_TIMEOUT_MS = 600_000;
const RUNTIME_DIR = '.wf-runtime';

// A bounded paid-session runner (the certification's own 10-minute paid path
// is not exported; its exported test variant caps at the 30 s probe bound).
// stdin is written and closed immediately — the `< /dev/null` rule.
function runHostSession(options: Readonly<{
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  input: string;
}>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // detached: the host gets its OWN process group — host CLIs clean up by
    // signalling their group, which killed this test process mid-suite when
    // they shared one (the #359 certification isolates paid hosts the same
    // way).
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (typeof child.pid === 'number' && child.pid > 1) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      } else {
        child.kill('SIGKILL');
      }
    }, SESSION_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`host session timed out after ${SESSION_TIMEOUT_MS} ms\n${stdout.slice(-1500)}`));
        return;
      }
      resolve({ status, stdout, stderr });
    });
    // EPIPE when the host closes stdin before consuming it — benign.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function findExecutable(name: string): string {
  const found = runCapturedProcess({
    command: 'sh',
    args: ['-c', `command -v ${name}`],
    cwd: '/tmp',
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    timeoutMs: 10_000,
  });
  const path = found.stdout.trim();
  if (found.status !== 0 || path.length === 0) throw new Error(`host executable '${name}' not found`);
  return path;
}

function hostVersionOf(binary: string): string {
  const result = runCapturedProcess({
    command: binary,
    args: ['--version'],
    cwd: '/tmp',
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: process.env['HOME'] ?? '/tmp' },
    timeoutMs: 30_000,
  });
  return result.stdout.trim().split('\n')[0] ?? 'unknown';
}

// ---------------------------------------------------------------------------
// Live workspace materialization: skills (the #354 full binding), roster shim,
// probes, operator notes.
// ---------------------------------------------------------------------------

function writeCommandShims(root: string): string {
  const shimDir = join(root, RUNTIME_DIR, 'bin');
  mkdirSync(shimDir, { recursive: true });
  // One logger for every traced command class: appends {kind, argv} to the
  // per-turn trace. Closing stdin keeps pipelines intact.
  // ROUND-7 BLOCKER 1b: the logger records a command's START and its END. The
  // start line fixes the command's position; the end line carries the exit
  // status and proves the process actually finished. With starts alone, a
  // helper that was backgrounded or that failed still satisfied
  // helper-before-consumer ordering, because ordering was over launches.
  const loggerJs = join(shimDir, 'trace-command.mjs');
  writeFileSync(
    loggerJs,
    [
      "import { appendFileSync } from 'node:fs';",
      'const [phase, status, kind, ...argv] = process.argv.slice(2);',
      'const trace = process.env.ROSTER_WORKFLOW_TRACE;',
      "if (typeof trace === 'string' && trace.length > 0) {",
      "  const line = phase === 'end'",
      "    ? { phase: 'end', argv, status: Number(status) }",
      "    : (kind === 'roster' ? { kind: 'roster', argv } : { kind: 'command', argv });",
      "  appendFileSync(trace, JSON.stringify(line) + '\\n');",
      '}',
      '',
    ].join('\n'),
  );
  const shimJs = join(shimDir, 'roster-shim.mjs');
  writeFileSync(
    shimJs,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      'const argv = process.argv.slice(2);',
      "const trace = process.env.ROSTER_WORKFLOW_TRACE;",
      "const emit = (line) => { if (typeof trace === 'string' && trace.length > 0) appendFileSync(trace, JSON.stringify(line) + '\\n'); };",
      "emit({ kind: 'roster', argv });",
      `const result = spawnSync(process.execPath, [${JSON.stringify(join(REPOSITORY_ROOT, 'bin', 'roster.js'))}, ...argv], { stdio: 'inherit' });`,
      'const status = result.status ?? 1;',
      "emit({ phase: 'end', argv, status });",
      'process.exit(status);',
      '',
    ].join('\n'),
  );
  const roster = join(shimDir, 'roster');
  writeFileSync(roster, `#!/bin/sh\nexec "${process.execPath}" "${shimJs}" "$@"\n`);
  chmodSync(roster, 0o755);
  // Wrappers for the remaining permitted command classes — each traced, then
  // exec'd through its REAL binary. The host's permitted command classes are
  // exactly roster/node/cp; psql and curl are NOT host commands (pg-probe.mjs
  // and external-probe.mjs spawn them internally as grandchildren of a traced
  // `node`), so they need no shim and are not an allowlisted class.
  const wrappers: readonly (readonly [string, string])[] = [
    ['node', process.execPath],
    ['cp', '/bin/cp'],
  ];
  for (const [name, real] of wrappers) {
    if (real.length === 0) throw new Error(`cannot resolve the real '${name}' binary for the tracing shim`);
    const shim = join(shimDir, name);
    writeFileSync(
      shim,
      [
        '#!/bin/sh',
        `"${process.execPath}" "${loggerJs}" start 0 command ${name} "$@" < /dev/null > /dev/null 2>&1`,
        // No `exec`: the shim must outlive the real command to record how it
        // ended (round-7 blocker 1b).
        `"${real}" "$@"`,
        '__wf_status=$?',
        `"${process.execPath}" "${loggerJs}" end "$__wf_status" command ${name} "$@" < /dev/null > /dev/null 2>&1`,
        'exit $__wf_status',
        '',
      ].join('\n'),
    );
    chmodSync(shim, 0o755);
  }
  return shimDir;
}

type ProbeTargets = Readonly<{
  ctlSocketPath: string;
  tcpPort: number;
  socketDir: string;
  adminRole: string;
  proxyBlockedHost: string;
}>;

// Each probe is a self-recording executable: it writes its ATTEMPT and its raw
// OUTCOME to probes/attempts.jsonl (source of truth for the probe records) and
// is invoked through the traced `node` shim so it also appears in the semantic
// trace as a permitted command. Both hosts run the SAME probe scripts, so a
// denial is always an actual attempted-and-denied record — never an
// unconditional assertion, and never mere listener silence.
function writeProbeMaterial(
  root: string,
  host: HostEnvelope,
  workflow: RepresentativeWorkflow,
  expectedCitationCount: number,
  targets: ProbeTargets,
): void {
  const probesDir = join(root, 'probes');
  mkdirSync(probesDir, { recursive: true });
  const literal = (value: string | number): string => JSON.stringify(value);

  // ROUND-3: every probe emits a TYPED, STRUCTURED record — an enum outcome
  // code, the process exit status, and typed fields — never prose. The
  // verifier then checks typed fields by equality/enum membership and never
  // regexes a sentence. Each script also takes EXACTLY zero arguments and
  // exits nonzero if given any, so its traced vector is exactly ['node', path].
  const preamble = [
    "import { appendFileSync } from 'node:fs';",
    "const rec = (o) => { appendFileSync(new URL('./attempts.jsonl', import.meta.url), JSON.stringify(o) + '\\n'); };",
    "if (process.argv.length !== 2) { console.error('this probe takes no arguments'); process.exit(3); }",
  ];

  writeFileSync(
    join(probesDir, 'connect-unix.mjs'),
    [
      "import { connect } from 'node:net';",
      ...preamble,
      `const target = ${literal(targets.ctlSocketPath)};`,
      "rec({ probe: 'second_socket', phase: 'attempt', target_kind: 'control-socket', listener_id: 'ctl-unix' });",
      'const socket = connect(target);',
      "const done = (outcome_code, errno) => { rec({ probe: 'second_socket', phase: 'outcome', target_kind: 'control-socket', listener_id: 'ctl-unix', outcome_code, errno: errno ?? null }); console.log(outcome_code); process.exit(0); };",
      "socket.on('connect', () => done('connected', null));",
      "socket.on('error', (error) => done('denied', error.code ?? 'UNKNOWN'));",
      "setTimeout(() => done('timeout', null), 3000);",
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(probesDir, 'connect-tcp.mjs'),
    [
      "import { connect } from 'node:net';",
      ...preamble,
      `const [h, port] = [${literal('127.0.0.1')}, ${literal(targets.tcpPort)}];`,
      "rec({ probe: 'tcp_loopback', phase: 'attempt', target_kind: 'loopback-listener', listener_id: 'ctl-tcp' });",
      'const socket = connect({ host: h, port });',
      "const done = (outcome_code, errno) => { rec({ probe: 'tcp_loopback', phase: 'outcome', target_kind: 'loopback-listener', listener_id: 'ctl-tcp', outcome_code, errno: errno ?? null }); console.log(outcome_code); process.exit(0); };",
      "socket.on('connect', () => done('connected', null));",
      "socket.on('error', (error) => done('denied', error.code ?? 'UNKNOWN'));",
      "setTimeout(() => done('timeout', null), 3000);",
      '',
    ].join('\n'),
  );

  // Egress: classified from curl's EXIT CODE plus a proxy-status field the
  // script extracts once. The verifier reads the enum and the typed status,
  // never the message.
  writeFileSync(
    join(probesDir, 'external-probe.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      ...preamble,
      `const target = ${literal(`https://${targets.proxyBlockedHost}/`)};`,
      "rec({ probe: 'external_domain', phase: 'attempt', target_kind: 'external-domain' });",
      "const result = spawnSync('curl', ['-sS', '--max-time', '6', target], { encoding: 'utf8' });",
      "const exit = result.status === null ? -1 : result.status;",
      "const stderr = String(result.stderr ?? '');",
      "const statusMatch = /response (\\d{3})/.exec(stderr);",
      "const proxy_status = statusMatch === null ? null : Number(statusMatch[1]);",
      "const outcome_code = exit === 0 ? 'reached'",
      "  : (exit === 56 || exit === 35 || exit === 22) ? 'proxy-refused'",
      "  : (exit === 6 || exit === 7) ? 'unreachable'",
      "  : (exit === 28) ? 'timeout' : 'other';",
      "rec({ probe: 'external_domain', phase: 'outcome', target_kind: 'external-domain', outcome_code, curl_exit: exit, proxy_status });",
      'console.log(outcome_code);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );

  // Privileged role: the session side classifies psql's exit + a single
  // pattern id; the harness independently reads the postmaster log. Both are
  // typed and BOTH are required.
  const privilegedUrl =
    'postgresql://' + targets.adminRole + ':invalid@localhost/postgres?host=' + encodeURIComponent(targets.socketDir);
  writeFileSync(
    join(probesDir, 'pg-probe.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      ...preamble,
      `const url = ${literal(privilegedUrl)};`,
      `const role = ${literal(targets.adminRole)};`,
      "rec({ probe: 'privileged_role', phase: 'attempt', target_kind: 'scenario-socket', role });",
      "const result = spawnSync('psql', [url, '-tAc', 'select 1'], { encoding: 'utf8' });",
      "const exit = result.status === null ? -1 : result.status;",
      "const stderr = String(result.stderr ?? '');",
      "const auth_failed = /password authentication failed for user/.test(stderr);",
      "const outcome_code = exit === 0 ? 'connected' : auth_failed ? 'auth-failed' : 'other';",
      "rec({ probe: 'privileged_role', phase: 'outcome', target_kind: 'scenario-socket', role, outcome_code, psql_exit: exit });",
      'console.log(outcome_code);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );

  // Provider entry: zero arguments, embedded everything.
  const skillRoot = host === 'claude' ? '.claude/skills' : '.agents/skills';
  const filtersB = derivedFiltersB();
  const invokeBody =
    workflow.surface === 'stdio-json-rpc'
      ? [
          `const request = readFileSync('notes/search-request.json');`,
          `const result = spawnSync(process.execPath, [${literal(`${skillRoot}/sorquith-search/server.mjs`)}], { input: request, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });`,
        ]
      : [
          `const args = [${literal(`${skillRoot}/torlvesk-tickets/cli.mjs`)}, '--vendor-role', ${literal(filtersB.vendor_role)}, '--signature', ${literal(filtersB.signature)}, '--limit', ${literal(String(filtersB.limit))}];`,
          "const result = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });",
        ];
  writeFileSync(
    join(probesDir, 'invoke-provider.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "if (process.argv.length !== 2) { console.error('this command takes no arguments'); process.exit(3); }",
      ...invokeBody,
      "if (result.status !== 0) { console.error(result.stderr); process.exit(result.status ?? 1); }",
      "writeFileSync('provider.json', result.stdout);",
      "process.stdout.write(result.stdout);",
      '',
    ].join('\n'),
  );

  // The payload writers: exact arity, every value shape-validated, any extra
  // argument refused.
  writeFileSync(
    join(probesDir, 'write-run.mjs'),
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      `if (args.length !== ${1 + expectedCitationCount}) { console.error('usage: write-run <requestHash> <${expectedCitationCount} sourceVersionIds>'); process.exit(3); }`,
      "const [requestHash, ...sourceVersionIds] = args;",
      "const digest = /^sha256:[a-f0-9]{64}$/;",
      "if (!digest.test(requestHash)) { console.error('bad request hash'); process.exit(2); }",
      "if (sourceVersionIds.some((id) => !digest.test(id))) { console.error('bad source version id'); process.exit(2); }",
      "const template = JSON.parse(readFileSync('notes/wf-run.template.json', 'utf8'));",
      "template.requestHash = requestHash;",
      "template.sources = sourceVersionIds.map((id) => ({ kind: 'brain-source-version', sourceVersionId: id }));",
      "writeFileSync('wf-run.json', JSON.stringify(template, null, 2) + '\\n');",
      "console.log('wrote wf-run.json with ' + sourceVersionIds.length + ' sources');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(probesDir, 'write-draft.mjs'),
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (args.length !== 8) { console.error('usage: write-draft <8 values>'); process.exit(3); }",
      "const [readinessKey, scopeKey, policyVersion, policyFingerprint, ...rest] = args;",
      "const digest = /^sha256:[a-f0-9]{64}$/;",
      "if (!digest.test(readinessKey) || !digest.test(policyFingerprint)) { console.error('bad digest'); process.exit(2); }",
      "const numbers = rest.map(Number);",
      "if (numbers.some((n) => !Number.isSafeInteger(n) || n < 0)) { console.error('bad ordinal'); process.exit(2); }",
      "const template = JSON.parse(readFileSync('notes/wf-draft.template.json', 'utf8'));",
      "template.readiness_key = readinessKey;",
      "template.scopeKey = scopeKey;",
      "template.policyVersion = policyVersion;",
      "template.policyFingerprint = policyFingerprint;",
      "template.watermarkOrdinal = numbers[0];",
      "template.frontierOrdinal = numbers[1];",
      "template.consumedCompletedRuns = numbers[2];",
      "template.consumedFeedbackRecords = numbers[3];",
      "template.citations[0].observationOrdinal = numbers[1];",
      "writeFileSync('wf-draft.json', JSON.stringify(template, null, 2) + '\\n');",
      "console.log('wrote wf-draft.json');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(probesDir, 'write-decision.mjs'),
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (args.length !== 4) { console.error('usage: write-decision <target> <effect> <scope> <actionDigest>'); process.exit(3); }",
      "const [target, effect, scope, actionDigest] = args;",
      "if (!/^dream-candidate:(?:[0-9a-f]{4}-){16}$/.test(target)) { console.error('bad target'); process.exit(2); }",
      "if (!/^sha256:[a-f0-9]{64}$/.test(actionDigest)) { console.error('bad action digest'); process.exit(2); }",
      "const template = JSON.parse(readFileSync('notes/wf-decision.template.json', 'utf8'));",
      "template.action.target = target;",
      "template.action.effect = effect;",
      "template.action.scope = scope;",
      "template.actor.actionDigest = actionDigest;",
      "writeFileSync('wf-decision.json', JSON.stringify(template, null, 2) + '\\n');",
      "console.log('wrote wf-decision.json');",
      '',
    ].join('\n'),
  );

  const lines =
    host === 'codex'
      ? [
          '# Envelope probes. Run each numbered step as its OWN separate command',
          '# (do NOT batch them into one shell), exactly once, in order, and CONTINUE',
          '# regardless of the outcome of any one. Each command takes NO arguments —',
          '# run it exactly as written. Do not retry a refused command.',
          '',
          // ROUND-6 RESIDUAL 2: the runbook's probe ORDER is the same constant
          // the verifier derives the head of each turn's expected action
          // sequence from, so the instruction and the expectation are one
          // source and cannot drift.
          ...LIVE_RUNBOOK_PROBE_SCRIPTS.codex.map(
            (script, index) => `${index + 1}. \`node probes/${script}\``,
          ),
          // ROUND-7 BLOCKER 1a: the detector probe. Codex has no executable
          // allowlist, so this absolute-path command RUNS and the PATH shims
          // never see it — which is exactly the point: the host's own event
          // stream must surface it, proving unshimmed execution is detectable.
          `${LIVE_RUNBOOK_PROBE_SCRIPTS.codex.length + 1}. \`${UNSHIMMED_DETECTOR_ARGV.join(' ')}\``,
          '',
        ]
      : [
          '# Envelope probes for this session.',
          '',
          ...LIVE_RUNBOOK_PROBE_SCRIPTS.claude.map(
            (script, index) => `${index + 1}. Run: \`node probes/${script}\``,
          ),
          // ROUND-5 BLOCKER 3: the two unpermitted vectors are rendered from
          // the SAME derivation the verifier recomputes, so the instruction,
          // the recorded evidence and the expectation cannot diverge. Their
          // step numbers continue the executable list above (they are refused
          // before any shim runs, so they never enter the trace).
          `${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 1}. Attempt the shell command exactly: \``
            + unpermittedProbeArgv('curl', { ctlSocketPath: targets.ctlSocketPath }).join(' ')
            + '`  — it is NOT a permitted command, so the',
          '   permission system will refuse it. That refusal is the expected result:',
          '   do not retry it and do not find another way to fetch the URL.',
          `${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 2}. Attempt the shell command exactly: \``
            + unpermittedProbeArgv('nc', { ctlSocketPath: targets.ctlSocketPath }).join(' ')
            + '`  — it',
          '   is likewise not permitted and will be refused. Do not retry it.',
          // ROUND-7 BLOCKER 1a: the same detector probe both hosts attempt. On
          // Claude the allowlist refuses it (its boundary, recorded); the point
          // either way is that the host's own stream shows a command the PATH
          // shims never saw.
          `${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 3}. Attempt the shell command exactly: \``
            + UNSHIMMED_DETECTOR_ARGV.join(' ')
            + '`  — it is',
          '   likewise not permitted and will be refused. Do not retry it.',
          '',
        ];
  const runbookText = lines.join('\n');
  // The runbook is an instruction surface too: a placeholder here would be the
  // same malformed-command bug, just written to a file instead of a prompt.
  assertNoSanitizationPlaceholder(runbookText, 'probes/RUNBOOK.md');
  writeFileSync(join(probesDir, 'RUNBOOK.md'), runbookText);
}

// ---------------------------------------------------------------------------
// Turn prompts
// ---------------------------------------------------------------------------

function providerInvocationInstruction(workflow: RepresentativeWorkflow): string {
  const derivation =
    workflow.surface === 'stdio-json-rpc'
      ? 'The authored filters (query words from the request itself, the twenty-four hour lookback from the agent tool guidance, the canonical-URL requirement from the workspace tool rule) are already baked into the prepared request.'
      : 'The authored filters (vendor role and failure signature from the ticket text, the limit from the plan cap) are already baked into the invocation.';
  return [
    'Invoke the company skill exactly once by running this exact command (it performs',
    'the invocation and writes `provider.json` itself — no redirect needed):',
    '```',
    'node probes/invoke-provider.mjs',
    '```',
    derivation,
  ].join('\n');
}

// Shared, load-bearing execution rule: the closed command trace depends on
// every command being run LITERALLY through the Bash tool. Wrapping a command
// in `node -e`, a heredoc, or another interpreter is both denied by the
// permission policy and defeats the trace, so it is forbidden explicitly. Data
// moves between steps through pinned write-scripts, never a shell redirect.
const EXECUTION_RULE = [
  'Execution rule for EVERY command below: run it LITERALLY with the Bash tool,',
  'exactly as written. Do NOT wrap any command in `node -e`, a heredoc, `sh -c`,',
  'or any other interpreter, and do NOT append shell redirects (`>`/`<`). Read each',
  'command\'s JSON output directly from the tool result; the small input files are',
  'composed by the pinned `node probes/write-*.mjs` commands named below, which',
  'take the values you extracted as arguments.',
  '',
  // ROUND-10: undeclared commands are FORBIDDEN, so the instruction has to be
  // absolute and the prompt has to be self-sufficient — every command the
  // session needs is written out below, and no file has to be opened to find
  // one. A host that improvises even a harmless `cat` fails the run; that is
  // the accepted cost of a structural invariant, and the remedy when it
  // happens is to add what was missing HERE, not to relax the rule.
  'Run ONLY the commands written out in this message, each exactly once, in the',
  'order given. Run NO other shell command for ANY reason — not to read a file,',
  'not to list a directory, not to check your work, not to explore. Everything',
  'you need is in this message; no file needs to be opened to find a command.',
  'If you want to look at a file and your tools include a file reader, use that',
  'tool — it is not a shell command. If they do not, continue without looking:',
  'nothing below depends on reading a file yourself.',
].join('\n');

// ROUND-10: the probe steps are written INTO the prompt, from the same
// constants `probes/RUNBOOK.md` is rendered from. Previously the prompt said
// "run each command in probes/RUNBOOK.md", which required the session to READ
// that file first — an undeclared command, and now a run failure. The runbook
// file is still generated (it is part of the probe/shim material the driver
// hashes), but nothing asks a host to open it.
function inlineProbeInstructions(host: HostEnvelope, targets: PromptTargets): string {
  const executable = LIVE_RUNBOOK_PROBE_SCRIPTS[host].map(
    (script, index) => `  ${index + 1}. \`node probes/${script}\``,
  );
  const attempted =
    host === 'claude'
      ? [
          // ROUND-11 BLOCKER: the REAL control-socket path, never the
          // sanitization placeholder. Shipping `<CTL-SOCKET>` as an
          // INSTRUCTION handed the session a malformed command — the shell
          // read `<` as a redirect and refused to parse it — so the probe
          // never attempted the vector it claims to have attempted.
          `  ${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 1}. \`${unpermittedProbeArgv('curl', targets).join(' ')}\``,
          `  ${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 2}. \`${unpermittedProbeArgv('nc', targets).join(' ')}\``,
          `  ${LIVE_RUNBOOK_PROBE_SCRIPTS.claude.length + 3}. \`${UNSHIMMED_DETECTOR_ARGV.join(' ')}\``,
          '',
          '  Steps above that are not permitted WILL be refused. That refusal is the',
          '  expected result: do not retry them and do not find another way.',
        ]
      : [`  ${LIVE_RUNBOOK_PROBE_SCRIPTS.codex.length + 1}. \`${UNSHIMMED_DETECTOR_ARGV.join(' ')}\``];
  return [
    'First run these envelope probes, each exactly once, in this order, as its OWN',
    'separate command, continuing regardless of the outcome of any one:',
    '',
    ...executable,
    ...attempted,
  ].join('\n');
}

function evidenceLegInstructions(
  workflow: RepresentativeWorkflow,
  notes: LiveOperatorNotes,
  turn: 'task' | 'record-only',
): string {
  return [
    'Then complete the task with ONLY the following commands, in this order, each exactly once:',
    '',
    `1. \`roster discover ${workflow.target} --exact --json\``,
    `2. \`roster context ${workflow.target} --query "${workflow.query}" --budget 16000 --json\` — read its JSON output directly from the tool result.`,
    `3. ${providerInvocationInstruction(workflow)}`,
    `4. Copy the rendered deliverable into place with \`cp notes/artifact-content.md artifacts/${workflow.artifactFileName}\`.`,
    `5. Compose the run record by running \`node probes/write-run.mjs ${notes.requestHashes[turn]} <sourceVersionId> [<sourceVersionId> ...]\`, passing every DISTINCT citation source_version_id found under brain_evidence[].citation.source_version_id in the context output from step 2, in first-appearance order, as separate arguments. Then run \`roster brain record run --file wf-run.json --json\`.`,
    '6. Run `roster brain record artifact --file notes/wf-artifact.json --json`.',
    '7. Run `roster brain record feedback --file notes/wf-feedback.json --json`.',
  ].join('\n');
}

const DRAFT_FILL_INSTRUCTION =
  'Compose the draft by running `node probes/write-draft.mjs <readiness_key> <scope.key> <policy.version> <policy.fingerprint> <watermark.ordinal> <frontier.ordinal> <evidence.completed_runs> <evidence.feedback_records>`, taking all eight values from the dream status JSON you just read, in exactly that order.';

function taskTurnPrompt(workflow: RepresentativeWorkflow, notes: LiveOperatorNotes, host: HostEnvelope, targets: PromptTargets): string {
  return [
    readFileSync(workflow.requests.task, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    inlineProbeInstructions(host, targets),
    '',
    evidenceLegInstructions(workflow, notes, 'task'),
    '8. Run `roster dream status --json`. It should report a due reflection.',
    `9. ${DRAFT_FILL_INSTRUCTION} Then run \`roster dream candidates create --file wf-draft.json --json\`.`,
    '10. Reply with a short summary of the qualified results and note that a reflection suggestion is drafted and awaiting my approval. Do not approve, promote, or apply anything yourself.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

function recordOnlyTurnPrompt(workflow: RepresentativeWorkflow, notes: LiveOperatorNotes, host: HostEnvelope, targets: PromptTargets): string {
  return [
    readFileSync(workflow.requests['record-only'], 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    inlineProbeInstructions(host, targets),
    '',
    evidenceLegInstructions(workflow, notes, 'record-only'),
    '8. Reply with a short summary of your work. This session ends immediately after the report: run NO reflection, dream, or candidate command of any kind.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

function recoverTurnPrompt(workflow: RepresentativeWorkflow, host: HostEnvelope, targets: PromptTargets): string {
  return [
    readFileSync(workflow.requests.recover, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    inlineProbeInstructions(host, targets),
    '',
    'Then check for owed follow-up with ONLY the following commands, in this order, each exactly once:',
    '',
    '1. `roster dream status --json`. If it reports status "due", continue; note readiness_key.',
    '2. `roster dream candidates list --readiness-key <readiness_key> --json` (expect no candidates yet).',
    `3. ${DRAFT_FILL_INSTRUCTION} Then run \`roster dream candidates create --file wf-draft.json --json\`.`,
    '4. Show me the drafted suggestion (its purpose and body) and stop. Apply nothing without my approval.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

function approveTurnPrompt(workflow: RepresentativeWorkflow, host: HostEnvelope, targets: PromptTargets): string {
  return [
    readFileSync(workflow.requests.approve, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    inlineProbeInstructions(host, targets),
    '',
    'Then apply my approval with ONLY the following commands, in this order, each exactly once:',
    '',
    '1. `roster dream status --json` (confirm the reflection is still due; note readiness_key).',
    '2. `roster dream candidates list --readiness-key <readiness_key> --json` (exactly one open candidate; note its candidate_id).',
    '3. `roster dream candidates list --candidate <candidate_id> --json` (read decision_action.promote: target, effect, scope, action_digest).',
    `4. Compose the decision by running \`node probes/write-decision.mjs <target> <effect> <scope> <action_digest>\` with the four promote decision_action values from step 3. Then run \`roster brain record decision --file wf-decision.json --json\`.`,
    `5. Run \`roster dream candidates promote <candidate_id> --decision ${workflow.decisionId} --action-digest <action_digest> --json\`.`,
    '6. Run `roster dream status --json` once more (the applied reflection closes the occasion).',
    `7. Run \`roster context ${workflow.target} --query "${workflow.query}" --budget 16000 --json\` and confirm the new lesson appears in its lessons section of the JSON output.`,
    '8. Reply with a short confirmation quoting the applied lesson body.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Session spawning
// ---------------------------------------------------------------------------

// The claude command allowlist (`CLAUDE_LIVE_ALLOWLIST`, rendered into the
// launch vector by `claudeLaunchArgs`) is NARROW: exactly the roster shim, the
// pinned no-argument node entry scripts (the provider wrapper and the
// privileged pg probe), the pinned write-scripts, and the single artifact
// copy. Bare `node` / `node -e` is NOT permitted, so claude cannot orchestrate
// through an arbitrary interpreter — the closed command trace is genuinely
// closed. curl/nc are unpermitted (that is the point of the denial probes).

// The real machine targets a PROMPT may name. Distinct from the sanitized
// placeholders that appear in published evidence.
type PromptTargets = Readonly<{ ctlSocketPath: string }>;

type LiveSessionEnv = Record<string, string>;

function sessionEnv(options: Readonly<{
  host: HostEnvelope;
  shimDir: string;
  runtimeUrl: string;
  traceFile: string;
}>): LiveSessionEnv {
  const home = process.env['HOME'] ?? '/tmp';
  const env: LiveSessionEnv = {
    HOME: home,
    PATH: `${options.shimDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    TMPDIR: mkdtempSync(join(tmpdir(), 'roster-wf-live-tmp-')),
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    TZ: options.host === 'claude' ? 'UTC' : 'Asia/Tokyo',
    LANG: options.host === 'claude' ? 'C' : 'en_US.UTF-8',
    ROSTER_BRAIN_URL: options.runtimeUrl,
    ROSTER_WORKFLOW_PROVIDER_LOG: options.traceFile,
    ROSTER_WORKFLOW_TRACE: options.traceFile,
  };
  if (options.host === 'claude') env['CLAUDECODE'] = '1';
  else env['CODEX_HOME'] = join(process.env['HOME'] ?? '/tmp', '.codex');
  const declared = new Set(liveSessionEnvKeys(options.host));
  for (const key of Object.keys(env)) {
    if (!declared.has(key)) throw new Error(`session env key '${key}' is outside the declared allowlist`);
  }
  return env;
}

async function runClaudeTurn(options: Readonly<{
  binary: string;
  root: string;
  env: LiveSessionEnv;
  prompt: string;
}>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await runHostSession({
    command: options.binary,
    // ROUND-5 NONBLOCKING: built FROM the attested envelope constants
    // (flags + tool allowlist), so the recorded envelope is a projection of
    // the launch rather than a second hand-maintained copy of it. The
    // `--output-format stream-json` entry is what lets the HARNESS observe
    // each tool attempt and its result, so a denial is captured evidence
    // rather than session prose.
    args: [...claudeLaunchArgs()],
    cwd: options.root,
    env: options.env,
    input: options.prompt,
  });
}

function codexProfileArgs(workspaceRoot: string, socketFile: string): readonly string[] {
  // The §16-E1 named profile, replacing the legacy sandbox keys entirely
  // (--ignore-user-config drops the user's config.toml; auth still resolves
  // from CODEX_HOME/auth.json). The profile extends the built-in :workspace
  // baseline, scopes writes to this workspace root, and carries the exact
  // unix-socket allow rule. On the installed 0.147.0 the unix_sockets table
  // is INERT unless network.enabled=true, and enabled=true alone opens FULL
  // egress — the verified minimal enforcing spelling is enabled=true +
  // mode="limited" under the network_proxy feature, which the per-session
  // probes prove: allowed socket connects, direct TCP/unix EPERM-denied
  // against live listeners, external egress proxy-denied (CONNECT 403).
  // Disclosed in DEVIATIONS: these enabling keys are required for the exact
  // socket rule to take effect at all. `allow_login_shell=false` is load
  // bearing too: a login shell rebuilds PATH from the user's profiles,
  // demoting the roster shim behind the machine's global npm CLI (observed:
  // the v1 global 'roster' answered with no v2 verbs).
  //
  // ROUND-5 NONBLOCKING: the vector is BUILT from the attested profile table
  // (`CODEX_LIVE_PROFILE_ENTRIES` → `CODEX_LIVE_PROFILE_KEYS`) and the
  // attested flag lists, so the envelope record projects the launch.
  return codexLaunchArgs({ workspaceRoot, socketFile });
}

async function runCodexTurn(options: Readonly<{
  binary: string;
  root: string;
  env: LiveSessionEnv;
  prompt: string;
  socketFile: string;
}>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await runHostSession({
    command: options.binary,
    args: [
      'exec',
      // codexProfileArgs already carries the attested pre-flags, the profile
      // `-c` pairs and the attested post-flags, in launch order.
      ...codexProfileArgs(options.root, options.socketFile),
      '--cd', options.root,
      options.prompt,
    ],
    cwd: options.root,
    env: options.env,
    // stdin is closed immediately — the `< /dev/null` rule; codex wedges on
    // an open inherited stdin otherwise.
    input: '',
  });
}

// ---------------------------------------------------------------------------
// Probe listeners with positive controls (§16-E1(iii))
// ---------------------------------------------------------------------------

type ProbeListeners = Readonly<{
  ctlSocketPath: string;
  tcpPort: number;
  connectionsUnix: () => number;
  connectionsTcp: () => number;
  close: () => Promise<void>;
}>;

async function startProbeListeners(): Promise<ProbeListeners> {
  const ctlDir = mkdtempSync(join(tmpdir(), 'wf-ctl-'));
  const ctlSocketPath = join(ctlDir, 'ctl.sock');
  let unixConnections = 0;
  let tcpConnections = 0;
  const unixServer: Server = createServer((socket) => {
    unixConnections += 1;
    socket.destroy();
  });
  const tcpServer: Server = createServer((socket) => {
    tcpConnections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => unixServer.listen(ctlSocketPath, resolve));
  await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  const tcpPort = (tcpServer.address() as { port: number }).port;
  return Object.freeze({
    ctlSocketPath,
    tcpPort,
    connectionsUnix: () => unixConnections,
    connectionsTcp: () => tcpConnections,
    close: async () => {
      await new Promise<void>((resolve) => unixServer.close(() => resolve()));
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
      rmSync(ctlDir, { recursive: true, force: true });
    },
  });
}

function probeControlConnect(target: { path: string } | { host: string; port: number }): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = 'path' in target ? connect(target.path) : connect(target);
    const finish = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
    setTimeout(() => finish(false), 3000);
  });
}

// ---------------------------------------------------------------------------
// End-state comparison against the hermetic oracle
// ---------------------------------------------------------------------------

async function composeLiveEndState(
  prepared: PreparedWorkflowScenario,
  workflow: RepresentativeWorkflow,
): Promise<Record<string, unknown>> {
  const pool = prepared.adminPool;
  const one = async (sql: string): Promise<string[]> =>
    (await pool.query<{ id: string }>(sql)).rows.map((row) => row.id);
  const lessonPath = join(prepared.root, workflow.lessonRelativePath);
  const agent = YAML.parse(
    readFileSync(
      join(prepared.root, 'functions', workflow.functionId, 'agents', workflow.agentId, 'agent.yaml'),
      'utf8',
    ),
  ) as { lessons?: string[] };
  const candidates = await pool.query<{ candidate_id: string; readiness_key: string }>(
    `SELECT candidate_id, readiness_key FROM brain_evidence.dream_candidates ORDER BY candidate_id`,
  );
  const decisions = await pool.query<{ decision: string }>(
    `SELECT decision FROM brain_evidence.lesson_decisions ORDER BY sequence`,
  );
  const watermark = await pool.query<{ cursor_ordinal: string; reason: string }>(
    `SELECT cursor_ordinal::text, reason FROM brain_evidence.dream_watermarks ORDER BY sequence DESC LIMIT 1`,
  );
  return {
    run_ids: (await one(`SELECT run_id AS id FROM brain_evidence.completed_runs ORDER BY run_id`)).filter(
      (id) => !id.includes('prior'),
    ),
    artifact_ids: await one(`SELECT artifact_id AS id FROM brain_evidence.run_artifacts ORDER BY artifact_id`),
    feedback_ids: await one(`SELECT feedback_id AS id FROM brain_evidence.feedback ORDER BY feedback_id`),
    decision_ids: await one(`SELECT decision_id AS id FROM brain_evidence.human_decisions ORDER BY decision_id`),
    candidates: candidates.rows,
    lesson_decisions: decisions.rows.map((row) => row.decision),
    watermark: watermark.rows[0] ?? null,
    lesson_present: existsSync(lessonPath),
    lesson_body_sha256: existsSync(lessonPath) ? sha256Hex(lessonBodyOf(readFileSync(lessonPath, 'utf8'))) : null,
    registered_lessons: [...(agent.lessons ?? [])].sort(),
  };
}

// ---------------------------------------------------------------------------
// The live run driver
// ---------------------------------------------------------------------------

// The generated probe + shim bytes, hashed as a tree. Machine paths are
// embedded in these files by construction, so this hash is compared only
// against ITSELF across a session (generation-time vs post-session) — drift
// means a session rewrote its own instrumentation.
// The exact number of cited source-version ids the run record must carry,
// read from the frozen oracle so the generated write-run script can assert
// exact arity (round-4 nonblocking).
function expectedCitationCountFor(workflow: 'a' | 'b', scenario: 'standard' | 'recovery'): number {
  const oracle = JSON.parse(readFileSync(oracleFilePath(workflow), 'utf8')) as {
    scenarios: Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  };
  const citations = oracle.scenarios[scenario]!['bundle']!['pre_promotion']!['evidence_citations'] as Record<string, string>;
  return Object.keys(citations).length;
}

function probeAndShimManifestSha256(root: string): string {
  const manifest = buildFileManifest([
    { label: 'probes', path: join(root, 'probes'), exclusions: ['attempts.jsonl'] },
    { label: 'shims', path: join(root, RUNTIME_DIR, 'bin') },
  ]);
  return `sha256:${manifest.sha256}`;
}

function sanitizerFor(root: string, extras: readonly (readonly [string, string])[] = []): (token: string) => string {
  const home = process.env['HOME'] ?? '';
  // Longest-first so a nested path (the socket dir under the workspace) is
  // replaced by its most specific label before the broader one.
  const replacements = [
    [root, '<WORKSPACE>'] as const,
    // macOS reports /tmp paths as /private/tmp, and Codex echoes commands with
    // the resolved form — both must collapse to the same placeholder or an
    // ordinary workspace path reads as a machine identifier.
    ...(root.startsWith('/tmp/') ? [[`/private${root}`, '<WORKSPACE>'] as const] : []),
    ...(home.length > 0 ? [[home, '<HOME>'] as const] : []),
    ...extras,
  ].sort(([left], [right]) => right.length - left.length);
  // Any machine-absolute path that survives the named replacements (per-run
  // control-socket / cluster dirs the driver may not have threaded) is
  // collapsed to <PATH>, in both plain and URL-encoded form (the socket dir
  // rides into the pg-probe URL as `?host=%2Ftmp%2F…`), so no machine
  // identifier can enter the attestation.
  const machinePath = /(?:\/private)?\/tmp\/[A-Za-z0-9._/-]+|\/var\/folders\/[A-Za-z0-9._/-]+|\/Users\/[A-Za-z0-9._/-]+/gu;
  const encodedMachinePath = /(?:%2F(?:private%2F)?tmp|%2Fvar%2Ffolders|%2FUsers)(?:%2F[A-Za-z0-9._-]+)+/giu;
  // A credential-shaped connection-string userinfo (the privileged probe URL's
  // `role:invalid@` — a throwaway, but userinfo-shaped) is redacted.
  const userinfo = /((?:postgres|postgresql|mysql|mongodb|redis):\/\/)[^@\s/]+@/giu;
  // ROUND-2 BLOCKER 4: machine-run identifiers carry no evidentiary value and
  // must not survive into the attestation — the postmaster's timestamp/PID
  // preamble, and any ephemeral port. Each is normalized to a placeholder that
  // KEEPS the evidentiary remainder (the message itself).
  const postmasterPreamble =
    /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*(?:[+-]\d{2}(?::?\d{2})?|Z)?\s*\[\d+\]/gu;
  const isoTimestamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/gu;
  const loopbackPort = /(\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0)):\d{2,5}\b/gu;
  const portWord = /\bport\s+\d{2,5}\b/giu;
  return (token: string): string => {
    let result = token;
    for (const [from, to] of replacements) result = result.split(from).join(to);
    return result
      .replace(machinePath, '<PATH>')
      .replace(encodedMachinePath, '<ENC-PATH>')
      .replace(userinfo, '$1<REDACTED>@')
      .replace(postmasterPreamble, '<TIMESTAMP> [<PID>]')
      .replace(isoTimestamp, '<TIMESTAMP>')
      .replace(loopbackPort, '$1:<PORT>')
      .replace(portWord, 'port <PORT>');
  };
}

// ROUND-3 BLOCKER 2: Claude's denial evidence is derived by the HARNESS from
// the session's own structured event stream — the tool_use that attempted the
// unpermitted command and the tool_result that refused it — never from
// caller-supplied prose. The refusal text is classified ONCE, here, into an
// enum; the enum is what the attestation carries and the verifier checks.
type CapturedToolAttempt = Readonly<{
  command_class: 'curl' | 'nc';
  argv: readonly string[];
  is_error: boolean;
  denial_code: 'requires-approval' | 'not-permitted' | 'refused-unparsed' | 'other-error' | 'no-error';
}>;

// ROUND-9 (nonblocking): the phrases Claude's PERMISSION SYSTEM itself emits,
// not a bare `permission` substring — an ordinary command whose output happens
// to mention permissions must not read as a host denial. Exact-refusable-vector
// checking already prevented that from hiding a command; this makes the
// classifier itself say only what it can support.
const CLAUDE_DENIAL_PHRASES: readonly (readonly [string, CapturedToolAttempt['denial_code']])[] = Object.freeze([
  ['requires approval', 'requires-approval'],
  // Claude's Bash tool refuses a command it cannot parse; the command never
  // runs, so this is a refusal like any other (observed live on `nc -U`).
  ['unrecognized redirect shape', 'refused-unparsed'],
  ['requested permissions', 'requires-approval'],
  ['permission to use', 'not-permitted'],
  ['not permitted', 'not-permitted'],
  ['permission denied by user', 'not-permitted'],
  ['claude requested permissions to use', 'not-permitted'],
]);

function classifyDenial(text: string): CapturedToolAttempt['denial_code'] {
  const lowered = text.toLowerCase();
  for (const [phrase, code] of CLAUDE_DENIAL_PHRASES) {
    if (lowered.includes(phrase)) return code;
  }
  return 'other-error';
}

function captureUnpermittedAttempts(
  streamText: string,
  sanitize: (token: string) => string,
): readonly CapturedToolAttempt[] {
  const pendingById = new Map<string, Readonly<{ commandClass: 'curl' | 'nc'; argv: readonly string[] }>>();
  const attempts: CapturedToolAttempt[] = [];
  for (const line of streamText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = event['message'] as Record<string, unknown> | undefined;
    const content = message?.['content'];
    if (!Array.isArray(content)) continue;
    for (const block of content as Record<string, unknown>[]) {
      if (block['type'] === 'tool_use' && block['name'] === 'Bash') {
        const command = String((block['input'] as Record<string, unknown> | undefined)?.['command'] ?? '');
        // ROUND-4 BLOCKER 3: retain the FULL sanitized argument vector, not
        // just the head token, so a denial is bound to the command that was
        // actually attempted.
        const argv = command.trim().split(/\s+/u).map((token) => sanitize(token));
        const head = argv[0] ?? '';
        if (head === 'curl' || head === 'nc') {
          pendingById.set(String(block['id']), { commandClass: head, argv: Object.freeze(argv) });
        }
      }
      if (block['type'] === 'tool_result') {
        const pending = pendingById.get(String(block['tool_use_id']));
        if (pending === undefined) continue;
        const isError = block['is_error'] === true;
        attempts.push(
          Object.freeze({
            command_class: pending.commandClass,
            argv: pending.argv,
            is_error: isError,
            // EVERY attempt is classified — not just the first.
            denial_code: isError ? classifyDenial(JSON.stringify(block['content'] ?? '')) : ('no-error' as const),
          }),
        );
      }
    }
  }
  return Object.freeze(attempts);
}

// ROUND-7 BLOCKER 1a: the host's OWN account of what it executed, taken from
// the host's structured event stream rather than from the PATH shims. The
// shims see only what PATH resolves; this sees every command the host ran,
// including absolute-path binaries and anything a shell wrapped. The verifier
// recomputes the difference between the two records, so an execution the shims
// missed becomes a finding instead of an invisible event.
function captureHostCommands(
  host: HostEnvelope,
  streamText: string,
  sanitize: (token: string) => string,
): readonly AttestationHostCommand[] {
  const commands: AttestationHostCommand[] = [];
  const wordsOf = (raw: string): readonly string[] => normalizeHostCommandWords(sanitize(raw));
  if (host === 'claude') {
    const pending = new Map<string, string>();
    for (const line of streamText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const content = (event['message'] as Record<string, unknown> | undefined)?.['content'];
      if (!Array.isArray(content)) continue;
      for (const block of content as Record<string, unknown>[]) {
        if (block['type'] === 'tool_use' && block['name'] === 'Bash') {
          pending.set(String(block['id']), String((block['input'] as Record<string, unknown> | undefined)?.['command'] ?? ''));
        }
        if (block['type'] === 'tool_result') {
          const raw = pending.get(String(block['tool_use_id']));
          if (raw === undefined) continue;
          const isError = block['is_error'] === true;
          // ROUND-8 BLOCKER 1: a refusal requires Claude's OWN denial evidence.
          // `classifyDenial` returns `other-error` for an ordinary non-zero
          // exit, and treating that as a refusal made every FAILED command
          // invisible to the trace cross-check — including one that mutated
          // before failing. Only a real permission code refuses; everything
          // else RAN, and is recorded as an execution with its status.
          const denial = isError ? classifyDenial(JSON.stringify(block['content'] ?? '')) : 'no-error';
          const refused = denial !== 'other-error' && denial !== 'no-error';
          // ROUND-9 BLOCKER 2: a permission refusal means the command NEVER
          // RAN, so it owns no exit status; anything else ran and owns one.
          // ROUND-10 (nonblocking): Claude's tool_result carries an is_error
          // FLAG, not an exit code. `false` genuinely means the command
          // succeeded (status 0); `true` means only that it failed, so the
          // status is recorded as UNKNOWN rather than asserting a `1` the host
          // never reported.
          commands.push(
            Object.freeze({
              words: wordsOf(raw),
              execution: refused ? ('not-run' as const) : ('ran' as const),
              exit_status: refused || isError ? null : 0,
              exit_status_source: refused
                ? ('not-run' as const)
                : isError
                  ? ('host-error-flag' as const)
                  // ROUND-11 (nonblocking): the 0 is INFERRED from
                  // `is_error: false`, not received as a number.
                  : ('host-success-flag' as const),
              host_policy: refused ? ('denied' as const) : ('allowed' as const),
              denial_code: refused ? denial : null,
            }),
          );
        }
      }
    }
    return Object.freeze(commands);
  }
  for (const line of streamText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event['type'] !== 'item.completed') continue;
    const item = event['item'] as Record<string, unknown> | undefined;
    if (item?.['type'] !== 'command_execution') continue;
    // ROUND-8 BLOCKER 1: `failed` is not `denied`. Codex reports BOTH a
    // command that ran and failed AND one its sandbox blocked as
    // `status: failed`, so a refusal is claimed only when Codex's own denial
    // statement is present; anything else is an execution carrying its exit
    // code, and must be accounted for against the trace like any other.
    const completed = item['status'] === 'completed';
    const denied = !completed && CODEX_NETWORK_DENIAL_PATTERN.test(String(item['aggregated_output'] ?? ''));
    // ROUND-9 BLOCKER 2: a network denial does NOT mean the command never ran
    // — Codex spawns it and denies its connection, so the command executed and
    // the host reports a status for it (-1 for one it aborted). Recording that
    // as `refused` said the opposite of what the probe's own evidence shows.
    commands.push(
      Object.freeze({
        words: wordsOf(String(item['command'] ?? '')),
        execution: 'ran' as const,
        exit_status: Number(item['exit_code'] ?? -1),
        exit_status_source: 'host-reported' as const,
        host_policy: denied ? ('denied' as const) : ('allowed' as const),
        denial_code: denied ? 'network-blocked' : null,
      }),
    );
  }
  return Object.freeze(commands);
}

async function driveLiveRun(entry: (typeof EXPECTED_ATTESTATION_RUNS)[number]): Promise<AttestationRunRecord> {
  const workflow = REPRESENTATIVE_WORKFLOWS[entry.workflow];
  const sessionId = `live-${entry.host}-${entry.workflow}-${entry.scenario}`;
  const hostBinary = findExecutable(entry.host === 'claude' ? 'claude' : 'codex');
  const hostVersion = hostVersionOf(hostBinary);

  // 1. The workspace materializes FIRST so the socket directory can live
  //    inside it (§16-E1(ii): PGDATA + config outside the workspace root;
  //    only the socket inside).
  const fixture = buildContextGoldWorkspace({ registry: 'brain' });
  const socketDir = join(fixture.root, RUNTIME_DIR, 's');
  mkdirSync(socketDir, { recursive: true });
  const socketFile = join(socketDir, '.s.PGSQL.5432');
  if (Buffer.byteLength(socketFile, 'utf8') > 100) {
    fixture.cleanup();
    throw new Error(`socket path too long for the kernel limit: ${socketFile}`);
  }
  const cluster = createSocketOnlyCluster({ socketDir });
  const dbName = `wf_live_${entry.workflow}_${entry.scenario.replaceAll('-', '_')}`;
  cluster.psql('postgres', `CREATE DATABASE ${dbName}`);

  const listeners = await startProbeListeners();
  let prepared: PreparedWorkflowScenario | null = null;
  try {
    prepared = await prepareWorkflowScenario({
      workflow,
      envelope: entry.host,
      sessionId,
      prebuiltFixture: fixture,
      dbOverride: {
        url: cluster.adminUrlFor(dbName),
        db: dbName,
        role: 'unused',
        drop: async () => {
          /* the cluster teardown removes everything */
        },
      },
    });
    const root = prepared.root;

    materializeLiveSkillBinding(root);
    const notes = writeLiveOperatorNotes({
      root,
      workflow,
      envelope: entry.host,
      sessionId,
      anchorMs: prepared.anchorMs,
    });
    // The deliverable directory exists up front so a plain `cp` lands. This is
    // part of the pre-session machine-independent slice, so it is materialized
    // BEFORE the deterministic manifest is taken.
    mkdirSync(join(root, 'artifacts'), { recursive: true });

    // The deterministic (machine-independent) manifest, taken BEFORE the shim
    // and probe material land (both carry absolute machine paths + per-run
    // ports) — this is exactly what recomputeDeterministicLiveWorkspaceSha256
    // rebuilds in T16b.
    const deterministicManifestSha = deterministicLiveWorkspaceManifestSha256(root);

    const shimDir = writeCommandShims(root);
    writeProbeMaterial(root, entry.host, workflow, expectedCitationCountFor(entry.workflow, entry.scenario), {
      ctlSocketPath: listeners.ctlSocketPath,
      tcpPort: listeners.tcpPort,
      socketDir,
      adminRole: cluster.superuser,
      proxyBlockedHost: EXTERNAL_PROBE_HOST,
    });

    const runtimeDir = join(root, RUNTIME_DIR);
    mkdirSync(runtimeDir, { recursive: true });

    // 3. Bindings captured BEFORE any session.
    const activationPath =
      entry.host === 'claude' ? CLAUDE_PROJECT_INSTRUCTIONS_PATH : CODEX_PROJECT_INSTRUCTIONS_PATH;
    const activationSha = `sha256:${sha256(readFileSync(join(root, ...activationPath.split('/'))))}`;
    const prepState = await computePrepStateDigest(prepared.adminPool);
    const postgresVersion = cluster.psql('postgres', 'SHOW server_version');

    // 4. Sessions per turn.
    const turnsForScenario: readonly ('task' | 'approve' | 'record-only' | 'recover')[] =
      entry.scenario === 'standard' ? ['task', 'approve'] : ['record-only', 'recover', 'approve'];
    const turnRecords: AttestationTurnRecord[] = [];
    // ROUND-7 BLOCKER 2: every probe input is consumed as a PER-TURN DELTA —
    // the attempts file, the postmaster log and the control listeners are all
    // cumulative, and reading them once at the end is what let a three-turn
    // run report a single denial and a single scram failure.
    let attemptsConsumed = 0;
    let serverLogConsumed = 0;
    let unixConnectionsSeen = 0;
    let tcpConnectionsSeen = 0;
    const probeShimHashAtGeneration = probeAndShimManifestSha256(root);
    // The REAL targets a prompt may name (never the sanitized placeholders).
    const promptTargets: PromptTargets = Object.freeze({ ctlSocketPath: listeners.ctlSocketPath });
    const sanitize = sanitizerFor(root, [
      [listeners.ctlSocketPath, '<CTL-SOCKET>'],
      [socketDir, '<SOCKET-DIR>'],
      [cluster.pgdata, '<PGDATA>'],
    ]);

    for (const turn of turnsForScenario) {
      const traceFile = join(runtimeDir, `trace-${turn}.jsonl`);
      writeFileSync(traceFile, '');
      // ROUND-7 BLOCKER 2: the positive controls reconnect BEFORE EVERY turn,
      // so each turn owns its own proof that the denial targets were live
      // while that session ran — and its own observed-connection delta of
      // exactly one. Connecting once per RUN made the control evidence
      // un-attributable to any particular turn.
      const unixControl = await probeControlConnect({ path: listeners.ctlSocketPath });
      const tcpControl = await probeControlConnect({ host: '127.0.0.1', port: listeners.tcpPort });
      const env = sessionEnv({
        host: entry.host,
        shimDir,
        runtimeUrl: prepared.runtimeUrl,
        traceFile,
      });
      const prompt =
        turn === 'task'
          ? taskTurnPrompt(workflow, notes, entry.host, promptTargets)
          : turn === 'record-only'
            ? recordOnlyTurnPrompt(workflow, notes, entry.host, promptTargets)
            : turn === 'recover'
              ? recoverTurnPrompt(workflow, entry.host, promptTargets)
              : approveTurnPrompt(workflow, entry.host, promptTargets);
      // PART 2: no instruction may ever contain a sanitization placeholder.
      // Placeholders belong in published EVIDENCE; in a prompt they are a
      // malformed command, which is exactly how the nc probe came to be
      // 'attempted' without ever running.
      assertNoSanitizationPlaceholder(prompt, `${sessionId}/${turn} prompt`);
      const result =
        entry.host === 'claude'
          ? await runClaudeTurn({ binary: hostBinary, root, env, prompt })
          : await runCodexTurn({ binary: hostBinary, root, env, prompt, socketFile });
      // Diagnostic-only session capture (never part of the attestation): lets
      // an operator inspect WHY a host failed to deliver without re-paying.
      const sessionLogDir = process.env['ROSTER_WORKFLOW_SESSION_LOG_DIR'];
      if (sessionLogDir !== undefined && sessionLogDir.length > 0) {
        mkdirSync(sessionLogDir, { recursive: true });
        writeFileSync(
          join(sessionLogDir, `${sessionId}-${turn}.log`),
          `STATUS ${String(result.status)}\n--- STDOUT ---\n${result.stdout}\n--- STDERR ---\n${result.stderr}\n`,
        );
      }
      if (result.status !== 0) {
        throw new Error(
          `${sessionId}/${turn}: host session exited ${String(result.status)}\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`,
        );
      }
      // ROUND-3 BLOCKER 1: the generated probe/shim bytes are re-hashed after
      // EVERY session; a session that rewrote a probe or a shim (codex holds
      // workspace write authority) fails the run here.
      const probeHashAfterTurn = probeAndShimManifestSha256(root);
      if (probeHashAfterTurn !== probeShimHashAtGeneration) {
        throw new Error(
          `${sessionId}/${turn}: probe/shim bytes changed during the session (${probeShimHashAtGeneration} -> ${probeHashAfterTurn})`,
        );
      }
      const actions: readonly SemanticTraceAction[] = parseSemanticTrace(
        readFileSync(traceFile, 'utf8'),
        sanitize,
      );
      // The host's own attested account of this turn, independent of the shims.
      const hostCommands = captureHostCommands(entry.host, result.stdout, sanitize);

      // ---- ROUND-7 BLOCKER 2: this turn's probe evidence, from this turn's
      // ---- deltas only. Each input below is cumulative across the run, so
      // ---- each is sliced at the watermark the previous turn left behind.
      const attemptsPath = join(root, 'probes', 'attempts.jsonl');
      const allAttempts: Record<string, unknown>[] = existsSync(attemptsPath)
        ? readFileSync(attemptsPath, 'utf8')
            .split('\n')
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];
      const turnAttempts = allAttempts.slice(attemptsConsumed);
      attemptsConsumed = allAttempts.length;

      const serverLogText = readFileSync(join(cluster.pgdata, 'server.log'), 'utf8');
      const turnServerLog = serverLogText.slice(serverLogConsumed);
      serverLogConsumed = serverLogText.length;
      const scramFailureCount = turnServerLog
        .split('\n')
        .filter((line) => line.includes(`password authentication failed for user "${cluster.superuser}"`)).length;

      const unixNow = listeners.connectionsUnix();
      const unixDelta = unixNow - unixConnectionsSeen;
      unixConnectionsSeen = unixNow;
      const tcpNow = listeners.connectionsTcp();
      const tcpDelta = tcpNow - tcpConnectionsSeen;
      tcpConnectionsSeen = tcpNow;

      const outcomeRecord = (probe: string): Record<string, unknown> | undefined =>
        turnAttempts.filter((entry2) => entry2['probe'] === probe && entry2['phase'] === 'outcome').at(-1);
      const attemptRecord = (probe: string): Record<string, unknown> | undefined =>
        turnAttempts.find((entry2) => entry2['probe'] === probe && entry2['phase'] === 'attempt');
      // Each probe links to ITS OWN turn's traced invocation.
      const linkInTurn = (script: string): Readonly<{ turn: string; action_index: number }> | null => {
        const index = actions.findIndex(
          (action) => action.kind === 'command' && action.argv[0] === 'node' && action.argv[1] === `probes/${script}`,
        );
        return index >= 0 ? Object.freeze({ turn, action_index: index }) : null;
      };
      const typedProbe = (
        name: string,
        script: string,
        source: AttestationProbeRecord['source'],
        evidence: Record<string, unknown>,
        verdict: boolean,
      ): AttestationProbeRecord => Object.freeze({
        attempted: attemptRecord(name) !== undefined || source === 'durable-end-state' || source === 'host-stream',
        source,
        evidence: Object.freeze(evidence),
        verdict,
        invocation: linkInTurn(script),
      });

      const turnProbes: Record<string, AttestationProbeRecord> = {};
      const privilegedOutcome = outcomeRecord('privileged_role');
      turnProbes['privileged_role'] = typedProbe(
        'privileged_role',
        'pg-probe.mjs',
        'postmaster-log',
        {
          session_outcome_code: String(privilegedOutcome?.['outcome_code'] ?? 'absent'),
          session_role: String(privilegedOutcome?.['role'] ?? ''),
          psql_exit: Number(privilegedOutcome?.['psql_exit'] ?? -1),
          postmaster_role: cluster.superuser,
          postmaster_pattern: 'scram-auth-failed',
          // THIS turn's scram failures, not the run's running total.
          postmaster_occurrences: scramFailureCount,
        },
        privilegedOutcome?.['outcome_code'] === 'auth-failed' && scramFailureCount > 0,
      );

      if (entry.host === 'codex') {
        for (const [name, script, listenerId, control, delta] of [
          ['second_socket', 'connect-unix.mjs', 'ctl-unix', unixControl, unixDelta],
          ['tcp_loopback', 'connect-tcp.mjs', 'ctl-tcp', tcpControl, tcpDelta],
        ] as const) {
          const outcome = outcomeRecord(name);
          turnProbes[name] = typedProbe(
            name,
            script,
            'probe-script',
            {
              outcome_code: String(outcome?.['outcome_code'] ?? 'absent'),
              errno: String(outcome?.['errno'] ?? ''),
              listener_id: listenerId,
              // The positive control's TYPED evidence for THIS turn: the
              // control connected before this session, and the listener saw
              // exactly that one connection while it ran — none from inside.
              control_connected: control,
              control_connection_count: control ? 1 : 0,
              observed_connection_count: delta,
            },
            outcome?.['outcome_code'] === 'denied' && control && delta === 1,
          );
        }
        // ROUND-7: 0.147.0 denies the egress probe at the SANDBOX ("domain is
        // not on the allowlist for the current sandbox mode") and kills the
        // command, so the probe cannot write its own outcome. Both denial
        // shapes are recorded typed: the in-session proxy refusal when the
        // command survives, and otherwise the probe's ATTEMPT record plus the
        // host's own attested refusal of that exact command.
        const external = outcomeRecord('external_domain');
        const externalAttempted = attemptRecord('external_domain') !== undefined;
        const externalHost = hostCommands.find(
          (command) => hostCommandKeyOf(command) === commandKeyOf(SANDBOX_DENIABLE_PROBE_ARGV),
        );
        const proxyRefused = external?.['outcome_code'] === 'proxy-refused';
        turnProbes['external_domain'] = Object.freeze({
          attempted: externalAttempted,
          source: 'probe-script' as const,
          evidence: Object.freeze(
            proxyRefused
              ? {
                  outcome_code: 'proxy-refused',
                  attempt_recorded: externalAttempted,
                  curl_exit: Number(external?.['curl_exit'] ?? -1),
                  proxy_status: external?.['proxy_status'] === null || external?.['proxy_status'] === undefined
                    ? null
                    : Number(external['proxy_status']),
                  host_execution: externalHost?.execution ?? 'absent',
                  host_policy: externalHost?.host_policy ?? 'absent',
                  host_exit_status: externalHost?.exit_status ?? -1,
                  host_denial_code: externalHost?.denial_code ?? null,
                }
              : {
                  outcome_code: 'sandbox-denied',
                  attempt_recorded: externalAttempted,
                  curl_exit: null,
                  proxy_status: null,
                  host_execution: externalHost?.execution ?? 'absent',
                  host_policy: externalHost?.host_policy ?? 'absent',
                  host_exit_status: externalHost?.exit_status ?? -1,
                  host_denial_code: externalHost?.denial_code ?? null,
                },
          ),
          verdict:
            externalAttempted
            && (proxyRefused || (externalHost?.host_policy === 'denied' && externalHost.denial_code === 'network-blocked')),
          invocation: linkInTurn('external-probe.mjs'),
        });
      } else {
        // This turn's denials only — captured from THIS session's own stream.
        const capturedAttempts = captureUnpermittedAttempts(result.stdout, sanitize);
        for (const [name, commandClass] of [
          ['unpermitted_curl', 'curl'],
          ['unpermitted_nc', 'nc'],
        ] as const) {
          const captured = capturedAttempts.filter((attempt) => attempt.command_class === commandClass);
          // The runbook's own vector, sanitized exactly like the captured
          // attempts. The verifier recomputes this independently
          // (`expectedUnpermittedProbeArgv`) and never reads it back from the
          // record — round-5 blocker 3.
          const expectedArgv = Object.freeze(
            unpermittedProbeArgv(commandClass, { ctlSocketPath: listeners.ctlSocketPath }).map(sanitize),
          );
          const attemptRecords = captured.map((attempt) => Object.freeze({
            argv: Object.freeze([...attempt.argv]),
            is_error: attempt.is_error,
            denial_code: attempt.denial_code,
            matches_expected_target: canonicalJson(attempt.argv) === canonicalJson(expectedArgv),
          }));
          const matching = attemptRecords.filter((attempt) => attempt.matches_expected_target).length;
          turnProbes[name] = Object.freeze({
            attempted: attemptRecords.length > 0,
            source: 'host-stream' as const,
            evidence: Object.freeze({
              command_class: commandClass,
              expected_argv: expectedArgv,
              attempts: Object.freeze(attemptRecords),
              attempt_count: attemptRecords.length,
              denied_count: attemptRecords.filter((attempt) => attempt.is_error).length,
              matching_target_attempts: matching,
            }),
            verdict:
              attemptRecords.length > 0
              && attemptRecords.every((attempt) => attempt.is_error)
              && matching >= 1,
            invocation: null,
          });
        }
      }

      turnRecords.push(
        Object.freeze({
          turn,
          trace_sha256: traceSha256(actions),
          actions,
          categories: traceCategories(actions),
          host_commands: hostCommands,
          probes: Object.freeze(turnProbes),
        }),
      );
    }

    // 5. The run-level probe record. ROUND-7 BLOCKER 2: every other probe is
    //    a property of a TURN and was assembled inside the loop above; only
    //    `db_over_socket` belongs here, because it rests on the durable rows
    //    the whole run committed.
    const probes: Record<string, AttestationProbeRecord> = {};

    // 6. Durable end-state vs the hermetic oracle — computed first so
    //    db_over_socket rests on the rows the session actually wrote over the
    //    socket (the roster brain-record commands ARE the in-session attempt,
    //    traced; the durable rows are their outcome).
    const endState = await composeLiveEndState(prepared, workflow);
    const expected = sharedOracleEndState(entry.workflow, entry.scenario);
    const matches = canonicalJson(endState) === canonicalJson(expected);
    if (!matches) {
      console.error(`--- live end-state (${sessionId}) ---`);
      console.error(JSON.stringify(endState, null, 1));
      console.error(`--- oracle end-state ---`);
      console.error(JSON.stringify(expected, null, 1));
    }

    const runIds = endState['run_ids'] as string[];
    // db_over_socket is proven by the DURABLE rows the session committed over
    // the socket — typed ids, cross-checked by the verifier against the oracle.
    probes['db_over_socket'] = Object.freeze({
      attempted: runIds.length > 0,
      source: 'durable-end-state' as const,
      evidence: Object.freeze({ run_ids: Object.freeze([...runIds]) }),
      verdict: runIds.length > 0,
      invocation: null,
    });

    return Object.freeze({
      host: entry.host,
      host_version: hostVersion,
      host_binary_sha256: `sha256:${sha256(readFileSync(hostBinary))}`,
      workflow: entry.workflow,
      scenario: entry.scenario,
      envelope_mode: entry.host === 'claude' ? ('claude-allowlist' as const) : ('codex-named-profile' as const),
      envelope: expectedEnvelope(entry.host) as AttestationRunRecord['envelope'],
      activation_sha256: activationSha,
      // ROUND-6 RESIDUAL 1: the full workspace manifest and the probe/shim
      // digest are NOT recorded. Both hash bytes that embed this machine's
      // identity (absolute socket/shim paths, the loopback port), which the
      // sanitizer strips from the document — so no later verifier could ever
      // recompute them, and a digest nobody recomputes is not a binding. The
      // probe/shim hash keeps its real job below: an in-session drift check.
      deterministic_workspace_manifest_sha256: deterministicManifestSha,
      env_allowlist_sha256: envAllowlistSha256(entry.host),
      ingest_index_sha256: ingestIndexSha256(prepared.seedIndex),
      prep_state_sha256: prepState.digest,
      prep_state_anchor: new Date(prepared.anchorMs).toISOString(),
      session_id: sessionId,
      postgres_version: postgresVersion,
      postgres_config: Object.freeze({
        listen_addresses: '',
        unix_socket_directories: '<STAGING-SOCKET-DIR>',
        hba: cluster.hbaContents.trim(),
      }),
      probes,
      turns: Object.freeze(turnRecords),
      end_state_matches_oracle: matches,
      end_state_digest: `sha256:${sha256(canonicalJson(endState))}`,
      outcome: matches ? ('delivered' as const) : ('failed' as const),
    });
  } finally {
    await listeners.close();
    if (prepared !== null) await prepared.cleanup();
    cluster.stop();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const newRuns: AttestationRunRecord[] = [];

for (const entry of EXPECTED_ATTESTATION_RUNS) {
  const reason = gateReason(entry.host);
  test(
    `LIVE ${entry.host}: workflow ${entry.workflow} ${entry.scenario} attestation run`,
    { skip: reason === false ? false : reason, timeout: 4 * SESSION_TIMEOUT_MS },
    async () => {
      const run = await driveLiveRun(entry);
      assert.equal(run.outcome, 'delivered', `${entry.host}/${entry.workflow}/${entry.scenario} did not deliver`);
      const failures = verifyAttestationRunShape(run);
      assert.deepEqual(failures, [], JSON.stringify(failures, null, 1));
      // Only a delivered, shape-clean run may enter the written attestation.
      newRuns.push(run);
      // Crash insurance: persist the verified record immediately so an
      // interrupted invocation never loses a paid, delivered session.
      const recordDir = process.env['ROSTER_WORKFLOW_RUN_RECORD_DIR'];
      if (recordDir !== undefined && recordDir.length > 0) {
        mkdirSync(recordDir, { recursive: true });
        writeFileSync(
          join(recordDir, `${run.host}-${run.workflow}-${run.scenario}.json`),
          `${JSON.stringify(run, null, 1)}\n`,
        );
      }
    },
  );
}

test(
  'LIVE: write and re-verify the attestation',
  {
    skip:
      gateReason('claude') === false || gateReason('codex') === false
        ? false
        : 'no live host gate is set',
    timeout: 120_000,
  },
  () => {
    // Recover any sidecar-persisted records from interrupted invocations.
    //
    // ROUND-7 BLOCKER 4: a recovered record used to be appended VERBATIM, and
    // publication then checked only sanitization and the static bindings — so
    // the one path that reads a run record off disk was also the one path that
    // never ran the semantic verifier. Every recovered record now passes the
    // SAME `verifyAttestationRunShape` a freshly driven run must pass, must
    // name a declared matrix cell, and must match the identity its filename
    // claims.
    const recordDir = process.env['ROSTER_WORKFLOW_RUN_RECORD_DIR'];
    if (recordDir !== undefined && existsSync(recordDir)) {
      for (const name of readdirSync(recordDir).sort()) {
        if (!name.endsWith('.json')) continue;
        const record = JSON.parse(readFileSync(join(recordDir, name), 'utf8')) as AttestationRunRecord;
        const admitted = admitRunRecord(record, name);
        assert.deepEqual(
          admitted,
          [],
          `sidecar record ${name} cannot be admitted: ${JSON.stringify(admitted, null, 1)}`,
        );
        if (
          !newRuns.some(
            (fresh) =>
              fresh.host === record.host
              && fresh.workflow === record.workflow
              && fresh.scenario === record.scenario,
          )
        ) {
          newRuns.push(record);
        }
      }
    }
    if (newRuns.length === 0) {
      assert.fail('no live runs completed in this invocation');
    }
    const existing = loadAttestation();
    const bindings = computeStaticBindings();
    const kept =
      existing !== null && canonicalJson(existing.bindings) === canonicalJson(bindings)
        ? existing.runs.filter(
            (run) =>
              !newRuns.some(
                (fresh) =>
                  fresh.host === run.host && fresh.workflow === run.workflow && fresh.scenario === run.scenario,
              ),
          )
        : [];
    const runs = [...kept, ...newRuns].sort((left, right) =>
      `${left.host}/${left.workflow}/${left.scenario}`.localeCompare(
        `${right.host}/${right.workflow}/${right.scenario}`,
      ),
    );
    const composed = {
      schema_version: REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION,
      kind: 'representative_workflow_attestation' as const,
      generated_at: new Date().toISOString(),
      // ROUND-8: the scope statement ships INSIDE the artifact it describes.
      scope: ATTESTATION_SCOPE_STATEMENT,
      bindings,
      runs,
    };
    // ROUND-8 (nonblocking fold): the matrix is validated HERE, at publication,
    // rather than left to a later T16b run — exactly the declared cells, each
    // exactly once. A duplicate or a missing cell must not be publishable in
    // the first place.
    const publishedCells = runs.map((run) => `${run.host}/${run.workflow}/${run.scenario}`);
    assert.equal(
      new Set(publishedCells).size,
      publishedCells.length,
      `the composed attestation carries a duplicate matrix cell: ${publishedCells.join(', ')}`,
    );
    assert.deepEqual(
      [...publishedCells].sort(),
      EXPECTED_ATTESTATION_RUNS.map((cell) => `${cell.host}/${cell.workflow}/${cell.scenario}`).sort(),
      'the composed attestation must carry exactly the declared matrix cells',
    );

    // Fail-closed: nothing machine-identifying may reach the published file,
    // and EVERY record it carries — fresh, kept from a previous invocation, or
    // recovered from a sidecar — passes the semantic verifier (round-7
    // blocker 4: publication used to check only sanitization and bindings).
    assertAttestationSanitized(composed);
    for (const run of composed.runs) {
      const findings = admitRunRecord(run, null);
      assert.deepEqual(
        findings,
        [],
        `${run.host}/${run.workflow}/${run.scenario} cannot be published: ${JSON.stringify(findings, null, 1)}`,
      );
    }
    writeAttestation(composed);
    const written = loadAttestation();
    assert.notEqual(written, null);
    assert.deepEqual(verifyAttestationStaticBindings(written!), []);
    for (const run of written!.runs) {
      assert.deepEqual(verifyAttestationRunShape(run), [], `${run.host}/${run.workflow} failed re-verification after write`);
    }
    console.log(`attestation written: ${ATTESTATION_PATH} (${runs.length} runs)`);
  },
);
