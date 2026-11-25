---
id: SPEC-015
title: Planner from an intake bundle
kind: task
status: draft
depends_on: ["SPEC-012", "SPEC-013", "SPEC-014"]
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
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-012/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs' 'tests/specs/SPEC-015/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-015 — Planner from an intake bundle

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, section 5.

## Requirements

- **REQ-015-01** IF `nyitl plan <id>` runs with a dirty tree, a bundle whose hash cannot be computed, or a file that has no role and is not listed in `ignore`, THEN THE SYSTEM SHALL exit 1 without spawning the planner.
- **REQ-015-02** IF a spec already names the bundle in `intake.bundle` and `--replace-drafts` is not given, THEN THE SYSTEM SHALL exit 1, naming that spec, without spawning the planner.
- **REQ-015-03** THE SYSTEM SHALL use the adapter named by `--adapter`, else by the plugin option `adapter`, else the builder's adapter, with the plugin's `adapterOptions`, or the builder's options when the adapter is the builder's.
- **REQ-015-04** IF the planner's adapter does not declare `readOnly`, or does not declare `image` when the bundle has drawings or `pdf` when it has PDFs, THEN THE SYSTEM SHALL exit 1, naming the missing capability, before spawning it.
- **REQ-015-05** IF the text of the bundle's text and converted files exceeds the plugin option `maxContextBytes` (default 256 KiB), THEN THE SYSTEM SHALL exit 1, naming the largest files, without truncating any text.
- **REQ-015-06** THE SYSTEM SHALL send the planner, through stdin, a prompt holding the planning rules, the constitution, the context files, the id, title, status and `scope.allow` of every indexed spec, the bundle's title, client and file list with roles, the text of each text or converted file in a fenced block headed by its path, and the list of attachments.
- **REQ-015-07** THE SYSTEM SHALL state in the planning rules that the planner must not write or suggest a human verification objective and must answer only with the JSON result.
- **REQ-015-08** THE SYSTEM SHALL run the planner with `readOnly: true`, the bundle's drawings and PDFs as attachments, the repository root as working directory and the plugin's `timeout_ms` (default 20 minutes).
- **REQ-015-09** IF the tree is not clean after the planner returns, THEN THE SYSTEM SHALL restore every changed path, write no spec and exit 1.
- **REQ-015-10** IF the tamper check finds a change to git metadata or `.nyitl/` after the planner returns, THEN THE SYSTEM SHALL write no spec and exit 1.
- **REQ-015-11** THE SYSTEM SHALL accept as the planner's result one JSON object, optionally inside a single fenced block, whose keys are exactly `goal`, `specs` and `questions`, and whose specs have exactly the keys `key`, `title`, `depends_on`, `commit`, `scope`, `requirements`, `sources` and `notes`.
- **REQ-015-12** IF the result has an unknown key, no spec, a `key` that is not kebab-case or is repeated, a dependency that is neither a key of the plan nor an existing task spec, a dependency cycle, a commit type outside the Conventional Commits types, an empty `scope.allow`, an invalid glob, a glob matching the specs folder, `.nyitl/`, `.git/`, `nyitl.config.mjs` or `nyitl.local.mjs`, a requirement without `SHALL`, or a source that is not a bundle file, THEN THE SYSTEM SHALL write no spec, save the raw result under `.nyitl/intake/<id>/`, print every error and exit 1.
- **REQ-015-13** THE SYSTEM SHALL number the new specs from the next free `SPEC-NNN`, in topological plan order with ties in plan order, and SHALL write each one as `<specs>/SPEC-NNN-<slug>.md`, the slug being the title in lowercase ASCII kebab-case of at most 48 characters.
- **REQ-015-14** THE SYSTEM SHALL write each new spec with `status: draft`, `intake: { bundle, hash }`, `deny: []` and `locked: []`, a source line naming the bundle, its hash and the spec's sources, the requirements numbered `REQ-NNN-XX`, the planner's notes verbatim, and a `## Human verification` section whose objective is `TODO(human)`.
- **REQ-015-15** THE SYSTEM SHALL parse every rendered spec with the spec parser before writing any file, and SHALL write either every spec of the plan or none.
- **REQ-015-16** THE SYSTEM SHALL write the goal file given by `--goal`, by default `<specs>/GOAL-<id>.json`, only when it does not exist, and otherwise SHALL print the spec IDs to add to it.
- **REQ-015-17** WHERE `--replace-drafts` is given, IF a spec naming the bundle is not a `draft`, THEN THE SYSTEM SHALL exit 1, naming that spec, without spawning the planner.
- **REQ-015-18** WHERE `--replace-drafts` is given and every spec naming the bundle is a `draft`, THE SYSTEM SHALL delete those drafts only once the new result is valid, and SHALL rewrite the default goal file when it lists only them.
- **REQ-015-19** WHEN planning succeeds, THE SYSTEM SHALL print the new spec IDs and titles, the planner's questions, any spreadsheet truncated by the row cap and the planner's usage, save a record under `.nyitl/intake/<id>/`, and commit nothing.

## Human verification

**Objective:** TODO(human)
