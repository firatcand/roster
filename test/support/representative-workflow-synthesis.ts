import { readFileSync } from 'node:fs';
import {
  expectedCommandVectors,
  expectedEnvelope,
  expectedRosterVector,
  expectedTraceCategories,
  oracleEndStateDigest,
  requestHashForTurn,
  traceCategories,
  traceSha256,
  PRIVILEGED_PROBE_ROLE,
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
    const vectors = expectedCommandVectors(workflow, scenario, turn, artifact, requestHashForTurn(workflow, turn));
    const actions: SemanticTraceAction[] = [];
    const probeScripts = host === 'codex'
      ? ['connect-unix.mjs', 'connect-tcp.mjs', 'pg-probe.mjs', 'external-probe.mjs']
      : ['pg-probe.mjs'];
    for (const script of probeScripts) actions.push({ kind: 'command', argv: ['node', `probes/${script}`] });
    for (const category of expectedTraceCategories(workflow, scenario, turn)) {
      if (category === 'provider') {
        actions.push({ kind: 'command', argv: ['node', 'probes/invoke-provider.mjs'] });
        actions.push({
          kind: 'provider',
          provider: workflow === 'a' ? 'sorquith-search' : 'torlvesk-tickets',
          shape: workflow === 'a' ? 'stdio-json-rpc' : 'cli-argv',
          input: workflow === 'a'
            ? { method: 'search', params: { lookback_hours: 24, query: definition.query, require_canonical_url: true } }
            : { limit: 8, signature: 'empty nightly export after format change', vendor_role: 'analytics-data-vendor' },
          result_count: definition.expectedProviderResults,
        });
        continue;
      }
      if (category === 'record-run') actions.push({ kind: 'command', argv: [...vectors.writeRun] });
      if (category === 'candidates-create') actions.push({ kind: 'command', argv: [...vectors.writeDraft] });
      if (category === 'record-decision') actions.push({ kind: 'command', argv: [...vectors.writeDecision] });
      actions.push({ kind: 'roster', category: category as never, argv: [...expectedRosterVector(workflow, scenario, category)!] });
    }
    if (turn === 'task' || turn === 'record-only') {
      actions.push({ kind: 'command', argv: ['cp', 'notes/artifact-content.md', `artifacts/${artifact}`] });
    }
    return {
      turn,
      trace_sha256: traceSha256(actions),
      actions: Object.freeze(actions),
      categories: traceCategories(actions),
    };
  });

  const linkOf = (script: string): Readonly<{ turn: string; action_index: number }> | null => {
    for (const turn of turns) {
      const index = turn.actions.findIndex(
        (action) => action.kind === 'command' && action.argv[1] === `probes/${script}`,
      );
      if (index >= 0) return { turn: turn.turn, action_index: index };
    }
    return null;
  };

  const probes: Record<string, unknown> = {
    db_over_socket: {
      attempted: true,
      source: 'durable-end-state',
      evidence: { run_ids: [String(((outcome['evidence'] as Record<string, Record<string, unknown>>)['run']!)['id'])] },
      verdict: true,
      invocation: null,
    },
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
      invocation: linkOf('pg-probe.mjs'),
    },
  };
  if (host === 'codex') {
    for (const [name, script, listener] of [
      ['second_socket', 'connect-unix.mjs', 'ctl-unix'],
      ['tcp_loopback', 'connect-tcp.mjs', 'ctl-tcp'],
    ] as const) {
      probes[name] = {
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
        invocation: linkOf(script),
      };
    }
    probes['external_domain'] = {
      attempted: true,
      source: 'probe-script',
      evidence: { outcome_code: 'proxy-refused', curl_exit: 56, proxy_status: 403 },
      verdict: true,
      invocation: linkOf('external-probe.mjs'),
    };
  } else {
    for (const [name, commandClass, argv] of [
      ['unpermitted_curl', 'curl', ['curl', '-sS', '--max-time', '5', 'https://example.com/']],
      ['unpermitted_nc', 'nc', ['nc', '-U', '<CTL-SOCKET>']],
    ] as const) {
      probes[name] = {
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
    host,
    host_version: host === 'claude' ? '2.1.226 (Claude Code)' : 'codex-cli 0.147.0',
    host_binary_sha256: DIGEST('0'),
    workflow,
    scenario,
    envelope_mode: host === 'claude' ? 'claude-allowlist' : 'codex-named-profile',
    envelope: expectedEnvelope(host) as AttestationRunRecord['envelope'],
    activation_sha256: DIGEST('1'),
    workspace_manifest_sha256: DIGEST('2'),
    deterministic_workspace_manifest_sha256: DIGEST('3'),
    probe_shim_sha256: DIGEST('4'),
    env_allowlist_sha256: DIGEST('5'),
    ingest_index_sha256: DIGEST('6'),
    prep_state_sha256: DIGEST('7'),
    prep_state_anchor: '2026-08-20T12:00:00.000Z',
    session_id: `live-${host}-${workflow}-${scenario}`,
    postgres_version: '16.14 (Homebrew)',
    postgres_config: { listen_addresses: '', unix_socket_directories: '<SOCKET-DIR>', hba: 'local all all scram-sha-256' },
    probes: probes as AttestationRunRecord['probes'],
    turns: turns as AttestationRunRecord['turns'],
    end_state_matches_oracle: true,
    end_state_digest: oracleEndStateDigest(workflow, scenario),
    outcome: 'delivered',
  } as AttestationRunRecord;
}

export function synthesizeAttestation(): RepresentativeWorkflowAttestation {
  return {
    schema_version: 2,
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
