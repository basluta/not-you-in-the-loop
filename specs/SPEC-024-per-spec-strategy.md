---
id: SPEC-024
title: Per-spec strategy
kind: task
status: draft
depends_on: ["SPEC-020", "SPEC-021"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/strategy.mjs"
    - "packages/core/src/spec-parser.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/loop-engine.mjs"
    - "packages/core/src/lanes.mjs"
    - "packages/core/src/best-of.mjs"
    - "packages/core/src/closure.mjs"
    - "packages/core/src/commit-message.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/cli/src/**"
    - "tests/specs/SPEC-024/**"
  deny: []
  locked:
    - "tests/specs/SPEC-024/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-001/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-018/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs' 'tests/specs/SPEC-020/**/*.test.mjs' 'tests/specs/SPEC-021/**/*.test.mjs' 'tests/specs/SPEC-024/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-024 — Per-spec strategy

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 9, as amended by section 14.

The owner states, per spec, which strategies apply; nyitl never infers one.

## Requirements

- **REQ-024-01** THE SYSTEM SHALL read a spec's `strategy` section from `frontmatter.extensions.strategy`, holding optional `lenses` (a list, `[]` turning lenses off), `bestOf` (an object, or `false` turning it off) and `lane` (a boolean).
- **REQ-024-02** IF a spec's `strategy` has an unknown key or an invalid value, THEN THE SYSTEM SHALL report a parse error naming the spec and the field.
- **REQ-024-03** THE SYSTEM SHALL resolve each strategy field from the CLI flags, then the spec's `strategy`, then the configuration, field by field, leaving it off otherwise, except that `--lanes` never overrides `lane: false`.
- **REQ-024-04** WHERE a spec's `strategy.lane` is `false`, THE SYSTEM SHALL never run it in parallel with another spec.
- **REQ-024-05** THE SYSTEM SHALL resolve a spec's strategy when the spec starts, and again whenever `resume` brings different flags, applying the new one from the next iteration.
- **REQ-024-06** THE SYSTEM SHALL record in every receipt `strategy: { signature, lenses, bestOf, lane }`, the signature joining with `;`, in this order and omitting unset parts, `lenses=<sorted names joined by +>`, `bestOf=<n>@<when>[:<adapters joined by +>]` and `lane=off`, and reading `default` when no strategy applies.
- **REQ-024-07** THE SYSTEM SHALL add the trailer `Nyitl-Strategy: <signature>` to a spec's closure commit and to its preflight message when the signature is not `default`.
- **REQ-024-08** WHEN `nyitl run --dry-run` runs, THE SYSTEM SHALL print each spec's resolved strategy signature.

## Human verification

**Objective:** TODO(human)
