---
id: SPEC-020
title: Best-of-N iterations
kind: task
status: draft
depends_on: ["SPEC-018", "SPEC-019"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/best-of.mjs"
    - "packages/core/src/loop-engine.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-020/**"
  deny: []
  locked:
    - "tests/specs/SPEC-020/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-020 — Best-of-N iterations

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 5.

N builders work in parallel workspaces; the locked tests and the gates pick the winner.

## Requirements

- **REQ-020-01** THE SYSTEM SHALL accept `bestOf: { n, when, adapters?, maxParallel? }` in the configuration and `--best-of <n>` on `nyitl run` and `nyitl resume`, with `n` from 2 to 8 and `when` `always` or `stall`, and SHALL raise a ConfigError or a usage error otherwise.
- **REQ-020-02** WHERE `bestOf.when` is `stall`, THE SYSTEM SHALL run an iteration as best-of-N only when the spec's `stallCount` is above 0, and as a single builder otherwise.
- **REQ-020-03** WHEN an iteration runs as best-of-N, THE SYSTEM SHALL create N workspaces from the branch's HEAD labelled `<spec>-i<iteration>-a<k>`, and run at most `maxParallel` of them at once (default N).
- **REQ-020-04** THE SYSTEM SHALL run attempt k with `adapters[k mod length]` when `adapters` is set and the builder's adapter otherwise, sending the iteration's prompt followed by the line `Attempt k of N: an independent attempt; other attempts may take another approach.`
- **REQ-020-05** THE SYSTEM SHALL run the Scope, builder, DB, test, side-effect and custom gates of each attempt in its workspace.
- **REQ-020-06** THE SYSTEM SHALL rank the attempts by passing every deterministic gate, then by fewer failed gates, then by the smaller sum of insertions and deletions, then by the lower k.
- **REQ-020-07** THE SYSTEM SHALL run the auditor only on attempts that passed every deterministic gate, in ranking order, and SHALL stop at the first one the auditor passes.
- **REQ-020-08** WHEN an attempt passes every gate, the auditor included, THE SYSTEM SHALL harvest it into the branch and close the spec as a passing iteration does.
- **REQ-020-09** IF no attempt passes every gate, THEN THE SYSTEM SHALL harvest the best-ranked attempt as the iteration's failing work and fail the iteration with that attempt's gate results.
- **REQ-020-10** THE SYSTEM SHALL keep every attempt's workspace before removing it.
- **REQ-020-11** THE SYSTEM SHALL count a best-of-N iteration as one iteration, and SHALL add the builder and gate usage of every attempt to the iteration's usage, so that the per-spec and goal budgets count it.
- **REQ-020-12** THE SYSTEM SHALL record in the receipt `attempts`, each with `k`, `adapter`, `usage`, `gates`, `diff`, `rank` and `harvested`, and the harvested attempt's gates as the receipt's gates.

## Human verification

**Objective:** TODO(human)
