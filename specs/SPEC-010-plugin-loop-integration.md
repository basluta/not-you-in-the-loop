---
id: SPEC-010
title: Plugin integration in the loop and the goal runner
kind: task
status: ready
depends_on: ["SPEC-009"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/loop-engine.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/state-store.mjs"
    - "packages/core/src/types.mjs"
    - "packages/core/src/closure.mjs"
    - "packages/core/src/verification.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/gates/custom.mjs"
    - "packages/core/src/plugins/**"
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-010/**"
  deny: []
  locked:
    - "tests/specs/SPEC-010/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-010 — Plugin integration in the loop and the goal runner

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 6 and 9 (amendment 14 pins this spec's contract).

## Requirements

- **REQ-010-01** THE SYSTEM SHALL run the gates in the order scope, builder, db, test, verify-side-effects, post-test gates (the configuration's `gates`, then the plugins' `gates.postTest`), verify-side-effects, pre-auditor gates (the plugins' `gates.preAuditor`), verify-side-effects, auditor, and SHALL list every gate once in the receipt in that order, a gate that did not run as `skip`.
- **REQ-010-02** IF a post-test or pre-auditor gate fails, throws or returns an invalid result, THEN THE SYSTEM SHALL record it as failed and skip the gates after it, the auditor included.
- **REQ-010-03** IF a post-test or pre-auditor gate changes a locked, denied, globally denied or out-of-scope path, THEN THE SYSTEM SHALL restore it, fail `verify-side-effects` and skip the gates after that check, the auditor included.
- **REQ-010-04** WHEN a gate result carries a `meta` object, THE SYSTEM SHALL store it as the `meta` of that gate's receipt entry and SHALL expose it to the gates that run after it in the same iteration as `ctx.gateMeta[<gate name>]`, `ctx.gateMeta` starting as `{}` in each iteration.
- **REQ-010-05** WHEN a gate fails with a non-empty output and a log compressor is active, THE SYSTEM SHALL call its `compressLog({ gateName, rawOutput, maxBytes: 8192, signal })`, SHALL store the last 8 KiB of the returned `output` as that gate's `outputTail`, and SHALL compute `failureSignature` from the raw output.
- **REQ-010-06** IF the log compressor throws, rejects (a binary plugin's timeout included) or returns no string `output`, THEN THE SYSTEM SHALL store the last 8 KiB of the raw output and record in the receipt's `warnings` a warning naming the compressor.
- **REQ-010-07** WHEN a gate calls `ctx.slicedDiff(opts)`, THE SYSTEM SHALL resolve with the result of the active diff compressor's `sliceDiff({ fullDiff, requirements, changedFiles, maxBytes, signal })`, `maxBytes` being `opts?.maxBytes`, or with `{ diff: <the full diff> }` when no diff compressor is active or, with a receipt warning naming the compressor, when it throws, rejects or returns no string `diff`.
- **REQ-010-08** WHEN a decision provider is configured, THE SYSTEM SHALL give gates `ctx.decision.evaluate({ state, questions })`, which calls the provider's `evaluate` with that `state` and those `questions`, the iteration's signal and `timeoutMs` set to `decision.timeout_ms` or 30000, resolves with its result, and adds its `usage` to the iteration's tokens and cost as a gate's usage is added, so that per-spec and goal budgets count it; without one, `ctx.decision` SHALL be `null`.
- **REQ-010-09** WHEN `runGoal` or `resumeGoal` starts a run, THE SYSTEM SHALL load the plugins with `loadPlugins` after taking the run lock and before creating the goal branch, committing a manual checkpoint, setting the goal status to `running` or starting an iteration, SHALL log each runtime warning as a `warning:` line, and SHALL call the runtime's `dispose()` once before returning or throwing, whatever the outcome.
- **REQ-010-10** WHEN `run --dry-run` is used, THE SYSTEM SHALL load and validate the plugins, report each runtime warning as a `warning:` line, in its output or its log, dispose of them, and change neither git nor `.nyitl/`, exiting 1 with the error's message when a plugin fails to load.
- **REQ-010-11** WHEN a run starts with `--config <path>` (`runGoal`'s `configPath`), THE SYSTEM SHALL resolve the path against the directory nyitl starts in, load it as the local configuration layer, list it in `run`'s usage text, and store it in `state.runOptions.configPath`, repository-relative and `/`-separated when it is inside the repository and absolute otherwise, leaving the field out without `--config`, and `resume`, `status` and `verify` SHALL load the same file.
- **REQ-010-12** IF `state.runOptions.configPath` is missing from an existing `state.json`, THEN THE SYSTEM SHALL treat it as `null`.
- **REQ-010-13** WHEN the CLI starts `run`, `resume`, `status` or `verify`, THE SYSTEM SHALL pass as the user configuration path `$XDG_CONFIG_HOME/nyitl/config.mjs` when `XDG_CONFIG_HOME` is an absolute path, or else `<home>/.config/nyitl/config.mjs`, and none when `NYITL_NO_USER_CONFIG=1` is set.
- **REQ-010-14** WHEN a failing iteration trips no budget breaker and leaves the deterministic stall count below `stall_limit`, THE SYSTEM SHALL ask the stall detectors, in registration order, with `{ specId, round, recentReceipts, currentReceipt, signal }`, `recentReceipts` being `store.machineReceipts(spec, round, 10)` (the current receipt first), and SHALL trip the `stall` breaker with the reason of the first detector that answers `stalled: true`.
- **REQ-010-15** IF a stall detector throws, rejects (a binary plugin's timeout included) or answers anything but an object with a boolean `stalled` and a string `reason`, THEN THE SYSTEM SHALL log a `warning:` line naming it, record the warning in the iteration's receipt, ask the remaining detectors and keep the deterministic stall check unchanged.
- **REQ-010-16** THE SYSTEM SHALL provide `store.machineReceipts(spec, round, limit)` resolving to the newest non-paused machine receipts of the round, newest first, at most `limit` of them, or to an empty list.
- **REQ-010-17** WHEN the builder edits `nyitl.local.mjs`, the `--config` file, inside the repository or outside it, or a repository-local plugin file during a run, THE SYSTEM SHALL trip the `tamper` breaker.
- **REQ-010-18** THE SYSTEM SHALL resolve the builder adapter, the configured one or the `--adapter` override, with `getAdapter(name, options, runtime.adapters)`, so that an adapter registered by a plugin can build.
- **REQ-010-19** IF neither a built-in adapter nor a plugin adapter has the builder adapter's name, THEN THE SYSTEM SHALL exit 1 with a ConfigError naming it, without creating the goal branch or starting an iteration.
- **REQ-010-20** WHEN a hook fires during a run, THE SYSTEM SHALL call the plugin hooks registered under its name after the configuration's hook, in registration order and with the same arguments, catching each one's exception on its own and recording it as a configuration hook's failure is recorded, without changing the verdict.
- **REQ-010-21** WHEN `nyitl verify` runs, THE SYSTEM SHALL load the plugins after taking the run lock, call their `onSpecVerified` hooks after the configuration's for every recorded verdict, and call the runtime's `dispose()` when the session ends.
- **REQ-010-22** IF loading the plugins fails, THEN THE SYSTEM SHALL exit 1 with the error's message, leave the goal status and the branches unchanged, start no iteration and release the run lock.
- **REQ-010-23** IF a plugin registers a gate whose name a configuration gate already uses, THEN THE SYSTEM SHALL raise a ConfigError naming it before creating the goal branch or starting an iteration.

## Human verification

**Objective:** On a throwaway repo I declare in `nyitl.config.mjs` a plugin module that registers a builder adapter `echo`, a `pre-auditor` gate `review` that always fails with `meta: { score: 0 }`, and a stall detector that answers `stalled: true` with the reason `going in circles`, and I make `echo` the builder. I run `nyitl run` and see it stop on the `stall` breaker with the reason `going in circles` after a single iteration, and in that iteration's receipt under `.nyitl/receipts/` I see `review` failed with its `meta` and the `auditor` skipped.
