# not-you-in-the-loop (`nyitl`)

`nyitl` is a local, model-agnostic harness for autonomous and hybrid Spec-Driven Development. You write the contract: a spec with EARS requirements, locked tests and the objective you will check in person. Agents build it inside enforced boundaries, budgets and independent checks, and every sprint ends with your human verification. Read [MANIFESTO.md](MANIFESTO.md) for the principles behind it.

## Install

Requirements: Node ≥ 22 and Git ≥ 2.36, plus at least one agent CLI (`claude`, `codex` or `agy`).

```bash
git clone <this repository> && cd not-you-in-the-loop
npm install
npm link            # puts `nyitl` on your PATH
```

## Quick start

```bash
cd your-project
nyitl init                      # detects your tooling and writes nyitl.config.mjs, specs/, GOAL.json
```

1. Write a spec in `specs/` (start from the generated `SPEC-001.md`): EARS requirements, `scope.allow`, the locked tests, and, in your own words, the `## Human verification` objective you will check. Set `status: ready`.
2. Commit everything. `nyitl run` refuses a dirty tree.
3. `nyitl run --dry-run` prints the spec order, the budgets and the commit-message preflight, without touching anything.
4. `nyitl run` builds the goal on the branch `nyitl/<goal-id>`. Pause at any time with `nyitl pause` (or Ctrl-C), and continue with `nyitl resume`.
5. `nyitl status` shows where the run is and which specs await you.
6. `nyitl verify` shows each built spec's objective, final commit and machine summary, and records your verdict. Only your `pass` makes a spec `done`; a `fail` with a note reopens it for the next run.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Goal done, nothing to do, or a `verify` session completed |
| 1 | Error |
| 2 | Breaker tripped (iterations, tokens, cost, stall or tamper) |
| 3 | Paused |
| 4 | Machine work finished; specs await human verification (`nyitl verify`) |

## The `.nyitl/` folder

Local and gitignored. Git keeps the final commits, the checkpoints under `refs/nyitl/checkpoints/*` and every verdict commit.

```text
.nyitl/
  state.json                  # goal status, per-spec counters and budgets (the frontmatter status is the truth)
  run.lock                    # held while run, resume or verify is active
  control.json                # a pending pause request
  active-iteration.json       # the tamper snapshot of the running iteration, for crash recovery
  last-receipt.json           # the latest machine receipt
  receipts/<spec>/<iter>.json # every iteration: builder usage, diff, gates, verdict, checkpoint
  receipts/<spec>/verification-<round>.json   # every human verdict
  tmp/                        # temporary prompt and index files
```

## Declared limits

- **Not an OS sandbox.** `nyitl` enforces repository boundaries after each iteration (scope restore, tamper detection) and stops on tampering. It does not isolate your machine or network; use your agent CLI's sandbox or a container for that.
- **The test runner can still be fooled in memory** by code that the tests execute. That is why an independent auditor on another model family reads the full diff (SPEC-001), and why every step leaves a receipt.
- **Verification is only as honest as you are.** `nyitl verify` needs a person at a terminal and keeps agents out during runs, but no harness can stop a human from approving what they did not check.

## Status

The hand-built bootstrap core (loop, gates, goal runner, pause and resume, human verification, CLI and `init`) is described by the master spec `specs/SPEC-000-core-architecture.md`. Everything else is built by `nyitl` itself through `specs/GOAL.json`. A spec runs once the owner has declared its objective and its locked tests exist; until then it is a `draft`:

| Spec | What it builds |
|---|---|
| SPEC-001 | External Auditor gate: `ready`, with its locked tests and the owner's objective |
| SPEC-002 | Manual SDD watcher (`nyitl watch`) |
| SPEC-003 | DB truth gate |
| SPEC-004 | Local control server (`nyitl ui`, REST and SSE on `localhost:4321`) |
| SPEC-005 | Control plane dashboard, with a verification view |
| SPEC-006 | Agentic persona driver, in the `nyitl:personas` plugin |
| SPEC-007 | Layered configuration (user, repository, local): `ready`, with its locked tests and the owner's objective |
| SPEC-008 | Plugin registry and ESM plugin loader: `ready`, with its locked tests and the owner's objective |
| SPEC-009 | Binary plugins over NDJSON: `ready`, with its locked tests and the owner's objective |
| SPEC-010 | Plugins in the loop, the goal runner and the CLI: `ready`, with its locked tests and the owner's objective |
| SPEC-011 | Plugin commands, run guards and first-party plugins: `ready`, with its locked tests and the owner's objective |
| SPEC-012…015 | Intake bundles: drawings and documents, client approval, read-only planner |
| SPEC-016…017 | Seeded persona generation and variance with a temperature |
| SPEC-018…025 | Orchestration strategies, all opt-in: auditor lenses, attempt workspaces, best-of-N, parallel lanes, planner council, verbatim brief, per-spec strategy, strategy report |
| SPEC-026…027 | External memory: online repositories refreshed at every run and offered to every agent as read-only reference |

## License

Apache-2.0. See [LICENSE](LICENSE).
