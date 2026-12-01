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
    - "packages/cli/bin/nyitl.mjs"
    - "packages/cli/src/**"
    - "packages/cli/templates/**"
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

Design: `docs/superpowers/specs/2026-12-01-external-memory-design.md`, section 4, as amended by section 9.

External git repositories, refreshed automatically at every run, extend the agents' memory as fenced, read-only reference material.

## Requirements

- **REQ-027-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-memory` in `packages/plugin-memory`, with its code under `src/` and `@nyitl/core` as its only runtime dependency, whose plugin object is named `nyitl:memory` and which registers the context provider `memory`, `required` when any source is required, and the command `memory`.
- **REQ-027-02** IF `sources` is not a non-empty list, a source has a key other than `name`, `url`, `ref`, `required` and `roles`, a name not matching `^[a-z0-9][a-z0-9-]{0,62}$` or repeating another, `required` not a boolean, `roles` not a non-empty subset of `builder`, `auditor` and `planner`, or `maxRepoMB`, `timeout_ms` or `indexBytes` is not a positive integer, or another option is present, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-027-03** IF a URL is not an `https://` URL without user info, an `ssh://` or `git@host:` URL whose host does not start with `-`, a `file://` URL or an absolute path, or contains whitespace or control characters, or a `ref` is neither a full 40- or 64-hex commit nor a name accepted by `git check-ref-format --allow-onelevel` that does not start with `-`, THEN THE SYSTEM SHALL raise a ConfigError naming the source.
- **REQ-027-04** IF the installed git does not support `--attr-source`, THEN THE SYSTEM SHALL fail every source with a message naming the required git feature.
- **REQ-027-05** THE SYSTEM SHALL run every git operation on memory with `GIT_TERMINAL_PROMPT=0`, `GIT_LFS_SKIP_SMUDGE=1`, `GIT_ALLOW_PROTOCOL` limited to the source's protocol, `core.hooksPath=/dev/null`, `core.symlinks=false`, `core.fsmonitor=false`, an empty attribute source, `--` before positional URLs and refs, its own process group and the plugin's `timeout_ms` (default 120000), and read-only operations also with `GIT_OPTIONAL_LOCKS=0`.
- **REQ-027-06** WHEN `prepare` finds a source without a checkout, THE SYSTEM SHALL clone it into a temporary folder under `.nyitl/tmp/` with `--depth 1`, `--no-recurse-submodules` and, for a local source, `--no-local`, at its `ref` or the remote's default branch, fetching a commit `ref` explicitly, and SHALL move it to `.nyitl/memory/<name>/` only once its HEAD resolves and its size, `.git` included and symlinks not followed, is at most `maxRepoMB` MiB (default 200).
- **REQ-027-07** IF `prepare` finds a checkout whose HEAD does not resolve or whose `origin` is not the configured URL, THEN THE SYSTEM SHALL clone the source afresh and never use the old checkout.
- **REQ-027-08** WHEN `prepare` finds a valid checkout, THE SYSTEM SHALL fetch its `ref`, or `origin HEAD` without one, with `--depth 1`, reset to the fetched commit and remove every untracked and ignored file.
- **REQ-027-09** IF an update leaves a checkout larger than `maxRepoMB`, THEN THE SYSTEM SHALL reset it to its previous commit, clean it and use it as an offline source.
- **REQ-027-10** IF a refresh fails other than by an abort and a valid checkout of the same URL exists, THEN THE SYSTEM SHALL reset it to its HEAD, clean it, use it, log `memory <name>: offline, using <commit7>` and record a warning.
- **REQ-027-11** IF the abort signal fires during a refresh, THEN THE SYSTEM SHALL kill the git process group and stop without any fallback.
- **REQ-027-12** IF a source has no usable checkout after its refresh, THEN THE SYSTEM SHALL make `prepare` throw when the source is `required`, and otherwise skip it with a warning.
- **REQ-027-13** WHEN `prepare` finishes, THE SYSTEM SHALL have removed every entry under `.nyitl/memory/` other than the configured sources' folders and `memory-state.json`, and SHALL have written each source's last refresh time to `memory-state.json`.
- **REQ-027-14** WHEN a source's refresh succeeds, THE SYSTEM SHALL log `memory <name>: <commit7> (first clone)`, `memory <name>: <commit7> (unchanged)` or `memory <name>: <old7> → <new7>`.
- **REQ-027-15** THE SYSTEM SHALL provide, for a role, one section per usable source whose `roles` include it (by default `builder` and `planner`), titled `Memory: <name>` and holding, in order, the line `Read-only reference. Open the files you need with your read tools; never write under .nyitl/memory/.`, the source's name, URL, ref, commit and path, an excerpt fenced as code of at most `indexBytes` UTF-8 bytes (default 8192, cut at a code point) of the root-level `MEMORY.md` or else `README.md`, skipped when it is not a regular file or holds a NUL byte, and its tracked paths cleaned of control and bidirectional characters, at most 200 of them followed by `… and <n> more` when there are more.
- **REQ-027-16** THE SYSTEM SHALL return no section when no source is usable for the role, and SHALL report as each section's sources that source's name, ref and commit.
- **REQ-027-17** THE SYSTEM SHALL declare the owned path `.nyitl/memory/**` and compute its fingerprint from the options and the disk alone, without running git: the sorted names of the entries directly under `.nyitl/memory/`, then for each configured source `absent` when it has no checkout, or else the relative path, type, size, mode, mtime and ctime of every entry of its checkout, `.git` included, without following symlinks.
- **REQ-027-18** WHEN the owner runs `nyitl memory`, THE SYSTEM SHALL list each configured source with its URL, ref, cached commit or `not cached`, size and last refresh, and write nothing.
- **REQ-027-19** WHEN the owner runs `nyitl init --memory <url>[#<ref>]`, once or several times, THE SYSTEM SHALL validate each URL and ref as REQ-027-03 does and write a `nyitl:memory` plugin entry with one source per flag, every value serialised with `JSON.stringify`.
- **REQ-027-20** THE SYSTEM SHALL name each `init` source by removing a trailing `/`, taking the part after the last `/` or `:`, removing a trailing `.git`, lowercasing, turning runs of characters outside `[a-z0-9]` into `-`, trimming `-`, using `memory` when nothing is left, and adding `-2`, `-3`… on a clash, truncating so that the name stays within 63 characters.

## Human verification

**Objective:** TODO(human)
