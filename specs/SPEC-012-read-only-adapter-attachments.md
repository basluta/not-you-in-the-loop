---
id: SPEC-012
title: Read-only adapter runs with attachments
kind: task
status: draft
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/adapters/**"
    - "packages/core/src/index.mjs"
    - "packages/core/src/types.mjs"
    - "tests/smoke/SPEC-012*.smoke.mjs"
    - "tests/specs/SPEC-012/**"
  deny: []
  locked:
    - "tests/specs/SPEC-012/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-012 — Read-only adapter runs with attachments

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, section 7.5.

## Requirements

- **REQ-012-01** THE SYSTEM SHALL accept on every adapter run the optional inputs `readOnly`, a boolean, and `attachments`, an array of `{ path, media }` in which `path` is absolute and `media` is `image` or `pdf`.
- **REQ-012-02** THE SYSTEM SHALL expose on every adapter `capabilities: { readOnly, attachments }`, where `attachments` lists the media the adapter accepts.
- **REQ-012-03** IF an adapter is asked for `readOnly` or for an attachment media that its capabilities do not declare, THEN THE SYSTEM SHALL throw an AdapterCapabilityError before spawning any process.
- **REQ-012-04** WHEN the `claude` adapter runs with `readOnly`, THE SYSTEM SHALL allow only the `Read`, `Glob` and `Grep` tools, with no `Edit` or `Write` tool, no `Bash` rule and no `acceptEdits` permission mode, even when `bypassPermissions` is set.
- **REQ-012-05** WHEN the `claude` adapter runs with attachments, THE SYSTEM SHALL append to the prompt an instruction to open each attachment with the `Read` tool, followed by the attachments' absolute paths.
- **REQ-012-06** THE SYSTEM SHALL declare the `claude` adapter's capabilities as `readOnly: true` with the attachments `image` and `pdf`.
- **REQ-012-07** WHEN the `codex` adapter runs with `readOnly`, THE SYSTEM SHALL pass `--sandbox read-only` instead of `--sandbox workspace-write`.
- **REQ-012-08** WHEN the `codex` adapter runs with image attachments, THE SYSTEM SHALL pass each one as `--image <path>`.
- **REQ-012-09** THE SYSTEM SHALL declare the `codex` adapter's capabilities as `readOnly: true` with the attachment `image`, and the `agy` adapter's as `readOnly: false` with no attachment.
- **REQ-012-10** THE SYSTEM SHALL take the `command` adapter's capabilities from `options.capabilities`, defaulting to `readOnly: false` with no attachment.
- **REQ-012-11** WHEN the `command` adapter runs with `readOnly` or attachments, THE SYSTEM SHALL set `NYITL_READ_ONLY=1` and `NYITL_ATTACHMENTS`, a JSON array of the attachments, in the child's environment.
- **REQ-012-12** WHEN an adapter runs without `readOnly` and without attachments, THE SYSTEM SHALL spawn the same argv with the same prompt as before this spec.
- **REQ-012-13** THE SYSTEM SHALL provide opt-in smoke tests that run the `claude` and `codex` CLIs read-only with an image attachment, so that the exact flags are pinned.

## Human verification

**Objective:** TODO(human)
