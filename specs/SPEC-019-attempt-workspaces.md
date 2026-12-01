---
id: SPEC-019
title: Attempt workspaces
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/workspace/**"
    - "packages/core/src/git.mjs"
    - "packages/core/src/state-store.mjs"
    - "packages/core/src/startup.mjs"
    - "packages/core/src/tamper.mjs"
    - "packages/core/src/types.mjs"
    - "packages/core/src/index.mjs"
    - "tests/specs/SPEC-019/**"
  deny: []
  locked:
    - "tests/specs/SPEC-019/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-019/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-019 — Attempt workspaces

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 4.

Isolated git worktrees that the harness creates, checks, keeps and harvests: the shared layer under best-of-N (SPEC-020) and lanes (SPEC-021).

## Requirements

- **REQ-019-01** WHEN `createWorkspace({ repo, base, label })` is called, THE SYSTEM SHALL create a detached git worktree of `base` at `<git common dir>/nyitl-workspaces/<label>`, outside the working tree.
- **REQ-019-02** IF a label does not match `^[A-Za-z0-9._-]+$` or a workspace with that label exists, THEN THE SYSTEM SHALL refuse without creating anything.
- **REQ-019-03** THE SYSTEM SHALL record each workspace in `state.workspaces` with its label, spec, path and base before creating it, and SHALL remove the entry once the workspace is removed.
- **REQ-019-04** WHEN a workspace is kept, THE SYSTEM SHALL commit its whole tree, unsigned and without hooks, and store the commit at `refs/nyitl/workspaces/<spec>/<label>`.
- **REQ-019-05** THE SYSTEM SHALL keep every workspace before removing it, so that no workspace is removed without a ref holding its tree.
- **REQ-019-06** WHEN a kept workspace is harvested and its commit's parent is the branch's HEAD, THE SYSTEM SHALL fast-forward the branch to it.
- **REQ-019-07** WHEN a kept workspace is harvested and its commit's parent is not the branch's HEAD, THE SYSTEM SHALL apply its diff with `git apply --index --3way`, and IF the patch does not apply THEN THE SYSTEM SHALL leave the branch, the index and the tree unchanged and report the conflict.
- **REQ-019-08** IF the main tree is dirty, THEN THE SYSTEM SHALL refuse to create a workspace.
- **REQ-019-09** THE SYSTEM SHALL run tamper detection for a workspace on its own HEAD and in-progress operations and on the shared git metadata, treating a commit made inside it as an `agent-commit`.
- **REQ-019-10** WHEN the shared startup finds entries in `state.workspaces`, THE SYSTEM SHALL keep and remove each leftover workspace and prune git's worktree list before anything else runs.
- **REQ-019-11** WHEN a pause arrives while workspaces are running, THE SYSTEM SHALL abort their builders, run the Scope gate in each, keep and remove each workspace, and pause as today.

## Human verification

**Objective:** TODO(human)
