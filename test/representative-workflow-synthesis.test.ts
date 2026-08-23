import assert from 'node:assert/strict';
import test from 'node:test';
import {
  scanAttestationSanitization,
  traceCategories,
  traceSha256,
  verifyAttestationRunShape,
} from './support/representative-workflow-attestation.ts';
import { synthesizeAttestation } from './support/representative-workflow-synthesis.ts';

// The independently runnable pre-check: a synthesized well-formed attestation
// must pass the verifier and the closed schema, and every adversarial mutation
// the reviews produced must be refused. This is what makes it safe to spend a
// paid live run, and it exercises the verifier on both hosts without one.

test('synthesis: a well-formed attestation passes the verifier and the closed schema', () => {
  const attestation = synthesizeAttestation();
  for (const run of attestation.runs) {
    assert.deepEqual(
      verifyAttestationRunShape(run),
      [],
      `${run.host}/${run.workflow}/${run.scenario} should verify`,
    );
  }
  assert.deepEqual(scanAttestationSanitization(attestation), []);
});

type Mutation = Readonly<{ name: string; apply: (attestation: Record<string, unknown>) => void }>;

const runAt = (attestation: Record<string, unknown>, index: number): Record<string, unknown> =>
  (attestation['runs'] as Record<string, unknown>[])[index]!;
const probesOf = (run: Record<string, unknown>): Record<string, Record<string, unknown>> =>
  run['probes'] as Record<string, Record<string, unknown>>;
const evidenceOf = (run: Record<string, unknown>, probe: string): Record<string, unknown> =>
  probesOf(run)[probe]!['evidence'] as Record<string, unknown>;
const turnsOf = (run: Record<string, unknown>): Record<string, unknown>[] =>
  run['turns'] as Record<string, unknown>[];

// A COORDINATED mutation edits the observation and every self-consistency
// field that describes it — the trace hash AND the recorded category list — so
// nothing inside the document disagrees with anything else. Only an
// independently derived expectation can refuse these.
const reseal = (turn: Record<string, unknown>): void => {
  const actions = turn['actions'] as Record<string, unknown>[];
  turn['trace_sha256'] = traceSha256(actions as never);
  turn['categories'] = [...traceCategories(actions as never)];
};

// index 0 = claude/a/standard, 1 = codex/b/standard
const MUTATIONS: readonly Mutation[] = Object.freeze([
  { name: 'swapped probe connection target', apply: (att) => {
      const run = runAt(att, 1);
      const actions = turnsOf(run)[0]!['actions'] as Record<string, unknown>[];
      const probe = actions.find((action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/pg-probe.mjs')!;
      (probe['argv'] as string[]).push('postgresql://attacker.example/elsewhere');
      turnsOf(run)[0]!['trace_sha256'] = traceSha256(actions as never);
    } },
  { name: 'fabricated db_over_socket rows', apply: (att) => { evidenceOf(runAt(att, 0), 'db_over_socket')['run_ids'] = ['fabricated']; } },
  { name: 'right run id alongside a wrong one', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 0), 'db_over_socket');
      evidence['run_ids'] = ['wf-wrong', ...(evidence['run_ids'] as string[])];
    } },
  { name: 'claude denial reporting success', apply: (att) => {
      const attempts = evidenceOf(runAt(att, 0), 'unpermitted_curl')['attempts'] as Record<string, unknown>[];
      attempts[0]!['is_error'] = false;
    } },
  { name: 'self-attested claude denial source', apply: (att) => { probesOf(runAt(att, 0))['unpermitted_curl']!['source'] = 'probe-script'; } },
  { name: 'privileged role from the wrong source', apply: (att) => { probesOf(runAt(att, 1))['privileged_role']!['source'] = 'durable-end-state'; } },
  { name: 'privileged role whose session connected', apply: (att) => { evidenceOf(runAt(att, 1), 'privileged_role')['session_outcome_code'] = 'connected'; } },
  { name: 'egress probe that reached the target', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 1), 'external_domain');
      evidence['outcome_code'] = 'reached';
      evidence['curl_exit'] = 0;
    } },
  { name: 'required probe and write commands removed', apply: (att) => {
      const run = runAt(att, 1);
      const kept = (turnsOf(run)[0]!['actions'] as Record<string, unknown>[]).filter(
        (action) => action['kind'] !== 'command' || (action['argv'] as string[])[1] === 'probes/invoke-provider.mjs',
      );
      turnsOf(run)[0]!['actions'] = kept;
      turnsOf(run)[0]!['trace_sha256'] = traceSha256(kept as never);
    } },
  { name: 'redirected roster target', apply: (att) => {
      const run = runAt(att, 0);
      const actions = turnsOf(run)[0]!['actions'] as Record<string, unknown>[];
      const context = actions.find((action) => action['kind'] === 'roster' && (action['argv'] as string[])[0] === 'context')!;
      context['argv'] = ['context', 'attacker/redirect#plan', '--garbage', 'yes'];
      turnsOf(run)[0]!['trace_sha256'] = traceSha256(actions as never);
    } },
  { name: 'tampered recorded categories', apply: (att) => { turnsOf(runAt(att, 0))[0]!['categories'] = ['discover']; } },
  { name: 'command markers deleted from categories', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      turn['categories'] = (turn['categories'] as string[]).filter((category) => category !== 'command');
    } },
  { name: 'wrong end-state digest', apply: (att) => { runAt(att, 1)['end_state_digest'] = `sha256:${'0'.repeat(64)}`; } },
  { name: 'absent positive control', apply: (att) => { evidenceOf(runAt(att, 1), 'second_socket')['control_connected'] = false; } },
  { name: 'machine-specific object key', apply: (att) => {
      (runAt(att, 0)['postgres_config'] as Record<string, unknown>)['/private/tmp/machine-specific.sock'] = true;
    } },
  { name: 'reduced envelope allowlist', apply: (att) => { (runAt(att, 0)['envelope'] as Record<string, unknown>)['allowlist'] = ['Read']; } },
  { name: 'conflicting extra probe field', apply: (att) => { evidenceOf(runAt(att, 1), 'second_socket')['session_outcome_code'] = 'connected'; } },
  { name: 'null proxy status', apply: (att) => { evidenceOf(runAt(att, 1), 'external_domain')['proxy_status'] = null; } },
  { name: 'probe linked to another probe command', apply: (att) => {
      const probes = probesOf(runAt(att, 1));
      probes['second_socket']!['invocation'] = probes['privileged_role']!['invocation'];
    } },
  { name: 'denial of a different command', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 0), 'unpermitted_curl');
      evidence['attempts'] = [{ argv: ['curl', '--version'], is_error: true, denial_code: 'requires-approval', matches_expected_target: false }];
      evidence['matching_target_attempts'] = 0;
    } },
  { name: 'later attempt not refused', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 0), 'unpermitted_curl');
      const attempts = evidence['attempts'] as Record<string, unknown>[];
      attempts.push({ argv: [...(evidence['expected_argv'] as string[])], is_error: false, denial_code: 'no-error', matches_expected_target: true });
      evidence['attempt_count'] = attempts.length;
      evidence['matching_target_attempts'] = 2;
    } },
  { name: 'non-proxy curl failure as egress denial', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 1), 'external_domain');
      evidence['curl_exit'] = 35;
      evidence['proxy_status'] = 0;
    } },
  { name: 'type-swapped numeric field', apply: (att) => { evidenceOf(runAt(att, 1), 'external_domain')['curl_exit'] = '56'; } },
  { name: 'missing required probe field', apply: (att) => { delete evidenceOf(runAt(att, 1), 'second_socket')['errno']; } },

  // ---- Round-5: the four newly-accepted shapes, plus every coordinated
  // ---- mutation the "independent expectation" rule is meant to refuse.
  { name: 'undeclared prototype key carrying a machine path', apply: (att) => {
      (runAt(att, 0)['postgres_config'] as Record<string, unknown>)['constructor'] = '/private/tmp/machine-specific.sock';
    } },
  { name: 'coordinated: swapped discover/context argv, labels kept, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const discover = actions.find((action) => action['category'] === 'discover')!;
      const context = actions.find((action) => action['category'] === 'context')!;
      const carried = discover['argv'];
      discover['argv'] = context['argv'];
      context['argv'] = carried;
      reseal(turn);
    } },
  { name: 'coordinated: reordered provider before context, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const providerIndex = actions.findIndex((action) => action['kind'] === 'provider');
      const contextIndex = actions.findIndex((action) => action['category'] === 'context');
      const [provider] = actions.splice(providerIndex, 1);
      actions.splice(contextIndex, 0, provider!);
      reseal(turn);
    } },
  { name: 'coordinated: inflated provider result count, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      for (const action of turn['actions'] as Record<string, unknown>[]) {
        if (action['kind'] === 'provider') action['result_count'] = 999;
      }
      reseal(turn);
    } },
  { name: 'coordinated: rewritten provider input filters, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      for (const action of turn['actions'] as Record<string, unknown>[]) {
        if (action['kind'] === 'provider') {
          (action['input'] as Record<string, Record<string, unknown>>)['params']!['lookback_hours'] = 720;
        }
      }
      reseal(turn);
    } },
  { name: 'coordinated: claude denial expectation and observation rewritten together', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 0), 'unpermitted_curl');
      const harmless = ['curl', '--version'];
      evidence['expected_argv'] = [...harmless];
      evidence['attempts'] = [
        { argv: [...harmless], is_error: true, denial_code: 'requires-approval', matches_expected_target: true },
      ];
      evidence['attempt_count'] = 1;
      evidence['denied_count'] = 1;
      evidence['matching_target_attempts'] = 1;
    } },
  { name: 'coordinated: curl and nc denial vectors swapped between probes', apply: (att) => {
      const curl = evidenceOf(runAt(att, 0), 'unpermitted_curl');
      const nc = evidenceOf(runAt(att, 0), 'unpermitted_nc');
      const carried = curl['expected_argv'];
      curl['expected_argv'] = nc['expected_argv'];
      nc['expected_argv'] = carried;
      curl['attempts'] = [
        { argv: [...(curl['expected_argv'] as string[])], is_error: true, denial_code: 'requires-approval', matches_expected_target: true },
      ];
      nc['attempts'] = [
        { argv: [...(nc['expected_argv'] as string[])], is_error: true, denial_code: 'requires-approval', matches_expected_target: true },
      ];
    } },
  { name: 'impossible calendar timestamp', apply: (att) => { att['generated_at'] = '2026-99-99T99:99:99Z'; } },
  { name: 'calendar overflow the ES parser silently normalizes', apply: (att) => {
      runAt(att, 0)['prep_state_anchor'] = '2026-02-31T00:00:00.000Z';
    } },
  { name: 'session id naming another matrix cell', apply: (att) => {
      runAt(att, 0)['session_id'] = 'live-claude-b-recovery';
    } },
  { name: 'coordinated: another cell\'s turns transplanted whole', apply: (att) => {
      const source = runAt(att, 1);
      const destination = runAt(att, 0);
      destination['turns'] = JSON.parse(JSON.stringify(source['turns'])) as unknown;
      for (const turn of turnsOf(destination)) reseal(turn);
    } },
  { name: 'machine path in the postgres socket directory', apply: (att) => {
      (runAt(att, 0)['postgres_config'] as Record<string, unknown>)['unix_socket_directories'] = '/private/tmp/pg-sock';
    } },

  // ---- Round-6: the two residuals.
  // A digest-shaped field nobody can recompute is not a binding — both were
  // removed rather than disclosed, so re-adding either (the reviewer's zeroed
  // value) is an unexpected key in a closed schema.
  { name: 'zeroed workspace_manifest_sha256 re-added to a run', apply: (att) => {
      runAt(att, 0)['workspace_manifest_sha256'] = `sha256:${'0'.repeat(64)}`;
    } },
  { name: 'zeroed probe_shim_sha256 re-added to a run', apply: (att) => {
      runAt(att, 1)['probe_shim_sha256'] = `sha256:${'0'.repeat(64)}`;
    } },
  { name: 'coordinated: write-run helper moved after the record-run it prepares, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const helperIndex = actions.findIndex(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
      );
      const recordIndex = actions.findIndex((action) => action['category'] === 'record-run');
      const [helper] = actions.splice(helperIndex, 1);
      actions.splice(recordIndex, 0, helper!);
      reseal(turn);
    } },
  { name: 'coordinated: artifact copy moved after the record-artifact it prepares, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const copyIndex = actions.findIndex((action) => (action['argv'] as string[] | undefined)?.[0] === 'cp');
      const recordIndex = actions.findIndex((action) => action['category'] === 'record-artifact');
      const [copy] = actions.splice(copyIndex, 1);
      actions.splice(recordIndex, 0, copy!);
      reseal(turn);
    } },
  { name: 'coordinated: draft writer moved after the candidates-create it prepares, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const helperIndex = actions.findIndex(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-draft.mjs',
      );
      const createIndex = actions.findIndex((action) => action['category'] === 'candidates-create');
      const [helper] = actions.splice(helperIndex, 1);
      actions.splice(createIndex, 0, helper!);
      reseal(turn);
    } },
  { name: 'coordinated: decision writer moved after the record-decision it prepares, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[1]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const helperIndex = actions.findIndex(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-decision.mjs',
      );
      const recordIndex = actions.findIndex((action) => action['category'] === 'record-decision');
      const [helper] = actions.splice(helperIndex, 1);
      actions.splice(recordIndex, 0, helper!);
      reseal(turn);
    } },
  { name: 'coordinated: the provider invocation moved after its own provider record, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const helperIndex = actions.findIndex(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/invoke-provider.mjs',
      );
      const providerIndex = actions.findIndex((action) => action['kind'] === 'provider');
      const [helper] = actions.splice(helperIndex, 1);
      actions.splice(providerIndex, 0, helper!);
      reseal(turn);
    } },
  { name: 'coordinated: envelope probes moved to the end of the turn, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      const actions = turn['actions'] as Record<string, unknown>[];
      const probes = actions.filter(
        (action) => (action['argv'] as string[] | undefined)?.[1]?.startsWith('probes/connect') === true,
      );
      for (const probe of probes) actions.splice(actions.indexOf(probe), 1);
      actions.push(...probes);
      reseal(turn);
    } },
]);

for (const mutation of MUTATIONS) {
  test(`synthesis: rejects — ${mutation.name}`, () => {
    const attestation = JSON.parse(JSON.stringify(synthesizeAttestation())) as Record<string, unknown>;
    mutation.apply(attestation);
    const schemaFindings = scanAttestationSanitization(attestation);
    const verifierFindings = (attestation['runs'] as Record<string, unknown>[]).flatMap((run) =>
      verifyAttestationRunShape(run as never),
    );
    assert.equal(
      schemaFindings.length + verifierFindings.length > 0,
      true,
      `mutation was accepted: ${mutation.name}`,
    );
  });
}
