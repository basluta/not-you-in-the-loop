---
id: SPEC-027
title: External memory plugin
kind: task
status: draft
depends_on: ["SPEC-026"]
context_files: []
commit:
  type: feat
  scope: memory
scope:
  allow:
    - "packages/plugin-memory/**"
    - "packages/cli/src/init.mjs"
    - "packages/cli/src/commands/init.mjs"
    - "packages/cli/src/main.mjs"
    - "packages/cli/templates/nyitl.config.mjs.tpl"
    - "tests/specs/SPEC-027/**"
  deny: []
  locked:
    - "tests/specs/SPEC-027/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-026/**/*.test.mjs' 'tests/specs/SPEC-027/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-027 — External memory plugin

Design: `docs/superpowers/specs/2026-12-01-external-memory-design.md`, section 4.

External git repositories, refreshed automatically at every run, extend the agents' memory as read-only reference material.

## Requirements

- **REQ-027-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-memory` in `packages/plugin-memory`, with its code under `src/`, whose plugin object is named `nyitl:memory`, whose only runtime dependencies are `@nyitl/core` and `yaml` at the core's pinned version, and which registers a context provider and the command `memory`.
- **REQ-027-02** IF the plugin receives an option other than `sources`, `maxRepoMB`, `timeout_ms` and `indexBytes`, a source key other than `name`, `url`, `ref` and `required`, a name that does not match `^[a-z0-9][a-z0-9-]{0,62}$` or repeats another, or a URL that is not `https://`, `ssh://`, `git@host:`, `file://` or an absolute path, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-027-03** WHEN a source has no checkout yet, THE SYSTEM SHALL clone it into `.nyitl/memory/<name>/` with `--depth 1` and `--no-recurse-submodules`, at its `ref` or the remote's default branch, fetching and checking out a commit `ref` explicitly.
- **REQ-027-04** WHEN a source already has a checkout, THE SYSTEM SHALL fetch its `ref` with `--depth 1`, reset the checkout to the fetched commit, and remove every untracked and ignored file in it.
- **REQ-027-05** THE SYSTEM SHALL run every git operation of a refresh with `GIT_TERMINAL_PROMPT=0`, `core.hooksPath=/dev/null` and the plugin's `timeout_ms` (default 120000).
- **REQ-027-06** IF a refreshed checkout is larger than `maxRepoMB` (default 200), THEN THE SYSTEM SHALL delete it and treat the source as failed.
- **REQ-027-07** IF a refresh fails and a previous checkout exists, THEN THE SYSTEM SHALL reset that checkout to its own HEAD, clean it, use it, and log `memory <name>: offline, using <commit7>`.
- **REQ-027-08** IF a refresh fails without a previous checkout, THEN THE SYSTEM SHALL make the provider's `prepare` throw when the source is `required`, and otherwise skip the source with a warning.
- **REQ-027-09** WHEN a refresh succeeds, THE SYSTEM SHALL log the source's commit, and `<name>: <old7> → <new7>` when it moved since the last run.
- **REQ-027-10** THE SYSTEM SHALL provide one section titled `Memory` listing, for each usable source, its name, URL, ref, commit, path, up to `indexBytes` (default 8192) of its `MEMORY.md` or else `README.md`, and at most 200 tracked file paths followed by `… and <n> more`, ending with `Open the files you need with your read tools. Never write under .nyitl/memory/.`
- **REQ-027-11** THE SYSTEM SHALL declare `ownedPaths: ['.nyitl/memory/**']` and fingerprint, for each source, its HEAD and the SHA-256 of `git status --porcelain=v1 -z -uall --ignored` in its checkout.
- **REQ-027-12** THE SYSTEM SHALL report every source's name, ref and commit as the provider's sources.
- **REQ-027-13** WHEN the owner runs `nyitl memory`, THE SYSTEM SHALL list each source with its URL, ref, cached commit, size and last refresh, and write nothing.
- **REQ-027-14** WHEN the owner runs `nyitl init --memory <url>[#<ref>]`, once or several times, THE SYSTEM SHALL write a `nyitl:memory` plugin entry into the generated configuration with one source per flag, named after the repository's base name in lowercase without `.git`, other characters turned into `-`, and `-2`, `-3`… added on a clash.

## Human verification

**Objective:** TODO(human)
