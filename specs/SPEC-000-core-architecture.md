---
id: SPEC-000
title: nyitl core architecture
kind: master
depends_on: []
scope:
  allow: ["packages/**"]
---

# SPEC-000 — nyitl core architecture

The master spec. It describes the whole system and is never executed. Every requirement is traced: `[core]` for what the hand-built bootstrap core provides, `[SPEC-NNN]` for the spec that builds the rest.

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, with the extensions of `2026-11-24-plugin-extension-system-design.md`, `2026-11-25-intake-approval-planner-design.md` and `2026-11-25-agentic-personas-plugin-design.md`.

## Requirements

### 1. Stateless loop

- **REQ-000-01** THE SYSTEM SHALL rebuild every builder prompt from disk, in the order precedence clause, constitution, context files, spec, resolved execution context and feedback, with no conversation history. [core]
- **REQ-000-02** THE SYSTEM SHALL drive any agentic CLI through one adapter contract that delivers the prompt on stdin, or in a temporary file under `.nyitl/tmp/` for a CLI that cannot read stdin, never in argv, and returns the exit code, the timeout flag, the output tails, the usage and the result text, with the built-in adapters `claude`, `codex`, `agy` and `command`. [core]
- **REQ-000-03** IF an adapter or a verify command times out or is aborted, THEN THE SYSTEM SHALL send `SIGTERM` to its process group and `SIGKILL` after 5 seconds. [core]
- **REQ-000-04** THE SYSTEM SHALL run the gates in the order Scope, Builder, DB, Test and Typecheck, verify side effects, custom gates and Auditor, marking every gate after the first failure `skip`, except the side-effect check, which always runs after the verify commands and again after the custom gates. [core]
- **REQ-000-05** WHEN an iteration ends, THE SYSTEM SHALL write its receipt, then `state.json`, atomically to `.nyitl/`, after its checkpoint commit. [core]
- **REQ-000-06** THE SYSTEM SHALL run only the `ready` task specs of the goal whose dependencies are `built` or `done`, in topological order with ties broken by ID. [core]
- **REQ-000-07** THE SYSTEM SHALL stop with a breaker when the per-spec iterations, tokens or cost, the goal tokens or cost, the stall limit or tamper detection trip. [core]
- **REQ-000-08** WHEN a spec passes every gate, THE SYSTEM SHALL squash its checkpoints, never rewriting a commit made by hand, into one commit whose hooks run on every file the spec touched, and SHALL rewrite only the spec's `status:` line, to `built`. [core]
- **REQ-000-09** IF a hook fails at closure, THEN THE SYSTEM SHALL reset to the pre-close checkpoint, keeping ignored files, and SHALL either give the failure to the next iteration, when the agent can fix it, or exit 1, when the spec or the configuration is at fault. [core]
- **REQ-000-10** WHEN a run starts, THE SYSTEM SHALL check each spec's final commit message against the project's `commit-msg` hook before the first iteration. [core]

### 2. Governance and receipts

- **REQ-000-11** THE SYSTEM SHALL parse each spec's YAML frontmatter, EARS requirements and human verification section, and SHALL reject a `ready`, `built` or `done` task spec whose objective is missing or still `TODO(human)`. [core]
- **REQ-000-12** THE SYSTEM SHALL load `nyitl.config.mjs` with the builder and auditor, the paths, the context files, the verify commands, the per-spec and goal budgets, the commit settings, the tamper watch paths, the hooks and the custom gates. [core]
- **REQ-000-13** THE SYSTEM SHALL fail the Scope gate and restore every change outside `scope.allow`, in `deny` or `locked`, or in the global deny, after every iteration. [core]
- **REQ-000-14** IF the builder switches the branch, changes git metadata, the hooks, `refs/nyitl/**`, a `tamper.watch` path, an existing receipt or the run lock, or leaves a merge, rebase, cherry-pick or revert in progress, THEN THE SYSTEM SHALL trip the `tamper` breaker. [core]
- **REQ-000-15** WHEN the builder makes a commit, THE SYSTEM SHALL move `HEAD` back to the start of the iteration, keep the work in the tree for the gates, and fail the Scope gate with an `agent-commit` violation. [core]
- **REQ-000-16** THE SYSTEM SHALL keep full receipts in `.nyitl/`, and in git the final commits, the checkpoints under `refs/nyitl/checkpoints/*` and every human verdict with its trailers. [core]
- **REQ-000-17** WHEN `nyitl init` runs, THE SYSTEM SHALL detect the package manager, the monorepo tool, the test and typecheck scripts, the git hooks, the agent rule files and the AI CLIs, and SHALL generate the config, the constitution, a draft spec, the goal, an example persona and the goal-planner skill without overwriting existing files. [core]
- **REQ-000-18** THE SYSTEM SHALL provide the CLI commands `init`, `run`, `pause`, `resume`, `status` and `verify`, exiting 0 when done, 1 on error, 2 on a breaker, 3 when paused and 4 when specs await human verification. [core]
- **REQ-000-19** WHEN `nyitl run --dry-run` runs, THE SYSTEM SHALL print the spec order, the budgets and the commit-message preflight without creating a branch, a lock or any state. [core]
- **REQ-000-20** THE SYSTEM SHALL check the per-spec budgets only after a failing iteration, always close a passing one, and check the goal budget after a failing iteration and before each spec starts. [core]
- **REQ-000-21** THE SYSTEM SHALL hold `.nyitl/run.lock` during `run`, `resume` and `verify`, taking over a lock whose process is dead. [core]
- **REQ-000-22** WHEN an iteration, a closure or a verdict was interrupted by a crash, THE SYSTEM SHALL reconcile it on the next start from `active-iteration.json`, `closing` or `verifying`, without losing committed work. [core]
- **REQ-000-23** THE SYSTEM SHALL govern its own repository with this constitution, this master spec and `specs/GOAL.json`, which lists every spec that completes nyitl beyond the hand-built core. [core]
- **REQ-000-24** THE SYSTEM SHALL make `npm test` run SPEC-000's suite and the suites of `built` or `done` task specs only, so the locked tests of a `ready` spec never break it. [core]
- **REQ-000-50** THE SYSTEM SHALL match scope globs on repository-relative paths only, rejecting absolute paths, `..` and braces, matching dotfiles like other files, and folding case when the repository is case-insensitive. [core]
- **REQ-000-51** IF the goal lists an unknown spec, a master spec, or a dependency cycle, THEN THE SYSTEM SHALL refuse to run it. [core]
- **REQ-000-52** IF `nyitl run` finds the goal `paused`, `breaker`, `running` or `failed`, THEN THE SYSTEM SHALL refuse and point to `nyitl resume`. [core]
- **REQ-000-53** IF `nyitl pause` finds no live runner holding the lock, THEN THE SYSTEM SHALL refuse without writing anything. [core]
- **REQ-000-54** IF `nyitl resume` follows a `tamper` breaker without `--ack-tamper` or on a dirty tree, THEN THE SYSTEM SHALL refuse. [core]
- **REQ-000-55** WHEN `nyitl init` runs, THE SYSTEM SHALL overwrite existing files only with `--force`, and SHALL add `.nyitl/` to `.gitignore` once. [core]
- **REQ-000-56** THE SYSTEM SHALL answer `nyitl watch`, `nyitl persona` and `nyitl ui` with exit 1 and the spec that builds them, until those specs exist, and SHALL print `nyitl status --json` as JSON. [core]

### 3. Maker-checker

- **REQ-000-25** WHEN the verify commands have run, THE SYSTEM SHALL re-run tamper detection and the scope checks, because code they execute is agent code. [core]
- **REQ-000-26** WHEN every integrity gate passes, THE SYSTEM SHALL run an auditor, configured on a different model family than the builder, on the full round diff against the constitution and the spec. [SPEC-001]
- **REQ-000-27** WHERE a project declares database checks, THE SYSTEM SHALL verify the database state with read-only queries in the DB gate. [SPEC-003]

### 4. Hybrid pause and the manual watcher

- **REQ-000-28** WHEN the owner pauses between iterations, THE SYSTEM SHALL stop with exit 3, writing no checkpoint and no receipt. [core]
- **REQ-000-29** WHEN the owner pauses during an iteration, THE SYSTEM SHALL check the partial work with tamper detection and the Scope gate, checkpoint it and exit 3. [core]
- **REQ-000-30** WHEN the owner resumes after a pause, THE SYSTEM SHALL keep their manual changes without reverting them, committing them as a manual checkpoint. [core]
- **REQ-000-31** WHILE the manual watcher runs, THE SYSTEM SHALL check the human's changes with the same verification gates as the agent's. [SPEC-002]

### 5. Agentic personas

- **REQ-000-32** THE SYSTEM SHALL drive agentic personas against the application from their frontmatter, turn a bug reproduced twice into a failing repro test, and never let a persona record a verdict. [SPEC-006]
- **REQ-000-33** THE SYSTEM SHALL generate personas from an owner-written trait space and a per-project seed, so that the same seed and history always give the same personas. [SPEC-016]
- **REQ-000-34** WHEN the owner asks for a new persona session with a temperature, THE SYSTEM SHALL move the new personas away from the previous session by that distance and pick the ones furthest from every persona already tested. [SPEC-017]

### 6. Control plane

- **REQ-000-35** THE SYSTEM SHALL serve the run state, the receipts and the verification status over REST and Server-Sent Events on `localhost:4321`. [SPEC-004]
- **REQ-000-36** THE SYSTEM SHALL provide a dashboard with a verification view in which the human enters the verdict. [SPEC-005]

### 7. Human verification

- **REQ-000-37** THE SYSTEM SHALL take a spec only to `built`, and SHALL make it `done` only on a human verdict, which the core records at a terminal with `nyitl verify`. [core]
- **REQ-000-38** IF stdin or stdout is not a TTY, another live process holds the run lock, `state.json` is missing, the branch is not the goal's, the goal is not `idle`, `awaiting-verification` or `done`, the tree is dirty, or git has no author identity at the start of `nyitl verify`, THEN THE SYSTEM SHALL refuse without recording anything. [core]
- **REQ-000-39** THE SYSTEM SHALL offer for verification only the `built` specs whose dependencies are all `done`, in topological order. [core]
- **REQ-000-40** WHEN the human fails a spec, THE SYSTEM SHALL reopen it and its built dependents, with the human's note as the highest-priority feedback of the next round. [core]
- **REQ-000-41** WHERE a spec was planned from an intake bundle, THE SYSTEM SHALL refuse to build it until the client's approval of that exact bundle is recorded. [SPEC-013]
- **REQ-000-42** WHEN the planner turns drawings and documents into draft specs, THE SYSTEM SHALL leave every human verification objective `TODO(human)`. [SPEC-015]

### 8. Extensions

- **REQ-000-43** THE SYSTEM SHALL merge the user, repository and local configuration layers so that no layer can remove a protection set by another. [SPEC-007]
- **REQ-000-44** THE SYSTEM SHALL load plugins through a typed registry that refuses to override the built-in adapters and integrity gates. [SPEC-008]
- **REQ-000-45** THE SYSTEM SHALL run binary plugins in any language over NDJSON on stdin and stdout. [SPEC-009]
- **REQ-000-46** THE SYSTEM SHALL run plugin gates, compressors, decision providers and stall detectors inside the loop without weakening the scope, tamper and side-effect checks. [SPEC-010]
- **REQ-000-47** THE SYSTEM SHALL let plugins add CLI commands and run guards that can block a run but never force one. [SPEC-011]
- **REQ-000-48** THE SYSTEM SHALL run adapters read-only, with image and PDF attachments, for work that must not change the repository. [SPEC-012]
- **REQ-000-49** THE SYSTEM SHALL provide an intake converter extension point, and SHALL convert Word and Excel files into text with Node built-ins only. [SPEC-014]

### 9. Orchestration strategies

Every strategy is opt-in and stated by the owner; nyitl never infers one.

- **REQ-000-57** WHERE auditor lenses are configured, THE SYSTEM SHALL run one focused audit per lens and fail the auditor gate when any lens fails. [SPEC-018]
- **REQ-000-58** THE SYSTEM SHALL run attempts and lanes in git worktrees outside the working tree, keeping each one's tree as a ref before removing it, and SHALL be the only one to move their work into the branch. [SPEC-019]
- **REQ-000-59** WHERE best-of-N applies, THE SYSTEM SHALL run N builders in parallel and keep the best attempt that passes every gate, counting every attempt's usage against the budgets. [SPEC-020]
- **REQ-000-60** WHERE lanes are configured, THE SYSTEM SHALL run at the same time only specs that do not depend on each other and whose scopes do not overlap, and SHALL check each one again on the main tree before closing it. [SPEC-021]
- **REQ-000-61** WHEN the owner asks for a planner council, THE SYSTEM SHALL have models of different families propose plans and rank them blind, and SHALL write specs only from the plan the owner picks. [SPEC-022]
- **REQ-000-62** WHERE an intake bundle holds a brief, THE SYSTEM SHALL copy it verbatim into every spec planned from it. [SPEC-023]
- **REQ-000-63** THE SYSTEM SHALL resolve each spec's strategy from the CLI, the spec and the configuration, and SHALL record it in every receipt. [SPEC-024]
- **REQ-000-64** THE SYSTEM SHALL report, from its receipts, what each strategy cost and delivered, without recommending one. [SPEC-025]

### 10. External memory

- **REQ-000-65** THE SYSTEM SHALL let plugins add read-only reference sections to every agent prompt, recording their sources in receipts and closure commits and tripping the tamper breaker when they change during a run. [SPEC-026]
- **REQ-000-66** WHERE external memory repositories are configured, THE SYSTEM SHALL refresh them at the start of every run and give every agent an index of them, never letting an agent change them. [SPEC-027]

## Design coverage

| Design section | Requirements |
|---|---|
| §5.1 Spec format | REQ-000-11, REQ-000-50 |
| §5.2 Configuration | REQ-000-12 |
| §5.3 Adapters | REQ-000-02, REQ-000-03 |
| §5.4 Prompt | REQ-000-01 |
| §5.5 Loop engine | REQ-000-04, REQ-000-05, REQ-000-13, REQ-000-14, REQ-000-15, REQ-000-25 |
| §5.6 Spec closure | REQ-000-08, REQ-000-09, REQ-000-10 |
| §5.7 Human verification | REQ-000-37, REQ-000-38, REQ-000-39, REQ-000-40 |
| §5.8 Goal runner | REQ-000-06, REQ-000-07, REQ-000-19, REQ-000-20, REQ-000-21, REQ-000-22, REQ-000-51, REQ-000-52 |
| §5.9 Pause and resume | REQ-000-28, REQ-000-29, REQ-000-30, REQ-000-53, REQ-000-54 |
| §5.10 GOAL.json | REQ-000-23 |
| §5.11 Bootstrap and dogfooding | REQ-000-23, REQ-000-24 |
| §5.12 init-scanner and `nyitl init` | REQ-000-17, REQ-000-55 |
| §5.13 CLI | REQ-000-18, REQ-000-56 |
| §5.14 Audit trail | REQ-000-16 |

## Human verification

**Objective:** TODO(human)
