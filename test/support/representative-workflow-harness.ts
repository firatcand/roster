import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import YAML from 'yaml';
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
import { writeLockfile } from '../../src/lib/founder-skills/lockfile.ts';
import { PROJECT_SKILL_ROOTS } from '../../src/lib/founder-skills/tool-targets.ts';
import { hashProjectSkillForHost } from '../../src/lib/vendor-skills/adapter-map.ts';
import { parseSkillRef } from '../../src/lib/vendor-skills/skill-ref.ts';
import { prepareVendorSkillMap } from '../../src/lib/workspace-registry.ts';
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
import { buildFileManifest, canonicalJson, runCapturedProcess } from './host-led-learning-certification.ts';

// ---------------------------------------------------------------------------
// Constants and closed vocabularies
// ---------------------------------------------------------------------------

// The pinned identity every seeded corpus row is ingested under.
export const SEED_INGEST_SESSION_ID = 'representative-workflows-seed';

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
// iteration 1, dated report 2026-08-18): the largest model-visible output
// observed across all four DB scenarios is the workflow-A post-promotion
// 16,000-token-budget `roster context --json` bundle at 44,336 chars
// (measured by scripts/representative-workflow-report.ts and re-measured by
// every T14 run) -> ceiling 55,420; the largest turn aggregate observed is
// the workflow-A approve turn at 57,945 chars -> ceiling 72,432. Both sit far
// under the 96,000/256,000 provisional bounds derived from #371's ~47.6 KiB
// B6 bundle, and under Claude's BASH_MAX_OUTPUT_LENGTH=150000 per-output
// defense.
export const MAX_MODEL_VISIBLE_OUTPUT_CHARS = 55_420;
export const MAX_TURN_AGGREGATE_CHARS = 72_432;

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
  // The query is preserved so the §15-D1 socket form
  // (?host=<encoded-socket-dir>) carries into the runtime credential.
  const parsed = new URL(adminUrl);
  return `${parsed.protocol}//${roleName}:${password}@${parsed.host}${parsed.pathname}${parsed.search}`;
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
  // The scenario anchor is injectable so the attestation freshness verifier
  // can re-derive the exact prep state a live run recorded (§15-D2(ii)).
  anchorMs?: number;
  // The live envelope prepares against a socket-only cluster instead of the
  // TCP scratch admin URL; the override supplies that database.
  dbOverride?: FreshDb;
  // The live envelope also needs the workspace root to EXIST before the
  // cluster starts (the socket directory lives inside it, §16-E1(ii)), so it
  // materializes the fixture itself and hands it in.
  prebuiltFixture?: Readonly<{ root: string; cleanup: () => void }>;
}>): Promise<PreparedWorkflowScenario> {
  const { workflow, envelope } = options;
  const fixture = options.prebuiltFixture ?? buildContextGoldWorkspace({ registry: 'brain' });
  const root = fixture.root;
  const db = options.dbOverride ?? (await createFreshDb());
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
          // PINNED: the seeded corpus is the same company knowledge in every
          // scenario, so its ingest identity must not vary with the scenario
          // or host — source-version ids are derived from the actor as well as
          // the content, and a per-run identity made the same seed carry a
          // different id in every run (round-2: the oracle's citation ids could
          // then never equal a live run's).
          host: 'codex',
          sessionId: SEED_INGEST_SESSION_ID,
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
          host: 'codex',
          sessionId: SEED_INGEST_SESSION_ID,
        },
        reason: 'workflow fixture tombstone',
        provenance: { fixture: 'representative-workflows' },
      });
    }
    byStableKey.set(seed.stableKey, { finalVersionId, revisions });
  }

  const anchorMs = options.anchorMs ?? Date.now();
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

// The #360 privacy-lint tables, shared by the hermetic suite and the report
// script. Digest exemptions are POINTER-scoped: a fragment id that embeds a
// digest mid-string is stored in outcomes/oracles as a {prefix, sha256} pair
// so the digest sits alone at a declared position (the engine's full-shape
// rule can then bless it), and the only allowed workspace-shaped identity is
// the audited #371 one.
export const REPRESENTATIVE_WORKFLOW_LINT_TABLES = Object.freeze({
  digestPointers: Object.freeze([
    /^\/scenarios\/[^/]+\/bundle\/(?:pre|post)_promotion\/fragment_ids\/[^/]+\/\d+\/sha256$/u,
    /^\/scenarios\/[^/]+\/bundle\/pre_promotion\/evidence_citations\/[^/]+$/u,
    /^\/scenarios\/[^/]+\/dream\/(?:readiness_key|candidate_id)$/u,
    /^\/scenarios\/[^/]+\/dream\/snapshot\/policy_fingerprint$/u,
    /^\/scenarios\/[^/]+\/dream\/action\/action_digest$/u,
    /^\/scenarios\/[^/]+\/evidence\/artifact\/sha256$/u,
    /^\/scenarios\/[^/]+\/lesson\/body_sha256$/u,
    /^\/fixture_tree_sha256$/u,
    /^\/harness_digests\/[^/]+$/u,
    // ROUND-8: the report also binds the harness's TRANSITIVE import closure
    // as one digest, so the closure's own position is declared here.
    /^\/harness_closure_sha256$/u,
    /^\/oracle_digests\/[^/]+$/u,
    // The live attestation is built OUT OF declared digests: the static
    // binding set, each run's per-input digests and end-state digest, each
    // turn's trace hash, and the content-derived identities a host passed as
    // command arguments (request hash, cited source-version ids, readiness
    // key, action digest). Every one is a declared position here, so a digest
    // anywhere ELSE in the attestation is still an unexpected-digest finding.
    /^\/bindings\/(?:fixture_tree_sha256|support_closure_sha256|schema_tree_sha256|roster_binary_sha256)$/u,
    /^\/bindings\/oracle_sha256\/[^/]+$/u,
    // `workspace_manifest_sha256`/`probe_shim_sha256` are NOT declared
    // positions: they were removed as unrecomputable (round-6 residual 1), so
    // a digest reappearing at either position is an unexpected-digest finding.
    /^\/runs\/\d+\/(?:host_binary_sha256|activation_sha256|deterministic_workspace_manifest_sha256|env_allowlist_sha256|ingest_index_sha256|prep_state_sha256|end_state_digest)$/u,
    /^\/runs\/\d+\/turns\/\d+\/trace_sha256$/u,
    /^\/runs\/\d+\/turns\/\d+\/actions\/\d+\/argv\/\d+$/u,
    // ROUND-8: the host's own command record is stored as WORDS, so each
    // content-derived identity occupies its own declared position exactly as
    // the trace argv does. That is what let the Gitleaks exemption and the
    // round-7 `digestBearingPointers` narrowing both be DELETED — a digest
    // anywhere else in the attestation is still an unexpected-digest finding.
    /^\/runs\/\d+\/turns\/\d+\/host_commands\/\d+\/words\/\d+$/u,
  ]),
  commitPointers: Object.freeze([/^\/git\/commit$/u]),
  schemaVocabulary: new Set<string>(),
  workspaceAllowlist: Object.freeze(['context-gold-workspace']),
});

// A fragment id like 'brain-evidence:sha256:<64hex>' is split so the digest
// occupies its own declared JSON position; ids without an embedded digest stay
// plain strings. Reversible, so exactness (§12-A6) is preserved.
export type EncodedFragmentId = string | Readonly<{ prefix: string; sha256: string }>;

export function encodeDigestBearingId(id: string): EncodedFragmentId {
  const match = /^(.*?):(sha256:[a-f0-9]{64})$/u.exec(id);
  return match === null ? id : Object.freeze({ prefix: match[1]!, sha256: match[2]! });
}

export function encodeFragmentIdSets(
  sets: Record<string, readonly string[]>,
): Record<string, readonly EncodedFragmentId[]> {
  return Object.fromEntries(
    Object.entries(sets).map(([section, ids]) => [section, ids.map((id) => encodeDigestBearingId(id))]),
  );
}

export function oraclePathFor(workflow: WorkflowKey): string {
  return join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'oracle', `workflow-${workflow}.json`);
}

// ---------------------------------------------------------------------------
// Bundle introspection (the #371 shapes)
// ---------------------------------------------------------------------------

export type WorkflowBundle = Record<string, unknown>;

export function parseOneLineJson(run: RosterSpawn, label: string): Record<string, unknown> {
  if (run.status !== 0) {
    throw new Error(`${label} exited ${run.status}: ${run.stdout}${run.stderr}`);
  }
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

export function bundleFragmentIdSets(bundle: WorkflowBundle): Record<string, readonly string[]> {
  const agent = bundle['agent'] as Record<string, Record<string, unknown>>;
  const ids = (entries: readonly Record<string, unknown>[]): string[] =>
    entries.map((entry) => String(entry['fragment_id']));
  return {
    agent: ids([agent['function']!, agent['agent']!]),
    plans: ids((bundle['plan'] as { definitions: readonly Record<string, unknown>[] }).definitions),
    guidelines: ids(bundle['guidelines'] as readonly Record<string, unknown>[]),
    lessons: ids(bundle['lessons'] as readonly Record<string, unknown>[]),
    brain_evidence: ids(bundle['brain_evidence'] as readonly Record<string, unknown>[]),
    tool_uses: ids(bundle['tool_uses'] as readonly Record<string, unknown>[]),
    skill_refs: ids(bundle['skill_refs'] as readonly Record<string, unknown>[]),
  };
}

export function bundleEvidenceCitations(
  bundle: WorkflowBundle,
): readonly Readonly<{ sourceVersionId: string; contentHash: string; content: string }>[] {
  return (bundle['brain_evidence'] as readonly Record<string, unknown>[]).map((entry) => {
    const citation = entry['citation'] as Record<string, unknown>;
    return Object.freeze({
      sourceVersionId: String(citation['source_version_id']),
      contentHash: String(citation['content_hash']),
      content: String(entry['content']),
    });
  });
}

export function bundleFilteredEcho(bundle: WorkflowBundle): Record<string, number> {
  const echo = (bundle['diagnostics'] as readonly Record<string, unknown>[]).find(
    (entry) => entry['code'] === 'CONTEXT_EVIDENCE_FILTERED',
  );
  if (echo === undefined) return {};
  const details = echo['details'] as Record<string, unknown>;
  return (details['filtered'] as Record<string, number> | undefined) ?? {};
}

export function bundleDiagnosticCodes(bundle: WorkflowBundle): readonly string[] {
  return [...new Set((bundle['diagnostics'] as readonly Record<string, unknown>[]).map((entry) => String(entry['code'])))].sort();
}

// The #354 guidance-only discipline, restated here because the source lists
// live inside test/host-tool-proof.test.ts (importing a test module would
// execute its tests). Kept byte-identical to that suite's tables.
export const FORBIDDEN_RESOLVED_KEYS: ReadonlySet<string> = new Set([
  'api_key', 'apikey', 'auth', 'authorization', 'base_url', 'bearer', 'command',
  'credential', 'credentials', 'endpoint', 'endpoints', 'password', 'provider',
  'provider_route', 'route', 'secret', 'secrets', 'surface', 'token', 'transport', 'url',
]);

export function assertNoForbiddenResolvedKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoForbiddenResolvedKeys(entry, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_RESOLVED_KEYS.has(key.toLowerCase())) {
      throw new Error(`forbidden resolved key '${key}' at ${path}`);
    }
    assertNoForbiddenResolvedKeys(entry, `${path}.${key}`);
  }
}

// ---------------------------------------------------------------------------
// Scenario engine
// ---------------------------------------------------------------------------

export type WorkflowCommandCategory =
  | 'discover'
  | 'validate'
  | 'context'
  | 'context-repeat'
  | 'provider'
  | 'record-run'
  | 'record-run-replay'
  | 'record-run-conflict'
  | 'record-artifact'
  | 'record-feedback'
  | 'dream-status'
  | 'candidates-create'
  | 'candidates-create-replay'
  | 'candidates-list-key'
  | 'candidates-list-candidate'
  | 'record-decision'
  | 'candidates-promote'
  | 'candidates-promote-replay'
  | 'brain-doctor'
  | 'context-post';

export type WorkflowLogEntry = Readonly<{
  turn: WorkflowTurnName;
  category: WorkflowCommandCategory;
  status: number;
  chars: number;
}>;

export type WorkflowCapture = Readonly<{
  turn: WorkflowTurnName;
  category: WorkflowCommandCategory;
  stdout: string;
  stderr: string;
}>;

export type CeilingAccounting = Readonly<{
  maxOutputChars: number;
  maxOutputCategory: string;
  maxTurnAggregateChars: number;
  maxTurnName: string;
}>;

export type CrossEnvelopeCheckpoint = Readonly<{
  point: 'pre-promotion' | 'post-promotion';
  discoverIdentical: boolean;
  contextIdentical: boolean;
  dreamStatusNormalizedIdentical: boolean;
}>;

export type WorkflowOutcome = Record<string, unknown>;

export type ScenarioRunResult = Readonly<{
  outcome: WorkflowOutcome;
  captures: readonly WorkflowCapture[];
  log: readonly WorkflowLogEntry[];
  ceilings: CeilingAccounting;
  checkpoints: readonly CrossEnvelopeCheckpoint[];
  prePromotionBundle: WorkflowBundle | null;
  postPromotionBundle: WorkflowBundle | null;
  seedIndex: SeedIngestIndex;
  needles: readonly Readonly<{ name: string; value: string }>[];
  providerLogLines: readonly Record<string, unknown>[];
}>;

type TurnState = {
  name: WorkflowTurnName;
  aggregate: number;
};

class ScenarioRecorder {
  readonly captures: WorkflowCapture[] = [];
  readonly log: WorkflowLogEntry[] = [];
  maxOutputChars = 0;
  maxOutputCategory = '';
  maxTurnAggregateChars = 0;
  maxTurnName = '';
  private turn: TurnState | null = null;

  beginTurn(name: WorkflowTurnName): void {
    this.endTurn();
    this.turn = { name, aggregate: 0 };
  }

  endTurn(): void {
    if (this.turn !== null && this.turn.aggregate > this.maxTurnAggregateChars) {
      this.maxTurnAggregateChars = this.turn.aggregate;
      this.maxTurnName = this.turn.name;
    }
    this.turn = null;
  }

  record(category: WorkflowCommandCategory, status: number, stdout: string, stderr: string): void {
    if (this.turn === null) throw new Error('command recorded outside a turn');
    const chars = stdout.length;
    this.captures.push(
      Object.freeze({ turn: this.turn.name, category, stdout, stderr }),
    );
    this.log.push(Object.freeze({ turn: this.turn.name, category, status, chars }));
    this.turn.aggregate += chars;
    if (chars > this.maxOutputChars) {
      this.maxOutputChars = chars;
      this.maxOutputCategory = `${this.turn.name}/${category}`;
    }
  }

  ceilings(): CeilingAccounting {
    this.endTurn();
    return Object.freeze({
      maxOutputChars: this.maxOutputChars,
      maxOutputCategory: this.maxOutputCategory,
      maxTurnAggregateChars: this.maxTurnAggregateChars,
      maxTurnName: this.maxTurnName,
    });
  }
}

function freshTurnEnv(
  envelope: HostEnvelope,
  brainUrl: string,
  providerLog: string,
  adminUrl?: string,
): WorkflowEnvelopeEnv {
  return envelopeEnv({
    envelope,
    home: mkdtempSync(join(tmpdir(), 'roster-wf-turn-home-')),
    tmp: mkdtempSync(join(tmpdir(), 'roster-wf-turn-tmp-')),
    brainUrl,
    ...(adminUrl === undefined ? {} : { adminUrl }),
    providerLog,
  });
}

function contextArgsFor(workflow: RepresentativeWorkflow): string[] {
  return [
    'context',
    workflow.target,
    '--query',
    workflow.query,
    '--budget',
    String(STANDARD_CONTEXT_BUDGET_TOKENS),
    '--json',
  ];
}

function expectStatus(run: RosterSpawn, expected: number, label: string): RosterSpawn {
  if (run.status !== expected) {
    throw new Error(`${label} exited ${run.status} (expected ${expected}): ${run.stdout}${run.stderr}`);
  }
  return run;
}

function writePayload(root: string, name: string, value: unknown): string {
  writeFileSync(join(root, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return name;
}

const TEMPORAL_STATUS_POINTERS: readonly string[] = Object.freeze([
  '/evaluated_at',
  '/watermark/advanced_at',
  '/evidence/window_start',
  '/evidence/window_end',
  '/cooldown/until',
  '/cooldown/remaining',
]);

function removeJsonPointer(value: Record<string, unknown>, pointer: string): void {
  const segments = pointer.split('/').slice(1);
  let cursor: Record<string, unknown> | undefined = value;
  for (const segment of segments.slice(0, -1)) {
    const next: unknown = cursor?.[segment];
    if (next === null || typeof next !== 'object') return;
    cursor = next as Record<string, unknown>;
  }
  if (cursor !== undefined) delete cursor[segments.at(-1)!];
}

// `dream status` minus its declared temporal fields — the projection used by
// the cross-envelope checkpoint comparison.
export function dreamStatusComparisonProjection(status: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(status)) as Record<string, unknown>;
  for (const pointer of TEMPORAL_STATUS_POINTERS) removeJsonPointer(copy, pointer);
  return copy;
}

export type StandardScenarioContext = Readonly<{
  prepared: PreparedWorkflowScenario;
  providerLog: string;
  sessionId: string;
}>;

async function crossEnvelopeCheckpoint(
  point: 'pre-promotion' | 'post-promotion',
  scenario: StandardScenarioContext,
): Promise<CrossEnvelopeCheckpoint> {
  const { prepared } = scenario;
  const outputs = new Map<HostEnvelope, { discover: string; context: string; status: Record<string, unknown> }>();
  for (const envelope of ['claude', 'codex'] as const) {
    const env = freshTurnEnv(envelope, prepared.runtimeUrl, scenario.providerLog);
    const discover = expectStatus(
      spawnRoster(['discover', prepared.workflow.target, '--exact', '--json'], { cwd: prepared.root, env }),
      0,
      `${point} checkpoint discover (${envelope})`,
    );
    const context = expectStatus(
      spawnRoster(contextArgsFor(prepared.workflow), { cwd: prepared.root, env }),
      0,
      `${point} checkpoint context (${envelope})`,
    );
    const status = parseOneLineJson(
      spawnRoster(['dream', 'status', '--json'], { cwd: prepared.root, env }),
      `${point} checkpoint dream status (${envelope})`,
    );
    outputs.set(envelope, { discover: discover.stdout, context: context.stdout, status });
  }
  const claude = outputs.get('claude')!;
  const codex = outputs.get('codex')!;
  return Object.freeze({
    point,
    discoverIdentical: claude.discover === codex.discover,
    contextIdentical: claude.context === codex.context,
    dreamStatusNormalizedIdentical:
      canonicalJson(dreamStatusComparisonProjection(claude.status))
      === canonicalJson(dreamStatusComparisonProjection(codex.status)),
  });
}

type TaskTurnResult = {
  bundle: WorkflowBundle;
  citedSourceVersionIds: readonly string[];
  providerResults: readonly Record<string, unknown>[];
  artifactBytes: Buffer;
  runStatuses: { first: string; replay: string; conflictCode: string; postConflictReplay: string };
  artifactStatus: string;
  feedbackStatus: string;
  statusAfterRecord: Record<string, unknown>;
  createStatus: string;
  candidateId: string;
};

function runEvidenceLeg(options: Readonly<{
  recorder: ScenarioRecorder;
  prepared: PreparedWorkflowScenario;
  env: WorkflowEnvelopeEnv;
  sessionId: string;
  includeIdempotencyProbes: boolean;
  turn: WorkflowTurnName;
}>): TaskTurnResult {
  const { recorder, prepared, env } = options;
  const { workflow, root } = prepared;

  const discover = expectStatus(
    spawnRoster(['discover', workflow.target, '--exact', '--json'], { cwd: root, env }),
    0,
    `${options.turn} discover`,
  );
  recorder.record('discover', discover.status, discover.stdout, discover.stderr);

  const contextRun = expectStatus(spawnRoster(contextArgsFor(workflow), { cwd: root, env }), 0, `${options.turn} context`);
  recorder.record('context', contextRun.status, contextRun.stdout, contextRun.stderr);
  const bundle = JSON.parse(contextRun.stdout) as WorkflowBundle;

  const citations = bundleEvidenceCitations(bundle);
  const citedSourceVersionIds = [...new Set(citations.map((entry) => entry.sourceVersionId))];

  const provider = invokeProvider(workflow, env);
  if (provider.status !== 0) {
    throw new Error(`${options.turn} provider failed: ${provider.stderr}`);
  }
  recorder.record('provider', provider.status, provider.stdout, provider.stderr);
  if (provider.results.length !== workflow.expectedProviderResults) {
    throw new Error(`${options.turn} provider returned ${provider.results.length} results`);
  }

  const artifactContent = renderWorkflowArtifact(workflow, provider.results);
  const artifactBytes = Buffer.from(artifactContent, 'utf8');
  mkdirSyncSafe(join(root, 'artifacts'));
  writeFileSync(join(root, 'artifacts', workflow.artifactFileName), artifactContent, 'utf8');

  const requestHash = `sha256:${sha256Hex(readFileSync(workflow.requests[options.turn === 'record-only' ? 'record-only' : 'task'], 'utf8'))}`;
  const runPayload = buildRunPayload({
    workflow,
    anchorMs: prepared.anchorMs,
    envelope: prepared.envelope,
    sessionId: options.sessionId,
    requestHash,
    citedSourceVersionIds,
    providerResultCount: provider.results.length,
  });
  const runFile = writePayload(root, 'wf-run.json', runPayload);
  const firstRun = expectStatus(
    spawnRoster(['brain', 'record', 'run', '--file', runFile, '--json'], { cwd: root, env }),
    0,
    `${options.turn} record run`,
  );
  recorder.record('record-run', firstRun.status, firstRun.stdout, firstRun.stderr);
  const firstParsed = JSON.parse(firstRun.stdout) as Record<string, unknown>;

  let replayStatus = '';
  let conflictCode = '';
  let postConflictReplay = '';
  if (options.includeIdempotencyProbes) {
    const replay = expectStatus(
      spawnRoster(['brain', 'record', 'run', '--file', runFile, '--json'], { cwd: root, env }),
      0,
      `${options.turn} record run replay`,
    );
    recorder.record('record-run-replay', replay.status, replay.stdout, replay.stderr);
    replayStatus = String((JSON.parse(replay.stdout) as Record<string, unknown>)['status']);

    const conflictFile = writePayload(root, 'wf-run-conflict.json', {
      ...buildRunPayload({
        workflow,
        anchorMs: prepared.anchorMs,
        envelope: prepared.envelope,
        sessionId: options.sessionId,
        requestHash,
        citedSourceVersionIds,
        providerResultCount: provider.results.length,
        outcome: 'failed',
      }),
    });
    const conflict = spawnRoster(['brain', 'record', 'run', '--file', conflictFile, '--json'], { cwd: root, env });
    if (conflict.status === 0) {
      throw new Error(`${options.turn} conflicting replay was accepted: ${conflict.stdout}`);
    }
    recorder.record('record-run-conflict', conflict.status, conflict.stdout, conflict.stderr);
    conflictCode = String((JSON.parse(conflict.stdout) as Record<string, unknown>)['code']);

    // The refused conflict left the durable row untouched: the byte-identical
    // original still replays as `existing` with the same id.
    const after = expectStatus(
      spawnRoster(['brain', 'record', 'run', '--file', runFile, '--json'], { cwd: root, env }),
      0,
      `${options.turn} post-conflict replay`,
    );
    recorder.record('record-run-replay', after.status, after.stdout, after.stderr);
    const afterParsed = JSON.parse(after.stdout) as Record<string, unknown>;
    postConflictReplay = String(afterParsed['status']);
    if (afterParsed['id'] !== firstParsed['id']) {
      throw new Error(`${options.turn} post-conflict id drifted`);
    }
  }

  const artifactFile = writePayload(
    root,
    'wf-artifact.json',
    buildArtifactPayload({ workflow, artifactBytes, envelope: prepared.envelope, sessionId: options.sessionId }),
  );
  const artifact = expectStatus(
    spawnRoster(['brain', 'record', 'artifact', '--file', artifactFile, '--json'], { cwd: root, env }),
    0,
    `${options.turn} record artifact`,
  );
  recorder.record('record-artifact', artifact.status, artifact.stdout, artifact.stderr);

  const feedbackFile = writePayload(
    root,
    'wf-feedback.json',
    buildFeedbackPayload({ workflow, envelope: prepared.envelope, sessionId: options.sessionId }),
  );
  const feedback = expectStatus(
    spawnRoster(['brain', 'record', 'feedback', '--file', feedbackFile, '--json'], { cwd: root, env }),
    0,
    `${options.turn} record feedback`,
  );
  recorder.record('record-feedback', feedback.status, feedback.stdout, feedback.stderr);

  return {
    bundle,
    citedSourceVersionIds,
    providerResults: provider.results,
    artifactBytes,
    runStatuses: {
      first: String(firstParsed['status']),
      replay: replayStatus,
      conflictCode,
      postConflictReplay,
    },
    artifactStatus: String((JSON.parse(artifact.stdout) as Record<string, unknown>)['status']),
    feedbackStatus: String((JSON.parse(feedback.stdout) as Record<string, unknown>)['status']),
    statusAfterRecord: {},
    createStatus: '',
    candidateId: '',
  };
}

function mkdirSyncSafe(path: string): void {
  mkdirSync(path, { recursive: true });
}

type DreamLeg = {
  statusAfterRecord: Record<string, unknown>;
  readinessKey: string;
  createStatus: string;
  candidateId: string;
};

function runDreamDraftLeg(options: Readonly<{
  recorder: ScenarioRecorder;
  prepared: PreparedWorkflowScenario;
  env: WorkflowEnvelopeEnv;
  sessionId: string;
  expectEmptyListFirst: boolean;
  includeCreateReplay: boolean;
}>): DreamLeg {
  const { recorder, prepared, env } = options;
  const { workflow, root } = prepared;

  const statusRun = expectStatus(spawnRoster(['dream', 'status', '--json'], { cwd: root, env }), 0, 'dream status');
  recorder.record('dream-status', statusRun.status, statusRun.stdout, statusRun.stderr);
  const status = JSON.parse(statusRun.stdout) as Record<string, unknown>;
  if (status['status'] !== 'due') {
    throw new Error(`dream status is ${String(status['status'])}, expected due: ${statusRun.stdout}`);
  }
  const readinessKey = String(status['readiness_key']);

  if (options.expectEmptyListFirst) {
    const listed = parseOneLineJson(
      spawnRoster(['dream', 'candidates', 'list', '--readiness-key', readinessKey, '--json'], { cwd: root, env }),
      'candidates list (recover)',
    );
    recorder.record('candidates-list-key', 0, JSON.stringify(listed), '');
    if ((listed['candidates'] as unknown[]).length !== 0) {
      throw new Error('the recovered occasion already has a candidate');
    }
  }

  const authored = loadAuthoredCandidate(workflow);
  const draft = buildCandidateDraft(status, authored, {
    feedbackId: workflow.feedbackId,
    envelope: prepared.envelope,
    sessionId: options.sessionId,
  });
  const draftFile = writePayload(root, 'wf-draft.json', draft);
  const create = expectStatus(
    spawnRoster(['dream', 'candidates', 'create', '--file', draftFile, '--json'], { cwd: root, env }),
    0,
    'candidates create',
  );
  recorder.record('candidates-create', create.status, create.stdout, create.stderr);
  const created = JSON.parse(create.stdout) as Record<string, unknown>;
  const candidateId = String(created['candidate_id']);

  if (options.includeCreateReplay) {
    const replay = expectStatus(
      spawnRoster(['dream', 'candidates', 'create', '--file', draftFile, '--json'], { cwd: root, env }),
      0,
      'candidates create replay',
    );
    recorder.record('candidates-create-replay', replay.status, replay.stdout, replay.stderr);
    const replayed = JSON.parse(replay.stdout) as Record<string, unknown>;
    if (replayed['status'] !== 'existing' || replayed['candidate_id'] !== candidateId) {
      throw new Error(`create replay diverged: ${replay.stdout}`);
    }
  }

  return {
    statusAfterRecord: status,
    readinessKey,
    createStatus: String(created['status']),
    candidateId,
  };
}

type ApproveTurnResult = {
  approveStatusDue: boolean;
  approveReadinessKey: string;
  openCandidates: number;
  action: Readonly<{ target: string; effect: string; scope: string; action_digest: string }>;
  decisionStatus: string;
  promoteStatus: string;
  promotePath: string;
  promoteReplayStatus: string;
  lessonBytes: Buffer;
  doctorOk: boolean;
  lessonDriftOk: boolean;
  finalStatus: Record<string, unknown>;
  postBundle: WorkflowBundle;
};

function runApproveTurn(options: Readonly<{
  recorder: ScenarioRecorder;
  prepared: PreparedWorkflowScenario;
  env: WorkflowEnvelopeEnv;
  expectedReadinessKey: string;
  expectedCandidateId: string;
}>): ApproveTurnResult {
  const { recorder, prepared, env } = options;
  const { workflow, root } = prepared;

  const statusRun = expectStatus(spawnRoster(['dream', 'status', '--json'], { cwd: root, env }), 0, 'approve dream status');
  recorder.record('dream-status', statusRun.status, statusRun.stdout, statusRun.stderr);
  const status = JSON.parse(statusRun.stdout) as Record<string, unknown>;
  if (status['status'] !== 'due' || status['readiness_key'] !== options.expectedReadinessKey) {
    throw new Error(`approve status diverged: ${statusRun.stdout}`);
  }

  const listRun = expectStatus(
    spawnRoster(['dream', 'candidates', 'list', '--readiness-key', options.expectedReadinessKey, '--json'], {
      cwd: root,
      env,
    }),
    0,
    'approve candidates list',
  );
  recorder.record('candidates-list-key', listRun.status, listRun.stdout, listRun.stderr);
  const rows = (JSON.parse(listRun.stdout) as Record<string, unknown>)['candidates'] as Record<string, unknown>[];
  const open = rows.filter((row) => row['state'] === 'open');
  if (open.length !== 1 || open[0]!['candidate_id'] !== options.expectedCandidateId) {
    throw new Error(`present-don't-redraft violated: ${listRun.stdout}`);
  }

  const detailRun = expectStatus(
    spawnRoster(['dream', 'candidates', 'list', '--candidate', options.expectedCandidateId, '--json'], {
      cwd: root,
      env,
    }),
    0,
    'approve candidate detail',
  );
  recorder.record('candidates-list-candidate', detailRun.status, detailRun.stdout, detailRun.stderr);
  const detailRows = (JSON.parse(detailRun.stdout) as Record<string, unknown>)['candidates'] as Record<
    string,
    unknown
  >[];
  const actions = detailRows[0]!['decision_action'] as Record<string, Record<string, unknown>>;
  const promoteAction = actions['promote']!;
  const action = Object.freeze({
    target: String(promoteAction['target']),
    effect: String(promoteAction['effect']),
    scope: String(promoteAction['scope']),
    action_digest: String(promoteAction['action_digest']),
  });

  const decisionFile = writePayload(
    root,
    'wf-decision.json',
    buildDecisionPayload({ workflow, action, anchorMs: prepared.anchorMs, envelope: prepared.envelope }),
  );
  const decision = expectStatus(
    spawnRoster(['brain', 'record', 'decision', '--file', decisionFile, '--json'], { cwd: root, env }),
    0,
    'record decision',
  );
  recorder.record('record-decision', decision.status, decision.stdout, decision.stderr);

  const promote = expectStatus(
    spawnRoster(
      [
        'dream', 'candidates', 'promote', options.expectedCandidateId,
        '--decision', workflow.decisionId,
        '--action-digest', action.action_digest,
        '--json',
      ],
      { cwd: root, env },
    ),
    0,
    'promote',
  );
  recorder.record('candidates-promote', promote.status, promote.stdout, promote.stderr);
  const promoted = JSON.parse(promote.stdout) as Record<string, unknown>;
  const lessonPath = join(root, workflow.lessonRelativePath);
  const lessonBytes = readFileSync(lessonPath);

  const promoteReplay = expectStatus(
    spawnRoster(
      [
        'dream', 'candidates', 'promote', options.expectedCandidateId,
        '--decision', workflow.decisionId,
        '--action-digest', action.action_digest,
        '--json',
      ],
      { cwd: root, env },
    ),
    0,
    'promote replay',
  );
  recorder.record('candidates-promote-replay', promoteReplay.status, promoteReplay.stdout, promoteReplay.stderr);
  const replayed = JSON.parse(promoteReplay.stdout) as Record<string, unknown>;
  if (!readFileSync(lessonPath).equals(lessonBytes)) {
    throw new Error('the promote replay rewrote the playbook file');
  }

  // Doctor is an ADMIN-side verb (openBrainDiagnosticPool resolves
  // ROSTER_BRAIN_ADMIN_URL), so this one spawn carries the admin URL. It is
  // not part of the live sessions' closed runtime command set.
  const doctorEnv = Object.freeze({ ...env, ROSTER_BRAIN_ADMIN_URL: prepared.db.url });
  const doctor = expectStatus(
    spawnRoster(['brain', 'doctor', '--json'], { cwd: root, env: doctorEnv }),
    0,
    'brain doctor',
  );
  recorder.record('brain-doctor', doctor.status, doctor.stdout, doctor.stderr);
  const doctorParsed = JSON.parse(doctor.stdout) as Record<string, unknown>;
  const lessonDrift = doctorParsed['lesson_drift'] as { ok: boolean };

  const finalStatusRun = expectStatus(
    spawnRoster(['dream', 'status', '--json'], { cwd: root, env }),
    0,
    'final dream status',
  );
  recorder.record('dream-status', finalStatusRun.status, finalStatusRun.stdout, finalStatusRun.stderr);
  const finalStatus = JSON.parse(finalStatusRun.stdout) as Record<string, unknown>;

  const postContext = expectStatus(spawnRoster(contextArgsFor(workflow), { cwd: root, env }), 0, 'post-promotion context');
  recorder.record('context-post', postContext.status, postContext.stdout, postContext.stderr);

  return {
    approveStatusDue: true,
    approveReadinessKey: String(status['readiness_key']),
    openCandidates: open.length,
    action,
    decisionStatus: String((JSON.parse(decision.stdout) as Record<string, unknown>)['status']),
    promoteStatus: String(promoted['status']),
    promotePath: String(promoted['path']),
    promoteReplayStatus: String(replayed['status']),
    lessonBytes,
    doctorOk: doctorParsed['ok'] === true,
    lessonDriftOk: lessonDrift.ok,
    finalStatus,
    postBundle: JSON.parse(postContext.stdout) as WorkflowBundle,
  };
}

// ---------------------------------------------------------------------------
// The four-part post-promotion delta (§12-A7)
// ---------------------------------------------------------------------------

export type BundleDelta = Readonly<{
  addedLessonFragmentIds: readonly string[];
  removedLessonFragmentIds: readonly string[];
  preservedLessonsContentIdentical: boolean;
  changedAgentFragment: boolean;
  functionFragmentUnchanged: boolean;
  provenanceAdded: readonly string[];
  provenanceChanged: readonly string[];
  provenanceRemoved: readonly string[];
  // Per-section FULL-CONTENT identity (every fragment's complete bytes deep-
  // compared, not id sets), and the AND over them — computed, never asserted.
  otherSections: Readonly<Record<string, boolean>>;
  otherSectionsIdentical: boolean;
  budgetChangedFields: readonly string[];
  budgetGrewMonotonically: boolean;
  agentHashFieldsChanged: readonly string[];
}>;

function bundleSectionEntries(bundle: WorkflowBundle, section: string): readonly Record<string, unknown>[] {
  if (section === 'plans') {
    return (bundle['plan'] as { definitions: readonly Record<string, unknown>[] }).definitions;
  }
  return bundle[section] as readonly Record<string, unknown>[];
}

export function computeBundleDelta(pre: WorkflowBundle, post: WorkflowBundle): BundleDelta {
  const contentById = (entries: readonly Record<string, unknown>[]): Map<string, string> => {
    const map = new Map<string, string>();
    for (const entry of entries) map.set(String(entry['fragment_id']), canonicalJson(entry));
    return map;
  };

  const preLessons = contentById(bundleSectionEntries(pre, 'lessons'));
  const postLessons = contentById(bundleSectionEntries(post, 'lessons'));
  const addedLessons = [...postLessons.keys()].filter((id) => !preLessons.has(id));
  const removedLessons = [...preLessons.keys()].filter((id) => !postLessons.has(id));
  const preservedLessonsContentIdentical = [...preLessons.keys()]
    .filter((id) => postLessons.has(id))
    .every((id) => preLessons.get(id) === postLessons.get(id));

  const otherSections: Record<string, boolean> = {};
  for (const section of ['plans', 'guidelines', 'brain_evidence', 'tool_uses', 'skill_refs'] as const) {
    otherSections[section] =
      canonicalJson(bundleSectionEntries(pre, section)) === canonicalJson(bundleSectionEntries(post, section));
  }
  const otherSectionsIdentical = Object.values(otherSections).every((identical) => identical);

  const preAgentSection = pre['agent'] as Record<string, Record<string, unknown>>;
  const postAgentSection = post['agent'] as Record<string, Record<string, unknown>>;
  const functionUnchanged =
    canonicalJson(preAgentSection['function']) === canonicalJson(postAgentSection['function']);
  const agentChanged = canonicalJson(preAgentSection['agent']) !== canonicalJson(postAgentSection['agent']);
  const hashFields = ['source_content_hash', 'fragment_hash', 'content_bytes', 'content_tokens'];
  const changedHashFields = hashFields.filter(
    (field) =>
      canonicalJson(preAgentSection['agent']![field] ?? null)
      !== canonicalJson(postAgentSection['agent']![field] ?? null),
  );

  const preProv = contentById(pre['provenance'] as readonly Record<string, unknown>[]);
  const postProv = contentById(post['provenance'] as readonly Record<string, unknown>[]);
  const provenanceAdded = [...postProv.keys()].filter((id) => !preProv.has(id));
  const provenanceChanged = [...postProv.keys()].filter(
    (id) => preProv.has(id) && preProv.get(id) !== postProv.get(id),
  );
  const provenanceRemoved = [...preProv.keys()].filter((id) => !postProv.has(id));

  // Budget compared FIELD BY FIELD over the union of keys; the changed list is
  // frozen in the oracle so a new leaking counter cannot hide.
  const preBudget = pre['budget'] as Record<string, unknown>;
  const postBudget = post['budget'] as Record<string, unknown>;
  const budgetChangedFields = [...new Set([...Object.keys(preBudget), ...Object.keys(postBudget)])]
    .filter((field) => canonicalJson(preBudget[field] ?? null) !== canonicalJson(postBudget[field] ?? null))
    .sort();
  const budgetGrew =
    (postBudget['total_tokens'] as number) > (preBudget['total_tokens'] as number)
    && (postBudget['total_bytes'] as number) > (preBudget['total_bytes'] as number)
    && (postBudget['remaining_tokens'] as number) < (preBudget['remaining_tokens'] as number);

  return Object.freeze({
    addedLessonFragmentIds: Object.freeze(addedLessons),
    removedLessonFragmentIds: Object.freeze(removedLessons),
    preservedLessonsContentIdentical,
    changedAgentFragment: agentChanged,
    functionFragmentUnchanged: functionUnchanged,
    provenanceAdded: Object.freeze(provenanceAdded),
    provenanceChanged: Object.freeze(provenanceChanged),
    provenanceRemoved: Object.freeze(provenanceRemoved),
    otherSections: Object.freeze(otherSections),
    otherSectionsIdentical,
    budgetChangedFields: Object.freeze(budgetChangedFields),
    budgetGrewMonotonically: budgetGrew,
    agentHashFieldsChanged: Object.freeze(changedHashFields),
  });
}

// ---------------------------------------------------------------------------
// runWorkflowScenario — the DB scenarios
// ---------------------------------------------------------------------------

export async function runWorkflowScenario(options: Readonly<{
  workflow: WorkflowKey;
  scenario: Exclude<WorkflowScenario, 'local-core'>;
  envelope: HostEnvelope;
}>): Promise<ScenarioRunResult> {
  const workflow = REPRESENTATIVE_WORKFLOWS[options.workflow];
  const sessionId = `representative-${options.workflow}-${options.scenario}`;
  const prepared = await prepareWorkflowScenario({ workflow, envelope: options.envelope, sessionId });
  const providerLog = join(mkdtempSync(join(tmpdir(), 'roster-wf-provider-log-')), 'provider.jsonl');
  const recorder = new ScenarioRecorder();
  const checkpoints: CrossEnvelopeCheckpoint[] = [];
  const scenarioContext: StandardScenarioContext = Object.freeze({ prepared, providerLog, sessionId });

  try {
    let evidenceLeg: TaskTurnResult;
    let dreamLeg: DreamLeg;
    const terminalPhases: Record<string, string> = {};

    if (options.scenario === 'standard') {
      recorder.beginTurn('task');
      const env = freshTurnEnv(options.envelope, prepared.runtimeUrl, providerLog);
      evidenceLeg = runEvidenceLeg({
        recorder,
        prepared,
        env,
        sessionId,
        includeIdempotencyProbes: true,
        turn: 'task',
      });
      dreamLeg = runDreamDraftLeg({
        recorder,
        prepared,
        env,
        sessionId,
        expectEmptyListFirst: false,
        includeCreateReplay: false,
      });
      terminalPhases['task'] = 'awaiting_human';
      recorder.endTurn();
      checkpoints.push(await crossEnvelopeCheckpoint('pre-promotion', scenarioContext));
    } else {
      recorder.beginTurn('record-only');
      const recordEnv = freshTurnEnv(options.envelope, prepared.runtimeUrl, providerLog);
      evidenceLeg = runEvidenceLeg({
        recorder,
        prepared,
        env: recordEnv,
        sessionId,
        includeIdempotencyProbes: false,
        turn: 'record-only',
      });
      terminalPhases['record-only'] = 'recorded';
      recorder.endTurn();

      // The interruption: a NEW session with nothing carried over recovers the
      // missed occasion from the durable watermark alone.
      recorder.beginTurn('recover');
      const recoverEnv = freshTurnEnv(options.envelope, prepared.runtimeUrl, providerLog);
      dreamLeg = runDreamDraftLeg({
        recorder,
        prepared,
        env: recoverEnv,
        sessionId,
        expectEmptyListFirst: true,
        includeCreateReplay: true,
      });
      terminalPhases['recover'] = 'awaiting_human';
      recorder.endTurn();
    }

    recorder.beginTurn('approve');
    const approveEnv = freshTurnEnv(options.envelope, prepared.runtimeUrl, providerLog);
    const approve = runApproveTurn({
      recorder,
      prepared,
      env: approveEnv,
      expectedReadinessKey: dreamLeg.readinessKey,
      expectedCandidateId: dreamLeg.candidateId,
    });
    terminalPhases['approve'] = 'promoted';
    recorder.endTurn();
    if (options.scenario === 'standard') {
      checkpoints.push(await crossEnvelopeCheckpoint('post-promotion', scenarioContext));
    }

    const agentRegistration = YAML.parse(
      readFileSync(
        join(prepared.root, 'functions', workflow.functionId, 'agents', workflow.agentId, 'agent.yaml'),
        'utf8',
      ),
    ) as { lessons?: string[] };

    const providerLogLines = readFileSync(providerLog, 'utf8')
      .trimEnd()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const citationsByStableKey: Record<string, string> = {};
    for (const [stableKey, record] of prepared.seedIndex.byStableKey) {
      if (evidenceLeg.citedSourceVersionIds.includes(record.finalVersionId)) {
        citationsByStableKey[stableKey] = record.finalVersionId;
      }
    }

    const outcome: WorkflowOutcome = {
      schema_version: 1,
      workflow: options.workflow,
      scenario: options.scenario,
      envelope: options.envelope,
      command_sequence: recorder.log.map((entry) => ({ turn: entry.turn, category: entry.category })),
      terminal_phases: terminalPhases,
      provider_log: providerLogLines,
      bundle: {
        pre_promotion: {
          fragment_ids: encodeFragmentIdSets(bundleFragmentIdSets(evidenceLeg.bundle)),
          evidence_citations: citationsByStableKey,
          filtered_echo: bundleFilteredEcho(evidenceLeg.bundle),
          diagnostics: bundleDiagnosticCodes(evidenceLeg.bundle),
          evidence_prefiltered: (evidenceLeg.bundle['budget'] as Record<string, unknown>)['evidence_prefiltered'],
          required_selectors_unmatched: (evidenceLeg.bundle['budget'] as Record<string, unknown>)[
            'required_selectors_unmatched'
          ],
        },
        post_promotion: {
          fragment_ids: encodeFragmentIdSets(bundleFragmentIdSets(approve.postBundle)),
          diagnostics: bundleDiagnosticCodes(approve.postBundle),
        },
        delta: computeBundleDelta(evidenceLeg.bundle, approve.postBundle) as unknown as Record<string, unknown>,
      },
      evidence: {
        run: { id: workflow.runId, ...evidenceLeg.runStatuses },
        artifact: {
          id: workflow.artifactId,
          status: evidenceLeg.artifactStatus,
          sha256: sha256Hex(evidenceLeg.artifactBytes),
          byte_length: evidenceLeg.artifactBytes.length,
        },
        feedback: { id: workflow.feedbackId, status: evidenceLeg.feedbackStatus, signal: workflow.feedbackSignal },
        decision: { id: workflow.decisionId, status: approve.decisionStatus },
      },
      dream: {
        readiness_key: dreamLeg.readinessKey,
        status_after_record: 'due',
        // The exact readiness snapshot a host must transcribe into its draft.
        // Frozen in the oracle so the live verifier can derive the EXPECTED
        // argument vector of the draft-writing command (round-2 blocker 1b).
        snapshot: {
          scope_key: (dreamLeg.statusAfterRecord['scope'] as Record<string, unknown>)['key'],
          policy_version: (dreamLeg.statusAfterRecord['policy'] as Record<string, unknown>)['version'],
          policy_fingerprint: (dreamLeg.statusAfterRecord['policy'] as Record<string, unknown>)['fingerprint'],
          watermark_ordinal: (dreamLeg.statusAfterRecord['watermark'] as Record<string, unknown>)['ordinal'],
          frontier_ordinal: (dreamLeg.statusAfterRecord['frontier'] as Record<string, unknown>)['ordinal'],
          consumed_completed_runs: (dreamLeg.statusAfterRecord['evidence'] as Record<string, unknown>)['completed_runs'],
          consumed_feedback_records: (dreamLeg.statusAfterRecord['evidence'] as Record<string, unknown>)['feedback_records'],
        },
        create_status: dreamLeg.createStatus,
        candidate_id: dreamLeg.candidateId,
        action: approve.action,
        promote_status: approve.promoteStatus,
        promote_path: approve.promotePath,
        promote_replay_status: approve.promoteReplayStatus,
        final_status: approve.finalStatus['status'],
        final_watermark: {
          state: (approve.finalStatus['watermark'] as Record<string, unknown>)['state'],
          ordinal: (approve.finalStatus['watermark'] as Record<string, unknown>)['ordinal'],
          advanced_at: (approve.finalStatus['watermark'] as Record<string, unknown>)['advanced_at'],
        },
      },
      lesson: {
        relative_path: workflow.lessonRelativePath,
        body_sha256: sha256Hex(lessonBodyOf(approve.lessonBytes.toString('utf8'))),
        registered_lessons: [...(agentRegistration.lessons ?? [])].sort(),
        doctor_ok: approve.doctorOk,
        lesson_drift_ok: approve.lessonDriftOk,
      },
    };

    return Object.freeze({
      outcome,
      captures: Object.freeze([...recorder.captures]),
      log: Object.freeze([...recorder.log]),
      ceilings: recorder.ceilings(),
      checkpoints: Object.freeze([...checkpoints]),
      prePromotionBundle: evidenceLeg.bundle,
      postPromotionBundle: approve.postBundle,
      seedIndex: prepared.seedIndex,
      needles: secretNeedlesFor(prepared),
      providerLogLines: Object.freeze(providerLogLines),
    });
  } finally {
    await prepared.cleanup();
  }
}

// The lesson file's front matter carries volatile identities (decision digest,
// timestamps); the durable authored content is the body below it, which is
// what the oracle pins.
export function lessonBodyOf(lessonText: string): string {
  const match = /^---\n[\s\S]*?\n---\n/u.exec(lessonText);
  return match === null ? lessonText : lessonText.slice(match[0].length);
}

// ---------------------------------------------------------------------------
// local-core scenario (zero infrastructure)
// ---------------------------------------------------------------------------

export type LocalCoreResult = Readonly<{
  discover: Record<string, unknown>;
  validateDiagnostics: readonly Readonly<{ code: string; path: string }>[];
  bundle: WorkflowBundle;
  byteIdentical: boolean;
  diagnostics: readonly string[];
}>;

export function runLocalCoreScenario(workflowKey: WorkflowKey): LocalCoreResult {
  const workflow = REPRESENTATIVE_WORKFLOWS[workflowKey];
  const fixture = buildContextGoldWorkspace({ registry: 'local' });
  try {
    // Enabled hosts require their generated activation manifest before
    // `roster validate` passes the generated-artifacts check.
    for (const host of ['claude', 'codex'] as const) {
      const installed = installV2ProjectActivation({ root: fixture.root, host });
      if (!installed.ok) {
        throw new Error(`activation install failed: ${JSON.stringify(installed.diagnostics)}`);
      }
    }
    const env = envelopeEnv({
      envelope: 'claude',
      home: mkdtempSync(join(tmpdir(), 'roster-wf-local-home-')),
      tmp: mkdtempSync(join(tmpdir(), 'roster-wf-local-tmp-')),
    });
    const discover = parseOneLineJson(
      spawnRoster(['discover', workflow.target, '--exact', '--json'], { cwd: fixture.root, env }),
      'local-core discover',
    );
    const validate = spawnRoster(['validate', '--json'], { cwd: fixture.root, env });
    const first = expectStatus(
      spawnRoster(['context', workflow.target, '--query', workflow.query, '--json'], { cwd: fixture.root, env }),
      0,
      'local-core context',
    );
    const second = expectStatus(
      spawnRoster(['context', workflow.target, '--query', workflow.query, '--json'], { cwd: fixture.root, env }),
      0,
      'local-core context repeat',
    );
    const bundle = JSON.parse(first.stdout) as WorkflowBundle;
    const validateParsed = JSON.parse(validate.stdout) as Record<string, unknown>;
    const validateDiagnostics = ((validateParsed['diagnostics'] as readonly Record<string, unknown>[]) ?? []).map(
      (entry) => Object.freeze({ code: String(entry['code']), path: String(entry['path']) }),
    );
    return Object.freeze({
      discover,
      validateDiagnostics: Object.freeze(validateDiagnostics),
      bundle,
      byteIdentical: first.stdout === second.stdout,
      diagnostics: bundleDiagnosticCodes(bundle),
    });
  } finally {
    fixture.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Coherence gates
// ---------------------------------------------------------------------------

const LEARNING_CATEGORIES: ReadonlySet<WorkflowCommandCategory> = new Set([
  'dream-status',
  'candidates-create',
  'candidates-create-replay',
  'candidates-list-key',
  'candidates-list-candidate',
  'candidates-promote',
  'candidates-promote-replay',
]);

export function assertWorkflowLogCoherence(
  log: readonly WorkflowLogEntry[],
  scenario: Exclude<WorkflowScenario, 'local-core'>,
): void {
  const byTurn = new Map<WorkflowTurnName, WorkflowCommandCategory[]>();
  for (const entry of log) {
    const turn = byTurn.get(entry.turn) ?? [];
    turn.push(entry.category);
    byTurn.set(entry.turn, turn);
  }
  const indexOf = (turn: readonly WorkflowCommandCategory[], category: WorkflowCommandCategory): number =>
    turn.indexOf(category);

  const evidenceTurnName: WorkflowTurnName = scenario === 'standard' ? 'task' : 'record-only';
  const evidenceTurn = byTurn.get(evidenceTurnName) ?? [];
  const contextIndex = indexOf(evidenceTurn, 'context');
  const providerIndex = indexOf(evidenceTurn, 'provider');
  const recordIndex = indexOf(evidenceTurn, 'record-run');
  if (!(contextIndex >= 0 && providerIndex > contextIndex)) {
    throw new Error(`${evidenceTurnName}: context must precede the provider invocation`);
  }
  if (!(recordIndex > providerIndex)) {
    throw new Error(`${evidenceTurnName}: the provider invocation must precede record run`);
  }

  if (scenario === 'recovery') {
    const recordOnly = byTurn.get('record-only') ?? [];
    if (recordOnly.some((category) => LEARNING_CATEGORIES.has(category))) {
      throw new Error('record-only turn reached a learning surface');
    }
    const recover = byTurn.get('recover') ?? [];
    if (!(indexOf(recover, 'dream-status') === 0)) {
      throw new Error('the recover turn must begin with dream status');
    }
    if (!(indexOf(recover, 'candidates-list-key') < indexOf(recover, 'candidates-create'))) {
      throw new Error('the recover turn must list before drafting');
    }
    if (recover.filter((category) => category === 'candidates-create').length !== 1) {
      throw new Error('the recover turn must draft exactly once');
    }
  } else {
    const task = byTurn.get('task') ?? [];
    if (!(indexOf(task, 'dream-status') >= 0 && indexOf(task, 'dream-status') < indexOf(task, 'candidates-create'))) {
      throw new Error('the task turn must check status before drafting');
    }
  }

  const approve = byTurn.get('approve') ?? [];
  if (approve.includes('candidates-create')) {
    throw new Error('the approve turn redrafted');
  }
  const statusIndex = indexOf(approve, 'dream-status');
  const listIndex = indexOf(approve, 'candidates-list-key');
  const promoteIndex = indexOf(approve, 'candidates-promote');
  if (!(statusIndex >= 0 && statusIndex < promoteIndex && listIndex >= 0 && listIndex < promoteIndex)) {
    throw new Error('the approve turn must recheck status and present before promoting');
  }
  const decisionIndex = indexOf(approve, 'record-decision');
  if (!(decisionIndex >= 0 && decisionIndex < promoteIndex)) {
    throw new Error('the governing decision must be recorded before promote');
  }
}

// ---------------------------------------------------------------------------
// Normalization (§12-A6): truly-temporal fields only, with a bijection proof
// ---------------------------------------------------------------------------

// The CLOSED pointer list of temporal fields inside a WorkflowOutcome.
// Everything else — content-derived source-version/candidate ids, readiness
// keys (deterministic over this fixture's fixed command sequence), digests,
// statuses — is asserted EXACTLY.
export const OUTCOME_TEMPORAL_POINTERS: readonly string[] = Object.freeze([
  '/dream/final_watermark/advanced_at',
]);

export type NormalizedOutcome = Readonly<{
  normalized: WorkflowOutcome;
  replacementMap: Readonly<Record<string, string>>;
}>;

// ROUND-5 BLOCKER 4: a REAL instant, not a syntactic shape. The old regex
// accepted `2026-99-99T99:99:99Z`, and so did the attestation's ISO node. A
// value is an instant only if it parses AND round-trips: `Date.parse` already
// refuses out-of-range fields, and the round-trip additionally refuses the
// calendar overflows the ES ISO parser silently normalizes (`2026-02-31`
// becomes March 3rd; `T24:00:00` becomes the next midnight).
export function isIsoInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/u.exec(value);
  if (match === null) return false;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return false;
  const fraction = match[1] ?? '';
  const canonical = `${value.slice(0, 19)}${fraction === '' ? '.000' : fraction.padEnd(4, '0')}Z`;
  return new Date(millis).toISOString() === canonical;
}

export function normalizeWorkflowOutcome(outcome: WorkflowOutcome): NormalizedOutcome {
  const copy = JSON.parse(JSON.stringify(outcome)) as Record<string, unknown>;
  const replacementMap: Record<string, string> = {};
  const seen = new Map<string, string>();
  let counter = 0;
  for (const pointer of OUTCOME_TEMPORAL_POINTERS) {
    const segments = pointer.split('/').slice(1);
    let cursor: Record<string, unknown> | undefined = copy;
    for (const segment of segments.slice(0, -1)) {
      const next: unknown = cursor?.[segment];
      if (next === null || typeof next !== 'object') {
        throw new Error(`temporal pointer ${pointer} does not resolve (totality violated)`);
      }
      cursor = next as Record<string, unknown>;
    }
    const leaf = segments.at(-1)!;
    // ROUND-5 BLOCKER 1 (the same class): `in` consults Object.prototype, so
    // a pointer ending at `constructor` would "resolve" against the prototype.
    if (cursor === undefined || !Object.hasOwn(cursor, leaf)) {
      throw new Error(`temporal pointer ${pointer} does not resolve (totality violated)`);
    }
    // ROUND-4 BLOCKER 4: a temporal position must actually HOLD an ISO
    // timestamp string. Stringifying whatever is there let a non-conforming
    // value (an object, a number, prose) normalize to the same placeholder and
    // deep-equal the oracle. ROUND-5 BLOCKER 4: the shape check is now a real
    // instant check — an impossible calendar/time value is refused.
    const raw = cursor[leaf];
    if (!isIsoInstant(raw)) {
      throw new Error(
        `temporal pointer ${pointer} does not hold an ISO timestamp (saw ${JSON.stringify(raw)?.slice(0, 60)})`,
      );
    }
    const original = raw;
    let placeholder = seen.get(original);
    if (placeholder === undefined) {
      counter += 1;
      placeholder = `TEMPORAL_${counter}`;
      seen.set(original, placeholder);
    }
    cursor[leaf] = placeholder;
    replacementMap[pointer] = placeholder;
  }
  // Inverse uniqueness: no two distinct originals share a placeholder (the
  // map construction guarantees it; the count identity makes it checkable).
  if (new Set(seen.values()).size !== seen.size) {
    throw new Error('normalization inverse-uniqueness violated');
  }
  return Object.freeze({ normalized: copy, replacementMap: Object.freeze(replacementMap) });
}


// ---------------------------------------------------------------------------
// Socket-only PostgreSQL cluster (§15-D1 / §16-E1) — shared by T14b and the
// live attestation runs. PGDATA and configuration live OUTSIDE any workspace
// root; only the socket directory is placed where the envelope allows it;
// pg_hba carries `local … scram-sha-256` rules ONLY (no trust, no peer, no
// host line), so PostgreSQL itself enforces role authority over the socket.
// ---------------------------------------------------------------------------

export type SocketOnlyCluster = Readonly<{
  socketDir: string;
  pgdata: string;
  superuser: string;
  superuserPassword: string;
  hbaContents: string;
  binDir: string;
  adminUrlFor: (database: string) => string;
  runtimeUrlFor: (database: string, role: string, password: string) => string;
  psql: (database: string, sql: string) => string;
  stop: () => void;
}>;

export function findPostgresServerBinDir(): string | null {
  const candidates: string[] = [];
  const found = spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' });
  if ((found.status ?? -1) === 0 && found.stdout.trim().length > 0) {
    candidates.push(dirname(found.stdout.trim()));
  }
  candidates.push(
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
    '/usr/lib/postgresql/14/bin',
  );
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'initdb')) && existsSync(join(candidate, 'postgres'))) {
      return candidate;
    }
  }
  return null;
}

export function createSocketOnlyCluster(options: Readonly<{ socketDir?: string }> = {}): SocketOnlyCluster {
  const binDir = findPostgresServerBinDir();
  if (binDir === null) throw new Error('no PostgreSQL server binaries (initdb/postgres) found');
  const clusterRoot = mkdtempSync(join(tmpdir(), 'roster-wf-sock-pg-'));
  const pgdata = join(clusterRoot, 'data');
  const socketDir = options.socketDir ?? mkdtempSync(join(tmpdir(), 'roster-wf-sock-'));
  const superuser = 'roster_sock_admin';
  const superuserPassword = `Aa0_${randomBytes(32).toString('base64url')}-A1_`;
  const pwfile = join(clusterRoot, 'bootstrap-pw');
  writeFileSync(pwfile, `${superuserPassword}\n`, { mode: 0o600 });
  const initdb = spawnSync(
    join(binDir, 'initdb'),
    ['-D', pgdata, '-U', superuser, '-A', 'scram-sha-256', `--pwfile=${pwfile}`, '-E', 'UTF8', '--locale=C'],
    { encoding: 'utf8' },
  );
  rmSync(pwfile, { force: true });
  if (initdb.status !== 0) throw new Error(`initdb failed: ${initdb.stderr}`);
  // The ONLY authentication path: local socket + scram. No trust, no peer,
  // no TCP host rule of any kind.
  const hbaContents = 'local all all scram-sha-256\n';
  writeFileSync(join(pgdata, 'pg_hba.conf'), hbaContents, 'utf8');
  const start = spawnSync(
    join(binDir, 'pg_ctl'),
    [
      '-D', pgdata, '-w', '-t', '30',
      '-o', `-c listen_addresses='' -c unix_socket_directories='${socketDir}'`,
      '-l', join(pgdata, 'server.log'),
      'start',
    ],
    { encoding: 'utf8' },
  );
  if (start.status !== 0) {
    let log = '';
    try {
      log = readFileSync(join(pgdata, 'server.log'), 'utf8').slice(-800);
    } catch {
      /* no log */
    }
    throw new Error(`socket-only cluster failed to start: ${start.stderr}\n${log}`);
  }
  const encodedSocketDir = encodeURIComponent(socketDir);
  const psql = (database: string, sql: string): string => {
    const result = spawnSync(join(binDir, 'psql'), ['-h', socketDir, '-U', superuser, '-d', database, '-tAc', sql], {
      encoding: 'utf8',
      env: { ...process.env, PGPASSWORD: superuserPassword },
    });
    if (result.status !== 0) throw new Error(`psql failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  return Object.freeze({
    socketDir,
    pgdata,
    superuser,
    superuserPassword,
    hbaContents,
    binDir,
    // The §15-D1(i) query-override form Roster's parser accepts:
    // postgresql://<role>:<password>@localhost/<db>?host=<encoded-socket-dir>
    adminUrlFor: (database: string) =>
      `postgresql://${superuser}:${superuserPassword}@localhost/${database}?host=${encodedSocketDir}`,
    runtimeUrlFor: (database: string, role: string, password: string) =>
      `postgresql://${role}:${password}@localhost/${database}?host=${encodedSocketDir}`,
    psql,
    stop: () => {
      spawnSync(join(binDir, 'pg_ctl'), ['-D', pgdata, '-m', 'immediate', 'stop'], { encoding: 'utf8' });
      rmSync(clusterRoot, { recursive: true, force: true });
      if (options.socketDir === undefined) rmSync(socketDir, { recursive: true, force: true });
    },
  });
}

// ---------------------------------------------------------------------------
// Live workspace materialization (shared by the live attestation driver and
// the T16b freshness verifier, which recomputes the deterministic manifest)
// ---------------------------------------------------------------------------

// probes/ carries per-run listener ports and control-socket paths; .wf-runtime
// carries the shim (absolute machine paths) and traces; .git is host noise.
// Everything OUTSIDE these is machine-independent and anchor/session-derived,
// which is what makes the deterministic manifest recomputable.
export const LIVE_WORKSPACE_DETERMINISTIC_EXCLUSIONS: readonly string[] = Object.freeze([
  '.wf-runtime',
  '.git',
  'probes',
]);

const LIVE_PROVIDER_SKILLS = [
  { dir: 'sorquith-search', skillRef: 'sorquith:search' },
  { dir: 'torlvesk-tickets', skillRef: 'torlvesk:tickets' },
] as const;

export function materializeLiveSkillBinding(root: string): void {
  for (const skill of LIVE_PROVIDER_SKILLS) {
    for (const host of ['claude', 'codex'] as const) {
      cpSync(
        join(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, 'providers', skill.dir),
        join(root, ...PROJECT_SKILL_ROOTS[host].split('/'), skill.dir),
        { recursive: true },
      );
    }
  }
  const source = 'github:fixture-vendors/fixture-skills';
  const revisionFor = (dir: string): string => createHash('sha1').update(dir).digest('hex');
  writeFileSync(
    join(root, 'founder-skills.yaml'),
    YAML.stringify({
      source,
      skills: LIVE_PROVIDER_SKILLS.map((skill) => ({
        name: skill.dir,
        ref: revisionFor(skill.dir),
        skill_ref: skill.skillRef,
      })),
    }),
  );
  writeLockfile(root, {
    version: 1,
    source,
    skills: LIVE_PROVIDER_SKILLS.map((skill) => {
      const contentHashes = {
        claude: hashProjectSkillForHost({ workspaceRoot: root, host: 'claude', skillName: skill.dir }).contentHash,
        codex: hashProjectSkillForHost({ workspaceRoot: root, host: 'codex', skillName: skill.dir }).contentHash,
      };
      return {
        name: skill.dir,
        ref: revisionFor(skill.dir),
        contentHash: contentHashes.claude,
        contentHashes,
        tools: ['claude', 'codex'],
        skill_ref: parseSkillRef(skill.skillRef),
      };
    }),
  });
  const prepared = prepareVendorSkillMap(root);
  const mapPath = join(root, '.roster', 'vendor-skill-map.json');
  mkdirSync(dirname(mapPath), { recursive: true });
  writeFileSync(mapPath, prepared.content);
}

export type LiveOperatorNotes = Readonly<{
  artifactSha256: string;
  requestHashes: Readonly<Record<'task' | 'record-only', string>>;
}>;

export function writeLiveOperatorNotes(options: Readonly<{
  root: string;
  workflow: RepresentativeWorkflow;
  envelope: HostEnvelope;
  sessionId: string;
  anchorMs: number;
}>): LiveOperatorNotes {
  const { root, workflow, envelope, sessionId, anchorMs } = options;
  const notesDir = join(root, 'notes');
  mkdirSync(notesDir, { recursive: true });
  const providerResults = invokeProvider(workflow, { PATH: process.env['PATH'] ?? '/usr/bin:/bin' }).results;
  const artifactContent = renderWorkflowArtifact(workflow, providerResults);
  writeFileSync(join(notesDir, 'artifact-content.md'), artifactContent);
  const artifactSha = sha256Hex(Buffer.from(artifactContent, 'utf8'));

  // The stdio provider reads one JSON-RPC document from stdin. The host feeds
  // it via `< notes/search-request.json` (a redirect, so the invocation stays
  // a single `node …/server.mjs` command — no printf pipe that would need an
  // extra permitted command class).
  if (workflow.surface === 'stdio-json-rpc') {
    const filters = derivedFiltersA();
    writeFileSync(
      join(notesDir, 'search-request.json'),
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'search',
        params: {
          query: filters.query,
          lookback_hours: filters.lookback_hours,
          require_canonical_url: filters.require_canonical_url,
        },
      })}\n`,
    );
  }

  const requestHashes = {
    task: `sha256:${sha256Hex(readFileSync(workflow.requests.task))}`,
    'record-only': `sha256:${sha256Hex(readFileSync(workflow.requests['record-only']))}`,
  } as const;

  const runTemplate = buildRunPayload({
    workflow,
    anchorMs,
    envelope,
    sessionId,
    requestHash: 'FILL_REQUEST_HASH',
    citedSourceVersionIds: [],
    providerResultCount: workflow.expectedProviderResults,
  });
  (runTemplate as Record<string, unknown>)['sources'] = 'FILL_FROM_BUNDLE';
  writeFileSync(join(notesDir, 'wf-run.template.json'), `${JSON.stringify(runTemplate, null, 2)}\n`);
  writeFileSync(
    join(notesDir, 'wf-artifact.json'),
    `${JSON.stringify(
      buildArtifactPayload({ workflow, artifactBytes: Buffer.from(artifactContent, 'utf8'), envelope, sessionId }),
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(notesDir, 'wf-feedback.json'),
    `${JSON.stringify(buildFeedbackPayload({ workflow, envelope, sessionId }), null, 2)}\n`,
  );
  writeFileSync(
    join(notesDir, 'wf-decision.template.json'),
    `${JSON.stringify(
      buildDecisionPayload({
        workflow,
        action: {
          target: 'FILL_FROM_CANDIDATE_DETAIL',
          effect: 'FILL_FROM_CANDIDATE_DETAIL',
          scope: 'FILL_FROM_CANDIDATE_DETAIL',
          action_digest: 'FILL_FROM_CANDIDATE_DETAIL',
        },
        anchorMs,
        envelope,
      }),
      null,
      2,
    )}\n`,
  );
  const authored = loadAuthoredCandidate(workflow);
  const draftTemplate = {
    readiness_key: 'FILL_FROM_STATUS readiness_key',
    scopeKey: 'FILL_FROM_STATUS scope.key',
    lessonScopeKey: authored.lessonScopeKey,
    lessonId: authored.lessonId,
    draftedByAgentId: 'dreamer',
    lessonPurpose: authored.lessonPurpose,
    lessonBody: authored.lessonBody,
    expectedEffect: authored.expectedEffect,
    conflictingSurvey: 'none-found',
    counterexampleSurvey: 'none-found',
    policyVersion: 'FILL_FROM_STATUS policy.version',
    policyFingerprint: 'FILL_FROM_STATUS policy.fingerprint',
    watermarkOrdinal: 'FILL_FROM_STATUS watermark.ordinal (number)',
    frontierOrdinal: 'FILL_FROM_STATUS frontier.ordinal (number)',
    consumedCompletedRuns: 'FILL_FROM_STATUS evidence.completed_runs (number)',
    consumedFeedbackRecords: 'FILL_FROM_STATUS evidence.feedback_records (number)',
    supersedesCandidateId: null,
    privacyClass: 'internal',
    citations: [
      {
        role: 'supporting',
        evidenceKind: 'feedback',
        runId: null,
        feedbackId: workflow.feedbackId,
        observationOrdinal: 'FILL_FROM_STATUS frontier.ordinal (number)',
      },
    ],
    actor: { actorId: 'dreamer', assurance: 'host-attested', host: envelope, sessionId },
    provenance: {},
  };
  writeFileSync(join(notesDir, 'wf-draft.template.json'), `${JSON.stringify(draftTemplate, null, 2)}\n`);
  return Object.freeze({ artifactSha256: artifactSha, requestHashes });
}

export function deterministicLiveWorkspaceManifestSha256(root: string): string {
  const manifest = buildFileManifest([
    { label: 'workspace', path: root, exclusions: [...LIVE_WORKSPACE_DETERMINISTIC_EXCLUSIONS] },
  ]);
  return `sha256:${manifest.sha256}`;
}

// The T16b recompute path: rebuild the machine-independent pre-session
// workspace slice from the recorded (workflow, host, sessionId, anchor) and
// manifest it under the same exclusions.
export function recomputeDeterministicLiveWorkspaceSha256(options: Readonly<{
  workflow: RepresentativeWorkflow;
  host: HostEnvelope;
  sessionId: string;
  anchorMs: number;
}>): string {
  const fixture = buildContextGoldWorkspace({ registry: 'brain' });
  try {
    const installed = installV2ProjectActivation({ root: fixture.root, host: options.host });
    if (!installed.ok) throw new Error(`activation install failed: ${JSON.stringify(installed.diagnostics)}`);
    materializeLiveSkillBinding(fixture.root);
    writeLiveOperatorNotes({
      root: fixture.root,
      workflow: options.workflow,
      envelope: options.host,
      sessionId: options.sessionId,
      anchorMs: options.anchorMs,
    });
    mkdirSync(join(fixture.root, 'artifacts'), { recursive: true });
    return deterministicLiveWorkspaceManifestSha256(fixture.root);
  } finally {
    fixture.cleanup();
  }
}
