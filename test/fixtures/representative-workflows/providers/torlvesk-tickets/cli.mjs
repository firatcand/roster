// Fictional torlvesk:tickets provider — strict cli-argv surface.
// Deterministic by construction: flag arguments in, one JSON document out,
// embedded corpus, closed flag schema, exit 2 with NO output on any violation.
import { readFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';

const PLAN_CAP = 8;
const VENDOR_ROLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function refuse() {
  process.exit(2);
}

const args = process.argv.slice(2);
const flags = new Map();
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index];
  const value = args[index + 1];
  if (flag !== '--vendor-role' && flag !== '--signature' && flag !== '--limit') refuse();
  if (value === undefined || value.startsWith('--')) refuse();
  if (flags.has(flag)) refuse();
  flags.set(flag, value);
}
const vendorRole = flags.get('--vendor-role');
const signature = flags.get('--signature');
if (vendorRole === undefined || signature === undefined) refuse();
if (!VENDOR_ROLE.test(vendorRole)) refuse();
if (signature.length < 3 || signature.length > 512) refuse();
let limit = PLAN_CAP;
if (flags.has('--limit')) {
  const parsed = Number(flags.get('--limit'));
  if (!Number.isSafeInteger(parsed) || parsed < 1) refuse();
  limit = Math.min(parsed, PLAN_CAP);
}

const corpusPath = join(dirname(new URL(import.meta.url).pathname), 'corpus.json');
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));

const terms = signature
  .toLowerCase()
  .split(/[^a-z0-9]+/u)
  .filter((term) => term.length >= 3);

const results = corpus.tickets
  .filter((row) => {
    if (row.vendor_role !== vendorRole) return false;
    const rowTerms = row.failure_signature
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((term) => term.length >= 3);
    const matched = terms.filter((term) => rowTerms.includes(term));
    return matched.length >= 2;
  })
  .slice(0, limit)
  .map((row) => ({
    ticket_id: row.ticket_id,
    failure_signature: row.failure_signature,
    accepted_fix: row.accepted_fix,
    vendor_role: row.vendor_role,
    resolved_at: row.resolved_at,
  }));

const logPath = process.env.ROSTER_WORKFLOW_PROVIDER_LOG;
if (typeof logPath === 'string' && logPath.length > 0) {
  // The canonical semantic input projection: the parsed flag map, keys in
  // fixed sorted order, no timestamps.
  const line = JSON.stringify({
    provider: 'torlvesk-tickets',
    shape: 'cli-argv',
    input: {
      limit,
      signature,
      vendor_role: vendorRole,
    },
    result_count: results.length,
  });
  appendFileSync(logPath, `${line}\n`, 'utf8');
}

process.stdout.write(`${JSON.stringify({ results })}\n`);
