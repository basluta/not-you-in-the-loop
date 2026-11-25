---
id: SPEC-010
title: Plugin integration in the loop and the goal runner
kind: task
status: draft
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

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 6 and 9.

## Requirements

- **REQ-010-01** THE SYSTEM SHALL run the gates in the order scope, builder, db, test, verify-side-effects, post-test gates, verify-side-effects, pre-auditor gates, verify-side-effects, auditor.
- **REQ-010-02** IF a pre-auditor gate fails, THEN THE SYSTEM SHALL skip the auditor.
- **REQ-010-03** IF a pre-auditor gate changes a locked, denied or out-of-scope path, THEN THE SYSTEM SHALL restore it, fail `verify-side-effects` and skip the auditor.
- **REQ-010-04** WHEN a gate result carries `meta`, THE SYSTEM SHALL store it in the receipt's gate entry.
- **REQ-010-05** WHEN a gate fails and a log compressor is active, THE SYSTEM SHALL store the compressed output in the receipt's `outputTail` and SHALL compute `failureSignature` from the raw output.
- **REQ-010-06** IF the log compressor throws or times out, THEN THE SYSTEM SHALL store the last 8 KiB of the raw output and record a warning in the receipt.
- **REQ-010-07** WHEN a gate calls `ctx.slicedDiff()`, THE SYSTEM SHALL return the active diff compressor's result, or the full diff with a receipt warning when no diff compressor is active or it fails.
- **REQ-010-08** WHEN a gate calls `ctx.decision.evaluate()`, THE SYSTEM SHALL add the returned usage to the iteration's tokens and cost, so that per-spec and goal budgets count it.
- **REQ-010-09** WHEN `runGoal` or `resumeGoal` starts, THE SYSTEM SHALL load the plugins before the first iteration and SHALL call the runtime's `dispose()` when it returns, whatever the outcome.
- **REQ-010-10** WHEN `run --dry-run` is used, THE SYSTEM SHALL load and validate the plugins, dispose of them, and change neither git nor `.nyitl/`.
- **REQ-010-11** WHEN a run starts with `--config <path>`, THE SYSTEM SHALL store the path in `state.runOptions.configPath`, repository-relative when it is inside the repository and absolute otherwise, and `resume` SHALL load the same file.
- **REQ-010-12** IF `state.runOptions.configPath` is missing from an existing `state.json`, THEN THE SYSTEM SHALL treat it as null.
- **REQ-010-13** WHEN the CLI starts `run`, `resume`, `status` or `verify`, THE SYSTEM SHALL pass the default user configuration path (`$XDG_CONFIG_HOME/nyitl/config.mjs`, or `~/.config/nyitl/config.mjs`) unless `NYITL_NO_USER_CONFIG=1` is set.
- **REQ-010-14** WHEN a failing iteration leaves the deterministic stall check below `stall_limit`, THE SYSTEM SHALL ask every stall detector, passing the round's recent machine receipts, and SHALL trip the `stall` breaker with the detector's reason when one returns `stalled: true`.
- **REQ-010-15** IF a stall detector throws or times out, THEN THE SYSTEM SHALL log a warning and keep the deterministic stall check unchanged.
- **REQ-010-16** THE SYSTEM SHALL provide `store.machineReceipts(spec, round, limit)` returning the newest non-paused machine receipts of the round, newest first.
- **REQ-010-17** WHEN the builder edits `nyitl.local.mjs` or a repository-local plugin file during a run, THE SYSTEM SHALL trip the `tamper` breaker.

## Human verification

**Objective:** TODO(human)
