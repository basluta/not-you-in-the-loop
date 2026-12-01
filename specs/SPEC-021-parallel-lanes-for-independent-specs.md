---
id: SPEC-021
title: Parallel lanes for independent specs
kind: task
status: draft
depends_on: ["SPEC-019", "SPEC-020"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/lanes.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/loop-engine.mjs"
    - "packages/core/src/closure.mjs"
    - "packages/core/src/state-store.mjs"
    - "packages/core/src/startup.mjs"
    - "packages/core/src/tamper.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-021/**"
  deny: []
  locked:
    - "tests/specs/SPEC-021/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs' 'tests/specs/SPEC-021/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-021 — Parallel lanes for independent specs

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 6, as amended by section 14.

Specs that split cleanly run at the same time, each in its own workspace; specs that do not stay sequential.

## Requirements

- **REQ-021-01** THE SYSTEM SHALL accept `lanes: <n>` in the configuration and `--lanes <n>` on `nyitl run` and `nyitl resume`, with n from 1 to 8, 1 meaning today's sequential run.
- **REQ-021-02** THE SYSTEM SHALL run two ready specs at the same time only when neither depends on the other, directly or transitively, neither uses best-of-N or `lane: false`, and their `scope.allow` lists do not overlap.
- **REQ-021-03** THE SYSTEM SHALL consider two globs overlapping when one matches a literal path of the other, or when their literal prefixes, the segments before the first one holding `*` or `?`, are prefixes of one another, an empty prefix overlapping every glob, comparing case-folded values when `core.ignorecase` is true.
- **REQ-021-04** WHERE only one spec is runnable, THE SYSTEM SHALL run it in the main tree as today.
- **REQ-021-05** WHEN a lane slot is free and an eligible spec is waiting, THE SYSTEM SHALL start a lane for it at once, in a workspace labelled `<spec>-r<round>-l<n>` with n increasing, created from the branch's HEAD as its `originBase`, which also becomes the spec's `baseSha`.
- **REQ-021-06** THE SYSTEM SHALL record every lane in `state.lanes` with its spec, label, `originBase`, ref and status, and run the spec's whole loop inside its workspace.
- **REQ-021-07** WHEN a lane's spec passes, THE SYSTEM SHALL integrate lanes one at a time, persisting `integrating: { spec, preHarvestHead, ref }` before touching the main tree.
- **REQ-021-08** THE SYSTEM SHALL integrate a lane by taking a tamper snapshot, harvesting it, running the Scope gate on the harvested changes, the DB, test and `post-test` gates, the side-effect check, the `pre-auditor` gates and the side-effect check again, running the auditor whenever HEAD moved since the lane's `originBase`, and then closing the spec.
- **REQ-021-09** IF any integration step or the closure fails, THEN THE SYSTEM SHALL reset the main tree to `preHarvestHead`, clean it, clear `integrating`, record a failing iteration whose receipt carries an `integration` gate and counts toward the budgets and the stall check, move the spec's `baseSha` to the current HEAD, and queue the spec again.
- **REQ-021-10** WHEN `resume` finds an `integrating` entry, THE SYSTEM SHALL reset the main tree to its `preHarvestHead`, clean it and clear the entry before anything else of the run.
- **REQ-021-11** IF a lane trips a breaker, THEN THE SYSTEM SHALL pause the other lanes, keeping their work, and stop the run with that `breakerReason` and its `breakerSpec`.
- **REQ-021-12** WHEN a pause arrives, THE SYSTEM SHALL let a running integration finish or roll back, then pause every lane as SPEC-019 pauses a workspace.
- **REQ-021-13** WHEN `nyitl resume` continues lanes after a pause, THE SYSTEM SHALL first commit the human's changes as a `manual` checkpoint as today, then restart each unfinished lane from its kept tree with its `originBase` unchanged.
- **REQ-021-14** THE SYSTEM SHALL check the goal budget before any lane starts an iteration and each lane's per-spec budgets as today.

## Human verification

**Objective:** TODO(human)
