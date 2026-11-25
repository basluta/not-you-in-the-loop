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

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 3, 4, 8 and 9 as amended by section 14 (item 6).

## Requirements

- **REQ-013-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-intake` in `packages/plugin-intake`, with its code under `src/`, whose plugin object is named `nyitl:intake` and whose only runtime dependencies are `@nyitl/core` and `yaml` at the core's pinned version.
- **REQ-013-02** IF the intake plugin receives an option other than `adapter`, `adapterOptions`, `timeout_ms`, `maxContextBytes`, `maxSheetRows` and `converters`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-013-03** IF a bundle id given to a command or read from `intake.bundle` does not match `^[a-z0-9][a-z0-9-]{0,62}$`, THEN THE SYSTEM SHALL refuse it without reading or writing any path built from it.
- **REQ-013-04** WHEN the owner runs `nyitl intake new <id>`, THE SYSTEM SHALL create `<specs>/intake/<id>/bundle.yaml` with `title`, `client` and `ignore`, taking `--title` and `--client` when given.
- **REQ-013-05** IF the bundle folder already exists for `nyitl intake new`, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-013-06** IF a bundle has no `bundle.yaml`, or it has an unknown key, a value of the wrong type, or an `ignore` entry that is not the bundle-relative path of an existing content file, THEN THE SYSTEM SHALL report an error naming the field.
- **REQ-013-07** THE SYSTEM SHALL give the root-level `bundle.yaml` and `approval.json` the role metadata, and every other bundle file a role from its lowercase extension: drawing for `.png`, `.jpg`, `.jpeg`, `.webp` and `.gif`; PDF for `.pdf`; text for `.md`, `.txt`, `.csv`, `.json`, `.yaml` and `.yml`.
- **REQ-013-08** THE SYSTEM SHALL compute a bundle's hash as `sha256:` followed by the SHA-256 of the lines `<sha256 hex of the content>  <path>\n` of every tracked file of the bundle folder except the root-level `approval.json`, sorted by the UTF-8 bytes of their path relative to the folder.
- **REQ-013-09** IF `git status --porcelain=v1 -z -uall` reports any entry in the bundle folder, `git ls-files --stage` shows a file of mode `120000` or `160000` in it, or the folder itself is a symbolic link, THEN THE SYSTEM SHALL refuse to compute the hash and SHALL name those entries.
- **REQ-013-10** WHEN the owner runs `nyitl intake show <id>`, THE SYSTEM SHALL print each file with its role, the hash or the reason it cannot be computed, the approval state `approved`, `stale`, `invalid` or `missing`, and every spec whose `intake.bundle` names the bundle, with its recorded hash and its status.
- **REQ-013-11** IF `nyitl approve` finds no TTY on stdin or stdout, no git author identity, a dirty tree, an invalid bundle, or a run lock held by a live process, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-013-12** WHEN the owner runs `nyitl approve <id>`, THE SYSTEM SHALL show the bundle's id and title, its files with roles and sizes, its hash, its approval state and the specs that reference it, and SHALL ask for the client, defaulting to `bundle.yaml`'s `client`, and for an evidence note.
- **REQ-013-13** IF the client or the evidence note is empty, or the owner does not confirm the shown answers with `y`, THEN THE SYSTEM SHALL record nothing.
- **REQ-013-14** WHEN an approval is confirmed, THE SYSTEM SHALL, holding the run lock, write `approval.json` with `bundle`, `hash`, `files`, `client`, `recordedBy`, `at` and `note`, and commit only that file through `commitPaths` with the header `chore(intake): approve <id>`, the note wrapped at 80 characters as body, the trailers `Nyitl-Intake`, `Nyitl-Intake-Hash`, `Nyitl-Approved-For` and `Nyitl-Recorded-By`, and the configuration's default trailers.
- **REQ-013-15** IF the approval commit fails, THEN THE SYSTEM SHALL restore `approval.json` to its committed version, or remove it when it was new, print the note and exit 1.
- **REQ-013-16** THE SYSTEM SHALL treat an `approval.json` as valid only when it parses as JSON, holds every field of REQ-013-14 with the right type, and its `bundle` equals the bundle id.
- **REQ-013-17** WHILE the intake plugin is configured, THE SYSTEM SHALL register the run guard `intake-approval`, which checks every spec of the guard context whose `frontmatter.extensions` holds `intake`.
- **REQ-013-18** IF such a spec's `intake` does not hold exactly `bundle` and `hash`, its bundle id is invalid, its hash does not match `^sha256:[0-9a-f]{64}$`, or its bundle folder is missing, THEN THE SYSTEM SHALL block the run, naming the spec.
- **REQ-013-19** IF such a spec's bundle is not clean as REQ-013-09 defines it, THEN THE SYSTEM SHALL block the run, naming the spec and the uncommitted entries.
- **REQ-013-20** IF such a spec's bundle hash differs from its `intake.hash`, THEN THE SYSTEM SHALL block the run, naming the spec and saying that the bundle changed after planning.
- **REQ-013-21** IF such a spec's bundle has no committed, unmodified and valid `approval.json`, or the approval's hash differs from the bundle's current hash, THEN THE SYSTEM SHALL block the run, naming the spec and pointing to `nyitl approve <id>`.
- **REQ-013-22** THE SYSTEM SHALL let specs without an `intake` section pass the `intake-approval` guard.

## Human verification

**Objective:** TODO(human)
