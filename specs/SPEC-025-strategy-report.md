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
    - "packages/cli/src/**"
    - "tests/specs/SPEC-025/**"
  deny: []
  locked:
    - "tests/specs/SPEC-025/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs' 'tests/specs/SPEC-021/**/*.test.mjs' 'tests/specs/SPEC-024/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-025/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-025 — Strategy report

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 10.

nyitl measures, from its own receipts, what each strategy costs and delivers.

## Requirements

- **REQ-025-01** WHEN the owner runs `nyitl report [--json] [--spec <id>]`, THE SYSTEM SHALL read `.nyitl/receipts/**` and `state.json` and write nothing.
- **REQ-025-02** THE SYSTEM SHALL print, per spec and round, the strategy signature, iterations, attempts, tokens and cost with `unknown` and `partial` as in the closure trailers, the wall time as the sum of each receipt's `endedAt − startedAt`, whether the first iteration passed, the auditor findings per lens, and the human verdicts recorded for that round.
- **REQ-025-03** THE SYSTEM SHALL group rounds by strategy signature and print, per group, the number of rounds, the median cost and median iterations of the built rounds, and the share of human `pass` verdicts at the first verification.
- **REQ-025-04** IF a group has fewer than five rounds, THEN THE SYSTEM SHALL print it with the note `too few rounds to compare`.
- **REQ-025-05** WHERE `--json` is given, THE SYSTEM SHALL print the same figures as one JSON document.
- **REQ-025-06** THE SYSTEM SHALL never recommend a strategy.

## Human verification

**Objective:** TODO(human)
