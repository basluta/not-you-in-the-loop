---
id: SPEC-011
title: Plugin commands, run guards and first-party plugins
kind: task
status: ready
depends_on: ["SPEC-010"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/plugins/**"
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

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 7.1–7.4 as amended by section 14 (items 1–4 and 10, which pins this spec's contract).

## Requirements

- **REQ-011-01** THE SYSTEM SHALL extend the plugin registry with `registerCommand(name, command)` and `registerRunGuard(guard)`, and SHALL expose in the registry snapshot and in the plugin runtime `commands`, by name, each `{ name, summary, run, plugin, options }`, and `runGuards`, a list of `{ name, check, plugin }`, where `plugin` and `options` are the registering plugin's name and options (`{}` when it declares none).
- **REQ-011-02** IF a plugin registers a command whose name does not match `^[a-z][a-z0-9-]*$` or is one of `init`, `run`, `pause`, `resume`, `status`, `verify`, `watch`, `ui`, `report` and `help`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-011-03** IF a plugin registers a command name or a run guard name already registered, by itself or by another plugin, THEN THE SYSTEM SHALL raise a ConfigError naming that plugin, the capability and the name.
- **REQ-011-04** IF a command has no `summary` that is a string not blank or no `run` function, or a run guard has no `name` that is a string not blank or no `check` function, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-011-05** WHEN the CLI receives a first argument that is not a built-in command, THE SYSTEM SHALL load the configuration layers and the plugins as `run` does, honouring `NYITL_NO_USER_CONFIG=1` and a `--config <path>` or `--config=<path>` placed anywhere before a `--` argument, which it resolves against the current directory and takes out of the command's arguments (a `--config` without a path exiting 1), the `--` and what follows reaching the command unchanged, run the plugin command registered under that name, call the runtime's `dispose()` whatever the outcome, and exit with the code the command returned, or exit 1 with the error's message when the configuration or the plugins fail to load.
- **REQ-011-06** IF no built-in or plugin command matches the first argument, the CLI being started inside a git repository or not, THEN THE SYSTEM SHALL print on stderr the usage text and one line per plugin command holding its name and summary, call the runtime's `dispose()` when it loaded plugins, and exit 1.
- **REQ-011-07** WHERE a plugin registers the command `persona`, THE SYSTEM SHALL dispatch `nyitl persona` to it, and otherwise SHALL keep answering with the SPEC-006 stub, after calling the runtime's `dispose()` when it loaded plugins.
- **REQ-011-08** THE SYSTEM SHALL pass a command a frozen context holding `repoRoot` and `specsDir` (absolute paths), `argv` (the arguments after the command name), the registering plugin's `options`, `config` (the configuration, deeply frozen), `io` (`{ stdin, stdout, stderr, isTTY }`), a `signal` aborted on SIGINT, `getAdapter(name, options)` covering built-in and plugin adapters, `loadSpecIndex()` resolving to the spec index, `runtime` (a frozen snapshot of the plugin runtime without `dispose`), the read-only `git` helpers and the `human` facet.
- **REQ-011-09** THE SYSTEM SHALL provide `git.lsFiles(paths)` returning `{ path, mode }` entries from `git ls-files --stage -z`, `git.status(paths)` returning `{ code, path }` entries from `git status --porcelain=v1 -z -uall` with `core.quotepath` off, a rename reporting its new path, both covering the whole repository when `paths` is absent, and `git.authorIdent()` returning the `Name <email>` part of `git var GIT_AUTHOR_IDENT`, or `null` when that command fails (as it does with `user.useConfigOnly` and no identity).
- **REQ-011-10** IF a command calls `human.requireTty()` and stdin or stdout is not a TTY (`io.isTTY` is false), THEN THE SYSTEM SHALL throw a `CommandRefusal`, exported from `@nyitl/core`.
- **REQ-011-11** WHEN a command calls `human.withRunLock(fn)`, THE SYSTEM SHALL take `.nyitl/run.lock` with the stale-lock rules of `run`, call `fn` with a lock handle, resolve with what `fn` returns, and release the lock whatever the outcome.
- **REQ-011-12** IF a live process holds the run lock, THEN THE SYSTEM SHALL reject `human.withRunLock` with a LockHeldError without calling `fn`.
- **REQ-011-13** WHEN a command calls `handle.commitPaths({ paths, message })` on its lock handle, THE SYSTEM SHALL stage exactly `paths`, deletions included, commit them with `git commit -F <file>`, the project's hooks enabled, with `-S` when `commit.sign` is `true`, `--no-gpg-sign` when it is `false` and neither when it is `auto`, and resolve with the new commit's SHA.
- **REQ-011-14** IF a path outside `paths` is staged at the moment `handle.commitPaths` is called, THEN THE SYSTEM SHALL reject with an error naming that path, without staging or committing anything.
- **REQ-011-15** IF the commit made by `handle.commitPaths` fails, THEN THE SYSTEM SHALL unstage `paths` and reject with the hook output.
- **REQ-011-16** THE SYSTEM SHALL offer `commitPaths` only on the lock handle, and SHALL NOT pass the `human` facet, a lock handle or any git mutation helper to gates, hooks, run guards, compressors, decision providers or stall detectors.
- **REQ-011-17** WHEN `run` or `resume` starts, THE SYSTEM SHALL check its status preconditions, take the lock, reconcile a crashed verdict and, on `resume`, a crashed closure and a crashed iteration (REQ-011-26), load the plugins, and then call every run guard with a frozen context holding `repoRoot`, `specsDir`, `goal`, `index` (the spec index), `specs` (the reconciled `ready` goal specs this invocation can run, in run order, narrowed to `--spec` when given), the deeply frozen `config` and the read-only `git` helpers, before creating a branch, changing the goal status or starting an iteration.
- **REQ-011-18** WHEN `run --dry-run` starts, THE SYSTEM SHALL load the plugins and call every run guard with the same context, without taking the lock.
- **REQ-011-19** IF a run guard returns `ok: false`, throws, or answers anything but `{ ok: true }` or `{ ok: false, reasons }` with `reasons` a non-empty list of strings that are not blank, THEN THE SYSTEM SHALL still call the other guards, print every reason as a line naming its guard (a thrown error's message being its reason), call the runtime's `dispose()`, release the lock when it holds it, and exit 1 without creating a branch, changing the goal status or starting an iteration.
- **REQ-011-20** THE SYSTEM SHALL resolve a plugin module specifier `nyitl:<name>`, whose name matches `^[a-z][a-z0-9-]*$`, to `plugin-<name>/src/index.mjs` under the folder that holds the core's own package, or under the `firstPartyDir` option of `loadPlugins` and `loadConfig` when given, never through `node_modules`; `loadConfig` SHALL never fail on a missing one, and `loadPlugins` SHALL report a missing required one as a ConfigError naming the path it resolved to.
- **REQ-011-21** IF a `nyitl:` name does not match `^[a-z][a-z0-9-]*$`, or a plugin entry is any other bare specifier, THEN `loadPlugins` SHALL raise a ConfigError.
- **REQ-011-22** THE SYSTEM SHALL fingerprint every file under the `src/` folder of each resolved first-party plugin, recursively, in every tamper snapshot, by absolute path outside the repository and, inside it, as protected paths, each file's repository-relative path joining `tamper.watch` and the global deny.
- **REQ-011-23** THE SYSTEM SHALL keep every unknown top-level frontmatter key of a spec, verbatim, in `frontmatter.extensions`, which is `{}` when there is none.
- **REQ-011-24** THE SYSTEM SHALL skip `<specs>/intake/` when building the spec index, as it skips `<specs>/personas/` and `<specs>/skills/`.
- **REQ-011-25** IF a plugin command throws or resolves to anything but an integer from 0 to 255, THEN THE SYSTEM SHALL print the error on stderr, a `CommandRefusal` as one line holding its message and no stack, and exit 1.
- **REQ-011-26** WHEN `resume` recovers a crashed iteration, THE SYSTEM SHALL finish that recovery before loading any plugin, either stopping on the `tamper` breaker or restoring every protected path the iteration changed and logging it, as it does for the configuration file, so that no plugin file the builder changed is ever imported.

## Human verification

**Objective:** On a throwaway repo I declare in `nyitl.config.mjs` a plugin module that registers a command `hello`, which prints its arguments and returns 3, and a run guard `freeze` that blocks with the reason `release freeze`. I run `nyitl hello world` and see it print `world` and exit with code 3, and I run `nyitl frobnicate` and see `hello` listed with its summary. Then I run `nyitl run` and see it exit 1 with the reason `release freeze`, without creating the `nyitl/` branch.
