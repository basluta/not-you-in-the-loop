---
id: SPEC-004
title: Local control server
kind: task
status: draft
depends_on: []
context_files: []
commit:
  type: feat
  scope: server
scope:
  allow: ["packages/server/**", "packages/cli/src/commands/ui.mjs", "tests/specs/SPEC-004/**"]
  deny: []
  locked: ["tests/specs/SPEC-004/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-004/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-004 — Local control server

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §2 non-goals and §5.7; `packages/server/README.md`.

A local server that shows the run and its receipts over REST and Server-Sent Events, for the dashboard (SPEC-005).

## Requirements

- **REQ-004-01** WHEN the owner runs `nyitl ui`, THE SYSTEM SHALL start the control server bound to `127.0.0.1` on port `4321`.
- **REQ-004-02** THE SYSTEM SHALL serve REST endpoints for the goal status, each spec with its status and counters, the receipts, and the specs awaiting human verification.
- **REQ-004-03** THE SYSTEM SHALL push every change to `state.json`, every new receipt and every verdict to connected clients as Server-Sent Events.
- **REQ-004-04** THE SYSTEM SHALL expose the verification status read-only, and SHALL accept no request that edits a spec, `state.json` or a receipt, except a verdict submitted under REQ-004-07.
- **REQ-004-05** WHEN a client requests a pause, THE SYSTEM SHALL pause the runner through the same control file and signal as `nyitl pause`.
- **REQ-004-06** IF a request carries a `Host` header other than `localhost:4321` and `127.0.0.1:4321`, or an `Origin` header other than `http://localhost:4321` and `http://127.0.0.1:4321`, THEN THE SYSTEM SHALL reject it with status 403.
- **REQ-004-07** WHEN a client submits a verdict, THE SYSTEM SHALL record it only with the one-time code printed in the terminal that runs `nyitl ui`, through the same code path and confirmation rules as `nyitl verify`.
- **REQ-004-08** THE SYSTEM SHALL use Node built-ins only.
- **REQ-004-09** WHERE `packages/dashboard/dist` exists, THE SYSTEM SHALL serve its static files at `/`, so that SPEC-005 builds into that folder without touching the server.

## Human verification

**Objective:** TODO(human)
