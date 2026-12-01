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
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-015/**/*.test.mjs' 'tests/specs/SPEC-022/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-022 — Planner council

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 7, as amended by section 14.

Models of different families propose plans and rank them blind; the owner picks one.

## Requirements

- **REQ-022-01** THE SYSTEM SHALL accept `nyitl plan <id> --council <m>,<m>[,…]` with two to five distinct members, each an adapter name or a profile of the intake plugin option `profiles` holding `{ adapter, model?, options? }`.
- **REQ-022-02** IF `--council` lists fewer than two or more than five members, a duplicate or an unknown member, or comes with `--use` or `--adapter`, THEN THE SYSTEM SHALL exit 1 with a usage error before anything else.
- **REQ-022-03** THE SYSTEM SHALL apply every SPEC-015 precondition to a council (run lock, clean tree, bundle checks, and each member's `readOnly` and attachment capabilities) before spawning any member.
- **REQ-022-04** THE SYSTEM SHALL have each member propose a plan through `runReadOnly`, validate each result as REQ-015-12 and REQ-015-13 do, and drop and report every invalid one.
- **REQ-022-05** IF fewer than two plans are valid, THEN THE SYSTEM SHALL save the council's record and exit 1 without asking for votes.
- **REQ-022-06** THE SYSTEM SHALL number councils from 1 and label the valid plans `A`, `B`, `C`… by a Fisher–Yates pass over them in `--council` order, from the last index down with `j = floor(u · (i + 1))`, `u` drawn from `sfc32` seeded with the first 16 bytes of `sha256(bundleHash + ':' + n)` as four big-endian uint32 words after 15 discarded outputs.
- **REQ-022-07** THE SYSTEM SHALL ask every member, including one whose plan failed, through `runReadOnly`, to rank every labelled plan without being told whose it is, answering one JSON object, optionally inside a single fenced block, `{ "ranking": [...], "reasons": {...} }` with a reason for every label.
- **REQ-022-08** IF a vote's ranking does not list each label exactly once or a reason is missing, THEN THE SYSTEM SHALL drop that vote and report it.
- **REQ-022-09** IF no vote is valid, THEN THE SYSTEM SHALL save the council's record and exit 1 without a ranking.
- **REQ-022-10** THE SYSTEM SHALL rank the plans by Borda count, a plan ranked first among m plans by a judge receiving m − 1 points and the last 0, with ties going to the earlier label.
- **REQ-022-11** THE SYSTEM SHALL save `labels.json`, `proposals/<label>.json`, `votes/<member>.json`, `ranking.json` and `record.json` (usage per member and the bundle hash) under `.nyitl/intake/<id>/council-<n>/`, print the ranking with every judge's reasons and every member's usage, and write no spec.
- **REQ-022-12** WHEN the owner runs `nyitl plan <id> --use council-<n>:<label>`, THE SYSTEM SHALL render exactly that plan into draft specs with SPEC-015's validation, rendering, `--goal` and `--replace-drafts` handling, and record `council: { n, label }` in the plan record.
- **REQ-022-13** IF `--use` names a missing council or label, or the bundle's hash differs from the one in the council's record, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-022-14** IF the plugin option `councilMaxUsd` is set and the bundle's cumulative recorded council cost exceeds it before proposals or before votes, THEN THE SYSTEM SHALL stop the council, counting an unknown cost as 0 with a warning.

## Human verification

**Objective:** TODO(human)
