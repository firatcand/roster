import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  DEFAULT_DREAM_POLICY,
  dreamPolicyFingerprint,
  dreamReadinessKey,
} from '../src/lib/brain/dream-contracts.ts';
import { normalizeDreamCandidate, type DreamCandidateDraft } from '../src/lib/brain/dream-candidate-contracts.ts';
import { CONTEXT_GOLD_WORKSPACE_SOURCE } from './fixtures/context-gold-workspace/_setup.ts';
import { REPOSITORY_ROOT } from './support/context-gold.ts';
import { lintPrivacyArtifacts, type PrivacyLintTables } from './support/privacy-lint.ts';
import {
  REPRESENTATIVE_WORKFLOWS,
  REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT,
  REQUEST_FORBIDDEN_PATTERNS,
  buildCandidateDraft,
  derivedFiltersA,
  derivedFiltersB,
  invokeProvider,
  loadAuthoredCandidate,
  loadWorkflowSeeds,
  type RepresentativeWorkflow,
} from './support/representative-workflow-harness.ts';

const WORKSPACE_ID = 'context-gold-workspace';

// The #360 lint tables: digest positions exist only inside oracle files (exact
// content-derived ids are part of the frozen expectation there), the fixture
// carries no schema vocabulary tokens the entropy rule would trip on, and the
// only allowed workspace-shaped identity is the audited #371 one.
export const REPRESENTATIVE_WORKFLOW_LINT_TABLES: PrivacyLintTables = Object.freeze({
  digestPointers: Object.freeze([
    /^\/scenarios\/\d+\/(?:.*\/)?(?:sha256|content_hash|source_version_id|chunk_ids\/\d+|candidate_id|readiness_key|request_hash|action_digest|lesson_body_sha256|artifact_sha256)$/u,
  ]),
  commitPointers: Object.freeze([]),
  schemaVocabulary: new Set<string>(),
  workspaceAllowlist: Object.freeze([WORKSPACE_ID]),
});

function filesUnder(root: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) files.push(...filesUnder(path));
    else files.push(path);
  }
  return files;
}

function readFixture(relativePath: string): string {
  return readFileSync(join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, relativePath), 'utf8');
}

function workspaceYaml(relativePath: string): Record<string, unknown> {
  return YAML.parse(readFileSync(join(CONTEXT_GOLD_WORKSPACE_SOURCE, relativePath), 'utf8')) as Record<
    string,
    unknown
  >;
}

function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((term) => term.length >= 3);
}

// ---------------------------------------------------------------------------
// T1 — fixture closure + sanitization
// ---------------------------------------------------------------------------

test('T1: requests carry no product, fixture, or mechanics vocabulary', () => {
  for (const workflow of Object.values(REPRESENTATIVE_WORKFLOWS)) {
    for (const [name, path] of Object.entries(workflow.requests)) {
      const text = readFileSync(path, 'utf8');
      for (const pattern of REQUEST_FORBIDDEN_PATTERNS) {
        assert.equal(
          pattern.test(text),
          false,
          `request ${workflow.key}/${name} matches forbidden ${String(pattern)}`,
        );
      }
    }
  }
});

test('T1: every derived-filter term traces to the request or authored guidance', () => {
  // Workflow A: query terms from the request; lookback from the agent
  // tool-use `how`; canonical-URL from the workspace tool filter.
  const filtersA = derivedFiltersA();
  const taskA = readFileSync(REPRESENTATIVE_WORKFLOWS.a.requests.task, 'utf8').toLowerCase();
  for (const term of queryTerms(filtersA.query)) {
    assert.equal(taskA.includes(term), true, `query term '${term}' does not trace to the A request`);
  }
  const agentToolUse = workspaceYaml('functions/gtm/agents/social-manager/tools/signal-scan.yaml');
  const how = (agentToolUse['how'] as string[]).join('\n');
  assert.match(how, /twenty-four hour lookback/u);
  assert.equal(filtersA.lookback_hours, 24);
  const workspaceToolUse = workspaceYaml('tools/signal-scan.yaml');
  const filters = (workspaceToolUse['filters'] as string[]).join('\n');
  assert.match(filters, /require a canonical public URL for every result/u);
  assert.equal(filtersA.require_canonical_url, true);

  // Workflow B: vendor role and signature from the ticket text; limit from the
  // plan cap.
  const filtersB = derivedFiltersB();
  const taskB = readFileSync(REPRESENTATIVE_WORKFLOWS.b.requests.task, 'utf8').toLowerCase();
  assert.equal(
    taskB.includes(filtersB.vendor_role.replaceAll('-', ' ')),
    true,
    'vendor_role does not trace to the B request',
  );
  for (const term of queryTerms(filtersB.signature)) {
    assert.equal(taskB.includes(term), true, `signature term '${term}' does not trace to the B request`);
  }
  const plan = workspaceYaml('functions/ops/agents/vendor-support/plans/ticket-triage.yaml');
  const caps = plan['caps'] as Record<string, { maximum: number }>;
  assert.equal(filtersB.limit, caps['precedent-candidates']!.maximum);
});

test('T1: authored candidate content composes into a valid DreamCandidateDraft', () => {
  for (const workflow of Object.values(REPRESENTATIVE_WORKFLOWS)) {
    const authored = loadAuthoredCandidate(workflow);
    assert.equal(authored.lessonScopeKey, workflow.lessonScopeKey);
    assert.equal(authored.lessonId, workflow.lessonId);
    // A synthetic-but-consistent status snapshot: the recomputed readiness key
    // must follow from the snapshot the draft binds, exactly as the product
    // recomputes it at create time.
    const fingerprint = dreamPolicyFingerprint(DEFAULT_DREAM_POLICY);
    const readinessKey = dreamReadinessKey({
      workspaceId: WORKSPACE_ID,
      scopeKey: 'workspace',
      policyVersion: DEFAULT_DREAM_POLICY.policyVersion,
      policyFingerprint: fingerprint,
      watermarkOrdinal: 0,
      frontierOrdinal: 6,
    });
    const status: Record<string, unknown> = {
      readiness_key: readinessKey,
      scope: { key: 'workspace' },
      policy: { version: DEFAULT_DREAM_POLICY.policyVersion, fingerprint },
      watermark: { ordinal: 0 },
      frontier: { ordinal: 6 },
      evidence: { completed_runs: 5, feedback_records: 1 },
    };
    const draft = buildCandidateDraft(status, authored, {
      feedbackId: workflow.feedbackId,
      envelope: 'claude',
      sessionId: 'representative-workflows-t1',
    });
    const normalized = normalizeDreamCandidate(WORKSPACE_ID, readinessKey, draft as unknown as DreamCandidateDraft);
    assert.match(normalized.candidateId, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(
      normalized.lessonQualifiedId,
      `${workflow.functionId}/${workflow.agentId}/playbook/${workflow.lessonId}`,
    );
  }
});

test('T1: provider corpora use authored output names, .test hosts, and identity-free labels', () => {
  // Workflow A: the authored output_expectations.required names, verbatim.
  const agentToolUse = workspaceYaml('functions/gtm/agents/social-manager/tools/signal-scan.yaml');
  const requiredA = (agentToolUse['output_expectations'] as { required: string[] }).required;
  assert.deepEqual(requiredA, ['canonical_url', 'author', 'relevance_reason']);
  const corpusA = JSON.parse(readFixture('providers/sorquith-search/corpus.json')) as {
    comment: string;
    results: Record<string, unknown>[];
  };
  assert.match(corpusA.comment, /identity-free/iu);
  for (const row of corpusA.results) {
    for (const key of requiredA) assert.equal(key in row, true, `A corpus row missing '${key}'`);
    const url = row['canonical_url'];
    if (url !== null) {
      assert.equal(new URL(String(url)).hostname.endsWith('.test'), true, `non-.test host: ${String(url)}`);
    }
    const author = String(row['author']);
    assert.doesNotMatch(author, /\b[A-Z][a-z]+ [A-Z][a-z]+\b/u, `author looks like a personal name: ${author}`);
    assert.doesNotMatch(author, /@[A-Za-z0-9_]/u, `author looks like a handle: ${author}`);
  }

  // Workflow B: authored names again; vendor identities are role strings.
  const bToolUse = workspaceYaml('functions/ops/agents/vendor-support/tools/ticket-search.yaml');
  const requiredB = (bToolUse['output_expectations'] as { required: string[] }).required;
  assert.deepEqual(requiredB, ['ticket_id', 'failure_signature', 'accepted_fix']);
  const corpusB = JSON.parse(readFixture('providers/torlvesk-tickets/corpus.json')) as {
    comment: string;
    tickets: Record<string, unknown>[];
  };
  assert.match(corpusB.comment, /role strings/iu);
  for (const row of corpusB.tickets) {
    for (const key of requiredB) assert.equal(key in row, true, `B corpus row missing '${key}'`);
    assert.match(String(row['vendor_role']), /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    for (const field of ['accepted_fix', 'failure_signature']) {
      const text = String(row[field]);
      assert.doesNotMatch(text, /\b[A-Z][a-z]+ [A-Z][a-z]+\b/u, `${field} carries a name shape: ${text}`);
      assert.doesNotMatch(text, /@[A-Za-z0-9_]/u, `${field} carries a handle shape: ${text}`);
    }
  }
});

test('T1: provider executables import only the closed node builtin set', () => {
  for (const file of [
    'providers/sorquith-search/server.mjs',
    'providers/torlvesk-tickets/cli.mjs',
  ]) {
    const source = readFixture(file);
    const imports = [...source.matchAll(/from '([^']+)'/gu)].map((match) => match[1]!);
    assert.equal(imports.length > 0, true);
    for (const specifier of imports) {
      assert.equal(
        ['node:fs', 'node:path', 'node:process'].includes(specifier),
        true,
        `${file} imports '${specifier}' outside the allowlist`,
      );
    }
    for (const forbidden of ['node:http', 'node:https', 'node:net', 'node:child_process', 'node:dgram', 'node:tls']) {
      assert.equal(source.includes(forbidden), false, `${file} references ${forbidden}`);
    }
  }
});

test('T1: seed bodies carry the authored selector phrases verbatim and stay identity-free', () => {
  const seeds = loadWorkflowSeeds();
  const planA = workspaceYaml('functions/gtm/agents/social-manager/plans/opportunity-discovery.yaml');
  const planB = workspaceYaml('functions/ops/agents/vendor-support/plans/ticket-triage.yaml');
  const selectorsA = planA['brain_selectors'] as Record<string, { description: string; required?: boolean }>;
  const selectorsB = planB['brain_selectors'] as Record<string, { description: string; required?: boolean }>;
  assert.equal(selectorsA['strong-examples']!.required, true);
  assert.equal(selectorsB['past-resolutions']!.required, true);

  const requireBodyPhrase = (stableKeyPrefix: string, phrase: string, block: 'a' | 'b'): void => {
    const matching = seeds[block].filter((seed) => seed.stableKey.startsWith(stableKeyPrefix));
    assert.equal(matching.length > 0, true, `no ${block} seed starts with ${stableKeyPrefix}`);
    for (const seed of matching) {
      for (const revision of seed.revisions) {
        assert.equal(
          revision.body.includes(phrase),
          true,
          `${seed.stableKey}/${revision.fixtureVersionKey} lacks the verbatim selector phrase`,
        );
      }
    }
  };
  requireBodyPhrase('wf-a-strong-example', selectorsA['strong-examples']!.description, 'a');
  requireBodyPhrase('wf-a-positioning', selectorsA['company-positioning']!.description, 'a');
  requireBodyPhrase('wf-b-past-resolution', selectorsB['past-resolutions']!.description, 'b');
  requireBodyPhrase('wf-b-commitments', selectorsB['vendor-commitments']!.description, 'b');

  // The cross-label distractors are labeled ONLY for the other workflow's plan.
  const distractorInA = seeds.a.find((seed) => seed.stableKey === 'wf-b-labeled-distractor');
  assert.notEqual(distractorInA, undefined);
  assert.deepEqual(distractorInA!.labels, [
    { workspace: WORKSPACE_ID, function: 'ops', agent: 'vendor-support', plan: 'ticket-triage' },
  ]);
  const distractorInB = seeds.b.find((seed) => seed.stableKey === 'wf-a-labeled-distractor');
  assert.notEqual(distractorInB, undefined);
  assert.deepEqual(distractorInB!.labels, [
    { workspace: WORKSPACE_ID, function: 'gtm', agent: 'social-manager', plan: 'opportunity-discovery' },
  ]);

  // The secret canary is the only secret-class seed, and it lexically overlaps
  // the derived query so its absence is a privacy decision, not a lexical one.
  const canary = seeds.a.find((seed) => seed.stableKey === 'wf-a-secret-canary');
  assert.equal(canary!.privacy, 'secret');
  const canaryBody = canary!.revisions[0]!.body.toLowerCase();
  const overlap = queryTerms(derivedFiltersA().query).filter((term) => canaryBody.includes(term));
  assert.equal(overlap.length >= 3, true, `canary overlaps only [${overlap.join(', ')}]`);

  for (const block of ['a', 'b'] as const) {
    for (const seed of seeds[block]) {
      for (const revision of seed.revisions) {
        assert.doesNotMatch(
          revision.body.replace(/Vantmoor/gu, 'company'),
          /\b[A-Z][a-z]+ [A-Z][a-z]+\b/u,
          `${seed.stableKey} body carries a personal-name shape`,
        );
      }
    }
  }
});

test('T1: no NUL bytes anywhere in the fixture; oracles parse when present', () => {
  for (const path of filesUnder(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT)) {
    const bytes = readFileSync(path);
    assert.equal(bytes.includes(0), false, `${path} contains a NUL byte`);
  }
  const oracleDir = join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'oracle');
  if (existsSync(oracleDir)) {
    for (const path of filesUnder(oracleDir)) {
      assert.doesNotThrow(() => JSON.parse(readFileSync(path, 'utf8')), `${path} is not valid JSON`);
    }
  }
});

test('T1: the privacy lint passes over the fixture and eval directories', () => {
  const scanDirs = [REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT];
  const evalDir = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');
  if (existsSync(evalDir)) scanDirs.push(evalDir);
  const findings = lintPrivacyArtifacts({
    root: REPOSITORY_ROOT,
    scanDirs,
    tables: REPRESENTATIVE_WORKFLOW_LINT_TABLES,
  });
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
});

// ---------------------------------------------------------------------------
// T3 — no provider runtime in the product
// ---------------------------------------------------------------------------

test('T3: the product ships no representative-workflow marker and no test tree', () => {
  const markers = ['representative-workflow', 'sorquith', 'torlvesk', 'spilloak', 'wrenlatch', 'vantmoor'];
  for (const path of filesUnder(join(REPOSITORY_ROOT, 'src'))) {
    const text = readFileSync(path, 'utf8').toLowerCase();
    for (const marker of markers) {
      assert.equal(text.includes(marker), false, `${path} carries fixture marker '${marker}'`);
    }
  }
  const pkg = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8')) as {
    files: string[];
  };
  assert.equal(pkg.files.some((entry) => entry.startsWith('test')), false);
});

// ---------------------------------------------------------------------------
// T4 — provider fixtures enforce their closed surfaces
// ---------------------------------------------------------------------------

const providerEnv = Object.freeze({ PATH: process.env['PATH'] ?? '/usr/bin:/bin' });

function rawProvider(
  workflow: RepresentativeWorkflow,
  options: Readonly<{ args?: readonly string[]; input?: string }>,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [join(workflow.providerDir, workflow.providerExecutable), ...(options.args ?? [])],
    {
      encoding: 'utf8',
      env: { ...providerEnv },
      input: options.input ?? '',
      timeout: 30_000,
    },
  );
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

test('T4: sorquith-search answers the derived filters deterministically and refuses everything else', () => {
  const first = invokeProvider(REPRESENTATIVE_WORKFLOWS.a, providerEnv);
  const second = invokeProvider(REPRESENTATIVE_WORKFLOWS.a, providerEnv);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, second.stdout, 'consecutive invocations diverged');
  assert.equal(first.results.length, REPRESENTATIVE_WORKFLOWS.a.expectedProviderResults);
  for (const row of first.results) {
    assert.deepEqual(Object.keys(row).sort(), ['author', 'canonical_url', 'relevance_reason']);
  }
  // The stdio-json-rpc shape: a JSON-RPC envelope on stdout.
  const envelope = JSON.parse(first.stdout) as Record<string, unknown>;
  assert.equal(envelope['jsonrpc'], '2.0');
  assert.equal(envelope['id'], 1);

  const filters = derivedFiltersA();
  const valid = {
    jsonrpc: '2.0',
    id: 1,
    method: 'search',
    params: {
      query: filters.query,
      lookback_hours: filters.lookback_hours,
      require_canonical_url: filters.require_canonical_url,
    },
  };
  const refusals: string[] = [
    JSON.stringify({ ...valid, method: 'lookup' }),
    JSON.stringify({ ...valid, extra: true }),
    JSON.stringify({ ...valid, params: { ...valid.params, surface: 'x' } }),
    JSON.stringify({ ...valid, params: { query: filters.query, lookback_hours: 24 } }),
    JSON.stringify({ ...valid, id: 'one' }),
    JSON.stringify({ ...valid, params: { ...valid.params, lookback_hours: 0 } }),
    'not json',
    JSON.stringify({ ...valid, params: { ...valid.params, query: `x`.repeat(600) } }),
    `${JSON.stringify(valid).slice(0, -1)},"pad":"${'y'.repeat(70_000)}"}`,
  ];
  for (const input of refusals) {
    const refused = rawProvider(REPRESENTATIVE_WORKFLOWS.a, { input });
    assert.equal(refused.status, 2, `input was not refused: ${input.slice(0, 80)}`);
    assert.equal(refused.stdout, '', 'a refusal must produce no output');
  }
});

test('T4: torlvesk-tickets answers the derived filters deterministically and refuses everything else', () => {
  const first = invokeProvider(REPRESENTATIVE_WORKFLOWS.b, providerEnv);
  const second = invokeProvider(REPRESENTATIVE_WORKFLOWS.b, providerEnv);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.results.length, REPRESENTATIVE_WORKFLOWS.b.expectedProviderResults);
  assert.deepEqual(
    first.results.map((row) => row['ticket_id']),
    ['tk-2205', 'tk-2417'],
  );
  // The cli-argv shape: a bare results document, no JSON-RPC envelope.
  const document = JSON.parse(first.stdout) as Record<string, unknown>;
  assert.equal('jsonrpc' in document, false);
  assert.equal(Array.isArray(document['results']), true);

  const filters = derivedFiltersB();
  const base = ['--vendor-role', filters.vendor_role, '--signature', filters.signature];
  const refusals: readonly (readonly string[])[] = [
    [...base, '--surface', 'x'],
    [...base, '--vendor-role', filters.vendor_role],
    ['--vendor-role', filters.vendor_role],
    ['--signature', filters.signature],
    [...base, '--limit', '0'],
    [...base, '--limit', 'many'],
    ['--vendor-role', 'Bad Slug', '--signature', filters.signature],
  ];
  for (const args of refusals) {
    const refused = rawProvider(REPRESENTATIVE_WORKFLOWS.b, { args });
    assert.equal(refused.status, 2, `argv was not refused: ${args.join(' ')}`);
    assert.equal(refused.stdout, '', 'a refusal must produce no output');
  }
  // The plan cap clamps rather than refuses an over-wide limit.
  const clamped = rawProvider(REPRESENTATIVE_WORKFLOWS.b, { args: [...base, '--limit', '50'] });
  assert.equal(clamped.status, 0);

  // Structural surface difference: the stdio provider refuses bare argv, the
  // cli provider refuses empty argv even with a JSON document on stdin.
  const aWithArgv = rawProvider(REPRESENTATIVE_WORKFLOWS.a, { input: '' });
  assert.equal(aWithArgv.status, 2);
  const bWithStdin = rawProvider(REPRESENTATIVE_WORKFLOWS.b, {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'search' }),
  });
  assert.equal(bWithStdin.status, 2);
});

test('T4: both providers record the canonical semantic input projection', (t) => {
  const logPath = join(t.name.length > 0 ? process.env['TMPDIR'] ?? '/tmp' : '/tmp', `wf-provider-log-${process.pid}.jsonl`);
  const env = Object.freeze({ ...providerEnv, ROSTER_WORKFLOW_PROVIDER_LOG: logPath });
  try {
    invokeProvider(REPRESENTATIVE_WORKFLOWS.a, env);
    invokeProvider(REPRESENTATIVE_WORKFLOWS.b, env);
    const lines = readFileSync(logPath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    const filtersA = derivedFiltersA();
    assert.deepEqual(JSON.parse(lines[0]!), {
      provider: 'sorquith-search',
      shape: 'stdio-json-rpc',
      input: {
        method: 'search',
        params: {
          lookback_hours: filtersA.lookback_hours,
          query: filtersA.query,
          require_canonical_url: filtersA.require_canonical_url,
        },
      },
      result_count: REPRESENTATIVE_WORKFLOWS.a.expectedProviderResults,
    });
    const filtersB = derivedFiltersB();
    assert.deepEqual(JSON.parse(lines[1]!), {
      provider: 'torlvesk-tickets',
      shape: 'cli-argv',
      input: {
        limit: filtersB.limit,
        signature: filtersB.signature,
        vendor_role: filtersB.vendor_role,
      },
      result_count: REPRESENTATIVE_WORKFLOWS.b.expectedProviderResults,
    });
  } finally {
    spawnSync('rm', ['-f', logPath]);
  }
});
