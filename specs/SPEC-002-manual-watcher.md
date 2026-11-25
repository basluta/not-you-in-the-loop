---
id: SPEC-002
title: Manual SDD watcher
kind: task
status: draft
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow: ["packages/core/src/manual-watcher.mjs", "packages/cli/src/commands/watch.mjs", "tests/specs/SPEC-002/**"]
  deny: []
  locked: ["tests/specs/SPEC-002/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-002/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-002 — Manual SDD watcher

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §5.8 (`mode`, `watcherPid`) and §5.9. Manifesto, Principle 9: autonomous and manual are two speeds of the same process.

The watcher lets the owner take over a spec by hand while the same verification gates check every change they make.

## Requirements

- **REQ-002-01** WHEN the owner runs `nyitl watch`, THE SYSTEM SHALL take the run lock, record `mode: manual` and its own PID as `watcherPid` in `state.json`, and watch the working tree for the current spec.
- **REQ-002-02** IF the goal status is `running`, or another live process holds the run lock, at the start of `nyitl watch`, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-002-03** WHEN the working tree changes and then stays unchanged for the debounce period (default 2 seconds), THE SYSTEM SHALL run the DB gate, the Test gate, the side-effect check, the custom gates and the auditor on the current spec, and write a manual receipt holding the tree hash it checked.
- **REQ-002-04** THE SYSTEM SHALL never restore or revert a change made by the human, and SHALL report scope violations as warnings in the manual receipt instead.
- **REQ-002-05** THE SYSTEM SHALL count no builder iteration for a manual receipt, and SHALL add the auditor's usage to the goal budget.
- **REQ-002-06** WHEN every gate passes on the human's work, THE SYSTEM SHALL say that `nyitl watch --close` closes the spec through the same closure as the loop.
- **REQ-002-07** WHEN the owner runs `nyitl watch --close` on the tree of the last passing manual receipt, THE SYSTEM SHALL close the spec exactly as a passing iteration does, taking it to `built` and never to `done`.
- **REQ-002-08** WHEN the watcher stops, THE SYSTEM SHALL clear `watcherPid`, set `mode: autonomous` and release the lock, so that `nyitl resume` or `nyitl run` can continue.
- **REQ-002-09** THE SYSTEM SHALL make the side-effect check compare the tree after the verify commands and the custom gates with the tree the human left, restoring only the changes those commands made.
- **REQ-002-10** IF the tree differs from the tree of the last passing manual receipt at `nyitl watch --close`, THEN THE SYSTEM SHALL refuse to close and say that the gates must pass on the current tree.

## Human verification

**Objective:** TODO(human)
