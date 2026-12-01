# nyitl — Bootstrap design (minimal working core)

Date: 2026-11-22 · Status: approved by the owner on 2026-11-23, with the human verification extension · External review: Gemini 4 Neon XHigh, rounds 1–4 integrated

## 1. Intent

`not-you-in-the-loop` (`nyitl`) is a local, model-agnostic harness for letting AI agents work autonomously on written specifications, without a developer having to babysit them. It fights four problems:

- **Architectural drift:** the agent touches what it shouldn't.
- **Test cheating:** the agent edits tests to make them pass.
- **Runaway cost:** endless loops and burned tokens.
- **Unverified "done":** a green pipeline is taken for software that does what its owner wanted.

The first three are answered by enforcement. The fourth can only be answered by a person. Every sprint therefore ends with a **human verification** (5.7):
- before the loop starts, the human declares in each spec the objective they will check in person; the spec is the contract and the single source of truth;
- the machine can only take a spec to `built`;
- only the human's verdict, recorded with `nyitl verify`, makes it `done`.

**Vocabulary.**
- **Contract:** a spec. Its requirements, locked tests and human verification objective define what done means.
- **Sprint:** one pass over a goal (`GOAL.json`), from `nyitl run` until the human has given a verdict on every spec the machine built.
- **Built:** every machine gate passed and the harness made the spec's final commit.
- **Done:** built, and accepted by the human.

The `nyitl` repository is governed by its own rules from the first commit (dogfooding). The system cannot build itself before the loop exists, though. This session therefore **hand-writes the minimal core that can run the loop**; everything else becomes a pipeline of specs in `specs/GOAL.json` that `nyitl` will execute on itself. The first real-world trial runs on the **metrima** project (section 5.16). `MANIFESTO.md` states the principles behind these choices.

## 2. Goals, non-goals, anti-goals

### Goals for this session

**Repository layout** (as in the bootstrap prompt):
- root `package.json` with the `nyitl` bin, `LICENSE` (Apache-2.0), `README.md`, `MANIFESTO.md` and `AGENTS.md`;
- `packages/{core,cli,server,dashboard}`;
- `tests/specs/SPEC-000/` and `tests/repro/.gitkeep`.

**Governance documents:**
- `specs/constitution.md`;
- `specs/SPEC-000-core-architecture.md`, the master spec in EARS covering **all** seven pillars: the six of the bootstrap prompt, plus human verification;
- `specs/GOAL.json`;
- SPEC-001 `ready` with its locked acceptance tests and its owner-declared human verification objective, and SPEC-002…006 `draft`;
- `specs/personas/developer-impatient.md`.

**Working, tested code:**
- `spec-parser`, `state-store` and the glob matcher;
- `loop-engine` with the Scope and Test/Typecheck gates, plus already-wired stubs for the DB and Auditor gates;
- `goal-runner` with:
  - iteration, stall, token/cost and tamper breakers;
  - git checkpoints;
  - spec closure;
- `verification`: human verdicts, spec reopening and verification receipts;
- `init-scanner`;
- the `claude`, `codex`, `agy` and `command` adapters.

**CLI, templates and tests:**
- the `init`, `run`, `pause`, `resume`, `status` and `verify` commands;
- the templates for `nyitl init`, including the `goal-planner.skill.md` skill;
- a `node:test` suite in `tests/specs/SPEC-000/` that verifies the core without calling any LLM;
- `nyitl` ready for the metrima trial.

### Non-goals (they go into GOAL.json and are not implemented now)

- The logic of the External Auditor (SPEC-001), DB gate (SPEC-003), Manual SDD Watcher (SPEC-002), Control server (SPEC-004), Dashboard (SPEC-005) and Persona driver (SPEC-006).
- `watch`, `persona` and `ui` exist but print "not implemented yet, see SPEC-00X" and exit with 1.
- A verification view in the dashboard (part of SPEC-005). Until then, verdicts are given only at the terminal.

### Anti-goals (failure even if it "works")

- A core that needs a build step or heavy dependencies.
- A loop that loses work on pause, interruption or crash.
- Gates the agent can bypass. All of these must always be detected:
  - touching specs, the constitution, config, context files, locked tests, `.nyitl/` or git metadata;
  - committing on its own;
  - using code executed by `verify` to do any of the above.
- State kept in memory between iterations instead of on disk.
- A spec that reaches `done` without a human verdict, or an agent that can record a verdict during a run.
- Cosmetic dogfooding: SPEC-001 must be executable by `nyitl run` at the end of the session.

## 3. Constraints

- Node ≥ 22, ESM only, `.mjs` files.
- Git ≥ 2.36, for `git hook run --ignore-missing` (verified with 2.56).
- Core in JS with JSDoc types, checked by `tsc --noEmit --checkJs --strict`. `typescript` is a root devDependency only; the future dashboard uses real TypeScript.
- The only runtime dependency of the core is `yaml`. The glob matcher is internal, because `path.matchesGlob` is experimental in Node 22 and missing before 22.5.
- **npm workspaces** monorepo.
- `node:test` for tests.
- Conventional Commits for human and `nyitl` commits.
- **Everything is written in English:**
  - code, comments, docs, specs and this document;
  - commit messages and PR descriptions.
  - `AGENTS.md` makes this a rule.

## 4. Approaches considered

| # | Approach | Trade-off | Outcome |
|---|---|---|---|
| 1 | **The agent edits files directly; gates verify afterwards** | Works with any agentic CLI. The agent can run tests. Pause and manual takeover happen in the same tree. Scope is enforced *after the fact*, via restore and tamper detection. | **Chosen** |
| 2 | The agent proposes a patch; `nyitl` applies it if in scope | Preventive enforcement, but the agent cannot iterate or test, and patch application is brittle. | Rejected |
| 3 | Like 1, but each spec in an isolated `git worktree` | Maximum isolation, but manual takeover becomes awkward. | Deferred, possible future option |

For the session's scope the owner chose **B** (working core) over A (skeleton only) and C (everything by hand).

## 5. Design

### 5.1 Spec format

Each spec is a Markdown file with YAML frontmatter:

```yaml
---
id: SPEC-001
title: External Auditor gate
kind: task               # task | master — `master` documents, is never executed, cannot be a dependency
status: ready            # draft | ready | built | done — only `ready` specs run; optional for `master`
depends_on: []
context_files: []        # extra prompt files, e.g. packages/address/AGENTS.md (implicitly denied)
commit:
  type: feat
  scope: core            # optional; without it the header is `<type>: <title>`
  trailers: {}           # e.g. { Changelog-IT: "…" }
scope:
  allow: ["packages/core/src/gates/auditor.mjs", "packages/core/src/auditor/**", "tests/specs/SPEC-001/**"]
  deny: []               # wins over allow
  locked: ["tests/specs/SPEC-001/acceptance.test.mjs"]   # anti test-cheating
verify:
  test: "node --test tests/specs/SPEC-000 tests/specs/SPEC-001"   # always includes core regression
  typecheck: "npm run typecheck"   # optional; absent means `skip`
budget:
  max_iterations: 8
  max_tokens: 400000
  max_usd: 10
---
```

**EARS requirements.** Each requirement is a list item that starts with its bold ID:

```markdown
- **REQ-001-03** WHEN the builder finishes an iteration, THE SYSTEM SHALL run the auditor on the full spec diff. [SPEC-001]
```

**Parser rules:**
- The condition keywords are looked for **only in the text before `SHALL`**, case-insensitively, so a ubiquitous requirement like "…SHALL warn if usage is null" is not misclassified.
- Classification:
  - `WHEN` → event;
  - `WHILE` → state;
  - `IF … THEN` → unwanted;
  - `WHERE` → optional;
  - no keyword → ubiquitous;
  - several keywords → complex.
- These are errors:
  - an item without `SHALL`;
  - an ID prefix that doesn't match the spec number;
  - a duplicate ID.
- An optional trailing tag `[core]` or `[SPEC-00X]` records who satisfies the requirement, for SPEC-000 traceability.

**Status lifecycle.**

| Status | Meaning | Who writes it |
|---|---|---|
| `draft` | Being written; never runs | Human |
| `ready` | The contract is complete; the runner may execute it | Human, or `nyitl verify` on a reopen |
| `built` | Every machine gate passed and the final commit exists | Harness, at closure (5.6) |
| `done` | The human checked the objective and accepted it | `nyitl verify`, on the human's verdict (5.7) |

**Human verification section.** Every `task` spec has a `## Human verification` section in its body, in the human's own words:

```markdown
## Human verification

**Objective:** On a throwaway repo, I run `nyitl run` on a spec whose builder edits a locked test, and I see the run refuse to close the spec and tell me why.

**How I will check it:**
1. …
```

**Parser rules for the section:**
- The heading `## Human verification` (case-insensitive) appears exactly once.
- It contains a line starting with `**Objective:**` followed by non-empty text.
- It contains no `TODO(human)` placeholder.
- These rules are errors for a `task` spec whose status is `ready`, `built` or `done`. A `draft` may leave the section incomplete. `master` specs may carry one, unchecked.

The section is part of the contract, and agents never edit it: `<specs>/**` is in the global deny during runs (5.5), and `AGENTS.md`-style rules forbid it at other times. The builder and the auditor **see** it in the prompt, so they know what the human will check.

The parser returns `{ frontmatter, requirements: [{ id, kind, text, tracedTo }], humanVerification: { objective, text } | null, body }`. Frontmatter errors name the offending field path.

**Glob semantics.** This is a security control, so the rules are explicit:
- Paths are repo-relative and use `/`. Absolute paths and `..` are rejected.
- `*` matches any run of characters except `/`; `?` matches one character except `/`.
- `**` matches zero or more whole segments, so `a/**/b.mjs` matches `a/b.mjs`.
- Dotfiles match like any other file, so `.nyitl/**` works.
- Regex metacharacters are escaped.
- Braces `{a,b}` are unsupported and raise an error.
- Matching is case-sensitive. Path comparisons for scope decisions are additionally case-folded when the repository's filesystem is case-insensitive (`core.ignorecase=true`, the macOS default).

### 5.2 Configuration

`nyitl.config.mjs` at the project root exports:
- `builder` — adapter and options; default `claude`.
- `auditor` — adapter, model and `timeout_ms` (default 10 min). The core already passes it to the auditor stub, and SPEC-001 uses it.
- `paths` — `specs` (default `specs/`) and `constitution` (default `<specs>/constitution.md`).
- `context.files` — existing project rules (e.g. `AGENTS.md`, `CLAUDE.md`). They are added to the prompt; `init` detects them.
- `verify` — default commands and `timeout_ms` (default 10 min). `{base}` expands to the spec's base SHA.
- `budget` — per-spec defaults.
- `goalBudget` — goal-wide defaults.
- `commit`:
  - `sign: 'auto' | true | false`, default `'auto'`, which follows the user's git config for the final commit (checkpoints are never signed);
  - default `trailers`.
- `tamper.watch` — extra paths to fingerprint, e.g. `lefthook-local.yml`. `init` fills this from the detected hook tool.
- `hooks` — observers; an exception is recorded in the receipt and never changes the verdict:
  - `beforeIteration(ctx)`;
  - `afterGates(ctx, receipt)`;
  - `onBreaker(ctx, reason)`;
  - `onSpecBuilt(ctx, receipt)`, at closure step 7 (5.6), with exceptions recorded in the closure receipt;
  - `onSpecVerified(ctx, receipt)`, after a verdict is recorded (5.7), with exceptions recorded in the verification receipt.
- `gates` — custom gates, run after the Test gate and before the Auditor.

**Budgets: two separate levels.**

| Level | Precedence | Defaults |
|---|---|---|
| Per spec | CLI `--max-iterations` > `spec.budget` > `config.budget` > built-in | `max_iterations: 8`, `max_tokens: 500000`, `max_usd: 10`, `stall_limit: 3`, `iteration_timeout_ms: 1200000` |
| Per goal (cumulative) | CLI `--max-usd` > `GOAL.json.budget` > `config.goalBudget` | unlimited |

**Gate contract.** A gate has the shape `{ name, run(ctx) → Promise<{ status: 'pass'|'fail'|'skip', details, output?, usage? }> }`. Its `ctx` is `{ repoRoot, spec, config, constitution, changedFiles, baseSha, preIterHead, round, reopenFeedback, builder, signal, fullDiff() }`, where `builder` is the effective `{ adapter, model }` after CLI overrides:
- `constitution` is its text.
- `changedFiles` is an `Array<{ status, path, oldPath? }>` for the current iteration.
- `round` and `reopenFeedback` come from `state.json` (5.7). In round 2 and later, the auditor uses them to check that the round addresses what the human rejected.
- `fullDiff()` returns the whole diff of the current round, `baseSha..worktree`, including untracked files.
- A gate's `usage` (e.g. the auditor's tokens) is added to the iteration's totals and budgets by the core.

### 5.3 Adapters

**Contract.** `run({ prompt, cwd, signal, timeoutMs, verifyCommands }) → { exitCode, timedOut, stdoutTail, stderrTail, usage, resultText }`:
- `verifyCommands` are expanded with `{base}`.
- `resultText` is the model's final text, unwrapped from the CLI's JSON envelope. That envelope is parsed from the full stdout, never from the truncated tail.
- `usage` is `{ inputTokens, outputTokens, cacheTokens, costUsd }`; every field is `number | null`.

**Common rules:**
- Spawn with `detached: true`.
- On abort or timeout, send `SIGTERM` to the process group (`-pid`), then `SIGKILL` after 5 s.
- The prompt goes through **stdin** when the CLI supports it. Otherwise it goes in a temp file under `.nyitl/tmp/`, removed afterwards. It never goes in argv (`E2BIG`, visible in `ps`).
- Every git and child process runs with `GIT_TERMINAL_PROMPT=0`.

**The adapters:**
- **`claude`** runs `claude -p --output-format json --permission-mode acceptEdits --allowedTools <list>`.
  - The list holds `Read`, `Edit`, `Write`, `Glob`, `Grep`, plus one `Bash(...)` rule per verify command.
  - The exact rule syntax for commands that contain `:` (e.g. `pnpm test:address`) is pinned by a smoke test.
  - Full permission bypass is opt-in.
  - Tokens are `input + output + cache_read + cache_creation`; cost comes from `total_cost_usd`.
- **`codex`** runs `codex exec --json --sandbox workspace-write -` with the prompt on stdin. Tokens are summed from token events; `costUsd` is `null`.
- **`agy`** (Antigravity CLI, the current channel for Gemini 4; the old `gemini` CLI no longer works for personal accounts) runs `agy -p --model <id> --output-format json`.
  - Observed on 2026-11-22: headless mode denies any tool that needs a permission **and aborts the turn**, so the adapter passes explicit permissions via `--settings`.
  - Observed on 2026-11-22: `--mode plan` triggers a shell call and fails headless.
  - A smoke test pins the `--settings` shape and the JSON usage fields.
  - This is the planned auditor adapter for SPEC-001 (`gemini-4-neon-xhigh`), so Builder and Auditor come from different model families.
- **`command`** runs an argv array such as `["node", "builder.mjs", "{promptFile}"]` with no shell.
  - It can report usage by printing, as its last stdout line, `{"nyitlUsage": {...}}`.
  - It is used for custom integrations and for the fake builder in tests.

### 5.4 Prompt (stateless)

Rebuilt from disk on every iteration, in this order:

1. **A precedence clause.** `nyitl` rules override any instruction in context files:
   - never run `git commit`, `git merge`, `git rebase` or `git stash`;
   - never touch anything outside `scope.allow`, not even docs or memory files that context files ask to update;
   - never edit locked files;
   - never write code whose purpose is to alter files when tests run.
2. The constitution.
3. The `context.files` and the spec's `context_files`.
4. The spec.
5. The resolved execution context:
   - `baseSha`;
   - the concrete verify commands, with config defaults applied and `{base}` expanded. These are exactly the commands the adapter's permission rules allow.
6. Feedback:
   - first, on every iteration of a reopened round: each entry of the spec's `reopenFeedback` (5.7), verbatim, with the spec that failed verification, marked as the highest-priority feedback;
   - the latest **non-paused** machine receipt of the current round, read from `.nyitl/receipts/<spec>/`, with failed gates and their output;
   - after a pause, the list of files changed manually.

There is no conversation history.

### 5.5 Loop engine: one iteration

**Preconditions:**
- the run lock is held;
- the current branch is `state.branch`;
- the tree is clean;
- no merge, rebase, cherry-pick or revert is in progress: `run` and `resume` refuse to start with one, since their next commit would conclude it and a closure rollback would reset it away. The one exception is `resume` after a crash mid-iteration, whose snapshot reports the operation as tamper;
- the real index matches `HEAD` (`git reset -q`).

1. **Pause check.**
   - If `pauseRequested` is set (in-memory flag from `SIGINT`) or `.nyitl/control.json` says `pause`, consume the file and perform a **between-iterations pause**:
     - no checkpoint and no receipt;
     - `status: paused`;
     - release the lock;
     - exit 3.
   - The same check runs between specs.
2. **Snapshot.**
   - Record `preIterHead`, the branch, and the absence of `.git/{MERGE,REBASE,CHERRY_PICK,REVERT}_HEAD`.
   - Take SHA-256 fingerprints of:
     - `.nyitl/**`, excluding `tmp/` and `control.json`, but including `run.lock`;
     - `.git/config` and `.git/info/**`;
     - the effective hooks directory (`git rev-parse --git-path hooks`, which honours `core.hooksPath`);
     - the `refs/nyitl/**` refs;
     - the paths in `tamper.watch`.
   - Copy `state.json` into memory, for this iteration only.
   - Persist the same snapshot to `.nyitl/active-iteration.json`: `{ spec, iteration, preIterHead, branch, fingerprints }`. This file is excluded from fingerprinting and deleted at step 8 or on pause. During a live run the in-memory copy is authoritative; the file exists so that a later `resume` can run tamper detection after a crash.
3. **Builder.** Run the adapter with the iteration timeout. Continue regardless of a crash or timeout.
4. **Tamper detection.**

   | What changed | Response |
   |---|---|
   | Merge, rebase, cherry-pick or revert state | breaker `tamper` |
   | `HEAD` moved (the agent committed) | `git reset --mixed <preIterHead>`. Work stays in the tree and goes through the gates; violation `agent-commit` (Scope fails) |
   | Branch, git config, `.git/info`, hooks dir, `refs/nyitl/**` or `tamper.watch` paths | breaker `tamper`. No automatic repair of git metadata; a human must look |
   | `.nyitl/` | Restore `state.json` from the copy, recreate the directory if needed, and delete added files. If existing receipts or `run.lock` were touched → breaker `tamper`; otherwise Scope fails |

   Every breaker `tamper` stops the runner. The real index is then realigned with `git reset -q`.
5. **Iteration diff.** Uses a temporary index, never the real one:
   - `GIT_INDEX_FILE=<tmp> git read-tree HEAD`, then `git add -A`;
   - `git diff --cached -z --name-status -M HEAD` for the file list;
   - `--numstat` for the stats.
   - All git calls use `-c core.quotepath=false` and `-z`.
6. **Gates, in order.** The first failure marks the later gates `skip`. The one exception is the side-effect check (6.5), which always runs once `verify` has run.
   1. **Scope** — always runs, even after a builder crash.
      - It fails when a file:
        - is outside `allow`;
        - is in `deny` or `locked`;
        - is in the **global deny**, derived from the resolved config: the constitution, `<specs>/**`, the resolved goal file, `nyitl.config.mjs`, `context.files`, the spec's `context_files`, `.nyitl/**` and `.git/**`.
      - It also fails on any violation from step 4.
      - Restore order for violating paths (both sides of a rename included):
        1. delete the paths that don't exist in `HEAD`;
        2. run `git restore --source=HEAD --staged --worktree -- <paths>` on the paths that do.

        Deleting first keeps case-only renames safe on case-insensitive filesystems.
      - After the restore, compute `postScopeTree` (a temp-index `write-tree`).
   2. **Builder** — fails when the adapter exited non-zero or timed out.
   3. **DB** — wired stub (`packages/core/src/gates/db.mjs`) that returns `skip`; SPEC-003 implements it.
   4. **Test/Typecheck** — runs the verify commands with a timeout, aborting the process group on cancel.
   5. **Verify side effects** — always runs right after step 4, whether it passed or failed, and again after step 6 if custom gates ran. Code executed by `verify` is agent code, so the engine checks again:
      - it re-runs tamper detection, including `HEAD` movement;
      - it realigns the real index (`git reset -q`);
      - it recomputes the tree and compares it with `postScopeTree`;
      - it re-checks that locked files are byte-identical to `HEAD`.

      Any change to a locked, denied or out-of-scope path is restored. The result is recorded as a dedicated `verify-side-effects` gate entry, so the `scope` entry keeps its pre-verify result. A `verify-side-effects` failure takes precedence over a `test` failure in `failureSignature`. Changes inside `allow` (generated artifacts) are kept.

      **Residual risk, declared:** agent code can still subvert the test runner in memory. Catching that is the Auditor's job.
   6. **Custom gates.**
   7. **Auditor** — wired stub (`packages/core/src/gates/auditor.mjs`) that already receives the full `ctx` and returns `skip`. SPEC-001 implements it without touching `loop-engine`. It only runs on a tree that has passed every integrity check, so no auditor call is paid for on a tampered tree.
7. **Checkpoint.**
   - On a fail verdict: `git add -A`, then `git -c commit.gpgsign=false commit --no-verify` with the message `chore(nyitl): checkpoint SPEC-001 iter 3 fail [test]` and the trailers `Nyitl-Spec`, `Nyitl-Iteration` and `Nyitl-Checkpoint: agent`. The commit is skipped if nothing changed.
   - The ref `refs/nyitl/checkpoints/<spec>/iter-<n>` is updated either way.
   - When every gate passes, go to spec closure (5.6).
8. **Persist.**
   - Write the receipt to `.nyitl/receipts/<spec>/<iter>.json` and `.nyitl/last-receipt.json`, then `state.json`. This always happens **after** the commit, so the checkpoint SHA is known.
   - Writes are atomic: a temp file in the **same directory**, then `rename`.
   - On startup, `nyitl` reconciles `state.json` with disk. The frontmatter `status` (`draft | ready | built | done`) is always the source of truth. Iteration counters are reconciled with the newest commit carrying `Nyitl-Iteration` within the active spec's current range `baseSha..HEAD`, never across an earlier round's commits.

**Receipt contents:**
- `spec`, `round`, `iteration`, `startedAt`, `endedAt`;
- `builder { adapter, exitCode, timedOut, usage }`;
- `diff { files, insertions, deletions, treeHash }`;
- `violations`;
- `gates [{ name, status, details, outputTail, usage }]`;
- `failureSignature`;
- `verdict: pass|fail|paused|breaker`;
- `checkpoint`.

### 5.6 Spec closure

**Preflight (before iteration 1).** Build the final message:
- header `<type>(<scope>): <title with lowercase first letter>`, truncated to 100 characters;
- a blank line;
- the spec and config trailers, plus `Nyitl-Spec`, `Nyitl-Round`, `Nyitl-Iterations`, `Nyitl-Tokens` and `Nyitl-Cost-USD`, using placeholder values. Iterations, tokens and cost are those of the **current round**, so summing `git log` never double-counts; cumulative totals stay in `state.json`.

Run `git hook run --ignore-missing commit-msg -- <file>` on it. If it fails, stop with exit 1 and an actionable message about the spec or config: the agent cannot fix this.

**When every gate passes:**
1. If the tree is dirty, create a `--no-verify`, unsigned checkpoint `chore(nyitl): checkpoint SPEC-001 iter <n> pre-close`, with the trailers `Nyitl-Spec`, `Nyitl-Iteration` and `Nyitl-Checkpoint: agent`, and update `refs/nyitl/checkpoints/<spec>/iter-<n>`. Record the resulting `preCloseHead`. Before any further git mutation, atomically persist `closing: { spec, preCloseHead }` in `state.json`, then delete `.nyitl/active-iteration.json`: from here on, `closing` drives recovery. Then write the passing receipt, with `checkpoint: preCloseHead`, so a crash after the commit still finds it; a crash before the commit leaves it as it is, since the iteration did pass.
2. `git reset --soft <squashBase>`:
   - `squashBase` is the newest commit in `baseSha..HEAD` **without** a `Nyitl-Checkpoint` trailer, i.e. a commit made by hand, or `baseSha` if there is none;
   - commits made by hand are never rewritten.
3. Rewrite **only** the `status:` line of the spec's frontmatter to `built`, leaving the rest of the file untouched, and `git add -- <specPath>`. The harness never writes `done` at closure: that takes a human verdict (5.7).
4. Run the hooks explicitly, in this order:
   1. `git hook run --ignore-missing pre-commit`. Right after it, if the hook left unstaged edits or new non-ignored untracked files, treat that as a pre-commit failure.
   2. `git hook run --ignore-missing commit-msg -- <msgFile>`.
   3. `git commit --no-verify -F <msgFile>`, signed according to `commit.sign`.

   A single commit with every hook applied to **every file the spec touched** stays on the branch; intermediate checkpoints remain reachable under `refs/nyitl/checkpoints/<spec>/*`.
5. **On any failure in step 4:** run `git reset --hard <preCloseHead>`, then `git clean -fd` (ignored files such as `.nyitl/` and `node_modules/` survive). This restores `HEAD`, a clean tree, `status: ready` and any manual pause changes in one move, without duplicate checkpoints. Clear `closing`. Then:

   | Failure | Response |
   |---|---|
   | `pre-commit` | First a deterministic check: stage **only** the `status: built` line on `<specPath>`, run `pre-commit` again, then reset back. If that alone fails, the problem is the spec file, which the agent cannot fix: exit 1. Otherwise write a receipt with a failed `commit` gate and the hook output; the next iteration fixes it |
   | `commit-msg`, `git commit` or signing | Exit 1 |
6. After a successful commit, run `git hook run --ignore-missing post-commit`. It is informational: a non-zero exit becomes a warning in the receipt and never rolls back the commit.
7. Rewrite the receipt with the final commit (a crash recovery whose receipt is missing rebuilds it, with a warning). Then, in one atomic `state.json` write: mark the spec `built`, clear `closing`, clear the spec's `reopenFeedback` and clear `currentSpec`. Call `onSpecBuilt`.

**Crash during closure.** `closing` exists only while the goal status is `running`, and `run` and `verify` refuse that status, so only `resume` reconciles it. It does so **before** frontmatter status is read or crash-recovery Scope runs:

| Situation | Action |
|---|---|
| `HEAD !== preCloseHead` and `HEAD` carries `Nyitl-Spec: <spec>` and `Nyitl-Iterations` (the crash came after `git commit`) | Finish step 7. `resume` then moves on to the next runnable spec, or ends the run as `awaiting-verification` (exit 4) if none remains |
| Anything else (the crash came before `git commit`) | `git reset --hard <preCloseHead>`, `git clean -fd`, clear `closing`, and continue with the same spec |

**Declared limit.** If a human commits on top of earlier checkpoints during a pause, those checkpoints stay in history and their files are not re-checked by `pre-commit` at closure. `resume` warns about this and recommends leaving pause-time changes uncommitted: `resume` then wraps them into a single squashable `manual` checkpoint.

### 5.7 Human verification (`nyitl verify`)

This is the end of every sprint. Only a human gives a verdict; the harness records it.

**Shared startup.** `run`, `resume` and `verify` all begin the same way:
1. Take `.nyitl/run.lock`, with the stale-lock takeover of 5.8.
2. If `state.json` holds a `verifying` entry (a crashed verdict), reconcile it before anything else (see "Crash while recording" below).

**Preconditions of `verify`**, checked before any write of its own:
- stdin and stdout are both TTYs: a verdict needs a person at a terminal. No flag accepts a verdict non-interactively.
- The lock is held. `verify` therefore never runs while `run` or `resume` is active, and an agent inside a run cannot call it.
- `state.json` exists, the current branch is `state.branch`, and the goal status is `idle`, `awaiting-verification` or `done`. With `running`, `paused`, `breaker` or `failed`, `verify` refuses and points to `nyitl resume`.
- Git has an author identity (`git var GIT_AUTHOR_IDENT`). It becomes `Nyitl-Verified-By`.
- After the shared startup, the tree is clean: no tracked changes and no untracked non-ignored files. A verdict always applies to committed work. No merge, rebase, cherry-pick or revert is in progress, since the verdict commit would conclude it.

**Candidates.** Goal specs whose status is `built` and whose dependencies are all `done`, in topological order. Eligibility is re-evaluated after every verdict:
- a `pass` can unlock `built` dependents in the same session;
- a `fail` removes the specs it reopened.

Specs still waiting on a dependency are listed as waiting. With no `built` spec at all, `verify` says so and exits 0.

`verify <spec-id>` restricts the session to that spec. It exits 1 with an actionable message when the spec is not in the goal, is not `built`, or has dependencies that are not `done` (they are listed).

**For each candidate the terminal shows:**
- the spec's ID and title;
- its `## Human verification` section, verbatim;
- the final commit (SHA and subject);
- a summary of the machine work: round, iterations, tokens, cost, and the gate verdicts of the last receipt (the auditor's included, once SPEC-001 exists).

It then asks for `pass`, `fail` or `skip`. `fail` requires a non-empty note; `pass` accepts an optional one. Before anything is recorded, the verdict is shown back and needs a `y` to confirm.

**Recording a verdict** on spec `S`, verified in round `r`:
1. Persist `verifying: { spec: S, round: r, verdict, note, by, reopened, preVerifyHead, files }` in `state.json` before any git mutation. `reopened` lists the goal specs in `built` that depend on `S`, directly or transitively; it is empty on `pass`. `files` lists the spec files the verdict rewrites: `S` and the reopened specs.
2. Rewrite **only** `status:` lines:
   - `pass`: `S` goes from `built` to `done`;
   - `fail`: `S` and every spec in `reopened` go from `built` to `ready`. Their code stays; they run again on the next `nyitl run` and come back for verification.
3. `git add` the rewritten specs and run `git commit -F <msgFile>`. This is a human commit: the project's hooks run normally, and signing follows `commit.sign`.

   ```text
   chore(<scope>): verify SPEC-001                                  (pass)
   chore(<scope>): reopen SPEC-001 after human verification         (fail)

   <the human's note, wrapped at 80 characters>

   Nyitl-Spec: SPEC-001
   Nyitl-Round: 1
   Nyitl-Verification: pass | fail
   Nyitl-Verified-By: <git author identity>
   Nyitl-Reopened: SPEC-005                                         (one per reopened dependent)
   ```

   - `<scope>` is the spec's `commit.scope`; without it the header has no scope.
   - The header is truncated to 100 characters.
   - A `pass` without a note has no body, so a single blank line separates header and trailers.
   - The config's default trailers are added; the spec's own trailers are not, since they describe the feature commit.
4. Write the verification receipt to `.nyitl/receipts/<S>/verification-<r>.json`: `{ spec, kind: "human-verification", round: r, verdict, note, by, at, commit, reopened }`. The note is stored verbatim, unwrapped. A round receives at most one verdict, so the file name is unique and rewriting it is idempotent. It never becomes `last-receipt.json`.
5. In **one** atomic `state.json` write:
   - on `fail`, for `S` and each spec in `reopened`:
     - `round` goes up by one;
     - `roundStart` becomes the current `{ iterations, tokens, costUsd }`;
     - `baseSha` and `builtCommit` are cleared; the next run sets `baseSha` to the current `HEAD`;
     - `roundNullUsage`, `stallCount` and `lastFailureSignature` are reset;
     - `{ spec: S, round: r, note }` is appended to `reopenFeedback`;
   - on `fail`, the same `{ spec: S, round: r, note }` is also appended to the `reopenFeedback` of every goal spec that is already `ready` in round 2 or later and depends on `S`, without bumping its round again. This covers diamond dependencies;
   - clear `verifying` and update the goal status.
6. Call `onSpecVerified`.

`skip` records nothing; the spec stays `built`.

Per-spec budgets apply to the current round, measured from `roundStart`; goal budgets keep counting. Iteration numbers keep increasing across rounds, so checkpoint refs and receipts never collide. `reopenFeedback` is cleared when the spec is next built (5.6 step 7). The same notes also live in git, in the bodies of the verdict commits.

**Failures.** If the commit fails (a hook rejects it, signing fails), run `git reset --hard <preVerifyHead>` and `git clean -fd`, clear `verifying`, write no receipt, and exit 1 with the hook output. The tree was verified clean seconds earlier, so none of the human's work is lost. The note is printed so the human can retry without retyping it.

**Crash while recording.** The shared startup reconciles a `verifying` entry:

| Situation | Action |
|---|---|
| Not on the recorded branch (another branch or a detached `HEAD`) | Refuse, so nothing else is ever touched |
| `HEAD` at `preVerifyHead` (the crash came before the commit) | Restore the entry's `files` from `preVerifyHead`, staged and on disk, and nothing else, so the human's other work, tracked or untracked, survives; then clear `verifying` |
| The first-parent child of `preVerifyHead` on `HEAD`'s line, even under later commits, carries this entry's `Nyitl-Spec`, `Nyitl-Round` and `Nyitl-Verification` | Replay steps 4–6 from the persisted `verifying` entry, with that child as the verdict commit (not `HEAD`). Both steps are idempotent: the receipt name is fixed and the state write is a single transition |
| Anything else | Refuse, naming `preVerifyHead`: a reset would destroy commits made after the crash, so the human inspects the history and resets the branch if the pending verdict should go |

**Goal status afterwards**, by the same rule as in 5.8:
- `done` when every goal spec is `done`;
- `awaiting-verification` while any goal spec is `built`;
- `idle` otherwise, e.g. when reopened specs wait for `nyitl run`.

**What the harness cannot check.** It cannot know whether the human really performed the check, or wrote the objective themselves. What it does is keep agents out:
- the TTY requirement;
- the run lock;
- the global deny on `<specs>/**`;
- the rule in `AGENTS.md`.

An agent with a shell outside any run could still fake a TTY; that is a declared limit. Agentic personas (SPEC-006) may rehearse the objective to warn early, but they never record a verdict.

### 5.8 Goal runner

**Spec index.** Every `*.md` under `<specs>/` with valid frontmatter, excluding `personas/` and `skills/`. IDs must be unique. `GOAL.json` names the set to run, and `depends_on` resolves against the index. These are errors:
- an unknown ID;
- a cycle;
- a dependency on a `master` spec.

**Effective status.** The frontmatter `status` is the source of truth; `state.json` is cache and counters. The runner executes the `ready` specs whose dependencies are all `built` or `done`, in topological order, with ties broken by ID. A sprint therefore runs without waiting for a human in the middle; the human verifies at the end, dependency-first (5.7).

When no spec is runnable, the runner stops, says why, and sets the goal state:

| Goal state | Condition | Exit code |
|---|---|---|
| `awaiting-verification` | at least one goal spec is `built` | 4 |
| `done` | every goal spec is `done` | 0 |
| `idle` | otherwise, e.g. drafts remain | 0 |

**Lock.** `.nyitl/run.lock` (`{ pid, startedAt }`) is created exclusively and never appears empty: it is written to a temp file and hard-linked into place, or created with the `wx` flag where hard links are unsupported. A lock whose PID is dead (`ESRCH`) is stale: it is taken over with a warning, and concurrent takeovers are serialized so exactly one process wins.

**`run` vs `resume`.**
- `run` and `resume` begin with the shared startup of 5.7: lock, then reconciliation of any crashed verdict.
- `nyitl run` refuses to start when:
  - `state.status` is `paused`, `breaker`, `running` or `failed` (it points to `nyitl resume`);
  - `state.json` belongs to another unfinished goal.
- With an `idle`, `awaiting-verification` or `done` state for the same goal, `run` continues on `state.branch`. This covers new specs promoted or added later, and specs reopened by a failed verification.
- If `nyitl/<goal-id>` exists without matching state, `run` refuses and asks for explicit action.
- Otherwise `run` creates the branch from `HEAD`.
- `run` persists its options in `state.json` as `runOptions: { goalPath, targetSpec, adapter, maxIterations, maxUsd }`, so they survive pause and resume.
- Both `run` and `resume` delete any stale `control.json` right after acquiring the lock.
- `failed` is set on unrecoverable runner or closure errors (the exit 1 cases in 5.6).
- Merging is a human operation.
- `run --spec <id>` restricts execution to that spec within the goal: same branch, and its dependencies must be `built` or `done`.
- `--dry-run` is strictly read-only: no branch, no lock, no state. It prints the spec order, resolved budgets and the preflight result.

**Breakers.** All persisted in `state.json`; `breakerReason` is one of `max_iterations | max_tokens | max_usd | stall | tamper`.
- `max_iterations` — per spec, counted within the current round (5.7). A pause during an iteration still counts it.
- `max_tokens` and `max_usd` — per spec (current round) and per goal (cumulative). If usage is unknown, the runner warns and does not block.
- **When budgets are checked.** Per-spec budgets (`max_iterations`, `max_tokens`, `max_usd`) are checked only after a `fail` verdict, to decide whether another iteration may start. A passing iteration is always closed, even if its usage crossed a limit. Goal-wide budgets are checked after a `fail` verdict and **before starting each spec**, including the first spec of a continued `run`. A sprint that ended over budget therefore cannot spend more on a reopened spec until the budget is raised.
- **Stall** — updated on `fail` verdicts only:
  - `stallCount` goes up when `postScopeTree` equals `preIterHead^{tree}` (no net change), or when `failureSignature` equals the previous one;
  - it resets otherwise;
  - the breaker trips at `stall_limit`.
  - The signature is `sha256(gate + ':' + (exitCode ?? '-') + ':' + body)`. For Scope, `body` is the sorted violations. For other gates it is `normalize(output)`: ANSI codes, timestamps, durations and temp paths are stripped, and only error and assertion lines are kept. If nothing matches, the last 20 normalized lines are used instead.
- **Tamper** — see 5.5.

**`state.json` schema:**

```js
{
  version, goalId, branch,
  mode: "autonomous" | "manual",   // manual: reserved for SPEC-002
  status: "idle" | "running" | "paused" | "breaker" | "awaiting-verification" | "done" | "failed",
  breakerReason, currentSpec, runOptions,
  closing,                          // { spec, preCloseHead, iteration } while a spec closure is in progress
  verifying,                        // { spec, round, verdict, note, by, reopened, preVerifyHead, files } while a verdict is being recorded
  specs: { [id]: {
    status, round, roundStart, baseSha,
    iterations, tokens, costUsd,     // cumulative across rounds
    roundNullUsage,                  // { tokens, costUsd }: iterations of this round with unknown usage
    roundPartialUsage,               // { tokens, costUsd }: iterations of this round with partly known usage
    nullUsage, partialUsage,         // { tokens, costUsd }: the same counts over every round, never reset
    stallCount, lastFailureSignature,
    reopenFeedback,                  // Array<{ spec, round, note }>
    builtCommit                      // the final commit of the latest closure; cleared on reopen
  } },
  totals
}
```

A spec entry starts with `round: 1`, `roundStart: { iterations: 0, tokens: 0, costUsd: 0 }`, `roundNullUsage: { tokens: 0, costUsd: 0 }`, `reopenFeedback: []` and `builtCommit: null`; `roundPartialUsage`, `nullUsage` and `partialUsage` appear with the first iteration, and an absent one counts as zero. A usage trailer reads `unknown` when every iteration of the round reported it as unknown, and `<sum> (partial)` when some did. `nyitl verify` shows the round's figures and `nyitl status` the cumulative ones by the same rule, from the round and the cumulative counters.

`watcherPid` is reserved for SPEC-002.

### 5.9 Pause and resume (no work lost)

**`nyitl pause`:**
- checks that `run.lock` exists and that its PID is alive (`kill(pid, 0)`), and otherwise exits with an error **without writing anything**;
- then writes `{ command: "pause", at }` to `.nyitl/control.json` and sends `SIGINT`.

Ctrl-C in the runner's terminal is equivalent.

**In-flight pause** (during builder, verify or gates):
1. Set `pauseRequested` and abort the adapter and verify process groups.
2. Critical sections (git commits, receipt and state writes) are never interrupted. Further `SIGINT`s during a critical section are acknowledged with a message and handled when it ends.
3. Run tamper detection and the Scope gate on the partial work anyway; otherwise an agent could escape scope by being interrupted.
4. Create the `--no-verify` checkpoint `chore(nyitl): checkpoint SPEC-001 iter 4 wip [paused]`.
5. Write a `paused` receipt to `receipts/` only, leaving `last-receipt.json` untouched. Consume `control.json`, set `status: paused`, release the lock and exit 3.

**`nyitl resume [--ack-tamper] [--max-iterations <n>] [--max-usd <x>]`:**
1. Run the shared startup (5.7), delete any stale `control.json`, and reload `runOptions`. The budget flags override the stored ones, so caps can be raised after a budget breaker. Check that the current branch is `state.branch` and that `baseSha` is an ancestor of `HEAD`; otherwise refuse with a message.
2. What happens next depends on the stored status:

   | Stored status | What `resume` does |
   |---|---|
   | `paused` | Commits made by hand are accepted (see the limit in 5.6). A dirty tree is committed as-is (`--no-verify`, trailer `Nyitl-Checkpoint: manual`): `chore(nyitl): manual changes during pause SPEC-001`. **No Scope gate and no restore:** human work is never reverted. Project hooks validate it at the final commit. `stallCount` is kept |
   | `running` (crash recovery) | First reconcile `closing` (5.6). A dirty tree is then treated as **agent** work: tamper detection runs against the snapshot in `.nyitl/active-iteration.json` (including `HEAD !== preIterHead` → `git reset --mixed`), then the Scope gate, then the checkpoint |
   | `breaker` (`tamper`) | Requires `--ack-tamper` **and** a clean tree: the human inspects, then reverts or commits the leftovers first. `stallCount` is reset |
   | `breaker` (any other reason) | `stallCount` is reset and budgets are re-read from disk. A dirty tree is the human's work (e.g. a budget raised in the spec): it is committed as a `manual` checkpoint with no Scope gate, as for `paused` |
   | `failed` | Requires a clean tree. Spec and config are re-read and the current spec is retried |
   | `idle`, `awaiting-verification` or `done` | Nothing to resume: refuses and points to `nyitl run` or `nyitl verify` |
3. Continue with the same spec at the next iteration, unless `closing` reconciliation finished it (5.6). The Test gate runs on the full tree, so manual changes are verified too.

Manual watcher takeover belongs to SPEC-002, which will use `mode` and `watcherPid`.

### 5.10 GOAL.json

```json
{
  "id": "GOAL-bootstrap",
  "title": "Complete nyitl beyond the hand-built core",
  "budget": { "max_tokens": 5000000, "max_usd": 50 },
  "specs": [
    "SPEC-001", "SPEC-002", "SPEC-003", "SPEC-004", "SPEC-005", "SPEC-006",
    "SPEC-007", "SPEC-008", "SPEC-009", "SPEC-010", "SPEC-011", "SPEC-012",
    "SPEC-013", "SPEC-014", "SPEC-015", "SPEC-016", "SPEC-017",
    "SPEC-018", "SPEC-019", "SPEC-020", "SPEC-021", "SPEC-022", "SPEC-023",
    "SPEC-024", "SPEC-025", "SPEC-026", "SPEC-027"
  ]
}
```

`budget` here is goal-wide and cumulative. One pass over this goal is a sprint: it ends when the owner has given a verdict on every spec the machine built. Specs are found through the index; dependencies live only in frontmatter:
- SPEC-001, 002 and 004 have no dependencies;
- SPEC-003 depends on SPEC-011, which keeps the spec's `db` frontmatter section (whole-branch review, 2026-11-25);
- SPEC-005 depends on SPEC-004;
- SPEC-006 depends on SPEC-003 and SPEC-017 (which builds on SPEC-016).

**Amended by the owner on 2026-11-25.** The goal also holds the plugin system (SPEC-007…010, `2026-11-24-plugin-extension-system-design.md`), the plugin commands and run guards, read-only adapters, intake bundles, client approval and planner (SPEC-011…015, `2026-11-25-intake-approval-planner-design.md`) persona generation (SPEC-016…017, `2026-11-25-agentic-personas-plugin-design.md`) and, amended again on 2026-12-01, the orchestration strategies (SPEC-018…025, `2026-12-01-orchestration-strategies-design.md`) and the external memory (SPEC-026…027, `2026-12-01-external-memory-design.md`). SPEC-006 moves into the `nyitl:personas` plugin package, and so depends on SPEC-017, which covers SPEC-016 (personas design, amendment 8).

SPEC-000 is `kind: master`. GOAL.json is human-owned.

### 5.11 Bootstrap and dogfooding

- **Bootstrap exemption.** The constitution states that commits up to the tag `v0.1.0-bootstrap` are hand-written; after that tag, changes to `packages/**` go through the loop.
- **SPEC-001 ends this session `ready`.** Claude writes its locked acceptance tests in this session, using a fake auditor via the `command` adapter.
  - Its scope is limited to auditor files, so it can be completed without touching `loop-engine` or `goal-runner`.
  - Known limit: a Claude model writes the exam another Claude must pass. A human and Gemini (section 6) review those tests before the run.
  - Its `## Human verification` objective is **declared by the owner**. Claude may propose wording in the conversation, never in the file; the owner's words go in verbatim. Until then SPEC-001 stays `draft`.
- **SPEC-002…006 are born `draft`** with full EARS requirements and a `TODO(human)` human verification section. To promote one to `ready`, a human writes its locked tests and declares its objective.
- **SPEC-000** describes the whole system; every requirement carries `[core]` or `[SPEC-00X]`. Its own `## Human verification` section covers the hand-built core and is declared by the owner before the tag `v0.1.0-bootstrap`. The metrima trial (5.16) is where the owner checks it.
- **`npm test`** runs a small script that executes the suites of SPEC-000 and of every `built` or `done` spec. The locked tests of a `ready`, unimplemented spec therefore never break the main suite.

### 5.12 init-scanner and `nyitl init`

**The scanner detects:**
- the package manager, from lockfiles;
- monorepos: `workspaces`, `pnpm-workspace.yaml`, `nx.json`. With Nx it proposes `<pm> nx affected -t test --base={base}` and warns that exclusions (e.g. `--exclude=database`) must be added by hand;
- TypeScript, with typecheck optional;
- the `test` and `typecheck` scripts;
- git hooks and commit rules (`lefthook.yml`, `.husky/`, `commitlint.config.*`). It fills `tamper.watch` with local hook overrides such as `lefthook-local.yml` and `.husky/_/**`;
- agent rule files (`AGENTS.md`, `CLAUDE.md`), which go into `context.files`;
- the AI CLIs on `PATH`: `claude`, `codex`, `agy` and `gemini`.

DB detection is deferred to SPEC-003.

**`init` generates from templates:**
- `nyitl.config.mjs`;
- `<specs>/constitution.md`, which **references** the context files instead of duplicating them;
- `<specs>/SPEC-001.md`, as a `draft` with a `TODO(human)` human verification section;
- `<specs>/GOAL.json`;
- `<specs>/personas/example.md`;
- `<specs>/skills/goal-planner.skill.md`. It lives inside nyitl's own folder so it doesn't trigger project hooks or checks on `.agents/` or `.claude/`; the developer can move it. The skill helps a human split a goal into specs. For every spec it asks the human for the verification objective and writes their answer verbatim, or leaves `TODO(human)`; it never invents one.

It also appends `.nyitl/` to `.gitignore`. It is idempotent and never overwrites without `--force`. At the end it reminds the developer to commit the generated files before `nyitl run`.

### 5.13 CLI

**Commands:**
- `init [--force] [--specs-dir <p>]`
- `run [--goal <path>] [--spec <id>] [--adapter <name>] [--max-iterations <n>] [--max-usd <x>] [--dry-run]`
  - `--max-iterations` is per spec.
  - `--max-usd` is goal-wide.
- `pause`
- `resume [--ack-tamper] [--max-iterations <n>] [--max-usd <x>]`
- `status [--json]` — it also lists the specs awaiting verification.
- `verify [<spec-id>]` — interactive only (5.7).
- `watch`, `persona` and `ui` exit 1 and name their spec.

Parsing uses `node:util.parseArgs`.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Goal done, nothing to do, or a `verify` session completed |
| 1 | Error |
| 2 | Breaker tripped |
| 3 | Paused |
| 4 | Machine work finished; specs await human verification (`nyitl verify`) |

### 5.14 Audit trail

Full JSON receipts (usage, costs, gate details) are **local only**, in `.nyitl/` (gitignored). Git keeps:
- each spec's final commit, with summary trailers (iterations, tokens, cost);
- every checkpoint, under `refs/nyitl/checkpoints/*`;
- the checkpoint trailers;
- every human verdict, as a commit with the human's note and the `Nyitl-Verification` and `Nyitl-Verified-By` trailers. The people who depend on the software can see who accepted what, and why something was reopened.

### 5.15 Tests (`tests/specs/SPEC-000/`)

Each test creates a temporary git repo and uses the `command` adapter with a scenario-driven fake builder (which reports usage through the `nyitlUsage` line). Cases:

- **Parser:**
  - the EARS forms, with keywords only before `SHALL`;
  - duplicate IDs;
  - frontmatter errors;
  - traceability tags;
  - the human verification section: missing, duplicated, without an objective, or with `TODO(human)` is an error for `ready`, `built` and `done`, and allowed for `draft`.
- **Glob matcher:**
  - `**` over zero segments;
  - `?` not matching `/`;
  - dotfiles;
  - `..` and braces rejected.
- **Scope gate:**
  - allow, deny and locked;
  - the global deny, including the spec's `context_files` and the goal file;
  - restoring files that were modified, added, deleted, renamed, staged, or only re-cased;
  - a builder that only creates new files, which must not count as an empty diff.
- **Tamper detection.** The builder:
  - commits (work survives via `reset --mixed`);
  - stages a forbidden file;
  - edits `.nyitl/state.json`;
  - deletes `.nyitl/`;
  - alters the hooks dir or `refs/nyitl`;
  - leaves a merge in progress.
- **Verify side effects:**
  - a test file inside `allow` that rewrites the locked test while `verify` runs;
  - a test that commits or stages files;
  - the auditor not invoked on a tampered tree.
- **Builder crash or timeout:** Scope still runs and the work is checkpointed.
- **Test gate:** pass, fail and timeout.
- **Stall:**
  - unchanged tree after restore;
  - repeated signature;
  - normalization and its fallback;
  - counter kept across pause and resume, reset after breaker.
- **Budgets:** both levels and their precedence.
- **DAG:**
  - ordering;
  - a `built` dependency unblocks its dependents;
  - blocked dependencies;
  - cycles;
  - a `master` spec used as a dependency;
  - `idle`, `awaiting-verification` (exit 4) and `done` goal states.
- **Human verification** (the core function is tested directly; the CLI wrapper is tested for its refusals):
  - closure writes `built`, never `done`;
  - `pass` writes `done`, commits with the verification trailers and runs the project's hooks;
  - `fail` without a note is refused;
  - `fail` reopens the spec and its transitive `built` dependents, starts a new round, and keeps iteration numbers increasing;
  - a diamond dependency: a `ready` round-2 dependent receives the second failed spec's note without a second round bump;
  - after a reopen, every prompt of the round starts with `reopenFeedback`, the gate `ctx` carries it, and per-spec budgets count only the new round;
  - `reopenFeedback` is cleared when the spec is built again;
  - receipts of consecutive rounds never overwrite each other;
  - eligibility is re-evaluated after each verdict; `verify <spec-id>` refusals;
  - a spec with a dependency not yet `done` is not offered;
  - refused without a TTY, while a run holds the lock, while the goal is `paused`, `breaker`, `running` or `failed`, without a git identity, on a dirty tree, with a git operation in progress or on the wrong branch;
  - the verdict commit message: header truncation, note wrapping, no body for a bare `pass`;
  - a hook that rejects the verdict commit restores `preVerifyHead`;
  - a simulated crash before the commit (with a dirty tree and an untracked human file, which survives) and after it (replay is idempotent) is reconciled through `verifying`;
  - `run` continues from `awaiting-verification`; a goal over budget does not start a reopened spec;
  - `resume` after a crash right after the closure commit moves on to the next spec.
- **Spec closure:**
  - squash from `squashBase`, preserving human commits;
  - the pre-close checkpoint carries `Nyitl-Checkpoint`;
  - `pre-commit` failure leads to `reset --hard preCloseHead` plus `clean -fd` and a `fail [commit]` receipt;
  - a spec-only pre-commit failure leads to exit 1;
  - `commit-msg` failure at preflight and at closure;
  - a hook that rewrites files or leaves untracked files;
  - a failing `post-commit` is only a warning;
  - only the frontmatter `status:` line changes;
  - a simulated crash before and after `git commit` is reconciled through `closing`.
- **Budget timing:** a passing iteration that crosses a budget still closes.
- **Pause and resume:**
  - between-iterations pause vs in-flight pause;
  - `control.json` excluded from tamper detection and consumed;
  - `pause` refused when no runner is alive;
  - manual changes committed without restore;
  - crash recovery using `active-iteration.json`, with Scope applied;
  - resume after a tamper breaker refused on a dirty tree;
  - resume after a budget breaker keeps the human's spec edit;
  - `runOptions` survive pause and resume;
  - wrong branch refused;
  - stale lock;
  - `run` refused while paused, failed or after a breaker.
- **Atomic writes.**
- **`init`:** idempotent.

No real LLM calls in automated tests. Adapter syntax (`claude` rules containing `:`, the `agy` settings and JSON) is covered by an opt-in smoke test.

### 5.16 Real-world trial on metrima

Target: `/Users/luta/Developments/lucabasilico/metrima`.

| What metrima has | What it means for `nyitl` |
|---|---|
| pnpm + Nx monorepo; `nx.json` cache with `inputs: {projectRoot}/**/*` | The scanner detects pnpm and Nx. Locked tests must live **inside** the Nx project or the cache won't invalidate |
| lefthook `pre-commit`: `zoro-format` (prettier, `apps/zoro/**` only) and `memory` (the `tools/workspace-checks` suite on `AGENTS.md`, `docs/superpowers/**`, `.agents/skills/**`, `.claude/**`, …); `commit-msg`: commitlint; `pre-push`: `nx affected … --exclude=database` | Checkpoints use `--no-verify`; the squashed final commit runs every hook. `nyitl` never writes to `.agents/` or `.claude/`; `lefthook-local.yml` goes into `tamper.watch` |
| Custom commitlint: `feat`, `fix` and `perf` need a `Changelog-IT:` trailer; config-conventional enforces header ≤ 100 and `subject-case` | Trailers in frontmatter; lowercase, truncated header; preflight with `git hook run commit-msg` |
| `AGENTS.md` with non-negotiable rules (TDD, update `docs/agent-context/`, commit rules) and routing to nested `AGENTS.md` files | Goes into `context.files` behind the precedence clause; the spec adds `packages/address/AGENTS.md` to `context_files` (and therefore to the deny list) |
| No `typecheck` script | Typecheck is optional |
| `packages/address` is imported by `apps/zoro` and `apps/nami` | The trial uses `pnpm test:address`, not `nx affected` (which would also run zoro and nami) |
| No root `specs/` folder | The default `specs/` doesn't clash. `docs/superpowers/specs/` must **not** be used: it triggers the `memory` hook |
| Supabase DB and Playwright e2e | Relevant to SPEC-003 and SPEC-006 |

**Steps, done together after this session:**
1. `npm link` `nyitl` (no npm publish).
2. In metrima, on a dedicated branch created from `main`:
   1. run `nyitl init`;
   2. review the generated files;
   3. write a spec together for a small task in `packages/address`; the owner declares its human verification objective;
   4. write the locked tests inside `packages/address`;
   5. **commit** everything with hooks on (a `chore`, so no `Changelog-IT`).
3. `nyitl run --dry-run` to check the order, budgets and commit-message preflight.
4. `nyitl run` with the real `claude` adapter and a low budget (e.g. 5 iterations, a few dollars), **only after explicit confirmation**.
5. The owner checks the objective in person and records the verdict with `nyitl verify`. This also checks SPEC-000's own objective for the hand-built core.
6. No push. Whatever we learn becomes new `nyitl` specs.

## 6. Process: external review by Gemini 4

At the owner's request, **every phase** is reviewed by the strongest available Gemini 4 model, currently `gemini-4-neon-xhigh` via `agy`. Phases covered:
- this design;
- `AGENTS.md` and `MANIFESTO.md`;
- the plan;
- each implementation task's diff;
- SPEC-001's locked tests.

How it works:
- Gemini runs read-only, from an isolated folder containing copies of the files.
- All context is inline in the prompt, because headless `agy` aborts on the first permission request.
- Claude evaluates every finding, applies the sound ones, and reports rejected ones to the owner with reasons.

Rounds so far on this document:
- **Round 1:** 12 findings, all accepted, some with adaptations. The squash preserves human commits, and the Scope gate also applies on pause (an extra finding from Claude).
- **Round 2:** 15 findings, all accepted:
  - Scope re-checked after `verify`;
  - `control.json` excluded from tamper detection;
  - safe closure sequence with `reset --hard preCloseHead`;
  - `run`/`resume` state rules;
  - `reset --mixed` and a temp index built from `HEAD`;
  - the spec's `context_files` added to the deny list;
  - stall counter semantics;
  - two-level budgets;
  - full gate `ctx`;
  - wider tamper surface;
  - EARS keyword scope;
  - other minor contracts.
- **Round 3:** 9 findings on this document, all accepted:
  - crash-safe closure through a `closing` marker;
  - a persisted iteration snapshot for crash recovery;
  - pre-close checkpoint trailers;
  - per-reason breaker resume rules;
  - the side-effect check moved before custom gates and the Auditor;
  - closure edge cases (`post-commit`, `git clean`, deterministic spec-only check);
  - `failed` and `done` state handling with persisted `runOptions`;
  - resolved verify commands added to the prompt;
  - budget checks timed after `fail` verdicts only.

  6 further findings on `AGENTS.md` and `MANIFESTO.md` were also accepted.
- **Round 4** (the human verification extension): 15 findings, all accepted.
  - On the design (9):
    - `verify` refuses interrupted goal states;
    - a shared startup reconciles a crashed verdict before the clean-tree check, without `git clean`;
    - idempotent receipts per round and a single atomic state transition;
    - durable `reopenFeedback`, diamond dependencies included, passed to the gate `ctx`;
    - `onSpecBuilt` and `onSpecVerified` hooks;
    - verdict commit messages that pass commitlint, and a git identity check;
    - eligibility re-evaluated after each verdict;
    - `closing` reconciliation that moves on to the next spec;
    - per-round trailers, and goal budgets checked before each spec.
  - On `MANIFESTO.md` (4): Gödel's effective axiomatization; Heidegger's *modern* technology; Brooks' accidental complexity; tampering scope in principle 4.
  - On `AGENTS.md` (1): rule 4 reconciled with `TODO(human)` scaffolding and with tests in temporary repos.
  - Gemini confirmed the Kant and Brooks quotations word for word.

## 7. Left to the builder

- Module internals beyond the files listed, as long as `loop-engine`, `goal-runner` and `state-store` stay the entry points.
- The exact builder prompt wording, the `normalize` regexes and output tail lengths.
- How the prompt reaches `agy` (stdin or file) and the exact `claude` `Bash(...)` rule syntax, both pinned by the smoke test.
- The placeholder contents of `packages/server` and `packages/dashboard` (`package.json` and README).
- The text format of `status`.

## 8. Calls made by Claude (to be checked by the owner)

**Formats and layout**
- JSON receipts are local only; git keeps the final commits with trailers, plus the checkpoint refs.
- SPEC-000 is `master`: never executed, never a dependency.
- The `goal-planner` skill is generated inside `<specs>/skills/`.
- A one-line `CLAUDE.md` (`@AGENTS.md`) is added so Claude Code sessions also load `AGENTS.md`.

**Git and safety**
- One commit per spec: squashed, with hooks run explicitly. Checkpoints live in `refs/nyitl/`.
- Scope is checked per iteration and again after `verify`.
- Human pause-time changes are never reverted, and human commits are never rewritten.
- Agent commit → `reset --mixed` and Scope fails. Changes to git metadata, an in-progress merge/rebase, or tampering with receipts or the lock → stop for a human.
- The harness rewrites only the `status:` line of a spec: to `built` at closure, and to `done` or `ready` on a human verdict.
- The `claude` adapter defaults to restricted permissions; bypass is opt-in.
- The glob matcher is internal: no braces, case-folded on case-insensitive filesystems.

**Human verification** (the owner asked for the principle; these are the mechanics)
- A sprint is one pass over a goal; the contract is the spec, and the objective lives in a `## Human verification` section of its body.
- A new `built` status sits between `ready` and `done`. Dependents may build on `built` specs, so a sprint never stops midway for a human.
- Verification goes dependency-first; a `fail` reopens the spec and its `built` dependents, each in a new round with fresh per-spec budgets.
- Verdicts are given only at an interactive terminal and recorded as ordinary commits that run the project's hooks.
- `run` exits with the new code 4 when specs await verification.
- `init` and the goal-planner skill never write an objective; they leave `TODO(human)`.

**CLI**
- `status`, `--dry-run` and `--ack-tamper` were added; `--max-usd` is goal-wide.

**Process**
- Bootstrap exemption until the tag `v0.1.0-bootstrap`.
- The auditor is planned on `agy` with `gemini-4-neon-xhigh`.
