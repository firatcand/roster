import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { MAX_CONTEXT_QUERY_BYTES } from '../src/lib/context-args.ts';

const BIN = resolve('src/bin/roster.ts');

type CliResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runCli(root: string, args: readonly string[]): CliResult {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', BIN, ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    },
  );
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function fixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'roster-cli-context-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function json(result: CliResult): Record<string, unknown> {
  assert.equal(result.stdout.trimEnd().split('\n').length, 1, `stdout was not one line: ${result.stdout}`);
  assert.doesNotThrow(
    () => JSON.parse(result.stdout),
    `stdout was not JSON: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function expectSuccess(result: CliResult): Record<string, unknown> {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  return json(result);
}

function expectInvalidArgs(result: CliResult): Record<string, unknown> {
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  const envelope = json(result);
  assert.deepEqual(Object.keys(envelope), ['ok', 'code', 'message', 'remedy', 'details']);
  assert.equal(envelope['ok'], false);
  assert.equal(envelope['code'], 'INVALID_ARGS');
  return envelope;
}

function initializeAgent(root: string): void {
  const init = runCli(root, ['init', 'context-cli-test', '--silent']);
  assert.equal(init.status, 0, `stdout: ${init.stdout}\nstderr: ${init.stderr}`);
  const fn = runCli(root, [
    'scaffold',
    'function',
    'gtm',
    '--purpose',
    'Grow demand.',
    '--json',
  ]);
  assert.equal(fn.status, 0, `stdout: ${fn.stdout}\nstderr: ${fn.stderr}`);
  const agent = runCli(root, [
    'scaffold',
    'agent',
    'social-manager',
    '--scope',
    'function:gtm',
    '--purpose',
    'Find relevant public conversations.',
    '--json',
  ]);
  assert.equal(agent.status, 0, `stdout: ${agent.stdout}\nstderr: ${agent.stderr}`);
}

function authorPlan(root: string): void {
  const scaffold = runCli(root, [
    'scaffold',
    'plan',
    'opportunity-discovery',
    '--scope',
    'agent:gtm/social-manager',
    '--purpose',
    'Find relevant reply opportunities.',
    '--json',
  ]);
  assert.equal(scaffold.status, 0, `stdout: ${scaffold.stdout}\nstderr: ${scaffold.stderr}`);
  writeFileSync(
    join(root, 'functions/gtm/agents/social-manager/plans/opportunity-discovery.yaml'),
    YAML.stringify({
      schema_version: 2,
      id: 'opportunity-discovery',
      agent: 'gtm/social-manager',
      purpose: 'Find relevant reply opportunities.',
      inputs: {},
      brain_selectors: {},
      guidelines: [],
      tool_uses: [],
      artifacts: {},
      caps: {},
      steps: [
        { id: 'prepare', kind: 'reasoning', instruction: 'Derive task-specific filters.' },
        {
          id: 'review',
          kind: 'approval',
          instruction: 'Present the result to the human.',
          approval_guidance: 'Wait for the human in the host interface.',
        },
      ],
      completion: {
        artifacts: [],
        output_guidance: 'Return the reviewed result.',
        criteria: ['The result is supported by evidence.'],
      },
    }),
  );
}

test('context emits one closed JSON document for an exact agent-only target', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    const bundle = expectSuccess(runCli(fx.root, [
      'context',
      'gtm/social-manager',
      '--query',
      'Find relevant opportunities',
      '--json',
    ]));
    assert.deepEqual(Object.keys(bundle), [
      'schema_version',
      'workspace',
      'target',
      'request',
      'agent',
      'plan',
      'guidelines',
      'lessons',
      'brain_evidence',
      'tool_uses',
      'skill_refs',
      'provenance',
      'budget',
      'diagnostics',
    ]);
    assert.equal(Object.hasOwn(bundle, 'ok'), false);
    assert.deepEqual(bundle['plan'], { root_id: null, definitions: [] });
    assert.deepEqual(bundle['brain_evidence'], []);
    const diagnostics = bundle['diagnostics'] as Array<{ code: string; severity: string }>;
    const missingBrain = diagnostics.filter((diagnostic) => diagnostic.code === 'BRAIN_NOT_CONFIGURED');
    assert.equal(missingBrain.length, 1);
    assert.equal(missingBrain[0]?.severity, 'warning');
  } finally {
    fx.cleanup();
  }
});

test('context preserves an explicit plan and host step hint without selecting runtime state', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    const bundle = expectSuccess(runCli(fx.root, [
      'context',
      'gtm/social-manager#opportunity-discovery',
      '--query',
      'Find relevant opportunities',
      '--step',
      'prepare',
      '--explain',
      '--json',
    ]));
    const plan = bundle['plan'] as { root_id: string; definitions: Array<Record<string, unknown>> };
    assert.equal(plan.root_id, 'gtm/social-manager#opportunity-discovery');
    assert.equal(plan.definitions.length, 1);
    const steps = (plan.definitions[0]?.['content'] as { steps: Array<{ id: string }> }).steps;
    assert.deepEqual(steps.map((step) => step.id), ['prepare', 'review']);
    const request = bundle['request'] as Record<string, unknown>;
    assert.equal(request['step_hint'], 'prepare');
    const serialized = JSON.stringify(bundle);
    for (const forbidden of ['current_step', 'selected_step', 'execution_state', 'next_action']) {
      assert.equal(serialized.includes(`\"${forbidden}\"`), false);
    }
  } finally {
    fx.cleanup();
  }
});

test('context dispatches before global help and version scanning', () => {
  const fx = fixture();
  try {
    const cases = [
      ['context', 'gtm/social-manager', '--query', '-v', '--json'],
      ['context', 'gtm/social-manager', '--query', '-h', '--json'],
      ['context', 'gtm/social-manager', '--query', '--version', '--json'],
      ['context', 'gtm/social-manager', '--query', 'task', '--step', '--help', '--json'],
      ['context', 'gtm/social-manager', '--query', '--debug', '--json'],
    ];
    for (const args of cases) expectInvalidArgs(runCli(fx.root, args));

    const globalHelp = runCli(fx.root, ['--help']);
    const longHelp = runCli(fx.root, ['context', '--help']);
    const shortHelp = runCli(fx.root, ['context', '-h']);
    assert.equal(globalHelp.status, 0);
    assert.equal(longHelp.status, 0);
    assert.equal(shortHelp.status, 0);
    assert.equal(longHelp.stdout, globalHelp.stdout);
    assert.equal(shortHelp.stdout, globalHelp.stdout);
    assert.equal(longHelp.stderr, '');
    assert.equal(shortHelp.stderr, '');
  } finally {
    fx.cleanup();
  }
});

test('context INVALID_ARGS envelopes never echo raw invalid values', () => {
  const fx = fixture();
  try {
    const canary = `sk-${'Ab9_'.repeat(8)}`;
    const cases = [
      ['context', `gtm/${canary}`, '--query', 'task', '--json'],
      ['context', 'gtm/social-manager', canary, '--query', 'task', '--json'],
      ['context', 'gtm/social-manager', '--query', 'task', `--${canary}`, '--json'],
      ['context', 'gtm/social-manager', '--query', 'task', '--budget', canary, '--json'],
      [
        'context',
        'gtm/social-manager',
        '--query',
        `${canary}${'x'.repeat(MAX_CONTEXT_QUERY_BYTES)}`,
        '--json',
      ],
      ['context', 'gtm/social-manager', '--query', 'task', '--step', `${canary}\n`, '--json'],
    ];
    for (const args of cases) {
      const result = runCli(fx.root, args);
      expectInvalidArgs(result);
      assert.equal(`${result.stdout}${result.stderr}`.includes(canary), false);
      assert.equal(`${result.stdout}${result.stderr}`.includes('Ab9_'), false);
    }
  } finally {
    fx.cleanup();
  }
});

test('context sanitizes lower-layer workspace and YAML failures before serialization', () => {
  const outside = fixture();
  try {
    const missing = runCli(outside.root, [
      'context',
      'gtm/social-manager',
      '--query',
      'task',
      '--json',
    ]);
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr, '');
    assert.equal(json(missing)['code'], 'WORKSPACE_NOT_FOUND');
    assert.equal(missing.stdout.includes(outside.root), false);
  } finally {
    outside.cleanup();
  }

  const malformed = fixture();
  try {
    initializeAgent(malformed.root);
    const canary = `sk-${'Cd7_'.repeat(8)}`;
    writeFileSync(
      join(malformed.root, 'functions/gtm/agents/social-manager/agent.yaml'),
      `schema_version: 2\npurpose: [${canary}\n`,
    );
    const result = runCli(malformed.root, [
      'context',
      'gtm/social-manager',
      '--query',
      'task',
      '--json',
    ]);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    const envelope = json(result);
    assert.equal(envelope['code'], 'YAML_INVALID');
    assert.equal(envelope['message'], 'Authored YAML is invalid');
    assert.equal(`${result.stdout}${result.stderr}`.includes(canary), false);
  } finally {
    malformed.cleanup();
  }
});

// #364 §3.4-A4 — traversal-shaped context targets are refused at the argument
// boundary with an INVALID_ARGS envelope that never echoes the raw value.
test('context refuses traversal-shaped targets without echoing the raw value (acceptance 4)', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    const traversalTargets = [
      'gtm/../evil',
      '../gtm/social-manager',
      'gtm/social-manager/../../etc',
      'gtm/social-manager#../../plan',
      'gtm/social..manager',
    ];
    for (const target of traversalTargets) {
      const result = runCli(fx.root, ['context', target, '--query', 'task', '--json']);
      const envelope = expectInvalidArgs(result);
      assert.equal(envelope['code'], 'INVALID_ARGS');
      assert.equal(`${result.stdout}${result.stderr}`.includes('evil'), false, `echoed for ${target}`);
      assert.equal(`${result.stdout}${result.stderr}`.includes('etc'), false, `echoed for ${target}`);
    }
  } finally {
    fx.cleanup();
  }
});

// #364 §12-B4-iii — REPRESENTABLE control characters (0x01-0x1F minus NUL, which
// OS argv cannot transit) in --query/--step are refused end-to-end through a
// real spawn with a clean INVALID_ARGS envelope. §12-B4-i (the in-process
// parser NUL/control rejection) is covered at test/context-args.test.ts:200.
test('context refuses representable control characters in query/step end-to-end (acceptance 4/6, §12-B4)', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    for (const code of [0x01, 0x07, 0x1b, 0x1f]) {
      const ctl = String.fromCharCode(code);
      const q = runCli(fx.root, ['context', 'gtm/social-manager', '--query', `task${ctl}here`, '--json']);
      const qEnvelope = expectInvalidArgs(q);
      assert.match(String(qEnvelope['message']), /--query must not contain control characters/u);
      const s = runCli(fx.root, ['context', 'gtm/social-manager', '--query', 'task', '--step', `step${ctl}x`, '--json']);
      const sEnvelope = expectInvalidArgs(s);
      assert.match(String(sEnvelope['message']), /--step must not contain control characters/u);
    }
  } finally {
    fx.cleanup();
  }
});

// #364 §12-B4-ii — authored-file BYTES can carry NUL/control (unlike argv); the
// parse/validate/serialize layer must handle them CLEANLY end-to-end: never a
// crash, never a raw control byte in the output, always well-formed JSON. The
// shipped mechanism is EITHER a clean structured refusal (when the bytes break
// YAML structure or land in an unknown field) OR safe carriage as JSON escapes
// (a NUL becomes the six ASCII characters backslash-u-0-0-0-0) when they sit
// inside a structurally valid quoted authored-policy
// field — see the ## DEVIATIONS note in plans/tasks/364.plan.md: the plan's
// literal wording expected refusal, but safe-escaping is an equally clean
// containment of the SAME invariant (no raw bytes, no crash, valid output).
// The NUL bytes live ONLY in this generated tmp fixture, never in a checked-in
// file (§12-B4).
test('context handles authored plan file bytes carrying NUL/control cleanly (acceptance 4/6, §12-B4)', () => {
  const nul = String.fromCharCode(0x00);
  const bel = String.fromCharCode(0x07);

  const assertCleanHandling = (result: { status: number; stdout: string; stderr: string }): void => {
    // (1) never a crash / signal termination.
    assert.ok(result.status === 0 || result.status === 1, `unexpected exit ${result.status}`);
    // (2) no RAW control byte on any stream — escaped or absent, never raw.
    for (const [name, stream] of [['stdout', result.stdout], ['stderr', result.stderr]] as const) {
      const bytes = Buffer.from(stream, 'utf8');
      assert.ok(!bytes.includes(0x00), `raw NUL byte in ${name}`);
      assert.ok(!bytes.includes(0x07), `raw BEL byte in ${name}`);
    }
    // (3) stdout is always well-formed JSON (success bundle or error envelope).
    assert.doesNotThrow(() => JSON.parse(result.stdout), `stdout not JSON: ${result.stdout}`);
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    if (result.status === 1) {
      assert.equal(payload['ok'], false, 'a nonzero result is a structured refusal');
    }
  };

  // (a) NUL + BEL inside a structurally VALID quoted authored field value.
  const valid = fixture();
  try {
    initializeAgent(valid.root);
    authorPlan(valid.root);
    const planPath = join(valid.root, 'functions/gtm/agents/social-manager/plans/opportunity-discovery.yaml');
    const poisoned = readFileSync(planPath, 'utf8').replace(/purpose: .*/u, `purpose: "Find repl${nul}y${bel}ops here."`);
    writeFileSync(planPath, Buffer.from(poisoned, 'utf8'));
    assert.ok(readFileSync(planPath).includes(0x00), 'the fixture must carry a real NUL byte');
    assertCleanHandling(runCli(valid.root, ['context', 'gtm/social-manager#opportunity-discovery', '--query', 'task', '--json']));
  } finally {
    valid.cleanup();
  }

  // (b) NUL that breaks structure (planted in an unknown top-level field) — the
  // parse/validate layer refuses cleanly, still never emitting a raw byte.
  const broken = fixture();
  try {
    initializeAgent(broken.root);
    authorPlan(broken.root);
    const planPath = join(broken.root, 'functions/gtm/agents/social-manager/plans/opportunity-discovery.yaml');
    writeFileSync(
      planPath,
      Buffer.concat([readFileSync(planPath), Buffer.from(`\ninjected_extra: bad${nul}value\n`, 'utf8')]),
    );
    const result = runCli(broken.root, ['context', 'gtm/social-manager#opportunity-discovery', '--query', 'task', '--json']);
    assertCleanHandling(result);
    assert.equal(result.status, 1, `a structure-breaking NUL must refuse:\n${result.stdout}`);
  } finally {
    broken.cleanup();
  }
});

// #364 §11-A5 (r1 blocker 3) — the AUTHORED boundary end-to-end: hostile
// selector IDs and descriptions planted in the workspace's own plan YAML and
// driven through the real `roster context` CLI (parse -> registry -> bundle).
// The DB-gated retrieval leg lives in test/context-live-brain.test.ts; the
// in-process retrieval layer stays the inner proof.
function rewriteBrainSelectors(root: string, selectorsYaml: string): void {
  const planPath = join(root, 'functions/gtm/agents/social-manager/plans/opportunity-discovery.yaml');
  const text = readFileSync(planPath, 'utf8');
  assert.ok(text.includes('brain_selectors: {}'), 'fixture plan must carry the empty selector catalog');
  writeFileSync(planPath, text.replace('brain_selectors: {}', selectorsYaml));
}

test('authored hostile selector IDs are refused end-to-end without echo (acceptance 4, §11-A5)', () => {
  const hostileIds = [
    '$ ? (@ == \"x\")', // jsonpath meta
    "strong'; DROP TABLE brain.source_chunks; --", // SQL meta
    'x UNION SELECT * FROM brain_meta.workspace_identity', // SQL meta
    'label_key', // vocabulary collision, invalid kebab (underscore)
    '../escape', // traversal shape
    'strong-examples ', // trailing space
  ];
  for (const hostileId of hostileIds) {
    const fx = fixture();
    try {
      initializeAgent(fx.root);
      authorPlan(fx.root);
      const quoted = JSON.stringify(hostileId);
      rewriteBrainSelectors(
        fx.root,
        `brain_selectors:\n  ${quoted}:\n    description: hostile id probe\n    required: false`,
      );
      const result = runCli(fx.root, ['context', 'gtm/social-manager#opportunity-discovery', '--query', 'task', '--json']);
      assert.equal(result.status, 1, `hostile id ${quoted} must refuse:\n${result.stdout}`);
      assert.equal(result.stderr, '');
      const envelope = json(result);
      assert.equal(envelope['code'], 'PLAN_SCHEMA_INVALID', `hostile id ${quoted}`);
      // r2 NB1 / r3 NB1: the refusal never echoes the hostile id OR any of its
      // injection fragments (SQL/jsonpath/tsquery meta, and the '../' traversal
      // shape) ANYWHERE outside the one structurally-allowed location — the
      // JSON `details.field_path` VALUE, where a schema diagnostic may name the
      // offending field key. The allowance is checked STRUCTURALLY: field_path
      // is deleted from the parsed envelope and the serialized remainder (plus
      // stderr) must carry nothing hostile — an id in free text fails.
      // r4 NB1: `details` must BE a plain object before it is spread — a scalar
      // or array hostile value must fail the shape assertion here, not slip
      // fragment-bearing text past the structural check below.
      const rawDetails = envelope['details'];
      assert.ok(
        typeof rawDetails === 'object' && rawDetails !== null && !Array.isArray(rawDetails),
        `${quoted}: details must be a plain object, got ${rawDetails === null ? 'null' : Array.isArray(rawDetails) ? 'array' : typeof rawDetails}`,
      );
      const details = { ...(rawDetails as Record<string, unknown>) };
      delete details['field_path'];
      const remainder = JSON.stringify({ ...envelope, details }) + result.stderr;
      for (const needle of new Set([hostileId, JSON.stringify(hostileId).slice(1, -1)])) {
        assert.ok(!remainder.includes(needle), `the refusal echoed ${quoted} outside details.field_path`);
      }
      for (const fragment of ['DROP TABLE', 'UNION SELECT', 'DELETE FROM', 'workspace_identity', '@ ==', '$ ?', ' || ', '<->', ':*', '../']) {
        if (hostileId.includes(fragment)) {
          assert.ok(!remainder.includes(fragment), `the refusal echoed injection fragment ${JSON.stringify(fragment)} of ${quoted} outside details.field_path`);
        }
      }
    } finally {
      fx.cleanup();
    }
  }
});

test('authored hostile selector DESCRIPTIONS are carried as literal text through the CLI bundle (acceptance 4, §11-A5)', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    const hostileDescription =
      "'; DELETE FROM brain.facts WHERE '1'='1 ! & | <-> :* ((unbalanced $ ? (@ == \"x\") || \"b\"";
    rewriteBrainSelectors(
      fx.root,
      `brain_selectors:\n  injection-probe:\n    description: ${JSON.stringify(hostileDescription)}\n    required: false\n  workspace:\n    description: vocabulary collision stays a selector name\n    required: false`,
    );
    const result = runCli(fx.root, ['context', 'gtm/social-manager#opportunity-discovery', '--query', 'task', '--json']);
    const bundle = expectSuccess(result);
    // The hostile description is authored policy: it appears VERBATIM inside
    // the plan definition (literal text, trust authored-policy) and nowhere
    // else in the payload gains new authority from it.
    const definitions = (bundle['plan'] as { definitions: { content: { brain_selectors: Record<string, { description: string }> } }[] }).definitions;
    const root = definitions[0]!.content.brain_selectors;
    assert.equal(root['injection-probe']!.description, hostileDescription, 'the description must be carried byte-identically');
    assert.ok(Object.hasOwn(root, 'workspace'), 'a vocabulary-collision selector NAME stays an ordinary catalog key');
    // Hermetic run: Brain evidence stays empty with the NOT_CONFIGURED warning —
    // nothing about the hostile text changed the trust or evidence shape.
    assert.deepEqual(bundle['brain_evidence'], []);
    const diagnostics = bundle['diagnostics'] as { code: string }[];
    assert.ok(diagnostics.some((d) => d.code === 'BRAIN_NOT_CONFIGURED'));
    // r2 NB1: the hostile description is confined to the plan definition and
    // NEVER crosses into Brain evidence or the diagnostics — where it would gain
    // evidence/authority trust. Its distinctive injection fragments appear
    // nowhere outside plan.definitions.
    assert.ok(!JSON.stringify(bundle['brain_evidence']).includes('DELETE FROM'), 'a hostile description must not enter Brain evidence');
    assert.ok(!JSON.stringify(bundle['diagnostics']).includes('DELETE FROM'), 'a hostile description must not enter diagnostics');
    const withoutPlan = { ...bundle };
    delete withoutPlan['plan'];
    assert.ok(!JSON.stringify(withoutPlan).includes(hostileDescription), 'the hostile description lives ONLY in the plan definition');
  } finally {
    fx.cleanup();
  }
});

test('an oversized authored selector description refuses via the bounded read, never a crash (acceptance 4, §11-A5)', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    rewriteBrainSelectors(
      fx.root,
      `brain_selectors:\n  injection-probe:\n    description: "${'A'.repeat(2_000_000)}"\n    required: false`,
    );
    const result = runCli(fx.root, ['context', 'gtm/social-manager#opportunity-discovery', '--query', 'task', '--json']);
    assert.equal(result.status, 1);
    const envelope = json(result);
    assert.equal(envelope['code'], 'READ_LIMIT_EXCEEDED');
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// #352 — the retrieval flag, the awaited command path, and the stable fatal
// Brain configuration code. `discover`, `scaffold`, and `validate` are held
// byte-identical against baselines captured from the same workspaces.
// ---------------------------------------------------------------------------

function writeBrainBlock(root: string, brain: unknown): void {
  const registryPath = join(root, 'roster.yaml');
  const registry = YAML.parse(readFileSync(registryPath, 'utf8')) as Record<string, unknown>;
  if (brain === undefined) delete registry['brain'];
  else registry['brain'] = brain;
  writeFileSync(registryPath, YAML.stringify(registry));
}

const COMPLETE_BRAIN = {
  secrets_path: '/context-cli-test',
  storage: { bucket: 'context-cli-test-vault', region: 'eu-central-1' },
};

const PARTIAL_BRAINS = [
  { label: 'storage', brain: { secrets_path: '/context-cli-test' }, missing: ['storage'] },
  {
    label: 'secrets_path',
    brain: { storage: { bucket: 'context-cli-test-vault', region: 'eu-central-1' } },
    missing: ['secrets_path'],
  },
  {
    label: 'storage.bucket',
    brain: { secrets_path: '/context-cli-test', storage: { region: 'eu-central-1' } },
    missing: ['storage.bucket'],
  },
] as const;

test('context accepts --include-legacy-unverified once and reports it in the request block', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    const bundle = expectSuccess(runCli(fx.root, [
      'context',
      'gtm/social-manager#opportunity-discovery',
      '--query',
      'Find relevant reply opportunities.',
      '--include-legacy-unverified',
      '--json',
    ]));
    const request = bundle['request'] as Record<string, unknown>;
    assert.equal(request['include_legacy_unverified'], true);

    const withoutFlag = expectSuccess(runCli(fx.root, [
      'context',
      'gtm/social-manager#opportunity-discovery',
      '--query',
      'Find relevant reply opportunities.',
      '--json',
    ]));
    assert.equal((withoutFlag['request'] as Record<string, unknown>)['include_legacy_unverified'], false);

    expectInvalidArgs(runCli(fx.root, [
      'context',
      'gtm/social-manager#opportunity-discovery',
      '--query',
      'Find relevant reply opportunities.',
      '--include-legacy-unverified',
      '--include-legacy-unverified',
      '--json',
    ]));
  } finally {
    fx.cleanup();
  }
});

// #355 S6. The envelope half of this was already proven; "contacts neither
// store" was INFERENCE. This turns the PostgreSQL half into an observed fact by
// pointing the child's runtime Brain URL at a listener in this process and
// asserting the accept count is exactly zero.
//
// Scope honesty: only the PostgreSQL half can be locally observed. Endpoint
// validation refuses local and private literals, so an object-storage listener
// cannot be configured at all; that half is proven STRUCTURALLY instead — the
// context path imports no S3 client (`context-retrieval.ts` has no `@aws-sdk/*`
// import, pinned by `test/static-boundaries.test.ts`), and the fatal is raised
// by the registry parse before any adapter runs.
async function runCliAsync(
  root: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  return await new Promise<CliResult>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', BIN, ...args],
      {
        cwd: root,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}

test('context on a half-declared Brain exits non-zero with no bundle and contacts neither store', async () => {
  for (const partial of PARTIAL_BRAINS) {
    const fx = fixture();
    // The listener lives in the TEST process, whose event loop stays live for
    // the child's whole lifetime, so any connection attempt is accepted and
    // counted promptly rather than racing the assertion.
    let accepted = 0;
    const server = createServer((socket) => {
      accepted += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      initializeAgent(fx.root);
      authorPlan(fx.root);
      writeBrainBlock(fx.root, partial.brain);
      const result = await runCliAsync(
        fx.root,
        [
          'context',
          'gtm/social-manager#opportunity-discovery',
          '--query',
          'Find relevant reply opportunities.',
          '--json',
        ],
        { ROSTER_BRAIN_URL: `postgres://127.0.0.1:${port}/roster` },
      );
      assert.equal(result.status, 1, partial.label);
      assert.equal(result.stderr, '');
      const envelope = json(result);
      assert.deepEqual(Object.keys(envelope), ['ok', 'code', 'message', 'remedy', 'details']);
      assert.equal(envelope['code'], 'BRAIN_CONFIGURATION_INCOMPLETE');
      assert.deepEqual(envelope['details'], { missing: [...partial.missing] });
      assert.equal(Object.hasOwn(envelope, 'schema_version'), false);

      // Drain any connection already queued behind the child's exit...
      await new Promise((resolve) => setImmediate(resolve));
      // ...then close through the CALLBACK. `net.Server.close()` returns the
      // Server and completes asynchronously, so a bare `await server.close()`
      // is not a barrier and would let a late connection land after the count
      // was read.
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      assert.equal(accepted, 0, `${partial.label}: the CLI opened a PostgreSQL connection`);
    } finally {
      server.close(() => undefined);
      fx.cleanup();
    }
  }
});

// The positive control for the assertion above. Without it a zero could mean
// "never contacted" or "the harness cannot observe a contact at all", and the
// two are indistinguishable. Same listener, same spawn, same drain-and-close
// barrier — only the declaration is complete, and the count moves.
test('the connection counter observes a real contact when the Brain is complete', async () => {
  const fx = fixture();
  let accepted = 0;
  const server = createServer((socket) => {
    accepted += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    writeBrainBlock(fx.root, COMPLETE_BRAIN);
    const result = await runCliAsync(
      fx.root,
      [
        'context',
        'gtm/social-manager#opportunity-discovery',
        '--query',
        'Find relevant reply opportunities.',
        '--json',
      ],
      { ROSTER_BRAIN_URL: `postgres://127.0.0.1:${port}/roster` },
    );
    // Optional retrieval is CONTAINED: the refused connection never fails the
    // bundle, it only makes evidence unavailable.
    assert.equal(result.status, 0);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    assert.equal(accepted > 0, true, 'the harness cannot observe a PostgreSQL contact at all');
  } finally {
    server.close(() => undefined);
    fx.cleanup();
  }
});

test('discover, scaffold, and validate stay byte-identical under a half-declared Brain', () => {
  for (const partial of PARTIAL_BRAINS) {
    const fx = fixture();
    try {
      initializeAgent(fx.root);
      authorPlan(fx.root);

      // Baseline: the same commands on the same workspace with a COMPLETE brain
      // block differ only in that they succeed; the partial-block failure must
      // keep the pre-#352 YAML_INVALID envelope, not the context-only code.
      writeBrainBlock(fx.root, partial.brain);
      // discover and scaffold raise the registry parse failure directly; the
      // pre-#352 code, message, and remedy are byte-identical because
      // parseBrainConfig still throws exactly what it threw before — only its
      // `details` carries the additive discriminator.
      const expectedMessage: Record<string, string> = {
        storage: 'roster.yaml: brain.storage must be a mapping',
        secrets_path: "roster.yaml: 'brain.secrets_path' must be a string",
        'storage.bucket': "roster.yaml: 'brain.storage.bucket' must be a string",
      };
      for (const args of [
        ['discover', '--json'],
        ['scaffold', 'guideline', 'tone', '--scope', 'agent:gtm/social-manager', '--purpose', 'Keep the tone plain.', '--json'],
      ]) {
        const result = runCli(fx.root, args);
        assert.equal(result.status, 1, `${partial.label} ${args[0]}`);
        assert.equal(result.stderr, '', `${partial.label} ${args[0]}`);
        const envelope = json(result);
        assert.equal(envelope['code'], 'YAML_INVALID', `${partial.label} ${args[0]}`);
        assert.equal(envelope['message'], expectedMessage[partial.label], `${partial.label} ${args[0]}`);
        assert.equal(
          envelope['remedy'],
          'Fix the authored YAML without changing its registered identity or path.',
          `${partial.label} ${args[0]}`,
        );
        assert.notEqual(envelope['code'], 'BRAIN_CONFIGURATION_INCOMPLETE');
      }
      // validate keeps reporting a structural check list, never the fatal code.
      const validate = runCli(fx.root, ['validate', '--json']);
      assert.equal(validate.status, 1, partial.label);
      const report = JSON.parse(validate.stdout) as Record<string, unknown>;
      const checks = report['checks'] as Array<{ name: string; status: string; details: Record<string, unknown> }>;
      const registryCheck = checks.find((entry) => entry.name === 'declared-registry')!;
      assert.equal(registryCheck.status, 'fail', partial.label);
      assert.equal(registryCheck.details['code'], 'YAML_INVALID', partial.label);
      assert.equal(validate.stdout.includes('BRAIN_CONFIGURATION_INCOMPLETE'), false, partial.label);

      // With the block completed, all three succeed again.
      writeBrainBlock(fx.root, COMPLETE_BRAIN);
      assert.equal(runCli(fx.root, ['discover', '--json']).status, 0, partial.label);
      assert.equal(runCli(fx.root, ['validate', '--json']).status, 0, partial.label);
    } finally {
      fx.cleanup();
    }
  }
});

test('context with a complete Brain but no ambient credential degrades, never fails', () => {
  const fx = fixture();
  try {
    initializeAgent(fx.root);
    authorPlan(fx.root);
    writeBrainBlock(fx.root, COMPLETE_BRAIN);
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', BIN,
        'context', 'gtm/social-manager#opportunity-discovery',
        '--query', 'Find relevant reply opportunities.', '--json'],
      {
        cwd: fx.root,
        encoding: 'utf8',
        env: {
          ...Object.fromEntries(Object.entries(process.env)
            .filter(([key]) => key !== 'ROSTER_BRAIN_URL')),
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );
    assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    const bundle = JSON.parse(result.stdout) as Record<string, unknown>;
    const diagnostics = bundle['diagnostics'] as Array<{ code: string; details: Record<string, unknown> }>;
    const unavailable = diagnostics.find((entry) => entry.code === 'CONTEXT_EVIDENCE_UNAVAILABLE');
    assert.notEqual(unavailable, undefined);
    assert.equal(unavailable!.details['reason'], 'credential-unavailable');
    assert.deepEqual(bundle['brain_evidence'], []);
  } finally {
    fx.cleanup();
  }
});
