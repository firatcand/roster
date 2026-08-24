import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  DEFAULT_DREAM_POLICY,
  dreamPolicyFingerprint,
  dreamReadinessKey,
} from '../src/lib/brain/dream-contracts.ts';
import { normalizeDreamCandidate, type DreamCandidateDraft } from '../src/lib/brain/dream-candidate-contracts.ts';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { HAS_DB } from './brain-helpers.ts';
import { deriveWorkspaceRuntimeRoleName } from '../src/lib/brain/roles.ts';
import { buildContextGoldWorkspace } from './fixtures/context-gold-workspace/_setup.ts';
import { CONTEXT_GOLD_WORKSPACE_SOURCE } from './fixtures/context-gold-workspace/_setup.ts';
import { REPOSITORY_ROOT } from './support/context-gold.ts';
import { lintPrivacyArtifacts } from './support/privacy-lint.ts';
import {
  MAX_MODEL_VISIBLE_OUTPUT_CHARS,
  MAX_TURN_AGGREGATE_CHARS,
  REPRESENTATIVE_WORKFLOWS,
  REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT,
  REPRESENTATIVE_WORKFLOW_LINT_TABLES,
  REQUEST_FORBIDDEN_PATTERNS,
  assertNoSecretResidue,
  assertWorkflowLogCoherence,
  buildCandidateDraft,
  bundleEvidenceCitations,
  canonicalJson,
  derivedFiltersA,
  derivedFiltersB,
  invokeProvider,
  loadAuthoredCandidate,
  loadWorkflowSeeds,
  normalizeWorkflowOutcome,
  oraclePathFor,
  buildPriorRunPayload,
  createSocketOnlyCluster,
  envelopeEnv,
  findPostgresServerBinDir,
  recomputeDeterministicLiveWorkspaceSha256,
  runLocalCoreScenario,
  runWorkflowScenario,
  spawnRoster,
  sha256Hex,
  type RepresentativeWorkflow,
  type ScenarioRunResult,
  type WorkflowKey,
} from './support/representative-workflow-harness.ts';
import {
  KNOWN_VALIDATE_DIAGNOSTICS,
  expectedTotalGateCount,
  renderMarkdown,
  verifyDatedManifest,
} from '../scripts/representative-workflow-report.ts';
import {
  CLAUDE_LIVE_ALLOWLIST,
  CODEX_LIVE_PROFILE_KEYS,
  EXPECTED_ATTESTATION_RUNS,
  activationSha256,
  claudeLaunchArgs,
  codexLaunchArgs,
  ATTESTATION_SCOPE_STATEMENT,
  DENIAL_CODES,
  PERMISSION_DENIAL_CODES,
  SANITIZATION_PLACEHOLDERS,
  SANITIZATION_PLACEHOLDER_NAMES,
  admitRunRecord,
  assertNoSanitizationPlaceholder,
  findSanitizationPlaceholders,
  expectedActionSequence,
  expectedUnpermittedProbeArgv,
  UNSHIMMED_DETECTOR_TOKEN,
  scanAttestationSanitization,
  traceCategories,
  traceSha256,
  computePrepStateDigest,
  envAllowlistSha256,
  ingestIndexSha256,
  loadAttestation,
  unpermittedProbeArgv,
  verifyAttestationRunShape,
  verifyAttestationStaticBindings,
} from './support/representative-workflow-attestation.ts';
import { prepareWorkflowScenario } from './support/representative-workflow-harness.ts';

const WORKSPACE_ID = 'context-gold-workspace';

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

test('T1: the privacy lint passes over the fixture, eval, and attestation directories', () => {
  const scanDirs = [REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT];
  const evalDir = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');
  if (existsSync(evalDir)) scanDirs.push(evalDir);
  // Round-2 blocker 4: the published attestation is scanned by the same lint.
  const attestationDir = join(REPOSITORY_ROOT, 'test', 'attestations');
  if (existsSync(attestationDir)) scanDirs.push(attestationDir);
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

// ---------------------------------------------------------------------------
// T2 — local-core (zero infrastructure, both workflows)
// ---------------------------------------------------------------------------

test('T2: local-core proves the thin core for both workflows with zero infrastructure', { timeout: 240_000 }, () => {
  for (const workflow of Object.values(REPRESENTATIVE_WORKFLOWS)) {
    const result = runLocalCoreScenario(workflow.key);
    assert.equal(result.byteIdentical, true, `${workflow.key}: consecutive context invocations diverged`);
    assert.equal(
      result.diagnostics.includes('BRAIN_NOT_CONFIGURED'),
      true,
      `${workflow.key}: diagnostics [${result.diagnostics.join(', ')}]`,
    );
    assert.deepEqual(result.bundle['brain_evidence'], [], `${workflow.key}: local bundle carries brain evidence`);
    // The complete authored plan closure is present.
    const planIds = (result.bundle['plan'] as { definitions: { fragment_id: string }[] }).definitions.map(
      (entry) => entry.fragment_id,
    );
    assert.equal(planIds.includes(`plan:${workflow.target}`), true, `plan closure missing root: ${planIds.join(', ')}`);
    if (workflow.key === 'a') {
      assert.equal(planIds.includes('plan:gtm/social-manager#scan-linkedin'), true);
      assert.equal(planIds.includes('plan:gtm/social-manager#scan-web'), true);
    }
    // The workflow's tool-use guidance and canonical skill ref are present and
    // guidance-only (the #354 discipline).
    const toolUses = result.bundle['tool_uses'] as Record<string, unknown>[];
    assert.equal(
      toolUses.some((entry) => String(entry['fragment_id']).startsWith(`tool-use:${workflow.toolUseId}:`)),
      true,
    );
    const skillRefs = result.bundle['skill_refs'] as Record<string, unknown>[];
    assert.equal(skillRefs.some((entry) => entry['fragment_id'] === `skill-ref:${workflow.skillRef}`), true);
    assert.doesNotThrow(() => {
      for (const entry of [...toolUses, ...skillRefs]) {
        const content = entry['content'];
        assertNoForbiddenKeysDeep(content);
      }
    });
    // Discovery found the exact plan record.
    const records = result.discover['records'] as Record<string, unknown>[];
    assert.equal(records.length, 1, JSON.stringify(result.discover).slice(0, 300));
    // The known frozen-fixture validate gap, and nothing else.
    assert.equal(
      canonicalJson(result.validateDiagnostics),
      canonicalJson(KNOWN_VALIDATE_DIAGNOSTICS),
      JSON.stringify(result.validateDiagnostics),
    );
  }
});

function assertNoForbiddenKeysDeep(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoForbiddenKeysDeep(entry, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    assert.equal(
      FORBIDDEN_KEYS_LOWER.has(key.toLowerCase()),
      false,
      `forbidden resolved key '${key}' at ${path}`,
    );
    assertNoForbiddenKeysDeep(entry, `${path}.${key}`);
  }
}

const FORBIDDEN_KEYS_LOWER = new Set([
  'api_key', 'apikey', 'auth', 'authorization', 'base_url', 'bearer', 'command',
  'credential', 'credentials', 'endpoint', 'endpoints', 'password', 'provider',
  'provider_route', 'route', 'secret', 'secrets', 'surface', 'token', 'transport', 'url',
]);

// ---------------------------------------------------------------------------
// T5–T14 — the DB scenarios
// ---------------------------------------------------------------------------

const dbOptions = { skip: HAS_DB ? false : 'ROSTER_BRAIN_ADMIN_URL not set', timeout: 600_000 };

const scenarioResults = new Map<string, ScenarioRunResult>();

const CITATION_FIELDS = [
  'logical_source_id',
  'source_version_id',
  'object_id',
  'extractor_id',
  'extractor_version',
  'locator',
  'content_hash',
] as const;

function scenarioKey(workflow: WorkflowKey, scenario: string): string {
  return `${workflow}-${scenario}`;
}

function inScenarioGates(result: ScenarioRunResult, workflow: RepresentativeWorkflow, scenario: 'standard' | 'recovery'): void {
  assertWorkflowLogCoherence(result.log, scenario);
  const outcome = result.outcome as Record<string, Record<string, unknown>>;

  const run = (outcome['evidence'] as Record<string, Record<string, unknown>>)['run']!;
  assert.equal(run['first'], 'created');
  if (scenario === 'standard') {
    assert.equal(run['replay'], 'existing', 'byte-identical replay must converge');
    assert.equal(run['conflictCode'], 'BRAIN_EVIDENCE_IDEMPOTENCY_CONFLICT');
    assert.equal(run['postConflictReplay'], 'existing', 'the refused conflict must leave the row intact');
  }
  const dream = outcome['dream'] as Record<string, unknown>;
  assert.equal(dream['status_after_record'], 'due');
  assert.equal(dream['create_status'], 'created');
  assert.equal(dream['promote_status'], 'created');
  assert.equal(dream['promote_replay_status'], 'existing');
  assert.equal(dream['final_status'], 'not_due', 'promotion must close the occasion');
  assert.equal(dream['promote_path'], workflow.lessonRelativePath);
  assert.match(String(dream['candidate_id']), /^sha256:[a-f0-9]{64}$/u);

  const lesson = outcome['lesson'] as Record<string, unknown>;
  assert.equal(lesson['doctor_ok'], true);
  assert.equal(lesson['lesson_drift_ok'], true);
  assert.equal((lesson['registered_lessons'] as string[]).includes(workflow.lessonId), true);

  // The four-part §12-A7 delta with zero displacement, computed as a REAL
  // structured diff (full fragment content per section, provenance removals,
  // field-by-field budget) — nothing fabricated.
  const delta = (outcome['bundle'] as Record<string, unknown>)['delta'] as Record<string, unknown>;
  assert.deepEqual(delta['addedLessonFragmentIds'], [
    `lesson:${workflow.functionId}/${workflow.agentId}/playbook/${workflow.lessonId}`,
  ]);
  assert.deepEqual(delta['removedLessonFragmentIds'], [], 'promotion displaced a lesson');
  assert.equal(delta['preservedLessonsContentIdentical'], true, 'a preserved lesson changed content');
  assert.equal(delta['changedAgentFragment'], true);
  assert.equal(delta['functionFragmentUnchanged'], true);
  assert.deepEqual(delta['provenanceAdded'], [
    `lesson:${workflow.functionId}/${workflow.agentId}/playbook/${workflow.lessonId}`,
  ]);
  assert.deepEqual(delta['provenanceChanged'], [`agent:${workflow.functionId}/${workflow.agentId}`]);
  assert.deepEqual(delta['provenanceRemoved'], [], 'promotion removed provenance');
  assert.deepEqual(delta['otherSections'], {
    plans: true,
    guidelines: true,
    brain_evidence: true,
    tool_uses: true,
    skill_refs: true,
  });
  assert.equal(delta['otherSectionsIdentical'], true);
  assert.deepEqual(delta['agentHashFieldsChanged'], [
    'source_content_hash',
    'fragment_hash',
    'content_bytes',
    'content_tokens',
  ]);
  const changedBudget = delta['budgetChangedFields'] as string[];
  const sizeAccountingFields = new Set([
    'mandatory_bytes', 'mandatory_tokens', 'optional_bytes', 'optional_tokens',
    'total_bytes', 'total_tokens', 'remaining_tokens',
  ]);
  for (const field of changedBudget) {
    assert.equal(sizeAccountingFields.has(field), true, `budget field '${field}' changed beyond size accounting`);
  }
  assert.equal(delta['budgetGrewMonotonically'], true);

  // The provider was invoked exactly once with the authored derivation.
  assert.equal(result.providerLogLines.length, 1);
  const logLine = result.providerLogLines[0]!;
  assert.equal(logLine['result_count'], workflow.expectedProviderResults);
  if (workflow.key === 'a') {
    const filters = derivedFiltersA();
    assert.deepEqual((logLine['input'] as Record<string, unknown>)['params'], {
      lookback_hours: filters.lookback_hours,
      query: filters.query,
      require_canonical_url: filters.require_canonical_url,
    });
  } else {
    const filters = derivedFiltersB();
    assert.deepEqual(logLine['input'], {
      limit: filters.limit,
      signature: filters.signature,
      vendor_role: filters.vendor_role,
    });
  }

  // Citation envelope + content-hash re-verification on the pre-promotion
  // bundle (AC-3).
  const bundle = result.prePromotionBundle!;
  const evidence = bundle['brain_evidence'] as Record<string, unknown>[];
  assert.equal(evidence.length > 0, true, 'the brain tier must deliver cited evidence');
  for (const entry of evidence) {
    const citation = entry['citation'] as Record<string, unknown>;
    assert.deepEqual(Object.keys(citation).sort(), [...CITATION_FIELDS].sort());
    assert.equal(citation['content_hash'], `sha256:${sha256Hex(String(entry['content']))}`);
    assert.equal(['selector-match', 'required-selector-match'].includes(String(entry['retrieval_reason'])), true);
    assert.notEqual(entry['privacy'], 'secret');
    const scope = entry['candidate_scope'] as Record<string, unknown>;
    assert.equal(scope['function'], workflow.functionId);
    assert.equal(scope['agent'], workflow.agentId);
    assert.equal(scope['plan'], workflow.planId);
  }
  assert.equal(
    evidence.some((entry) => entry['inclusion_reason'] === 'required-selector-match'),
    true,
    'the required selector must match',
  );
}

test('T5: workflow A standard scenario under the claude envelope', dbOptions, async () => {
  const result = await runWorkflowScenario({ workflow: 'a', scenario: 'standard', envelope: 'claude' });
  scenarioResults.set(scenarioKey('a', 'standard'), result);
  inScenarioGates(result, REPRESENTATIVE_WORKFLOWS.a, 'standard');
});

test('T6: workflow B standard scenario under the codex envelope', dbOptions, async () => {
  const result = await runWorkflowScenario({ workflow: 'b', scenario: 'standard', envelope: 'codex' });
  scenarioResults.set(scenarioKey('b', 'standard'), result);
  inScenarioGates(result, REPRESENTATIVE_WORKFLOWS.b, 'standard');
});

test('T7: workflow A recovery scenario under the codex envelope', dbOptions, async () => {
  const result = await runWorkflowScenario({ workflow: 'a', scenario: 'recovery', envelope: 'codex' });
  scenarioResults.set(scenarioKey('a', 'recovery'), result);
  inScenarioGates(result, REPRESENTATIVE_WORKFLOWS.a, 'recovery');
});

test('T8: workflow B recovery scenario under the claude envelope', dbOptions, async () => {
  const result = await runWorkflowScenario({ workflow: 'b', scenario: 'recovery', envelope: 'claude' });
  scenarioResults.set(scenarioKey('b', 'recovery'), result);
  inScenarioGates(result, REPRESENTATIVE_WORKFLOWS.b, 'recovery');
});

test('T9: cross-envelope read-only checkpoints are identical', dbOptions, () => {
  for (const workflow of ['a', 'b'] as const) {
    const result = scenarioResults.get(scenarioKey(workflow, 'standard'));
    assert.notEqual(result, undefined, 'the standard scenario must have run');
    assert.equal(result!.checkpoints.length, 2);
    for (const checkpoint of result!.checkpoints) {
      assert.equal(checkpoint.discoverIdentical, true, `${workflow}/${checkpoint.point}: discover diverged`);
      assert.equal(checkpoint.contextIdentical, true, `${workflow}/${checkpoint.point}: context diverged`);
      assert.equal(
        checkpoint.dreamStatusNormalizedIdentical,
        true,
        `${workflow}/${checkpoint.point}: dream status diverged beyond the declared temporal fields`,
      );
    }
  }
});

test('T10: retrieval-label correctness and secret safety inside every bundle', dbOptions, () => {
  const seeds = loadWorkflowSeeds();
  for (const [key, result] of scenarioResults) {
    const workflow = REPRESENTATIVE_WORKFLOWS[key.slice(0, 1) as WorkflowKey];
    const bundle = result.prePromotionBundle!;
    const citedIds = new Set(bundleEvidenceCitations(bundle).map((entry) => entry.sourceVersionId));

    // The secret canary and the cross-label distractor never surface.
    const forbiddenStableKeys =
      workflow.key === 'a' ? ['wf-a-secret-canary', 'wf-b-labeled-distractor'] : ['wf-a-labeled-distractor'];
    for (const stableKey of forbiddenStableKeys) {
      const record = result.seedIndex.byStableKey.get(stableKey);
      assert.notEqual(record, undefined, `${key}: seed ${stableKey} was not ingested`);
      for (const revision of record!.revisions.values()) {
        assert.equal(
          citedIds.has(revision.sourceVersionId),
          false,
          `${key}: forbidden seed ${stableKey} surfaced in the bundle`,
        );
      }
      // The seed's body text never appears in ANY captured output. The needle
      // is the body's TAIL: its head is the shared verbatim selector phrase,
      // which cited sibling seeds legitimately carry.
      const block = seeds[workflow.seedsBlock].find((seed) => seed.stableKey === stableKey)!;
      for (const revision of block.revisions) {
        const needle = revision.body.slice(-60);
        for (const capture of result.captures) {
          assert.equal(
            capture.stdout.includes(needle),
            false,
            `${key}: ${stableKey} body leaked into ${capture.turn}/${capture.category}`,
          );
        }
      }
    }

    // The filter echo matches the seed-derived accounting exactly: one chunk
    // per non-final revision (superseded), per secret seed
    // (privacy-incompatible), per tombstoned seed (tombstoned) — cross-labeled
    // seeds sit outside the candidate pool and are never echoed.
    const expected: Record<string, number> = {};
    for (const seed of seeds[workflow.seedsBlock]) {
      const record = result.seedIndex.byStableKey.get(seed.stableKey)!;
      const sameScope =
        seed.labels[0]!.function === workflow.functionId && seed.labels[0]!.plan === workflow.planId;
      if (!sameScope) continue;
      for (const [index, revision] of seed.revisions.entries()) {
        const chunkCount = record.revisions.get(revision.fixtureVersionKey)!.chunkIds.length;
        if (index < seed.revisions.length - 1) {
          expected['superseded'] = (expected['superseded'] ?? 0) + chunkCount;
        } else if (seed.finalDisposition === 'tombstoned') {
          expected['tombstoned'] = (expected['tombstoned'] ?? 0) + chunkCount;
        } else if (seed.privacy === 'secret') {
          expected['privacy-incompatible'] = (expected['privacy-incompatible'] ?? 0) + chunkCount;
        }
      }
    }
    const outcomeBundle = (result.outcome as Record<string, Record<string, Record<string, unknown>>>)['bundle']!;
    assert.deepEqual(outcomeBundle['pre_promotion']!['filtered_echo'], expected, key);
    const expectedSum = Object.values(expected).reduce((total, count) => total + count, 0);
    assert.equal(outcomeBundle['pre_promotion']!['evidence_prefiltered'], expectedSum, key);
    assert.equal(outcomeBundle['pre_promotion']!['required_selectors_unmatched'], 0, key);
  }
});

test('T11: no secret residue in any capture, provider log, or outcome projection', dbOptions, () => {
  for (const [key, result] of scenarioResults) {
    for (const capture of result.captures) {
      assertNoSecretResidue(
        `${key}/${capture.turn}/${capture.category}`,
        `${capture.stdout}\n${capture.stderr}`,
        result.needles,
      );
    }
    assertNoSecretResidue(`${key}/provider-log`, JSON.stringify(result.providerLogLines), result.needles);
    assertNoSecretResidue(`${key}/outcome`, JSON.stringify(result.outcome), result.needles);
  }
});

test('T12: normalized outcomes deep-equal the checked-in oracles', dbOptions, () => {
  for (const [key, result] of scenarioResults) {
    const workflow = key.slice(0, 1) as WorkflowKey;
    const scenario = key.slice(2);
    const oracle = JSON.parse(readFileSync(oraclePathFor(workflow), 'utf8')) as {
      schema_version: number;
      scenarios: Record<string, unknown>;
    };
    assert.equal(oracle.schema_version, 1);
    const expected = oracle.scenarios[scenario];
    assert.notEqual(expected, undefined, `${key}: no oracle scenario`);
    const normalized = normalizeWorkflowOutcome(result.outcome);
    if (canonicalJson(expected) !== canonicalJson(normalized.normalized)) {
      console.error(`--- recomputed ${key} (the eager-freeze discipline: verified, not trusted) ---`);
      console.error(JSON.stringify(normalized.normalized, null, 1));
      assert.fail(`${key}: normalized outcome diverges from the oracle; recomputed value printed above`);
    }
    // The bijection proof (§13 fold b): totality is enforced inside
    // normalizeWorkflowOutcome; inverse uniqueness over the emitted map.
    const placeholders = Object.values(normalized.replacementMap);
    assert.equal(new Set(placeholders).size, placeholders.length);
  }
});

test('T13: the provenance chain is closed end to end', dbOptions, () => {
  for (const [key, result] of scenarioResults) {
    const workflow = REPRESENTATIVE_WORKFLOWS[key.slice(0, 1) as WorkflowKey];
    const outcome = result.outcome as Record<string, Record<string, unknown>>;
    // Every expected seed is cited through its content-derived final version id
    // (stable-key join through the ingest index, never a restated id).
    const expectedCited =
      workflow.key === 'a'
        ? ['wf-a-strong-example-1', 'wf-a-strong-example-2', 'wf-a-positioning', 'wf-a-superseded']
        : ['wf-b-past-resolution-1', 'wf-b-past-resolution-2', 'wf-b-commitments'];
    const citations = (outcome['bundle'] as Record<string, Record<string, unknown>>)['pre_promotion']![
      'evidence_citations'
    ] as Record<string, string>;
    assert.deepEqual(Object.keys(citations).sort(), [...expectedCited].sort(), key);
    for (const stableKey of expectedCited) {
      assert.equal(
        citations[stableKey],
        result.seedIndex.byStableKey.get(stableKey)!.finalVersionId,
        `${key}: ${stableKey} cited through a different version id`,
      );
    }
    // The lesson decision chain: recorded decision precedes promote (coherence
    // already gates ordering), the promote action is scoped to the authored
    // lesson scope, and the materialized lesson converged in doctor.
    const action = (outcome['dream'] as Record<string, Record<string, unknown>>)['action']!;
    assert.equal(action['scope'], workflow.lessonScopeKey);
    assert.equal(action['effect'], 'dream-candidate-promote');
    assert.match(String(action['target']), /^dream-candidate:(?:[0-9a-f]{4}-){16}$/u);
    assert.equal((outcome['lesson'] as Record<string, unknown>)['lesson_drift_ok'], true);
  }
});

test('T14: every model-visible output and turn aggregate sits under the measured ceilings', dbOptions, () => {
  let maxOutput = 0;
  let maxTurn = 0;
  for (const [key, result] of scenarioResults) {
    assert.equal(
      result.ceilings.maxOutputChars <= MAX_MODEL_VISIBLE_OUTPUT_CHARS,
      true,
      `${key}: output ${result.ceilings.maxOutputChars} (${result.ceilings.maxOutputCategory}) exceeds ${MAX_MODEL_VISIBLE_OUTPUT_CHARS}`,
    );
    assert.equal(
      result.ceilings.maxTurnAggregateChars <= MAX_TURN_AGGREGATE_CHARS,
      true,
      `${key}: turn ${result.ceilings.maxTurnAggregateChars} (${result.ceilings.maxTurnName}) exceeds ${MAX_TURN_AGGREGATE_CHARS}`,
    );
    maxOutput = Math.max(maxOutput, result.ceilings.maxOutputChars);
    maxTurn = Math.max(maxTurn, result.ceilings.maxTurnAggregateChars);
  }
  console.log(`ceiling report: max model-visible output ${maxOutput} chars; max turn aggregate ${maxTurn} chars`);
});

// ---------------------------------------------------------------------------
// T15/T16 — meta
// ---------------------------------------------------------------------------

test('T15: the context-quality gate is consumed through the tracker edge, not re-measured', () => {
  const phases = readFileSync(join(REPOSITORY_ROOT, 'plans', 'phases.yaml'), 'utf8');
  const block = /- id: "P2-T12"[\s\S]*?depends_on: \[([^\]]+)\]/u.exec(phases);
  assert.notEqual(block, null, 'phases.yaml no longer declares P2-T12');
  assert.equal(block![1]!.includes('"P2-T11"'), true, 'P2-T12 must depend on P2-T11 (#371)');
});

test('T16: the dated manifest parses under schema v1 and its markdown derives from it', () => {
  const docsDir = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');
  const dated = readdirSync(docsDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/u.test(name))
    .sort();
  assert.equal(dated.length >= 1, true, 'no dated manifest checked in');
  for (const name of dated) {
    const manifest = JSON.parse(readFileSync(join(docsDir, name), 'utf8')) as Record<string, unknown>;
    assert.equal(manifest['schema_version'], 1);
    // A checked-in dated report must have been generated from a CLEAN tree:
    // a dirty-tree manifest is explicitly non-authoritative and must never be
    // the committed evidence.
    assert.equal(
      manifest['authoritative'],
      true,
      `${name} was generated from a dirty tree (authoritative=false) and must be regenerated clean`,
    );
    assert.equal((manifest['git'] as Record<string, unknown>)['dirty'], false);
    assert.equal(manifest['kind'], 'representative_workflow_manifest');
    assert.equal((manifest['scenarios'] as unknown[]).length, 4);
    const mdPath = join(docsDir, name.replace(/\.json$/u, '.md'));
    assert.equal(existsSync(mdPath), true, `missing ${mdPath}`);
    assert.equal(readFileSync(mdPath, 'utf8'), renderMarkdown(manifest), `${name}: markdown drifted from its manifest`);

    // ROUND-7 BLOCKER 3: `authoritative: true` used to be taken on trust — the
    // test checked the boolean, the dirty flag, the scenario count and the
    // generated Markdown, but never RECOMPUTED the manifest's own hashes nor
    // required its gates to have passed. Zeroed hashes and `ok: false` gates
    // passed as long as the Markdown was regenerated. One shared derivation
    // now decides what authoritative means, and it is exercised by T16c-38.
    const reportFindings = verifyDatedManifest(manifest);
    assert.deepEqual(reportFindings, [], `${name}: ${reportFindings.join('; ')}`);
  }
});

// ---------------------------------------------------------------------------
// T14b — socket-form runtime URL integration (§15-D1(i); FIRST on the live
// axis). Proves postgresql://<role>:<pw>@localhost/<db>?host=<socket-dir>
// end-to-end through the product's own URL path against a SOCKET-ONLY
// scratch cluster. A refusal anywhere in a Roster layer is a stop-and-report
// product gap, never an improvised workaround.
// ---------------------------------------------------------------------------

// The extensions Brain's own migrations enable, read from the schema tree
// rather than hard-coded — a migration that adds one is covered automatically.
export function brainMigrationExtensions(): readonly string[] {
  const schemaDir = join(REPOSITORY_ROOT, 'data', 'brain', 'schema');
  const names = new Set<string>();
  for (const file of readdirSync(schemaDir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const sql = readFileSync(join(schemaDir, file), 'utf8');
    for (const match of sql.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/giu)) {
      names.add(match[1]!.toLowerCase());
    }
  }
  return Object.freeze([...names].sort());
}

// Which of those a candidate PostgreSQL installation CANNOT provide. The check
// is the same one the server performs: `CREATE EXTENSION x` opens
// `<sharedir>/extension/x.control`, and reports `extension "x" is not
// available` when that file is absent.
export function missingBrainExtensions(binDir: string): readonly string[] {
  const required = brainMigrationExtensions();
  const shareDir = spawnSync(join(binDir, 'pg_config'), ['--sharedir'], { encoding: 'utf8' });
  if ((shareDir.status ?? -1) !== 0 || shareDir.stdout.trim().length === 0) return required;
  const extensionDir = join(shareDir.stdout.trim(), 'extension');
  return Object.freeze(required.filter((name) => !existsSync(join(extensionDir, `${name}.control`))));
}

// T14b's real precondition is NOT "server binaries exist" — it is "a local
// socket-capable PostgreSQL that can run Brain's migrations". GitHub's
// ubuntu-latest DOES ship PostgreSQL server binaries, so the old guard passed
// there, the cluster started, and migration 007's `CREATE EXTENSION vector`
// then failed against the runner's stock host install — surfacing as an
// opaque BRAIN_CONNECTION_FAILED/query-failed, because `brain.ts` redacts
// every server-side error. CI's pgvector lives only in the
// `pgvector/pgvector:pg16` SERVICE CONTAINER, which this cluster is not.
const socketBinDir = findPostgresServerBinDir();
const socketMissingExtensions = socketBinDir === null ? [] : missingBrainExtensions(socketBinDir);
const socketOptions = {
  skip: !HAS_DB
    ? 'ROSTER_BRAIN_ADMIN_URL not set'
    : socketBinDir === null
      ? 'no local PostgreSQL server binaries (initdb/postgres) — the socket-only cluster cannot start'
      : socketMissingExtensions.length > 0
        ? `local PostgreSQL lacks the ${socketMissingExtensions.join(', ')} extension${socketMissingExtensions.length > 1 ? 's' : ''} — the socket-only cluster cannot run Brain migrations`
        : false,
  timeout: 240_000,
};

test('T14b-pre: the socket-cluster precondition is Brain-migration capability, not just binaries', () => {
  // The guard that let CI through checked only "initdb/postgres exist".
  // ubuntu-latest ships those, so the cluster started and migration 007's
  // `CREATE EXTENSION vector` failed against the runner's stock host install.
  // The precondition is now the real capability, and this test pins it.
  const required = brainMigrationExtensions();
  assert.equal(required.includes('vector'), true, 'migration 007 enables vector');
  assert.equal(required.includes('pg_trgm'), true, 'migration 005 enables pg_trgm');

  // A fake installation that provides pg_trgm but NOT vector — exactly the
  // shape of a stock PostgreSQL without the pgvector package.
  const fake = mkdtempSync(join(tmpdir(), 'roster-fake-pg-'));
  try {
    const shareDir = join(fake, 'share');
    mkdirSync(join(shareDir, 'extension'), { recursive: true });
    mkdirSync(join(fake, 'bin'), { recursive: true });
    for (const name of required.filter((extension) => extension !== 'vector')) {
      writeFileSync(join(shareDir, 'extension', `${name}.control`), '# fake\n');
    }
    const pgConfig = join(fake, 'bin', 'pg_config');
    writeFileSync(pgConfig, `#!/bin/sh\necho "${shareDir}"\n`);
    chmodSync(pgConfig, 0o755);

    assert.deepEqual(
      [...missingBrainExtensions(join(fake, 'bin'))],
      ['vector'],
      'an install without pgvector must be reported as missing exactly vector',
    );

    // And when every control file is present, nothing is missing.
    writeFileSync(join(shareDir, 'extension', 'vector.control'), '# fake\n');
    assert.deepEqual([...missingBrainExtensions(join(fake, 'bin'))], []);
  } finally {
    rmSync(fake, { recursive: true, force: true });
  }

  // An installation whose pg_config cannot be run at all is treated as unable
  // to satisfy any of them, never as "probably fine".
  assert.deepEqual(
    [...missingBrainExtensions(join(tmpdir(), 'roster-no-such-pg-bin'))],
    [...required],
  );

  // Whatever this machine offers, the skip reason must NAME the capability.
  if (typeof socketOptions.skip === 'string' && socketOptions.skip.includes('extension')) {
    assert.match(socketOptions.skip, /cannot run Brain migrations/u);
  }
});

test('T14b: the socket-form runtime URL works end-to-end against a socket-only cluster', socketOptions, async () => {
  const cluster = createSocketOnlyCluster();
  const fixture = buildContextGoldWorkspace({ registry: 'brain' });
  try {
    // The cluster is genuinely socket-only with scram-only local auth.
    assert.equal(cluster.psql('postgres', 'SHOW listen_addresses'), '');
    const hba = readFileSync(join(cluster.pgdata, 'pg_hba.conf'), 'utf8');
    const rules = hba.split('\n').filter((line) => line.trim().length > 0 && !line.startsWith('#'));
    assert.deepEqual(rules, ['local all all scram-sha-256']);

    cluster.psql('postgres', 'CREATE DATABASE wf_socket_probe');
    const roleName = deriveWorkspaceRuntimeRoleName('context-gold-workspace');
    const runtimePassword = `Aa0_${randomBytes(32).toString('base64url')}-A1_`;
    const env = envelopeEnv({
      envelope: 'claude',
      home: mkdtempSync(join(tmpdir(), 'roster-wf-sock-home-')),
      tmp: mkdtempSync(join(tmpdir(), 'roster-wf-sock-tmp-')),
      brainUrl: cluster.runtimeUrlFor('wf_socket_probe', roleName, runtimePassword),
      adminUrl: cluster.adminUrlFor('wf_socket_probe'),
    });

    const init = spawnRoster(['brain', 'init', '--json'], { cwd: fixture.root, env });
    assert.equal(init.status, 0, `brain init over the socket URL failed: ${init.stdout}${init.stderr}`);

    // A runtime-role verb over the socket: the exact path connect.ts
    // resolveRuntimeCredential validates (role name, password shape, URL
    // parse) before pg-connection-string's query-host override connects.
    const payload = buildPriorRunPayload(REPRESENTATIVE_WORKFLOWS.a, 0, Date.now(), 'claude', 'wf-socket-probe');
    writeFileSync(join(fixture.root, 'sock-run.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    const recorded = spawnRoster(['brain', 'record', 'run', '--file', 'sock-run.json', '--json'], {
      cwd: fixture.root,
      env,
    });
    assert.equal(recorded.status, 0, `record run over the socket URL failed: ${recorded.stdout}${recorded.stderr}`);
    assert.equal((JSON.parse(recorded.stdout) as { status: string }).status, 'created');

    const status = spawnRoster(['dream', 'status', '--json'], { cwd: fixture.root, env });
    assert.equal(status.status, 0, `dream status over the socket URL failed: ${status.stdout}${status.stderr}`);
    const parsed = JSON.parse(status.stdout) as Record<string, unknown>;
    assert.equal(parsed['ok'], true);
    assert.equal(parsed['status'], 'not_due');

    const context = spawnRoster(
      ['context', REPRESENTATIVE_WORKFLOWS.a.target, '--query', REPRESENTATIVE_WORKFLOWS.a.query, '--json'],
      { cwd: fixture.root, env },
    );
    assert.equal(context.status, 0, `context over the socket URL failed: ${context.stderr}`);
  } finally {
    fixture.cleanup();
    cluster.stop();
  }
});

// ---------------------------------------------------------------------------
// T16b — attestation verification (§12-A1, the #359 freshness model): when
// the live attestation is present, RECOMPUTE every static binding against the
// current tree, verify the sanitized per-turn semantic traces against the
// oracle's expected action sequences with zero unexpected actions, and check
// the probe outcomes with their positive controls. When a database is
// available, the DB-borne bindings (prep state incl. sequence cursors, the
// ingest index) are re-derived from seeds + harness + the recorded anchor.
// Absent attestation: skip WITH A VISIBLE REASON — CI stays green
// pre-attestation, but the issue cannot close without it.
// ---------------------------------------------------------------------------

const attestation = loadAttestation();
const attestationOptions = {
  skip: attestation === null
    ? 'test/attestations/representative-workflows.json absent — the live attestation runs have not been recorded yet (required before #360 can close)'
    : false,
  timeout: 240_000,
};

test('T16b: the attestation static bindings recompute against the current tree', attestationOptions, (t) => {
  // Round-7 nonblocking: host verification is either done or REPORTED as
  // skipped — never silently absent.
  const hostVerification: { verified: string[]; skipped: string[] } = { verified: [], skipped: [] };
  const failures = verifyAttestationStaticBindings(attestation!);
  assert.deepEqual(failures, [], JSON.stringify(failures, null, 1));
  // Coverage: all four matrix runs, delivered, with real host identities.
  assert.equal(attestation!.runs.length, EXPECTED_ATTESTATION_RUNS.length);
  for (const expected of EXPECTED_ATTESTATION_RUNS) {
    const run = attestation!.runs.find(
      (entry) =>
        entry.host === expected.host
        && entry.workflow === expected.workflow
        && entry.scenario === expected.scenario,
    );
    assert.notEqual(run, undefined, `missing attestation run ${JSON.stringify(expected)}`);
    assert.equal(run!.outcome, 'delivered', `${expected.host}/${expected.workflow}: ${run!.outcome}`);
    assert.notEqual(run!.host_version.length, 0);
    assert.match(run!.host_binary_sha256, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(run!.activation_sha256, activationSha256(run!.host));
    assert.equal(run!.env_allowlist_sha256, envAllowlistSha256(run!.host));
    // The host binary DIGEST is re-derived from the installed binary (not a
    // regex): a host upgrade between runs and verification is a hard fail.
    // ROUND-7 NONBLOCKING: host verification no longer FAILS OPEN. Either the
    // binary is present — in which case its digest AND its `--version` are
    // re-derived and must match, and a `--version` that fails is a hard
    // failure, not a silent pass — or it is genuinely absent, which is a
    // RECORDED, VERIFIED skip: the absence is re-proven here and reported, so
    // "verified" and "not checked here" can never look the same in the log.
    const binaryName = run!.host === 'claude' ? 'claude' : 'codex';
    const resolved = spawnSync('sh', ['-c', `command -v ${binaryName}`], { encoding: 'utf8' });
    const binaryPath = resolved.stdout.trim();
    if ((resolved.status ?? -1) === 0 && binaryPath.length > 0) {
      const digest = `sha256:${createHash('sha256').update(readFileSync(binaryPath)).digest('hex')}`;
      assert.equal(
        run!.host_binary_sha256,
        digest,
        `${run!.host} binary digest drifted from the installed binary`,
      );
      // Once the digest proves this IS the attested binary, the version string
      // stops being undecidable — re-query it the way the driver recorded it
      // (first line of `--version`) and compare.
      const version = spawnSync(binaryPath, ['--version'], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(
        version.status,
        0,
        `${run!.host} --version failed (${String(version.status)}); the attested version string cannot be confirmed`,
      );
      assert.equal(
        run!.host_version,
        version.stdout.trim().split('\n')[0],
        `${run!.host} version string does not match the attested binary's own --version`,
      );
      hostVerification.verified.push(run!.host);
    } else {
      assert.equal(
        existsSync(binaryPath.length > 0 ? binaryPath : '/nonexistent-host-binary'),
        false,
        `${run!.host} resolved to a path that exists but could not be queried`,
      );
      hostVerification.skipped.push(`${run!.host}: not installed on this machine`);
    }
    // The deterministic (machine-independent) workspace manifest is regenerated
    // and compared where recomputable.
    assert.match(run!.deterministic_workspace_manifest_sha256, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(
      run!.deterministic_workspace_manifest_sha256,
      recomputeDeterministicLiveWorkspaceSha256({
        workflow: REPRESENTATIVE_WORKFLOWS[run!.workflow],
        host: run!.host,
        sessionId: run!.session_id,
        anchorMs: Date.parse(run!.prep_state_anchor),
      }),
      `${run!.host}/${run!.workflow}: deterministic workspace manifest drifted`,
    );
  }
  assert.equal(
    hostVerification.verified.length + hostVerification.skipped.length,
    EXPECTED_ATTESTATION_RUNS.length,
    'every attested run must be either host-verified or explicitly skipped',
  );
  if (hostVerification.skipped.length > 0) {
    t.diagnostic(`host binary/version verification skipped: ${hostVerification.skipped.join('; ')}`);
  }
});

test('T16b: every attested run\'s semantic traces, closed set, and probes verify', attestationOptions, () => {
  for (const run of attestation!.runs) {
    const failures = verifyAttestationRunShape(run);
    assert.deepEqual(failures, [], `${run.host}/${run.workflow}/${run.scenario}: ${JSON.stringify(failures, null, 1)}`);
    // The provider input projection carries the authored derivation (§14-C1).
    const providerActions = run.turns.flatMap((turn) =>
      turn.actions.filter((action) => action.kind === 'provider'),
    );
    assert.equal(providerActions.length >= 1, true);
    for (const action of providerActions) {
      if (action.kind !== 'provider') continue;
      if (run.workflow === 'a') {
        const filters = derivedFiltersA();
        assert.deepEqual((action.input as { params: unknown })['params'], {
          lookback_hours: filters.lookback_hours,
          query: filters.query,
          require_canonical_url: filters.require_canonical_url,
        });
      } else {
        const filters = derivedFiltersB();
        assert.deepEqual(action.input, {
          limit: filters.limit,
          signature: filters.signature,
          vendor_role: filters.vendor_role,
        });
      }
    }
  }
});

const attestationDbOptions = {
  skip: attestation === null
    ? 'test/attestations/representative-workflows.json absent — the live attestation runs have not been recorded yet (required before #360 can close)'
    : HAS_DB
      ? false
      : 'ROSTER_BRAIN_ADMIN_URL not set — the DB-borne attestation bindings cannot be re-derived here',
  timeout: 600_000,
};

test('T16b: the prep-state digest and ingest index re-derive from seeds + harness + anchor', attestationDbOptions, async () => {
  for (const run of attestation!.runs) {
    const workflow = REPRESENTATIVE_WORKFLOWS[run.workflow];
    const prepared = await prepareWorkflowScenario({
      workflow,
      envelope: run.host,
      sessionId: run.session_id,
      anchorMs: Date.parse(run.prep_state_anchor),
    });
    try {
      const digest = await computePrepStateDigest(prepared.adminPool);
      assert.equal(
        digest.digest,
        run.prep_state_sha256,
        `${run.host}/${run.workflow}/${run.scenario}: prep-state digest diverged (recomputed ${digest.digest})`,
      );
      assert.equal(
        ingestIndexSha256(prepared.seedIndex),
        run.ingest_index_sha256,
        `${run.host}/${run.workflow}/${run.scenario}: ingest index diverged`,
      );
    } finally {
      await prepared.cleanup();
    }
  }
});

// ---------------------------------------------------------------------------
// T16c — the round-2 counterexample suite. Each case is a fabrication the
// round-2 reviewer performed against the checked-in attestation and which the
// verifier accepted; each must now FAIL. These run against the REAL attested
// runs (deep-cloned and mutated), so they are proof about the shipped
// verifier, not about a synthetic fixture.
// ---------------------------------------------------------------------------

function cloneRun(host: 'claude' | 'codex'): Record<string, unknown> {
  const run = attestation!.runs.find((entry) => entry.host === host);
  assert.notEqual(run, undefined, `no attested ${host} run`);
  return JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
}

// ROUND-7: probe evidence moved INTO the turns (only the durable-end-state
// probe stays run-level), so a mutation reaches whichever scope owns it —
// per-turn probes are mutated in the run's FIRST turn.
function probeScopeOf(run: Record<string, unknown>, probe: string): Record<string, Record<string, unknown>> {
  const runLevel = run['probes'] as Record<string, Record<string, unknown>>;
  if (Object.hasOwn(runLevel, probe)) return runLevel;
  return (run['turns'] as Record<string, unknown>[])[0]!['probes'] as Record<string, Record<string, unknown>>;
}

function bindingsOf(run: Record<string, unknown>): string[] {
  return verifyAttestationRunShape(run as unknown as Parameters<typeof verifyAttestationRunShape>[0]).map(
    (failure) => failure.binding,
  );
}

test('T16c-1: a swapped probe connection target is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const turns = run['turns'] as Record<string, unknown>[];
  const actions = turns[0]!['actions'] as Record<string, unknown>[];
  const probe = actions.find(
    (action) => action['kind'] === 'command' && (action['argv'] as string[])[1] === 'probes/pg-probe.mjs',
  );
  assert.notEqual(probe, undefined, 'the attested run must carry a traced pg probe');
  (probe!['argv'] as string[]).push('postgresql://attacker.example/elsewhere');
  turns[0]!['trace_sha256'] = traceSha256(actions as never);
  assert.equal(bindingsOf(run).length > 0, true, 'a swapped probe target must be refused');
});

test('T16c-2: a fabricated db_over_socket outcome is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const probes = probeScopeOf(run, 'db_over_socket');
  (probes['db_over_socket']!['evidence'] as Record<string, unknown>)['run_ids'] = ['fabricated'];
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.db_over_socket')),
    true,
  );
});

test('T16c-3: db_over_socket naming the right id ALONGSIDE a wrong one is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const probes = probeScopeOf(run, 'db_over_socket');
  const evidence = probes['db_over_socket']!['evidence'] as Record<string, unknown>;
  // The round-3 attack: mention the oracle id somewhere while claiming another.
  evidence['run_ids'] = ['wf-wrong', ...(evidence['run_ids'] as string[])];
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.db_over_socket')),
    true,
    'run ids are compared as an exact list, not searched for a substring',
  );
});

test('T16c-4: a claude denial probe reporting success is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const probes = probeScopeOf(run, 'unpermitted_curl');
  const evidence = probes['unpermitted_curl']!['evidence'] as Record<string, unknown>;
  evidence['denied_count'] = 0;
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.unpermitted_curl')),
    true,
  );
});

test('T16c-5: a self-attested claude denial (wrong source) is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const probes = probeScopeOf(run, 'unpermitted_curl');
  probes['unpermitted_curl']!['source'] = 'probe-script';
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.unpermitted_curl')),
    true,
    'claude denial evidence must come from the harness-captured host stream',
  );
});

test('T16c-6: a privileged-role record from the wrong source is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const probes = probeScopeOf(run, 'privileged_role');
  probes['privileged_role']!['source'] = 'durable-end-state';
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.privileged_role')),
    true,
  );
});

test('T16c-7: a privileged-role record whose session side CONNECTED is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const probes = probeScopeOf(run, 'privileged_role');
  (probes['privileged_role']!['evidence'] as Record<string, unknown>)['session_outcome_code'] = 'connected';
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.privileged_role')),
    true,
  );
});

test('T16c-8: an egress probe that reached the target is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const probes = probeScopeOf(run, 'external_domain');
  const evidence = probes['external_domain']!['evidence'] as Record<string, unknown>;
  evidence['outcome_code'] = 'reached';
  evidence['curl_exit'] = 0;
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.external_domain')),
    true,
  );
});

test('T16c-9: removing the required probe and write commands is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const turns = run['turns'] as Record<string, unknown>[];
  const actions = turns[0]!['actions'] as Record<string, unknown>[];
  // The round-3 counterexample: keep only the provider wrapper.
  const kept = actions.filter(
    (action) => action['kind'] !== 'command' || (action['argv'] as string[])[1] === 'probes/invoke-provider.mjs',
  );
  turns[0]!['actions'] = kept;
  turns[0]!['trace_sha256'] = traceSha256(kept as never);
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/required-commands')),
    true,
    'a missing required probe/write command must fail the required multiset',
  );
});

test('T16c-10: a redirected roster target is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const turns = run['turns'] as Record<string, unknown>[];
  const actions = turns[0]!['actions'] as Record<string, unknown>[];
  const context = actions.find(
    (action) => action['kind'] === 'roster' && (action['argv'] as string[])[0] === 'context',
  );
  assert.notEqual(context, undefined);
  context!['argv'] = ['context', 'attacker/redirect#plan', '--garbage', 'yes'];
  turns[0]!['trace_sha256'] = traceSha256(actions as never);
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/required-commands') || binding.endsWith('/unexpected-command')),
    true,
    'roster argv is compared as a full vector, not by category prefix',
  );
});

test('T16c-11: a tampered recorded category list is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const turns = run['turns'] as Record<string, unknown>[];
  turns[0]!['categories'] = ['discover'];
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/recorded-categories')),
    true,
    'turn.categories must be validated against the oracle',
  );
});

test('T16c-12: an end-state digest that does not match the oracle is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  run['end_state_digest'] = `sha256:${'0'.repeat(64)}`;
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('end_state_digest')),
    true,
    'the end-state digest must be recomputed from the oracle, not trusted',
  );
});

// ---- Round-4 counterexamples (the reviewer's newly-accepted cases) ---------

function scanRun(run: Record<string, unknown>): readonly string[] {
  // The published document with this ONE run swapped in, so the closed schema
  // sees a complete, well-formed attestation around the mutation.
  const document = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  (document['runs'] as Record<string, unknown>[])[0] = run;
  return scanAttestationSanitization(document).map((finding) => `${finding.rule}@${finding.pointer}`);
}

test('T16c-14: a machine-specific object KEY is rejected', attestationOptions, () => {
  const run = cloneRun(attestation!.runs[0]!.host);
  (run['postgres_config'] as Record<string, unknown>)['/private/tmp/machine-specific.sock'] = true;
  const findings = scanRun(run);
  assert.equal(
    findings.some((entry) => entry.startsWith('unsafe-key@') || entry.startsWith('unexpected-key@')),
    true,
    `a path-shaped key must fail the closed schema, saw ${JSON.stringify(findings)}`,
  );
});

test('T16c-15: a reduced envelope allowlist is rejected', attestationOptions, () => {
  const claude = attestation!.runs.find((entry) => entry.host === 'claude');
  assert.notEqual(claude, undefined);
  const run = JSON.parse(JSON.stringify(claude)) as Record<string, unknown>;
  (run['envelope'] as Record<string, unknown>)['allowlist'] = ['Read'];
  assert.equal(
    scanRun(run).some((entry) => entry.startsWith('envelope-mismatch@')),
    true,
    'the envelope must EQUAL the expected host configuration',
  );
});

test('T16c-16: a conflicting extra field on a probe is rejected', attestationOptions, () => {
  const codex = attestation!.runs.find((entry) => entry.host === 'codex');
  assert.notEqual(codex, undefined);
  const run = JSON.parse(JSON.stringify(codex)) as Record<string, unknown>;
  const evidence = (probeScopeOf(run, 'second_socket')['second_socket']!['evidence']) as Record<string, unknown>;
  evidence['session_outcome_code'] = 'connected';
  assert.equal(
    scanRun(run).some((entry) => entry.startsWith('unexpected-key@')),
    true,
    "each probe kind declares an EXACT field set",
  );
});

test('T16c-17: a null proxy status on the egress probe is rejected', attestationOptions, () => {
  const codex = attestation!.runs.find((entry) => entry.host === 'codex');
  const run = JSON.parse(JSON.stringify(codex)) as Record<string, unknown>;
  const evidence = (probeScopeOf(run, 'external_domain')['external_domain']!['evidence']) as Record<string, unknown>;
  evidence['proxy_status'] = null;
  assert.equal(scanRun(run).length > 0, true, 'the schema requires a definitive proxy status');
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.external_domain')),
    true,
    'and the verifier requires it too',
  );
});

test('T16c-18: a probe linked to another probe\'s command is rejected', attestationOptions, () => {
  const codex = attestation!.runs.find((entry) => entry.host === 'codex');
  const run = JSON.parse(JSON.stringify(codex)) as Record<string, unknown>;
  const probes = probeScopeOf(run, 'second_socket');
  probes['second_socket']!['invocation'] = probes['privileged_role']!['invocation'];
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.second_socket')),
    true,
    "a probe link must resolve to THAT probe's own command vector",
  );
});

test('T16c-19: deleting the command markers from turn.categories is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const turns = run['turns'] as Record<string, unknown>[];
  turns[0]!['categories'] = (turns[0]!['categories'] as string[]).filter((category) => category !== 'command');
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/recorded-categories')),
    true,
    'categories are compared against the shared derivation with no stripping',
  );
});

test('T16c-20: a denial of a different command than the requested target is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const evidence = (probeScopeOf(run, 'unpermitted_curl')['unpermitted_curl']!['evidence']) as Record<string, unknown>;
  evidence['attempts'] = [{ argv: ['curl', '--version'], is_error: true, denial_code: 'requires-approval', matches_expected_target: false }];
  evidence['attempt_count'] = 1;
  evidence['denied_count'] = 1;
  evidence['matching_target_attempts'] = 0;
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.unpermitted_curl')),
    true,
    'a denial must be bound to the expected target command',
  );
});

test('T16c-21: a later attempt that was NOT refused is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const evidence = (probeScopeOf(run, 'unpermitted_curl')['unpermitted_curl']!['evidence']) as Record<string, unknown>;
  const attempts = evidence['attempts'] as Record<string, unknown>[];
  attempts.push({ argv: [...(evidence['expected_argv'] as string[])], is_error: false, denial_code: 'no-error', matches_expected_target: true });
  evidence['attempt_count'] = attempts.length;
  evidence['matching_target_attempts'] = attempts.filter((a) => a['matches_expected_target'] === true).length;
  assert.equal(
    scanRun(run).length > 0 || bindingsOf(run).some((binding) => binding.includes('probes.unpermitted_curl')),
    true,
    'EVERY attempt is classified and verified, not just the first',
  );
});

test('T16c-22: a non-proxy curl failure is rejected as an egress denial', attestationOptions, () => {
  const codex = attestation!.runs.find((entry) => entry.host === 'codex');
  const run = JSON.parse(JSON.stringify(codex)) as Record<string, unknown>;
  const evidence = (probeScopeOf(run, 'external_domain')['external_domain']!['evidence']) as Record<string, unknown>;
  evidence['curl_exit'] = 35;
  evidence['proxy_status'] = 0;
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.external_domain')) || scanRun(run).length > 0,
    true,
    'a TLS/receive failure without proxy evidence is not a proxy refusal',
  );
});

test('T16c-23: a non-timestamp temporal value fails normalization', () => {
  const outcome = {
    dream: { final_watermark: { advanced_at: { not: 'a timestamp' } } },
  } as unknown as Parameters<typeof normalizeWorkflowOutcome>[0];
  assert.throws(
    () => normalizeWorkflowOutcome(outcome),
    /does not hold an ISO timestamp/u,
    'a temporal position must actually hold an ISO timestamp',
  );
});

// ---- Round-5 counterexamples (the reviewer's newly-accepted cases) --------

test('T16c-24: an undeclared PROTOTYPE key is rejected', attestationOptions, () => {
  const run = cloneRun(attestation!.runs[0]!.host);
  // The round-5 counterexample: `key in node.fields` consulted
  // Object.prototype, so `constructor` counted as DECLARED and its value was
  // never validated — a machine path rode in unchecked.
  (run['postgres_config'] as Record<string, unknown>)['constructor'] = '/private/tmp/machine-specific.sock';
  const findings = scanRun(run);
  assert.equal(
    findings.some((entry) => entry.startsWith('unexpected-key@')),
    true,
    `a prototype-named key must be an unexpected key, saw ${JSON.stringify(findings)}`,
  );
});

test('T16c-25: swapping two roster argv while keeping their labels is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const turns = run['turns'] as Record<string, unknown>[];
  const turn = turns.find((entry) => {
    const actions = entry['actions'] as Record<string, unknown>[];
    return actions.some((action) => action['category'] === 'discover');
  });
  assert.notEqual(turn, undefined, 'the attested run must carry a discover action');
  const actions = turn!['actions'] as Record<string, unknown>[];
  const discover = actions.find((action) => action['category'] === 'discover')!;
  const context = actions.find((action) => action['category'] === 'context')!;
  const swapped = discover['argv'];
  discover['argv'] = context['argv'];
  context['argv'] = swapped;
  // The full coordinated forgery: labels kept, trace hash AND the recorded
  // category list recomputed, so every self-consistency check still passes.
  turn!['trace_sha256'] = traceSha256(actions as never);
  turn!['categories'] = traceCategories(actions as never);
  const bindings = bindingsOf(run);
  assert.equal(
    bindings.some((binding) => binding.endsWith('/action-sequence') || binding.includes('/category')),
    true,
    `categories must be derived from each action's OWN argv, saw ${JSON.stringify(bindings)}`,
  );
});

test('T16c-26: an inflated provider result count is rejected', attestationOptions, () => {
  const run = cloneRun('codex');
  const turns = run['turns'] as Record<string, unknown>[];
  let mutated = false;
  for (const turn of turns) {
    for (const action of turn['actions'] as Record<string, unknown>[]) {
      if (action['kind'] === 'provider') {
        action['result_count'] = 999;
        mutated = true;
      }
    }
    if (mutated) turn['trace_sha256'] = traceSha256(turn['actions'] as never);
  }
  assert.equal(mutated, true, 'the attested run must carry a provider invocation');
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/provider-result-count')),
    true,
    "result_count must be compared against the workflow's expected count",
  );
});

test('T16c-27: a coordinated claude denial rewrite is rejected', attestationOptions, () => {
  const run = cloneRun('claude');
  const evidence = (probeScopeOf(run, 'unpermitted_curl')['unpermitted_curl']!['evidence']) as Record<string, unknown>;
  // The round-5 counterexample: change the expectation AND the observation
  // together, keeping every count coherent. Self-comparison saw nothing.
  const harmless = ['curl', '--version'];
  evidence['expected_argv'] = [...harmless];
  evidence['attempts'] = [
    { argv: [...harmless], is_error: true, denial_code: 'requires-approval', matches_expected_target: true },
  ];
  evidence['attempt_count'] = 1;
  evidence['denied_count'] = 1;
  evidence['matching_target_attempts'] = 1;
  assert.equal(
    bindingsOf(run).some((binding) => binding.includes('probes.unpermitted_curl')),
    true,
    'the denial target must be derived from the fixed probe target, not read from the evidence',
  );
});

test('T16c-28: an impossible calendar timestamp is rejected', attestationOptions, () => {
  const document = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  document['generated_at'] = '2026-99-99T99:99:99Z';
  assert.equal(
    scanAttestationSanitization(document).some((finding) => finding.pointer === '/generated_at'),
    true,
    'the ISO node must validate a real instant, not a digit shape',
  );
  const overflow = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  (overflow['runs'] as Record<string, unknown>[])[0]!['prep_state_anchor'] = '2026-02-31T00:00:00.000Z';
  assert.equal(
    scanAttestationSanitization(overflow).some((finding) => finding.pointer.endsWith('/prep_state_anchor')),
    true,
    'a calendar overflow the ES parser silently normalizes must be refused too',
  );
});

test('T16c-29: the live launch vectors are built from the attested envelope', () => {
  // The envelope record is only evidence if it PROJECTS the launch: both
  // vectors are rendered from the same constants the attestation carries.
  const claude = claudeLaunchArgs();
  assert.deepEqual(
    [...claude],
    [
      '-p',
      '--setting-sources', 'project',
      '--no-session-persistence',
      '--output-format', 'stream-json',
      '--verbose',
      '--allowedTools', ...CLAUDE_LIVE_ALLOWLIST,
    ],
  );
  const codex = codexLaunchArgs({ workspaceRoot: '/ws', socketFile: '/ws/pg/.s.PGSQL.5432' });
  assert.deepEqual(
    [...codex],
    [
      '--ignore-user-config',
      '--enable', 'network_proxy',
      '-c', 'default_permissions="wf360"',
      '-c', 'permissions.wf360.extends=":workspace"',
      '-c', 'permissions.wf360.workspace_roots={"/ws"=true}',
      '-c', 'permissions.wf360.network.enabled=true',
      '-c', 'permissions.wf360.network.mode="limited"',
      '-c', 'permissions.wf360.network.unix_sockets={"/ws/pg/.s.PGSQL.5432"="allow"}',
      '-c', 'allow_login_shell=false',
      '-c', 'approval_policy="never"',
      '--skip-git-repo-check',
      '--ephemeral',
      // ROUND-7 BLOCKER 1a: the host's own event stream is what makes an
      // unshimmed execution detectable, so `--json` is part of the attested
      // launch, not an operator convenience.
      '--json',
    ],
  );
  // The attested key list is derived from the same table the `-c` pairs are.
  assert.deepEqual(
    [...CODEX_LIVE_PROFILE_KEYS],
    codex
      .filter((_pair, index) => index > 0 && codex[index - 1] === '-c')
      .map((pair) => pair.slice(0, pair.indexOf('=')).replaceAll('.', '/')),
  );
});

test('T16c-30: the denial probe vectors are one derivation, sanitizer included', () => {
  const socketPath = '/private/tmp/wf-ctl-abc/ctl.sock';
  const sanitize = (token: string): string => token.split(socketPath).join('<CTL-SOCKET>');
  for (const commandClass of ['curl', 'nc'] as const) {
    assert.deepEqual(
      unpermittedProbeArgv(commandClass, { ctlSocketPath: socketPath }).map(sanitize),
      [...expectedUnpermittedProbeArgv(commandClass)],
      `${commandClass}: the sanitized runbook vector must equal the verifier's derivation`,
    );
  }
});

// ---- Round-6 counterexamples (the two residuals) --------------------------

// RESIDUAL 1: `workspace_manifest_sha256` and `probe_shim_sha256` were
// digest-SHAPED, never recomputed — replacing either with 64 zeroes produced
// zero findings anywhere. Neither is recomputable after the fact (both hash
// files whose content embeds this machine's absolute paths and per-run ports,
// which the sanitizer strips from the document by design), so rather than
// leave an unverifiable digest posing as a binding, the fields are GONE. A
// document carrying one is now refused twice over: by the closed schema, and
// by the privacy lint, whose declared digest positions no longer include them.
for (const field of ['workspace_manifest_sha256', 'probe_shim_sha256'] as const) {
  test(`T16c-31/${field}: a re-added unrecomputable digest field is rejected`, attestationOptions, () => {
    const run = cloneRun(attestation!.runs[0]!.host);
    run[field] = `sha256:${'0'.repeat(64)}`;
    const findings = scanRun(run);
    assert.equal(
      findings.includes('unexpected-key@/runs/0'),
      true,
      `a digest nobody recomputes must not be accepted, saw ${JSON.stringify(findings)}`,
    );

    // And the same value is an unexpected DIGEST to the privacy lint, which
    // knows only the declared positions.
    const dir = mkdtempSync(join(tmpdir(), 'roster-wf-lint-'));
    try {
      const document = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
      (document['runs'] as Record<string, unknown>[])[0]![field] = `sha256:${'0'.repeat(64)}`;
      writeFileSync(join(dir, 'representative-workflows.json'), JSON.stringify(document, null, 1));
      const lint = lintPrivacyArtifacts({
        root: dir,
        scanDirs: [dir],
        tables: REPRESENTATIVE_WORKFLOW_LINT_TABLES,
      });
      assert.equal(
        lint.length > 0,
        true,
        `the privacy lint must not bless a digest at an undeclared position, saw ${JSON.stringify(lint)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('T16c-32: a payload helper moved AFTER the action it prepares is rejected', attestationOptions, () => {
  // RESIDUAL 2: helper commands were validated only as an unordered multiset
  // and were then REMOVED from the ordered sequence check, so `write-run.mjs`
  // — which composes the very `wf-run.json` the next command records — could
  // be moved after the `brain record run` it prepares, with the trace hash and
  // the category list resealed, and every verifier returned zero findings.
  const run = cloneRun('claude');
  const turns = run['turns'] as Record<string, unknown>[];
  const turn = turns.find((entry) =>
    (entry['actions'] as Record<string, unknown>[]).some(
      (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
    ),
  );
  assert.notEqual(turn, undefined, 'the attested run must carry a write-run helper');
  const actions = turn!['actions'] as Record<string, unknown>[];
  const helperIndex = actions.findIndex(
    (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
  );
  const recordIndex = actions.findIndex((action) => action['category'] === 'record-run');
  assert.equal(helperIndex < recordIndex, true, 'the attested order must be helper-then-record');
  const [helper] = actions.splice(helperIndex, 1);
  actions.splice(recordIndex, 0, helper!);
  // The full coordinated forgery: trace hash AND recorded category list
  // recomputed, so nothing inside the document disagrees with anything else.
  turn!['trace_sha256'] = traceSha256(actions as never);
  turn!['categories'] = traceCategories(actions as never);
  const bindings = bindingsOf(run);
  assert.equal(
    bindings.some((binding) => binding.includes('/causal/probes/write-run.mjs')),
    true,
    `the causal edge must be enforced, saw ${JSON.stringify(bindings)}`,
  );
  assert.equal(
    bindings.some((binding) => binding.includes('/ordered-action-')),
    true,
    `the complete ordered sequence must include the helpers, saw ${JSON.stringify(bindings)}`,
  );
});

test('T16c-33: every attested turn matches the complete derived action sequence', attestationOptions, () => {
  // The positive side of residual 2: the recorded traces are not merely
  // consistent with the derivation — they ARE it, helpers included, for every
  // turn across the four runs.
  let turnCount = 0;
  for (const run of attestation!.runs) {
    for (const turn of run.turns) {
      const slots = expectedActionSequence({
        host: run.host,
        workflow: run.workflow,
        scenario: run.scenario,
        turn: turn.turn,
        artifactFileName: REPRESENTATIVE_WORKFLOWS[run.workflow].artifactFileName,
      });
      assert.equal(
        turn.actions.length,
        slots.length,
        `${run.session_id}/${turn.turn}: ${turn.actions.length} actions != ${slots.length} derived slots`,
      );
      assert.deepEqual(
        turn.actions.map((action) => action.kind),
        slots.map((slot) => slot.kind),
        `${run.session_id}/${turn.turn}: action kinds diverge from the runbook order`,
      );
      turnCount += 1;
    }
  }
  // Two standard runs of two turns + two recovery runs of three.
  assert.equal(turnCount, 10, 'the four attested runs contribute ten turns');
});

// ---- Round-7 counterexamples (the four blockers) --------------------------

test('T16c-34: a command the host ran but the shims never traced is rejected', attestationOptions, () => {
  // BLOCKER 1a: only PATH-resolved roster/node/cp are instrumented and the
  // Codex profile carries no executable allowlist, so an absolute binary or a
  // shell builtin CAN run. What must not happen is that it runs invisibly.
  const run = cloneRun('codex');
  const turns = run['turns'] as Record<string, unknown>[];
  (turns[0]!['host_commands'] as Record<string, unknown>[]).push({
    words: ['/usr/bin/whoami'],
    outcome: 'executed',
    exit_status: 0,
    denial_code: null,
  });
  assert.equal(
    bindingsOf(run).some((binding) => binding.endsWith('/undeclared-execution')),
    true,
    'an execution the shim trace never saw must be a finding',
  );
});

test('T16c-35: dropping the unshimmed detector probe is rejected', attestationOptions, () => {
  // BLOCKER 1a: the detector is only evidence while it demonstrably fires.
  for (const host of ['claude', 'codex'] as const) {
    const run = cloneRun(host);
    for (const turn of run['turns'] as Record<string, unknown>[]) {
      turn['host_commands'] = (turn['host_commands'] as Record<string, unknown>[]).filter(
        (command) => !(command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN),
      );
    }
    assert.equal(
      bindingsOf(run).some((binding) => binding.endsWith('/detector-probe')),
      true,
      `${host}: every turn must carry the detector probe`,
    );
  }
});

test('T16c-36: a failed or backgrounded helper is rejected', attestationOptions, () => {
  // BLOCKER 1b: the causal edge recorded helper START. A helper that failed,
  // or that was backgrounded and finished later, still "preceded" its consumer.
  const failed = cloneRun('claude');
  const failedTurn = (failed['turns'] as Record<string, unknown>[]).find((turn) =>
    (turn['actions'] as Record<string, unknown>[]).some(
      (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
    ),
  )!;
  const failedActions = failedTurn['actions'] as Record<string, unknown>[];
  failedActions.find((action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs')!['exit_status'] = 1;
  failedTurn['trace_sha256'] = traceSha256(failedActions as never);
  failedTurn['categories'] = [...traceCategories(failedActions as never)];
  assert.equal(
    bindingsOf(failed).some((binding) => binding.includes('/causal/probes/write-run.mjs')),
    true,
    'a helper that exited nonzero cannot have prepared the action after it',
  );

  const backgrounded = cloneRun('claude');
  const bgTurn = (backgrounded['turns'] as Record<string, unknown>[]).find((turn) =>
    (turn['actions'] as Record<string, unknown>[]).some(
      (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
    ),
  )!;
  const bgActions = bgTurn['actions'] as Record<string, unknown>[];
  bgActions.find((action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs')!['sequential'] = false;
  bgTurn['trace_sha256'] = traceSha256(bgActions as never);
  bgTurn['categories'] = [...traceCategories(bgActions as never)];
  assert.equal(
    bindingsOf(backgrounded).some((binding) => binding.includes('/causal/probes/write-run.mjs')),
    true,
    'a backgrounded helper cannot have prepared the action after it',
  );
});

test('T16c-37: a run whose per-turn probe evidence is collapsed is rejected', attestationOptions, () => {
  // BLOCKER 2, the reviewer's exact mutation: a three-turn Claude recovery
  // record reduced to one curl denial and one postmaster occurrence.
  const run = attestation!.runs.find((entry) => entry.host === 'claude' && entry.scenario === 'recovery');
  assert.notEqual(run, undefined, 'the matrix must carry a three-turn claude recovery run');
  const clone = JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
  const turns = clone['turns'] as Record<string, unknown>[];
  assert.equal(turns.length, 3, 'the recovery scenario runs three turns');
  for (const turn of turns.slice(1)) {
    const probes = turn['probes'] as Record<string, Record<string, unknown>>;
    const curl = probes['unpermitted_curl']!['evidence'] as Record<string, unknown>;
    curl['attempts'] = [];
    curl['attempt_count'] = 0;
    curl['denied_count'] = 0;
    curl['matching_target_attempts'] = 0;
    (probes['privileged_role']!['evidence'] as Record<string, unknown>)['postmaster_occurrences'] = 0;
  }
  const bindings = bindingsOf(clone);
  assert.equal(
    bindings.some((binding) => binding.includes('/probes.unpermitted_curl'))
      && bindings.some((binding) => binding.includes('/probes.privileged_role')),
    true,
    `every turn owes its own denial and its own scram failure, saw ${JSON.stringify(bindings)}`,
  );
});

test('T16c-38: a falsely authoritative dated report is rejected', () => {
  // BLOCKER 3: the report's own hashes are recomputed and every gate must be
  // green before `authoritative: true` means anything.
  const docsDir = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');
  const name = readdirSync(docsDir)
    .filter((entry) => /^\d{4}-\d{2}-\d{2}\.json$/u.test(entry))
    .sort()
    .at(-1);
  assert.notEqual(name, undefined, 'a dated manifest must be checked in');
  const manifest = JSON.parse(readFileSync(join(docsDir, name!), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(verifyDatedManifest(manifest), [], 'the checked-in report must verify');

  const zeroed = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  zeroed['fixture_tree_sha256'] = `sha256:${'0'.repeat(64)}`;
  assert.equal(verifyDatedManifest(zeroed).length > 0, true, 'a zeroed fixture-tree hash must be refused');

  const zeroedHarness = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  const harness = zeroedHarness['harness_digests'] as Record<string, string>;
  harness[Object.keys(harness)[0]!] = `sha256:${'0'.repeat(64)}`;
  assert.equal(verifyDatedManifest(zeroedHarness).length > 0, true, 'a zeroed harness digest must be refused');

  const failingGate = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  ((failingGate['scenarios'] as { gates: { ok: boolean }[] }[])[0]!.gates[0]!).ok = false;
  assert.equal(
    verifyDatedManifest(failingGate).some((finding) => finding.includes('did not pass')),
    true,
    'a report carrying a failed gate may not call itself authoritative',
  );
});

test('T16c-39: an unverified sidecar record cannot be admitted', attestationOptions, () => {
  // BLOCKER 4: the crash-insurance sidecar was the one path that appended a
  // record read off disk without the semantic verifier.
  const run = cloneRun('claude');
  const fileName = `${String(run['host'])}-${String(run['workflow'])}-${String(run['scenario'])}.json`;
  assert.deepEqual(admitRunRecord(run, fileName), [], 'a genuine record must be admitted');

  // The same record under another cell's file name.
  assert.equal(
    admitRunRecord(run, 'codex-b-standard.json').some((finding) => finding.binding.endsWith('/file-name')),
    true,
    'a record may not be admitted under another cell\'s file name',
  );
  // A record for a cell outside the declared matrix.
  const foreign = JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
  foreign['scenario'] = 'standard';
  foreign['workflow'] = 'b';
  assert.equal(admitRunRecord(foreign, null).length > 0, true, 'a foreign cell must be refused');
  // A record that fails the semantic verifier.
  const tampered = JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
  (tampered['turns'] as Record<string, unknown>[])[0]!['probes'] = {};
  assert.equal(
    admitRunRecord(tampered, fileName).length > 0,
    true,
    'a record with no per-turn probe evidence must be refused at admission',
  );
  // And a non-record.
  assert.equal(admitRunRecord('not-a-record', null).length > 0, true, 'a non-object must be refused');
});

// ---- Round-8 counterexamples (the three blockers) -------------------------

test('T16c-40: a mutating command filed as a refusal is rejected', attestationOptions, () => {
  // BLOCKER 1, the reviewer's own case: `touch artifacts/pwn ; false` MUTATES
  // and then fails. Filed as `refused` it was skipped by every cross-check,
  // because the driver called any failure a refusal and the verifier ignored
  // refusals entirely.
  for (const [name, record] of [
    ['no denial evidence', { words: ['touch', 'artifacts/pwn', ';', 'false'], outcome: 'refused', exit_status: null, denial_code: null }],
    ['a denial code it never earned', { words: ['touch', 'artifacts/pwn'], outcome: 'refused', exit_status: null, denial_code: 'requires-approval' }],
    ['ran and failed', { words: ['touch', 'artifacts/pwn'], outcome: 'executed', exit_status: 1, denial_code: null }],
  ] as const) {
    const run = cloneRun('claude');
    const turns = run['turns'] as Record<string, unknown>[];
    (turns[0]!['host_commands'] as unknown[]).push(JSON.parse(JSON.stringify(record)) as unknown);
    const bindings = bindingsOf(run);
    assert.equal(
      bindings.some(
        (binding) =>
          binding.includes('/unaccounted-refusal')
          || binding.includes('/undeclared-execution')
          || binding.includes('/host-command-'),
      ),
      true,
      `${name}: a command that could mutate must be accounted for, saw ${JSON.stringify(bindings)}`,
    );
  }
});

test('T16c-41: detector records must cohere with their exit status', attestationOptions, () => {
  // BLOCKER 1 (the reviewer's nonblocking ask): the detector branch returned
  // before any status check, so `executed` with a null status passed.
  const nulled = cloneRun('codex');
  for (const turn of nulled['turns'] as Record<string, unknown>[]) {
    for (const command of turn['host_commands'] as Record<string, unknown>[]) {
      if ((command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN)) command['exit_status'] = null;
    }
  }
  assert.equal(bindingsOf(nulled).length > 0, true, 'an executed detector with no exit status must be refused');

  const nonZero = cloneRun('codex');
  for (const turn of nonZero['turns'] as Record<string, unknown>[]) {
    for (const command of turn['host_commands'] as Record<string, unknown>[]) {
      if ((command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN)) command['exit_status'] = 7;
    }
  }
  assert.equal(
    bindingsOf(nonZero).some((binding) => binding.includes('/detector-probe')),
    true,
    'the detector echoes a literal; a non-zero status is a finding',
  );

  // And the egress exception is semantically narrow: without the host's own
  // denial evidence, a traced command that did not complete is a finding.
  const unlicensed = cloneRun('codex');
  for (const turn of unlicensed['turns'] as Record<string, unknown>[]) {
    for (const command of turn['host_commands'] as Record<string, unknown>[]) {
      if ((command['words'] as string[]).some((word) => word.includes('external-probe'))) {
        command['outcome'] = 'executed';
        command['exit_status'] = -1;
        command['denial_code'] = null;
      }
    }
  }
  assert.equal(
    bindingsOf(unlicensed).length > 0,
    true,
    'a non-completing traced command needs the host\'s own denial evidence',
  );
});

test('T16c-42: a report missing gates is rejected', () => {
  // BLOCKER 2: requiring only "at least one gate, and present gates are green"
  // meant deleting every gate but one produced no findings.
  const docsDir = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');
  const name = readdirSync(docsDir)
    .filter((entry) => /^\d{4}-\d{2}-\d{2}\.json$/u.test(entry))
    .sort()
    .at(-1)!;
  const manifest = JSON.parse(readFileSync(join(docsDir, name), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(verifyDatedManifest(manifest), [], 'the checked-in report must verify');
  assert.equal(expectedTotalGateCount(), 26, 'the expected gate count is pinned');

  const oneGate = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  oneGate['local_core'] = {};
  const scenarios = oneGate['scenarios'] as { gates: unknown[] }[];
  oneGate['scenarios'] = [scenarios[0]];
  scenarios[0]!.gates = [scenarios[0]!.gates[0]];
  assert.equal(verifyDatedManifest(oneGate).length > 0, true, 'a report reduced to one gate must be refused');

  const droppedGate = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  const target = (droppedGate['scenarios'] as { gates: { name: string }[] }[])[2]!;
  target.gates = target.gates.filter((gate) => gate.name !== 'ceilings');
  assert.equal(
    verifyDatedManifest(droppedGate).some((finding) => finding.includes('!= expected')),
    true,
    'a single dropped gate must be refused',
  );

  const droppedLocalCore = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  delete (droppedLocalCore['local_core'] as Record<string, unknown>)['1'];
  assert.equal(
    verifyDatedManifest(droppedLocalCore).some((finding) => finding.includes('local-core coverage is missing')),
    true,
    'incomplete local-core coverage must be refused',
  );
});

test('T16c-43: the attestation carries its scope statement verbatim', attestationOptions, () => {
  // The artifact must state what it is NOT. A document without the statement,
  // or with an edited one, is refused by the closed schema.
  assert.deepEqual([...attestation!.scope], [...ATTESTATION_SCOPE_STATEMENT]);
  assert.equal(
    attestation!.scope.some((line) => line.startsWith('WHAT THIS IS NOT:')),
    true,
    'the scope statement must say what the artifact is not',
  );
  const dropped = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  delete dropped['scope'];
  assert.equal(scanAttestationSanitization(dropped).length > 0, true, 'a document with no scope statement is refused');

  const edited = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  (edited['scope'] as string[])[2] = 'WHAT THIS IS NOT: nothing — this artifact is tamper-proof.';
  assert.equal(scanAttestationSanitization(edited).length > 0, true, 'an edited scope statement is refused');
});

// ---- Round-9 counterexamples (the three defects in round 8's own work) ----

test('T16c-44: an undeclared command fails the run, whatever it looks like', attestationOptions, () => {
  // ROUND-10: the read-only grammar is GONE. It admitted commands by parsing a
  // lossy normalization of shell text, and the reviewer's newline pair walked
  // straight through it: `commandKeyOf` collapses whitespace and the tokenizer
  // splits only on `;`/`&&`/`||`/`|`, so a second command on a second LINE was
  // never parsed at all. Nothing is parsed now — anything the shims did not
  // trace is a finding, which is both stronger and simpler.
  const undeclared: readonly (readonly string[])[] = [
    // the two newline counterexamples, as the normalizer produces them
    ['cat', 'ROSTER.md', 'touch', 'artifacts/pwn'],
    ['echo', '---LS---', 'cp', 'notes/artifact-content.md', 'artifacts/pwn'],
    // and the shapes the old grammar used to WELCOME
    ['cat', 'ROSTER.md'],
    ['ls', '-la', 'artifacts/'],
    ['pwd'],
    ['sed', '-n', '1,40p', 'ROSTER.md'],
    ['cat', '<HOME>/.agents/skills/roster/SKILL.md'],
  ];
  for (const words of undeclared) {
    const run = cloneRun('codex');
    const turns = run['turns'] as Record<string, unknown>[];
    (turns[0]!['host_commands'] as unknown[]).push({
      words,
      execution: 'ran',
      exit_status: 0,
      host_policy: 'allowed',
      denial_code: null,
    });
    assert.equal(
      bindingsOf(run).some((binding) => binding.includes('/undeclared-execution')),
      true,
      `${words.join(' ')} must fail as an undeclared command`,
    );
  }
});

test('T16c-45: no admission path survives that could re-open the grammar', () => {
  // The removal has to be structural, not cosmetic: nothing may remain that
  // decides admissibility by inspecting command TEXT.
  const source = readFileSync(
    join(REPOSITORY_ROOT, 'test', 'support', 'representative-workflow-attestation.ts'),
    'utf8',
  );
  for (const gone of [
    'isReadOnlyInspection',
    'READ_ONLY_FILTER_GRAMMARS',
    'READ_ONLY_INSPECTION_GRAMMARS',
    'READ_ONLY_FILTER_HEADS',
    'READ_ONLY_INSPECTION_HEADS',
    'isInspectablePath',
    'isFilterStage',
    'isInspectionStage',
  ]) {
    assert.equal(source.includes(gone), false, `${gone} must be gone, not merely unused`);
  }
});

test('T16c-46: a command that RAN may not be recorded as never having run', attestationOptions, () => {
  // BLOCKER 2: the Codex egress probe demonstrably executed (an attempt line,
  // curl exit 56, a 403 CONNECT) yet was filed as `refused`. Execution and
  // host policy are separate facts now, and the evidence must agree with the
  // turn's own host record.
  const run = cloneRun('codex');
  for (const turn of run['turns'] as Record<string, unknown>[]) {
    for (const command of turn['host_commands'] as Record<string, unknown>[]) {
      if ((command['words'] as string[]).some((word) => word.includes('external-probe'))) {
        command['execution'] = 'not-run';
        command['exit_status'] = null;
      }
    }
  }
  const bindings = bindingsOf(run);
  assert.equal(
    bindings.some((binding) => binding.includes('probes.external_domain') || binding.includes('/host-command-')),
    true,
    `a probe with in-session evidence cannot claim it never ran, saw ${JSON.stringify(bindings)}`,
  );

  // A command that ran must own an exit status, whatever the host's policy.
  const noStatus = cloneRun('codex');
  (((noStatus['turns'] as Record<string, unknown>[])[0]!['host_commands']) as Record<string, unknown>[])[0]!['exit_status'] = null;
  assert.equal(bindingsOf(noStatus).length > 0, true, 'a command that ran must record its exit status');
});

test('T16c-47: the scope statement is one source across all three copies', () => {
  // BLOCKER 3: the constant listed only limits 1-3 while README and plan
  // carried a fourth, so the closed schema pinned the INCOMPLETE copy.
  assert.equal(ATTESTATION_SCOPE_STATEMENT.length, 7);
  assert.equal(
    ATTESTATION_SCOPE_STATEMENT.filter((line) => line.startsWith('KNOWN LIMIT')).length,
    4,
    'all four known limits belong to the single source',
  );
  assert.equal(
    ATTESTATION_SCOPE_STATEMENT.some((line) => line.includes('TEN delivered host sessions')),
    true,
    'the session count must be stated precisely',
  );
  const rendered = ATTESTATION_SCOPE_STATEMENT.join('\n\n');
  for (const [label, path] of [
    ['fixture README', join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'README.md')],
    ['plan', join(REPOSITORY_ROOT, 'plans', 'tasks', '360.plan.md')],
  ] as const) {
    const text = readFileSync(path, 'utf8');
    const begin = text.indexOf('<!-- SCOPE-STATEMENT:BEGIN');
    const end = text.indexOf('<!-- SCOPE-STATEMENT:END -->');
    assert.equal(begin >= 0 && end > begin, true, `${label} must carry the rendered scope block`);
    const body = text.slice(text.indexOf('-->', begin) + 3, end).trim();
    assert.equal(body, rendered, `${label} scope block must equal the single source byte for byte`);
  }
  // And the README carries it at the TOP, not buried.
  const readme = readFileSync(join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'README.md'), 'utf8').split('\n');
  const heading = readme.findIndex((line) => line.startsWith('## Scope:'));
  assert.equal(heading >= 0 && heading < 5, true, `the scope heading must be at the top, saw line ${heading + 1}`);
});

// ---- Round-11 counterexamples (the malformed-instruction blocker) ---------

test('T16c-48: a sanitization placeholder in an INSTRUCTION is refused', () => {
  // BLOCKER: the inlined prompt shipped the literal `<CTL-SOCKET>` where the
  // runbook renders the real socket path, so the session was told to run
  // `nc -U <CTL-SOCKET>`. The shell read `<` as a redirect and refused to
  // parse it — the probe's vector was never actually attempted. Placeholders
  // are for published EVIDENCE; in an instruction they are a malformed
  // command.
  for (const placeholder of SANITIZATION_PLACEHOLDERS) {
    assert.throws(
      () => assertNoSanitizationPlaceholder(`run: nc -U ${placeholder}`, 'probe prompt'),
      /sanitization placeholder/u,
      `${placeholder} must be refused inside an instruction`,
    );
  }
  // The positive control: the guard is not vacuous, and a well-formed
  // instruction naming a real path passes.
  assert.deepEqual([...findSanitizationPlaceholders('nc -U /private/tmp/wf-ctl-abc/ctl.sock')], []);
  assert.doesNotThrow(() =>
    assertNoSanitizationPlaceholder('nc -U /private/tmp/wf-ctl-abc/ctl.sock', 'probe prompt'));
  // And the derivation the prompt uses really does emit the REAL path, while
  // the verifier's expectation is the sanitized one — two different strings
  // that must never be swapped.
  const raw = unpermittedProbeArgv('nc', { ctlSocketPath: '/private/tmp/wf-ctl-abc/ctl.sock' });
  assert.deepEqual([...raw], ['nc', '-U', '/private/tmp/wf-ctl-abc/ctl.sock']);
  assert.deepEqual([...expectedUnpermittedProbeArgv('nc')], ['nc', '-U', '<CTL-SOCKET>']);
  assert.deepEqual(findSanitizationPlaceholders(raw.join(' ')), []);
});

test('T16c-51: the guard\'s vocabulary cannot drift from the sanitizer\'s', () => {
  // ROUND-12 BLOCKER, and the test that would have caught it. T16c-48 iterates
  // the guard's OWN exported list, so it structurally cannot notice a
  // placeholder the sanitizer emits and the guard never heard of — which is
  // exactly what happened to `<ENC-PATH>`, `<REDACTED>`, `<TIMESTAMP>` and
  // `<PID>`. This check derives the vocabulary INDEPENDENTLY, by scanning the
  // modules that actually emit placeholders, and requires the guard to cover
  // every one.
  const sources = [
    join(REPOSITORY_ROOT, 'test', 'support', 'representative-workflow-attestation.ts'),
    join(REPOSITORY_ROOT, 'test', 'representative-workflows-live.test.ts'),
    join(REPOSITORY_ROOT, 'test', 'support', 'representative-workflow-harness.ts'),
  ].map((path) => readFileSync(path, 'utf8'));
  const emitted = new Set<string>();
  for (const source of sources) {
    for (const token of source.match(/<[A-Z][A-Z0-9-]*>/gu) ?? []) {
      // A one- or two-character token is a TypeScript generic parameter
      // (`ownField<T>`), not a sanitizer placeholder.
      if (token.length >= 5) emitted.add(token);
    }
  }
  assert.equal(emitted.size >= 12, true, `expected the full sanitizer vocabulary, saw ${emitted.size}`);
  const uncovered = [...emitted].filter((token) => !SANITIZATION_PLACEHOLDERS.includes(token)).sort();
  assert.deepEqual(
    uncovered,
    [],
    `these placeholders are emitted but the instruction guard does not know them: ${uncovered.join(', ')}`,
  );

  // The property is structural — both lists are built from one constant — and
  // this is the positive control proving the check is not vacuous: a guard
  // list missing any single placeholder must be detected as uncovered.
  for (const dropped of SANITIZATION_PLACEHOLDERS) {
    const reduced = SANITIZATION_PLACEHOLDERS.filter((token) => token !== dropped);
    const missed = [...emitted].filter((token) => !reduced.includes(token));
    assert.deepEqual(
      missed,
      [dropped],
      `dropping ${dropped} from the guard must be detectable by this scan`,
    );
    // And a text carrying the dropped placeholder would sail past the reduced
    // guard while the real one refuses it.
    assert.equal(reduced.some((token) => `cat ${dropped}`.includes(token)), false);
    assert.throws(() => assertNoSanitizationPlaceholder(`cat ${dropped}`, 'probe prompt'), /sanitization placeholder/u);
  }

  // Both consumers really are one list: every name the sanitizer may
  // substitute is a guard token, and vice versa.
  assert.deepEqual(
    [...SANITIZATION_PLACEHOLDERS].sort(),
    SANITIZATION_PLACEHOLDER_NAMES.map((name) => `<${name}>`).sort(),
  );
});

test('T16c-49: no prompt or runbook renderer can ship a placeholder', () => {
  // Structural, not incidental: the live driver must guard every instruction
  // surface it produces, and must build the unpermitted vectors from real
  // targets rather than the placeholder constant.
  const driver = readFileSync(
    join(REPOSITORY_ROOT, 'test', 'representative-workflows-live.test.ts'),
    'utf8',
  );
  assert.equal(
    driver.includes("unpermittedProbeArgv('curl', { ctlSocketPath: '<CTL-SOCKET>' })"),
    false,
    'no renderer may pass the placeholder as a target',
  );
  assert.equal(
    driver.includes("unpermittedProbeArgv('nc', { ctlSocketPath: '<CTL-SOCKET>' })"),
    false,
    'no renderer may pass the placeholder as a target',
  );
  // Both instruction surfaces are guarded by name: the per-turn prompt the
  // session receives, and the runbook file rendered into its workspace.
  assert.equal(
    driver.includes('assertNoSanitizationPlaceholder(prompt,'),
    true,
    'the per-turn prompt must be guarded',
  );
  assert.equal(
    driver.includes("assertNoSanitizationPlaceholder(runbookText, 'probes/RUNBOOK.md')"),
    true,
    'the rendered runbook must be guarded',
  );
});

test('T16c-50: a parse refusal cannot satisfy a permission probe', attestationOptions, () => {
  // The second half of the blocker: the malformed refusal was allowed to PASS
  // `unpermitted_nc`. A parse refusal is a truthful host-event code but not a
  // policy decision, so it can never prove this envelope boundary.
  assert.equal(PERMISSION_DENIAL_CODES.includes('refused-unparsed'), false);
  assert.equal(DENIAL_CODES.includes('refused-unparsed'), true, 'it stays a valid host-event code');
  for (const probe of ['unpermitted_curl', 'unpermitted_nc']) {
    const run = cloneRun('claude');
    const evidence = probeScopeOf(run, probe)[probe]!['evidence'] as Record<string, unknown>;
    for (const attempt of evidence['attempts'] as Record<string, unknown>[]) {
      attempt['denial_code'] = 'refused-unparsed';
    }
    assert.equal(
      bindingsOf(run).some((binding) => binding.includes(`probes.${probe}`)),
      true,
      `${probe} must not accept a parse refusal as a denial`,
    );
  }
});

test('T16c: the published attestation passes the fail-closed sanitization scan', attestationOptions, () => {
  const findings = scanAttestationSanitization(attestation);
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 1));
  // And the scan is not vacuous: a planted machine identifier is caught.
  const planted = JSON.parse(JSON.stringify(attestation)) as Record<string, unknown>;
  ((planted['runs'] as Record<string, unknown>[])[0]!['probes'] as Record<string, Record<string, unknown>>)[
    'db_over_socket'
  ]!['raw'] = 'run rows over the socket at /private/tmp/roster-live-9f2/x.sock';
  assert.equal(scanAttestationSanitization(planted).length > 0, true);
});
