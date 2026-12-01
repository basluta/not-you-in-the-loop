---
id: SPEC-011
title: Plugin commands, run guards and first-party plugins
kind: task
status: draft
depends_on: ["SPEC-010"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/plugins/registry.mjs"
    - "packages/core/src/plugins/loader.mjs"
    - "packages/core/src/plugins/commands.mjs"
    - "packages/core/src/spec-parser.mjs"
    - "packages/core/src/spec-index.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/tamper.mjs"
    - "packages/core/src/state-store.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-011/**"
  deny: []
  locked:
    - "tests/specs/SPEC-011/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-011 — Plugin commands, run guards and first-party plugins

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 7.1–7.4 as amended by section 14 (items 1–4).

## Requirements

- **REQ-011-01** THE SYSTEM SHALL extend the plugin registry with `registerCommand(name, command)` and `registerRunGuard(guard)`, and SHALL expose the registered commands and run guards in the plugin runtime.
- **REQ-011-02** IF a plugin registers a command whose name does not match `^[a-z][a-z0-9-]*$` or is one of `init`, `run`, `pause`, `resume`, `status`, `verify`, `watch`, `ui`, `report` and `help`, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-011-03** IF two plugins register the same command name or the same run guard name, THEN THE SYSTEM SHALL raise a ConfigError naming the plugins and the name.
- **REQ-011-04** IF a command has no non-empty `summary` or no `run` function, or a run guard has no `name` or no `check` function, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-011-05** WHEN the CLI receives a first argument that is not a built-in command, THE SYSTEM SHALL load the configuration layers and the plugins as `run` does, honouring `--config <path>` and `NYITL_NO_USER_CONFIG=1`, run the plugin command registered under that name with the remaining arguments, call the runtime's `dispose()` whatever the outcome, and exit with the code the command returned.
- **REQ-011-06** IF no built-in or plugin command matches the first argument, THEN THE SYSTEM SHALL print the built-in and plugin command names with their summaries and exit 1.
- **REQ-011-07** WHERE a plugin registers the command `persona`, THE SYSTEM SHALL dispatch `nyitl persona` to it, and otherwise SHALL keep answering with the SPEC-006 stub.
- **REQ-011-08** THE SYSTEM SHALL pass a command a frozen context holding `repoRoot`, `specsDir`, `argv`, the registering plugin's `options`, the frozen configuration, `io`, a `signal` aborted on SIGINT, `getAdapter`, `loadSpecIndex`, a frozen snapshot of the plugin `runtime`, read-only `git` helpers and the `human` facet.
- **REQ-011-09** THE SYSTEM SHALL provide `git.lsFiles(paths)` returning `{ path, mode }` entries from `git ls-files --stage -z`, `git.status(paths)` returning `{ code, path }` entries from `git status --porcelain=v1 -z -uall` with `core.quotepath` off, and `git.authorIdent()` returning the author identity or `null`.
- **REQ-011-10** IF a command calls `human.requireTty()` and stdin or stdout is not a TTY, THEN THE SYSTEM SHALL throw a CommandRefusal.
- **REQ-011-11** WHEN a command calls `human.withRunLock(fn)`, THE SYSTEM SHALL take `.nyitl/run.lock` with the stale-lock rules of `run`, call `fn` with a lock handle, and release the lock whatever the outcome.
- **REQ-011-12** IF a live process holds the run lock, THEN THE SYSTEM SHALL reject `human.withRunLock` with a LockHeldError without calling `fn`.
- **REQ-011-13** WHEN a command calls `handle.commitPaths({ paths, message })` on its lock handle, THE SYSTEM SHALL stage exactly `paths` and commit them with the project's hooks enabled and signing per `commit.sign`.
- **REQ-011-14** IF a path outside `paths` is staged at the moment `handle.commitPaths` is called, THEN THE SYSTEM SHALL reject without staging or committing anything.
- **REQ-011-15** IF the commit made by `handle.commitPaths` fails, THEN THE SYSTEM SHALL unstage `paths` and reject with the hook output.
- **REQ-011-16** THE SYSTEM SHALL offer `commitPaths` only on the lock handle, and SHALL NOT pass the `human` facet, a lock handle or any git mutation helper to gates, hooks, run guards, compressors, decision providers or stall detectors.
- **REQ-011-17** WHEN `run` or `resume` starts, THE SYSTEM SHALL check its status preconditions, take the lock, reconcile a crashed verdict and, on `resume`, a crashed closure, load the plugins, and then call every run guard on the reconciled set of `ready` goal specs this invocation can run, narrowed to `--spec` when given, before creating a branch, changing the goal status or starting an iteration.
- **REQ-011-18** WHEN `run --dry-run` starts, THE SYSTEM SHALL load the plugins and call every run guard on the same set of specs, without taking the lock.
- **REQ-011-19** IF a run guard returns `ok: false` or throws, THEN THE SYSTEM SHALL still call the other guards, print every reason, call the runtime's `dispose()`, release the lock when it holds it, and exit 1 without creating a branch, changing the goal status or starting an iteration.
- **REQ-011-20** THE SYSTEM SHALL resolve a plugin module specifier `nyitl:<name>`, whose name matches `^[a-z][a-z0-9-]*$`, to `packages/plugin-<name>/src/index.mjs` beside the core's own package, or under the `firstPartyDir` option of `loadPlugins` when given, never through `node_modules`.
- **REQ-011-21** IF a `nyitl:` name does not match `^[a-z][a-z0-9-]*$`, or a plugin entry is any other bare specifier, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-011-22** THE SYSTEM SHALL fingerprint every file under the `src/` folder of each resolved first-party plugin in every tamper snapshot, by absolute path outside the repository and through `tamper.watch` and the global deny inside it.
- **REQ-011-23** THE SYSTEM SHALL keep every unknown top-level frontmatter key of a spec, verbatim, in `frontmatter.extensions`.
- **REQ-011-24** THE SYSTEM SHALL skip `<specs>/intake/` when building the spec index, as it skips `<specs>/personas/` and `<specs>/skills/`.

## Human verification

**Objective:** TODO(human)
