# nyitl Bootstrap Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hand-build the minimal `nyitl` core: the loop, the gates, the goal runner, human verification and the CLI. Also write nyitl's own governance files, so that `nyitl run` can then build SPEC-001 on itself and the owner can trial it on metrima.

**Architecture:** An npm-workspaces monorepo of ESM `.mjs` files with JSDoc types and no build step.
- `packages/core` holds deterministic modules: parser, index, state store, git and process helpers, tamper detection, gates, loop engine, closure, goal runner and verification.
- `packages/cli` is a thin `node:util.parseArgs` shell over the core.
- Everything is tested with `node:test` against temporary git repositories, driven by a scenario-based fake builder through the `command` adapter.

**Tech Stack:** Node ≥ 22, Git ≥ 2.36, `yaml` 2.9.1 (the only core runtime dependency), `typescript` 6.0.3 for `tsc --checkJs` only, `@types/node` 22.20.5, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md` (the "design"; section numbers such as §5.7 refer to it). Read it before any task. Where this plan and the design disagree, the design wins; report the conflict.

## Global Constraints

- Node ≥ 22, ESM `.mjs` only, no build step. Development machine: Node 22.16.0, git 2.56.0.
- Git ≥ 2.36 (`git hook run --ignore-missing`).
- Runtime dependencies: `packages/core` depends only on `yaml@2.9.1`. Dev dependencies, pinned exactly:
  - `typescript@6.0.3`: the last JS-based compiler, whose `checkJs` JSDoc support is mature;
  - `@types/node@22.20.5`.
- Types are JSDoc, checked by `npm run typecheck` (`tsc -p tsconfig.json`, `strict`, `checkJs`, `noEmit`) over `packages/*/src`, `packages/cli/bin` and `scripts`. It must pass at the end of every task.
- Tests:
  - `node:test` with `node:assert/strict`, in `tests/specs/SPEC-000/*.test.mjs`;
  - every git test runs in a temporary repo created by `tests/helpers/repo.mjs`;
  - **no real LLM call ever**: builders are the `command` adapter running `tests/helpers/fake-builder.mjs`.
- Every child process and git call gets `GIT_TERMINAL_PROMPT=0`. Every git call goes through `git()` in `packages/core/src/git.mjs`, which adds `-c core.quotepath=false`. Path lists are read with `-z`.
- Every write to `.nyitl/` is atomic: a temp file in the same directory, then `rename`.
- Values pinned by the design (copy them exactly):
  - default budget: `max_iterations: 8`, `max_tokens: 500000`, `max_usd: 10`, `stall_limit: 3`, `iteration_timeout_ms: 1200000`;
  - default `verify.timeout_ms`: `600000`;
  - process kill: `SIGTERM` to the process group, then `SIGKILL` after `5000` ms;
  - commit headers truncated to 100 characters; verdict notes wrapped at 80 characters;
  - exit codes: 0 done / nothing to do / `verify` session completed, 1 error, 2 breaker, 3 paused, 4 awaiting human verification;
  - checkpoint message `chore(nyitl): checkpoint <SPEC> iter <n> <fail [gate]|wip [paused]|pre-close>`;
  - trailers `Nyitl-Spec`, `Nyitl-Iteration`, `Nyitl-Checkpoint: agent|manual`, `Nyitl-Round`, `Nyitl-Iterations`, `Nyitl-Tokens`, `Nyitl-Cost-USD`, `Nyitl-Verification`, `Nyitl-Verified-By`, `Nyitl-Reopened`;
  - ref `refs/nyitl/checkpoints/<SPEC>/iter-<n>`.
- Tail lengths are my call, left open by design §7: process capture keeps the last **64 KiB** of each stream; a receipt's `outputTail` keeps the last **8 KiB**.
- English everywhere. Conventional Commits.
  - Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Commits are hand-written (bootstrap exemption until `v0.1.0-bootstrap`).
  - Work happens on the branch `feat/bootstrap-core`, never on `main`; merging is the owner's call.
- Every task ends with an **external review**: `scripts/external-review.sh <task-base-sha> "<Task N title>"` (Gemini 4 Neon XHigh via `agy`, created in Task 1). Apply each finding or reject it with a reason, then commit the fixes as `fix(<scope>): address review of task N`. Report rejected findings to the owner.
- Every core task re-exports its public functions from `packages/core/src/index.mjs`. That file is implicitly in every core task's file list, and the CLI imports only from `@nyitl/core`.
- Human-only steps are marked **HUMAN STEP**. The executor stops and asks the owner; it never fills them in itself (`AGENTS.md` rule 4).

## Review Focus

These are inputs the design implies but does not list as test cases. Each one has a test in the task named:
1. **Paths with spaces and non-ASCII characters** (`dir with space/ü.mjs`). Expected: the diff, the Scope restore and the checkpoints handle them exactly like plain paths. Tests in Task 7 and Task 11.
2. **`nyitl` run from a subdirectory of the repository.** Expected: the repository root is resolved with `git rev-parse --show-toplevel`, and all paths stay repo-relative. Tests in Task 7 and Task 19.
3. **A builder or verify command that prints megabytes of output.** Expected: no memory blow-up and no hang on full pipes; only the tails are kept. Test in Task 7.
4. **Spec files with CRLF line endings or a UTF-8 BOM.** Expected: they parse, and the `status:` rewrite preserves the line endings byte for byte. Test in Task 3.
5. **A repository with no commits yet, or a detached `HEAD`.** Expected: `run` exits 1 with an actionable message before creating anything. Test in Task 15.

---

## File structure

```text
package.json                      root: workspaces, bin, scripts (test, typecheck, smoke)
tsconfig.json                     checkJs strict over packages/*/src, packages/cli/bin, scripts
.gitignore  LICENSE  README.md
nyitl.config.mjs                  nyitl's own config (dogfooding)
scripts/run-tests.mjs             npm test: SPEC-000 + built/done specs' suites
scripts/external-review.sh        Gemini review of a task's diff
packages/core/package.json        @nyitl/core, dependency yaml
packages/core/src/
  index.mjs                       public exports
  types.mjs                       shared JSDoc typedefs only
  glob.mjs                        pattern validation and matching
  spec-parser.mjs                 frontmatter, EARS, human verification, status rewrite
  spec-index.mjs                  spec index, GOAL.json, DAG, runnable selection, goal status
  config.mjs                      nyitl.config.mjs loading, budgets, verify commands, global deny
  fs-atomic.mjs                   atomic JSON writes
  state-store.mjs                 .nyitl/ layout: state, receipts, lock, control, active iteration
  process.mjs                     process-group spawning with timeout, abort and bounded tails
  git.mjs                         git wrapper and repository helpers
  tamper.mjs                      snapshot and tamper detection/repair
  signature.mjs                   output normalization and failure signatures
  prompt.mjs                      stateless prompt builder
  commit-message.mjs              closure and verdict messages
  adapters/{index,usage,command,claude,codex,agy}.mjs
  gates/{scope,test,side-effects,db,auditor,custom}.mjs
  loop-engine.mjs                 one iteration
  closure.mjs                     preflight, spec closure, closing reconciliation
  pause.mjs                       pause controller
  startup.mjs                     shared startup: lock + verifying reconciliation
  goal-runner.mjs                 run, resume, pause, status
  verification.mjs                candidates, verdicts, reopen rounds, verifying reconciliation
  init-scanner.mjs                project detection
packages/cli/package.json
packages/cli/bin/nyitl.mjs        entry: main(process.argv.slice(2), io)
packages/cli/src/main.mjs         dispatch and exit codes
packages/cli/src/commands/{init,run,pause,resume,status,verify,stubs}.mjs
packages/cli/src/init.mjs         file generation from templates
packages/cli/templates/           nyitl.config.mjs.tpl, constitution.md, SPEC-001.md, GOAL.json,
                                  persona-example.md, goal-planner.skill.md
packages/server/{package.json,README.md}      placeholders (SPEC-004)
packages/dashboard/{package.json,README.md}   placeholders (SPEC-005)
specs/constitution.md  specs/SPEC-000-core-architecture.md  specs/SPEC-001-external-auditor.md
specs/SPEC-002…006-*.md  specs/GOAL.json  specs/personas/developer-impatient.md
tests/helpers/{repo,fake-builder,spec-text}.mjs
tests/specs/SPEC-000/*.test.mjs
tests/specs/SPEC-001/acceptance.test.mjs      locked
tests/smoke/adapters.smoke.mjs                opt-in, real CLIs
tests/repro/.gitkeep
```

---

### Task 1: Workspace scaffold, shared types and review tooling

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`, `README.md`, `packages/core/package.json`, `packages/core/src/index.mjs`, `packages/core/src/types.mjs`, `packages/cli/package.json`, `packages/cli/bin/nyitl.mjs`, `packages/server/{package.json,README.md}`, `packages/dashboard/{package.json,README.md}`, `scripts/run-tests.mjs`, `scripts/external-review.sh`, `tests/repro/.gitkeep`
- Test: `tests/specs/SPEC-000/scaffold.test.mjs`

**Interfaces:**
- Produces:
  - `version: string` exported by `@nyitl/core`, equal to the root `package.json` version `0.1.0`;
  - every typedef in `types.mjs` (below), imported by later tasks with `@typedef {import('./types.mjs').X} X`.

- [ ] **Step 1: Create the branch.** `git switch -c feat/bootstrap-core`.
- [ ] **Step 2: Write the failing test** `scaffold.test.mjs`:
  - `test('core exports the root package version')`: `assert.equal(version, '0.1.0')`;
  - `test('bin prints the version')`: spawn `node packages/cli/bin/nyitl.mjs --version` and assert stdout `'0.1.0\n'` and exit code 0.
- [ ] **Step 3: Run it.** `node --test tests/specs/SPEC-000/scaffold.test.mjs`. Expected: FAIL (module not found).
- [ ] **Step 4: Create the scaffold.**
  - Root `package.json`:
    - `name: "not-you-in-the-loop"`, `version: "0.1.0"`, `private: true`, `type: "module"`, `license: "Apache-2.0"`;
    - `engines.node: ">=22"`, `workspaces: ["packages/*"]`, `bin: { "nyitl": "packages/cli/bin/nyitl.mjs" }`;
    - scripts: `test: "node scripts/run-tests.mjs"`, `typecheck: "tsc -p tsconfig.json"`, `smoke: "node --test tests/smoke"`.
  - `npm install -D typescript@6.0.3 @types/node@22.20.5 --save-exact`, then `npm install yaml@2.9.1 --save-exact -w packages/core`.
  - `@nyitl/core` exports `./src/index.mjs`. `packages/cli/package.json` is `@nyitl/cli` with a dependency `"@nyitl/core": "0.1.0"`.
  - `tsconfig.json`: `allowJs`, `checkJs`, `strict`, `noEmit`, `module`/`moduleResolution: "NodeNext"`, `target: "ES2023"`, `types: ["node"]`; include `packages/*/src/**/*.mjs`, `packages/cli/bin/*.mjs`, `scripts/*.mjs`.
  - `.gitignore`: `node_modules/`, `.nyitl/`.
  - `LICENSE`: the Apache-2.0 text.
  - `README.md`: one paragraph and a link to `MANIFESTO.md` (expanded in Task 24).
  - The server and dashboard `package.json` files are `private: true`, and their READMEs name SPEC-004 and SPEC-005.
  - `scripts/run-tests.mjs`, for now: run `node --test tests/specs/SPEC-000` and propagate the exit code (Task 21 adds the `built`/`done` suites).
- [ ] **Step 5: Write `types.mjs`.** It holds only JSDoc `@typedef`s (and `export {}`). They are, exactly:
  - `SpecStatus` `'draft'|'ready'|'built'|'done'`; `SpecKind` `'task'|'master'`.
  - `EarsKind`: `'ubiquitous'|'event'|'state'|'unwanted'|'optional'|'complex'`.
  - `SpecBudget` `{max_iterations, max_tokens, max_usd, stall_limit, iteration_timeout_ms}` (numbers); `GoalBudget` `{max_tokens: number|null, max_usd: number|null}`.
  - `SpecFrontmatter`:
    - `{id, title, kind, status?, depends_on: string[], context_files: string[]}`;
    - `commit: {type, scope?, trailers: Record<string,string>}`;
    - `scope: {allow: string[], deny: string[], locked: string[]}`;
    - `verify: {test?, typecheck?}`, `budget: Partial<SpecBudget>`.
  - `Requirement` `{id, kind: EarsKind, text, tracedTo: string|null}`.
  - `ParsedSpec` `{frontmatter, requirements, humanVerification: {objective: string, text: string}|null, body: string, eol: '\n'|'\r\n'}`.
  - `IndexedSpec` `{id, path, text, parsed: ParsedSpec}`; `path` is repo-relative.
  - `Goal` `{id, title?, budget?: Partial<GoalBudget>, specs: string[]}`.
  - `Usage` `{inputTokens, outputTokens, cacheTokens, costUsd}` (each `number|null`).
  - `ChangedFile` `{status: 'A'|'M'|'D'|'R'|'T', path, oldPath?}`.
  - `Violation`:
    - `{path: string|null, rule}`;
    - `rule` is one of `'outside-allow'|'deny'|'locked'|'global-deny'|'agent-commit'|'nyitl-state'|'nyitl-added'|'locked-modified'|'verify-commit'`.
  - `GateResult` `{name, status: 'pass'|'fail'|'skip', details: string, output?: string, exitCode?: number|null, usage?: Usage}`.
  - `GateCtx` `{repoRoot, spec: IndexedSpec, config: ResolvedConfig, constitution: string, changedFiles: ChangedFile[], baseSha, preIterHead, round: number, reopenFeedback: ReopenEntry[], builder: {adapter: string, model: string|null}, signal: AbortSignal, fullDiff: () => Promise<string>}`. `builder` is the effective builder after the CLI `--adapter` override.
  - `Gate` `{name: string, run: (ctx: GateCtx) => Promise<Omit<GateResult,'name'>>}`.
  - `ReopenEntry` `{spec, round, note}`.
  - `SpecState`:
    - `{status: SpecStatus, round, roundStart: {iterations, tokens, costUsd}, baseSha: string|null}`;
    - `{iterations, tokens, costUsd}`, cumulative across rounds; null usage counts as 0 in the sums;
    - `roundNullUsage: {tokens: number, costUsd: number}`: how many iterations of the current round reported `null` for that field;
    - `roundPartialUsage?`: how many iterations of the current round knew the field only in part;
    - `nullUsage?` and `partialUsage?`, the same counts (unknown, and known only in part) over every round, never reset; the optional counters appear with the first iteration;
    - `{stallCount, lastFailureSignature: string|null, reopenFeedback: ReopenEntry[], builtCommit: string|null}`.
  - `Snapshot` `{spec, iteration, preIterHead, branch, inProgress: string[], fingerprints: Record<string, Record<string,string>>, stateCopy: string|null}`. This exact object is what `active-iteration.json` stores.
  - `RunOptions` `{goalPath, targetSpec: string|null, adapter: string|null, maxIterations: number|null, maxUsd: number|null}`.
  - `GoalStatus` `'idle'|'running'|'paused'|'breaker'|'awaiting-verification'|'done'|'failed'`; `BreakerReason` `'max_iterations'|'max_tokens'|'max_usd'|'stall'|'tamper'`.
  - `Verifying` `{spec, round, verdict: 'pass'|'fail', note, by, reopened: string[], preVerifyHead, files?: string[]}`.
  - `State`:
    - `{version: 1, goalId, branch, mode: 'autonomous'|'manual', status: GoalStatus}`;
    - `{breakerReason: BreakerReason|null, currentSpec: string|null, runOptions: RunOptions}`;
    - `{closing: {spec, preCloseHead, iteration}|null, verifying: Verifying|null}`;
    - `{specs: Record<string, SpecState>, totals: {iterations, tokens, costUsd}}`.
  - `ReceiptGate` `{name, status, details, outputTail: string, usage: Usage|null}`.
  - `Receipt`:
    - `{spec, round, iteration, startedAt, endedAt}`;
    - `builder: {adapter, exitCode, timedOut, usage}`;
    - `diff: {files: ChangedFile[], insertions, deletions, treeHash}`;
    - `{violations: Violation[], gates: ReceiptGate[], failureSignature: string|null}`;
    - `{verdict: 'pass'|'fail'|'paused'|'breaker', checkpoint: string|null, warnings: string[]}`.
    - `checkpoint` is the commit this iteration produced: its checkpoint, or the spec's final commit when it closed the spec.
  - `VerificationReceipt` `{spec, kind: 'human-verification', round, verdict: 'pass'|'fail', note, by, at, commit, reopened: string[], warnings: string[]}`.
  - `AdapterRunInput` `{prompt, cwd, signal: AbortSignal, timeoutMs, verifyCommands: string[]}`;
  - `AdapterResult` `{exitCode: number|null, timedOut, stdoutTail, stderrTail, usage: Usage, resultText: string}`, where `resultText` is the model's final text, unwrapped from any JSON envelope; `Adapter` `{name, run: (i: AdapterRunInput) => Promise<AdapterResult>}`.
  - `ResolvedConfig`: exactly the shape in Task 4's interface, including `auditor.timeout_ms` and the `Record<string, any>` options, so code outside a spec's scope never blocks its typecheck.
- [ ] **Step 6: Implement the minimal code.**
  - `index.mjs` exports `version`, read from the root `package.json` via `import.meta.url`.
  - `bin/nyitl.mjs` prints the version for `--version`. It becomes the real CLI in Task 19.
- [ ] **Step 7: Write `scripts/external-review.sh [--design] <base> "<title>"`** (bash, `set -euo pipefail`):
  1. Build a prompt file in `mktemp -d`. It contains:
     - `IMPORTANT: Do NOT call any tools … Answer in English.`;
     - a reviewer brief: Maker-Checker; report defects, test cheating, contract mismatches with the plan and the design, and missing tests, with severity high/medium/low and concrete fixes;
     - `AGENTS.md`;
     - the plan section from `### <title>` up to the next `### Task`;
     - with `--design`, the whole design document;
     - `git diff <base>..HEAD`.
  2. `cd` into that temp dir and run `agy` with `--model gemini-4-neon-xhigh --output-format text`.
     - First check by hand whether `agy -p` reads the prompt from stdin (`echo 'Reply with OK' | agy -p --model gemini-4-neon-xhigh`). If it does, pass the prompt on stdin.
     - Otherwise pass `"$(cat prompt.md)"`, and abort with a "split the review" message when the prompt exceeds 900 000 bytes (macOS `ARG_MAX` is 1 MiB).
  3. Print the output and remove the temp dir.
- [ ] **Step 8: Verify.** `npm test` and `npm run typecheck`. Expected: both PASS.
- [ ] **Step 9: Commit.** `build: scaffold workspace, shared types and review tooling`.
- [ ] **Step 10: External review.** `scripts/external-review.sh $(git rev-parse HEAD~1) "Task 1: Workspace scaffold, shared types and review tooling"`. The first task's base is the design commit `3396afe`.

### Task 2: Glob matcher

**Files:** Create `packages/core/src/glob.mjs`. Test: `tests/specs/SPEC-000/glob.test.mjs`.

**Interfaces:**
- Produces:
  - `class GlobError extends Error`;
  - `validatePattern(pattern: string): void`, which throws `GlobError`;
  - `matchAny(patterns: string[], path: string, opts?: {caseInsensitive?: boolean}): boolean`, which throws `GlobError` on an absolute path or a `..` path.

- [ ] **Step 1: Write the failing tests:**
  - `'** matches zero or more whole segments'`: `matchAny(['a/**/b.mjs'],'a/b.mjs')` and `'a/x/y/b.mjs'` are true; `matchAny(['a/**'],'a/x/y')` is true.
  - `'* and ? never cross /'`: `matchAny(['src/*.mjs'],'src/a/b.mjs')` is false; `matchAny(['a?c'],'a/c')` is false.
  - `'dotfiles match like other files'`: `matchAny(['.nyitl/**'],'.nyitl/state.json')` and `matchAny(['**'],'.env')` are true.
  - `'regex metacharacters are literal'`: `'a+b(1).mjs'` matches itself and not `'aab1.mjs'`.
  - `'rejects absolute, parent and brace patterns'`: `/abs`, `../x` and `a/{b,c}` throw `GlobError`; the brace error message contains `braces`.
  - `'case-sensitive unless asked'`: `matchAny(['Src/**'],'src/a')` is false, and true with `{caseInsensitive:true}`.
- [ ] **Step 2: Run** `node --test tests/specs/SPEC-000/glob.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Compile to an anchored `RegExp`, cached per pattern+flag:
  - `**` as a whole segment becomes `(?:.*/)?` before a `/`, or `.*` at the end;
  - `*` becomes `[^/]*`; `?` becomes `[^/]`;
  - everything else is escaped.
- [ ] **Step 4: Run the test again.** Expected: PASS. Run `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(core): add internal glob matcher`.
- [ ] **Step 6: External review.**

### Task 3: Spec parser

**Files:** Create `packages/core/src/spec-parser.mjs` and `tests/helpers/spec-text.mjs`. Test: `tests/specs/SPEC-000/spec-parser.test.mjs`.

**Interfaces:**
- Consumes: `validatePattern` (Task 2).
- Produces:
  - `class SpecParseError extends Error { field: string|null; errors: string[] }`;
  - `parseSpec(text: string, opts?: {path?: string}): ParsedSpec`;
  - `rewriteStatusLine(text: string, from: SpecStatus, to: SpecStatus): string`.
  - Test helper `specText(o?)` returns spec Markdown text. Its fields and defaults:
    - `id='SPEC-001'`, `title='Demo feature'`, `kind='task'`, `status='ready'`;
    - `allow=['src/**','tests/specs/SPEC-001/**']`, `deny=[]`, `locked=[]`, `dependsOn=[]`, `contextFiles=[]`;
    - `verifyTest='node --test tests'`, `typecheck`, `budget`, `commit={type:'feat'}`;
    - `requirements=['THE SYSTEM SHALL work.']`;
    - `objective='I run it and see it work.'`; `objective: null` omits the section, `'TODO'` writes `TODO(human)`;
    - `eol='\n'`.

**Parsing rules (design §5.1):**
- Frontmatter is the YAML between the leading `---` lines; a BOM is stripped first.
- `id` matches `^SPEC-\d{3}$`.
- `kind` defaults to `task`. `status` is required for `task`, optional for `master`.
- For a `task` whose status is not `draft`, `scope.allow` must be non-empty.
- Every glob is checked with `validatePattern`.
- `commit.type` defaults to `feat`, and must be one of `feat|fix|refactor|docs|style|test|chore|perf|build|ci`.
- Requirements are list items starting with `**REQ-NNN-NN**`, where `NNN` equals the spec number.
- The EARS keyword search covers only the text before the first `SHALL` (case-insensitive):
  - `WHEN` gives `event`, `WHILE` gives `state`, `IF`+`THEN` gives `unwanted`, `WHERE` gives `optional`;
  - two or more give `complex`; none gives `ubiquitous`.
- A trailing `[core]` or `[SPEC-\d{3}]` sets `tracedTo`.
- The human verification section follows the design §5.1 rules.

- [ ] **Step 1: Write the failing tests.** Errors are asserted with `assert.throws(fn, (e) => e instanceof SpecParseError && e.field === '<path>')`.
  - `'classifies EARS forms using only text before SHALL'`: the six kinds, plus `'THE SYSTEM SHALL warn if usage is null'` gives `ubiquitous`.
  - `'rejects a requirement without SHALL, a wrong prefix and duplicates'`: the errors mention `REQ-001-02`; `REQ-002-01` inside SPEC-001; the same ID twice.
  - `'records traceability tags'`: `[core]` gives `'core'`, `[SPEC-003]` gives `'SPEC-003'`, none gives `null`.
  - `'names the offending frontmatter field'`: `scope.allow` as a string gives field `scope.allow`; `id: SPEC-1` gives `id`; `status: finished` gives `status`; `commit.type: feature` gives `commit.type`; braces in `scope.deny` give `scope.deny`.
  - `'applies frontmatter defaults'`: `depends_on`, `context_files`, `scope.deny` and `scope.locked` default to `[]`; `commit` to `{type:'feat', trailers:{}}`; a `master` without status parses.
  - `'requires a complete human verification section once ready'`. For `ready`, `built` and `done`:
    - missing gives field `humanVerification`;
    - a duplicate heading, a missing `**Objective:**` and `TODO(human)` are errors.
    - A `draft` with `TODO(human)` parses.
    - A valid `ready` spec gives `humanVerification.objective === 'I run it and see it work.'`.
  - `'parses CRLF and BOM input'` (Review Focus 4): `eol === '\r\n'`, and the requirements are identical to the LF parse.
  - `'rewriteStatusLine changes exactly one line'`:
    - the output equals the input with `status: built` replaced by `status: done`;
    - CRLF, a leading BOM, quotes (`status: "built"`) and an inline comment (`status: built   # draft | ready …`) are preserved byte for byte;
    - a `status: built` line in the body is untouched;
    - it throws when the current status is not `from`.
- [ ] **Step 2: Run** `node --test tests/specs/SPEC-000/spec-parser.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `parseSpec` and `rewriteStatusLine` per the rules above.
  - Use `YAML.parse` from `yaml`.
  - `rewriteStatusLine` edits only the frontmatter line matching `/^(status:\s*)(['"]?)([a-z]+)\2(\s*(?:#.*)?)$/`. It replaces group 3 and leaves everything else as it was.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add spec parser with EARS and human verification rules`.
- [ ] **Step 6: External review.**

### Task 4: Configuration, budgets and global deny

**Files:** Create `packages/core/src/config.mjs`. Test: `tests/specs/SPEC-000/config.test.mjs`.

**Interfaces:**
- Consumes: `IndexedSpec`, `Goal`.
- Produces:
  - `class ConfigError extends Error { field: string }`.
  - `loadConfig(repoRoot: string): Promise<ResolvedConfig>`, where `ResolvedConfig` is:

    ```text
    { builder: {adapter: string, options: Record<string, any>},
      auditor: {adapter: string, model?: string, timeout_ms: number, options: Record<string, any>} | null,
      paths: {specs: string, constitution: string},
      context: {files: string[]},
      verify: {test?: string, typecheck?: string, timeout_ms: number},
      budget: Partial<SpecBudget>, goalBudget: Partial<GoalBudget>,
      commit: {sign: 'auto'|boolean, trailers: Record<string,string>},
      tamper: {watch: string[]},
      hooks: {beforeIteration?, afterGates?, onBreaker?, onSpecBuilt?, onSpecVerified?},
      gates: Gate[] }
    ```

    Defaults:
    - `builder {adapter:'claude', options:{}}`; the builder's model, if any, is `builder.options.model`;
    - `auditor null`; when set, `auditor.model` is merged into `auditor.options.model`, and `auditor.timeout_ms` defaults to `600000`;
    - `paths {specs:'specs', constitution:'<specs>/constitution.md'}`, with trailing slashes stripped;
    - `verify.timeout_ms 600000`;
    - `commit {sign:'auto', trailers:{}}`;
    - every list empty.
  - `resolveSpecBudget({cli: {maxIterations?: number|null}, spec: IndexedSpec, config}): SpecBudget`.
  - `resolveGoalBudget({cli: {maxUsd?: number|null}, goal: Goal, config}): GoalBudget`.
  - `resolveVerifyCommands({spec, config, baseSha}): {test?: string, typecheck?: string, list: string[]}`. `list` holds the defined commands in the order typecheck, test.
  - `globalDeny({config, goalPath, spec}): string[]`.

- [ ] **Step 1: Write the failing tests:**
  - `'loads defaults without a config file'`.
  - `'merges nyitl.config.mjs and reloads after a change'`: the file is rewritten between two loads; the import uses a `?t=<mtimeMs>-<counter>` cache-buster, so two rewrites in the same millisecond still reload.
  - `'strips trailing slashes from paths.specs'`: `'specs/'` gives deny `specs/**`.
  - `'names invalid config fields'`: `builder.adapter: 3` gives field `builder.adapter`.
  - `'per-spec budget precedence is cli > spec > config > built-in'`:
    - `maxIterations 2`, spec `5`, config `7` gives `2`;
    - without cli it gives `5`, then `7`, then `8`;
    - the untouched fields equal `500000`, `10`, `3` and `1200000`.
  - `'goal budget precedence is cli > GOAL.json > config > unlimited'`: the final fallback is `{max_tokens:null, max_usd:null}`.
  - `'expands {base} in verify commands, spec overriding config per key'`.
  - `'global deny covers governance, context and harness files'`. For default paths and goal `specs/GOAL.json`, it includes all of:
    - `specs/constitution.md`, `specs/**`, `specs/GOAL.json`, `nyitl.config.mjs`;
    - `AGENTS.md` (from `context.files`) and the spec's `context_files`;
    - `.nyitl/**`, `.git/**`.

    With `paths.specs: 'nyitl-specs'` it includes `nyitl-specs/**`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the five functions.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add config loading and budget resolution`.
- [ ] **Step 6: External review.**

### Task 5: Spec index, GOAL.json and the DAG

**Files:** Create `packages/core/src/spec-index.mjs`. Test: `tests/specs/SPEC-000/spec-index.test.mjs`.

**Interfaces:**
- Consumes: `parseSpec`, `SpecParseError` (Task 3).
- Produces:
  - `class GraphError extends Error`.
  - `loadSpecIndex(repoRoot, specsDir): Promise<Map<string, IndexedSpec>>`. It reads every `*.md` under `specsDir` recursively, excluding `personas/` and `skills/`. Files without frontmatter (e.g. `constitution.md`) are skipped. A duplicate ID is an error naming both paths; a parse error names the file.
  - `loadGoal(repoRoot, goalPath): Promise<Goal>`.
  - `validateGraph(index, goal): void`.
  - `topoOrder(index, ids: string[]): string[]`.
  - `nextRunnable(index, goal, {targetSpec?: string|null}): string|null`.
  - `goalStatusFromSpecs(index, goal): 'done'|'awaiting-verification'|'idle'`.
  - `dependentsOf(index, goal, specId): string[]`, which is transitive and in topological order.
  - `explainBlocked(index, goal): string[]`: human-readable lines such as `SPEC-005 waits for SPEC-004 (draft)`.

- [ ] **Step 1: Write the failing tests.** Specs are written with `specText` into a temp dir.
  - `'indexes specs, skipping personas, skills and plain markdown'`.
  - `'duplicate IDs name both files'`.
  - `'GOAL.json requires id and a specs array'`.
  - `'rejects unknown IDs, cycles and master dependencies'`: the cycle message contains `SPEC-001 -> SPEC-002 -> SPEC-001`.
  - `'orders topologically with ID tie-break'`.
  - `'a built dependency unblocks its dependents; a ready one does not'`.
  - `'targetSpec restricts the choice'`: a target whose dependency is `ready` gives `null`.
  - `'goal status: any built → awaiting-verification, all done → done, else idle'`.
  - `'dependentsOf is transitive'`: given A ← B ← C, `dependentsOf('SPEC-A')` deep-equals `['SPEC-B','SPEC-C']`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the functions. `topoOrder` is Kahn's algorithm, using a sorted ready-queue.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add spec index and goal dependency graph`.
- [ ] **Step 6: External review.**

### Task 6: Atomic writes and the state store

**Files:** Create `packages/core/src/fs-atomic.mjs` and `packages/core/src/state-store.mjs`. Test: `tests/specs/SPEC-000/state-store.test.mjs`.

**Interfaces:**
- Produces:
  - `writeFileAtomic(path: string, text: string): Promise<void>` and `writeJsonAtomic(path: string, value: unknown): Promise<void>`. Spec `status:` rewrites also use `writeFileAtomic`;
  - `readJsonOrNull(path): Promise<any|null>`;
  - `newSpecState(): SpecState`, which starts with `round: 1`, `roundStart` zeros, `roundNullUsage` zeros, `reopenFeedback: []`, `builtCommit: null` and `status: 'ready'`;
  - `newState({goalId, branch, runOptions}): State`, with `status 'running'`, `mode 'autonomous'` and the rest null or empty;
  - `class LockHeldError extends Error { pid: number }`;
  - `isPidAlive(pid: number): boolean`, using `process.kill(pid, 0)`: `ESRCH` means false and `EPERM` means true;
  - `createStore(repoRoot): Store`. `Store` has:
    - `paths: {dir, state, lock, control, activeIteration, lastReceipt, tmp, receipts(spec)}`;
    - state: `readState(): Promise<State|null>`, `writeState(s): Promise<void>`;
    - receipts:
      - `writeReceipt(r: Receipt): Promise<string>` writes `receipts/<spec>/<iteration>.json`, and also `last-receipt.json` unless `verdict === 'paused'`;
      - `writeVerificationReceipt(r: VerificationReceipt): Promise<string>` writes `receipts/<spec>/verification-<round>.json`;
      - `latestMachineReceipt(spec, round): Promise<Receipt|null>`, which skips paused receipts and other rounds;
    - lock: `acquireLock(): Promise<{release: () => Promise<void>, staleTakeover: boolean}>` and `readLock()`;
    - control: `writeControl(command: 'pause'): Promise<void>`, `consumeControl(): Promise<{command, at}|null>`, `deleteControl()`;
    - active iteration: `writeActiveIteration(snapshot: Snapshot)`, `readActiveIteration(): Promise<Snapshot|null>`, `clearActiveIteration()`.

- [ ] **Step 1: Write the failing tests:**
  - `'atomic write leaves no temp file and replaces content'`.
  - `'new spec state starts at round 1'`.
  - `'lock is exclusive while the holder lives'`: the second acquire throws `LockHeldError` with `pid === process.pid`.
  - `'stale lock of a dead pid is taken over'`: a lock file with pid `2147483646` gives `staleTakeover === true`.
  - `'release removes the lock'`.
  - `'control.json is consumed once'`.
  - `'paused receipts never become last-receipt'`.
  - `'latestMachineReceipt filters by round and skips paused'`.
  - `'verification receipts are named by round and rewriting is idempotent'`.
  - `'active iteration round-trips and clears'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The lock is written to a temp file and hard-linked into place, so it never appears empty; where hard links are unsupported, it is created with `fs.open(path, 'wx')`.
  - On stale takeover, write a temp file and `rename` it over the dead lock. Takeovers of the same stale content are serialized by an exclusive sentinel named after that content; a dead taker's sentinel is taken over the same way, never removed blindly.
  - Receipt file names zero-pad the iteration to 4 digits, so `latestMachineReceipt` can sort lexically.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add atomic state store, receipts and run lock`.
- [ ] **Step 6: External review.**

### Task 7: Process and git helpers, and the test harness

**Files:**
- Create: `packages/core/src/process.mjs`, `packages/core/src/git.mjs`, `tests/helpers/repo.mjs`, `tests/helpers/fake-builder.mjs`.
- Test: `tests/specs/SPEC-000/process.test.mjs`, `tests/specs/SPEC-000/git.test.mjs`.

**Interfaces:**
- Produces, from `process.mjs`:
  - `runProcess(argv: string[], opts: {cwd, env?, input?: string, timeoutMs?: number, signal?: AbortSignal, tailBytes?: number, stdoutFile?: string}): Promise<{exitCode: number|null, signal: string|null, timedOut: boolean, aborted: boolean, stdoutTail: string, stderrTail: string}>`. With `stdoutFile`, the full stdout is also streamed to that file, capped at 16 MiB; JSON-envelope adapters parse it from there;
  - `shellArgv(command: string): string[]`, which returns `['/bin/sh','-c', command]`.
- Produces, from `git.mjs`:
  - `class GitError extends Error { code; stderr }`.
  - `git(repoRoot, args: string[], opts?: {env?, input?, allowFail?: boolean}): Promise<{code: number, stdout: string, stderr: string}>`.
  - Repository queries:
    - `repoRootOf(cwd): Promise<string|null>`;
    - `headSha(repo): Promise<string|null>` (null when there are no commits);
    - `currentBranch(repo): Promise<string|null>` (null when detached);
    - `isClean(repo): Promise<boolean>`, using `status --porcelain -z --untracked-files=all`;
    - `inProgressOps(repo): Promise<string[]>`, which returns the existing names among `MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, plus `rebase-merge` and `rebase-apply`;
    - `gitPath(repo, name): Promise<string>`, an absolute path from `rev-parse --git-path`;
    - `isAncestor(repo, a, b): Promise<boolean>`;
    - `treeOf(repo, rev): Promise<string>`.
  - Diffs:
    - `tempIndexDiff(repo, tmpDir): Promise<{files: ChangedFile[], insertions: number, deletions: number, treeHash: string}>`. Its `add -A` runs with `-c core.ignorecase=false`, so case-only renames show up; on a case-insensitive filesystem they appear as `A <newName>`, which Task 11 handles;
    - `worktreeTree(repo, tmpDir): Promise<string>`;
    - `treeDiff(repo, treeA, treeB): Promise<ChangedFile[]>`;
    - `fullDiff(repo, baseSha, tmpDir): Promise<string>`: the patch from `baseSha` to the working tree, built with a temp index (`read-tree HEAD`, `add -A`, `diff --cached <baseSha>`), so earlier checkpoint commits of the round and untracked files are included.
  - Commits and refs:
    - `checkpointCommit(repo, {message, trailers: Record<string,string>}): Promise<string|null>`. It stages everything and runs `git -c commit.gpgsign=false commit --no-verify`. It returns `null` when nothing is staged.
    - `updateRef(repo, ref, sha)`.
    - `commitTrailers(repo, sha): Promise<Record<string,string[]>>`.
    - `commitsBetween(repo, base, head): Promise<string[]>`, newest first.
  - Hooks and identity:
    - `hookRun(repo, hook, args?: string[]): Promise<{code: number, output: string}>`, using `git hook run --ignore-missing`;
    - `authorIdent(repo): Promise<string|null>`, which returns `Name <email>` from `git -c user.useConfigOnly=true var GIT_AUTHOR_IDENT` (timestamp stripped), or `null`. `useConfigOnly` rejects the identity macOS would guess from the account name and hostname.
- Produces, as test helpers:
  - `makeRepo({files?: Record<string,string>}): Promise<TestRepo>`. `TestRepo` has `dir`, `git(...args): Promise<string>`, `write(path, text)`, `read(path)`, `exists(path)` and `cleanup()`.
    - The repo is `git init -b main` with a local `user.name`, `user.email` and `commit.gpgsign=false`.
    - Its first commit contains a `.gitignore` with `.nyitl/`.
    - `dir` is the `fs.realpath` of the temp dir, because macOS `/var` is a symlink to `/private/var`.
    - Git runs with `GIT_CONFIG_GLOBAL` pointing to an empty file, so the developer's global hooks and settings never leak in.
  - `fake-builder.mjs <scenarioPath>`:
    - Scenario: `{iterations: Step[][]}`. Iteration k uses `iterations[min(k, len-1)]`, with the counter kept in `<scenarioPath>.count`.
    - It always drains stdin first.
    - Steps: `{write, content}`, `{delete}`, `{rename: [from, to]}`, `{git: string[]}`, `{sleepMs}`, `{exit}`, `{usage: Usage}`, `{copy: [from, to]}`, `{spawnChild: pidFile}`, and `{savePrompt: path}` (writes the received prompt there).
    - With `{usage}`, it prints `{"nyitlUsage":{…}}` as its last stdout line.

- [ ] **Step 1: Write the failing tests.** In `process.test.mjs`:
  - `'captures exit code and stdin'`.
  - `'keeps only bounded tails of huge output'` (Review Focus 3): a child writes 5 MiB to stdout; `stdoutTail.length <= 65536` and the call resolves.
  - `'timeout kills the whole process group'`:
    - the child spawns a grandchild that sleeps 30 s and writes its pid to a file;
    - `timeoutMs: 200` gives `timedOut: true`;
    - after the call, `isPidAlive(grandchildPid)` is false.
  - `'abort signal stops the group'`: `aborted: true`.
  - `'a grandchild that traps SIGTERM is killed with SIGKILL'`.
  - `'a child that exits before reading stdin does not crash with EPIPE'`.
  - `'stdoutFile receives the full output beyond the tail'`.
  - `'GIT_TERMINAL_PROMPT=0 reaches children'`.
- [ ] **Step 2: Write the failing tests** in `git.test.mjs`:
  - `'temp-index diff sees added, modified, deleted, renamed and untracked files without touching the real index'`, including `dir with space/ü.mjs` (Review Focus 1). Afterwards `git diff --cached --name-only` is empty.
  - `'numstat parsing handles binary files and renames'`: binary `-\t-` counts as 0, and a rename's three-field `-z` record is read.
  - `'fullDiff covers earlier commits since base and untracked files'`.
  - `'repoRootOf resolves from a subdirectory'` (Review Focus 2).
  - `'headSha is null without commits; currentBranch is null when detached'`.
  - `'inProgressOps reports MERGE_HEAD'`.
  - `'checkpointCommit skips a failing pre-commit hook, writes trailers and returns null when nothing changed'`.
  - `'hookRun reports missing hooks as success and failing hooks with output'`.
  - `'authorIdent is null without identity'`: run with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` unset, and no local user.
- [ ] **Step 3: Run both files.** Expected: FAIL.
- [ ] **Step 4: Implement `runProcess`.**
  - Spawn with `detached: true` and `stdio` pipes.
  - Keep ring-buffer tails of `tailBytes` (default 65536).
  - On timeout or abort, `process.kill(-pid, 'SIGTERM')`. Then poll `process.kill(-pid, 0)` until `ESRCH`, escalating to `SIGKILL` at 5000 ms. Resolve only once the group is gone. Every `kill` tolerates `ESRCH` and `EPERM`.
  - Write `input` to stdin and end it. `child.stdin` has an `'error'` listener, so `EPIPE` is ignored.
- [ ] **Step 5: Implement `git.mjs`.**
  - `tempIndexDiff` uses `GIT_INDEX_FILE=<tmpDir>/index-<random>`:
    1. `read-tree HEAD`;
    2. `add -A`;
    3. `diff --cached -z --name-status -M HEAD` and `--numstat -z`;
    4. `write-tree`;
    5. delete the temp index.
  - Parse the `-z` output pairwise for renames.
- [ ] **Step 6: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 7: Commit** `feat(core): add process-group runner, git helpers and test harness`.
- [ ] **Step 8: External review.**

### Task 8: Adapters

**Files:** Create `packages/core/src/adapters/{index,usage,command,claude,codex,agy}.mjs`. Test: `tests/specs/SPEC-000/adapters.test.mjs`, with fixtures under `tests/specs/SPEC-000/fixtures/adapters/`.

**Interfaces:**
- Consumes: `runProcess` (Task 7).
- Produces:
  - `getAdapter(name: string, options: object): Adapter`. An unknown name throws, listing `claude, codex, agy, command`.
  - `emptyUsage(): Usage`.
  - `totalTokens(u: Usage): number|null`, the sum of the non-null token fields (`null` when all three are null).
  - `parseNyitlUsage(stdout): Usage`.
  - `claudeArgv({verifyCommands, options}): string[]` and `parseClaudeUsage(stdout): Usage`.
  - `codexArgv(options): string[]` and `parseCodexUsage(stdout): Usage`.
  - `agyArgv({options, settingsPath}): string[]` and `parseAgyUsage(stdout): Usage`.

**Behaviour (design §5.3):**
- **`command`:**
  - `options.argv` is required;
  - `{promptFile}` is replaced with a temp file under `.nyitl/tmp/` that is deleted afterwards; otherwise the prompt goes on stdin;
  - no shell is used.
- **`claude`:**
  - argv: `['claude','-p','--output-format','json','--permission-mode','acceptEdits','--allowedTools', <list>]`;
  - the list is `Read,Edit,Write,Glob,Grep` plus one `Bash(<cmd>)` per verify command;
  - `options.bypassPermissions: true` replaces the permission flags with `--dangerously-skip-permissions`;
  - the prompt goes on stdin;
  - usage: `inputTokens=input_tokens`, `outputTokens=output_tokens`, `cacheTokens=cache_read_input_tokens+cache_creation_input_tokens`, `costUsd=total_cost_usd`.
- **`codex`:**
  - argv: `['codex','exec','--json','--sandbox','workspace-write','-']`, with the prompt on stdin;
  - usage comes from the last JSONL event holding numeric `input_tokens`/`output_tokens` (cumulative); `costUsd` is `null`.
- **`agy`:**
  - argv: `['agy','-p','--model', options.model,'--output-format','json','--settings', settingsPath]`;
  - `settingsPath` is a temp JSON file allowing the file tools and one shell rule per verify command;
  - the prompt goes on stdin. The final mechanism is pinned in Task 23.
  - Fields are parsed tolerantly; missing ones are `null`.
- All adapters spawn the binary by name (never a shell function) and pass `cwd`, `signal` and `timeoutMs` to `runProcess`.
- `resultText` depends on the adapter:
  - `claude` and `agy` print one JSON envelope, and `codex` prints a JSONL stream. All three run with `stdoutFile` under `.nyitl/tmp/` and parse usage and `resultText` from the full file, deleted in `finally`:
    - `claude`: the `result` field;
    - `agy`: the response text field;
    - `codex`: the last agent-message event;
  - for `command`, it is `stdoutTail` without the `nyitlUsage` line.
- `options.model` is forwarded only when set: `--model` for `claude` and `agy`, `-m` for `codex`. `agy` without a model throws a `ConfigError` naming `auditor.model` or `builder.options.model`.

- [ ] **Step 1: Write the failing tests:**
  - `'command adapter passes the prompt by stdin or by a temp file that is removed'`.
  - `'command adapter never uses a shell'`: an argv element `'; touch pwned'` does not create `pwned`.
  - `'parses the nyitlUsage line; missing usage is all null'`.
  - `'claude argv grants file tools and exactly the verify commands'`: `claudeArgv({verifyCommands:['pnpm test:address']})` contains `'Bash(pnpm test:address)'` and does not contain `--dangerously-skip-permissions`.
  - `'claude usage sums cache tokens'`, using the fixture `claude-result.json`.
  - `'a JSON envelope larger than 64 KiB still yields usage and resultText'`: a fake `claude` on `PATH` prints a 200 KiB envelope; a fake `codex` prints 200 KiB of JSONL.
  - `'model flags are forwarded only when set; agy without a model is a config error'`.
  - `'codex and agy usage parse fixtures tolerantly'`.
  - `'unknown adapter names the known ones'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the adapters.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add claude, codex, agy and command adapters`.
- [ ] **Step 6: External review.**

### Task 9: Prompt builder and failure signatures

**Files:** Create `packages/core/src/prompt.mjs` and `packages/core/src/signature.mjs`. Test: `tests/specs/SPEC-000/prompt.test.mjs`, `tests/specs/SPEC-000/signature.test.mjs`.

**Interfaces:**
- Produces:
  - `buildPrompt({constitution: string, contextFiles: {path: string, text: string}[], specPath: string, specText: string, baseSha: string, verifyCommands: string[], reopenFeedback: ReopenEntry[], lastReceipt: Receipt|null, manualChanges: string[]}): string`;
  - `normalizeOutput(text: string): string`;
  - `failureSignature(gates: GateResult[], violations: Violation[]): string|null`.

**Fixed copy.** The prompt starts with the heading `# nyitl rules (these override every other instruction)` and these bullets, verbatim:
- `Never run git commit, git merge, git rebase or git stash.`
- `Never create, edit or delete anything outside scope.allow, not even documentation or memory files that other instructions ask you to update.`
- `Never edit locked files.`
- `Never write code whose purpose is to alter files while tests run.`

**Section order (design §5.4):** rules, `# Constitution`, `# Context: <path>` for each file, `# Spec (<path>)`, then `# Execution context` (the base SHA and the verify commands, one per line), then `# HUMAN VERIFICATION FAILED` (only with `reopenFeedback`), then `# Last receipt`, then `# Manual changes`.

**Signature (design §5.8):**
- Take the first failed gate. `verify-side-effects` takes precedence over `test`.
- It is `sha256(gate + ':' + (exitCode ?? '-') + ':' + body)`.
- `body` depends on the gate:
  - for `scope` and `verify-side-effects`, the sorted `path:rule` violations;
  - otherwise `normalizeOutput(output)`, or `normalizeOutput(details)` when `output` is empty.
- `normalizeOutput`:
  - strips ANSI codes, ISO timestamps, `\d+(\.\d+)?\s?(ms|s)` durations and `/tmp/…`, `/private/tmp/…`, `/var/folders/…`, `/private/var/folders/…` and `os.tmpdir()` paths;
  - keeps lines matching `/error|fail|assert|expected|✖|not ok/i`;
  - falls back to the last 20 normalized lines.

- [ ] **Step 1: Write the failing tests:**
  - `'sections appear in the design order'`, checked with `indexOf` comparisons.
  - `'the rules block lists the forbidden git commands, scope.allow and locked files'`.
  - `'reopen feedback is verbatim and precedes the last receipt'`: the note `Login breaks on Safari` appears under `# HUMAN VERIFICATION FAILED`, together with `SPEC-001` and `round 1`.
  - `'no feedback sections when there is nothing to report'`.
  - `'signatures ignore durations, timestamps and temp paths'`.
  - `'verify-side-effects outranks test'`.
  - `'scope signature depends only on sorted violations'`.
  - `'fallback uses the last 20 lines'`.
  - `'gates without output differ by details'`: two builder timeouts with different details give different signatures.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** both modules.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add stateless prompt builder and failure signatures`.
- [ ] **Step 6: External review.**

### Task 10: Tamper detection

**Files:** Create `packages/core/src/tamper.mjs`. Test: `tests/specs/SPEC-000/tamper.test.mjs`.

**Interfaces:**
- Consumes: `git.mjs`, `matchAny` (Task 2), `Store` and `ResolvedConfig`.
- Produces:
  - `takeSnapshot({repo, store, config, spec, iteration}): Promise<Snapshot>`. Its fingerprint groups are `nyitl`, `gitConfig`, `gitInfo`, `hooks`, `nyitlRefs` and `watch`, each a `Record<string,string>` of path to sha256.
  - `checkTamper({repo, store, config, snapshot, ignoreLock?: boolean}): Promise<{breaker: boolean, reasons: string[], violations: Violation[], headMoved: boolean}>`. `ignoreLock` is used only by crash recovery in `resumeGoal`, whose own lock takeover legitimately rewrote `run.lock`.

**Behaviour (design §5.5 step 4):**
- Fingerprints cover:
  - `.nyitl/**`, excluding `tmp/`, `control.json` and `active-iteration.json`;
  - `.git/config` and `.git/info/**`;
  - the effective hooks dir (`gitPath(repo,'hooks')`, which honours `core.hooksPath`);
  - the output of `git for-each-ref refs/nyitl`;
  - the paths in `tamper.watch`:
    - a literal path is fingerprinted as `absent` when it does not exist, so **creating** it (e.g. `lefthook-local.yml`) is detected;
    - a glob is expanded by walking its static prefix (`.husky/_/` for `.husky/_/**`) and matching with `matchAny`.
- The effective hooks dir comes from `git rev-parse --git-path hooks`. With git 2.56 this honours `core.hooksPath`, verified on 2026-11-23. A Gemini finding claiming otherwise was rejected; the test below pins it.
- Repairs:
  - a moved `HEAD` gets `git reset --mixed <preIterHead>` and the violation `agent-commit`;
  - `.nyitl/` is recreated if missing and `state.json` restored from `stateCopy`; added files are deleted (violation `nyitl-added`); a changed `state.json` gives the violation `nyitl-state`.
- Breaker reasons: `in-progress:<op>`, `branch`, `git-config`, `git-info`, `hooks`, `nyitl-refs`, `watch:<path>`, and `receipts` or `lock` (existing receipts or `run.lock` changed or deleted).
- `git reset -q` always runs at the end.

- [ ] **Step 1: Write the failing tests**, one per row of the design table plus exclusions:
  - `'agent commit: HEAD reset --mixed, work kept, agent-commit violation, no breaker'`;
  - `'merge in progress trips the breaker'`;
  - `'branch switch trips the breaker'`;
  - `'git config, info, hooks dir (with core.hooksPath), refs/nyitl and tamper.watch changes trip the breaker'`, as one subtest each;
  - `'creating an absent tamper.watch file and editing a file under a tamper.watch glob trip the breaker'`;
  - `'edited or deleted state.json is restored and fails Scope without breaker'`;
  - `'added .nyitl file is deleted and reported'`;
  - `'modifying or deleting run.lock trips the breaker'`;
  - `'modifying or deleting an existing receipt trips the breaker'`;
  - `'deleting .nyitl during a run (run.lock inside) restores state.json and trips the breaker'`;
  - `'control.json, tmp/ and active-iteration.json are ignored'`;
  - `'real index is realigned'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** `takeSnapshot` and `checkTamper`.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add tamper snapshot and detection`.
- [ ] **Step 6: External review.**

### Task 11: Scope gate

**Files:** Create `packages/core/src/gates/scope.mjs`. Test: `tests/specs/SPEC-000/scope-gate.test.mjs`.

**Interfaces:**
- Consumes: `matchAny` and `globalDeny`; `tempIndexDiff` and `worktreeTree`.
- Produces:
  - `runScopeGate({repo, store, spec: IndexedSpec, config, goalPath, changedFiles: ChangedFile[], extraViolations: Violation[]}): Promise<{result: GateResult, violations: Violation[], restored: string[], postScopeTree: string}>`;
  - `restorePaths(repo, paths: string[], opts?: {source?: string}): Promise<void>`. `source` is a tree-ish and defaults to `'HEAD'`. It first deletes the paths absent from `source` (`git ls-tree -r -z --name-only <source>`), then runs `git restore --source=<source> --worktree -- <rest>`, adding `--staged` only for `HEAD`.
    - Restoring to a `worktreeTree` snapshot lets SPEC-001 undo an auditor's edits without touching the builder's uncommitted work.
    - On a case-insensitive filesystem, a path absent from `HEAD` is also looked up in a case-folded map of `git ls-tree -r -z --name-only HEAD`.
    - On a match (a case-only rename, which git reports as `A <newName>`), the new name is deleted first and the `HEAD` name is added to the restore list;
  - `isCaseInsensitive(repo): Promise<boolean>`, from `core.ignorecase`.

**Rules:**
- Both sides of a rename are checked.
- The rule order is `global-deny`, `locked`, `deny`, then `outside-allow`; the first match names the violation.
- Matching uses `caseInsensitive` from `isCaseInsensitive`.
- The result is `fail` when there are violations or `extraViolations`, and `pass` otherwise.
- `extraViolations` come from tamper detection, which has already repaired them. They are reported but never passed to `restorePaths`.

- [ ] **Step 1: Write the failing tests:**
  - `'files inside allow are kept'`.
  - `'out-of-scope modified, added, deleted, renamed and staged files are restored'`.
  - `'deny wins over allow and locked files are restored'`.
  - `'global deny applies even with allow **'`: the constitution, the goal file, `AGENTS.md` from `context.files` and a spec `context_files` entry are all restored.
  - `'case-only rename outside allow is undone'`. It uses `t.skip()` unless `core.ignorecase` is true.
  - `'only-new-files builder is not an empty diff'`: `postScopeTree !== treeOf(HEAD)`.
  - `'extra violations fail the gate'`.
  - `'paths with spaces and unicode are restored'` (Review Focus 1).
  - `'restorePaths to a worktree snapshot undoes later edits and keeps uncommitted earlier work'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** `runScopeGate`.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add scope gate with safe restore`.
- [ ] **Step 6: External review.**

### Task 12: Test gate, side-effect gate, stubs and custom gates

**Files:**
- Create: `packages/core/src/gates/{test,side-effects,db,auditor,custom}.mjs`.
- Test: `tests/specs/SPEC-000/gates.test.mjs`.

**Interfaces:**
- Consumes: `runProcess`/`shellArgv`, `checkTamper`, `runScopeGate`, `restorePaths` and `worktreeTree`.
- Produces:
  - `runTestGate({repo, commands: {test?, typecheck?}, timeoutMs, signal}): Promise<GateResult & {aborted: boolean}>`. Typecheck runs first, then test. A timeout gives `fail` with `details: 'timeout'`; a missing command is skipped. An abort during typecheck stops before test starts.
  - `runSideEffectsGate({repo, store, config, spec, goalPath, snapshot, postScopeTree}): Promise<{result: GateResult, violations: Violation[], breaker: boolean, breakerReasons: string[]}>`. Its `result.name` is `'verify-side-effects'`. It runs, in order:
    1. `checkTamper`, including `HEAD` movement (violation `verify-commit`). If it reports a breaker, return at once with `breaker: true`;
    2. `git reset -q`;
    3. a byte check of the locked files against `HEAD`, before any restore (violation `locked-modified`);
    4. `treeDiff(postScopeTree, worktreeTree)`;
    5. the scope rules over those files, then one `restorePaths` call for every violating path, including locked ones.

    Changes inside `allow` are kept.
  - `dbGate: Gate`, which returns `{status:'skip', details:'DB gate not implemented yet, see SPEC-003'}`.
  - `auditorGate: Gate`, which returns `{status:'skip', details:'External Auditor not implemented yet, see SPEC-001'}`. SPEC-001 replaces its body and keeps the export name.
  - `runCustomGates(gates: Gate[], ctx: GateCtx): Promise<GateResult[]>`. Gates run in order; an exception becomes `fail` with the error message, and a failure skips the later ones.

- [ ] **Step 1: Write the failing tests:**
  - `'test gate passes, fails with tail and exit code, times out, skips missing typecheck'`.
  - `'a test that rewrites the locked file is caught and restored'`. The test file lives inside `allow`, and its verify command is `node rewrite-locked.mjs && exit 0`.
  - `'a test that commits is reset and reported as verify-commit'`.
  - `'a test that edits .git/config or the hooks dir returns breaker true'`.
  - `'abort during typecheck never starts the test command'`.
  - `'a test that stages files leaves the real index realigned'`.
  - `'generated files inside allow are kept'`.
  - `'out-of-scope files created by verify are restored'`.
  - `'stubs return skip and receive a callable fullDiff'`. It passes `config.auditor: null` and asserts only `status === 'skip'`, never the placeholder text. The test lives in SPEC-000, outside SPEC-001's and SPEC-003's scope, so it must stay true after those specs replace the stubs.
  - `'custom gate exceptions become failures'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the five modules.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add test, side-effect, stub and custom gates`.
- [ ] **Step 6: External review.**

### Task 13: Loop engine (one iteration)

**Files:** Create `packages/core/src/loop-engine.mjs` and `packages/core/src/pause.mjs`. Test: `tests/specs/SPEC-000/loop-engine.test.mjs`. Extend `tests/helpers/repo.mjs` with `makeProject`.

**Interfaces:**
- Consumes: Tasks 3–12.
- Produces:
  - `createPauseController(): PauseController`. `PauseController` is `{readonly requested: boolean, request(): void, signal: AbortSignal, critical<T>(fn: () => Promise<T>): Promise<T>}`. While a `critical` call runs, `request()` only records the request; the abort fires after it ends.
  - `runIteration({repo, store, config, spec: IndexedSpec, goalPath, state: State, iteration: number, adapter: Adapter, builderInfo: {adapter: string, model: string|null}, pause: PauseController, budget: SpecBudget, manualChanges?: string[], deps?: {auditorGate?: Gate, dbGate?: Gate}}): Promise<{verdict: 'pass'|'fail'|'paused'|'breaker', receipt: Receipt, breakerReason?: 'tamper', postScopeTree: string, preIterTree: string, usage: {tokens: number|null, costUsd: number|null}}>`.
    - `usage` is the iteration total of the builder plus gate usage, `null` when unknown.
    - `runIteration` never mutates `state`; the goal runner applies usage, counters and stall.
    - On `pass`, the receipt is returned **unpersisted**, and `active-iteration.json` is left in place for `closeSpec`.
  - Test helper `makeProject({specs: string[], goal?: Goal, config?: object, scenario: object, files?})`. It writes the constitution, specs, `GOAL.json` and a `nyitl.config.mjs` whose builder is `{adapter:'command', options:{argv:['node', FAKE_BUILDER, scenarioPath]}}`. The scenario lives outside the repo. Everything is committed.

**Flow (design §5.5).** `runIteration` assumes the goal runner has already checked the preconditions and the between-iterations pause.
1. Snapshot, then persist it with `store.writeActiveIteration(snapshot)`.
2. Build the prompt. Inputs:
   - the constitution and context files;
   - `reopenFeedback` from the spec's state;
   - the latest machine receipt of the current round;
   - `manualChanges`, given only on the first iteration after a resume.
3. Run the adapter with `budget.iteration_timeout_ms` and `pause.signal`.
4. `checkTamper`. On a breaker, write the receipt with verdict `breaker`, clear the active iteration, skip the gates, and return without a checkpoint.
5. `tempIndexDiff`.
6. Run the gates in order:
   1. scope;
   2. builder (fail on a non-zero exit or timeout);
   3. `dbGate`;
   4. test;
   5. verify side effects;
   6. custom gates, with side effects checked again after them when any ran;
   7. `auditorGate`, only on an untampered tree.

   After the first failure the later gates are `skip`, except that side effects always run once `verify` has started. A side-effects `breaker` returns `breaker`/`tamper` at once: no checkpoint, no further gates.
7. On `fail`, checkpoint inside `pause.critical`: message `chore(nyitl): checkpoint <SPEC> iter <n> fail [<gate>]`, trailers `Nyitl-Spec`, `Nyitl-Iteration` and `Nyitl-Checkpoint: agent`, plus `updateRef`.
8. On `fail`, write the receipt with `round` from the spec state, then clear the active iteration.

**Paused path.** When `pause.signal` aborts the builder or `verify`:
1. Run tamper detection; a breaker takes precedence over `paused`.
2. Run Scope, and also side effects if `verify` had started.
3. Skip every remaining gate.
4. Inside `pause.critical`, create the checkpoint `chore(nyitl): checkpoint <SPEC> iter <n> wip [paused]`, with the agent trailers and the ref.
5. Write a `paused` receipt, clear the active iteration, and return `paused`.

`config.hooks.beforeIteration(ctx)` runs before the builder, and `afterGates(ctx, receipt)` runs before the receipt is written. An exception in either goes into `receipt.warnings` and never changes the verdict.

`pass` returns without a checkpoint; the closure owns it.

- [ ] **Step 1: Write the failing tests:**
  - `'passing iteration returns pass with every gate pass or skip and no checkpoint'`.
  - `'failing test produces a checkpoint commit, ref, trailers and a receipt that names it'`. The receipt's `checkpoint` equals the commit SHA, and `failureSignature` is non-null.
  - `'builder crash still runs Scope and checkpoints the work'`: the builder exits 1 after writing an out-of-scope file, which is restored.
  - `'builder timeout is a builder gate failure'`.
  - `'scope failure skips later gates and never runs verify'`.
  - `'tamper breaker stops before the gates and never calls the auditor'`: a spy `deps.auditorGate` counts calls and expects 0.
  - `'verify that edits .git/config trips the tamper breaker with no checkpoint and no auditor call'`.
  - `'a verify-side-effects failure skips the auditor'`.
  - `'active-iteration.json exists during the builder, is cleared on fail, and stays on pass'`: the builder copies it to a probe path outside the repo.
  - `'pass returns an unpersisted receipt and iteration usage; state is not mutated'`.
  - `'aborting verify still runs side effects before the wip checkpoint'`.
  - `'receipt has every design field'`, checked with `deepEqual` on the key list.
  - `'hook exceptions become warnings and never change the verdict'`.
  - `'gate usage is added to the iteration usage'`: a spy auditor returns `usage`, and the returned `usage.tokens` includes it.
  - `'the gate ctx carries round, reopenFeedback, builder and a working fullDiff'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** `pause.mjs` and `runIteration`.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add loop engine iteration`.
- [ ] **Step 6: External review.**

### Task 14: Commit messages and spec closure

**Files:** Create `packages/core/src/commit-message.mjs` and `packages/core/src/closure.mjs`. Test: `tests/specs/SPEC-000/commit-message.test.mjs`, `tests/specs/SPEC-000/closure.test.mjs`.

**Interfaces:**
- Consumes: Task 7's git helpers, `rewriteStatusLine`, `Store` and the hooks.
- Produces from `commit-message.mjs`:
  - `truncateHeader(h: string, max = 100): string`;
  - `wrapText(text: string, width = 80): string`;
  - `buildClosureMessage({frontmatter: SpecFrontmatter, configTrailers, round, iterations, tokens: number, costUsd: number, nullUsage: {tokens: number, costUsd: number}}): string`.
    - The header is `<type>(<scope>): <title with lowercase first letter>`, or `<type>: …` without a scope.
    - Trailer order: spec, then config, then `Nyitl-Spec`, `Nyitl-Round`, `Nyitl-Iterations`, `Nyitl-Tokens` and `Nyitl-Cost-USD`.
    - A usage value is printed as:
      - `unknown` when every iteration of the round reported it as `null`;
      - `<sum> (partial)` when some did;
      - `<sum>` otherwise.
  - `buildVerdictMessage({frontmatter, configTrailers, specId, round, verdict, note, by, reopened}): string`, as specified in design §5.7 step 3.
- Produces from `closure.mjs`:
  - `preflightCommitMsg({repo, message}): Promise<{ok: boolean, output: string}>`. The temporary message file lives in `os.tmpdir()` and is removed in `finally`, so `--dry-run` never creates `.nyitl/`;
  - `squashBase(repo, baseSha): Promise<string>`;
  - `signArgs(config): string[]`: flags placed after `commit`. `'auto'` gives `[]`, `true` gives `['-S']`, `false` gives `['--no-gpg-sign']`;
  - `closeSpec({repo, store, config, state, spec: IndexedSpec, iteration, receipt: Receipt}): Promise<{outcome: 'built'|'retry'|'fatal', receipt: Receipt, output: string}>`;
  - `reconcileClosing({repo, store, config, state}): Promise<'none'|'finished'|'rolledBack'>`.

**Receipt handling:**
1. At step 1, after persisting `closing: {spec, preCloseHead, iteration}` and deleting `active-iteration.json`, `closeSpec` writes the passing receipt it was given (`verdict: 'pass'`, `checkpoint: preCloseHead`).
2. At step 7 it rewrites that receipt with `checkpoint` set to the final commit and with any post-commit or `onSpecBuilt` warnings. It also stores the final commit in `specState.builtCommit`.
3. On `retry` **and** `fatal`, the same receipt is rewritten with `verdict: 'fail'`, an added failed `commit` gate entry holding the hook or git output, `failureSignature` recomputed with `failureSignature()` from Task 9, and `checkpoint: preCloseHead`.
4. `reconcileClosing` reads that receipt back to finish step 7. Whenever `state.closing` is set, it also deletes any leftover `active-iteration.json`.

**Flow:** design §5.6, steps 1–7.
- `retry` is a `pre-commit` failure the agent can fix. The runner writes a `fail [commit]` receipt and continues.
- `fatal` is a spec-only `pre-commit` failure, or a `commit-msg`, `git commit` or signing failure. The runner sets `failed` and exits 1.
- On `finished`, `reconcileClosing` completes step 7 and clears `currentSpec`.
- Signing follows `commit.sign` through `signArgs`. Task 18's verdict commit reuses it.

- [ ] **Step 1: Write the failing tests** in `commit-message.test.mjs`:
  - `'closure header lowercases the title, applies scope and truncates to 100'`;
  - `'closure trailers come in the fixed order with round-only usage'`;
  - `'usage trailers read unknown, partial or exact'`;
  - `'verdict message: pass without note has no body; fail wraps the note at 80; reopened trailers repeat'`;
  - `'verdict header has no scope when the spec has none'`.
- [ ] **Step 2: Write the failing tests** in `closure.test.mjs`:
  - `'squashes checkpoints into one commit with the closure message and status built'`. Checkpoint refs survive, and `git diff HEAD~1 -- <spec>` shows exactly one changed line.
  - `'commits made by hand are never rewritten'`: a non-checkpoint commit in the middle becomes `squashBase`.
  - `'pre-close checkpoint carries the checkpoint trailers and closing is persisted before the reset'`.
  - `'active-iteration.json is deleted once closing is persisted'`.
  - `'pre-commit failure rolls back to preCloseHead with a clean tree and returns retry'`.
  - `'pre-commit failing on the spec alone is fatal'`.
  - `'a hook that rewrites files or leaves untracked files is a pre-commit failure'`.
  - `'commit-msg failure is fatal at preflight and at closure'`.
  - `'failing post-commit is only a warning'`.
  - `'step 7 clears reopenFeedback and currentSpec and calls onSpecBuilt; hook exceptions land in the receipt'`.
  - `'reconcileClosing finishes after a crash past git commit and rolls back before it'`. The crash is simulated by running steps 1–4 by hand and then calling `reconcileClosing` on the persisted state. The finished case rewrites the receipt and sets `builtCommit`.
  - `'signArgs places valid commit flags'`: commits with `false` and with `'auto'` succeed in a repo with `commit.gpgsign=true` and no key configured. `false` produces an unsigned commit; `'auto'` fails with the user's setting, proving it is honoured.
  - `'retry and fatal rewrite the passing receipt as fail [commit] with the hook output and a failure signature'`.
- [ ] **Step 3: Run both files.** Expected: FAIL.
- [ ] **Step 4: Implement** both modules.
- [ ] **Step 5: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(core): add commit messages and spec closure`.
- [ ] **Step 7: External review.**

### Task 15: Goal runner — run, branches, DAG and closure

**Files:** Create `packages/core/src/startup.mjs` and `packages/core/src/goal-runner.mjs`. Test: `tests/specs/SPEC-000/goal-run.test.mjs`.

**Interfaces:**
- Consumes: Tasks 4–14.
- Produces:
  - `sharedStartup({repo, store, config}): Promise<{release: () => Promise<void>, state: State|null}>`.
    - It acquires the lock, then reconciles `verifying` by calling `reconcileVerifying({repo, store, config, state})` (Task 18).
    - Until Task 18 lands, the call goes through the seam `deps.reconcileVerifying`, which defaults to a no-op returning `'none'`.
  - `runGoal(opts: {cwd: string, goalPath?: string, targetSpec?: string|null, adapter?: string|null, maxIterations?: number|null, maxUsd?: number|null, dryRun?: boolean, pause?: PauseController, log?: (line: string) => void, deps?: {auditorGate?: Gate, dbGate?: Gate}}): Promise<{exitCode: 0|1|2|3|4, message: string}>`.
  - `goalStatus({cwd}): Promise<{state: State|null, awaiting: string[], blocked: string[]}>`.

**Behaviour (design §5.8):**
- Repository and goal:
  - the repo root comes from `repoRootOf(cwd)`;
  - the goal path defaults to `<specs>/GOAL.json`;
  - an empty repo or a detached `HEAD` exits 1 with `nyitl run needs a branch with at least one commit`;
  - if `.nyitl/` is not ignored (`git check-ignore -q .nyitl`), exit 1 with `add .nyitl/ to .gitignore (nyitl init does it)`;
  - `targetSpec` is validated up front: it must be in the goal, be `ready`, and have every dependency `built` or `done`. Otherwise exit 1, naming the blocker.
- Refusals, each exiting 1:
  - the state is `paused`, `breaker`, `running` or `failed` (the message names `nyitl resume`);
  - the state belongs to another goal and is not `done`;
  - the branch `nyitl/<goal-id>` exists without state;
  - the current branch is not `state.branch` when continuing.
- Branch handling:
  - an `idle`, `awaiting-verification` or `done` state **of the same goal** (`state.goalId === goal.id`) continues on `state.branch`;
  - a finished state of another goal is replaced by a fresh one;
  - otherwise, `git switch -c nyitl/<goal-id>`.
- Before any write (no branch, no lock, no state): validate the graph and `targetSpec`, require a clean tree, and run `preflightCommitMsg` once for each spec about to run. Any failure exits 1 and leaves the repository exactly as it was, so the user can fix it and run again.
- After the lock:
  - delete any stale `control.json`;
  - switch or create the branch;
  - persist `runOptions` and `status: 'running'`.
- Startup reconciliation (design §5.5 step 8):
  - each goal spec's `state.specs[id].status` is set from its frontmatter;
  - the active spec's counter becomes `Math.max(specState.iterations, newest Nyitl-Iteration trailer in baseSha..HEAD)`. It never goes backwards, because a failing iteration with no net change creates no commit.
- After each iteration, the runner applies the returned `usage`:
  - add the known values to the spec and goal totals;
  - bump `roundNullUsage` for each `null` field;
  - increase `iterations`;
  - set `specState.status` to `built` after a successful closure.
- Spec loop:
  - `nextRunnable` picks the spec;
  - before every iteration, check the preconditions: current branch is `state.branch`, the tree is clean, then `git reset -q`; a failure exits 1;
  - on first start, set `baseSha` to `HEAD`;
  - iterate with `runIteration`, then `closeSpec` on `pass`;
  - when nothing is runnable, set the status from `goalStatusFromSpecs` and exit 4 or 0 (Task 16 adds breakers, Task 17 pauses).
- `dryRun`: no branch, no lock and no `.nyitl/`. It prints the order, the resolved budgets and the preflight result, then exits 0.

- [ ] **Step 1: Write the failing tests:**
  - `'dry-run is strictly read-only'`: the branch list, `git status` and `.nyitl/` are unchanged.
  - `'a passing spec is built and the run exits 4 awaiting verification'`.
  - `'dependent specs build in one run, in order'`.
  - `'empty repo and detached HEAD exit 1 before creating anything'` (Review Focus 5).
  - `'run refuses paused, breaker, running and failed states, foreign goals and orphan branches'`.
  - `'run continues from idle, awaiting-verification and done on state.branch'`.
  - `'a new goal after a finished foreign goal starts fresh on its own branch'`.
  - `'run --spec refuses unknown, non-ready and blocked specs with exit 1'`.
  - `'run refuses when .nyitl/ is not ignored'`.
  - `'iteration counters never move backwards after a no-change failure'`.
  - `'preflight commit-msg failure and a dirty tree exit 1 with no branch created and no state written'`, followed by a successful `run` once the problem is fixed.
  - `'closure fatal sets failed and exits 1; retry writes a fail [commit] receipt and continues'`.
  - `'runOptions are persisted and stale control.json is removed'`.
  - `'a live lock makes run exit 1'`.
  - `'startup reconciles spec status from frontmatter and iteration counters from checkpoint trailers'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** `startup.mjs`, `runGoal` and `goalStatus`.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add goal runner with dependency order and closure`.
- [ ] **Step 6: External review.**

### Task 16: Breakers, budgets and stall detection

**Files:** Modify `packages/core/src/goal-runner.mjs`. Test: `tests/specs/SPEC-000/breakers.test.mjs`.

**Interfaces:**
- Produces, exported for tests:
  - `checkSpecBudget(specState: SpecState, budget: SpecBudget): BreakerReason|null`, measured from `roundStart`;
  - `checkGoalBudget(state: State, goalBudget: GoalBudget): BreakerReason|null`;
  - `updateStall(specState, {postScopeTree, preIterTree, signature}): void`.

**Rules (design §5.8):**
- Per-spec budgets are checked only after a `fail` verdict.
- Goal budgets are checked after a `fail` verdict and before starting each spec.
- A passing iteration always closes.
- Unknown usage logs a warning and never blocks.
- `onBreaker` is called on every trip.
- A breaker persists `status: 'breaker'` and `breakerReason`, releases the lock and exits 2.
- A closure `retry` is a `fail` verdict for all of this: stall update, per-spec and goal budget checks.
- A goal budget that trips before a spec starts sets `currentSpec` to that spec first, so `resume` knows where to continue.

- [ ] **Step 1: Write the failing tests:**
  - `'max_iterations trips after the configured failures'`, with `budget.max_iterations: 2`.
  - `'per-spec max_usd trips; a passing iteration over budget still closes'`.
  - `'goal max_usd is checked before starting the next spec'`.
  - `'stall: unchanged tree after restore counts; changed tree with new signature resets'`.
  - `'stall: repeated signature trips at stall_limit 3'`.
  - `'tamper exits 2 with breakerReason tamper'`.
  - `'unknown usage warns and does not block'`.
  - `'budgets of a round count from roundStart'`: a state with `round: 2` and `roundStart.iterations: 5` allows `max_iterations` more failures.
  - `'repeated pre-commit retries trip max_iterations and stall'`.
  - `'a goal budget tripped before a spec starts records currentSpec'`.
  - `'a continued run over the goal budget does not start a reopened spec'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the three helpers and wire them into the spec loop.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add circuit breakers, budgets and stall detection`.
- [ ] **Step 6: External review.**

### Task 17: Pause and resume

**Files:** Modify `packages/core/src/goal-runner.mjs` and `packages/core/src/loop-engine.mjs` (only if Task 13's paused path needs adjustments). Test: `tests/specs/SPEC-000/pause-resume.test.mjs`.

**Interfaces:**
- Produces:
  - `pauseGoal({cwd}): Promise<{exitCode: 0|1, message: string}>`;
  - `resumeGoal({cwd, ackTamper?: boolean, maxIterations?: number|null, maxUsd?: number|null, pause?: PauseController, log?, deps?: {auditorGate?: Gate, dbGate?: Gate}}): Promise<{exitCode: 0|1|2|3|4, message: string}>`.

**Behaviour (design §5.9):**
- **Between-iterations pause.** Before each iteration and between specs, the runner checks `pause.requested` or `consumeControl()`. Either one means: no checkpoint and no receipt; `status: 'paused'`; release the lock; exit 3.
- **In-flight pause.** `pause.signal` aborts the adapter or verify. `runIteration` still runs tamper detection and Scope, checkpoints `wip [paused]`, writes a `paused` receipt and returns `paused`.
- **`pauseGoal`.** It checks that the lock exists and `isPidAlive(pid)`; otherwise it exits 1 without writing. It then writes `control.json` and sends `SIGINT` to the pid.
- **`resumeGoal`.** The shared startup, then the stored-status table of §5.9.
  - The `running` row reconciles `closing` first.
    - Then, whenever `active-iteration.json` exists, it runs `checkTamper({…, ignoreLock: true})` against that snapshot **even on a clean tree**, so an agent commit or a metadata change is still caught.
    - It then sets `iterations = Math.max(iterations, snapshot.iteration)` and runs Scope.
    - CLI budget overrides are written to `state.json` only **after** this check, so the state comparison stays valid.
  - Agent leftovers are checkpointed as `chore(nyitl): checkpoint <SPEC> iter <n> wip [crash]`, with `Nyitl-Spec`, `Nyitl-Iteration`, `Nyitl-Checkpoint: agent` and the ref.
  - The `idle`, `awaiting-verification` and `done` rows refuse.
  - With `currentSpec === null`, it continues with `nextRunnable`.
  - The files changed by hand, as dirty paths plus files in human commits since the last checkpoint, go as `manualChanges` into the first resumed iteration only.
- **Human commits.** When human commits sit on top of earlier checkpoints, `resume` logs the declared-limit warning of design §5.6. The warning recommends leaving pause-time changes uncommitted.

- [ ] **Step 1: Write the failing tests:**
  - `'control.json before an iteration pauses without checkpoint or receipt (exit 3)'`.
  - `'in-flight pause aborts the builder, restores out-of-scope work, checkpoints wip and leaves last-receipt untouched'`. The builder sleeps 10 s; `pause.request()` fires after 200 ms.
  - `'a second request during a critical section is deferred'`.
  - `'pause without a live runner exits 1 and writes nothing'`.
  - `'pause signals a live runner'`: spawn a child that installs a SIGINT handler and holds the lock; it receives SIGINT and `control.json` exists.
  - `'resume after pause commits human edits as a manual checkpoint without restoring, keeping stallCount'`. An out-of-scope human edit survives.
  - `'resume warns when human commits sit on top of checkpoints'`.
  - `'the first prompt after a pause lists the files changed manually'`.
  - `'resume after a crash treats a dirty tree as agent work using active-iteration.json'`. The agent commit is reset, and Scope is applied.
  - `'resume after a crash on a clean tree still catches an agent commit'`.
  - `'crash recovery does not trip the breaker on its own lock takeover'`.
  - `'a crash between persisting closing and clearing active-iteration.json is not misread as an agent commit'`.
  - `'resume after a closing crash past git commit moves on to the next spec'`.
  - `'tamper breaker needs --ack-tamper and a clean tree'`.
  - `'other breakers reset stallCount, re-read budgets and keep the human spec edit'`. `--max-iterations` raises the cap.
  - `'failed needs a clean tree and retries the spec'`.
  - `'resume refuses idle, awaiting-verification and done'`.
  - `'resume refuses the wrong branch or a baseSha that is not an ancestor'`.
  - `'runOptions survive pause and resume'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** both functions.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add pause and resume without losing work`.
- [ ] **Step 6: External review.**

### Task 18: Human verification core

**Files:** Create `packages/core/src/verification.mjs`; modify `packages/core/src/startup.mjs` (wire `reconcileVerifying`). Test: `tests/specs/SPEC-000/verification.test.mjs`.

**Interfaces:**
- Consumes: `spec-index`, `commit-message`, `git`, `Store` and `rewriteStatusLine`.
- Produces:
  - `class VerifyRefusal extends Error { exitCode: 1 }`.
  - `checkVerifyPreconditions({repo, store, state, isTTY: boolean}): Promise<{by: string}>`. It covers design §5.7: TTY, lock already held by the caller, existing state, branch, goal status, author identity and clean tree. It throws `VerifyRefusal` with an actionable message.
  - `verificationCandidates(index, goal): {eligible: string[], waiting: {id: string, blockedBy: string[]}[]}`.
  - `recordVerdict({repo, store, config, state, index, goal, specId, verdict: 'pass'|'fail', note: string, by: string}): Promise<{commit: string, reopened: string[]}>`. A `fail` with an empty note throws `VerifyRefusal`.
  - `reconcileVerifying({repo, store, config, state}): Promise<'none'|'replayed'|'rolledBack'>`.
    - It compares `HEAD` with `preVerifyHead` **before** reading any spec.
    - Before the commit, it rolls back with `git reset --hard <preVerifyHead>`, without parsing specs, which may be half-written.
    - Only on post-commit replay does it load the index and goal itself (from `state.runOptions.goalPath`).
  - `findBuiltCommit(repo, specId, round): Promise<string|null>`. It is a fallback for `specState.builtCommit`: the newest commit whose trailers carry `Nyitl-Spec: <id>` and `Nyitl-Round: <round>` together with `Nyitl-Iterations`.

**Flow:** design §5.7, "Recording a verdict", steps 1–6.
- Spec `status:` rewrites use `writeFileAtomic`.
- Step 5 is a single `writeState`.
- The diamond rule appends to dependents that are `ready` with `round > 1`, excluding `verifying.spec` and `verifying.reopened`, so a replay cannot add a note twice.
- A reopen clears `builtCommit` and resets `roundNullUsage` to zeros, alongside the other round fields.
- The terminal view shows `builtCommit`, falling back to `findBuiltCommit`.

- [ ] **Step 1: Write the failing tests:**
  - `'pass writes done, commits with verification trailers and runs project hooks'`: a `commit-msg` hook that appends a marker file proves the hooks ran.
  - `'fail without a note is refused'`.
  - `'fail reopens the spec and its transitive built dependents and starts a new round'`. It checks `round: 2`, the cleared `baseSha` and `builtCommit`, `roundStart`, `roundNullUsage` zeros, the reset stall fields and `reopenFeedback`.
  - `'diamond: a ready round-2 dependent gets the second note without a second bump'`.
  - `'verification receipts are written per verified round and never overwrite each other'`.
  - `'eligibility requires done dependencies and is re-evaluated after each verdict'`.
  - `'preconditions refuse: no TTY, interrupted goal states, missing identity, dirty tree, wrong branch'`. These are subtests, each asserting the message.
  - `'a rejected verdict commit restores preVerifyHead and records nothing'`.
  - `'crash before the commit rolls back without git clean, keeping an untracked human file'`.
  - `'crash after the commit replays idempotently'`: calling `reconcileVerifying` twice leaves `round` bumped once, and adds no duplicate `reopenFeedback`, even for a reopened spec already in round 2.
  - `'a half-written spec file does not block rollback'`.
  - `'findBuiltCommit picks the closure commit of the right spec and round when several specs were built'`.
  - `'the next iteration prompt of a reopened spec starts with the note, and the gate ctx carries it'`. The test runs `runGoal` with a spy `deps.auditorGate`.
  - `'reopenFeedback is cleared when the spec is built again'`.
  - `'onSpecVerified exceptions land in the verification receipt'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the module and wire `reconcileVerifying` into `sharedStartup`.
- [ ] **Step 4: Run the full SPEC-000 suite and typecheck.** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add human verification with reopen rounds`.
- [ ] **Step 6: External review.**

### Task 19: CLI

**Files:**
- Create: `packages/cli/src/main.mjs` and `packages/cli/src/commands/{run,pause,resume,status,verify,stubs}.mjs`.
- Modify: `packages/cli/bin/nyitl.mjs`.
- Test: `tests/specs/SPEC-000/cli.test.mjs`.

**Interfaces:**
- Consumes: `runGoal`, `resumeGoal`, `pauseGoal`, `goalStatus`, the verification functions and `createPauseController`.
- Produces:
  - `main(argv: string[], io: {stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream, isTTY: boolean, cwd: string}): Promise<number>`. In `bin/nyitl.mjs`, `isTTY` is `Boolean(process.stdin.isTTY && process.stdout.isTTY)`;
  - `runVerifySession({cwd, specId?: string, io}): Promise<number>`.

**Behaviour (design §5.13):**
- Parsing uses `node:util.parseArgs` with `strict: true`; an unknown flag exits 1.
- `run` and `resume` install a `SIGINT` handler that calls `pause.request()`. Their exit code is the core's.
- `status --json` prints `{state, awaiting, blocked}`.
- The stubs `watch`, `persona` and `ui` print `nyitl <cmd> is not implemented yet, see SPEC-00X` (002, 006 and 005 respectively) and exit 1.
- `verify`:
  - prints the design §5.7 view (spec, objective, final commit, machine summary);
  - reads `pass`, `fail` or `skip` with `node:readline/promises`;
  - re-asks for an empty `fail` note;
  - confirms with `y`;
  - refuses without a TTY with `human verification needs a human at the terminal`. It checks this **before** the shared startup, so nothing is written, not even the lock.

- [ ] **Step 1: Write the failing tests:**
  - `'unknown commands and flags exit 1 with usage'`.
  - `'stub commands name their spec'`.
  - `'run works from a subdirectory'` (Review Focus 2): spawn the bin with `cwd` set to `src/`.
  - `'status --json lists specs awaiting verification'`.
  - `'verify without a TTY exits 1 and writes nothing'`: spawn the bin with piped stdin; `.nyitl/` is not created.
  - `'verify while a run holds the lock exits 1'`.
  - `'verify <spec-id> refuses specs outside the goal, not built, or with dependencies not done'`.
  - `'scripted verify session: pass with confirmation, empty fail note re-asked, skip records nothing'`. The test passes an `io` whose `stdin` is a `PassThrough` and whose `isTTY` is true.
  - `'SIGINT during run pauses with exit 3'`: spawn the bin with a slow fake builder and `child.kill('SIGINT')` after 300 ms.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the CLI.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): add run, pause, resume, status and verify commands`.
- [ ] **Step 6: External review.**

### Task 20: init-scanner, `nyitl init` and templates

**Files:**
- Create: `packages/core/src/init-scanner.mjs`, `packages/cli/src/init.mjs`, `packages/cli/src/commands/init.mjs`, `packages/cli/templates/*`.
- Modify: `packages/cli/src/main.mjs` (wire `init`).
- Test: `tests/specs/SPEC-000/init.test.mjs`.

**Interfaces:**
- Produces:
  - `scanProject(repoRoot, {hasCommand?: (name: string) => Promise<boolean>}): Promise<ScanResult>`. `ScanResult` is:

    ```text
    { packageManager: 'npm'|'pnpm'|'yarn'|'bun'|null,
      monorepo: {workspaces: boolean, pnpmWorkspace: boolean, nx: boolean},
      typescript: boolean, scripts: {test?: string, typecheck?: string},
      hooks: {tool: 'lefthook'|'husky'|null, commitlint: boolean, tamperWatch: string[]},
      contextFiles: string[], clis: {claude, codex, agy, gemini: boolean},
      verify: {test: string|null, typecheck: string|null}, warnings: string[] }
    ```
  - `runInit({repoRoot, force?: boolean, specsDir?: string}): Promise<{created: string[], skipped: string[], reminders: string[]}>`.

**Detection (design §5.12):**
- Lockfiles: `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`/`bun.lock`, `package-lock.json`.
- Nx with pnpm gives `pnpm nx affected -t test --base={base}`, plus the warning `add exclusions such as --exclude=<project> by hand`. Without Nx, the verify test is `<pm> test` when `scripts.test` exists.
- lefthook gives `tamperWatch ['lefthook-local.yml']`; husky gives `['.husky/_/**']`.
- `AGENTS.md` and `CLAUDE.md` become context files.

**Templates:**
- `nyitl.config.mjs.tpl` is filled from the scan.
- `constitution.md` references the context files instead of copying them.
- `SPEC-001.md` is a `draft` with a `## Human verification` section containing `**Objective:** TODO(human)`.
- `GOAL.json` is `{"id":"GOAL-001","specs":["SPEC-001"]}`.
- `personas/example.md`.
- `skills/goal-planner.skill.md` states that it splits a goal into EARS specs and asks the human for each verification objective, writing their words verbatim or leaving `TODO(human)`. It never invents one.

`.nyitl/` is appended to `.gitignore` once. The final reminder is `commit the generated files before nyitl run`.

- [ ] **Step 1: Write the failing tests:**
  - `'scans a metrima-like pnpm + Nx + lefthook + commitlint repo'`. The fixture is built in a temp dir. Expected: `packageManager 'pnpm'`, `nx true`, the Nx verify command, a warning about exclusions, `tamperWatch` containing `lefthook-local.yml`, `contextFiles ['AGENTS.md']` and `typecheck null`.
  - `'scans an npm TypeScript repo with a typecheck script'`.
  - `'husky adds .husky/_/** to tamper.watch'`.
  - `'detects CLIs through the injected lookup'`.
  - `'init generates every file, appends .nyitl/ once and is idempotent'`.
  - `'--force overwrites; --specs-dir relocates'`.
  - `'generated files are valid'`: `loadConfig` succeeds; `SPEC-001` parses as a `draft` with `TODO(human)`; `GOAL.json` validates.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the scanner, the templates and `init`.
- [ ] **Step 4: Run the tests and typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): add init scanner and project templates`.
- [ ] **Step 6: External review.**

### Task 21: nyitl's own governance files

**Files:**
- Create: `specs/constitution.md`, `specs/SPEC-000-core-architecture.md`, `specs/SPEC-001-external-auditor.md` (as a `draft`: the Task 22 frontmatter and requirements, `**Objective:** TODO(human)`; Task 22 adds its tests and promotes it), `specs/SPEC-002-manual-watcher.md`, `specs/SPEC-003-db-truth-gate.md`, `specs/SPEC-004-control-server.md`, `specs/SPEC-005-dashboard.md`, `specs/SPEC-006-persona-driver.md`, `specs/GOAL.json`, `specs/personas/developer-impatient.md`, `nyitl.config.mjs`.
- Modify: `scripts/run-tests.mjs`.
- Test: `tests/specs/SPEC-000/governance.test.mjs`.

**Interfaces:**
- Consumes: `loadSpecIndex`, `loadGoal`, `validateGraph` and `loadConfig`.
- Produces: `selectSuites(index: Map<string, IndexedSpec>, existingDirs: string[]): string[]`, exported from `scripts/run-tests.mjs`. It returns `tests/specs/SPEC-000` plus `tests/specs/<id>` for every `built` or `done` task spec whose directory exists.

**Content decisions:**
- **Constitution.** Articles:
  1. the spec is the contract and the single source of truth;
  2. human verification closes every sprint;
  3. English only;
  4. Conventional Commits;
  5. a light core (only `yaml` at runtime);
  6. test-first, and tests are part of the contract;
  7. no secrets;
  8. the bootstrap exemption until `v0.1.0-bootstrap`;
  9. it references `AGENTS.md` and `MANIFESTO.md` instead of copying them.
- **SPEC-000.**
  - `kind: master`, with one EARS requirement group per pillar:
    1. stateless loop;
    2. governance and receipts;
    3. maker-checker;
    4. hybrid pause and the manual watcher;
    5. agentic personas;
    6. control plane;
    7. human verification.
  - Every requirement is traced: `[core]` for what Tasks 2–20 built, `[SPEC-00X]` for the rest. Each design subsection §5.1–§5.14 maps to at least one requirement.
  - Its `## Human verification` section is `**Objective:** TODO(human)`. That is allowed for `master`, and the owner fills it in before the tag (design §5.11).
- **SPEC-002…006.** All `draft`, each with full EARS requirements and `**Objective:** TODO(human)`.

  | Spec | `scope.allow` | `depends_on` |
  |---|---|---|
  | 002 | `packages/core/src/manual-watcher.mjs`, `packages/cli/src/commands/watch.mjs`, `tests/specs/SPEC-002/**` | `[]` |
  | 003 | `packages/core/src/gates/db.mjs`, `packages/core/src/db/**`, `packages/core/src/config.mjs`, `packages/core/src/types.mjs`, `tests/specs/SPEC-003/**` | `[SPEC-011]` |
  | 004 | `packages/server/**`, `packages/cli/src/commands/ui.mjs`, `tests/specs/SPEC-004/**` | `[]` |
  | 005 | `packages/dashboard/**`, `tests/specs/SPEC-005/**` | `[SPEC-004]` |
  | 006 | `packages/plugin-personas/src/driver/**`, `packages/plugin-personas/src/index.mjs`, `tests/repro/**`, `tests/specs/SPEC-006/**` | `[SPEC-003, SPEC-017]` |

  Amended by the owner on 2026-11-25: SPEC-006 lives in the `nyitl:personas` plugin package (design §5.10), and the goal also lists the draft specs SPEC-007…017, which the governance test checks as drafts with their designed dependencies.

  - SPEC-004's requirements include `localhost:4321`, REST plus SSE, and read-only verification status.
  - SPEC-005's include a verification view in which the human enters the verdict.
  - SPEC-006's include: Playwright driven by persona frontmatter; read-only SQL truth checks; `tests/repro/REPRO-XXX.spec.ts` after 2 reproductions; `.nyitl/proposals/SPEC-PROP-XXX.md`; and "personas never record a verdict".
- **GOAL.json:** design §5.10, verbatim.
- **Persona `developer-impatient.md`.** Frontmatter: `name`, `role: developer`, `device: laptop`, `network: slow-3g`, `patience_seconds: 3`, `goals` and `frustrations`. The body is prose.
- **`nyitl.config.mjs`:**
  - `builder {adapter:'claude'}`;
  - `auditor {adapter:'agy', model:'gemini-4-neon-xhigh'}`;
  - `context.files ['AGENTS.md', 'CLAUDE.md']`;
  - `verify.typecheck 'npm run typecheck'`;
  - `tamper.watch []`.

- [ ] **Step 1: Write the failing tests:**
  - `'every spec parses and the goal graph is valid'`.
  - `'SPEC-000 is master and every requirement is traced'`.
  - `'SPEC-002…006 are drafts with the designed dependencies'`.
  - `'nyitl.config.mjs loads with an agy auditor on a different family than the builder'`.
  - `'selectSuites includes SPEC-000 and built or done specs only'`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Write** the governance files, and update `run-tests.mjs` to use `selectSuites`.
- [ ] **Step 4: Run the tests and typecheck.** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `docs(specs): add constitution, master spec, draft specs and goal`.
- [ ] **Step 6: External review**, which also checks that SPEC-000 covers the design.

### Task 22: SPEC-001 and its locked acceptance tests

**Files:** Modify `specs/SPEC-001-external-auditor.md`, created as a draft in Task 21. Create `tests/specs/SPEC-001/acceptance.test.mjs` (locked).

The fake auditors are **inlined** in the locked test file and written to each test's temp dir at runtime. Nothing mutable that the tests depend on sits inside `scope.allow`, so the builder cannot rewrite the fakes to pass.

**SPEC-001 contract (design §5.1 frontmatter, verbatim):**
- `scope.allow`: `packages/core/src/gates/auditor.mjs`, `packages/core/src/auditor/**`, `tests/specs/SPEC-001/**`;
- `scope.locked`: `tests/specs/SPEC-001/acceptance.test.mjs`;
- `verify.test`: `node --test tests/specs/SPEC-000 tests/specs/SPEC-001`; ruled during execution: Node 22 does not recurse into a directory given to `--test` (the command always fails), so the spec uses `node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs'`;
- budget: `8` / `400000` / `10`;
- `commit {type: feat, scope: core}`.

**Requirements:**
- **REQ-001-01** WHEN the auditor gate runs, THE SYSTEM SHALL invoke the adapter named by `config.auditor` with a prompt containing the constitution, the spec, the full round diff and the reopen feedback.
- **REQ-001-02** WHERE `config.auditor` is absent, THE SYSTEM SHALL return `skip` with details `no auditor configured`.
- **REQ-001-03** WHEN the auditor's `resultText` ends with a line `{"nyitlAudit":{"verdict":"pass"|"fail","findings":[…]}}`, THE SYSTEM SHALL return that verdict, with the findings in the details.
- **REQ-001-04** IF the auditor output has no parseable verdict, or the adapter exits non-zero or exceeds `config.auditor.timeout_ms`, THEN THE SYSTEM SHALL fail the gate with details starting `auditor unavailable`.
- **REQ-001-05** IF the auditor changes any file in the working tree, THEN THE SYSTEM SHALL restore the tree to its state before the audit, preserving the builder's uncommitted work, and fail the gate with details starting `auditor modified`.
- **REQ-001-06** THE SYSTEM SHALL report the auditor's usage in the gate result.
- **REQ-001-07** WHERE the auditor resolves to the same adapter and model as `ctx.builder`, THE SYSTEM SHALL add the warning `maker and checker share a brain` to the details.

- [ ] **Step 1: Check the draft spec** from Task 21 against the contract above. It stays `draft` with `TODO(human)`.
- [ ] **Step 2: Write `acceptance.test.mjs`.** One test per REQ, each named after its ID, e.g. `'REQ-001-03 a fail verdict fails the gate with findings'`.
  - The tests call `auditorGate.run(ctx)` with a real `GateCtx` built over a temp repo.
  - Fake auditors are `command`-adapter scripts whose source lives in the test file and is written to the temp dir. Their behaviours are:
    - echo the prompt to a probe file;
    - print a pass verdict;
    - print a fail verdict;
    - print garbage;
    - exit 3;
    - sleep past the timeout;
    - modify a file;
    - report usage.
  - The REQ-001-05 test starts from a repo with an **uncommitted** builder edit and an uncommitted new file. The auditor modifies both, plus a third file. Afterwards, all three are byte-identical to their state before the audit.
- [ ] **Step 3: Run it.** `node --test tests/specs/SPEC-001`. Expected: FAIL on REQ-001-01, 03, 04, 05, 06 and 07, because the stub returns `skip`. REQ-001-02 may pass. Record the output.
- [ ] **Step 4: Commit** `test(spec-001): add locked acceptance tests for the external auditor`.
- [ ] **Step 5: External review of the tests.** Run `scripts/external-review.sh` on that commit, focused on whether the tests can be satisfied without cheating, and whether they over-constrain the implementation. Apply the findings and commit them.
- [ ] **Step 6: HUMAN STEP — the owner declares SPEC-001's objective.**
  - Show the owner the contract, and propose a possible wording **in the conversation only**.
  - Write the owner's words verbatim into `## Human verification` and set `status: ready`.
  - Do not proceed without them.
- [ ] **Step 7: Verify.**
  - `node -e` parses the spec without errors.
  - `nyitl run --dry-run` lists SPEC-001 as runnable, and the preflight passes.
  - `npm test` stays green, since SPEC-001 is `ready` and not selected.
- [ ] **Step 8: Commit** `docs(spec-001): record the owner's verification objective and mark it ready`.

### Task 23: Opt-in adapter smoke tests

**Files:** Create `tests/smoke/adapters.smoke.mjs`.

Each test is skipped unless `NYITL_SMOKE=1` and the CLI exists. They spend real tokens, so **ask the owner before running them**. The tests:
- **claude:** in a temp repo, the prompt `create hello.txt containing hi` with a verify command `pnpm test:address`-style. Pins that the `Bash(...)` rule with `:` is accepted and that usage parses.
- **agy:** a prompt asking to create a file, with the generated `--settings`. Pins the stdin vs file delivery, the settings shape and the JSON usage fields.
- **codex:** the same. Pins the JSONL usage event.

- [ ] **Step 1: Write the smoke tests.**
- [ ] **Step 2: Check that they skip by default.** `npm run smoke` passes with every test skipped.
- [ ] **Step 3: HUMAN STEP.** With the owner's OK, run `NYITL_SMOKE=1 npm run smoke`. Fix the argv or parsers in Task 8's modules if they fail, and add the observed output as fixtures to `adapters.test.mjs`.
- [ ] **Step 4: Commit** `test(smoke): pin adapter flags and usage parsing against real CLIs`.
- [ ] **Step 5: External review.**

### Task 24: README and final verification

**Files:** Modify `README.md`.

- [ ] **Step 1: Write the README.**
  - What nyitl is (link to `MANIFESTO.md`).
  - Install (`npm install`, `npm link`).
  - Quick start: `nyitl init`, write a spec and its objective, commit, `nyitl run --dry-run`, `nyitl run`, `nyitl verify`.
  - Exit codes; the `.nyitl/` layout; the declared limits (not an OS sandbox; the residual test-runner risk; human honesty in verification).
  - The status of SPEC-001…006, and the license.
- [ ] **Step 2: Verify.** Run `npm test && npm run typecheck && npm run smoke`. Expected: all pass; the smoke tests skip.
- [ ] **Step 3: Dogfood check.** `node packages/cli/bin/nyitl.mjs run --dry-run`: SPEC-001 is runnable, the budgets are shown and the preflight is OK.
- [ ] **Step 4: Commit** `docs: write README`.
- [ ] **Step 5: Whole-branch external review.** Run `scripts/external-review.sh --design 3396afe "Task 24: README and final verification"`. If the prompt is too large for `agy`, review package by package (`packages/core/src`, `packages/cli`, `specs`, `tests`) with the same flags. Apply the findings.
- [ ] **Step 6: Hand back to the owner.**
  - The next steps are theirs: merge `feat/bootstrap-core`; run the metrima trial (design §5.16) together; declare SPEC-000's objective; tag `v0.1.0-bootstrap` after their verification.
  - Do not tag or merge.

---

## Plan review record

- **Gemini 4 Neon XHigh, round 1:** 20 findings (10 high, 10 medium).
  - **19 accepted.** Among them:
    - SPEC-001 is created as a draft in Task 21;
    - the pass/closure boundary and receipt hand-off;
    - the side-effect breaker;
    - case-only renames on APFS;
    - inlined SPEC-001 fakes and `resultText`;
    - `signArgs`;
    - the paused path;
    - `reconcileVerifying` ordering;
    - `tamper.watch` globs and `run.lock`;
    - `index.mjs` exports;
    - unknown usage;
    - a read-only dry-run preflight;
    - retry breakers;
    - runner edge cases;
    - `fullDiff` and verify tests;
    - `rewriteStatusLine`;
    - the test harness on macOS;
    - the review script;
    - signature and numstat traps.
  - **1 rejected:** "`git rev-parse --git-path hooks` ignores `core.hooksPath`". On git 2.56 it returns the configured path (verified on 2026-11-23), and Task 10's test pins it.
- **Gemini 4 Neon XHigh, round 2** (checking the round-1 fixes): the rejection was confirmed, and 9 high-severity findings were all accepted:
  - crash recovery no longer trips on its own lock takeover (`ignoreLock`), and leftover `active-iteration.json` is cleaned during `closing`;
  - `roundNullUsage` is reset on reopen;
  - the SPEC-000 stub test asserts only `skip`, so SPEC-001 and SPEC-003 can replace the stubs;
  - `ResolvedConfig` includes `auditor.timeout_ms` with loose option types;
  - `run` validates, checks cleanliness and runs the preflight before writing anything;
  - closure receipts on `retry` and `fatal` carry `fail` and a signature;
  - `authorIdent` uses `user.useConfigOnly`;
  - `codex` output is parsed from the full stdout, and model flags are forwarded only when set;
  - auditor edits are undone to the pre-audit tree, keeping the builder's uncommitted work.
