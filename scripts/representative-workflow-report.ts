// Runs the representative-workflow harness scenarios (#360), gates them, and
// writes the dated schema-versioned manifest plus its generated Markdown into
// docs/evals/representative-workflows/. The JSON is the diffable ground truth.
//
//   ROSTER_BRAIN_ADMIN_URL=<admin url> pnpm eval:workflows
//   ROSTER_BRAIN_ADMIN_URL=<admin url> pnpm eval:workflows -- --update-oracle
//
// --update-oracle regenerates test/fixtures/representative-workflows/oracle/
// from the freshly measured scenarios (a reviewed diff), instead of comparing
// against them.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HAS_DB } from '../test/brain-helpers.ts';
import { REPOSITORY_ROOT } from '../test/support/context-gold.ts';
import { lintPrivacyArtifacts } from '../test/support/privacy-lint.ts';
import {
  MAX_MODEL_VISIBLE_OUTPUT_CHARS,
  MAX_TURN_AGGREGATE_CHARS,
  REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT,
  REPRESENTATIVE_WORKFLOW_LINT_TABLES,
  STANDARD_CONTEXT_BUDGET_TOKENS,
  WORKFLOW_ENVELOPE_MATRIX,
  assertNoSecretResidue,
  assertWorkflowLogCoherence,
  canonicalJson,
  normalizeWorkflowOutcome,
  oraclePathFor,
  runLocalCoreScenario,
  runWorkflowScenario,
  type ScenarioRunResult,
  type WorkflowKey,
} from '../test/support/representative-workflow-harness.ts';

export const REPRESENTATIVE_WORKFLOW_MANIFEST_SCHEMA_VERSION = 1;

const DOCS_DIR = join(REPOSITORY_ROOT, 'docs', 'evals', 'representative-workflows');

// The one KNOWN pre-existing gap in the frozen #371 workspace fixture: the
// agent-level channel-drafts tool-use file is not registered in agent.yaml.
// The fixture is frozen by #371's eager-baseline equality test, so #360 pins
// the closed diagnostic set instead of exit 0 (recorded in DEVIATIONS).
export const KNOWN_VALIDATE_DIAGNOSTICS = Object.freeze([
  Object.freeze({
    code: 'UNREGISTERED_RECORD',
    path: 'functions/gtm/agents/social-manager/tools/channel-drafts.yaml',
  }),
]);

type Gate = { name: string; ok: boolean; detail: string };

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function gitDescribe(): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['-C', REPOSITORY_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['-C', REPOSITORY_ROOT, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    return { commit, dirty: status.length > 0 };
  } catch {
    return { commit: '0'.repeat(40), dirty: true };
  }
}

function filesUnder(root: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) files.push(...filesUnder(path));
    else files.push(path);
  }
  return files;
}

export function fixtureTreeSha256(): string {
  const records = filesUnder(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT).map((path) => ({
    path: relative(REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT, path),
    sha256: sha256(readFileSync(path)),
  }));
  return `sha256:${sha256(canonicalJson(records))}`;
}

const HARNESS_FILES: readonly string[] = Object.freeze([
  'test/support/representative-workflow-harness.ts',
  'test/representative-workflows.test.ts',
  'scripts/representative-workflow-report.ts',
]);

export function harnessDigests(): Record<string, string> {
  return Object.fromEntries(
    HARNESS_FILES.map((file) => [file, `sha256:${sha256(readFileSync(join(REPOSITORY_ROOT, file)))}`]),
  );
}

// ROUND-7 BLOCKER 3: what `authoritative: true` actually has to mean.
//
// The dated report used to be checked for the BOOLEAN, the dirty flag, the
// scenario count and the generated Markdown — never for whether its own
// recorded hashes still hold, nor for whether its gates passed. Zeroed hashes
// and `ok: false` gates therefore rode into a report that called itself
// authoritative, as long as the Markdown was regenerated from it. This is the
// one derivation both the test and any future reader share.
export function verifyDatedManifest(manifest: Record<string, unknown>): readonly string[] {
  const findings: string[] = [];
  if (manifest['authoritative'] !== true) findings.push('authoritative is not true');
  if ((manifest['git'] as Record<string, unknown> | undefined)?.['dirty'] !== false) {
    findings.push('generated from a dirty tree');
  }
  if (manifest['fixture_tree_sha256'] !== fixtureTreeSha256()) {
    findings.push('fixture_tree_sha256 does not match the current fixture tree');
  }
  const currentHarness = harnessDigests();
  const recordedHarness = (manifest['harness_digests'] ?? {}) as Record<string, string>;
  for (const [file, digest] of Object.entries(currentHarness)) {
    if (recordedHarness[file] !== digest) findings.push(`harness digest for ${file} does not match`);
  }
  for (const file of Object.keys(recordedHarness)) {
    if (!Object.hasOwn(currentHarness, file)) findings.push(`harness digest names an unknown file ${file}`);
  }
  const recordedOracles = (manifest['oracle_digests'] ?? {}) as Record<string, string>;
  for (const workflow of ['a', 'b'] as const) {
    const expected = `sha256:${sha256(readFileSync(oraclePathFor(workflow)))}`;
    if (recordedOracles[`workflow-${workflow}.json`] !== expected) {
      findings.push(`oracle digest for workflow-${workflow}.json does not match the checked-in oracle`);
    }
  }
  const gates = [
    ...Object.values((manifest['local_core'] ?? {}) as Record<string, { gates?: Gate[] }>).flatMap(
      (entry) => entry.gates ?? [],
    ),
    ...((manifest['scenarios'] ?? []) as { gates?: Gate[] }[]).flatMap((entry) => entry.gates ?? []),
  ];
  if (gates.length === 0) findings.push('an authoritative report must carry gates');
  for (const gate of gates) {
    if (gate.ok !== true) findings.push(`gate '${gate.name}' did not pass`);
  }
  return Object.freeze(findings);
}

function localCoreGates(workflow: WorkflowKey): Gate[] {
  const result = runLocalCoreScenario(workflow);
  const gates: Gate[] = [];
  gates.push({
    name: `local-core-${workflow}-thin-bundle`,
    ok: result.diagnostics.includes('BRAIN_NOT_CONFIGURED')
      && (result.bundle['brain_evidence'] as unknown[]).length === 0,
    detail: `diagnostics [${result.diagnostics.join(', ')}], brain evidence empty`,
  });
  gates.push({
    name: `local-core-${workflow}-determinism`,
    ok: result.byteIdentical,
    detail: 'two consecutive context invocations byte-identical',
  });
  gates.push({
    name: `local-core-${workflow}-validate-closed-set`,
    ok: canonicalJson(result.validateDiagnostics) === canonicalJson(KNOWN_VALIDATE_DIAGNOSTICS),
    detail: `validate diagnostics ${JSON.stringify(result.validateDiagnostics)} (the known frozen-fixture gap only)`,
  });
  return gates;
}

type ScenarioReport = {
  workflow: WorkflowKey;
  scenario: 'standard' | 'recovery';
  envelope: 'claude' | 'codex';
  measured: {
    max_output_chars: number;
    max_output_category: string;
    max_turn_aggregate_chars: number;
    max_turn: string;
  };
  checkpoints: readonly Record<string, unknown>[];
  gates: Gate[];
  normalization_map: Readonly<Record<string, string>>;
};

async function runScenario(
  entry: (typeof WORKFLOW_ENVELOPE_MATRIX)[number],
  updateOracle: boolean,
  oracleDrafts: Map<WorkflowKey, Record<string, unknown>>,
): Promise<{ report: ScenarioReport; result: ScenarioRunResult }> {
  const result = await runWorkflowScenario(entry);
  const gates: Gate[] = [];

  let coherence = 'command ordering satisfies every durable obligation';
  let coherenceOk = true;
  try {
    assertWorkflowLogCoherence(result.log, entry.scenario);
  } catch (error) {
    coherenceOk = false;
    coherence = (error as Error).message;
  }
  gates.push({ name: 'coherence', ok: coherenceOk, detail: coherence });

  let residueOk = true;
  let residueDetail = `no secret residue across ${result.captures.length} captures`;
  try {
    for (const capture of result.captures) {
      assertNoSecretResidue(
        `${entry.workflow}/${entry.scenario}/${capture.turn}/${capture.category}`,
        `${capture.stdout}\n${capture.stderr}`,
        result.needles,
      );
    }
  } catch (error) {
    residueOk = false;
    residueDetail = (error as Error).message;
  }
  gates.push({ name: 'secret-residue', ok: residueOk, detail: residueDetail });

  gates.push({
    name: 'ceilings',
    ok:
      result.ceilings.maxOutputChars <= MAX_MODEL_VISIBLE_OUTPUT_CHARS
      && result.ceilings.maxTurnAggregateChars <= MAX_TURN_AGGREGATE_CHARS,
    detail: `max output ${result.ceilings.maxOutputChars} (${result.ceilings.maxOutputCategory}) ≤ ${MAX_MODEL_VISIBLE_OUTPUT_CHARS}; max turn ${result.ceilings.maxTurnAggregateChars} (${result.ceilings.maxTurnName}) ≤ ${MAX_TURN_AGGREGATE_CHARS}`,
  });

  for (const checkpoint of result.checkpoints) {
    gates.push({
      name: `cross-envelope-${checkpoint.point}`,
      ok:
        checkpoint.discoverIdentical
        && checkpoint.contextIdentical
        && checkpoint.dreamStatusNormalizedIdentical,
      detail: `discover=${String(checkpoint.discoverIdentical)} context=${String(checkpoint.contextIdentical)} dream-status(normalized)=${String(checkpoint.dreamStatusNormalizedIdentical)}`,
    });
  }

  const normalized = normalizeWorkflowOutcome(result.outcome);
  const draft = oracleDrafts.get(entry.workflow) ?? {
    schema_version: 1,
    workflow: entry.workflow,
    scenarios: {} as Record<string, unknown>,
  };
  (draft['scenarios'] as Record<string, unknown>)[entry.scenario] = normalized.normalized;
  oracleDrafts.set(entry.workflow, draft);

  if (!updateOracle) {
    let oracleOk = false;
    let oracleDetail = '';
    try {
      const oracle = JSON.parse(readFileSync(oraclePathFor(entry.workflow), 'utf8')) as {
        scenarios: Record<string, unknown>;
      };
      const expected = oracle.scenarios[entry.scenario];
      oracleOk = canonicalJson(expected) === canonicalJson(normalized.normalized);
      oracleDetail = oracleOk
        ? 'normalized outcome deep-equals the checked-in oracle'
        : 'normalized outcome diverges from the oracle (recomputed value printed to stderr)';
      if (!oracleOk) {
        console.error(`--- recomputed ${entry.workflow}/${entry.scenario} ---`);
        console.error(JSON.stringify(normalized.normalized, null, 1));
      }
    } catch (error) {
      oracleDetail = `oracle unreadable: ${(error as Error).message}`;
    }
    gates.push({ name: 'oracle-equality', ok: oracleOk, detail: oracleDetail });
  }

  return {
    report: {
      workflow: entry.workflow,
      scenario: entry.scenario,
      envelope: entry.envelope,
      measured: {
        max_output_chars: result.ceilings.maxOutputChars,
        max_output_category: result.ceilings.maxOutputCategory,
        max_turn_aggregate_chars: result.ceilings.maxTurnAggregateChars,
        max_turn: result.ceilings.maxTurnName,
      },
      checkpoints: result.checkpoints as unknown as Record<string, unknown>[],
      gates,
      normalization_map: normalized.replacementMap,
    },
    result,
  };
}

export function renderMarkdown(manifest: Record<string, unknown>): string {
  const scenarios = manifest['scenarios'] as ScenarioReport[];
  const localCore = manifest['local_core'] as { workflow: string; gates: Gate[] }[];
  const lines: string[] = [
    '# Representative host-interpreted workflows — evaluation report',
    '',
    `Generated ${String(manifest['generated_at'])} at commit \`${String((manifest['git'] as Record<string, unknown>)['commit']).slice(0, 12)}\`${(manifest['git'] as Record<string, unknown>)['dirty'] === true ? ' (dirty tree — non-authoritative)' : ''}.`,
    '',
    `Standard-scenario context budget: ${String((manifest['config'] as Record<string, unknown>)['standard_budget_tokens'])} tokens. Physical object store: ${String((manifest['environment'] as Record<string, unknown>)['physical_store'])}. PostgreSQL: ${String((manifest['environment'] as Record<string, unknown>)['postgres'] ?? 'not run')}.`,
    '',
    '## Scenario gates',
    '',
    '| workflow | scenario | envelope | gate | ok | detail |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const scenario of scenarios) {
    for (const gate of scenario.gates) {
      lines.push(
        `| ${scenario.workflow} | ${scenario.scenario} | ${scenario.envelope} | ${gate.name} | ${gate.ok ? 'pass' : 'FAIL'} | ${gate.detail.replaceAll('|', '\\|')} |`,
      );
    }
  }
  lines.push('', '## Local-core gates', '', '| workflow | gate | ok | detail |', '| --- | --- | --- | --- |');
  for (const entry of localCore) {
    for (const gate of entry.gates) {
      lines.push(`| ${entry.workflow} | ${gate.name} | ${gate.ok ? 'pass' : 'FAIL'} | ${gate.detail.replaceAll('|', '\\|')} |`);
    }
  }
  lines.push(
    '',
    '## Measured session ceilings',
    '',
    '| workflow | scenario | max output chars | max turn chars |',
    '| --- | --- | --- | --- |',
  );
  for (const scenario of scenarios) {
    lines.push(
      `| ${scenario.workflow} | ${scenario.scenario} | ${scenario.measured.max_output_chars} (${scenario.measured.max_output_category}) | ${scenario.measured.max_turn_aggregate_chars} (${scenario.measured.max_turn}) |`,
    );
  }
  lines.push(
    '',
    `Ceiling constants: per-output ≤ ${MAX_MODEL_VISIBLE_OUTPUT_CHARS}, per-turn ≤ ${MAX_TURN_AGGREGATE_CHARS} (measured+25 %, derivation in the harness).`,
    '',
    'Ownership: #371 (`docs/evals/context-quality/`) remains the release-criterion authority for reduction/equivalence; this suite is the workflow-composition proof and carries its own seeded-bundle quality gates (T10).',
    '',
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const updateOracle = process.argv.includes('--update-oracle');
  if (!HAS_DB) {
    console.error('ROSTER_BRAIN_ADMIN_URL is not set: the DB scenarios cannot run.');
    process.exit(2);
  }

  const localCore = (['a', 'b'] as const).map((workflow) => ({
    workflow,
    gates: localCoreGates(workflow),
  }));

  const oracleDrafts = new Map<WorkflowKey, Record<string, unknown>>();
  const scenarios: ScenarioReport[] = [];
  const pg = (await import('pg')).default;
  const adminProbe = new pg.Client({ connectionString: process.env['ROSTER_BRAIN_ADMIN_URL'] });
  await adminProbe.connect();
  const postgres = (await adminProbe.query<{ server_version: string }>('SHOW server_version')).rows[0]!
    .server_version;
  await adminProbe.end();
  for (const entry of WORKFLOW_ENVELOPE_MATRIX) {
    const { report } = await runScenario(entry, updateOracle, oracleDrafts);
    scenarios.push(report);
  }

  if (updateOracle) {
    for (const [workflow, draft] of oracleDrafts) {
      writeFileSync(oraclePathFor(workflow), `${JSON.stringify(draft, null, 1)}\n`, 'utf8');
      console.log(`oracle updated: ${relative(REPOSITORY_ROOT, oraclePathFor(workflow))}`);
    }
  }

  const oracleDigests: Record<string, string> = {};
  for (const workflow of ['a', 'b'] as const) {
    try {
      oracleDigests[`workflow-${workflow}.json`] = `sha256:${sha256(readFileSync(oraclePathFor(workflow)))}`;
    } catch {
      oracleDigests[`workflow-${workflow}.json`] = 'sha256:absent';
    }
  }

  const git = gitDescribe();
  const manifest: Record<string, unknown> = {
    schema_version: REPRESENTATIVE_WORKFLOW_MANIFEST_SCHEMA_VERSION,
    kind: 'representative_workflow_manifest',
    generated_at: new Date().toISOString(),
    authoritative: !git.dirty,
    git,
    fixture_tree_sha256: fixtureTreeSha256(),
    harness_digests: harnessDigests(),
    oracle_digests: oracleDigests,
    environment: {
      node: process.version,
      os: `${process.platform}-${process.arch}`,
      kind: process.env['CI'] === undefined ? 'dev' : 'ci',
      postgres,
      physical_store: process.env['ROSTER_TEST_S3_ENDPOINT'] === undefined ? 'in-memory' : 'minio',
    },
    config: {
      standard_budget_tokens: STANDARD_CONTEXT_BUDGET_TOKENS,
      max_model_visible_output_chars: MAX_MODEL_VISIBLE_OUTPUT_CHARS,
      max_turn_aggregate_chars: MAX_TURN_AGGREGATE_CHARS,
    },
    local_core: localCore,
    scenarios,
    timings: { wall_clock_ms: Date.now() - startedAt },
  };

  mkdirSync(DOCS_DIR, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const jsonPath = join(DOCS_DIR, `${date}.json`);
  const mdPath = join(DOCS_DIR, `${date}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(manifest, null, 1)}\n`, 'utf8');
  writeFileSync(mdPath, renderMarkdown(manifest), 'utf8');

  const findings = lintPrivacyArtifacts({
    root: REPOSITORY_ROOT,
    scanDirs: [DOCS_DIR, REPRESENTATIVE_WORKFLOW_FIXTURE_ROOT],
    tables: REPRESENTATIVE_WORKFLOW_LINT_TABLES,
  });
  if (findings.length > 0) {
    console.error(`privacy lint failed over the written artifacts: ${JSON.stringify(findings, null, 1)}`);
    process.exit(1);
  }

  const allGates = [
    ...localCore.flatMap((entry) => entry.gates),
    ...scenarios.flatMap((entry) => entry.gates),
  ];
  const failed = allGates.filter((gate) => !gate.ok);
  console.log(`wrote ${relative(REPOSITORY_ROOT, jsonPath)} (${allGates.length} gates, ${failed.length} failing)`);
  if (failed.length > 0) {
    for (const gate of failed) console.error(`FAIL ${gate.name}: ${gate.detail}`);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1]?.endsWith('representative-workflow-report.ts') ?? false;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
