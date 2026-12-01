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
    - "packages/core/src/state-store.mjs"
    - "packages/core/src/tamper.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-020/**"
  deny: []
  locked:
    - "tests/specs/SPEC-020/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-020 — Best-of-N iterations

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 5, as amended by section 14.

N builders work in parallel workspaces; the locked tests and the gates pick the winner.

## Requirements

- **REQ-020-01** THE SYSTEM SHALL accept `bestOf: { n, when, adapters?, maxParallel? }` in the configuration, with `n` from 2 to 8, `when` `always` or `stall`, `adapters` a list of adapter names or `{ adapter, model?, options? }` descriptors and `1 ≤ maxParallel ≤ n` (default n), and SHALL raise a ConfigError otherwise.
- **REQ-020-02** THE SYSTEM SHALL accept `--best-of <n>` on `nyitl run` and `nyitl resume`, with n from 1 to 8, setting `n` and `when: always`, `--best-of 1` turning best-of-N off.
- **REQ-020-03** WHERE the best-of-N trigger is `stall`, THE SYSTEM SHALL run as best-of-N exactly the iterations of a spec whose `stallCount` is above 0, and the others with a single builder.
- **REQ-020-04** WHEN an iteration runs as best-of-N, THE SYSTEM SHALL create one workspace per attempt k from 1 to N, labelled `<spec>-r<round>-i<iteration>-a<k>`, from the branch's HEAD as both `originBase` and `checkout`, running at most `maxParallel` attempts at once.
- **REQ-020-05** THE SYSTEM SHALL run attempt k with `adapters[(k − 1) mod length]` when `adapters` is set and the builder's adapter otherwise, never inheriting a model across different adapters, sending the iteration's prompt followed by the line `Attempt k of N: an independent attempt; other attempts may take another approach.`
- **REQ-020-06** THE SYSTEM SHALL apply `iteration_timeout_ms` to each attempt on its own.
- **REQ-020-07** THE SYSTEM SHALL run, in each attempt's workspace, the Scope, builder, DB, test, side-effect and `post-test` gates, with the side-effect check after the `post-test` gates.
- **REQ-020-08** IF any attempt's tamper detection finds tampering, THEN THE SYSTEM SHALL abort every attempt, keep and remove every workspace, and trip the `tamper` breaker.
- **REQ-020-09** THE SYSTEM SHALL rank the attempts that passed every deterministic gate first, by the smaller sum of insertions and deletions and then the lower k, and the others by the furthest gate reached in pipeline order, then a non-zero diff before a zero diff, then the lower k.
- **REQ-020-10** THE SYSTEM SHALL run the `pre-auditor` gates, their side-effect check and the auditor only on attempts that passed every deterministic gate, in ranking order, stopping at the first one that passes them all, and SHALL check the budgets before each auditor call.
- **REQ-020-11** WHEN an attempt passes every gate, THE SYSTEM SHALL harvest it into the main tree and close the spec as a passing iteration does.
- **REQ-020-12** IF no attempt passes every gate, THEN THE SYSTEM SHALL harvest the best-ranked attempt as the iteration's failing work and fail the iteration with that attempt's gate results.
- **REQ-020-13** THE SYSTEM SHALL keep every attempt's workspace before removing it.
- **REQ-020-14** THE SYSTEM SHALL count a best-of-N iteration as one iteration, call the iteration hooks once for it, and add every attempt's builder and gate usage to it with the usage sum rule of design section 14, item 12.
- **REQ-020-15** THE SYSTEM SHALL record in the receipt `attempts`, each with `k`, `adapter`, `usage`, `gates`, `diff`, `rank` and `harvested`, and the harvested attempt's gates as the receipt's gates.
- **REQ-020-16** THE SYSTEM SHALL never run a spec whose resolved strategy uses best-of-N in a parallel lane.

## Human verification

**Objective:** TODO(human)
