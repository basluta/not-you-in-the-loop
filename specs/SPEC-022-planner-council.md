---
id: SPEC-022
title: Planner council
kind: task
status: draft
depends_on: ["SPEC-015"]
context_files: []
commit:
  type: feat
  scope: intake
scope:
  allow:
    - "packages/plugin-intake/**"
    - "tests/specs/SPEC-022/**"
  deny: []
  locked:
    - "tests/specs/SPEC-022/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs' 'tests/specs/SPEC-015/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-022/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-022 — Planner council

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 7.

Models of different families propose plans and rank them blind; the owner picks one.

## Requirements

- **REQ-022-01** WHEN the owner runs `nyitl plan <id> --council <a>,<b>[,…]` with two to five distinct adapters, THE SYSTEM SHALL run the SPEC-015 planner once per adapter through `runReadOnly`.
- **REQ-022-02** IF fewer than two council members return a valid plan, THEN THE SYSTEM SHALL report every invalid result and exit 1 without asking for votes.
- **REQ-022-03** THE SYSTEM SHALL label the valid plans `A`, `B`, `C`… in an order shuffled with `sfc32` seeded from the bundle hash and the council number, so that the same inputs give the same labels.
- **REQ-022-04** THE SYSTEM SHALL ask every council member, through `runReadOnly`, to rank every labelled plan, its own included without being told which it is, and to answer `{ "ranking": [...], "reasons": {...} }`.
- **REQ-022-05** IF a vote is not a JSON object whose ranking lists each label exactly once, THEN THE SYSTEM SHALL drop that vote and report it.
- **REQ-022-06** THE SYSTEM SHALL rank the plans by Borda count, a plan ranked first among m plans by a judge receiving m − 1 points and the last 0, with ties going to the earlier label.
- **REQ-022-07** THE SYSTEM SHALL save the plans, the votes, the label map and the ranking under `.nyitl/intake/<id>/council-<n>/`, print the ranking with every judge's reasons and every member's usage, and write no spec.
- **REQ-022-08** WHEN the owner runs `nyitl plan <id> --use council-<n>:<label>`, THE SYSTEM SHALL render exactly that plan into draft specs with SPEC-015's validation and rendering, recording the council number and label in the plan record.
- **REQ-022-09** IF the plugin option `councilMaxUsd` is set and the recorded cost of the bundle's previous council exceeds it, THEN THE SYSTEM SHALL refuse to start another council.

## Human verification

**Objective:** TODO(human)
