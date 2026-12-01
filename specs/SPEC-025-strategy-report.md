---
id: SPEC-025
title: Strategy report
kind: task
status: draft
depends_on: ["SPEC-024"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/report.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/plugins/registry.mjs"
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-025/**"
  deny: []
  locked:
    - "tests/specs/SPEC-025/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs' 'tests/specs/SPEC-021/**/*.test.mjs' 'tests/specs/SPEC-024/**/*.test.mjs' 'tests/specs/SPEC-025/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-025 — Strategy report

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 10, as amended by section 14.

nyitl measures, from its own receipts, what each strategy costs and delivers. It states what happened and never recommends a strategy.

## Requirements

- **REQ-025-01** WHEN the owner runs `nyitl report [--json] [--spec <id>]`, THE SYSTEM SHALL read `.nyitl/receipts/**` and `state.json` and write nothing.
- **REQ-025-02** IF there is no `.nyitl/state.json`, THEN THE SYSTEM SHALL print `nothing to report` and exit 0, and IF `--spec` names a spec with no receipts, THEN THE SYSTEM SHALL exit 1 naming it.
- **REQ-025-03** THE SYSTEM SHALL count, per spec and round, the iterations as the machine receipts that are not paused, the attempts as the sum of each iteration's attempts with a single-builder iteration counting one, the tokens and cost with `unknown` and `partial` as in the closure trailers, and the wall time as the sum of `endedAt − startedAt` over those receipts.
- **REQ-025-04** THE SYSTEM SHALL report, per spec and round, the strategy signature (`default` for receipts without one), whether the round's first iteration passed, the number of auditor findings per lens over the round's receipts with a generalist audit counted under `general`, and the human verdicts recorded for that round.
- **REQ-025-05** THE SYSTEM SHALL group rounds by signature and print per group the number of rounds, the median cost and the median iterations of its built rounds, and the share of rounds whose first human verdict was `pass` among the rounds with at least one verdict.
- **REQ-025-06** THE SYSTEM SHALL compute a median as the middle value, the mean of the two middle values for an even count, and null for zero values, counting a partially known cost by its known part and flagging the group as partial.
- **REQ-025-07** WHERE a group has fewer than five rounds, THE SYSTEM SHALL print it with the note `too few rounds to compare`.
- **REQ-025-08** WHERE `--json` is given, THE SYSTEM SHALL print one JSON document `{ specs: [{ id, rounds: [{ round, signature, iterations, attempts, tokens, costUsd, partial, wallMs, firstPass, lensFindings, verdicts }] }], groups: [{ signature, rounds, medianCostUsd, medianIterations, firstVerificationPassShare, partial, note }] }`.
- **REQ-025-09** WHERE `--spec` is given, THE SYSTEM SHALL restrict both the per-spec figures and the groups to that spec.

## Human verification

**Objective:** TODO(human)
