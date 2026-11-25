---
id: SPEC-005
title: Control plane dashboard
kind: task
status: draft
depends_on: ["SPEC-004"]
context_files: []
commit:
  type: feat
  scope: dashboard
scope:
  allow: ["packages/dashboard/**", "tests/specs/SPEC-005/**"]
  deny: []
  locked: ["tests/specs/SPEC-005/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-005/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-005 — Control plane dashboard

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §2 non-goals and §5.7; `packages/dashboard/README.md`. `AGENTS.md`: Svelte and Tailwind.

## Requirements

- **REQ-005-01** THE SYSTEM SHALL provide a dashboard built with Svelte and Tailwind, served by the control server (SPEC-004).
- **REQ-005-02** THE SYSTEM SHALL show the goal and each spec's status, round, iterations, tokens and cost, and SHALL update them live from the Server-Sent Events stream.
- **REQ-005-03** THE SYSTEM SHALL show each receipt's gates with their verdicts, details and output tails.
- **REQ-005-04** THE SYSTEM SHALL provide a verification view that shows a built spec's `## Human verification` section verbatim, its final commit and the summary of its machine work.
- **REQ-005-05** WHEN the human enters a verdict in the verification view, THE SYSTEM SHALL require a note for `fail`, show the verdict back for confirmation, and submit it with the one-time code of the control server.
- **REQ-005-06** THE SYSTEM SHALL offer a pause button that calls the control server's pause endpoint.

## Human verification

**Objective:** TODO(human)
