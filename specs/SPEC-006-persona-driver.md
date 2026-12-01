---
id: SPEC-006
title: Agentic persona driver
kind: task
status: draft
depends_on: ["SPEC-003", "SPEC-017"]
context_files: []
commit:
  type: feat
  scope: personas
scope:
  allow: ["packages/plugin-personas/src/driver/**", "packages/plugin-personas/src/index.mjs", "tests/repro/**", "tests/specs/SPEC-006/**"]
  deny: []
  locked: ["tests/specs/SPEC-006/acceptance.test.mjs"]
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-003/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-016/**/*.test.mjs' 'tests/specs/SPEC-017/**/*.test.mjs' 'tests/specs/SPEC-006/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-006 — Agentic persona driver

Design: `docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md`, §5.7 (personas never record a verdict); `docs/superpowers/specs/2026-11-25-agentic-personas-plugin-design.md`, section 6. The driver lives in the `nyitl:personas` plugin, so Playwright never enters the core.

The driver runs generated personas against the application to find the bugs happy-path tests miss. Evidence, not deduction: every claim cites the command that ran and its real output.

## Requirements

- **REQ-006-01** WHEN the owner runs `nyitl persona run <scenario> [--session S-NNN]`, THE SYSTEM SHALL run the scenario once per persona of the session, the latest session by default.
- **REQ-006-02** THE SYSTEM SHALL drive the application with the project's own Playwright installation, configuring each browser context from the persona's frontmatter: device, viewport, network profile, locale and timezone.
- **REQ-006-03** THE SYSTEM SHALL execute the persona's behaviours (double taps, reloads, back navigation, lost network, long interruptions, dirty input) at the steps where the scenario allows them.
- **REQ-006-04** WHEN a scenario step hands over to another persona or application, THE SYSTEM SHALL check what was persisted with read-only SQL truth checks through the DB gate's connection (SPEC-003).
- **REQ-006-05** THE SYSTEM SHALL record, for every finding, the commands it ran and their real output.
- **REQ-006-06** IF a scenario does not state the expected outcome of a step, THEN THE SYSTEM SHALL report a deviation at that step as an observation, not as a bug.
- **REQ-006-07** WHEN a deviation from an expected outcome is reproduced twice, THE SYSTEM SHALL write a failing Playwright test `tests/repro/REPRO-XXX.spec.ts` that reproduces it.
- **REQ-006-08** WHEN a bug is confirmed by a repro test, THE SYSTEM SHALL write a proposed spec to `.nyitl/proposals/SPEC-PROP-XXX.md`, and never to the specs folder.
- **REQ-006-09** THE SYSTEM SHALL record each run's seed, session, persona, scenario, commands, outputs and the commits under test in a run record under `.nyitl/personas/`.
- **REQ-006-10** WHERE the owner asks a persona to rehearse a built spec's human verification objective, THE SYSTEM SHALL report early warnings only.
- **REQ-006-11** THE SYSTEM SHALL ensure that personas never record a verdict, never write or alter a human verification objective, and never edit a scenario's expected outcomes.
- **REQ-006-12** THE SYSTEM SHALL pass each scenario step to the agent that drives the persona verbatim, quoted, never paraphrased (orchestration design, section 8).

## Human verification

**Objective:** TODO(human)
