import assert from 'node:assert/strict';
import test from 'node:test';
import {
  scanAttestationSanitization,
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
