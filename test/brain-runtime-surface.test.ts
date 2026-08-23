import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { duplicateMergeHint, redactBrainProviderFailure } from '../src/commands/brain.ts';
import { ConditionalWriteUnsupported } from '../src/lib/brain/s3.ts';
import { RosterError } from '../src/lib/errors.ts';
import { parseBrainArgs } from '../src/lib/brain-args.ts';
import { normalizeSourceIngest, type SourceIngestInput } from '../src/lib/brain/source-contracts.ts';
import { normalizeWorkspaceRelativePath } from '../src/lib/workspace-layout.ts';

const BIN = resolve(process.cwd(), 'bin/roster.js');
const PROJECT_ROOT = process.cwd();

const LEGACY_INVOCATIONS: Array<{ verb: string; argv: string[] }> = [
  { verb: 'mount', argv: ['mount', '/path/that/must-not-be-read'] },
  { verb: 'table', argv: ['table', 'create', 'notes', '--col', 'body:text'] },
  { verb: 'sql', argv: ['sql', 'SELECT 1'] },
  { verb: 'config', argv: ['config', 'set', 'files.bucket', 'must-not-be-set'] },
  { verb: 'reindex', argv: ['reindex', '--yes'] },
  { verb: 'gc', argv: ['gc', '--yes'] },
  { verb: 'export', argv: ['export', '--out', '/path/that/must-not-be-written'] },
  { verb: 'import', argv: ['import', '/path/that/must-not-be-read'] },
];

// A workspace-less cwd with every ambient Brain and object-storage credential
// removed: a refusal here provably precedes the workspace read, the environment
// read, pool creation, and any filesystem access to the path on the command line.
function sealedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    'ROSTER_BRAIN_URL',
    'ROSTER_BRAIN_ADMIN_URL',
    'ROSTER_BRAIN_URL_NEXT',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
  ]) delete env[name];
  return env;
}

function runBrain(argv: string[], cwd: string) {
  return spawnSync(process.execPath, [BIN, 'brain', ...argv], {
    encoding: 'utf8',
    env: sealedEnv(),
    cwd,
  });
}

function withEmptyCwd<T>(fn: (cwd: string) => T): T {
  const cwd = mkdtempSync(join(tmpdir(), 'roster-brain-surface-'));
  try {
    return fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('every legacy Brain spelling stays recognized and fails closed before any I/O', () => {
  withEmptyCwd((cwd) => {
    for (const { verb, argv } of LEGACY_INVOCATIONS) {
      const result = runBrain([...argv, '--json'], cwd);
      assert.equal(result.status, 1, `${verb}: ${result.stderr}`);
      assert.equal(result.stderr, '', verb);
      const payload = JSON.parse(result.stdout) as {
        ok: boolean;
        code: string;
        details: { command: string };
      };
      assert.equal(payload.ok, false, verb);
      assert.equal(payload.code, 'BRAIN_LEGACY_COMMAND_DISABLED', verb);
      assert.deepEqual(payload.details, { command: `brain ${verb}` }, verb);
    }
  });
});

test('brain query fails closed before reading the workspace or the environment', () => {
  withEmptyCwd((cwd) => {
    const result = runBrain(['query', 'anything at all', '--json'], cwd);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, '');
    const payload = JSON.parse(result.stdout) as {
      code: string;
      details: { command: string; blocked_by: string[] };
    };
    assert.equal(payload.code, 'BRAIN_RETRIEVAL_NOT_READY');
    assert.deepEqual(payload.details, { command: 'brain query', blocked_by: ['352'] });
  });
});

test('the canonical Brain surface is exactly the spec verb list', () => {
  const specContext = readFileSync(join(PROJECT_ROOT, 'spec/CONTEXT.md'), 'utf8');
  const readme = readFileSync(join(PROJECT_ROOT, 'README.md'), 'utf8');
  const canonical = 'roster brain init|doctor|ingest|save|get|query|event|link|merge|fs';
  const record = 'roster brain record run|feedback|artifact|decision';
  for (const line of [canonical, record]) {
    assert.ok(specContext.includes(line), `spec/CONTEXT.md must declare: ${line}`);
    assert.ok(readme.includes(line), `README.md must mirror the spec surface: ${line}`);
  }
});

// ---------------------------------------------------------------------------
// SHIPPED-GUIDANCE LINT — scope, stated plainly.
//
// This is a BEST-EFFORT REGEX LINT over known bad-invocation shapes. It is NOT a
// markdown parser and NOT a shell parser, and it cannot catch every possible way
// a doc can express a bad instruction. Doc correctness is owned by the docs
// themselves and by review; this lint exists to stop the specific regressions we
// have actually shipped from shipping twice.
//
// Known shapes it does NOT catch (each verified against this scanner — listed so
// the boundary is visible rather than implied):
//   1. a verb split across two code spans — "`roster brain` `query \"acme\"`"
//   2. a non-ASCII space between the words — "roster brain<U+200B>query"
//   3. an instruction co-located with a refusal marker in ONE statement —
//      "`roster brain export` refuses, so run `roster brain mount ./x` instead."
//   4. shell indirection — "VERB=query; roster brain $VERB"
// Closing these needs invocation-scoped parsing, which is deliberately out of
// scope: the arms race costs more than the class of bug it prevents.
//
// The guarded corpus is DERIVED from package.json#files, so a newly shipped
// skill, agent, or template is linted from the day it is added rather than the
// day someone remembers to extend a hand-maintained list. The two public references
// under docs/ are added explicitly: they are not in the tarball but they are the
// user-facing Brain documentation. Historical docs (roadmap, retros, superpowers
// design specs) are deliberately NOT scanned — they record what shipped at the
// time, and rewriting history to match today's surface would be a lie.
const EXTRA_GUIDANCE_DOCS = ['docs/API.md', 'docs/HOWTO.md'] as const;
const GUIDANCE_EXTENSIONS = ['.md', '.example'];

function shippedGuidanceFiles(): string[] {
  const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as {
    files: string[];
  };
  const found: string[] = [];
  const walk = (relative: string): void => {
    const absolute = join(PROJECT_ROOT, relative);
    if (!existsSync(absolute)) return;
    if (statSync(absolute).isDirectory()) {
      for (const entry of readdirSync(absolute)) walk(`${relative}/${entry}`);
      return;
    }
    if (GUIDANCE_EXTENSIONS.some((extension) => relative.endsWith(extension))) found.push(relative);
  };
  for (const entry of manifest.files) walk(entry.replace(/\/$/u, ''));
  for (const extra of EXTRA_GUIDANCE_DOCS) walk(extra);
  return found.sort();
}

type Statement = { text: string; line: number; fenced: boolean };

// Continuations are normalized BEFORE anything is tokenized, so a command broken
// across lines reads as the single command it is — `roster brain \` + `query`
// must scan as `roster brain query`, not as two innocent fragments. A line
// continues while it ends in a backslash or leaves a code span open (odd
// backtick count). A trailing `|` is deliberately NOT a continuation: table rows
// are independent statements, or one row silently borrows the next row's
// citation.
function needsContinuation(accumulated: string): boolean {
  return accumulated.trimEnd().endsWith('\\')
    || (accumulated.split('`').length - 1) % 2 === 1;
}

function joinContinuation(accumulated: string, next: string): string {
  const left = accumulated.trimEnd().replace(/\\$/u, '').trimEnd();
  return `${left} ${next.trim()}`;
}

// Both ``` and ~~~ open a fence; only ``` was recognized before, so a ~~~ block
// was scanned as prose and could be excused by a neighbouring refusal marker.
const FENCE = /^\s*(?:```|~~~)/u;

// Every line starts its own statement (statements overlap rather than consume),
// so a violating line is always scanned on its own terms — a sibling sentence
// can never lend it an excuse.
function statementsIn(text: string): Statement[] {
  const lines = text.split('\n');
  const statements: Statement[] = [];
  let fenced = false;
  for (const [index, line] of lines.entries()) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    let cursor = index;
    let statement = line;
    while (cursor + 1 < lines.length && needsContinuation(statement)) {
      cursor += 1;
      statement = joinContinuation(statement, lines[cursor]!);
    }
    statements.push({ text: statement, line: index + 1, fenced });
  }
  return statements;
}

// A markdown table row is a series of independent command cells. Splitting them
// matters for the citation scan: a cell's command must carry its own flag.
function citationUnits(statement: string): string[] {
  return statement.includes('|') ? statement.split('|') : [statement];
}

// A command reference is `roster brain <verb>` anywhere, or a backticked code
// span opening with `brain <verb>` (how the docs' verb tables spell it). Bare
// prose like "the brain save path" matches neither.
function referencesVerb(verbs: string): RegExp {
  return new RegExp(`(?:roster\\s+brain\\s+(?:${verbs})\\b|\`brain\\s+(?:${verbs})[ \`])`, 'u');
}

const DISABLED_VERBS = 'mount|table|sql|config|reindex|gc|export|import|query';
const CITED_VERBS = 'save|event|merge';

// Prose is allowed — required, even — to NAME a disabled verb in order to say it
// refuses. A fenced command never is: it is there to be copied. The excuse is
// scoped to the SAME logical statement, so a refusal marker in a neighbouring
// sentence cannot launder a separate instruction.
const REFUSAL_MARKERS = [
  'fail closed', 'fails closed', 'fail-closed', 'refuse', 'refused', 'disabled',
  'not available', 'never route', 'never reach', 'recognized but', 'legacy',
  'BRAIN_LEGACY_COMMAND_DISABLED', 'BRAIN_RETRIEVAL_NOT_READY', 'until #352',
];

function disabledVerbOffenders(text: string, label: string): string[] {
  const pattern = referencesVerb(DISABLED_VERBS);
  const offenders: string[] = [];
  for (const statement of statementsIn(text)) {
    if (!pattern.test(statement.text)) continue;
    const excused = !statement.fenced
      && REFUSAL_MARKERS.some((marker) => statement.text.toLowerCase().includes(marker.toLowerCase()));
    if (!excused) offenders.push(`${label}:${statement.line}`);
  }
  return offenders;
}

function uncitedWriteOffenders(text: string, label: string): string[] {
  const pattern = referencesVerb(CITED_VERBS);
  const offenders: string[] = [];
  for (const statement of statementsIn(text)) {
    for (const unit of citationUnits(statement.text)) {
      if (!pattern.test(unit)) continue;
      if (!unit.includes('--source-version')) offenders.push(`${label}:${statement.line}`);
    }
  }
  return offenders;
}

test('the lint finds no disabled-Brain-verb instruction in shipped guidance', () => {
  const offenders = shippedGuidanceFiles().flatMap((relative) =>
    disabledVerbOffenders(readFileSync(join(PROJECT_ROOT, relative), 'utf8'), relative));
  assert.deepEqual(offenders, []);
});

// #383 PR B: shipped guidance must not teach a command that cannot parse.
// `--source-version` is mandatory on save/event/merge, so every invocation an
// agent could copy has to carry it — prose and fenced alike, wrapped or not.
test('the lint finds no uncited save, event, or merge in shipped guidance', () => {
  const offenders = shippedGuidanceFiles().flatMap((relative) =>
    uncitedWriteOffenders(readFileSync(join(PROJECT_ROOT, relative), 'utf8'), relative));
  assert.deepEqual(offenders, []);
});

// The shapes this lint is responsible for. Each was a demonstrated miss once, so
// each is now a regression case: if a canary stops being caught the lint has
// silently narrowed. This list is the lint's CLAIM — not a completeness claim.
// See the scope header above for shapes deliberately left uncovered.
test('the lint keeps catching the known bad-invocation shapes', () => {
  const caught = (canary: string, scan: (text: string, label: string) => string[]): boolean =>
    scan(canary, 'canary').length > 0;

  // (i) the verb split from `roster brain` by a backslash continuation.
  assert.ok(caught('Run `roster brain \\\n   query "acme"` to look it up.', disabledVerbOffenders), 'split verb');
  assert.ok(
    caught('Run `roster brain \\\n   save --kind k --slug s` to record it.', uncitedWriteOffenders),
    'split verb, uncited',
  );

  // (ii) a refusal marker in a SIBLING sentence must not excuse its neighbour.
  assert.ok(
    caught(
      '`roster brain export` fails closed and refuses.\nNow run `roster brain mount ./notes.md` to load it.',
      disabledVerbOffenders,
    ),
    'sibling excuse',
  );

  // (iii) a ~~~ fence is a fence.
  assert.ok(caught('~~~bash\nroster brain table list\n~~~\n', disabledVerbOffenders), '~~~ fence');
  assert.ok(
    caught('~~~bash\nroster brain save --kind k --slug s\n~~~\n', uncitedWriteOffenders),
    '~~~ fence, uncited',
  );

  // (iv) a table row must not borrow a later row's citation.
  assert.ok(
    caught(
      '| Save | `roster brain save --kind k --slug s` |\n'
      + '| Merge | `roster brain merge a b --source-version sha256:x` |\n',
      uncitedWriteOffenders,
    ),
    'table row borrowing',
  );

  // And the shapes that must stay QUIET: a genuine refusal note, and a cited
  // command wrapped across lines.
  assert.equal(
    disabledVerbOffenders('`roster brain query` fails closed until #352 ships.', 'canary').length,
    0,
    'a same-statement refusal note is not an instruction',
  );
  assert.equal(
    uncitedWriteOffenders(
      'Run `roster brain save --kind k --slug s \\\n  --source-version "$SOURCE_VERSION"`.',
      'canary',
    ).length,
    0,
    'a wrapped but cited command is fine',
  );
});

// The corpus itself is an assertion: if package.json#files stops covering the
// shipped guidance, both lints above silently scan nothing — a lint that reads
// no files passes trivially.
test('the linted guidance corpus is derived from package.json#files', () => {
  const files = shippedGuidanceFiles();
  for (const expected of [
    'skills/brain/SKILL.md',
    'agents/brain-organizer.md',
    'templates/scaffold/brain/RESOLVER.md',
    'templates/CONTEXT.template.md',
    'templates/env.example',
    'README.md',
    'docs/API.md',
    'docs/HOWTO.md',
  ]) {
    assert.ok(files.includes(expected), `${expected} must be in the guarded corpus`);
  }
  assert.ok(files.length >= 20, `expected the shipped guidance corpus, got ${files.length} files`);
  // History is documentation of the past, not instruction for the present.
  for (const excluded of files) {
    assert.equal(excluded.startsWith('docs/retros/'), false, excluded);
    assert.equal(excluded.startsWith('docs/superpowers/'), false, excluded);
    assert.equal(excluded === 'docs/roadmap.md', false, excluded);
  }
});

// FIX 2's canary. `--manifest-file` / `--bytes-file` values are WORKSPACE-RELATIVE
// and normalizeWorkspaceRelativePath (workspace-layout.ts) refuses any '.', '..',
// empty or absolute component with PATH_ESCAPE — so the habitual './ingest/x.json'
// a shell accepts is a path Roster never reads. The docs shipped exactly that.
// Lint the whole guarded corpus rather than the two lines that were wrong: the
// next doc to add an ingest example inherits the guard.
test('every documented workspace-relative path is one the product would accept', () => {
  const flags = ['--manifest-file', '--bytes-file'];
  const offenders: string[] = [];
  for (const relative of shippedGuidanceFiles()) {
    const lines = readFileSync(join(PROJECT_ROOT, relative), 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const flag of flags) {
        // The value is the next whitespace-delimited token. A placeholder
        // (`<ws path>`, `ingest/<name>.json`) is documentation of the shape, not
        // a path, so only concrete-looking values are normalized.
        const match = new RegExp(`${flag}\\s+(\\S+)`, 'gu');
        for (const found of line.matchAll(match)) {
          const value = found[1]!.replace(/[`'"]/gu, '');
          if (value.length === 0 || value.startsWith('<')) continue;
          const concrete = value.replaceAll(/<[^>]+>/gu, 'placeholder');
          try {
            normalizeWorkspaceRelativePath(concrete);
          } catch {
            offenders.push(`${relative}:${index + 1} ${flag} ${value}`);
          }
        }
      }
    });
  }
  assert.deepEqual(offenders, [], `uncanonical workspace paths in shipped guidance:\n${offenders.join('\n')}`);
});

// #383 §6.5: `record --file` may not touch caller-supplied content until the
// declaration and the runtime credential have both been accepted. A path that
// does not exist proves it: if the file were read first the failure would be a
// workspace-io PARENT_NOT_FOUND, not the activation refusal.
test('brain record --file refuses on configuration before reading the named file', () => {
  const unreadable = 'no-such-dir/must-not-be-read.json';
  const cases: Array<{ brain: string[]; code: string }> = [
    { brain: [], code: 'BRAIN_NOT_CONFIGURED' },
    {
      brain: ['brain:', '  secrets_path: /roster-brain-surface'],
      code: 'BRAIN_CONFIGURATION_INCOMPLETE',
    },
    {
      brain: [
        'brain:',
        '  secrets_path: /roster-brain-surface',
        '  storage:',
        '    bucket: roster-brain-surface-vault',
        '    region: eu-central-1',
      ],
      code: 'BRAIN_RUNTIME_CREDENTIAL_INVALID',
    },
  ];
  for (const entry of cases) {
    const cwd = mkdtempSync(join(tmpdir(), 'roster-brain-record-order-'));
    try {
      writeFileSync(join(cwd, 'roster.yaml'), [
        'schema_version: 2',
        'workspace_id: roster-brain-surface',
        ...entry.brain,
        'functions: {}',
        'hosts:',
        '  codex: enabled',
        'tool_uses: []',
        '',
      ].join('\n'), 'utf8');
      const result = runBrain(['record', 'run', '--file', unreadable, '--json'], cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stderr, '');
      const payload = JSON.parse(result.stdout) as { code: string };
      assert.equal(payload.code, entry.code, `${entry.code}: ${result.stdout}`);
      assert.equal(result.stdout.includes(unreadable), false, 'the unread path must not be echoed');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

// #383 §6.5 step 6 precedes step 7: an invalid runtime credential must refuse
// before an object-storage client exists. The tracked endpoint points at an
// unroutable host, so a constructed client would stall instead of exiting fast.
test('brain fs refuses a malformed runtime credential before constructing a store', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'roster-brain-fs-order-'));
  try {
    writeFileSync(join(cwd, 'roster.yaml'), [
      'schema_version: 2',
      'workspace_id: roster-brain-surface',
      'brain:',
      '  secrets_path: /roster-brain-surface',
      '  storage:',
      '    bucket: roster-brain-surface-vault',
      '    region: eu-central-1',
      '    endpoint: https://unroutable-fixture.example.com',
      'functions: {}',
      'hosts:',
      '  codex: enabled',
      'tool_uses: []',
      '',
    ].join('\n'), 'utf8');
    writeFileSync(join(cwd, 'payload.md'), '# payload\n', 'utf8');
    const env = sealedEnv();
    env['ROSTER_BRAIN_URL'] = 'postgresql://wrong_role:short@127.0.0.1:1/brain';
    env['AWS_ACCESS_KEY_ID'] = 'AKIAORDERINGFIXTURE0';
    env['AWS_SECRET_ACCESS_KEY'] = 'ordering-fixture-secret';
    for (const argv of [
      ['fs', 'put', '--kind', 'concept', '--slug', 'x', 'payload.md'],
      ['fs', 'get', '--kind', 'concept', '--slug', 'x', 'payload.md'],
      ['fs', 'rm', '--kind', 'concept', '--slug', 'x', 'payload.md'],
    ]) {
      const started = Date.now();
      const result = spawnSync(process.execPath, [BIN, 'brain', ...argv, '--json'], {
        encoding: 'utf8', env, cwd, timeout: 10_000,
      });
      assert.ok(Date.now() - started < 10_000, `${argv.join(' ')} must refuse before dialing`);
      assert.equal(result.status, 1, `${argv.join(' ')}: ${result.stderr}`);
      const payload = JSON.parse(result.stdout) as { code: string; details: { reason: string } };
      assert.equal(payload.code, 'BRAIN_RUNTIME_CREDENTIAL_INVALID', argv.join(' '));
      assert.equal(payload.details.reason, 'role-mismatch', argv.join(' '));
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// #383 B2(b): the provider-failure redactor must classify NARROWLY. A network
// syscall or a pg/AWS marker is a provider failure; a local filesystem error is
// a Roster bug and must keep its own identity rather than hiding behind a stable
// Brain code.
test('the provider-failure redactor narrows to network and pg/AWS shapes', () => {
  const connectFailure = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
    syscall: 'connect',
    code: 'ECONNREFUSED',
    address: '127.0.0.1',
    port: 1,
  });
  const redactedConnect = redactBrainProviderFailure(connectFailure);
  assert.ok(redactedConnect instanceof RosterError);
  assert.equal(redactedConnect.code, 'BRAIN_CONNECTION_FAILED');
  assert.deepEqual(redactedConnect.details, { reason: 'connect-failed' });
  assert.doesNotMatch(
    `${redactedConnect.header}${redactedConnect.body}${redactedConnect.remedy}`,
    /127\.0\.0\.1|:1\b/u,
  );

  const sqlFailure = Object.assign(new Error('permission denied for schema brain_meta'), {
    severity: 'ERROR',
    code: '42501',
    routine: 'aclcheck_error',
  });
  const redactedSql = redactBrainProviderFailure(sqlFailure);
  assert.ok(redactedSql instanceof RosterError);
  assert.equal(redactedSql.code, 'BRAIN_CONNECTION_FAILED');
  assert.deepEqual(redactedSql.details, { reason: 'query-failed' });

  const awsFailure = Object.assign(new Error('Access Denied for bucket private-vault'), {
    $metadata: { httpStatusCode: 403 },
  });
  assert.equal((redactBrainProviderFailure(awsFailure) as RosterError).code, 'BRAIN_CONNECTION_FAILED');

  // A local filesystem failure propagates unchanged: `open` is not a network
  // syscall and ENOENT is not a SQLSTATE.
  const localFailure = Object.assign(new Error("ENOENT: no such file or directory, open 'x.json'"), {
    syscall: 'open',
    code: 'ENOENT',
    errno: -2,
    path: 'x.json',
  });
  assert.equal(redactBrainProviderFailure(localFailure), localFailure);

  const bug = new TypeError('cannot read properties of undefined');
  assert.equal(redactBrainProviderFailure(bug), bug);

  // A RosterError is authored output and is never reclassified.
  const authored = new RosterError({
    header: 'h', body: 'b', remedy: 'r', exitCode: 1, code: 'BRAIN_NOT_CONFIGURED', details: {},
  });
  assert.equal(redactBrainProviderFailure(authored), authored);
});

// #383 B2(a): the object key embeds the tracked root prefix, so a store failure
// may never carry it.
test('an unsupported conditional write reports no object key', () => {
  const failure = new ConditionalWriteUnsupported();
  assert.equal(failure.name, 'ConditionalWriteUnsupported');
  assert.doesNotMatch(failure.message, /files\/|objects\/|team\/|'/u);
  assert.match(failure.message, /conditional writes/u);
});

// #383: a TLS handshake failure carries NO syscall, NO severity/SQLSTATE, and NO
// $metadata — but it DOES name the private host in its own message. Without an
// explicit TLS class it fell through the classifier and errors.ts printed it
// verbatim.
test('a TLS handshake failure is classified and never echoes the private host', () => {
  const PRIVATE_HOST = 'db.private.example';
  const altname = Object.assign(
    new Error(
      `Hostname/IP does not match certificate's altnames: Host: ${PRIVATE_HOST}. `
      + `is not in the cert's altnames: DNS:*.other.example`,
    ),
    {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      host: PRIVATE_HOST,
      cert: { subject: { CN: '*.other.example' } },
    },
  );
  const redacted = redactBrainProviderFailure(altname);
  assert.ok(redacted instanceof RosterError);
  assert.equal(redacted.code, 'BRAIN_CONNECTION_FAILED');
  assert.deepEqual(redacted.details, { reason: 'tls-failed' });

  // Both output modes are built from exactly these fields: the human renderer
  // from header/body/remedy, the --json envelope from those plus details.
  const human = `${redacted.header}${redacted.body}${redacted.remedy}`;
  const json = JSON.stringify({
    ok: false,
    code: redacted.code,
    message: `${redacted.header}\n${redacted.body}`,
    remedy: redacted.remedy,
    details: redacted.details,
  });
  for (const [mode, rendered] of [['human', human], ['json', json]] as Array<[string, string]>) {
    assert.equal(rendered.includes(PRIVATE_HOST), false, `${mode}: leaked the private host`);
    assert.equal(rendered.includes('altnames'), false, `${mode}: echoed the TLS message`);
    assert.equal(rendered.includes('other.example'), false, `${mode}: echoed the certificate subject`);
  }

  // Every ERR_TLS_* code, plus the OpenSSL verification verdicts that surface on
  // err.code without one.
  for (const code of [
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'ERR_TLS_INVALID_PROTOCOL_VERSION',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  ]) {
    const failure = Object.assign(new Error(`tls failure naming ${PRIVATE_HOST}`), { code });
    const result = redactBrainProviderFailure(failure);
    assert.ok(result instanceof RosterError, code);
    assert.equal(result.code, 'BRAIN_CONNECTION_FAILED', code);
    assert.deepEqual(result.details, { reason: 'tls-failed' }, code);
    assert.equal(
      `${result.header}${result.body}${result.remedy}`.includes(PRIVATE_HOST),
      false,
      code,
    );
  }

  // A TLS failure that ALSO carries a network syscall keeps the precise verdict.
  const duringRead = Object.assign(new Error(`read failure naming ${PRIVATE_HOST}`), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    syscall: 'read',
  });
  assert.deepEqual(
    (redactBrainProviderFailure(duringRead) as RosterError).details,
    { reason: 'tls-failed' },
  );

  // A non-TLS error whose code merely starts with ERR_ is still not a provider
  // failure — the narrowing from round 3 must hold.
  const notTls = Object.assign(new Error('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal(redactBrainProviderFailure(notTls), notTls);
});

// #383 §4.3 (T12): rotation grammar. The two recovery flags each REQUIRE the
// rotation flag, are mutually exclusive, and rotation refuses --embeddings
// because the flag makes init do ONLY the rotation.
test('rotation argument grammar is explicit, exclusive, and never implicit', () => {
  const ok = (argv: string[]): { rotation?: string } => {
    const parsed = parseBrainArgs(argv);
    assert.equal(parsed.kind, 'ok', argv.join(' '));
    if (parsed.kind !== 'ok' || parsed.subcommand !== 'init') throw new Error('wrong shape');
    return parsed;
  };
  const bad = (argv: string[], pattern: RegExp): void => {
    const parsed = parseBrainArgs(argv);
    assert.equal(parsed.kind, 'err', argv.join(' '));
    assert.match(parsed.kind === 'err' ? parsed.message : '', pattern, argv.join(' '));
  };

  assert.equal(ok(['init']).rotation, undefined);
  assert.equal(ok(['init', '--embeddings']).rotation, undefined);
  assert.equal(ok(['init', '--rotate-runtime-credential']).rotation, 'runtime-self');
  assert.equal(
    ok(['init', '--rotate-runtime-credential', '--recovery-provider-reset']).rotation,
    'provider-reset-adopt',
  );
  assert.equal(ok(['init', '--rotate-runtime-credential', '--recovery-admin']).rotation, 'admin-alter');

  bad(
    ['init', '--recovery-provider-reset'],
    /--recovery-provider-reset requires --rotate-runtime-credential/u,
  );
  bad(['init', '--recovery-admin'], /--recovery-admin requires --rotate-runtime-credential/u);
  bad(
    ['init', '--rotate-runtime-credential', '--recovery-provider-reset', '--recovery-admin'],
    /--recovery-provider-reset and --recovery-admin are mutually exclusive/u,
  );
  bad(
    ['init', '--rotate-runtime-credential', '--embeddings'],
    /--rotate-runtime-credential cannot be combined with --embeddings/u,
  );

  // doctor shares the parser and must not grow any rotation flag.
  for (const flag of ['--rotate-runtime-credential', '--recovery-provider-reset', '--recovery-admin']) {
    assert.equal(parseBrainArgs(['doctor', flag]).kind, 'err', flag);
  }
});

// #383 PR B: `brain save`'s duplicate warning hands the agent a command to copy.
// The markdown guards cannot see it — it is emitted at runtime — so the contract
// is asserted directly. The REAL shell does the splitting here rather than a
// hand-rolled `split(' ')`: the claim is that the hint is safe and correct to
// paste into a shell, so anything less would be testing a different claim.
function shellSplit(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf8' });
  return out.split('\0').filter((token) => token.length > 0);
}

const CITATION_ARG = `sha256:${'ab12cd34'.repeat(8)}`;

// FIX 1's canary: the organizer mandates an ingest command, and an example that
// omits --bytes-file is a command the executor refuses for every non
// workspace-file origin. Lift the fenced example out of the doc, substitute its
// placeholders, and require that it parses.
//
// Parsing alone was NOT enough, and this is the defect that proves it: the
// example paired `trust: brain-structured` with `assurance: caller-asserted`,
// which parseBrainArgs happily accepts as an opaque --manifest string and
// normalizeSourceIngest then refuses. A doc example that the CLI accepts and the
// contract rejects is still a broken instruction, so the canary now runs the
// manifest through the SAME normalizer the executor uses. Every placeholder is
// substituted with a value of the shape the doc says to supply, so the canary
// tests the example's shape rather than a rewrite of it.
test('the organizer ingest example is a command that actually parses', () => {
  const doc = readFileSync(join(PROJECT_ROOT, 'agents/brain-organizer.md'), 'utf8');
  // The organizer's fences are indented inside a numbered list, so the split is
  // whitespace-tolerant rather than column-anchored.
  const fenced = doc.split(/^[ \t]*```\w*[ \t]*$/mu).filter((_, index) => index % 2 === 1);
  const example = fenced.find((block) => block.includes('roster brain ingest'));
  assert.ok(example, 'the organizer must keep a fenced ingest example');

  // Join the backslash continuations the way a shell would, then take the
  // command itself out of its $( … ) capture and pipeline.
  const joined = example.replace(/\\\n\s*/gu, ' ');
  const line = joined.split('\n').find((entry) => entry.includes('roster brain ingest'))!;
  const command = line.slice(line.indexOf('roster brain ingest')).split('|')[0]!.trim();

  const workspaceId = 'acme-workspace';
  const concrete = command
    .replaceAll('<name>', 'acme-brief')
    .replaceAll('<workspace-id>', workspaceId)
    .replaceAll('<host>', 'claude')
    .replaceAll('<session-id>', 'session-01example');
  assert.equal(/<[a-z-]+>/u.test(concrete), false, `every placeholder must be substituted: ${concrete}`);
  const tokens = shellSplit(concrete);
  assert.deepEqual(tokens.slice(0, 2), ['roster', 'brain']);
  const parsed = parseBrainArgs(tokens.slice(2));
  assert.equal(parsed.kind, 'ok', concrete);
  if (parsed.kind !== 'ok' || parsed.subcommand !== 'ingest') throw new Error('wrong shape');
  // The executor refuses a non-workspace-file origin without bytes, so the
  // example must carry them (src/commands/brain.ts, ingest input validation).
  assert.ok(parsed.bytesFile, 'a structured-record example must pass --bytes-file');
  const manifest = JSON.parse(parsed.manifest ?? '{}') as { source?: { kind?: string } };
  assert.equal(manifest.source?.kind, 'structured-record');

  // The bytes are the one field --manifest never carries; the executor reads
  // them from --bytes-file. Everything else comes from the doc verbatim.
  const normalized = normalizeSourceIngest(workspaceId, {
    ...(manifest as Omit<SourceIngestInput, 'bytes'>),
    bytes: Buffer.from('{"stableKey":"acme-brief"}', 'utf8'),
  });
  assert.equal(normalized.trust, 'brain-structured');
  assert.equal(normalized.source.kind, 'structured-record');
  // brain-structured trust demands host or human evidence (source-contracts.ts):
  // caller-asserted is what shipped, and what this pins against.
  assert.equal(
    normalized.actor.assurance === 'host-attested' || normalized.actor.assurance === 'human-confirmed',
    true,
    `brain-structured trust needs host or human evidence, got '${normalized.actor.assurance}'`,
  );
  // The workspace label is what scopes the citation to this Brain.
  assert.deepEqual(normalized.labels.map((label) => label.workspace), [workspaceId]);

  // Prove the canary can still FAIL: the exact pairing this fix removed must be
  // refused by the same normalizer, so a future edit reintroducing it is caught.
  assert.throws(
    () => normalizeSourceIngest(workspaceId, {
      ...(manifest as Omit<SourceIngestInput, 'bytes'>),
      actor: { actorId: 'brain-organizer', assurance: 'caller-asserted' },
      bytes: Buffer.from('{}', 'utf8'),
    }),
    (error: unknown) => (error as { code?: string }).code === 'BRAIN_SOURCE_INPUT_INVALID',
  );
});

test('the duplicate-save remediation is a command that actually parses', () => {
  // Slugs are caller-supplied free text, so the hint must survive a space, a
  // quote, and shell metacharacters without changing what it means.
  //
  // FIX 3: the DASH-leading cases are the ones that shipped broken. Shell-quoting
  // makes '-acme' survive the shell intact and then parseMerge read it as an
  // unknown flag — the hint parsed for well-behaved slugs only. `brain.entities.slug`
  // is free `text`, so each of these is a slug the database can really hold, and
  // '--json'/'--source-version' are included because a slug that COLLIDES with a
  // real flag name is the sharpest version of the same bug.
  for (const slug of [
    'acme-old', 'acme old', "o'brien", 'a;echo pwned', 'a$(echo x)', 'a b\'c',
    '-acme', '--acme', '-', '--', '--json', '--source-version', '-n acme',
  ]) {
    const hint = duplicateMergeHint(slug);
    assert.ok(hint.includes('--source-version'), hint);

    const tokens = shellSplit(
      hint.replace('<into-slug>', 'acme').replace('<sha256:…>', CITATION_ARG),
    );
    assert.deepEqual(tokens.slice(0, 3), ['roster', 'brain', 'merge'], hint);
    const parsed = parseBrainArgs(tokens.slice(2));
    assert.equal(parsed.kind, 'ok', hint);
    if (parsed.kind !== 'ok' || parsed.subcommand !== 'merge') throw new Error('wrong shape');
    // The slug round-trips BYTE-EXACT through the shell — no splitting, no
    // expansion, no command substitution.
    assert.equal(parsed.fromSlug, slug, hint);
    assert.equal(parsed.intoSlug, 'acme', hint);
    assert.equal(parsed.sourceVersion, CITATION_ARG, hint);
  }

  // The two shipped bugs this replaces: no citation flag, and a bare slug that
  // reparses as extra positionals.
  assert.equal(parseBrainArgs(['merge', 'acme-old', 'acme']).kind, 'err');
  assert.equal(
    parseBrainArgs(['merge', 'acme', 'old', 'acme', '--source-version', CITATION_ARG]).kind,
    'err',
  );

  // `--` closes the flags and nothing after it is reinterpreted — including a
  // second '--', which is a positional, not a second separator.
  const dashed = parseBrainArgs(['merge', '--source-version', CITATION_ARG, '--', '--', '-x']);
  assert.equal(dashed.kind, 'ok');
  if (dashed.kind !== 'ok' || dashed.subcommand !== 'merge') throw new Error('wrong shape');
  assert.equal(dashed.fromSlug, '--');
  assert.equal(dashed.intoSlug, '-x');

  // Without the separator a dash-leading slug is still an unknown flag: `--` is
  // the opt-in, so no existing invocation changes meaning.
  assert.equal(parseBrainArgs(['merge', '-acme', 'acme', '--source-version', CITATION_ARG]).kind, 'err');

  // A flag AFTER `--` is a positional, so the arity check is what refuses it —
  // the citation must precede the separator, which is how the hint spells it.
  assert.equal(parseBrainArgs(['merge', '--', 'a', 'b', '--source-version', CITATION_ARG]).kind, 'err');

  // Every other verb keeps the grammar it had: `--` is not a global affordance.
  assert.equal(parseBrainArgs(['get', '--kind', 'org', '--slug', 'acme', '--']).kind, 'err');
});
