---
id: SPEC-017
title: Persona variance with a temperature
kind: task
status: draft
depends_on: ["SPEC-016"]
context_files: []
commit:
  type: feat
  scope: personas
scope:
  allow:
    - "packages/plugin-personas/src/**"
    - "tests/specs/SPEC-017/**"
  deny: []
  locked:
    - "tests/specs/SPEC-017/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-016/**/*.test.mjs' 'tests/specs/SPEC-017/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-017 — Persona variance with a temperature

Design: `docs/superpowers/specs/2026-11-25-agentic-personas-plugin-design.md`, sections 5.4–5.6 and 5.9.

## Requirements

- **REQ-017-01** IF `--temperature` or `--from` is given to `nyitl persona next` when no session exists, THEN THE SYSTEM SHALL exit 1 explaining that the first session has no anchor.
- **REQ-017-02** IF `nyitl persona next` runs after the first session without `--temperature`, or with a temperature outside the interval from 0 to 1, THEN THE SYSTEM SHALL exit 1 explaining that 0 replays the previous session, values near 0 stay close to it and values near 1 move far from it.
- **REQ-017-03** THE SYSTEM SHALL anchor a session to the personas of the latest session, or to the personas named by `--from`, slot i using anchor i modulo the number of anchors, and SHALL take the number of slots from `--count` when given and from the space's `count` otherwise.
- **REQ-017-04** IF `--from` names a persona that no session holds, THEN THE SYSTEM SHALL exit 1 naming it.
- **REQ-017-05** WHEN the temperature is 0, THE SYSTEM SHALL write a session with `replay: true` that lists the anchors' persona IDs and traits unchanged, and no persona file.
- **REQ-017-06** WHEN the temperature τ is above 0, THE SYSTEM SHALL generate `pool` candidates per slot by redrawing each dimension of the anchor from the prior with probability τ while excluding the anchor's value, toggling each set item with probability τ and then repairing the set to its `min` and `max`, and redrawing one uniformly chosen dimension when no dimension was redrawn.
- **REQ-017-07** THE SYSTEM SHALL drop every candidate that breaks a constraint, equals a persona of any session, or equals a persona already picked in the session.
- **REQ-017-08** THE SYSTEM SHALL keep, for each slot, only the candidates whose distance from the anchor differs from τ by at most the band, the band starting at the space's `band`.
- **REQ-017-09** IF no candidate of a slot lies within the band, THEN THE SYSTEM SHALL widen the band by 0.05 until a candidate does or the band reaches 1, and SHALL record the band used for that slot.
- **REQ-017-10** THE SYSTEM SHALL pick, for each slot, the kept candidate whose minimum distance to every persona of every earlier session and to every persona already picked in the session is greatest, breaking ties by the number of new trait pairs and then by candidate order.
- **REQ-017-11** THE SYSTEM SHALL record the temperature and the anchors in `session.json`, and for each new persona its anchor, its distance from the anchor, its novelty, its new pairs and the band used.
- **REQ-017-12** IF a slot has no candidate left after dropping, THEN THE SYSTEM SHALL leave the slot empty and report it, and SHALL exit 1 without writing anything when every slot is empty.

## Human verification

**Objective:** TODO(human)
