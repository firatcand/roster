# roster

`@firatcand/roster` — npm CLI that installs and scaffolds the agent-team pattern across Claude Code, Codex CLI, and Gemini.

## Docs (read on demand)
- `README.md`, `docs/HOWTO.md`, `docs/ARCHITECTURE.md`, `docs/cli-internals.md`, `docs/roadmap.md`
- `spec/SPEC.md` and `spec/CONTEXT.md` — product specification (`docs/adr/` is historical)
- `CRITICAL.md` — high-risk paths

## Stack & conventions
- TypeScript, ESM, strict mode (no CommonJS), Node `^22.18.0 || >=24.0.0`, built with `tsdown` → `bin/roster.js`.
- Lowercase kebab-case file names; hand-rolled argv parsing (no commander/yargs) to keep tarball small; delete removed code rather than leaving shims.
- npm tarball allowlist (`package.json#files`): `bin/`, `lib/`, `skills/`, `agents/`, `templates/`, `data/`, `README.md`, `LICENSE`. Never ship `.forge/`, `spec/`, or `plans/`.
- Adding an AI-tool target: update `src/lib/tools.ts` (`detectTools`, `installToTool`), `test/install.test.ts`, and `README.md`.
- Dogfooding: scaffold outside this repo with `roster init` (there is no in-repo workspace).

## Verify
- Full gate: `pnpm typecheck && pnpm build && pnpm test && pnpm test:scaffold-scripts && pnpm smoke`
- Check tarball size/contents: `npm pack --dry-run`
