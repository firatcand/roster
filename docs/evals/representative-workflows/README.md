# Representative workflow evaluation (#360)

Dated, reviewed evidence that two distinct sanitized representative workflows
complete the full v2 loop — context → host-executed external skill → portable
evidence → Dreamer due → human-approved candidate → lesson → changed later
context — through both host envelopes, over real hermetic PostgreSQL (and
MinIO in CI; the in-memory S3-semantics store locally, recorded per manifest).

## Method

`pnpm eval:workflows` (requires `ROSTER_BRAIN_ADMIN_URL`) runs the exact
harness the CI suite runs (`test/support/representative-workflow-harness.ts`,
gated by `test/representative-workflows.test.ts`): the two `local-core`
zero-infrastructure scenarios plus the four (workflow × scenario × envelope)
DB scenarios of the coverage matrix, then writes `YYYY-MM-DD.{json,md}` here.
The JSON manifest is the diffable ground truth; the Markdown is generated
from it (pinned by T16). `--update-oracle` regenerates
`test/fixtures/representative-workflows/oracle/` instead of comparing — a
reviewed diff.

Outcomes are compared against the oracles after the declared truly-temporal
normalization; content-derived identities (source-version ids, candidate ids,
readiness keys, digests) are asserted exactly. Measured session ceilings are
re-recorded in every manifest.

## Ownership

| Concern | Authority |
|---|---|
| Reduction ratio, cross-host bundle equivalence, authored-closure recall | **#371** — `docs/evals/context-quality/` (consumed via the `P2-T12 → P2-T11` tracker edge, asserted by T15) |
| Workflow-composition proof: loop completion, idempotency, recovery, provenance chain, seeded-bundle recall/labels/privacy (T10) | **this suite** (#360, P2-T12) |
| Host-session delivery of the loop | the #360 live attestation runs (`test/attestations/representative-workflows.json`) + the #350/#359 certification precedent |

## Sanitization

Everything here is synthetic: the audited `context-gold` identities, reserved
`.test` hosts, descriptive role labels, no personal names, no machine
identifiers, no credentials. `lintPrivacyArtifacts` runs over this directory
in T1 and again over everything the report script writes before it exits.
