---
id: SPEC-016
title: Persona trait space and seeded first session
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: personas
scope:
  allow:
    - "packages/plugin-personas/**"
    - "package-lock.json"
    - "tests/specs/SPEC-016/**"
  deny: []
  locked:
    - "tests/specs/SPEC-016/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-016/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-016 — Persona trait space and seeded first session

Design: `docs/superpowers/specs/2026-11-25-agentic-personas-plugin-design.md`, sections 3, 4, 5.1–5.3 and 5.5–5.9.

## Requirements

- **REQ-016-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-personas`, loadable as `nyitl:personas`, whose code lives under `src/`, whose only runtime dependencies are `@nyitl/core` and `yaml` at the core's pinned version, and which registers the command `persona`.
- **REQ-016-02** IF the personas plugin receives an option other than `dir`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-016-03** WHEN the owner runs `nyitl persona init`, THE SYSTEM SHALL write `<dir>/space.yaml` from the design's template with a seed of 32 hex digits drawn from `crypto.randomBytes(16)`.
- **REQ-016-04** IF `nyitl persona init` finds `<dir>/space.yaml` already present, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-016-05** IF `space.yaml` has an unknown key, an invalid dimension, weight, constraint or role text, `roles` without a `role` dimension, a `role` value without its texts, or a `fixed` key equal to a dimension name, THEN THE SYSTEM SHALL exit 1 with an error naming the YAML path.
- **REQ-016-06** THE SYSTEM SHALL compute the distance between two personas as the weighted Gower distance, using the discrete metric for categorical dimensions, the rank difference divided by the number of values minus one for ordinal dimensions, the absolute difference divided by the range for numeric dimensions, and the Jaccard distance for set dimensions.
- **REQ-016-07** THE SYSTEM SHALL give a per-dimension distance of 1 between a value absent from the current space and any other value, clamp normalized numeric differences to 1, and give a distance of 1 for a dimension missing on one side only.
- **REQ-016-08** THE SYSTEM SHALL draw random numbers with `sfc32` seeded from the first 16 bytes of `sha256(seed + ':' + sessionId)` after discarding its first 15 outputs, consuming them slot by slot, candidate by candidate and dimension by dimension in space order.
- **REQ-016-09** THE SYSTEM SHALL draw categorical and ordinal values by their weights, numeric values uniformly on the step grid or the interval, and set values as a size uniform between `min` and `max` followed by that many items without replacement.
- **REQ-016-10** THE SYSTEM SHALL never produce a persona that breaks a constraint, redrawing a candidate up to 1000 times and then dropping it.
- **REQ-016-11** IF the constraints leave no valid persona, THEN THE SYSTEM SHALL exit 1 explaining that the constraints exclude every persona.
- **REQ-016-12** WHEN `nyitl persona next` runs with no earlier session, THE SYSTEM SHALL draw `count × pool` personas from the prior, `count` being `--count` when given and the space's `count` otherwise, drop duplicates, and pick `count` of them by greedy farthest-point selection starting from the first draw, breaking ties by the number of new trait pairs and then by draw order.
- **REQ-016-13** THE SYSTEM SHALL compute pairwise coverage over discrete features made of categorical and ordinal values, numeric values in `bins` equal-width bins and one in-or-out feature per set item, counting a pair as covered when at least one persona of any session has both values.
- **REQ-016-14** WHEN a session is generated, THE SYSTEM SHALL write `<dir>/sessions/S-NNN/session.json` and one `P-NNN.md` per new persona, with session and persona numbers continuing from history, through a temporary folder renamed into place, so that either the whole folder is written or nothing is.
- **REQ-016-15** THE SYSTEM SHALL record in `session.json` the session ID, `generatorVersion: 1`, the seed, `spaceHash`, the temperature, the band, the anchors, `replay`, each persona's ID, anchor, traits, distance, novelty, new pairs and band used, and the covered and total pairs, with no timestamp.
- **REQ-016-16** THE SYSTEM SHALL render each persona file with frontmatter holding `id`, `session`, the dimensions in space order and the `fixed` values, followed by sections for executable behaviours, can, cannot, critical failure and origin, the role sections appearing only when the space has a `role` dimension.
- **REQ-016-17** WHEN the same seed, space, history and options are used, THE SYSTEM SHALL produce byte-identical session files.
- **REQ-016-18** WHEN a session is generated, THE SYSTEM SHALL print one row per persona with its anchor, distance, novelty, new pairs and band used, followed by the coverage.
- **REQ-016-19** WHERE `--dry-run` is given, THE SYSTEM SHALL print the session without writing any file.
- **REQ-016-20** WHEN the owner runs `nyitl persona show`, THE SYSTEM SHALL list the sessions with their coverage, and WHEN it is given a session or persona ID, THE SYSTEM SHALL print that session or persona in detail.
- **REQ-016-21** THE SYSTEM SHALL read the persona history only from the `session.json` files under `<dir>/sessions/`.
- **REQ-016-22** WHEN the owner runs `nyitl persona run`, THE SYSTEM SHALL print that it is not implemented yet, naming SPEC-006, and exit 1.
- **REQ-016-23** IF the pool of a first session holds fewer distinct valid personas than `count`, THEN THE SYSTEM SHALL put all of them in the session and say so.

## Human verification

**Objective:** TODO(human)
