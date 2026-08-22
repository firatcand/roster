// #364 — canary vocabulary + sweep helpers (plans/tasks/364.plan.md §3.5).
// Kept as a support module so #360's workflow fixtures can import the same
// vocabulary later without touching #364's tests. All values are mechanical
// ASCII (no NUL, no brandable identity — the #371 claimed-identity rule,
// test/fixtures/context-gold/README.md:199-208).

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

// SHAPED canaries: each is recognized by a src/lib/persistence/sanitize-index.ts
// rule, so any channel that carries text THROUGH the sanitizer must show
// [REDACTED]/sentinel and never the value.
export const SHAPED_CANARIES = Object.freeze({
  awsAccessKeyId: 'AKIACANARY364AAAAAAB',
  githubToken: 'ghp_canary364canary364canary',
  providerKey: 'sk-canary364canary364canary364',
  jwt: 'eyJcanary364aaaa.eyJcanary364bbbb.canary364sigccc',
  hexDigest: createHash('sha256').update('roster-364-canary').digest('hex'),
});

export const ALL_SHAPED = Object.freeze(Object.values(SHAPED_CANARIES));

// UNSHAPED canary: matches NO redaction rule, so its appearance anywhere is a
// leak regardless of redaction — planted only into channels whose contract is
// EXCLUSION (credential env values, secret-class content, embedding payloads).
export function unshapedCanary(channel: string): string {
  return `canary-364-unshaped-${channel}`;
}

// `origin` distinguishes a canary found in a file's BYTES from one found in its
// NAME (r2 blocker 2a): a consumer that licenses raw-record content hits must
// still fail a canary-bearing FILENAME outright.
export type CanaryHit = Readonly<{ where: string; canary: string; origin: 'content' | 'filename' }>;

const MAX_SWEEP_ENTRIES = 20_000;
const MAX_SWEEP_FILE_BYTES = 32 * 1024 * 1024;

// Bounded, component-wise non-following tree sweep. r3 blocker 2: the NAME of
// EVERY directory entry — regular files, symlinks, directories, and therefore
// every intermediate path component under the swept roots — is checked for
// canary occurrences BEFORE any skip decision. Skips (symlinks, exclusions,
// non-regular files) affect CONTENT reading only, never the name check.
// r5 blocker 3: an UNREADABLE subtree is a loud failure, not a silent skip. A
// sweep whose claim is "the canary appears nowhere" cannot quietly decline to
// look somewhere — an unreadable directory means the assertion is unproven, so
// the sweep throws and names the path instead of returning a clean result.
export function sweepTreeForCanaries(
  roots: readonly string[],
  canaries: readonly string[],
  options: Readonly<{ excludePaths?: readonly string[] }> = {},
): CanaryHit[] {
  const excluded = new Set((options.excludePaths ?? []).map((p) => p));
  const hits: CanaryHit[] = [];
  const needles = canaries.map((c) => ({ canary: c, bytes: Buffer.from(c, 'utf8') }));
  let entries = 0;
  const walk = (dir: string, top: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
      throw new Error(
        `canary sweep could not read '${dir}' (${code}) — an unreadable subtree leaves the absence claim unproven`,
      );
    }
    for (const name of names) {
      if ((entries += 1) > MAX_SWEEP_ENTRIES) throw new Error('canary sweep exhausted its entry bound — raise it consciously');
      const p = join(dir, name);
      const label = `${top}/${relative(top, p)}`;
      // Name check FIRST — unconditionally, for every entry kind. A canary in a
      // directory name covers the intermediate-path-component case: every
      // component under the root is itself an entry of its parent.
      for (const needle of needles) {
        if (name.includes(needle.canary)) hits.push({ where: label, canary: needle.canary, origin: 'filename' });
      }
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue; // never followed; name already checked
      if (st.isDirectory()) {
        walk(p, top);
        continue;
      }
      if (!st.isFile() || excluded.has(p)) continue; // content skip only
      if (st.size > MAX_SWEEP_FILE_BYTES) throw new Error(`canary sweep: '${label}' exceeds the file bound`);
      const bytes = readFileSync(p);
      for (const needle of needles) {
        if (bytes.includes(needle.bytes)) hits.push({ where: label, canary: needle.canary, origin: 'content' });
      }
    }
  };
  for (const root of roots) walk(root, root);
  return hits;
}

export function sweepTextsForCanaries(
  texts: readonly Readonly<{ label: string; text: string }>[],
  canaries: readonly string[],
): CanaryHit[] {
  const hits: CanaryHit[] = [];
  for (const { label, text } of texts) {
    for (const canary of canaries) {
      if (text.includes(canary)) hits.push({ where: label, canary, origin: 'content' });
    }
  }
  return hits;
}

// Real `npm pack` into destDir; returns the tarball path. Requires the build
// output to exist (bin/roster.js) — the same hard requirement as
// test/security.test.ts:431; run `pnpm build` first.
export function packTarball(repoRoot: string, destDir: string): string {
  const result = spawnSync('npm', ['pack', '--pack-destination', destDir, '--silent'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(`npm pack failed:\n${result.stdout}\n${result.stderr}`);
  }
  const name = result.stdout.trim().split('\n').at(-1)!.trim();
  return join(destDir, name);
}

export function extractTarball(tarballPath: string, destDir: string): void {
  const result = spawnSync('tar', ['xzf', tarballPath, '-C', destDir], { encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0) throw new Error(`tar extraction failed:\n${result.stderr}`);
}

export function listRegularFiles(root: string): string[] {
  const acc: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) acc.push(p);
    }
  };
  walk(root);
  return acc;
}
