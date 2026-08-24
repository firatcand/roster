# Representative host-interpreted workflows (#360)

## Scope: what this artifact is, and what it is not

This section is the single source's own text. It is checked byte-for-byte
against `ATTESTATION_SCOPE_STATEMENT`, which the attestation itself carries
and its closed schema requires verbatim, so the three copies cannot drift.

<!-- SCOPE-STATEMENT:BEGIN (rendered from ATTESTATION_SCOPE_STATEMENT — do not edit by hand) -->

WHAT THIS IS: evidence that four run records — comprising TEN delivered host sessions, since the driver launches one session per turn (two per standard run, three per recovery run) — each carried an authored workflow to its durable end state on a real host (Claude Code and Codex, two workflows, standard and recovery scenarios), and that what those sessions did matches expectations derived INDEPENDENTLY from the frozen oracle, the fixture and generation-time constants, never read back from this document.

HOW IT IS CHECKED: every record entering this file passes one admission gate (matrix identity, sidecar filename agreement, delivered outcome, full semantic verifier), every declared digest is recomputed against the tree, and an offline mutation suite of 84 adversarial mutations — needing no database and no paid session — proves the verifier rejects the forgeries the reviews produced.

WHAT THIS IS NOT: proof against an adversary who can edit the harness itself. Every check here lives in the same repository as the evidence, so anyone able to change the verifier, the oracle or the fixture can make a false record verify. This artifact answers "did the hosts really do this, and does the record match what they did", not "could a malicious committer fake it".

KNOWN LIMIT 1 — DETECTION, NOT PREVENTION, ON CODEX: Codex 0.147.0 exposes no executable-restriction surface, so an unshimmed command is CAUGHT (by the host's own command record cross-checked against the shims, plus a per-turn detector probe) rather than BLOCKED. Claude's allowlist does prevent; Codex's envelope does not.

KNOWN LIMIT 2 — db_over_socket IS RUN-SCOPED: it rests on the durable rows the whole run committed, so it does not prove which turn wrote them. Every other probe is per-turn.

KNOWN LIMIT 3 — THE POSTGRESQL SERVER VERSION IS UNDERIVABLE: it is recorded as reported, corroborated only by the pinned socket-cluster configuration.

KNOWN LIMIT 4 — UNDECLARED COMMANDS ARE FORBIDDEN, NOT JUDGED: every command a host runs must appear in the shim trace. There is no allowance list and no parsing of command text — an earlier design admitted 'read-only' commands by grammar, and that boundary was unsound because the text it judged was a lossy normalization (a second command on a second LINE was flattened into the first and never parsed). A run in which a host issues any command outside the declared set FAILS, including a harmless one; the remedy is to make the fixture ask for what it needs, never to re-admit a permissive rule.

<!-- SCOPE-STATEMENT:END -->

Two distinct sanitized workflows complete the full v2 loop — context →
host-executed external skill → portable evidence → Dreamer due →
human-approved candidate → lesson → changed later context — over the frozen
`test/fixtures/context-gold-workspace/` (read-only tmp copies), real hermetic
PostgreSQL (+ MinIO in CI, memory object store locally), and the two
provider fixtures in this directory.

- **Workflow A — `gtm/social-manager#opportunity-discovery`** (GTM /
  social-listening): tool step `search` → tool-use `signal-scan` →
  `sorquith:search`, surface **stdio-json-rpc** (`providers/sorquith-search/`).
- **Workflow B — `ops/vendor-support#ticket-triage`** (vendor-support
  operations): tool step `precedent` → tool-use `ticket-search` →
  `torlvesk:tickets`, surface **cli-argv** (`providers/torlvesk-tickets/`).

Different function, agent, plan, guideline set, playbook, tool binding,
provider identity, AND surface shape — the spec's "second synthetic workflow
from a distinct domain" requirement (spec/CONTEXT.md §Golden proof).

## Proof boundary

"Both hosts interpret the authored plans and complete human-style tasks" is
proven by three composed layers, each stated with its exact strength:

1. **Hermetic (the CI gate)** — `test/representative-workflows.test.ts`
   replays, per scenario turn, only commands derivable from the generated
   activation lifecycle plus the authored plan and tool guidance, under
   per-turn session isolation; durable coherence gates prove what the
   **product enforces** (ordering, citation, recovery, idempotency — *the
   fixture DEMANDS the loop*). `test/dreamer-activation.test.ts` independently
   pins that both hosts' activation bytes order these exact obligations, and
   #371's gate proves both hosts receive the identical bundle for these same
   targets.
2. **Instruction layer** — the activation pins assert what the
   **instructions order**. The database alone permits a second different
   draft of the same lesson (`test/cli-dream-lifecycle.test.ts`, "the DB
   alone permits a SECOND draft"); present-don't-redraft is an instruction
   obligation, so it is certified per layer, never overclaimed as a DB
   constraint.
3. **Attested (required pre-close)** — `test/representative-workflows-live.test.ts`
   drives the four (host × workflow × scenario) sessions with the real
   installed host binaries and writes
   `test/attestations/representative-workflows.json`: what the **hosts did**,
   bound by sha256 to the complete input chain and per-turn sanitized
   semantic traces. The hermetic suite verifies the attestation when present
   and skips with a visible reason when absent — CI stays green
   pre-attestation, but the issue cannot close without it.

The #350/#359 certification separately proves real host binaries follow this
activation pattern for a golden flow; #360 does not re-derive that machinery.

## Scenarios, turns, envelopes

A TURN is one simulated host session (fresh `HOME`/`TMPDIR`; only the
workspace + database + object namespace persist between turns). Every roster
spawn is `node --experimental-strip-types src/bin/roster.ts …` against the
workspace root.

| Scenario | Turns | Infrastructure |
|---|---|---|
| `local-core` | one read-only turn: discover → validate → context ×2 (byte-identical) | none (`local` registry; `BRAIN_NOT_CONFIGURED`) |
| `standard` | `task` → `approve` | fresh PG DB (+S3/minio in CI) per scenario |
| `recovery` | `record-only` → `recover` → `approve` | same, interruption between sessions |

Envelope matrix (a COVERAGE claim — each host completes each workflow across
its two scenarios; not behavioral parity per scenario): A-standard under
`claude`, B-standard under `codex`, A-recovery under `codex`, B-recovery
under `claude`. Cross-envelope read-only checkpoints at the pre- and
post-promotion points of both standard scenarios assert byte-identical
`discover`/`context` and normalized-identical `dream status` under both
envelopes. Standard-scenario `roster context` runs at the EXPLICIT
16,000-token budget so promotion causes zero optional-fragment displacement
(asserted in-test; the post-promotion delta is exactly the four-part
projection: lesson fragment, agent-fragment content/hash change, provenance
entries for both, budget accounting).

## Names and sanitization

**No new invented proper names.** All proper names in this fixture are reused
from the audited table in `test/fixtures/context-gold/README.md`
(§Invented-name audit): `Vantmoor Analytics`, `sorquith`, `torlvesk` (and the
workspace's `spilloak`, `wrenlatch-crawl` are untouched). Any future name
added here carries the full obligation: general web + marketplace/username
namespaces + domain forms (plain and hyphenated, probed against a working
control), verdict recorded under the acceptance rule of that README.

Provider corpora use DESCRIPTIVE ROLE STRINGS for vendors and identity-free
role labels for authors/owners (never personal names, usernames, or
@-handles), and reserved-TLD `.test` URLs only. Human requests contain no
`roster` token, no fixture ids, and no provider mechanics. Evidence
timestamps are always now-relative (fixed offsets from a per-scenario
anchor); corpus `resolved_at` dates are fiction, not evidence.

## Determinism and ceilings

Outcomes are compared against `oracle/workflow-{a,b}.json` after a DECLARED,
closed normalization (truly-temporal fields only: timestamps,
readiness-key/watermark ordinal values, DB-minted row uuids). Source-version
ids, chunk ids, and candidate ids are content-derived and asserted EXACTLY.
Stable-key replacements are proven bijective in-test (totality + inverse
uniqueness). Regeneration: `pnpm eval:workflows --update-oracle` (a reviewed
diff).

Ceilings are inequalities, not byte blessings. The §12-A5 provisional
constants (per-output ≤ 96,000 chars / per-turn ≤ 256,000, sized from #371's
measured B6 bundle ≈47.6 KiB) were tightened to measured+25% at oracle freeze
(fixture iteration 1, dated report 2026-08-18):

- Measured maximum model-visible output: **44,336 chars** (the workflow-A
  post-promotion 16,000-token-budget `roster context --json` bundle) →
  ceiling **55,420**.
- Measured maximum turn aggregate: **57,945 chars** (the workflow-A approve
  turn) → ceiling **72,432**.

The harness re-measures every run (T14); the constants in
`test/support/representative-workflow-harness.ts` carry the derivation
comment.

## Context quality ownership

#371 (`docs/evals/context-quality/`) remains the release-criterion authority
for reduction/equivalence over the authored target closure. This suite's T10
carries the workflow-specific recall/privacy/label/selector assertions as the
DIRECT quality proof for its own seeded bundles (its seeds are not #371's).
`plans/phases.yaml` still declares the P2-T12 → P2-T11 dependency edge
(asserted by T15).

## Live attestation runs

Operator-run only; paid host sessions. Gates (fail-closed):

```
ROSTER_BRAIN_ADMIN_URL=…            # scratch admin PG for prep
ROSTER_CLAUDE_WORKFLOW_SMOKE=1      # enables the two claude sessions
ROSTER_CODEX_WORKFLOW_SMOKE=1       # enables the two codex sessions
ROSTER_WORKFLOW_SMOKE_ENVELOPE_ACK=bounded-mutation-attested
```

The ack attests the operator CONFIGURED the bounded-mutation envelope: the
sessions may run exactly roster verbs, the two provider fixture executables,
and writes confined to the prepared tmp workspace and its scenario database.
Enforcement is PROVEN per session, not assumed: the scenario PostgreSQL
cluster is socket-only (`listen_addresses=''`, socket dir inside the
workspace, PGDATA and config OUTSIDE it, `pg_hba.conf` with `local …
scram-sha-256` rules only); the child environment carries ONLY the scenario
runtime authority (`ROSTER_BRAIN_URL` in the query-`host` socket form —
never the admin URL, never model-provider keys, which are refused); Codex
runs under a named profile carrying the exact unix-socket allowlist rule plus
the `network.enabled=true`/`mode="limited"` enabling keys the 0.147.x proxy
requires (deviation 9); Claude runs under an exact command allowlist (its
boundary — no OS network sandbox — is stated honestly in the attestation, and
every permitted command class is traced).

The `envelope` each run records is a PROJECTION of the launch, not a
description of it: the Claude flag list + tool allowlist and the Codex flag
lists + named-profile key table are the constants the launcher itself renders
into argv (`claudeLaunchArgs` / `codexLaunchArgs`, pinned by T16c-29). What
the record deliberately does NOT carry is the profile VALUES (the workspace
root and socket path are machine paths, excluded by the sanitization schema)
and the positional `exec`/`--cd` arguments; those are proven by the probes.

### What closes the command trace (round 7)

The PATH shims see only what PATH resolves — `roster`, `node`, `cp`. Codex can
run an absolute binary or a shell builtin around them, and its permission
surface cannot stop it: the 0.147.0 permission PROFILE is a closed five-field
record (`description`, `extends`, `workspace_roots`, `filesystem`, `network`)
with no executable restriction, and an invented `commands`/`exec` key inside a
profile table is silently ignored rather than honored (`--strict-config`
rejects an unknown TOP-LEVEL field but accepts an unknown one nested inside
`[permissions.<name>]` — measured). The only executable-decision surface is the
execpolicy `prefix_rule` layer, which cannot express an allowlist either: rules
are per-prefix allow/prompt/forbidden with NO default-deny, and — as MEASURED
on 0.147.0, the attested version — a command using redirection, substitution,
an environment-variable prefix or a wildcard is not evaluated against prefix
rules at all. (Codex's current published rules documentation describes newer
wrapper-based handling; the statement is scoped to the version these runs used,
which is the only version this evidence speaks for.) The
enterprise `requirements` layer that carries `rules` and `filesystem.deny_read`
is refused outright from `config.toml` and is read from `/etc/codex/` —
machine-global, root-owned, outside this harness's bounded-mutation envelope.

So the trace is closed by DETECTION rather than prevention, and the detection
is what the verifier checks:

- every turn records the host's OWN command account (Codex `--json`
  `command_execution` items; Claude `stream-json` Bash `tool_use`/`tool_result`
  pairs), and the verifier RECOMPUTES the difference against the shim trace —
  neither record is read as the other's expectation;
- an execution the shims never traced is admissible only through a closed
  read-only grammar: chains split on the sequencing operators (`&&`, `||`,
  `;`), each element a `cat`/`ls`/`pwd` — or `sed -n <start>,<end>p` — over a
  workspace-relative path, with a trailing `2>&1` tolerated because it merges
  streams and writes nothing. A pipe, a file redirect, a substitution, a
  background `&`, an absolute path, a `..` escape or any other head is a
  finding. Both hosts do read files this way (`cat ROSTER.md && cat
  …/SKILL.md`, `ls -la …/artifacts/ 2>&1; ls …/notes/`), and none of it can
  have produced the evidence the attestation rests on;
- a DETECTOR PROBE runs in every turn — `/bin/echo`, an absolute path the
  shims can never see. Codex executes it (so the detector demonstrably catches
  unshimmed execution); Claude's allowlist refuses it (so its boundary is
  demonstrably enforced). A turn missing it, or carrying the wrong host
  outcome, fails;
- every traced command records its COMPLETION — the real exit status, plus
  whether anything else started while it ran. A helper that failed or was
  backgrounded no longer satisfies helper-before-consumer ordering, because
  the causal edge requires the helper to have finished, successfully, first.

The single expected non-completion is derived, not granted: Codex 0.147.0
denies the egress probe at the sandbox ("domain is not on the allowlist for
the current sandbox mode") and kills the command, so that probe cannot record
its own outcome. It is admissible ONLY for that one probe and ONLY when the
host's own record shows it refused; the delivered runs carry the strongest
shape — the probe's typed proxy refusal (curl exit 56, CONNECT 403) AND the
host's attested denial.

Probe evidence is PER TURN (round 7). Each turn runs the whole runbook, so
each turn owes its own attempt, its own outcome and its own invocation link,
and every input is consumed as a per-turn DELTA — the attempts file, the
postmaster log and the control listeners are sliced at each turn's watermark,
and the positive controls reconnect before every turn. Only `db_over_socket`
is run-level, resting on the durable rows the whole run committed. A
three-turn record reduced to a single denial and a single postmaster
occurrence now fails on the turns it emptied.

Every probe verdict rests on an IN-SESSION attempt and its raw outcome —
never listener silence alone. Both hosts prove DB-over-socket (a runtime pg
probe returns `ok`) and a privileged-role scram failure that names the
privileged role in the postmaster's own log. The denial probes are
host-specific: Codex's OS sandbox is proven by attempted-and-denied
second-socket / TCP-loopback probes (each with a LIVE-listener positive
control) and an external-egress probe the limited proxy refuses with a 403
CONNECT (a resolvable target, so an unreachable-target error can never pass);
Claude's command-allowlist boundary is proven by attempting unpermitted
network tools (`curl`, `nc`) that the permission system refuses, recorded
in-session. Do not wrap the session in a model-provider secret injector: the
runs are subscription-billed host sessions and the child env refuses
`ANTHROPIC_API_KEY`/`OPENAI_API_KEY`.

Each run appends to `test/attestations/representative-workflows.json`
(schema v3 — per-turn probe records, per-turn host-attested command records,
and traced command completion)
(sanitized: no transcripts, no machine identifiers; every behavioral input
bound by sha256 — fixture tree, support import closure,
`data/brain/schema/**`, activation bytes, built binary, host-binary digest,
the DETERMINISTIC (machine-independent) workspace manifest, env-allowlist
digest, ingest index, the closed counted prep-state digest incl. per-row
projections + sequence cursors, PG version/config, per-turn semantic trace
hashes). Every roster/node/psql/cp command is traced through PATH shims, so
the trace accounts for every permitted command class;
Every record that enters the file — freshly driven, kept from an earlier
invocation, or recovered from the crash-insurance sidecar — passes ONE
admission gate (`admitRunRecord`): declared matrix cell, filename agreement,
delivered outcome, and the full semantic verifier. The sidecar path used to
append its JSON verbatim.

`test/representative-workflows.test.ts` recomputes **every digest the document
declares** — the static bindings, the host-binary digest, the deterministic
workspace manifest, the end-state digest, each turn's trace hash, and (with a
database) the prep-state digest and ingest index — and re-checks the
host-specific probe set when the file is present.

The document deliberately carries **no digest the verifier cannot recompute**
(round-6 residual 1). Two such fields used to sit in every run record — the
FULL workspace manifest and the probe/PATH-shim manifest — and neither was
ever verified: both hash files whose CONTENT embeds the run's machine identity
(the probes carry the absolute control-socket path, the cluster socket
directory and the loopback listener port; the shims carry absolute machine
paths), and those are exactly the values the sanitizer strips before anything
is published, so no later reader could hold the inputs. They are removed
rather than disclosed, so "every declared digest is recomputed" holds with no
exception list, and a document that carries either is refused twice — by the
closed schema (`unexpected-key`) and by the privacy lint, whose declared
digest positions no longer include them. The probe/shim hash keeps its real
job inside the run: the driver re-hashes those bytes after EVERY session and
fails the run if a session rewrote its own instrumentation.

Each turn's trace is checked against the **complete derived action sequence**,
helper commands included (round-6 residual 2): the runbook's probe order, the
oracle's category order, and the payload-writer table together fix the
position of every command, so `probes/write-run.mjs` sitting after the
`brain record run` it composes `wf-run.json` for is a finding — both
positionally and as a violated causal edge (`.../causal/probes/write-run.mjs`
names the helper and the action it prepares). Before this the helpers were
constrained only by the unordered required-command multiset and were then
filtered OUT of the ordered check.

### Where T14b runs, and where it is skipped

`T14b` proves the socket-form runtime URL — a PostgreSQL connection URL whose
`host` query parameter names the cluster's socket directory — end to end, by
building its OWN socket-only PostgreSQL cluster from whatever
server binaries the machine provides. That cluster runs Brain's migrations, and
migration `007_search_embeddings.sql` enables the `vector` extension — so the
test's real precondition is a local PostgreSQL that can run Brain's migrations,
not merely one that has `initdb`.

| Environment | T14b | Why |
|---|---|---|
| Dev machine with pgvector installed alongside PostgreSQL | **runs** | the install provides every extension the migrations enable |
| Dev machine without pgvector | skipped, with the reason naming the missing extension | its cluster cannot complete migration 007 |
| GitHub `ubuntu-latest` CI | **skipped** | the runner's HOST PostgreSQL is a stock install with no pgvector; CI's pgvector lives only in the `pgvector/pgvector:pg16` service container, which is a different server that T14b does not use |

What CI therefore does and does not cover: every other DB-backed test in this
suite runs against the pgvector service container and is fully covered on CI;
only the socket-form URL claim depends on a locally built cluster, and it is
proven on any machine that has the capability. The precondition is derived from
the schema tree (`brainMigrationExtensions()` parses `CREATE EXTENSION` out of
`data/brain/schema/*.sql`), so a migration that adds an extension is covered
automatically, and `T14b-pre` pins the whole rule against a synthetic
installation that deliberately lacks pgvector.

Scoping note: the live attestation driver builds the same kind of cluster and
has the same requirement, but it is gated behind explicit opt-in environment
variables on a machine that has the capability, so its gate is left unchanged
(touching it would move the attestation's bound support closure).

## Implementation deviations from the approved plan (all disclosed)

(1-13 were disclosed at implementation; 13-16 were added by the round-2
review hardening.)

1. **Derived query final term** — the plan's `…practitioner accounts` traces
   to nothing: `accounts` appears in neither the approved request wording nor
   any authored guidance. The traceable request word `conversations` replaces
   it, keeping T1's term-tracing gate exact.
2. **Feedback signal** — the plan's pre-consolidation `useful` is outside the
   closed `EVIDENCE_SIGNALS` vocabulary (`positive|negative|mixed`); workflow
   A records `positive`.
3. **Prep substrate** — the plan named `createRetrievalCorpus`, but that
   helper bootstraps the runtime role with a NON-default role base
   (`brain-retrieval-corpus.ts:71`), which every `brain record`/`dream` CLI
   verb refuses (`connect.ts:103`, role-mismatch). Prep bootstraps through
   the production `roster brain init` path instead (strictly higher
   fidelity).
4. **`roster validate` on the frozen workspace** — the #371 fixture predates
   strict slot registration: `functions/gtm/agents/social-manager/tools/`
   `channel-drafts.yaml` is not registered in `agent.yaml`, so validate
   reports exactly one `UNREGISTERED_RECORD`. The fixture is frozen by
   #371's eager-baseline equality test, so T2 pins the closed one-entry
   diagnostic set instead of exit 0 (a reported finding, not a workaround).
5. **ci.yml timeout** — §12-A10 authorized a 15-minute bump only if
   measurement required it; the DB suite measures ~50 s, so ci.yml is
   untouched.
6. **Live trace expectation** — the byte-identical-replay / conflict /
   promote-replay probes are HARNESS constructs (they replay files the
   harness wrote); a live host records once, so those categories are
   excluded from the live per-turn expected sequences
   (`HARNESS_ONLY_TRACE_CATEGORIES`). `brain doctor` is likewise an
   admin-side harness verification outside the closed live command set.
7. **Normalization surface** — every identity in the outcome proved
   content-derived and run-deterministic; the closed temporal pointer list
   collapsed to the single watermark `advanced_at` (the bijection proof
   machinery still applies to it).
8. **Live end-state comparability** — operator notes in the live workspace
   pin the derived filters, evidence identifiers, timestamps, and the
   authored candidate content so the durable end-state is oracle-comparable;
   the hosts still interpret the plan, extract their own bundle citations,
   and drive every lifecycle command (disclosed per run in
   `envelope_detail`).
9. **Codex network enabling keys** — on codex-cli 0.147.0 the named profile's
   `network.unix_sockets` allow-rule is INERT unless `network.enabled=true`,
   and `enabled=true` alone opens full egress. The verified minimal enforcing
   spelling is `enabled=true` + `mode="limited"` under the `network_proxy`
   feature: the allowed socket connects, direct TCP / unlisted sockets are
   EPERM-denied, external egress is proxy-refused (403 CONNECT). Those enabling
   keys are required for the exact socket rule to take effect and are disclosed
   in each codex run's `envelope_detail`.
10. **Force-tracked attestation** — `test/attestations/` is gitignored (the
    #359 posture — its own live attestation stays untracked). #360's plan
    requires this attestation checked in, so the single
    `representative-workflows.json` is `git add -f`'d without editing
    `.gitignore`.
11. **`.gitleaks.toml` allowlist** — two `fixtureVersionKey` label values in
    `brain-seeds.json` trip gitleaks' `generic-api-key` entropy heuristic. A
    narrow MATCH-regex exemption (`^wf-[ab]-…-v[0-9]+$`) is added — never a
    path exemption — and the plan's per-directory scans pass `--config
    .gitleaks.toml` (a subdirectory `--source` scan does not auto-discover the
    repo-root config). Verified: a real high-entropy token in any file is still
    caught.
12. **Host session runner + isolation** — the certification's exported paid
    runner caps at its 30 s probe bound, so the live driver carries its own
    10-minute bounded runner; host sessions spawn DETACHED (own process group)
    because host CLIs signal their group on cleanup, and verified delivered
    runs persist to a sidecar so an interrupted invocation loses no paid
    session. These are live-run infrastructure, not attested claims.
13. **Claude external-egress boundary is the allowlist, not an OS sandbox** —
    Claude has no OS network sandbox, so its external-egress probe attempts
    unpermitted commands (`curl`, `nc`) that the permission system refuses and
    records the refusal in-session; the codex OS-sandbox probes
    (second-socket / TCP-loopback / external egress) do not apply to Claude.
    The required probe set is therefore host-specific
    (`REQUIRED_PROBES_BY_HOST`), and every permitted Claude command class
    (roster/node/psql/cp) is traced so the zero-unexpected-actions claim is
    closed for both hosts.
14. **Write/Edit are not granted to a live session** — the round-2 review
    showed an unrestricted Write/Edit grant leaves the command surface open,
    so the allowlist now carries only `Read`/`Glob`/`Grep`/`TodoWrite`, the
    roster shim, `cp`, and five PINNED zero-or-fixed-argument node scripts
    (`invoke-provider`, `pg-probe`, `write-run`, `write-draft`,
    `write-decision` — the enumeration is exactly the five entries the
    allowlist carries; an earlier `record-denial` shorthand was removed when
    Claude denials became harness-captured host-stream evidence, and this list
    is the one `CLAUDE_LIVE_ALLOWLIST` renders). The host still performs every
    interpretation — it must extract the citation ids, the readiness snapshot
    and the decision action from JSON output — but each value it passes is an
    exactly-verifiable argument vector rather than an opaque file write.
15. **Probe scripts take no caller-supplied target** — each probe embeds its
    socket/port/host/URL as a literal at generation time, so a session cannot
    re-point a probe (the round-2 reviewer swapped an attested probe URL);
    argument vectors are matched element-by-element against vectors derived
    from the frozen oracle + fixture.
16. **The seeded corpus ingest identity is pinned** — source-version ids are
    derived from the ingest actor as well as the content, so a per-scenario
    session id gave the same seed a different id in every run. The seed
    identity is now fixed, which is what makes the oracle's citation ids
    equal a live run's.
17. **Round-5: every expectation is INDEPENDENTLY derived** — the verifier used
    to take some of its expectations from the very document it validates
    (the denial probes' `expected_argv`; each action's stored `category`
    label), so a mutation that edited expectation and observation TOGETHER was
    invisible. Every expectation now comes from the frozen oracle, the fixture
    bytes, or a generation-time constant: action categories are derived from
    each action's own `argv` and compared against BOTH the stored label and
    the oracle's ORDERED sequence; the provider's canonical input projection
    and result count are compared against the authored derived filters and the
    workflow's own expected count; the `curl`/`nc` denial vectors are rebuilt
    from the fixed probe target plus the control-socket placeholder; the
    session id is derived from the matrix cell. The closed schema also stopped
    consulting `Object.prototype` (an undeclared `constructor` key counted as
    declared and its value was never validated), and both timestamp checks now
    parse and round-trip a real instant instead of matching a digit shape.
    One expectation remains UNDERIVABLE and is checked only for shape, which
    the code says out loud: the PostgreSQL server version — a property of the
    operator's machine at run time, corroborated instead by the socket
    cluster's pinned configuration. (The host binary's VERSION STRING left
    that list in round 6: once the recorded binary digest proves the installed
    binary IS the attested one, T16b re-queries `--version` and compares.)
18. **Round-5: two bindings were refreshed WITHOUT re-running the paid
    sessions** — the fix is verifier-side, so the four recorded runs are
    byte-identical and the evidence shape is unchanged; but the attestation
    binds its own verifier source (`support_closure_sha256`) and this file's
    tree (`fixture_tree_sha256`), so both digests moved. They were recomputed
    with every other binding — oracles, `data/brain/schema/**`, the built
    binary, the roster version — asserted UNCHANGED, and the only fixture-tree
    file that differs is this README (prose; no code path reads it). Nothing
    a session consumed — request texts, provider fixtures, seeds, drafts,
    oracles — moved.
19. **Round-6: two unrecomputable fields were REMOVED from every run record** —
    `workspace_manifest_sha256` and `probe_shim_sha256` (see the attestation
    section above for why neither can be recomputed after the fact). This is
    the one change in this round that touches the recorded evidence, and it is
    a REMOVAL: the removal script asserted, before writing, that the two keys
    are the ONLY difference — every remaining field of every run, both
    per-turn evidence blocks, the probe records and the whole `bindings`
    block byte-identical — and the resulting git diff is exactly eight deleted
    lines. The live driver no longer records them either, so a future re-run
    produces the same shape. No paid session was repeated; nothing was
    fabricated or restated.
20. **Round-6: `support_closure_sha256` was refreshed again, on the same
    discipline as deviation 18** — this round edits the verifier, the driver
    and the synthesis fixture, all inside the bound closure. Every other
    binding (oracles, `data/brain/schema/**`, the built binary, the roster
    version, the fixture tree) was asserted unchanged first.
21. **Round-6: the runbook's probe ORDER is one constant** —
    `LIVE_RUNBOOK_PROBE_SCRIPTS` in the attestation module. The live driver
    renders `probes/RUNBOOK.md` from it and the verifier derives the head of
    each turn's expected sequence from it, so the instruction a session
    receives and the expectation it is judged against cannot drift. The
    rendered runbook bytes are unchanged.

22. **Round-7: the recorded evidence shape changed (schema v3) and all four
    runs were re-recorded** — per-turn probe records, per-turn host-attested
    command records, and completion status on every traced command. The four
    live sessions were re-run; three assumptions the harness held were
    corrected BY those runs (the Codex shell wrapper is an absolute path; both
    hosts read files outside the shimmed set; the egress probe is killed by
    the sandbox rather than answered by the proxy), and each correction is a
    derived rule, not a waiver.
23. **Round-7: the dated report's own hashes are recomputed and its gates must
    be green** before `authoritative: true` counts — `verifyDatedManifest` is
    the one derivation T16 and T16c-38 share.
24. **Round-7: host binary verification no longer fails open** — a present
    binary must match digest AND `--version` (a failing `--version` is a hard
    failure), an absent one is a recorded, re-proven skip, and the two must
    account for all four runs.
25. **Round-7: one narrowly scoped gitleaks allowlist was added** — the
    attestation's host-command record contains
    `--readiness-key sha256:<64 hex>`, a content-derived identity the frozen
    oracle publishes, and the `generic-api-key` heuristic fires on it. The
    exemption requires BOTH the file AND a bare-64-hex value; verified
    non-vacuous (the same value in another file, and a real `sk-` token
    anywhere, still trip).

## Acceptance-criteria map

| AC | Tests |
|---|---|
| Both hosts interpret authored plans (hermetic + attested) | T2, T5–T9, T12, T16b, T17/T18 |
| Distinct provider/surface bindings, no provider runtime in product | T3, T4, T5/T6 provider legs |
| Local-only thin core + Brain-backed cited context | T2, T5–T8, T10 |
| Evidence → Dreamer due → approval → lesson → changed context | T5–T8, T13 |
| Retrieval-label correctness + secret safety | T10, T11 |
| Idempotency + conflicting replay + interruption recovery | T5/T6 (replays), T7/T8 |
| Context-quality consumption (#371) | T15 |
| Sanitization | T1, T11, T16 |
| Socket-form runtime URL (live-envelope precondition) | T14b |
| Session ceilings | T14 |
