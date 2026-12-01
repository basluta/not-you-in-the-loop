---
id: SPEC-023
title: Verbatim brief
kind: task
status: draft
depends_on: ["SPEC-015", "SPEC-022"]
context_files: []
commit:
  type: feat
  scope: intake
scope:
  allow:
    - "packages/plugin-intake/**"
    - "tests/specs/SPEC-023/**"
  deny: []
  locked:
    - "tests/specs/SPEC-023/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-015/**/*.test.mjs' 'tests/specs/SPEC-022/**/*.test.mjs' 'tests/specs/SPEC-023/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-023 — Verbatim brief

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 8, as amended by section 14.

The client's own words travel unparaphrased into every planned spec.

## Requirements

- **REQ-023-01** THE SYSTEM SHALL accept an optional `brief` in `bundle.yaml`, and SHALL report an error naming the field when it is not a string.
- **REQ-023-02** WHERE a bundle has a brief, THE SYSTEM SHALL put it in the planner prompt and in the council's vote prompt under the heading `# Brief (verbatim — do not paraphrase)`, counting it toward `maxContextBytes`.
- **REQ-023-03** WHERE a bundle has a brief, THE SYSTEM SHALL copy it into each planned spec's body as a section `## Brief (verbatim)` placed before `## Requirements`, splitting it on `\r\n`, `\r` or `\n`, prefixing each line with `> ` and writing blank lines as `>`.
- **REQ-023-04** IF a rendered spec with its brief does not parse with exactly one human verification section whose objective is `TODO(human)`, THEN THE SYSTEM SHALL write no spec and exit 1.
- **REQ-023-05** WHEN the owner runs `nyitl intake show <id>`, THE SYSTEM SHALL print the brief.

## Human verification

**Objective:** TODO(human)
