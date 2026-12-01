---
id: SPEC-018
title: Auditor lenses
kind: task
status: draft
depends_on: ["SPEC-001", "SPEC-010", "SPEC-026"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/gates/auditor.mjs"
    - "packages/core/src/auditor/**"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "tests/specs/SPEC-018/**"
  deny: []
  locked:
    - "tests/specs/SPEC-018/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-018 — Auditor lenses

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 3.

Several focused audits instead of one generalist audit: the talk's team of specialised reviewers.

## Requirements

- **REQ-018-01** WHERE `config.auditor.lenses` is absent or empty, THE SYSTEM SHALL run the single audit SPEC-001 specifies, unchanged.
- **REQ-018-02** THE SYSTEM SHALL accept as a lens the name `requirements`, `test-integrity`, `scope-security` or `simplicity`, or an object `{ name, instructions, adapter?, model? }`.
- **REQ-018-03** IF a lens name does not match `^[a-z][a-z0-9-]*$`, repeats another lens's name, or names an unknown built-in lens, or a custom lens has empty instructions, THEN THE SYSTEM SHALL raise a ConfigError naming the lens.
- **REQ-018-04** THE SYSTEM SHALL write into each built-in lens's prompt the focus that design section 3.2 gives it, under a `# Lens: <name>` heading after SPEC-001's prompt.
- **REQ-018-05** WHERE `config.auditor.lenses` is set, THE SYSTEM SHALL run one auditor call per lens, one after the other, with the lens's adapter and model when it names them and the auditor's otherwise.
- **REQ-018-06** THE SYSTEM SHALL run every lens even after one has failed.
- **REQ-018-07** THE SYSTEM SHALL check each lens's call for tree changes as REQ-001-05 does, restoring the tree and failing that lens with details starting `auditor modified`.
- **REQ-018-08** IF any lens fails or is unavailable, THEN THE SYSTEM SHALL fail the auditor gate with details naming every lens with its verdict and findings.
- **REQ-018-09** THE SYSTEM SHALL store in the gate's `meta.lenses` each lens's `name`, `verdict`, `findings` and `usage`, and SHALL report as the gate's usage the sum of the lenses' usage.
- **REQ-018-10** THE SYSTEM SHALL add the warning `maker and checker share a brain` for each lens whose adapter and model are the builder's.
- **REQ-018-11** THE SYSTEM SHALL add `GateCtx.contextSections` (SPEC-026) to every lens's prompt, after the constitution and before the spec.

## Human verification

**Objective:** TODO(human)
