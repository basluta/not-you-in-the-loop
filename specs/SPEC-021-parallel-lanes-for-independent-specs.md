---
id: SPEC-021
title: Parallel lanes for independent specs
kind: task
status: draft
depends_on: ["SPEC-019"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/lanes.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/closure.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-021/**"
  deny: []
  locked:
    - "tests/specs/SPEC-021/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-021/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-021 — Parallel lanes for independent specs

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 6.

Specs that split cleanly run at the same time, each in its own workspace; specs that do not stay sequential.

## Requirements

- **REQ-021-01** THE SYSTEM SHALL accept `lanes: <n>` in the configuration and `--lanes <n>` on `nyitl run` and `nyitl resume`, with `n` from 1 to 8, 1 meaning today's sequential run.
- **REQ-021-02** THE SYSTEM SHALL run two ready specs at the same time only when neither depends on the other, directly or transitively, and their `scope.allow` lists do not overlap.
- **REQ-021-03** THE SYSTEM SHALL consider two globs overlapping when one matches a literal path of the other, or when their literal prefixes, the segments before the first one holding `*` or `?`, are prefixes of one another.
- **REQ-021-04** WHEN a lane starts, THE SYSTEM SHALL create a workspace labelled `<spec>-lane` from the branch's HEAD and run the spec's whole loop inside it, with its own iterations, gates, auditor and budgets.
- **REQ-021-05** WHEN a lane's spec passes, THE SYSTEM SHALL integrate it alone, one lane at a time: harvest its work onto the branch's current HEAD, run the spec's verify commands on the main tree, and on success close the spec in the main tree as today.
- **REQ-021-06** IF the harvest does not apply or the verify commands fail on the main tree, THEN THE SYSTEM SHALL restore the branch, put the spec back in the queue as `ready`, and write a receipt naming the reason.
- **REQ-021-07** IF a lane trips a budget or stall breaker, THEN THE SYSTEM SHALL stop that lane only and let the others finish.
- **REQ-021-08** IF any lane trips the tamper breaker, THEN THE SYSTEM SHALL stop every lane and the run.
- **REQ-021-09** WHEN a pause arrives, THE SYSTEM SHALL pause every lane as SPEC-019 pauses a workspace, and `nyitl resume` SHALL restart each unfinished lane from its kept tree.
- **REQ-021-10** THE SYSTEM SHALL charge every lane's usage to the goal budget, checking it before any lane starts an iteration.

## Human verification

**Objective:** TODO(human)
