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

Design: `docs/superpowers/specs/2026-11-25-agentic-personas-plugin-design.md`, sections 5.4–5.6 and 5.9 as amended by section 12.

## Requirements

- **REQ-017-01** IF `--temperature` or `--from` is given to `nyitl persona next` with no session yet, THEN THE SYSTEM SHALL exit 1 explaining that the first session has no anchor.
- **REQ-017-02** IF `nyitl persona next` runs after the first session without `--temperature`, or with a value that does not parse as a number from 0 to 1, THEN THE SYSTEM SHALL exit 1 explaining that 0 replays the previous session, values near 0 stay close to it and values near 1 move far from it.
- **REQ-017-03** THE SYSTEM SHALL anchor a session to the personas of the latest session, or to the personas named by `--from`, slot i using anchor i modulo the number of anchors, and SHALL take the number of slots from `--count` when given and from the space's `count` otherwise.
- **REQ-017-04** IF `--from` names a persona that no session holds, THEN THE SYSTEM SHALL exit 1 naming it.
- **REQ-017-05** WHEN the temperature is 0, THE SYSTEM SHALL write a session with `replay: true` that lists each anchor once, with its persona ID and traits unchanged, distance 0, novelty 0, new pairs 0 and band used `null`, and no persona file.
- **REQ-017-06** IF the temperature is 0 and `--count` is given or `--from` repeats an ID, THEN THE SYSTEM SHALL exit 1 explaining it.
- **REQ-017-07** WHEN the temperature τ is above 0, THE SYSTEM SHALL generate `pool` candidates per slot by redrawing each dimension of the anchor, sets included, with probability τ, a redraw drawing from the prior while excluding the anchor's value or exact set by rejection, and redrawing one uniformly chosen dimension the same way when none was redrawn.
- **REQ-017-08** THE SYSTEM SHALL generate a candidate again, by the same procedure and up to 1000 times, when it breaks a constraint, and SHALL drop every candidate that still breaks one, equals a persona of any session, or equals a persona already picked in the session.
- **REQ-017-09** THE SYSTEM SHALL keep, for each slot, only the candidates whose distance from the anchor differs from τ by at most the band plus `1e-12`, the band starting at the space's `band`.
- **REQ-017-10** IF no candidate of a slot lies within the band, THEN THE SYSTEM SHALL widen it, the band at step k being `min(1, round((band + 0.05·k) · 1e6) / 1e6)`, until a candidate lies within it or the band reaches 1, and SHALL record the band used for that slot.
- **REQ-017-11** THE SYSTEM SHALL pick, for each slot, the kept candidate whose minimum distance to every persona of every earlier session and to every persona already picked in the session is greatest, treating values within `1e-12` as ties and breaking ties by the number of new trait pairs and then by candidate order.
- **REQ-017-12** IF a slot has no candidate left after dropping, THEN THE SYSTEM SHALL leave the slot empty and report it, and SHALL exit 1 without writing anything when every slot is empty.
- **REQ-017-13** THE SYSTEM SHALL record the temperature and the anchors in `session.json`, and for each new persona its anchor, its distance from the anchor, its novelty, its new pairs and the band used.
- **REQ-017-14** THE SYSTEM SHALL export `nextSession` from `packages/plugin-personas/src/index.mjs`, taking the space, the history, the anchors, the temperature and the count, and returning `{ session, candidates }`, where `candidates` holds each slot's kept candidates with their distance and novelty.

## Human verification

**Objective:** TODO(human)
