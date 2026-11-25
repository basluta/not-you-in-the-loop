---
id: SPEC-003
title: DB truth gate
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow: ["packages/core/src/gates/db.mjs", "packages/core/src/db/**", "packages/core/src/config.mjs", "packages/core/src/types.mjs", "tests/specs/SPEC-003/**"]
  deny: []
  locked: ["tests/specs/SPEC-003/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-003/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-003 — DB truth gate

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §5.5 step 6.3. A spec declares its checks in a `db` frontmatter section, read from `frontmatter.extensions` (SPEC-011). Proposing a `db` section from `nyitl init` is left to a later spec, since it touches the scanner and the templates.

The database is the arbiter: after the builder runs, read-only queries check what the application really persists. The core keeps no database driver; queries go through a command the project configures.

## Requirements

- **REQ-003-01** WHERE `config.db` is configured and the spec declares `db` checks in `frontmatter.extensions.db`, THE SYSTEM SHALL run each check in the DB gate, after the builder gate and before the Test gate.
- **REQ-003-02** WHERE `config.db` is absent or the spec declares no `db` checks, THE SYSTEM SHALL return `skip`.
- **REQ-003-03** THE SYSTEM SHALL run every query through the command configured in `config.db.query`, without a shell, inside a read-only transaction that is always rolled back.
- **REQ-003-04** IF a query fails, including a write refused by the read-only transaction, THEN THE SYSTEM SHALL fail the gate with the check's name and the database's error.
- **REQ-003-05** WHEN a check's rows differ from its expected rows, THE SYSTEM SHALL fail the gate with the check's name, the expected rows and the actual rows.
- **REQ-003-06** THE SYSTEM SHALL read the connection string from the environment variable named in `config.db.env`, and SHALL never write it to a receipt, a prompt or a log.
- **REQ-003-07** THE SYSTEM SHALL accept a `db` section in `nyitl.config.mjs` holding `query` (an argv array) and `env`, and SHALL raise a ConfigError for any other key.

## Human verification

**Objective:** TODO(human)
