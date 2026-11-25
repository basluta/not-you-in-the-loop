---
id: SPEC-003
title: DB truth gate
kind: task
status: draft
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow: ["packages/core/src/gates/db.mjs", "packages/core/src/db/**", "tests/specs/SPEC-003/**"]
  deny: []
  locked: ["tests/specs/SPEC-003/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-003/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-003 — DB truth gate

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §5.5 step 6.3 and §5.12 (DB detection deferred here).

The database is the arbiter: after the builder runs, read-only queries check what the application really persists. The core keeps no database driver; queries go through a command the project configures.

## Requirements

- **REQ-003-01** WHERE `config.db` is configured and the spec declares `db` checks, THE SYSTEM SHALL run each check in the DB gate, after the builder gate and before the Test gate.
- **REQ-003-02** WHERE `config.db` is absent or the spec declares no `db` checks, THE SYSTEM SHALL return `skip`.
- **REQ-003-03** THE SYSTEM SHALL run every query through the command configured in `config.db.query`, without a shell, inside a read-only transaction that is always rolled back.
- **REQ-003-04** IF a query fails, including a write refused by the read-only transaction, THEN THE SYSTEM SHALL fail the gate with the check's name and the database's error.
- **REQ-003-05** WHEN a check's rows differ from its expected rows, THE SYSTEM SHALL fail the gate with the check's name, the expected rows and the actual rows.
- **REQ-003-06** THE SYSTEM SHALL read the connection string from the environment variable named in `config.db.env`, and SHALL never write it to a receipt, a prompt or a log.
- **REQ-003-07** WHEN `nyitl init` finds a Supabase or Prisma configuration, THE SYSTEM SHALL propose a commented `db` section in the generated config.

## Human verification

**Objective:** TODO(human)
