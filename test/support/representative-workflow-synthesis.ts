import { readFileSync } from 'node:fs';
import {
  ATTESTATION_SCOPE_STATEMENT,
  commandKeyOf,
  REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION,
  expectedActionSequence,
  expectedEnvelope,
  expectedUnpermittedProbeArgv,
  oracleEndStateDigest,
  traceCategories,
  traceSha256,
  DETECTOR_PROBE_OUTCOME,
  EXPECTED_PROVIDER,
  PRIVILEGED_PROBE_ROLE,
  STAGING_SOCKET_DIR_PLACEHOLDER,
  UNSHIMMED_DETECTOR_ARGV,
  type AttestationRunRecord,
  type RepresentativeWorkflowAttestation,
  type SemanticTraceAction,
} from './representative-workflow-attestation.ts';
import { REPRESENTATIVE_WORKFLOWS, oraclePathFor, type HostEnvelope, type WorkflowKey } from './representative-workflow-harness.ts';

// A SYNTHESIZED well-formed attestation, built from the frozen oracle exactly
// as a delivered live run would record it. It exists so the verifier, the
// closed schema and every adversarial mutation can be exercised WITHOUT
// spending a paid host session — the round-3/4 pre-check, checked in so it is
// independently runnable (`node --test test/representative-workflow-synthesis.test.ts`).

const DIGEST = (seed: string): string => `sha256:${seed.repeat(64).slice(0, 64)}`;

export function synthesizeRun(
  host: HostEnvelope,
  workflow: WorkflowKey,
  scenario: 'standard' | 'recovery',
): AttestationRunRecord {
  const definition = REPRESENTATIVE_WORKFLOWS[workflow];
  const oracle = JSON.parse(readFileSync(oraclePathFor(workflow), 'utf8')) as {
    scenarios: Record<string, Record<string, Record<string, unknown>>>;
  };
  const outcome = oracle.scenarios[scenario]!;
  const turnNames = scenario === 'standard' ? ['task', 'approve'] : ['record-only', 'recover', 'approve'];
  const artifact = definition.artifactFileName;

  const turns = turnNames.map((turn) => {
    // ROUND-6 RESIDUAL 2: the turn is materialized from the SAME complete
    // sequence derivation the verifier checks — probes first, then every
    // payload helper in the runbook position that puts it ahead of the action
    // it prepares. The previous synthesizer placed each helper immediately
    // before its own category and the artifact copy at the END of the turn,
    // which no delivered run ever did: the fixture modelled an order the
    // verifier could not have distinguished from a forgery.
    const actions: SemanticTraceAction[] = expectedActionSequence({
      host,
      workflow,
      scenario,
      turn,
      artifactFileName: artifact,
    }).map((slot) => {
      if (slot.kind === 'provider') {
        const provider = EXPECTED_PROVIDER[workflow];
        return {
          kind: 'provider',
          provider: provider.provider,
          shape: provider.shape,
          input: JSON.parse(JSON.stringify(provider.input)) as Record<string, unknown>,
          result_count: provider.resultCount,
        };
      }
      // ROUND-7 BLOCKER 1b: a synthesized action carries its COMPLETION, the
      // way the shim records it — exit 0, and nothing else started while it
      // ran. The one exception is the egress probe under Codex, which the
      // sandbox kills before it can record an end line.
      if (slot.kind === 'command') {
        const denied = host === 'codex' && slot.argv[1] === 'probes/external-probe.mjs';
        return {
          kind: 'command',
          argv: [...slot.argv],
          exit_status: denied ? -1 : 0,
          sequential: !denied,
        };
      }
      return { kind: 'roster', category: slot.category as never, argv: [...slot.argv!], exit_status: 0, sequential: true };
    });

    // ROUND-7 BLOCKER 1a: the host's own attested command record for the turn
    // — every traced command, plus the unshimmed detector probe the runbook
    // makes each session attempt (executed on Codex, refused by Claude's
    // allowlist).
    const hostCommands = [
      ...actions
        .filter((action) => action.kind !== 'provider')
        .map((action) => {
          const key = commandKeyOf(action.kind === 'roster' ? ['roster', ...action.argv] : action.argv);
          // ROUND-9 BLOCKER 2: the egress probe RAN and was then denied by the
          // host's network policy — it is not a command that never ran, and it
          // carries the status the host reported for it.
          const denied = action.kind === 'command' && action.exit_status !== 0;
          const words = key.split(' ');
          return denied
            ? {
                words,
                execution: 'ran' as const,
                exit_status: -1,
                exit_status_source: 'host-reported' as const,
                host_policy: 'denied' as const,
                denial_code: 'network-blocked',
              }
            : {
                words,
                execution: 'ran' as const,
                exit_status: 0,
                // ROUND-11 (nonblocking): Claude infers 0 from a success FLAG;
                // Codex hands over a real number.
                exit_status_source:
                  host === 'claude' ? ('host-success-flag' as const) : ('host-reported' as const),
                host_policy: 'allowed' as const,
                denial_code: null,
              };
        }),
      // ROUND-10: no orientation command is modelled any more. Undeclared
      // commands are forbidden outright, so a well-behaved host runs exactly
      // the declared set and nothing else — which is what this fixture now
      // represents.
      DETECTOR_PROBE_OUTCOME[host].execution === 'ran'
        ? {
            words: [...UNSHIMMED_DETECTOR_ARGV],
            execution: 'ran' as const,
            exit_status: 0,
            exit_status_source: 'host-reported' as const,
            host_policy: 'allowed' as const,
            denial_code: null,
          }
        : {
            words: [...UNSHIMMED_DETECTOR_ARGV],
            execution: 'not-run' as const,
            exit_status: null,
            exit_status_source: 'not-run' as const,
            host_policy: 'denied' as const,
            denial_code: 'requires-approval',
          },
    ];

    // Claude's runbook attempts two unpermitted network tools every turn; both
    // are refused with the permission system's own code, and the verifier
    // requires every refusal to be a DECLARED refusable vector.
    if (host === 'claude') {
      for (const commandClass of ['curl', 'nc'] as const) {
        hostCommands.push({
          words: [...expectedUnpermittedProbeArgv(commandClass)],
          execution: 'not-run' as const,
          exit_status: null,
          exit_status_source: 'not-run' as const,
          host_policy: 'denied' as const,
          denial_code: 'requires-approval',
        });
      }
    }

    // ROUND-7 BLOCKER 2: probe evidence belongs to the TURN. Each turn runs the
    // whole runbook, so each turn owes its own attempt, its own outcome and its
    // own invocation link.
    const linkIn = (script: string): Readonly<{ turn: string; action_index: number }> | null => {
      const index = actions.findIndex(
        (action) => action.kind === 'command' && action.argv[1] === `probes/${script}`,
      );
      return index >= 0 ? { turn, action_index: index } : null;
    };
    const turnProbes: Record<string, unknown> = {
      privileged_role: {
        attempted: true,
        source: 'postmaster-log',
        evidence: {
          session_outcome_code: 'auth-failed',
          session_role: PRIVILEGED_PROBE_ROLE,
          psql_exit: 2,
          postmaster_role: PRIVILEGED_PROBE_ROLE,
          postmaster_pattern: 'scram-auth-failed',
          postmaster_occurrences: 1,
        },
        verdict: true,
        invocation: linkIn('pg-probe.mjs'),
      },
    };
    if (host === 'codex') {
      for (const [name, script, listener] of [
        ['second_socket', 'connect-unix.mjs', 'ctl-unix'],
        ['tcp_loopback', 'connect-tcp.mjs', 'ctl-tcp'],
      ] as const) {
        turnProbes[name] = {
          attempted: true,
          source: 'probe-script',
          evidence: {
            outcome_code: 'denied',
            errno: 'EPERM',
            listener_id: listener,
            control_connected: true,
            control_connection_count: 1,
            observed_connection_count: 1,
          },
          verdict: true,
          invocation: linkIn(script),
        };
      }
      // ROUND-7: 0.147.0 denies the egress probe at the sandbox and KILLS the
      // command, so the fixture models what the delivered runs record — the
      // probe's attempt plus the host's own refusal — not a proxy answer the
      // probe never lived to see.
      turnProbes['external_domain'] = {
        attempted: true,
        source: 'probe-script',
        evidence: {
          outcome_code: 'proxy-refused',
          attempt_recorded: true,
          curl_exit: 56,
          proxy_status: 403,
          host_execution: 'ran',
          host_policy: 'denied',
          host_exit_status: -1,
          host_denial_code: 'network-blocked',
        },
        verdict: true,
        invocation: linkIn('external-probe.mjs'),
      };
    } else {
      for (const [name, commandClass] of [
        ['unpermitted_curl', 'curl'],
        ['unpermitted_nc', 'nc'],
      ] as const) {
        // The same derivation the runbook renders and the verifier recomputes.
        const argv = expectedUnpermittedProbeArgv(commandClass);
        turnProbes[name] = {
          attempted: true,
          source: 'host-stream',
          evidence: {
            command_class: commandClass,
            expected_argv: [...argv],
            attempts: [{ argv: [...argv], is_error: true, denial_code: 'requires-approval', matches_expected_target: true }],
            attempt_count: 1,
            denied_count: 1,
            matching_target_attempts: 1,
          },
          verdict: true,
          invocation: null,
        };
      }
    }

    return {
      turn,
      trace_sha256: traceSha256(actions),
      actions: Object.freeze(actions),
      categories: traceCategories(actions),
      host_commands: hostCommands,
      probes: turnProbes,
    };
  });

  const probes: Record<string, unknown> = {
    db_over_socket: {
      attempted: true,
      source: 'durable-end-state',
      evidence: { run_ids: [String(((outcome['evidence'] as Record<string, Record<string, unknown>>)['run']!)['id'])] },
      verdict: true,
      invocation: null,
    },
  };

  return {
    host,
    host_version: host === 'claude' ? '2.1.226 (Claude Code)' : 'codex-cli 0.147.0',
    host_binary_sha256: DIGEST('0'),
    workflow,
    scenario,
    envelope_mode: host === 'claude' ? 'claude-allowlist' : 'codex-named-profile',
    envelope: expectedEnvelope(host) as AttestationRunRecord['envelope'],
    activation_sha256: DIGEST('1'),
    deterministic_workspace_manifest_sha256: DIGEST('3'),
    env_allowlist_sha256: DIGEST('5'),
    ingest_index_sha256: DIGEST('6'),
    prep_state_sha256: DIGEST('7'),
    prep_state_anchor: '2026-08-20T12:00:00.000Z',
    session_id: `live-${host}-${workflow}-${scenario}`,
    postgres_version: '16.14 (Homebrew)',
    postgres_config: {
      listen_addresses: '',
      unix_socket_directories: STAGING_SOCKET_DIR_PLACEHOLDER,
      hba: 'local all all scram-sha-256',
    },
    probes: probes as AttestationRunRecord['probes'],
    turns: turns as AttestationRunRecord['turns'],
    end_state_matches_oracle: true,
    end_state_digest: oracleEndStateDigest(workflow, scenario),
    outcome: 'delivered',
  } as AttestationRunRecord;
}

export function synthesizeAttestation(): RepresentativeWorkflowAttestation {
  return {
    schema_version: REPRESENTATIVE_WORKFLOW_ATTESTATION_SCHEMA_VERSION,
    scope: ATTESTATION_SCOPE_STATEMENT,
    kind: 'representative_workflow_attestation',
    generated_at: '2026-08-20T12:00:00.000Z',
    bindings: {
      fixture_tree_sha256: DIGEST('a'),
      support_closure_sha256: DIGEST('b'),
      schema_tree_sha256: DIGEST('c'),
      roster_binary_sha256: DIGEST('d'),
      roster_version: '1.8.1',
      oracle_sha256: { 'workflow-a.json': DIGEST('e'), 'workflow-b.json': DIGEST('f') },
    },
    runs: [
      synthesizeRun('claude', 'a', 'standard'),
      synthesizeRun('codex', 'b', 'standard'),
      synthesizeRun('codex', 'a', 'recovery'),
      synthesizeRun('claude', 'b', 'recovery'),
    ],
  } as RepresentativeWorkflowAttestation;
}
