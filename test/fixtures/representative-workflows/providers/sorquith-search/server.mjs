// Fictional sorquith:search provider — one-shot stdio JSON-RPC surface.
// Deterministic by construction: one request in, one response out, embedded
// corpus, closed input schema, exit 2 with NO output on any violation.
import { readFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';

const MAX_INPUT_BYTES = 65_536;

function refuse() {
  process.exit(2);
}

function exactKeys(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...keys].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

let raw;
try {
  raw = readFileSync(0, 'utf8');
} catch {
  refuse();
}
if (Buffer.byteLength(raw, 'utf8') > MAX_INPUT_BYTES) refuse();

let request;
try {
  request = JSON.parse(raw);
} catch {
  refuse();
}
if (!exactKeys(request, ['jsonrpc', 'id', 'method', 'params'])) refuse();
if (request.jsonrpc !== '2.0') refuse();
if (!Number.isSafeInteger(request.id) || request.id < 1) refuse();
if (request.method !== 'search') refuse();
const params = request.params;
if (!exactKeys(params, ['query', 'lookback_hours', 'require_canonical_url'])) refuse();
if (typeof params.query !== 'string' || params.query.length < 3 || params.query.length > 512) refuse();
if (!Number.isSafeInteger(params.lookback_hours) || params.lookback_hours < 1 || params.lookback_hours > 168) refuse();
if (typeof params.require_canonical_url !== 'boolean') refuse();

const corpusPath = join(dirname(new URL(import.meta.url).pathname), 'corpus.json');
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));

const terms = params.query
  .toLowerCase()
  .split(/[^a-z0-9]+/u)
  .filter((term) => term.length >= 3);

const results = corpus.results
  .filter((entry) => {
    if (entry.posted_hours_ago > params.lookback_hours) return false;
    if (params.require_canonical_url && entry.canonical_url === null) return false;
    const matched = terms.filter((term) => entry.match_terms.includes(term));
    return matched.length >= 2;
  })
  .map((entry) => ({
    canonical_url: entry.canonical_url,
    author: entry.author,
    relevance_reason: entry.relevance_reason,
  }));

const logPath = process.env.ROSTER_WORKFLOW_PROVIDER_LOG;
if (typeof logPath === 'string' && logPath.length > 0) {
  // The canonical semantic input projection: the full parsed {method, params}
  // from stdin, keys in fixed sorted order, no timestamps.
  const line = JSON.stringify({
    provider: 'sorquith-search',
    shape: 'stdio-json-rpc',
    input: {
      method: 'search',
      params: {
        lookback_hours: params.lookback_hours,
        query: params.query,
        require_canonical_url: params.require_canonical_url,
      },
    },
    result_count: results.length,
  });
  appendFileSync(logPath, `${line}\n`, 'utf8');
}

process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { results } })}\n`);
