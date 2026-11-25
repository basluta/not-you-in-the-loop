---
id: SPEC-012
title: Read-only adapter runs with attachments
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/adapters/**"
    - "packages/core/src/plugins/commands.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/types.mjs"
    - "tests/smoke/SPEC-012*.smoke.mjs"
    - "tests/specs/SPEC-012/**"
  deny: []
  locked:
    - "tests/specs/SPEC-012/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-012 — Read-only adapter runs with attachments

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, section 7.5 as amended by section 14 (items 3 and 8).

## Requirements

- **REQ-012-01** THE SYSTEM SHALL accept on every adapter run the optional inputs `readOnly`, a boolean, and `attachments`, an array of `{ path, media }` in which `path` is absolute and `media` is `image` or `pdf`.
- **REQ-012-02** THE SYSTEM SHALL expose on every built-in adapter `capabilities: { readOnly, attachments }`, and SHALL treat a plugin adapter without `capabilities` as `{ readOnly: false, attachments: [] }`.
- **REQ-012-03** IF an adapter is asked for `readOnly` or for an attachment media its capabilities do not declare, or an attachment path is not absolute, THEN THE SYSTEM SHALL throw an AdapterCapabilityError, exported from `@nyitl/core`, before spawning any process.
- **REQ-012-04** WHEN the `claude` adapter runs with `readOnly`, THE SYSTEM SHALL allow only the `Read`, `Glob` and `Grep` tools, pass `--disallowedTools` for `Edit`, `Write`, `Bash` and `NotebookEdit`, and use neither the `acceptEdits` permission mode nor `--dangerously-skip-permissions`, even with `bypassPermissions` set.
- **REQ-012-05** WHEN the `claude` adapter runs with attachments, THE SYSTEM SHALL append to the prompt an instruction to open each attachment with the `Read` tool, followed by the attachments' absolute paths.
- **REQ-012-06** THE SYSTEM SHALL declare the `claude` adapter's capabilities as `readOnly: true` with the attachments `image` and `pdf`.
- **REQ-012-07** WHEN the `codex` adapter runs with `readOnly`, THE SYSTEM SHALL pass `--sandbox read-only` instead of `--sandbox workspace-write`.
- **REQ-012-08** WHEN the `codex` adapter runs with image attachments, THE SYSTEM SHALL pass each one as `--image <path>`.
- **REQ-012-09** THE SYSTEM SHALL declare the `codex` adapter's capabilities as `readOnly: true` with the attachment `image`, and the `agy` adapter's as `readOnly: false` with no attachment.
- **REQ-012-10** THE SYSTEM SHALL take the `command` adapter's capabilities from `options.capabilities`, defaulting to `readOnly: false` with no attachment.
- **REQ-012-11** WHERE the `command` adapter runs with `readOnly`, THE SYSTEM SHALL set `NYITL_READ_ONLY=1` in the child's environment, and WHERE it runs with attachments, THE SYSTEM SHALL set `NYITL_ATTACHMENTS` to a JSON array of them.
- **REQ-012-12** WHEN an adapter runs without `readOnly` and without attachments, THE SYSTEM SHALL spawn the same argv with the same prompt as before this spec.
- **REQ-012-13** THE SYSTEM SHALL provide `runReadOnly({ adapter, adapterOptions, prompt, attachments, timeoutMs })` on the lock handle of SPEC-011, which refuses a dirty tree, snapshots `HEAD`, the branch, the in-progress git operations and the tamper fingerprints, and runs the adapter with `readOnly: true` in the repository root.
- **REQ-012-14** IF a path changed, `HEAD` moved, the branch changed, a git operation started or a tamper fingerprint changed by the end of a `runReadOnly` call, including one that timed out or was aborted, THEN THE SYSTEM SHALL restore every changed path, reset `HEAD` to the snapshot when the branch is unchanged, and reject with a ReadOnlyViolation naming what changed.
- **REQ-012-15** IF the adapter of a `runReadOnly` call exits non-zero, times out or is aborted, THEN THE SYSTEM SHALL reject after the checks of REQ-012-14 and SHALL NOT return its result text.
- **REQ-012-16** WHEN a `runReadOnly` call ends clean and successful, THE SYSTEM SHALL resolve with `{ resultText, usage }`.
- **REQ-012-17** THE SYSTEM SHALL provide smoke tests, skipped unless `NYITL_SMOKE=1` and the CLI is on PATH, that run the `claude` and `codex` CLIs read-only with an image attachment, so that the exact flags are pinned.

## Human verification

**Objective:** TODO(human)
