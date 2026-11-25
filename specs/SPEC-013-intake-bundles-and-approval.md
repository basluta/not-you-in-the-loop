---
id: SPEC-013
title: Intake bundles, client approval and the run guard
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: intake
scope:
  allow:
    - "packages/plugin-intake/**"
    - "package-lock.json"
    - "tests/specs/SPEC-013/**"
  deny: []
  locked:
    - "tests/specs/SPEC-013/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-013 — Intake bundles, client approval and the run guard

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 3, 4, 8 and 9.

## Requirements

- **REQ-013-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-intake`, loadable as `nyitl:intake`, whose code lives under `src/` and whose only runtime dependencies are `@nyitl/core` and `yaml` at the core's pinned version.
- **REQ-013-02** IF the intake plugin receives an option other than `adapter`, `adapterOptions`, `timeout_ms`, `maxContextBytes`, `maxSheetRows` and `converters`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-013-03** WHEN the owner runs `nyitl intake new <id>`, THE SYSTEM SHALL create `<specs>/intake/<id>/bundle.yaml` with `title`, `client` and `ignore`, taking `--title` and `--client` when given.
- **REQ-013-04** IF `nyitl intake new` receives an id that does not match `^[a-z0-9][a-z0-9-]{0,62}$`, or the bundle folder exists, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-013-05** IF a bundle's `bundle.yaml` has an unknown key or a value of the wrong type, THEN THE SYSTEM SHALL report an error naming the field.
- **REQ-013-06** THE SYSTEM SHALL assign each bundle file a role from its lowercase extension: drawing for `.png`, `.jpg`, `.jpeg`, `.webp` and `.gif`; PDF for `.pdf`; text for `.md`, `.txt`, `.csv`, `.json`, `.yaml` and `.yml`; metadata for `bundle.yaml`.
- **REQ-013-07** THE SYSTEM SHALL compute a bundle's hash as `sha256:` followed by the SHA-256 of the lines `<sha256 hex of the content>  <path>\n` of every tracked file of the bundle folder except `approval.json`, sorted bytewise by their path relative to the folder.
- **REQ-013-08** IF the bundle folder has modified tracked files, untracked files that are not ignored, or symbolic links, THEN THE SYSTEM SHALL refuse to compute the hash and SHALL name those files.
- **REQ-013-09** WHEN the owner runs `nyitl intake show <id>`, THE SYSTEM SHALL print each file with its role, the hash or the reason it cannot be computed, the approval state `approved`, `stale` or `missing`, and every spec whose `intake.bundle` names the bundle, with its recorded hash and its status.
- **REQ-013-10** IF `nyitl approve` runs without a TTY on stdin and stdout, without a git author identity, with a dirty tree, or while a live process holds the run lock, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-013-11** WHEN the owner runs `nyitl approve <id>`, THE SYSTEM SHALL show the bundle's files, hash, approval state and referencing specs, and SHALL ask for the client, defaulting to `bundle.yaml`'s `client`, and for an evidence note.
- **REQ-013-12** IF the client or the evidence note is empty, or the owner does not confirm the shown answers with `y`, THEN THE SYSTEM SHALL record nothing.
- **REQ-013-13** WHEN an approval is confirmed, THE SYSTEM SHALL write `approval.json` with `bundle`, `hash`, `files`, `client`, `recordedBy`, `at` and `note`, and SHALL commit only that file with the header `chore(intake): approve <id>`, the note wrapped at 80 characters as body, the trailers `Nyitl-Intake`, `Nyitl-Intake-Hash`, `Nyitl-Approved-For` and `Nyitl-Recorded-By`, and the configuration's default trailers.
- **REQ-013-14** IF the approval commit fails, THEN THE SYSTEM SHALL restore `approval.json` to its committed version, or remove it when it was new, print the note and exit 1.
- **REQ-013-15** WHILE the intake plugin is configured, THE SYSTEM SHALL register the run guard `intake-approval`, which checks every spec the invocation may run whose frontmatter has an `intake` field.
- **REQ-013-16** IF such a spec's `intake` is not `{ bundle, hash }` or its bundle folder is missing, THEN THE SYSTEM SHALL block the run, naming the spec.
- **REQ-013-17** IF such a spec's bundle has uncommitted changes, or its current hash differs from the spec's `intake.hash`, THEN THE SYSTEM SHALL block the run, naming the spec and saying that the bundle changed after planning.
- **REQ-013-18** IF such a spec's bundle has no committed and unmodified `approval.json`, or the approval's hash differs from the bundle's current hash, THEN THE SYSTEM SHALL block the run, naming the spec and pointing to `nyitl approve <id>`.
- **REQ-013-19** THE SYSTEM SHALL let specs without an `intake` field pass the `intake-approval` guard.

## Human verification

**Objective:** TODO(human)
