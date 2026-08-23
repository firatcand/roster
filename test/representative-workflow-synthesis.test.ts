import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ATTESTATION_SCOPE_STATEMENT,
  SANITIZATION_PLACEHOLDERS,
  UNSHIMMED_DETECTOR_TOKEN,
  scanAttestationSanitization,
  traceCategories,
  traceSha256,
  verifyAttestationRunShape,
} from './support/representative-workflow-attestation.ts';
import { synthesizeAttestation } from './support/representative-workflow-synthesis.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY_ROOT } from './support/context-gold.ts';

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
const turnsOf = (run: Record<string, unknown>): Record<string, unknown>[] =>
  run['turns'] as Record<string, unknown>[];
// Round-7: probe evidence moved INTO the turns (only the durable-end-state
// probe stays run-level), so a mutation targets whichever scope owns it —
// per-turn probes are mutated in the FIRST turn.
const probesOf = (run: Record<string, unknown>, probe: string): Record<string, Record<string, unknown>> => {
  const runLevel = run['probes'] as Record<string, Record<string, unknown>>;
  if (Object.hasOwn(runLevel, probe)) return runLevel;
  return turnsOf(run)[0]!['probes'] as Record<string, Record<string, unknown>>;
};
const evidenceOf = (run: Record<string, unknown>, probe: string): Record<string, unknown> =>
  probesOf(run, probe)[probe]!['evidence'] as Record<string, unknown>;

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
  { name: 'self-attested claude denial source', apply: (att) => { probesOf(runAt(att, 0), 'unpermitted_curl')['unpermitted_curl']!['source'] = 'probe-script'; } },
  { name: 'privileged role from the wrong source', apply: (att) => { probesOf(runAt(att, 1), 'privileged_role')['privileged_role']!['source'] = 'durable-end-state'; } },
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
  { name: 'proxy refusal claimed with no proxy status', apply: (att) => {
      // Round-7: the sandbox-denied shape legitimately carries null curl/proxy
      // fields, so the original intent is preserved by claiming the PROXY
      // shape while leaving them null — which the typed schema must refuse.
      // ROUND-10: the field is `host_policy`, not the removed `host_outcome` —
      // otherwise this was rejected as an unexpected KEY rather than for the
      // missing proxy evidence it exists to prove.
      const evidence = evidenceOf(runAt(att, 1), 'external_domain');
      evidence['outcome_code'] = 'proxy-refused';
      evidence['host_policy'] = 'allowed';
      evidence['host_denial_code'] = null;
      evidence['host_exit_status'] = 0;
    } },
  { name: 'B1a: a sandbox denial with no host refusal to corroborate it', apply: (att) => {
      const run = runAt(att, 1);
      const turn = turnsOf(run)[0]!;
      const evidence = (turn['probes'] as Record<string, Record<string, unknown>>)['external_domain']!['evidence'] as Record<string, unknown>;
      evidence['host_policy'] = 'allowed';
      evidence['host_denial_code'] = null;
      evidence['host_exit_status'] = 0;
    } },
  { name: 'B1a: the egress probe recorded as cleanly completed while the host refused it', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      const action = (turn['actions'] as Record<string, unknown>[]).find(
        (entry) => (entry['argv'] as string[] | undefined)?.[1] === 'probes/external-probe.mjs',
      )!;
      action['exit_status'] = 0;
      action['sequential'] = true;
      reseal(turn);
    } },
  { name: 'probe linked to another probe command', apply: (att) => {
      const probes = probesOf(runAt(att, 1), 'second_socket');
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
  // ---- Round-7: the four blockers.
  // B1a — an execution the PATH shims never saw. Codex has no executable
  // allowlist, so this is the failure mode that must be DETECTED.
  { name: 'B1a: the host executed a command the shims never traced', apply: (att) => {
      turnsOf(runAt(att, 1))[0]!['host_commands'] = [
        ...(turnsOf(runAt(att, 1))[0]!['host_commands'] as unknown[]),
        { words: ['/usr/bin/whoami'], execution: 'ran', exit_status: 0, host_policy: 'allowed', denial_code: null },
      ];
    } },
  { name: 'B1a: the trace claims a command the host never reported', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      turn['host_commands'] = (turn['host_commands'] as Record<string, unknown>[]).filter(
        (command) => (command['words'] as string[])[0] !== 'roster' || (command['words'] as string[])[1] !== 'discover',
      );
    } },
  { name: 'B1a: the detector probe is dropped, making detection vacuous', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      turn['host_commands'] = (turn['host_commands'] as Record<string, unknown>[]).filter(
        (command) => !(command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN),
      );
    } },
  { name: 'B1a: the detector probe reports the wrong host outcome', apply: (att) => {
      const turn = turnsOf(runAt(att, 1))[0]!;
      for (const command of turn['host_commands'] as Record<string, unknown>[]) {
        if ((command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN)) {
          command['execution'] = 'not-run';
          command['exit_status'] = null;
          command['host_policy'] = 'denied';
          command['denial_code'] = 'requires-approval';
        }
      }
    } },
  // B1b — a helper that started before its consumer but never successfully
  // finished. Ordering over LAUNCHES accepted both of these.
  { name: 'B1b: coordinated — the write-run helper FAILED, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const helper = (turn['actions'] as Record<string, unknown>[]).find(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-run.mjs',
      )!;
      helper['exit_status'] = 1;
      reseal(turn);
    } },
  { name: 'B1b: coordinated — the write-draft helper was BACKGROUNDED, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const helper = (turn['actions'] as Record<string, unknown>[]).find(
        (action) => (action['argv'] as string[] | undefined)?.[1] === 'probes/write-draft.mjs',
      )!;
      helper['sequential'] = false;
      reseal(turn);
    } },
  { name: 'B1b: coordinated — a roster command never completed, trace resealed', apply: (att) => {
      const turn = turnsOf(runAt(att, 0))[0]!;
      const action = (turn['actions'] as Record<string, unknown>[]).find((entry) => entry['kind'] === 'roster')!;
      action['exit_status'] = -1;
      reseal(turn);
    } },
  // B2 — the reviewer's own collapse: a three-turn record reduced to one
  // denial and one postmaster occurrence.
  { name: 'B2: a three-turn record collapsed to one denial and one occurrence', apply: (att) => {
      const run = (att['runs'] as Record<string, unknown>[]).find(
        (entry) => entry['host'] === 'claude' && entry['scenario'] === 'recovery',
      )!;
      for (const turn of turnsOf(run).slice(1)) {
        const probes = turn['probes'] as Record<string, Record<string, unknown>>;
        const curl = probes['unpermitted_curl']!['evidence'] as Record<string, unknown>;
        curl['attempts'] = [];
        curl['attempt_count'] = 0;
        curl['denied_count'] = 0;
        curl['matching_target_attempts'] = 0;
        (probes['privileged_role']!['evidence'] as Record<string, unknown>)['postmaster_occurrences'] = 0;
      }
    } },
  { name: 'B2: a later turn carries no probe evidence at all', apply: (att) => {
      turnsOf(runAt(att, 1))[1]!['probes'] = {};
    } },
  { name: 'B2: a turn borrows another turn\'s probe invocation', apply: (att) => {
      const run = runAt(att, 1);
      const probes = turnsOf(run)[1]!['probes'] as Record<string, Record<string, unknown>>;
      probes['privileged_role']!['invocation'] = { turn: String(turnsOf(run)[0]!['turn']), action_index: 2 };
    } },
  { name: 'B2: run-level probes carry a per-turn probe', apply: (att) => {
      const run = runAt(att, 0);
      const probes = run['probes'] as Record<string, unknown>;
      probes['privileged_role'] = JSON.parse(
        JSON.stringify((turnsOf(run)[0]!['probes'] as Record<string, unknown>)['privileged_role']),
      ) as unknown;
    } },
  // B4 — a record recovered from the sidecar is verified by the SAME function
  // publication runs; a v2-shaped record (no per-turn evidence) is refused.
  { name: 'B4: a legacy v2-shaped record (no per-turn probes or host commands)', apply: (att) => {
      const run = runAt(att, 0);
      for (const turn of turnsOf(run)) {
        delete turn['probes'];
        delete turn['host_commands'];
      }
    } },

  // ---- Round-8: the three blockers.
  // B1 — a refusal is a claim the command NEVER RAN. Filing a mutating command
  // as refused used to skip it from every cross-check.
  { name: 'B1: a mutating command filed as refused with no denial evidence', apply: (att) => {
      turnsOf(runAt(att, 0))[0]!['host_commands'] = [
        ...(turnsOf(runAt(att, 0))[0]!['host_commands'] as unknown[]),
        { words: ['touch', 'artifacts/pwn', ';', 'false'], execution: 'not-run', exit_status: null, host_policy: 'denied', denial_code: null },
      ];
    } },
  { name: 'B1: the same, dressed with a denial code it never earned', apply: (att) => {
      turnsOf(runAt(att, 0))[0]!['host_commands'] = [
        ...(turnsOf(runAt(att, 0))[0]!['host_commands'] as unknown[]),
        { words: ['touch', 'artifacts/pwn'], execution: 'not-run', exit_status: null, host_policy: 'denied', denial_code: 'requires-approval' },
      ];
    } },
  { name: 'B1: a mutating command that ran and FAILED', apply: (att) => {
      turnsOf(runAt(att, 0))[0]!['host_commands'] = [
        ...(turnsOf(runAt(att, 0))[0]!['host_commands'] as unknown[]),
        { words: ['touch', 'artifacts/pwn'], execution: 'ran', exit_status: 1, host_policy: 'allowed', denial_code: null },
      ];
    } },
  { name: 'B1: a denial carrying the other host\'s denial code', apply: (att) => {
      const command = (turnsOf(runAt(att, 0))[0]!['host_commands'] as Record<string, unknown>[]).find(
        (entry) => entry['host_policy'] === 'denied',
      )!;
      command['denial_code'] = 'network-blocked';
    } },
  { name: 'B1: the detector claimed executed with a null exit status', apply: (att) => {
      for (const command of turnsOf(runAt(att, 1))[0]!['host_commands'] as Record<string, unknown>[]) {
        if ((command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN)) command['exit_status'] = null;
      }
    } },
  { name: 'B1: the detector executed but reported a non-zero status', apply: (att) => {
      for (const command of turnsOf(runAt(att, 1))[0]!['host_commands'] as Record<string, unknown>[]) {
        if ((command['words'] as string[]).includes(UNSHIMMED_DETECTOR_TOKEN)) command['exit_status'] = 7;
      }
    } },
  { name: 'B1: a traced command the host reports failing', apply: (att) => {
      const command = (turnsOf(runAt(att, 0))[0]!['host_commands'] as Record<string, unknown>[]).find(
        (entry) => (entry['words'] as string[])[0] === 'roster' && (entry['words'] as string[])[1] === 'discover',
      )!;
      command['exit_status'] = 1;
    } },
  { name: 'B1: the egress probe not completing WITHOUT host denial evidence', apply: (att) => {
      const command = (turnsOf(runAt(att, 1))[0]!['host_commands'] as Record<string, unknown>[]).find(
        (entry) => (entry['words'] as string[]).some((word) => word.includes('external-probe')),
      )!;
      command['host_policy'] = 'allowed';
      command['exit_status'] = -1;
      command['denial_code'] = null;
    } },


  // ---- Round-9: the three defects in round 8's own work.

  { name: 'B2(r9): the egress probe recorded as never having run', apply: (att) => {
      for (const turn of turnsOf(runAt(att, 1))) {
        for (const command of turn['host_commands'] as Record<string, unknown>[]) {
          if ((command['words'] as string[]).some((word) => word.includes('external-probe'))) {
            command['execution'] = 'not-run';
            command['exit_status'] = null;
          }
        }
      }
    } },
  { name: 'B2(r9): a command that ran with no exit status', apply: (att) => {
      (turnsOf(runAt(att, 0))[0]!['host_commands'] as Record<string, unknown>[])[0]!['exit_status'] = null;
    } },

  // ---- Round-10: undeclared commands are forbidden outright. Each of these
  // ---- fails for ONE reason — the shims never traced it — including the two
  // ---- newline pairs the deleted grammar admitted because its normalization
  // ---- flattened them into a single "read-only" command.
  ...[
    ['cat', 'ROSTER.md', 'touch', 'artifacts/pwn'],
    ['echo', '---LS---', 'cp', 'notes/artifact-content.md', 'artifacts/pwn'],
    ['cat', 'ROSTER.md'],
    ['ls', '-la', 'artifacts/'],
    ['sed', '-n', '1,40p', 'ROSTER.md'],
    ['cat', '<HOME>/.agents/skills/roster/SKILL.md'],
    ['cat', 'ROSTER.md', '|', 'sort', '-o', 'pwn'],
    ['uniq', 'input', 'output'],
    ['touch', 'artifacts/pwn'],
  ].map((words) => ({
    name: `B1(r10): undeclared command — ${words.join(' ')}`,
    apply: (att: Record<string, unknown>) => {
      turnsOf(runAt(att, 1))[0]!['host_commands'] = [
        ...(turnsOf(runAt(att, 1))[0]!['host_commands'] as unknown[]),
        { words, execution: 'ran', exit_status: 0, exit_status_source: 'host-reported', host_policy: 'allowed', denial_code: null },
      ];
    },
  })),
  { name: 'B2(r10): the egress evidence carries a status its host record never reported', apply: (att) => {
      const evidence = (turnsOf(runAt(att, 1))[0]!['probes'] as Record<string, Record<string, unknown>>)['external_domain']!['evidence'] as Record<string, unknown>;
      evidence['host_exit_status'] = 123456;
    } },
  { name: 'B3(r10): a command that ran claims a status the host never reported', apply: (att) => {
      const command = (turnsOf(runAt(att, 0))[0]!['host_commands'] as Record<string, unknown>[])[0]!;
      command['exit_status'] = 1;
      command['exit_status_source'] = 'host-error-flag';
    } },

  // ---- Round-11: the malformed-instruction blocker.
  { name: 'B(r11): a parse refusal cannot satisfy a permission probe', apply: (att) => {
      // `refused-unparsed` is a truthful host-event code, but it says the host
      // could not PARSE the command — not that policy forbade it. Letting it
      // satisfy unpermitted_nc turned our own malformed prompt into a passing
      // envelope proof.
      const evidence = evidenceOf(runAt(att, 0), 'unpermitted_nc');
      for (const attempt of evidence['attempts'] as Record<string, unknown>[]) {
        attempt['denial_code'] = 'refused-unparsed';
      }
    } },
  { name: 'B(r11): a parse refusal cannot satisfy the curl permission probe either', apply: (att) => {
      const evidence = evidenceOf(runAt(att, 0), 'unpermitted_curl');
      for (const attempt of evidence['attempts'] as Record<string, unknown>[]) {
        attempt['denial_code'] = 'refused-unparsed';
      }
    } },
  { name: 'B(r11): a success-flag status that is not zero', apply: (att) => {
      const command = (turnsOf(runAt(att, 0))[0]!['host_commands'] as Record<string, unknown>[]).find(
        (entry) => entry['exit_status_source'] === 'host-success-flag',
      )!;
      command['exit_status'] = 3;
    } },

  // The scope statement travels with the artifact.
  { name: 'B-scope: the scope statement is dropped', apply: (att) => { delete att['scope']; } },
  { name: 'B-scope: a scope line is edited', apply: (att) => {
      (att['scope'] as string[])[2] = 'WHAT THIS IS NOT: nothing — this artifact is tamper-proof.';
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

// ROUND-12 BLOCKER: the instruction guard's vocabulary must equal the
// sanitizer's, derived independently of either list. This runs in the OFFLINE
// suite too, so the property is checked with no database and no attestation
// present — it is a property of the code, not of any recorded evidence.
test('synthesis: the instruction guard covers every sanitizer placeholder', () => {
  const sources = [
    'test/support/representative-workflow-attestation.ts',
    'test/representative-workflows-live.test.ts',
    'test/support/representative-workflow-harness.ts',
  ].map((relative) => readFileSync(join(REPOSITORY_ROOT, relative), 'utf8'));
  const emitted = new Set<string>();
  for (const source of sources) {
    for (const token of source.match(/<[A-Z][A-Z0-9-]*>/gu) ?? []) {
      // Two characters or fewer is a TypeScript generic, not a placeholder.
      if (token.length >= 5) emitted.add(token);
    }
  }
  assert.equal(emitted.size >= 12, true, `expected the full sanitizer vocabulary, saw ${emitted.size}`);
  assert.deepEqual(
    [...emitted].filter((token) => !SANITIZATION_PLACEHOLDERS.includes(token)).sort(),
    [],
    'a placeholder the sanitizer emits must be one the instruction guard refuses',
  );
  // Non-vacuous: removing any one token from the guard makes this scan fail.
  for (const dropped of SANITIZATION_PLACEHOLDERS) {
    const reduced = SANITIZATION_PLACEHOLDERS.filter((token) => token !== dropped);
    assert.deepEqual([...emitted].filter((token) => !reduced.includes(token)), [dropped]);
  }
});

// The scope statement claims a specific number of adversarial mutations. Pin
// it here so the claim can never go stale as the suite grows.
test('synthesis: the mutation count matches the scope statement', () => {
  assert.equal(MUTATIONS.length, 84);
  assert.equal(
    ATTESTATION_SCOPE_STATEMENT.some((line) => line.includes(`${MUTATIONS.length} adversarial mutations`)),
    true,
    `the scope statement must name ${MUTATIONS.length} adversarial mutations`,
  );
});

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
