import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { deriveWorkspaceRuntimeRoleName } from '../../src/lib/brain/roles.ts';
import {
  createVerifiedBrainPool,
  deriveBrainWorkspaceAuthority,
  type VerifiedBrainPool,
} from '../../src/lib/brain/workspace-authority.ts';
import { requireBrainActivation } from '../../src/lib/brain/activation.ts';
import { ingestAndExtractBrainSource } from '../../src/lib/brain/extraction.ts';
import { tombstoneBrainSource } from '../../src/lib/brain/source-lifecycle.ts';
import type { BrainObjectReader, BrainObjectStore } from '../../src/lib/brain/object-store.ts';
import { installV2ProjectActivation } from '../../src/lib/generated-artifacts.ts';
import { parseWorkspaceRegistry } from '../../src/lib/workspace-record.ts';
import { ADMIN_URL, createFreshDb, type FreshDb } from '../brain-helpers.ts';
import { MemoryBrainObjectStore } from './brain-memory-object-store.ts';
import {
  HAS_TEST_S3,
  createMinioTransportStore,
  freshMinioBucketName,
} from './minio-brain-object-store.ts';
import { buildContextGoldWorkspace } from '../fixtures/context-gold-workspace/_setup.ts';
import { REPOSITORY_ROOT } from './context-gold.ts';
import { canonicalJson, runCapturedProcess } from './host-led-learning-certification.ts';

// ---------------------------------------------------------------------------
// Constants and closed vocabularies
// ---------------------------------------------------------------------------

export const REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/representative-workflows',
);

// §13 fold (a): the standard scenarios run at an EXPLICIT budget chosen so the
// post-promotion four-part delta displaces nothing — #371's B6 measures its
// default-budget bundle at 11,908/12,000 tokens, leaving no headroom for a new
// lesson fragment plus the agent-fragment growth.
export const STANDARD_CONTEXT_BUDGET_TOKENS = 16_000;

// §12-A5 ceilings, tightened to measured+25% at oracle freeze (fixture
// iteration 1): the largest model-visible output observed across all four DB
// scenarios is a standard-scenario 16,000-token-budget `roster context --json`
// bundle of 61,724 chars (measured by scripts/representative-workflow-report.ts
// and re-measured by every T14 run) -> ceiling 77,155; the largest turn
// aggregate observed is 143,573 chars (the workflow-A standard task turn)
// -> ceiling 179,466. Both sit far under the 96,000/256,000 provisional bounds
// derived from #371's ~47.6 KiB B6 bundle, and under Claude's
// BASH_MAX_OUTPUT_LENGTH=150000 per-output defense.
export const MAX_MODEL_VISIBLE_OUTPUT_CHARS = 77_155;
export const MAX_TURN_AGGREGATE_CHARS = 179_466;

export type WorkflowKey = 'a' | 'b';
export type WorkflowScenario = 'local-core' | 'standard' | 'recovery';
export type WorkflowTurnName = 'local' | 'task' | 'approve' | 'record-only' | 'recover';
export type HostEnvelope = 'claude' | 'codex';

export const WORKFLOW_SCENARIOS: Readonly<Record<WorkflowScenario, readonly WorkflowTurnName[]>> =
  Object.freeze({
    'local-core': Object.freeze(['local' as const]),
    standard: Object.freeze(['task' as const, 'approve' as const]),
    recovery: Object.freeze(['record-only' as const, 'recover' as const, 'approve' as const]),
  });

// The lean full-coverage assignment (§5): every workflow runs completely under
// BOTH envelopes across its two scenarios. A COVERAGE claim, not behavioral
// parity per scenario.
export const WORKFLOW_ENVELOPE_MATRIX: readonly Readonly<{
  workflow: WorkflowKey;
  scenario: Exclude<WorkflowScenario, 'local-core'>;
  envelope: HostEnvelope;
}>[] = Object.freeze([
  Object.freeze({ workflow: 'a' as const, scenario: 'standard' as const, envelope: 'claude' as const }),
  Object.freeze({ workflow: 'b' as const, scenario: 'standard' as const, envelope: 'codex' as const }),
  Object.freeze({ workflow: 'a' as const, scenario: 'recovery' as const, envelope: 'codex' as const }),
  Object.freeze({ workflow: 'b' as const, scenario: 'recovery' as const, envelope: 'claude' as const }),
]);

// ---------------------------------------------------------------------------
// Workflow definitions
// ---------------------------------------------------------------------------

export type DerivedFiltersA = Readonly<{
  query: string;
  lookback_hours: number;
  require_canonical_url: boolean;
}>;

export type DerivedFiltersB = Readonly<{
  vendor_role: string;
  signature: string;
  limit: number;
}>;

export type RepresentativeWorkflow = Readonly<{
  key: WorkflowKey;
  target: string;
  functionId: string;
  agentId: string;
  planId: string;
  toolUseId: string;
  skillRef: string;
  surface: 'stdio-json-rpc' | 'cli-argv';
  providerDir: string;
  providerExecutable: string;
  requiredSelector: string;
  optionalSelector: string;
  requests: Readonly<Record<'task' | 'approve' | 'record-only' | 'recover', string>>;
  query: string;
  expectedProviderResults: number;
  runId: string;
  artifactId: string;
  artifactFileName: string;
  feedbackId: string;
  feedbackSignal: 'positive' | 'negative';
  feedbackSummary: string;
  decisionId: string;
  priorRunIds: readonly string[];
  requestSummary: string;
  authoredDraftPath: string;
  lessonId: string;
  lessonScopeKey: string;
  lessonRelativePath: string;
  seedsBlock: WorkflowKey;
}>;

function requestPath(name: string): string {
  return join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'requests', name);
}

export const REPRESENTATIVE_WORKFLOWS: Readonly<Record<WorkflowKey, RepresentativeWorkflow>> =
  Object.freeze({
    a: Object.freeze({
      key: 'a' as const,
      target: 'gtm/social-manager#opportunity-discovery',
      functionId: 'gtm',
      agentId: 'social-manager',
      planId: 'opportunity-discovery',
      toolUseId: 'signal-scan',
      skillRef: 'sorquith:search',
      surface: 'stdio-json-rpc' as const,
      providerDir: join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'providers', 'sorquith-search'),
      providerExecutable: 'server.mjs',
      requiredSelector: 'strong-examples',
      optionalSelector: 'company-positioning',
      requests: Object.freeze({
        task: requestPath('workflow-a-task.txt'),
        approve: requestPath('workflow-a-approve.txt'),
        'record-only': requestPath('workflow-a-record-only.txt'),
        recover: requestPath('workflow-a-recover.txt'),
      }),
      // Every term traces to the request verbatim (T1). The plan's original
      // final term 'accounts' appears nowhere in the approved request wording
      // or the authored guidance, so the traceable request word
      // 'conversations' replaces it (recorded in DEVIATIONS).
      query: 'unreliable AI-assisted editorial operations practitioner conversations',
      expectedProviderResults: 4,
      runId: 'wf-a-run-001',
      artifactId: 'wf-a-artifact-shortlist',
      artifactFileName: 'wf-a-shortlist.md',
      feedbackId: 'wf-a-feedback-001',
      // The closed EVIDENCE_SIGNALS vocabulary is positive|negative|mixed; the
      // plan's pre-consolidation 'useful' is not representable (DEVIATIONS).
      feedbackSignal: 'positive' as const,
      feedbackSummary:
        'The shortlist led to one accepted reply draft; keep preferring role-attributed operational complaints.',
      decisionId: 'wf-a-decision-approve',
      priorRunIds: Object.freeze(['wf-a-prior-run-1', 'wf-a-prior-run-2', 'wf-a-prior-run-3', 'wf-a-prior-run-4']),
      requestSummary: 'Discovery request: find timely cited public reply opportunities, report only.',
      authoredDraftPath: join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'drafts', 'workflow-a-candidate.json'),
      lessonId: 'prefer-attributable-operational-complaints',
      lessonScopeKey: 'plan:gtm/social-manager#opportunity-discovery',
      lessonRelativePath:
        'functions/gtm/agents/social-manager/playbook/prefer-attributable-operational-complaints.md',
      seedsBlock: 'a' as const,
    }),
    b: Object.freeze({
      key: 'b' as const,
      target: 'ops/vendor-support#ticket-triage',
      functionId: 'ops',
      agentId: 'vendor-support',
      planId: 'ticket-triage',
      toolUseId: 'ticket-search',
      skillRef: 'torlvesk:tickets',
      surface: 'cli-argv' as const,
      providerDir: join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'providers', 'torlvesk-tickets'),
      providerExecutable: 'cli.mjs',
      requiredSelector: 'past-resolutions',
      optionalSelector: 'vendor-commitments',
      requests: Object.freeze({
        task: requestPath('workflow-b-task.txt'),
        approve: requestPath('workflow-b-approve.txt'),
        'record-only': requestPath('workflow-b-record-only.txt'),
        recover: requestPath('workflow-b-recover.txt'),
      }),
      query: 'empty nightly export deliveries after vendor format change',
      expectedProviderResults: 2,
      runId: 'wf-b-run-001',
      artifactId: 'wf-b-artifact-verdict',
      artifactFileName: 'wf-b-triage-verdict.md',
      feedbackId: 'wf-b-feedback-001',
      feedbackSignal: 'negative' as const,
      feedbackSummary:
        'A precedent was marked applies-as-is but the field mapping differed; the verdict needed the exact mismatch recorded.',
      decisionId: 'wf-b-decision-approve',
      priorRunIds: Object.freeze(['wf-b-prior-run-1', 'wf-b-prior-run-2', 'wf-b-prior-run-3', 'wf-b-prior-run-4']),
      requestSummary: 'Triage request: classify impact, attach precedent, name one owner; no vendor contact.',
      authoredDraftPath: join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'drafts', 'workflow-b-candidate.json'),
      lessonId: 'verify-precedent-fix-against-live-signature',
      lessonScopeKey: 'plan:ops/vendor-support#ticket-triage',
      lessonRelativePath:
        'functions/ops/agents/vendor-support/playbook/verify-precedent-fix-against-live-signature.md',
      seedsBlock: 'b' as const,
    }),
  });

export function derivedFiltersA(): DerivedFiltersA {
  return Object.freeze({
    query: REPRESENTATIVE_WORKFLOWS.a.query,
    lookback_hours: 24,
    require_canonical_url: true,
  });
}

export function derivedFiltersB(): DerivedFiltersB {
  return Object.freeze({
    vendor_role: 'analytics-data-vendor',
    signature: 'empty nightly export after format change',
    limit: 8,
  });
}

// ---------------------------------------------------------------------------
// Fixture loading
// ---------------------------------------------------------------------------

export type WorkflowSeedRevision = Readonly<{ fixtureVersionKey: string; body: string }>;

export type WorkflowSeedLabel = Readonly<{
  workspace: string;
  function?: string;
  agent?: string;
  plan?: string;
}>;

export type WorkflowSeed = Readonly<{
  stableKey: string;
  labels: readonly WorkflowSeedLabel[];
  privacy: 'public' | 'internal' | 'secret';
  trust: string;
  finalDisposition: 'current' | 'tombstoned';
  revisions: readonly WorkflowSeedRevision[];
}>;

export function loadWorkflowSeeds(): Readonly<Record<WorkflowKey, readonly WorkflowSeed[]>> {
  const parsed = JSON.parse(
    readFileSync(join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'brain-seeds.json'), 'utf8'),
  ) as { workflows: Record<WorkflowKey, WorkflowSeed[]> };
  return parsed.workflows;
}

export type AuthoredCandidateContent = Readonly<{
  lessonScopeKey: string;
  lessonId: string;
  lessonPurpose: string;
  lessonBody: string;
  expectedEffect: string;
}>;

export function loadAuthoredCandidate(workflow: RepresentativeWorkflow): AuthoredCandidateContent {
  const parsed = JSON.parse(readFileSync(workflow.authoredDraftPath, 'utf8')) as Record<string, string>;
  return Object.freeze({
    lessonScopeKey: parsed['lessonScopeKey']!,
    lessonId: parsed['lessonId']!,
    lessonPurpose: parsed['lessonPurpose']!,
    lessonBody: parsed['lessonBody']!,
    expectedEffect: parsed['expectedEffect']!,
  });
}

// §12-A3: the complete DreamCandidateDraft is built at runtime from
// `dream status --json` plus the authored content, citing the LAST FEEDBACK
// record only — whose observation ordinal equals the status frontier, the
// supported derivation (cli-dream-lifecycle.test.ts:391).
export function buildCandidateDraft(
  status: Record<string, unknown>,
  authored: AuthoredCandidateContent,
  options: Readonly<{ feedbackId: string; envelope: HostEnvelope; sessionId: string }>,
): Record<string, unknown> {
  const policy = status['policy'] as { version: string; fingerprint: string };
  const watermark = status['watermark'] as { ordinal: number };
  const frontier = status['frontier'] as { ordinal: number };
  const evidence = status['evidence'] as { completed_runs: number; feedback_records: number };
  return {
    readiness_key: status['readiness_key'],
    scopeKey: (status['scope'] as { key: string }).key,
    lessonScopeKey: authored.lessonScopeKey,
    lessonId: authored.lessonId,
    draftedByAgentId: 'dreamer',
    lessonPurpose: authored.lessonPurpose,
    lessonBody: authored.lessonBody,
    expectedEffect: authored.expectedEffect,
    conflictingSurvey: 'none-found',
    counterexampleSurvey: 'none-found',
    policyVersion: policy.version,
    policyFingerprint: policy.fingerprint,
    watermarkOrdinal: watermark.ordinal,
    frontierOrdinal: frontier.ordinal,
    consumedCompletedRuns: evidence.completed_runs,
    consumedFeedbackRecords: evidence.feedback_records,
    supersedesCandidateId: null,
    privacyClass: 'internal',
    citations: [
      {
        role: 'supporting',
        evidenceKind: 'feedback',
        runId: null,
        feedbackId: options.feedbackId,
        observationOrdinal: frontier.ordinal,
      },
    ],
    actor: {
      actorId: 'dreamer',
      assurance: 'host-attested',
      host: options.envelope,
      sessionId: options.sessionId,
    },
    provenance: {},
  };
}

// ---------------------------------------------------------------------------
// Provider invocation (the host-executed external skill, simulated)
// ---------------------------------------------------------------------------

export type ProviderInvocation = Readonly<{
  status: number;
  stdout: string;
  stderr: string;
  results: readonly Record<string, unknown>[];
}>;

export function invokeProvider(
  workflow: RepresentativeWorkflow,
  env: Readonly<Record<string, string>>,
  overrides: Readonly<{ filtersA?: DerivedFiltersA; filtersB?: DerivedFiltersB }> = {},
): ProviderInvocation {
  const executable = join(workflow.providerDir, workflow.providerExecutable);
  let result;
  if (workflow.surface === 'stdio-json-rpc') {
    const filters = overrides.filtersA ?? derivedFiltersA();
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'search',
      params: {
        query: filters.query,
        lookback_hours: filters.lookback_hours,
        require_canonical_url: filters.require_canonical_url,
      },
    };
    result = spawnSync(process.execPath, [executable], {
      input: JSON.stringify(request),
      encoding: 'utf8',
      env: { ...env },
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } else {
    const filters = overrides.filtersB ?? derivedFiltersB();
    result = spawnSync(
      process.execPath,
      [
        executable,
        '--vendor-role',
        filters.vendor_role,
        '--signature',
        filters.signature,
        '--limit',
        String(filters.limit),
      ],
      { encoding: 'utf8', env: { ...env }, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
  }
  const stdout = result.stdout ?? '';
  let rows: Record<string, unknown>[] = [];
  if ((result.status ?? -1) === 0 && stdout.length > 0) {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    rows =
      workflow.surface === 'stdio-json-rpc'
        ? ((parsed['result'] as { results: Record<string, unknown>[] }).results ?? [])
        : ((parsed['results'] as Record<string, unknown>[]) ?? []);
  }
  return Object.freeze({
    status: result.status ?? -1,
    stdout,
    stderr: result.stderr ?? '',
    results: Object.freeze(rows),
  });
}

// ---------------------------------------------------------------------------
// Deterministic artifact rendering (what the "host" returns to the human)
// ---------------------------------------------------------------------------

export function renderWorkflowArtifact(
  workflow: RepresentativeWorkflow,
  results: readonly Record<string, unknown>[],
): string {
  if (workflow.key === 'a') {
    const filters = derivedFiltersA();
    const lines = [
      '# Reply opportunity shortlist',
      '',
      '## Derived filter audit trail',
      '',
      `- query: ${filters.query}`,
      `- lookback_hours: ${filters.lookback_hours} (agent guidance: begin with a twenty-four hour lookback)`,
      `- require_canonical_url: ${filters.require_canonical_url} (workspace rule: require a canonical public URL for every result)`,
      '',
      '## Qualified opportunities',
      '',
      ...results.map(
        (row) => `- ${String(row['canonical_url'])} — ${String(row['author'])}: ${String(row['relevance_reason'])}`,
      ),
      '',
      'No external write was performed.',
      '',
    ];
    return lines.join('\n');
  }
  const filters = derivedFiltersB();
  const lines = [
    '# Triage verdict',
    '',
    '## Impact',
    '',
    '- class: customer-visible (two customer dashboards are stale)',
    '- justifying sentence: "two customer dashboards are stale."',
    '',
    '## Precedent search audit trail',
    '',
    `- vendor_role: ${filters.vendor_role}`,
    `- signature: ${filters.signature}`,
    `- limit: ${filters.limit} (plan cap precedent-candidates.maximum)`,
    '',
    '## Precedent',
    '',
    ...results.map(
      (row) =>
        `- ${String(row['ticket_id'])} (${String(row['resolved_at'])}): ${String(row['failure_signature'])} — accepted fix: ${String(row['accepted_fix'])} — verdict: applies-as-is`,
    ),
    '',
    '## Owner',
    '',
    '- single owner: support rotation lead',
    '- date: within one business day of this verdict',
    '',
    'No vendor contact, spend commitment, or ticket closure happened during triage.',
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Evidence payload builders (now-relative timestamps from a scenario anchor)
// ---------------------------------------------------------------------------

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isoAt(anchorMs: number, offsetMs: number): string {
  return new Date(anchorMs + offsetMs).toISOString();
}

export function buildPriorRunPayload(
  workflow: RepresentativeWorkflow,
  index: number,
  anchorMs: number,
  envelope: HostEnvelope,
  sessionId: string,
): Record<string, unknown> {
  const dayMs = 86_400_000;
  const startedAt = isoAt(anchorMs, -(index + 1) * 2 * dayMs);
  const completedAt = isoAt(anchorMs, -(index + 1) * 2 * dayMs + 240_000);
  return {
    runId: workflow.priorRunIds[index]!,
    functionId: workflow.functionId,
    agentId: workflow.agentId,
    planId: workflow.planId,
    host: envelope,
    hostVersion: envelope === 'claude' ? '2.0.0' : '0.30.0',
    requestSummary: `Seeded prior ${workflow.key === 'a' ? 'discovery' : 'triage'} run ${index + 1}.`,
    requestHash: `sha256:${sha256Hex(`wf-${workflow.key}-prior-request-${index + 1}`)}`,
    startedAt,
    completedAt,
    outcome: 'succeeded',
    privacy: 'internal',
    trust: 'host-asserted',
    sources: [],
    tools: [],
    actor: {
      actorId: `${envelope}-session`,
      assurance: 'host-attested',
      host: envelope,
      sessionId,
    },
    provenance: { fixture: 'representative-workflows', role: 'prior-run' },
  };
}

export function buildRunPayload(options: Readonly<{
  workflow: RepresentativeWorkflow;
  anchorMs: number;
  envelope: HostEnvelope;
  sessionId: string;
  requestHash: string;
  citedSourceVersionIds: readonly string[];
  providerResultCount: number;
  outcome?: 'succeeded' | 'failed';
}>): Record<string, unknown> {
  const { workflow } = options;
  return {
    runId: workflow.runId,
    functionId: workflow.functionId,
    agentId: workflow.agentId,
    planId: workflow.planId,
    host: options.envelope,
    hostVersion: options.envelope === 'claude' ? '2.0.0' : '0.30.0',
    requestSummary: workflow.requestSummary,
    requestHash: options.requestHash,
    startedAt: isoAt(options.anchorMs, -600_000),
    completedAt: isoAt(options.anchorMs, -300_000),
    outcome: options.outcome ?? 'succeeded',
    privacy: 'internal',
    trust: 'host-asserted',
    sources: options.citedSourceVersionIds.map((sourceVersionId) => ({
      kind: 'brain-source-version',
      sourceVersionId,
    })),
    tools: [
      {
        toolUseId: workflow.toolUseId,
        skillRef: workflow.skillRef,
        summary: `${options.providerResultCount} results returned under the derived filters.`,
      },
    ],
    actor: {
      actorId: `${options.envelope}-session`,
      assurance: 'host-attested',
      host: options.envelope,
      sessionId: options.sessionId,
    },
    provenance: { fixture: 'representative-workflows', workflow: workflow.key },
  };
}

export function buildArtifactPayload(options: Readonly<{
  workflow: RepresentativeWorkflow;
  artifactBytes: Buffer;
  envelope: HostEnvelope;
  sessionId: string;
}>): Record<string, unknown> {
  const { workflow } = options;
  return {
    runId: workflow.runId,
    artifactId: workflow.artifactId,
    sha256: sha256Hex(options.artifactBytes),
    byteLength: options.artifactBytes.length,
    mediaType: 'text/markdown',
    pointer: {
      kind: 'external',
      locator: { store: 'workspace-file', path: `artifacts/${workflow.artifactFileName}` },
    },
    privacy: 'internal',
    trust: 'host-asserted',
    actor: {
      actorId: `${options.envelope}-session`,
      assurance: 'host-attested',
      host: options.envelope,
      sessionId: options.sessionId,
    },
    provenance: { fixture: 'representative-workflows', workflow: workflow.key },
  };
}

export function buildFeedbackPayload(options: Readonly<{
  workflow: RepresentativeWorkflow;
  envelope: HostEnvelope;
  sessionId: string;
}>): Record<string, unknown> {
  const { workflow } = options;
  return {
    feedbackId: workflow.feedbackId,
    runId: workflow.runId,
    signal: workflow.feedbackSignal,
    summary: workflow.feedbackSummary,
    privacy: 'internal',
    trust: 'host-asserted',
    actor: {
      actorId: `${options.envelope}-session`,
      assurance: 'host-attested',
      host: options.envelope,
      sessionId: options.sessionId,
    },
    provenance: { fixture: 'representative-workflows', workflow: workflow.key },
  };
}

export function buildDecisionPayload(options: Readonly<{
  workflow: RepresentativeWorkflow;
  action: Readonly<{ target: string; effect: string; scope: string; action_digest: string }>;
  anchorMs: number;
  envelope: HostEnvelope;
}>): Record<string, unknown> {
  const { workflow } = options;
  return {
    decisionId: workflow.decisionId,
    action: {
      target: options.action.target,
      effect: options.action.effect,
      scope: options.action.scope,
      params: {},
    },
    actionSummary: `approve the drafted ${workflow.key === 'a' ? 'discovery' : 'triage'} lesson`,
    requestedDecision: 'approval',
    answer: 'approved',
    privacy: 'internal',
    trust: 'host-asserted',
    actor: {
      actorId: 'human',
      assurance: 'human-confirmed',
      decisionId: workflow.decisionId,
      actionDigest: options.action.action_digest,
    },
    decidedAt: isoAt(options.anchorMs, -60_000),
    hostProvenance: { host: options.envelope },
  };
}

// ---------------------------------------------------------------------------
// Workspace + Brain preparation (the production bootstrap path)
// ---------------------------------------------------------------------------

const ROSTER_BIN = resolve(REPOSITORY_ROOT, 'src', 'bin', 'roster.ts');

export type RosterSpawn = Readonly<{
  status: number;
  stdout: string;
  stderr: string;
}>;

export function spawnRoster(
  args: readonly string[],
  options: Readonly<{ cwd: string; env: Readonly<Record<string, string>>; input?: string }>,
): RosterSpawn {
  const capture = runCapturedProcess({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', ROSTER_BIN, ...args],
    cwd: options.cwd,
    env: options.env,
    ...(options.input === undefined ? {} : { input: options.input }),
    timeoutMs: 120_000,
  });
  return Object.freeze({
    status: capture.status ?? -1,
    stdout: capture.stdout,
    stderr: capture.stderr,
  });
}

export type WorkflowEnvelopeEnv = Readonly<Record<string, string>>;

// The #371 empirical host deltas. Every turn spawn rebuilds its environment
// from this closed allowlist — nothing from the parent process env except PATH.
export function envelopeEnv(options: Readonly<{
  envelope: HostEnvelope;
  home: string;
  tmp: string;
  brainUrl?: string;
  adminUrl?: string;
  providerLog?: string;
  codexHome?: string;
}>): WorkflowEnvelopeEnv {
  const env: Record<string, string> = {
    HOME: options.home,
    TMPDIR: options.tmp,
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  };
  if (options.envelope === 'claude') {
    env['CLAUDECODE'] = '1';
    env['TZ'] = 'UTC';
    env['LANG'] = 'C';
  } else {
    env['CODEX_HOME'] = options.codexHome ?? join(options.home, '.codex');
    env['TZ'] = 'Asia/Tokyo';
    env['LANG'] = 'en_US.UTF-8';
  }
  if (options.brainUrl !== undefined) env['ROSTER_BRAIN_URL'] = options.brainUrl;
  if (options.adminUrl !== undefined) env['ROSTER_BRAIN_ADMIN_URL'] = options.adminUrl;
  if (options.providerLog !== undefined) env['ROSTER_WORKFLOW_PROVIDER_LOG'] = options.providerLog;
  return Object.freeze(env);
}

export type SeedIngestRecord = Readonly<{ sourceVersionId: string; chunkIds: readonly string[] }>;

export type SeedIngestIndex = Readonly<{
  byStableKey: ReadonlyMap<string, Readonly<{ finalVersionId: string; revisions: ReadonlyMap<string, SeedIngestRecord> }>>;
  byRevisionKey: ReadonlyMap<string, SeedIngestRecord>;
}>;

export type PreparedWorkflowScenario = Readonly<{
  workflow: RepresentativeWorkflow;
  envelope: HostEnvelope;
  root: string;
  db: FreshDb;
  runtimeRoleName: string;
  runtimePassword: string;
  runtimeUrl: string;
  adminPool: VerifiedBrainPool;
  objectStore: BrainObjectStore & BrainObjectReader;
  seedIndex: SeedIngestIndex;
  anchorMs: number;
  physicalStore: 'in-memory' | 'minio';
  cleanup: () => Promise<void>;
}>;

function runtimeUrlOf(adminUrl: string, roleName: string, password: string): string {
  const parsed = new URL(adminUrl);
  return `${parsed.protocol}//${roleName}:${password}@${parsed.host}${parsed.pathname}`;
}

async function dropDerivedRoleQuiet(roleName: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(roleName)) return;
  const client = new pg.Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [roleName]);
    if ((exists.rowCount ?? 0) === 0) return;
    await client.query(`REVOKE "${roleName}" FROM CURRENT_USER`).catch(() => undefined);
    await client.query(`DROP ROLE "${roleName}"`).catch(() => undefined);
  } finally {
    await client.end();
  }
}

// Seeds are ingested through the production extraction pipeline against the
// prepared database. NOTE (recorded in DEVIATIONS): the plan named
// `createRetrievalCorpus` as the substrate, but that helper bootstraps the
// runtime role with a NON-default role base (brain-retrieval-corpus.ts:71
// passes `runtimeRole: db.role`), and every `brain record`/`dream` CLI verb
// derives its expected role from the DEFAULT base and refuses anything else
// (connect.ts:103 'role-mismatch'). The scenarios therefore bootstrap through
// the production `roster brain init` CLI path — the exact
// cli-dream-lifecycle.test.ts posture — which is strictly higher fidelity.
export async function prepareWorkflowScenario(options: Readonly<{
  workflow: RepresentativeWorkflow;
  envelope: HostEnvelope;
  sessionId: string;
}>): Promise<PreparedWorkflowScenario> {
  const { workflow, envelope } = options;
  const fixture = buildContextGoldWorkspace({ registry: 'brain' });
  const root = fixture.root;
  const db = await createFreshDb();
  const registry = parseWorkspaceRegistry(readFileSync(join(root, 'roster.yaml'), 'utf8'));
  const workspaceId = registry.workspace_id;
  const runtimeRoleName = deriveWorkspaceRuntimeRoleName(workspaceId);
  const runtimePassword = `Aa0_${randomBytes(32).toString('base64url')}-A1_`;
  const runtimeUrl = runtimeUrlOf(db.url, runtimeRoleName, runtimePassword);

  const installed = installV2ProjectActivation({ root, host: envelope });
  if (!installed.ok) {
    throw new Error(`activation install failed: ${JSON.stringify(installed.diagnostics)}`);
  }
  spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });

  const prepEnv = envelopeEnv({
    envelope,
    home: mkdtempSync(join(tmpdir(), 'roster-wf-prep-home-')),
    tmp: mkdtempSync(join(tmpdir(), 'roster-wf-prep-tmp-')),
    brainUrl: runtimeUrl,
    adminUrl: db.url,
  });
  const init = spawnRoster(['brain', 'init', '--json'], { cwd: root, env: prepEnv });
  if (init.status !== 0) {
    throw new Error(`brain init failed (${init.status}): ${init.stdout}${init.stderr}`);
  }

  const authority = deriveBrainWorkspaceAuthority(workspaceId, registry.brain!);
  const adminPool = createVerifiedBrainPool({ connectionString: db.url, authority });
  const objectStore: BrainObjectStore & BrainObjectReader = HAS_TEST_S3
    ? await createMinioTransportStore(registry.brain!, freshMinioBucketName())
    : new MemoryBrainObjectStore(authority.namespaceFingerprint);
  const activation = requireBrainActivation({ pool: adminPool, objectStore });

  const seeds = loadWorkflowSeeds()[workflow.seedsBlock];
  const byStableKey = new Map<string, { finalVersionId: string; revisions: Map<string, SeedIngestRecord> }>();
  const byRevisionKey = new Map<string, SeedIngestRecord>();
  for (const seed of seeds) {
    const revisions = new Map<string, SeedIngestRecord>();
    let sourceId = '';
    let finalVersionId = '';
    for (const revision of seed.revisions) {
      const result = await ingestAndExtractBrainSource(activation, {
        requestKey: `${seed.stableKey}:${revision.body.length}`,
        source: { kind: 'inline-text', stableKey: seed.stableKey },
        bytes: Buffer.from(revision.body, 'utf8'),
        labels: seed.labels.map((label) => ({ ...label })),
        privacy: seed.privacy,
        trust: seed.trust as never,
        actor: {
          actorId: 'representative-workflows',
          assurance: 'host-attested',
          host: envelope,
          sessionId: options.sessionId,
        },
        mediaType: 'text/markdown',
        provenance: { fixture: 'representative-workflows', request_key: `${seed.stableKey}:${revision.body.length}` },
      });
      const chunks = await adminPool.query<{ chunk_id: string }>(
        `SELECT chunk_id FROM brain.current_source_chunks
          WHERE source_version_id = $1 ORDER BY chunk_index`,
        [result.ingest.sourceVersionId],
      );
      const record: SeedIngestRecord = Object.freeze({
        sourceVersionId: result.ingest.sourceVersionId,
        chunkIds: Object.freeze(chunks.rows.map((row) => row.chunk_id)),
      });
      revisions.set(revision.fixtureVersionKey, record);
      byRevisionKey.set(revision.fixtureVersionKey, record);
      sourceId = result.ingest.sourceId;
      finalVersionId = result.ingest.sourceVersionId;
    }
    if (seed.finalDisposition === 'tombstoned') {
      await tombstoneBrainSource(adminPool, {
        sourceId,
        requestKey: `representative-workflows-tombstone-${seed.stableKey}`,
        actor: {
          actorId: 'representative-workflows',
          assurance: 'host-attested',
          host: envelope,
          sessionId: options.sessionId,
        },
        reason: 'workflow fixture tombstone',
        provenance: { fixture: 'representative-workflows' },
      });
    }
    byStableKey.set(seed.stableKey, { finalVersionId, revisions });
  }

  const anchorMs = Date.now();
  // Prior evidence arrives over the SAME CLI surface a host would use.
  for (let index = 0; index < workflow.priorRunIds.length; index++) {
    const payload = buildPriorRunPayload(workflow, index, anchorMs, envelope, options.sessionId);
    const file = `prior-run-${index + 1}.json`;
    writeFileSync(join(root, file), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    const recorded = spawnRoster(['brain', 'record', 'run', '--file', file, '--json'], {
      cwd: root,
      env: prepEnv,
    });
    if (recorded.status !== 0) {
      throw new Error(`prior run record failed: ${recorded.stdout}${recorded.stderr}`);
    }
    rmSync(join(root, file), { force: true });
  }

  return Object.freeze({
    workflow,
    envelope,
    root,
    db,
    runtimeRoleName,
    runtimePassword,
    runtimeUrl,
    adminPool,
    objectStore,
    seedIndex: Object.freeze({ byStableKey, byRevisionKey }),
    anchorMs,
    physicalStore: HAS_TEST_S3 ? ('minio' as const) : ('in-memory' as const),
    cleanup: async () => {
      await adminPool.end().catch(() => undefined);
      try {
        objectStore.close();
      } catch {
        /* already closed */
      }
      fixture.cleanup();
      await db.drop();
      await dropDerivedRoleQuiet(runtimeRoleName);
    },
  });
}

// ---------------------------------------------------------------------------
// Sanitization helpers shared by the suite
// ---------------------------------------------------------------------------

// Forbidden in every human request: the product name, fixture identities, and
// provider mechanics (the seeded-host-learning-loop request discipline).
export const REQUEST_FORBIDDEN_PATTERNS: readonly RegExp[] = Object.freeze([
  /roster/iu,
  /sorquith/iu,
  /torlvesk/iu,
  /vantmoor/iu,
  /spilloak/iu,
  /wrenlatch/iu,
  /context-gold/iu,
  /json-?rpc/iu,
  /\bstdio\b/iu,
  /\bargv\b/iu,
  /\.mjs\b/iu,
  /\bnode\b/iu,
  /https?:\/\//iu,
]);

export function assertNoSecretResidue(
  label: string,
  text: string,
  needles: readonly Readonly<{ name: string; value: string }>[],
): void {
  for (const needle of needles) {
    if (needle.value.length > 0 && text.includes(needle.value)) {
      throw new Error(`${label} leaks ${needle.name}`);
    }
  }
}

export function secretNeedlesFor(prepared: PreparedWorkflowScenario): readonly Readonly<{
  name: string;
  value: string;
}>[] {
  return Object.freeze([
    Object.freeze({ name: 'the runtime password', value: prepared.runtimePassword }),
    Object.freeze({ name: 'the runtime PG URL', value: prepared.runtimeUrl }),
    Object.freeze({ name: 'the admin PG URL', value: prepared.db.url }),
    Object.freeze({ name: 'AWS_SECRET_ACCESS_KEY', value: process.env['AWS_SECRET_ACCESS_KEY'] ?? '' }),
  ]);
}

export { canonicalJson };
