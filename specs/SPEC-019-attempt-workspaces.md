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
    - "packages/core/src/loop-engine.mjs"
    - "packages/core/src/goal-runner.mjs"
    - "packages/core/src/config.mjs"
    - "packages/core/src/process.mjs"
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

Design: `docs/superpowers/specs/2026-12-01-orchestration-strategies-design.md`, section 4, as amended by section 14.

Isolated git worktrees that the harness creates, checks, keeps and harvests: the shared layer under best-of-N (SPEC-020) and lanes (SPEC-021).

## Requirements

- **REQ-019-01** WHEN `createWorkspace({ repo, spec, label, originBase, checkout })` is called, THE SYSTEM SHALL create a detached git worktree of `checkout` at `<workspaces.dir>/<repo hash>/<label>`, `workspaces.dir` defaulting to `<os.tmpdir()>/nyitl-workspaces`, outside the working tree and outside `.git`.
- **REQ-019-02** IF a label does not match `^[A-Za-z0-9._-]+$`, or a workspace with that label already exists in `state.workspaces`, on disk or as `refs/nyitl/workspaces/<spec>/<label>`, THEN THE SYSTEM SHALL refuse without creating anything.
- **REQ-019-03** THE SYSTEM SHALL record each workspace in `state.workspaces` with its label, spec, path, `originBase` and `checkout` before creating it, and SHALL remove the entry once the workspace is removed.
- **REQ-019-04** WHERE `workspaces.setup` is configured, THE SYSTEM SHALL run that argv in each new workspace, without a shell and with its timeout, before any builder, and SHALL treat the workspace as failed when it fails.
- **REQ-019-05** WHEN a workspace is kept and its tree is clean, THE SYSTEM SHALL point `refs/nyitl/workspaces/<spec>/<label>` at its HEAD.
- **REQ-019-06** WHEN a workspace is kept and its tree is dirty, THE SYSTEM SHALL commit it, unsigned and without hooks, with the trailers `Nyitl-Spec` and `Nyitl-Checkpoint: agent`, and point `refs/nyitl/workspaces/<spec>/<label>` at that commit, never at a branch.
- **REQ-019-07** THE SYSTEM SHALL keep every workspace before removing it.
- **REQ-019-08** WHEN a kept workspace is harvested, THE SYSTEM SHALL apply `git diff --binary --full-index <originBase> <kept commit>` to the main tree with `git apply --index --3way`, never moving HEAD.
- **REQ-019-09** IF a harvest's apply fails, THEN THE SYSTEM SHALL run `git reset -q --hard HEAD` and `git clean -fd` on the main tree and report the conflict.
- **REQ-019-10** IF the main tree is dirty, THEN THE SYSTEM SHALL refuse to create a workspace or to harvest one.
- **REQ-019-11** THE SYSTEM SHALL make every harness write to `state.json`, receipts, `refs/nyitl/**` and git's worktree list go through one queue, one write at a time, and SHALL update the tamper baseline each write touches, so that the harness's own writes never trip the breaker.
- **REQ-019-12** THE SYSTEM SHALL check each workspace for tampering on its own HEAD, its in-progress operations, its metadata under `<git common dir>/worktrees/<name>/` and the shared git metadata, treating a commit made inside it as an `agent-commit`.
- **REQ-019-13** IF the main working tree or `refs/heads/<branch>` changes during workspace work, other than by a harvest, THEN THE SYSTEM SHALL trip the `tamper` breaker.
- **REQ-019-14** WHEN `resume` recovers a crash, after the branch check and the verdict reconciliation, THE SYSTEM SHALL, for each entry of `state.workspaces`, run tamper detection against its snapshot, run the Scope gate restoring violations, then keep and remove it, pruning and dropping an entry whose directory is missing.
- **REQ-019-15** WHEN a pause arrives during workspace work, THE SYSTEM SHALL abort the builder and verify process groups, then run tamper detection and the Scope gate in each workspace, keep and remove each one, and pause as today.

## Human verification

**Objective:** TODO(human)
