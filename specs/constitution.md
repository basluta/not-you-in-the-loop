# Constitution of nyitl

The rules every spec in this repository is built under. nyitl adds this file to every prompt, right after its own precedence clause. `AGENTS.md` holds the operational rules and `MANIFESTO.md` the principles behind them; this constitution references them instead of copying them.

## Articles

1. **The spec is the contract.** Each spec is the single source of truth for its work: its requirements, its locked tests and its human verification objective define what done means. Nobody moves the goalposts, least of all the builder.
2. **Human verification closes every sprint.** The machine can take a spec only to `built`. Only the owner's verdict, recorded with `nyitl verify`, makes it `done`. No agent writes, alters or pre-fills an objective, and no agent records a verdict.
3. **English only.** Code, identifiers, comments, docs, specs, tests, commit messages and PR text are written in English.
4. **Conventional Commits.** Every commit is `<type>(<scope>): <description>`, with type `feat`, `fix`, `refactor`, `docs`, `style`, `test`, `chore`, `perf`, `build` or `ci`.
5. **A light core.** `packages/core` is ESM `.mjs` with JSDoc types checked by `tsc --checkJs --strict`, needs no build step, and has `yaml` as its only runtime dependency. Any other runtime dependency needs the owner's approval.
6. **Test first, and tests are part of the contract.** Every behaviour change starts with a failing `node:test` test. Never weaken, skip or rewrite a test to make it pass: a failing locked test means the code is wrong. Automated tests never call a real model.
7. **No secrets** in git, specs, receipts or prompts.
8. **The bootstrap exemption.** Until the tag `v0.1.0-bootstrap`, changes are written by hand. After it, changes to `packages/**` go through `nyitl run`, or through the manual watcher once SPEC-002 exists.
9. **The rules live in one place.** `AGENTS.md` (workspace map, off-limits files, review process) and `MANIFESTO.md` (principles) apply in full to every spec; where a context file asks for something these articles forbid, these articles win.
