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
    - "packages/core/src/spec-index.mjs"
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

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 7.1–7.4.

## Requirements

- **REQ-011-01** THE SYSTEM SHALL extend the plugin registry with `registerCommand(name, command)` and `registerRunGuard(guard)`, and SHALL expose the registered commands and run guards in the plugin runtime.
- **REQ-011-02** IF a plugin registers a command whose name does not match `^[a-z][a-z0-9-]*$` or is one of `init`, `run`, `pause`, `resume`, `status`, `verify`, `watch`, `ui` and `help`, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-011-03** IF two plugins register the same command name or the same run guard name, THEN THE SYSTEM SHALL raise a ConfigError naming the plugins and the name.
- **REQ-011-04** WHEN the CLI receives a first argument that is not a built-in command, THE SYSTEM SHALL load the configuration layers and the plugins, run the plugin command registered under that name with the remaining arguments, call the runtime's `dispose()` whatever the outcome, and exit with the code the command returned.
- **REQ-011-05** IF no built-in or plugin command matches the first argument, THEN THE SYSTEM SHALL print the built-in and plugin command names with their summaries and exit 1.
- **REQ-011-06** WHERE a plugin registers the command `persona`, THE SYSTEM SHALL dispatch `nyitl persona` to it instead of the SPEC-006 stub.
- **REQ-011-07** THE SYSTEM SHALL pass a command a frozen context holding `repoRoot`, `specsDir`, `argv`, the registering plugin's `options`, the frozen configuration, `io`, a `signal` aborted on SIGINT, `getAdapter`, `loadSpecIndex`, read-only `git` helpers (`lsFiles`, `status`, `authorIdent`) and the `human` facet.
- **REQ-011-08** WHEN a command calls `human.withRunLock(fn)`, THE SYSTEM SHALL take `.nyitl/run.lock` with the stale-lock rules of `run`, run `fn`, and release the lock whatever the outcome.
- **REQ-011-09** IF a live process holds the run lock when a command calls `human.withRunLock`, THEN THE SYSTEM SHALL reject with a LockHeldError without running `fn`.
- **REQ-011-10** WHEN a command calls `human.commitPaths({ paths, message })`, THE SYSTEM SHALL stage exactly `paths` and commit them with the project's hooks enabled and signing per `commit.sign`.
- **REQ-011-11** IF a path outside `paths` is staged when a command calls `human.commitPaths`, THEN THE SYSTEM SHALL reject without staging or committing anything.
- **REQ-011-12** IF the commit made by `human.commitPaths` fails, THEN THE SYSTEM SHALL unstage `paths` and reject with the hook output.
- **REQ-011-13** THE SYSTEM SHALL NOT pass the `human` facet or any git mutation helper to gates, hooks, run guards, compressors, decision providers, stall detectors or intake converters.
- **REQ-011-14** WHEN `run`, `resume` or `run --dry-run` starts, THE SYSTEM SHALL call every run guard with a frozen context holding `repoRoot`, `specsDir`, the goal, the spec index, the `ready` specs the invocation may run, the configuration and read-only `git` helpers, after loading the plugins and before creating a branch, writing state or starting an iteration.
- **REQ-011-15** IF a run guard returns `ok: false` or throws, THEN THE SYSTEM SHALL print every guard's reasons, leave git and `state.json` unchanged, release the run lock when it holds it, and exit 1.
- **REQ-011-16** THE SYSTEM SHALL resolve a plugin module specifier `nyitl:<name>` to the package `@nyitl/plugin-<name>` from the core's own installation, and SHALL keep raising a ConfigError for any other bare specifier.
- **REQ-011-17** THE SYSTEM SHALL skip `<specs>/intake/` when building the spec index, as it skips `<specs>/personas/` and `<specs>/skills/`.

## Human verification

**Objective:** TODO(human)
