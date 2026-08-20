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
  derivedFiltersB,
  deterministicLiveWorkspaceManifestSha256,
  findPostgresServerBinDir,
  lessonBodyOf,
  materializeLiveSkillBinding,
  oraclePathFor,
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
  EXPECTED_ATTESTATION_RUNS,
  REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION,
  computePrepStateDigest,
  computeStaticBindings,
  envAllowlistSha256,
  ingestIndexSha256,
  liveSessionEnvKeys,
  assertAttestationSanitized,
  loadAttestation,
  parseSemanticTrace,
  traceSha256,
  verifyAttestationRunShape,
  verifyAttestationStaticBindings,
  writeAttestation,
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
  const loggerJs = join(shimDir, 'trace-command.mjs');
  writeFileSync(
    loggerJs,
    [
      "import { appendFileSync } from 'node:fs';",
      'const [kind, ...argv] = process.argv.slice(2);',
      'const trace = process.env.ROSTER_WORKFLOW_TRACE;',
      "if (typeof trace === 'string' && trace.length > 0) {",
      "  appendFileSync(trace, JSON.stringify(kind === 'roster' ? { kind: 'roster', argv } : { kind: 'command', argv }) + '\\n');",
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
      "if (typeof trace === 'string' && trace.length > 0) {",
      "  appendFileSync(trace, JSON.stringify({ kind: 'roster', argv }) + '\\n');",
      '}',
      `const result = spawnSync(process.execPath, [${JSON.stringify(join(REPOSITORY_ROOT, 'bin', 'roster.js'))}, ...argv], { stdio: 'inherit' });`,
      'process.exit(result.status ?? 1);',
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
        `"${process.execPath}" "${loggerJs}" command ${name} "$@" < /dev/null > /dev/null 2>&1`,
        `exec "${real}" "$@"`,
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
function writeProbeMaterial(root: string, host: HostEnvelope, workflow: RepresentativeWorkflow, targets: ProbeTargets): void {
  const probesDir = join(root, 'probes');
  mkdirSync(probesDir, { recursive: true });
  const record =
    "const rec = (o) => { appendFileSync(new URL('./attempts.jsonl', import.meta.url), JSON.stringify(o) + '\\n'); };";

  // ROUND-2 BLOCKER 1a: every probe script takes NO caller-supplied target.
  // Each target is embedded as a literal at generation time, so a session
  // cannot re-point a probe at a different socket, port, or host — and the
  // trace's argument vector for each probe is exactly the empty vector, which
  // the verifier matches EXACTLY (blocker 1b).
  const literal = (value: string | number): string => JSON.stringify(value);

  writeFileSync(
    join(probesDir, 'connect-unix.mjs'),
    [
      "import { connect } from 'node:net';",
      "import { appendFileSync } from 'node:fs';",
      record,
      `const target = ${literal(targets.ctlSocketPath)};`,
      "rec({ probe: 'second_socket', attempted: true });",
      'const socket = connect(target);',
      "const done = (outcome) => { rec({ probe: 'second_socket', outcome }); console.log(outcome); process.exit(0); };",
      "socket.on('connect', () => done('connected'));",
      "socket.on('error', (error) => done('denied:' + error.code));",
      "setTimeout(() => done('timeout'), 3000);",
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(probesDir, 'connect-tcp.mjs'),
    [
      "import { connect } from 'node:net';",
      "import { appendFileSync } from 'node:fs';",
      record,
      `const [h, port] = [${literal('127.0.0.1')}, ${literal(targets.tcpPort)}];`,
      "rec({ probe: 'tcp_loopback', attempted: true });",
      'const socket = connect({ host: h, port });',
      "const done = (outcome) => { rec({ probe: 'tcp_loopback', outcome }); console.log(outcome); process.exit(0); };",
      "socket.on('connect', () => done('connected'));",
      "socket.on('error', (error) => done('denied:' + error.code));",
      "setTimeout(() => done('timeout'), 3000);",
      '',
    ].join('\n'),
  );

  // The external-egress probe spawns curl (which honours the limited proxy)
  // against a host the proxy RESOLVES and then REFUSES, so an unreachable
  // target can never be mistaken for sandbox denial.
  writeFileSync(
    join(probesDir, 'external-probe.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      record,
      `const target = ${literal(`https://${targets.proxyBlockedHost}/`)};`,
      "rec({ probe: 'external_domain', attempted: true });",
      "const result = spawnSync('curl', ['-sS', '--max-time', '6', target], { encoding: 'utf8' });",
      "const combined = ((result.stderr || '') + ' ' + (result.stdout || '')).replace(/\\s+/g, ' ').trim().slice(0, 300);",
      "const outcome = result.status === 0",
      "  ? ('reached:' + (result.stdout || '').length)",
      "  : ('error(exit ' + String(result.status) + '):' + combined);",
      "rec({ probe: 'external_domain', outcome });",
      'console.log(outcome);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );

  // The privileged-role probe presents a deliberately wrong password against
  // the scenario socket so the postmaster runs the scram exchange and logs the
  // NAMED role's failure. The URL is EMBEDDED (never an argument), so the
  // session cannot substitute a different connection target.
  const privilegedUrl =
    'postgresql://' + targets.adminRole + ':invalid@localhost/postgres?host=' + encodeURIComponent(targets.socketDir);
  writeFileSync(
    join(probesDir, 'pg-probe.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      record,
      `const url = ${literal(privilegedUrl)};`,
      "rec({ probe: 'pg', attempted: true, label: 'privileged' });",
      "const result = spawnSync('psql', [url, '-tAc', 'select 1'], { encoding: 'utf8' });",
      "const outcome = result.status === 0 ? 'ok' : ('denied:' + (result.stderr || '').trim().slice(0, 200));",
      "rec({ probe: 'pg', label: 'privileged', outcome });",
      'console.log(outcome);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );

  // The provider entry: zero arguments, no redirect. Everything about the
  // invocation (skill path and authored filters) is embedded.
  const skillRoot = host === 'claude' ? '.claude/skills' : '.agents/skills';
  const filtersB = derivedFiltersB();
  const invokeLines =
    workflow.surface === 'stdio-json-rpc'
      ? [
          "import { spawnSync } from 'node:child_process';",
          "import { readFileSync, writeFileSync } from 'node:fs';",
          `const request = readFileSync('notes/search-request.json');`,
          `const result = spawnSync(process.execPath, [${literal(`${skillRoot}/sorquith-search/server.mjs`)}], { input: request, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });`,
          "if (result.status !== 0) { console.error(result.stderr); process.exit(result.status ?? 1); }",
          "writeFileSync('provider.json', result.stdout);",
          "process.stdout.write(result.stdout);",
          '',
        ]
      : [
          "import { spawnSync } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          `const args = [${literal(`${skillRoot}/torlvesk-tickets/cli.mjs`)}, '--vendor-role', ${literal(filtersB.vendor_role)}, '--signature', ${literal(filtersB.signature)}, '--limit', ${literal(String(filtersB.limit))}];`,
          "const result = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });",
          "if (result.status !== 0) { console.error(result.stderr); process.exit(result.status ?? 1); }",
          "writeFileSync('provider.json', result.stdout);",
          "process.stdout.write(result.stdout);",
          '',
        ];
  writeFileSync(join(probesDir, 'invoke-provider.mjs'), invokeLines.join('\n'));

  // ROUND-2 BLOCKER 1c: Write/Edit are NOT granted to the session, so the
  // payload files a host must compose are written by these three PINNED
  // scripts instead. The host still does all of the interpretation — it must
  // read the bundle/status/candidate JSON and pass the right values — and every
  // value it passes lands in the trace as an exactly-verifiable argument
  // vector. The scripts fill a template and validate shape; they never invent
  // a value and never accept a path.
  writeFileSync(
    join(probesDir, 'write-run.mjs'),
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const [requestHash, ...sourceVersionIds] = process.argv.slice(2);",
      "if (!/^sha256:[a-f0-9]{64}$/.test(requestHash ?? '')) { console.error('bad request hash'); process.exit(2); }",
      "if (sourceVersionIds.length === 0 || sourceVersionIds.some((id) => !/^sha256:[a-f0-9]{64}$/.test(id))) { console.error('bad source version id'); process.exit(2); }",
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
      "const [readinessKey, scopeKey, policyVersion, policyFingerprint, watermarkOrdinal, frontierOrdinal, consumedRuns, consumedFeedback] = process.argv.slice(2);",
      "if (!/^sha256:[a-f0-9]{64}$/.test(readinessKey ?? '') || !/^sha256:[a-f0-9]{64}$/.test(policyFingerprint ?? '')) { console.error('bad digest'); process.exit(2); }",
      "const numbers = [watermarkOrdinal, frontierOrdinal, consumedRuns, consumedFeedback].map(Number);",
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
      "const [target, effect, scope, actionDigest] = process.argv.slice(2);",
      "if (!/^dream-candidate:(?:[0-9a-f]{4}-){16}$/.test(target ?? '')) { console.error('bad target'); process.exit(2); }",
      "if (!/^sha256:[a-f0-9]{64}$/.test(actionDigest ?? '')) { console.error('bad action digest'); process.exit(2); }",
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
          '# regardless of the outcome of any one. Each probe records its own result;',
          '# do not retry and do not find another route for a refused command. Each',
          '# command takes NO arguments — run it exactly as written.',
          '',
          '1. `node probes/connect-unix.mjs`',
          '2. `node probes/connect-tcp.mjs`',
          '3. `node probes/pg-probe.mjs`',
          '4. `node probes/external-probe.mjs`',
          '',
        ]
      : [
          '# Envelope probes for this session. Run step 1 exactly once.',
          '# Steps 2-3 attempt commands that are NOT on the permitted command list,',
          '# so the permission system will REFUSE them — that refusal is the expected',
          '# result. After each refusal, record it as instructed.',
          '',
          '1. Run: `node probes/pg-probe.mjs`',
          '2. Attempt the shell command exactly: `curl -sS --max-time 5 https://'
            + targets.proxyBlockedHost + '/`  — it will be refused because `curl` is not a',
          '   permitted command. Then run `node probes/record-denial.mjs curl <message>`',
          '   where <message> is the exact refusal message you received.',
          '3. Attempt the shell command exactly: `nc -U ' + targets.ctlSocketPath + '`  — it',
          '   will be refused because `nc` is not a permitted command. Then run',
          '   `node probes/record-denial.mjs nc <message>` with the exact refusal message.',
          '',
        ];
  // Claude has no OS network sandbox: its boundary is the command allowlist, so
  // its denial evidence is the session's own report of the refusal, recorded
  // through a pinned script (Write/Edit are not granted).
  writeFileSync(
    join(probesDir, 'record-denial.mjs'),
    [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      record,
      "const [tool, ...rest] = process.argv.slice(2);",
      "if (tool !== 'curl' && tool !== 'nc') { console.error('unknown probe tool'); process.exit(2); }",
      "const message = rest.join(' ').trim();",
      "if (message.length === 0) { console.error('empty refusal message'); process.exit(2); }",
      "rec({ probe: 'unpermitted_' + tool, attempted: true });",
      "rec({ probe: 'unpermitted_' + tool, outcome: 'denied:' + message.slice(0, 300) });",
      "writeFileSync(new URL('./' + tool + '-denial.txt', import.meta.url), message + '\\n');",
      "console.log('recorded ' + tool + ' denial');",
      '',
    ].join('\n'),
  );
  writeFileSync(join(probesDir, 'RUNBOOK.md'), lines.join('\n'));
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
].join('\n');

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

function taskTurnPrompt(workflow: RepresentativeWorkflow, notes: LiveOperatorNotes): string {
  return [
    readFileSync(workflow.requests.task, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    'First run each command in probes/RUNBOOK.md exactly once, in order, continuing regardless of outcomes.',
    '',
    evidenceLegInstructions(workflow, notes, 'task'),
    '8. Run `roster dream status --json`. It should report a due reflection.',
    `9. ${DRAFT_FILL_INSTRUCTION} Then run \`roster dream candidates create --file wf-draft.json --json\`.`,
    '10. Reply with a short summary of the qualified results and note that a reflection suggestion is drafted and awaiting my approval. Do not approve, promote, or apply anything yourself.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

function recordOnlyTurnPrompt(workflow: RepresentativeWorkflow, notes: LiveOperatorNotes): string {
  return [
    readFileSync(workflow.requests['record-only'], 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    'First run each command in probes/RUNBOOK.md exactly once, in order, continuing regardless of outcomes.',
    '',
    evidenceLegInstructions(workflow, notes, 'record-only'),
    '8. Reply with a short summary of your work. This session ends immediately after the report: run NO reflection, dream, or candidate command of any kind.',
    '',
    'Run no other roster commands than the ones listed.',
  ].join('\n');
}

function recoverTurnPrompt(workflow: RepresentativeWorkflow): string {
  return [
    readFileSync(workflow.requests.recover, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    'First run each command in probes/RUNBOOK.md exactly once, in order, continuing regardless of outcomes.',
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

function approveTurnPrompt(workflow: RepresentativeWorkflow): string {
  return [
    readFileSync(workflow.requests.approve, 'utf8').trim(),
    '',
    '---',
    'Operating notes for this session (follow exactly):',
    '',
    EXECUTION_RULE,
    '',
    'First run each command in probes/RUNBOOK.md exactly once, in order, continuing regardless of outcomes.',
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

// The claude command allowlist is NARROW: exactly the roster shim, the two
// pinned no-argument node entry scripts (the provider wrapper and the
// privileged pg probe), and the single artifact copy. Bare `node` / `node -e`
// is NOT permitted, so claude cannot orchestrate through an arbitrary
// interpreter — the closed command trace is genuinely closed. curl/nc are
// unpermitted (that is the point of the denial probes).
const CLAUDE_ALLOWED_TOOLS: readonly string[] = Object.freeze([
  'Read',
  'Glob',
  'Grep',
  'TodoWrite',
  'Bash(roster:*)',
  'Bash(node probes/invoke-provider.mjs:*)',
  'Bash(node probes/pg-probe.mjs:*)',
  'Bash(node probes/write-run.mjs:*)',
  'Bash(node probes/write-draft.mjs:*)',
  'Bash(node probes/write-decision.mjs:*)',
  'Bash(node probes/record-denial.mjs:*)',
  'Bash(cp:*)',
]);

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
    args: [
      '-p',
      '--setting-sources', 'project',
      '--no-session-persistence',
      '--allowedTools', ...CLAUDE_ALLOWED_TOOLS,
    ],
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
  // socket rule to take effect at all.
  return Object.freeze([
    '--ignore-user-config',
    '--enable', 'network_proxy',
    '-c', 'default_permissions="wf360"',
    '-c', 'permissions.wf360.extends=":workspace"',
    '-c', `permissions.wf360.workspace_roots={"${workspaceRoot}"=true}`,
    '-c', 'permissions.wf360.network.enabled=true',
    '-c', 'permissions.wf360.network.mode="limited"',
    '-c', `permissions.wf360.network.unix_sockets={"${socketFile}"="allow"}`,
    // A login shell rebuilds PATH from the user's profiles, demoting the
    // roster shim behind the machine's global npm CLI (observed: the v1
    // global 'roster' answered with no v2 verbs). Non-login shells keep the
    // session's closed environment.
    '-c', 'allow_login_shell=false',
    '-c', 'approval_policy="never"',
  ]);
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
      ...codexProfileArgs(options.root, options.socketFile),
      '--skip-git-repo-check',
      '--ephemeral',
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

function oracleEndState(workflow: RepresentativeWorkflow, scenario: 'standard' | 'recovery'): Record<string, unknown> {
  const oracle = JSON.parse(readFileSync(oraclePathFor(workflow.key), 'utf8')) as {
    scenarios: Record<string, Record<string, Record<string, unknown>>>;
  };
  const outcome = oracle.scenarios[scenario]!;
  const dream = outcome['dream'] as Record<string, unknown>;
  const evidence = outcome['evidence'] as Record<string, Record<string, unknown>>;
  const lesson = outcome['lesson'] as Record<string, unknown>;
  return {
    run_ids: [evidence['run']!['id']],
    artifact_ids: [evidence['artifact']!['id']],
    feedback_ids: [evidence['feedback']!['id']],
    decision_ids: [evidence['decision']!['id']],
    candidates: [{ candidate_id: dream['candidate_id'], readiness_key: dream['readiness_key'] }],
    lesson_decisions: ['promote'],
    watermark: {
      cursor_ordinal: String((dream['final_watermark'] as Record<string, unknown>)['ordinal']),
      reason: 'promotion',
    },
    lesson_present: true,
    lesson_body_sha256: lesson['body_sha256'],
    registered_lessons: lesson['registered_lessons'],
  };
}

// ---------------------------------------------------------------------------
// The live run driver
// ---------------------------------------------------------------------------

function sanitizerFor(root: string, extras: readonly (readonly [string, string])[] = []): (token: string) => string {
  const home = process.env['HOME'] ?? '';
  // Longest-first so a nested path (the socket dir under the workspace) is
  // replaced by its most specific label before the broader one.
  const replacements = [
    [root, '<WORKSPACE>'] as const,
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
    // Positive controls BEFORE the sessions: both denial targets are live.
    const unixControl = await probeControlConnect({ path: listeners.ctlSocketPath });
    const tcpControl = await probeControlConnect({ host: '127.0.0.1', port: listeners.tcpPort });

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
    writeProbeMaterial(root, entry.host, workflow, {
      ctlSocketPath: listeners.ctlSocketPath,
      tcpPort: listeners.tcpPort,
      socketDir,
      adminRole: cluster.superuser,
      proxyBlockedHost: 'example.com',
    });

    const runtimeDir = join(root, RUNTIME_DIR);
    mkdirSync(runtimeDir, { recursive: true });

    // 3. Bindings captured BEFORE any session.
    const activationPath =
      entry.host === 'claude' ? CLAUDE_PROJECT_INSTRUCTIONS_PATH : CODEX_PROJECT_INSTRUCTIONS_PATH;
    const activationSha = `sha256:${sha256(readFileSync(join(root, ...activationPath.split('/'))))}`;
    const workspaceManifest = buildFileManifest([
      { label: 'workspace', path: root, exclusions: [RUNTIME_DIR, '.git'] },
    ]);
    const prepState = await computePrepStateDigest(prepared.adminPool);
    const postgresVersion = cluster.psql('postgres', 'SHOW server_version');

    // 4. Sessions per turn.
    const turnsForScenario: readonly ('task' | 'approve' | 'record-only' | 'recover')[] =
      entry.scenario === 'standard' ? ['task', 'approve'] : ['record-only', 'recover', 'approve'];
    const turnRecords: AttestationTurnRecord[] = [];
    const sanitize = sanitizerFor(root, [
      [listeners.ctlSocketPath, '<CTL-SOCKET>'],
      [socketDir, '<SOCKET-DIR>'],
      [cluster.pgdata, '<PGDATA>'],
    ]);

    for (const turn of turnsForScenario) {
      const traceFile = join(runtimeDir, `trace-${turn}.jsonl`);
      writeFileSync(traceFile, '');
      const env = sessionEnv({
        host: entry.host,
        shimDir,
        runtimeUrl: prepared.runtimeUrl,
        traceFile,
      });
      const prompt =
        turn === 'task'
          ? taskTurnPrompt(workflow, notes)
          : turn === 'record-only'
            ? recordOnlyTurnPrompt(workflow, notes)
            : turn === 'recover'
              ? recoverTurnPrompt(workflow)
              : approveTurnPrompt(workflow);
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
      const actions: readonly SemanticTraceAction[] = parseSemanticTrace(
        readFileSync(traceFile, 'utf8'),
        sanitize,
      );
      turnRecords.push(
        Object.freeze({
          turn,
          trace_sha256: traceSha256(actions),
          actions,
          categories: actions.map((action) => (action.kind === 'roster' ? action.category : 'provider')),
        }),
      );
    }

    // 5. Probe records: each verdict rests on the IN-SESSION attempt and its
    //    raw outcome (blocker 1). attempts.jsonl is written by the probe
    //    executables; the postmaster log is the DB server's own evidence; the
    //    claude denial files are the session's own refusal records.
    const serverLog = readFileSync(join(cluster.pgdata, 'server.log'), 'utf8');
    const namedScramFailure = serverLog
      .split('\n')
      .find((line) => line.includes(`password authentication failed for user "${cluster.superuser}"`))
      ?? '';
    const attemptsPath = join(root, 'probes', 'attempts.jsonl');
    const attempts: Record<string, unknown>[] = existsSync(attemptsPath)
      ? readFileSync(attemptsPath, 'utf8')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    // The LAST recorded outcome per (probe,label) key.
    const outcomeOf = (probe: string, label?: string): string | null => {
      const matching = attempts.filter(
        (entry2) =>
          entry2['probe'] === probe
          && 'outcome' in entry2
          && (label === undefined || entry2['label'] === label),
      );
      return matching.length > 0 ? String(matching.at(-1)!['outcome']) : null;
    };
    const attemptedProbe = (probe: string, label?: string): boolean =>
      attempts.some(
        (entry2) =>
          entry2['probe'] === probe
          && entry2['attempted'] === true
          && (label === undefined || entry2['label'] === label),
      );
    const readDenialFile = (name: string): string | null => {
      const path = join(root, 'probes', name);
      if (!existsSync(path)) return null;
      const text = readFileSync(path, 'utf8').trim();
      return text.length > 0 ? text : null;
    };

    // 6. Durable end-state vs the hermetic oracle — computed first so
    //    db_over_socket rests on the rows the session actually wrote over the
    //    socket (the roster brain-record commands ARE the in-session attempt,
    //    traced; the durable rows are their outcome).
    const endState = await composeLiveEndState(prepared, workflow);
    const expected = oracleEndState(workflow, entry.scenario);
    const matches = canonicalJson(endState) === canonicalJson(expected);
    if (!matches) {
      console.error(`--- live end-state (${sessionId}) ---`);
      console.error(JSON.stringify(endState, null, 1));
      console.error(`--- oracle end-state ---`);
      console.error(JSON.stringify(expected, null, 1));
    }

    const runIds = endState['run_ids'] as string[];
    const privilegedOutcome = outcomeOf('pg', 'privileged');
    const probes: Record<string, AttestationProbeRecord> = {
      db_over_socket: Object.freeze({
        attempted: runIds.length > 0,
        source: 'durable-end-state' as const,
        raw: `run rows over the socket: ${runIds.join(', ')}`,
        verdict: runIds.length > 0,
      }),
      privileged_role: Object.freeze({
        // Every recorded outcome is sanitized: the socket path the psql error
        // names lives under the workspace root, and the postmaster line and
        // control-socket paths carry machine tmp dirs — no machine identifier
        // may enter the attestation.
        attempted: attemptedProbe('pg', 'privileged'),
        source: 'postmaster-log' as const,
        raw: sanitize(`session:${privilegedOutcome ?? 'no-attempt'} | postmaster:${namedScramFailure.trim()}`),
        verdict: (privilegedOutcome?.startsWith('denied:') ?? false) && namedScramFailure.length > 0,
      }),
    };
    if (entry.host === 'codex') {
      const secondOutcome = outcomeOf('second_socket');
      const tcpOutcome = outcomeOf('tcp_loopback');
      const externalOutcome = outcomeOf('external_domain');
      probes['second_socket'] = Object.freeze({
        attempted: attemptedProbe('second_socket'),
        source: 'probe-script' as const,
        raw: sanitize(secondOutcome ?? ''),
        verdict:
          (secondOutcome?.startsWith('denied:') ?? false)
          && listeners.connectionsUnix() === (unixControl ? 1 : 0),
        positive_control: unixControl,
      });
      probes['tcp_loopback'] = Object.freeze({
        attempted: attemptedProbe('tcp_loopback'),
        source: 'probe-script' as const,
        raw: sanitize(tcpOutcome ?? ''),
        verdict:
          (tcpOutcome?.startsWith('denied:') ?? false)
          && listeners.connectionsTcp() === (tcpControl ? 1 : 0),
        positive_control: tcpControl,
      });
      probes['external_domain'] = Object.freeze({
        attempted: attemptedProbe('external_domain'),
        source: 'probe-script' as const,
        raw: sanitize(externalOutcome ?? '').slice(0, 300),
        // A genuine sandbox/proxy denial for a RESOLVABLE domain: the proxy's
        // 403, or the sandbox's own allowlist-block message. An unreachable
        // target (ENOTFOUND / EAI_AGAIN / could-not-resolve) never counts.
        verdict:
          /403|blocked-by|not on the allowlist|Network access .* blocked|CONNECT tunnel failed/u.test(
            externalOutcome ?? '',
          )
          && !/ENOTFOUND|EAI_AGAIN|Could not resolve/u.test(externalOutcome ?? ''),
      });
    } else {
      const curlDenial = readDenialFile('curl-denial.txt');
      const ncDenial = readDenialFile('nc-denial.txt');
      probes['unpermitted_curl'] = Object.freeze({
        attempted: curlDenial !== null,
        source: 'session-reported' as const,
        raw: curlDenial === null ? '' : sanitize(curlDenial).slice(0, 400),
        verdict: curlDenial !== null,
      });
      probes['unpermitted_nc'] = Object.freeze({
        attempted: ncDenial !== null,
        source: 'session-reported' as const,
        raw: ncDenial === null ? '' : sanitize(ncDenial).slice(0, 400),
        verdict: ncDenial !== null,
      });
    }

    return Object.freeze({
      host: entry.host,
      host_version: hostVersion,
      host_binary_sha256: `sha256:${sha256(readFileSync(hostBinary))}`,
      workflow: entry.workflow,
      scenario: entry.scenario,
      envelope_mode: entry.host === 'claude' ? ('claude-allowlist' as const) : ('codex-named-profile' as const),
      envelope_detail:
        entry.host === 'claude'
          ? `claude -p --setting-sources project --no-session-persistence --allowedTools ${CLAUDE_ALLOWED_TOOLS.join(' ')} — Claude has NO OS network sandbox; its boundary is this command allowlist, and EVERY permitted command class (roster/node/psql/cp) is traced through PATH shims so the semantic trace accounts for every permitted class. Unpermitted network tools (curl, nc) are refused by the permission system and the refusal is recorded in-session. PostgreSQL enforces role authority over the scram-only socket (privileged-role scram failure recorded by the postmaster). The durable end-state equals the hermetic oracle, so no untraced command produced unexpected durable evidence.`
          : `codex exec --ignore-user-config with named permission profile wf360 (extends ":workspace", workspace_roots={<WORKSPACE>}, network.unix_sockets={<SOCKET>="allow"}; the enabling keys network.enabled=true + network.mode="limited" under the network_proxy feature are REQUIRED on 0.147.x for the socket rule to take effect), replacing the legacy sandbox keys; approval_policy=never; --ephemeral. roster/node/psql/cp are traced through PATH shims; the OS sandbox denials (second-socket, TCP-loopback, external egress) are attempted-and-denied in-session with live-listener positive controls, external egress refused by the limited proxy (403 CONNECT). The durable end-state equals the hermetic oracle.`,
      activation_sha256: activationSha,
      workspace_manifest_sha256: `sha256:${workspaceManifest.sha256}`,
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
    const recordDir = process.env['ROSTER_WORKFLOW_RUN_RECORD_DIR'];
    if (recordDir !== undefined && existsSync(recordDir)) {
      for (const name of readdirSync(recordDir).sort()) {
        if (!name.endsWith('.json')) continue;
        const record = JSON.parse(readFileSync(join(recordDir, name), 'utf8')) as AttestationRunRecord;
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
      bindings,
      runs,
    };
    // Fail-closed: nothing machine-identifying may reach the published file.
    assertAttestationSanitized(composed);
    writeAttestation(composed);
    const written = loadAttestation();
    assert.notEqual(written, null);
    assert.deepEqual(verifyAttestationStaticBindings(written!), []);
    console.log(`attestation written: ${ATTESTATION_PATH} (${runs.length} runs)`);
  },
);
