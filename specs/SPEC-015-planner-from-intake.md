---
id: SPEC-015
title: Planner from an intake bundle
kind: task
status: draft
depends_on: ["SPEC-012", "SPEC-013", "SPEC-014", "SPEC-026"]
context_files: []
commit:
  type: feat
  scope: intake
scope:
  allow:
    - "packages/plugin-intake/**"
    - "tests/specs/SPEC-015/**"
  deny: []
  locked:
    - "tests/specs/SPEC-015/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-015/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-015 — Planner from an intake bundle

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, section 5 as amended by section 14 (item 5).

## Requirements

- **REQ-015-01** THE SYSTEM SHALL run `nyitl plan <id>` inside `withRunLock`, and SHALL exit 1 without writing anything when a live process holds the run lock.
- **REQ-015-02** IF `nyitl plan` finds a dirty tree, a bundle whose hash cannot be computed, a file without a role that is not listed in `ignore`, or no content file, THEN THE SYSTEM SHALL exit 1 without spawning the planner.
- **REQ-015-03** IF a spec already names the bundle in `intake.bundle` and `--replace-drafts` is not given, THEN THE SYSTEM SHALL exit 1, naming that spec, without spawning the planner.
- **REQ-015-04** THE SYSTEM SHALL use the adapter named by `--adapter`, else by the plugin option `adapter`, else the builder's adapter; with the plugin's `adapterOptions` for the plugin's adapter, the builder's options for the builder's adapter, and no options otherwise.
- **REQ-015-05** IF the planner's adapter does not declare `readOnly`, THEN THE SYSTEM SHALL exit 1, naming the missing capability, before converting any file.
- **REQ-015-06** IF, once the non-ignored content files are converted, the adapter does not declare the media of every attachment (the drawings, the PDFs and the converters' attachments), THEN THE SYSTEM SHALL exit 1, naming the missing capability, before spawning it.
- **REQ-015-07** IF the text of the text and converted files exceeds the plugin option `maxContextBytes` (default 256 KiB), THEN THE SYSTEM SHALL exit 1, naming the largest files, without truncating any text.
- **REQ-015-08** THE SYSTEM SHALL send the planner, through the adapter's prompt transport and never in argv, a prompt holding the planning rules, the constitution, the context files, the id, title, status and `scope.allow` of every indexed spec, the bundle's title, client and file list with roles, the text of each text or converted file in a fenced block headed by its path, and the list of attachments.
- **REQ-015-09** THE SYSTEM SHALL state in the planning rules that the planner must not write or suggest a human verification objective and must answer only with the JSON result.
- **REQ-015-10** THE SYSTEM SHALL run the planner only through `runReadOnly`, with every attachment, the repository root as working directory and the plugin's `timeout_ms` (default 20 minutes).
- **REQ-015-11** IF `runReadOnly` rejects, THEN THE SYSTEM SHALL write no spec, print the reason and exit 1.
- **REQ-015-12** THE SYSTEM SHALL accept as the planner's result one JSON object, optionally inside a single fenced block, with exactly the keys `goal` (holding `title`), `specs` and `questions`, each spec holding exactly `key`, `title`, `depends_on`, `commit` (holding `type` and an optional `scope`), `scope` (holding `allow`), `requirements`, `sources` and `notes`.
- **REQ-015-13** IF the result has an unknown or missing key, no spec, an empty title or one spanning several lines, no requirement, a requirement spanning several lines or without `SHALL`, a `key` that is not kebab-case or is repeated, a dependency that is neither a key of the plan nor an existing task spec, a dependency cycle, a commit type outside the Conventional Commits types, an empty `scope.allow`, an invalid glob, a glob overlapping the global deny, a source that is not a content file of the bundle, or a line of `notes` that starts with `#` or contains `**Objective:**`, THEN THE SYSTEM SHALL write no spec, save the raw result as `.nyitl/intake/<id>/plan-<n>.txt`, print every error and exit 1.
- **REQ-015-14** THE SYSTEM SHALL consider a glob overlapping the global deny when it matches a protected file, or when its literal prefix, the segments before the first one holding `*` or `?`, and a protected directory are prefixes of one another.
- **REQ-015-15** THE SYSTEM SHALL number the new specs from the next free `SPEC-NNN`, in topological plan order with ties in plan order, and SHALL write each one as `<specs>/SPEC-NNN-<slug>.md`, the slug being the title in lowercase ASCII kebab-case of at most 48 characters, or `spec` when that is empty.
- **REQ-015-16** THE SYSTEM SHALL write each spec's frontmatter with `yaml.stringify`, holding `id`, `title`, `kind: task`, `status: draft`, `depends_on` with plan keys mapped to the new IDs, `context_files: []`, `commit`, `scope` with `allow`, `deny: []` and `locked: []`, and `intake: { bundle, hash }`.
- **REQ-015-17** THE SYSTEM SHALL write each spec's body with a source line naming the bundle, its hash and the spec's sources, the requirements numbered `REQ-NNN-XX`, the planner's notes as a blockquote, and a `## Human verification` section whose objective is `TODO(human)`.
- **REQ-015-18** IF a rendered spec does not parse, or its parsed requirements differ from the plan's, or it does not hold exactly one human verification section with the objective `TODO(human)`, THEN THE SYSTEM SHALL write no spec and exit 1.
- **REQ-015-19** THE SYSTEM SHALL write either every spec of the plan or none.
- **REQ-015-20** THE SYSTEM SHALL write the goal file given by `--goal`, which must be inside the repository, or by default `<specs>/GOAL-<id>.json`, only when it does not exist, and otherwise SHALL print the spec IDs to add to it.
- **REQ-015-21** WHERE `--replace-drafts` is given, IF a spec naming the bundle is not a `draft`, THEN THE SYSTEM SHALL exit 1, naming that spec, without spawning the planner.
- **REQ-015-22** WHERE `--replace-drafts` is given and every spec naming the bundle is a `draft`, THE SYSTEM SHALL delete those drafts once the new result is valid and before numbering, so that their IDs are reused, and SHALL rewrite the goal file in use when it lists only them.
- **REQ-015-23** WHEN planning succeeds, THE SYSTEM SHALL print the new spec IDs and titles, the planner's questions, the converters' warnings and the planner's usage, save a record as `.nyitl/intake/<id>/plan-<n>.json` with `n` counted from 1, and commit nothing.
- **REQ-015-24** THE SYSTEM SHALL, once REQ-015-02 to REQ-015-06 pass, add the sections of the lock handle's `contextSections(null)` (SPEC-026) to the planner prompt after the context files, outside `maxContextBytes`, and record their sources and warnings in the plan record.

## Human verification

**Objective:** TODO(human)
