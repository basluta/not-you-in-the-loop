---
id: SPEC-007
title: Layered external configuration
kind: task
status: draft
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/core/src/tamper.mjs"
    - "tests/specs/SPEC-007/**"
  deny: []
  locked:
    - "tests/specs/SPEC-007/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-007 — Layered external configuration

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 3 and 9.

## Requirements

- **REQ-007-01** WHEN `loadConfig(repoRoot, opts)` is called, THE SYSTEM SHALL load at most three layers in this order of increasing precedence: the user layer at `opts.userConfigPath`, the repository layer at `<repoRoot>/nyitl.config.mjs`, and the local layer at `opts.configPath` or, when it is absent, `<repoRoot>/nyitl.local.mjs`.
- **REQ-007-02** IF `opts.userConfigPath` is not provided, THEN THE SYSTEM SHALL NOT read any user-layer file outside the repository, while still loading an explicit `opts.configPath`.
- **REQ-007-03** THE SYSTEM SHALL replace `builder`, `auditor`, `decision`, `commit.sign` and `verify.timeout_ms` with the value of the highest layer that sets them.
- **REQ-007-04** THE SYSTEM SHALL take `paths.specs` and `paths.constitution` only from the repository layer, and SHALL record a warning in `configWarnings` when the user or local layer sets them.
- **REQ-007-05** THE SYSTEM SHALL compute `tamper.watch` and `context.files` as the deduplicated union of every layer, so that no layer can remove an entry set by another layer.
- **REQ-007-06** THE SYSTEM SHALL concatenate `gates` and `plugins` in the order user, repository, local, and SHALL raise a ConfigError when two entries share a name.
- **REQ-007-07** THE SYSTEM SHALL combine hooks of the same name into one hook that calls every layer's function in the order user, repository, local, catching each function's exception separately and reporting it as a hook failure without skipping the remaining functions.
- **REQ-007-08** THE SYSTEM SHALL merge `budget`, `goalBudget` and `commit.trailers` key by key, the higher layer winning per key.
- **REQ-007-09** THE SYSTEM SHALL validate the `plugins`, `decision` and `compressors` sections and SHALL raise a ConfigError naming the offending field for an unknown key or an invalid shape.
- **REQ-007-10** WHEN the local layer file or a declared plugin path resolves inside the repository, THE SYSTEM SHALL add its repository-relative path to `protectedPaths`, to `tamper.watch` and to the list returned by `globalDeny`.
- **REQ-007-11** WHEN a loaded configuration file or a declared plugin path resolves outside the repository, THE SYSTEM SHALL fingerprint it by absolute path in every tamper snapshot, so that a change to it during a run trips the `tamper` breaker.
- **REQ-007-12** THE SYSTEM SHALL list every loaded configuration file in `sources`, in load order.
- **REQ-007-13** THE SYSTEM SHALL treat a bare plugin binary name (one without a `/`) as a command on `PATH` and SHALL NOT add it to `protectedPaths`.

## Human verification

**Objective:** TODO(human)
