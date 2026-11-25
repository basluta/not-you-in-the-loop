---
id: SPEC-001
title: External Auditor gate
kind: task
status: ready
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow: ["packages/core/src/gates/auditor.mjs", "packages/core/src/auditor/**", "tests/specs/SPEC-001/**"]
  deny: []
  locked: ["tests/specs/SPEC-001/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
  max_tokens: 400000
  max_usd: 10
---

# SPEC-001 — External Auditor gate

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §5.5 step 6.7 and §5.11.

The Auditor reads the full diff of the round against the constitution and the spec, on a model family different from the builder's, and only on a tree that passed every integrity check.

## Requirements

- **REQ-001-01** WHEN the auditor gate runs, THE SYSTEM SHALL invoke the adapter named by `config.auditor` with a prompt containing the constitution, the spec, the full round diff and the reopen feedback.
- **REQ-001-02** WHERE `config.auditor` is absent, THE SYSTEM SHALL return `skip` with details `no auditor configured`.
- **REQ-001-03** WHEN the auditor's `resultText` ends with a line `{"nyitlAudit":{"verdict":"pass"|"fail","findings":[…]}}`, THE SYSTEM SHALL return that verdict, with the findings in the details.
- **REQ-001-04** IF the auditor output has no parseable verdict, or the adapter exits non-zero or exceeds `config.auditor.timeout_ms`, THEN THE SYSTEM SHALL fail the gate with details starting `auditor unavailable`.
- **REQ-001-05** IF the auditor changes any file in the working tree, THEN THE SYSTEM SHALL restore the tree to its state before the audit, preserving the builder's uncommitted work, and fail the gate with details starting `auditor modified`.
- **REQ-001-06** THE SYSTEM SHALL report the auditor's usage in the gate result.
- **REQ-001-07** WHERE the auditor resolves to the same adapter and model as `ctx.builder`, THE SYSTEM SHALL add the warning `maker and checker share a brain` to the details.

## Human verification

**Objective:** On a throwaway repo I run `nyitl run` on a spec whose builder makes the tests pass but ignores one requirement, and I see the auditor fail the iteration with a finding that names it. Then I set the auditor to the builder's adapter and model, and I see the warning `maker and checker share a brain` in the receipt.
