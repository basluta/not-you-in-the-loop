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

Design: `docs/superpowers/specs/2026-11-25-agentic-personas-plugin-design.md`, sections 3, 4, 5.1–5.3 and 5.5–5.9 as amended by section 12.

## Requirements

- **REQ-016-01** THE SYSTEM SHALL provide the first-party plugin package `@nyitl/plugin-personas` in `packages/plugin-personas`, with its code under `src/`, whose plugin object is named `nyitl:personas`, whose only runtime dependencies are `@nyitl/core` and `yaml` at the core's pinned version, and which registers the command `persona`.
- **REQ-016-02** THE SYSTEM SHALL export from `packages/plugin-personas/src/index.mjs` the functions `sfc32`, `personaDistance`, `pairCoverage` and `firstSession`, the last returning `{ session, candidates }`.
- **REQ-016-03** IF the personas plugin receives an option other than `dir`, or a `dir` outside the repository, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-016-04** WHEN the owner runs `nyitl persona init`, THE SYSTEM SHALL write, holding the run lock, `<dir>/space.yaml` from the design's template, whose role dimension, role constraint and `roles` section are one commented example, with a seed of 32 hex digits drawn from `crypto.randomBytes(16)`.
- **REQ-016-05** IF `nyitl persona init` finds `<dir>/space.yaml` already present, THEN THE SYSTEM SHALL exit 1 without writing anything.
- **REQ-016-06** IF `space.yaml` has an unknown key, a missing or invalid dimension, duplicate or empty values, a numeric dimension with `min + step > max`, a set that allows fewer than two subsets, invalid weights, `count`, `pool` or `band` outside their ranges, a categorical or ordinal dimension without two distinct values of positive weight, a dimension or `fixed` key named `id` or `session` or equal to another, or `roles` without a `role` dimension or a `role` value without its texts, THEN THE SYSTEM SHALL exit 1 with an error naming the YAML path.
- **REQ-016-07** IF a constraint uses a numeric dimension, names a value that does not exist, has an empty `if`, or lists an item in both `exclude` and `require`, THEN THE SYSTEM SHALL exit 1 with an error naming the YAML path.
- **REQ-016-08** THE SYSTEM SHALL compute the distance between two personas as the weighted Gower distance over the dimensions of the current space, using the discrete metric for categorical dimensions, the rank difference divided by the number of values minus one for ordinal dimensions, the absolute difference divided by the range for numeric dimensions, and `(|A ∪ B| − |A ∩ B|) / |A ∪ B|` for sets, which is 0 when both sets are empty.
- **REQ-016-09** THE SYSTEM SHALL give a per-dimension distance of 1 between a value absent from the current space and any other value, clamp normalized numeric differences to 1, and give a distance of 1 for a dimension missing on one side only.
- **REQ-016-10** THE SYSTEM SHALL draw random numbers with the PractRand `sfc32` variant of the design, seeded with the first 16 bytes of `sha256(seed + ':' + sessionId)` read as four big-endian uint32 words, after discarding its first 15 outputs.
- **REQ-016-11** THE SYSTEM SHALL draw categorical and ordinal values by cumulative weight with one uniform, numeric values uniformly on the grid `min + k·step` (or on the interval without `step`), and set values as a size `min + floor(u · (max − min + 1))` followed by a partial Fisher–Yates shuffle of the catalogue, storing every set in catalogue order.
- **REQ-016-12** THE SYSTEM SHALL never produce a persona that breaks a constraint, generating a candidate again up to 1000 times and then dropping it.
- **REQ-016-13** IF the constraints leave no valid persona, THEN THE SYSTEM SHALL exit 1 explaining that the constraints exclude every persona.
- **REQ-016-14** WHEN `nyitl persona next` runs with no earlier session, THE SYSTEM SHALL draw `count × pool` personas from the prior, `count` being `--count` when given and the space's `count` otherwise, drop duplicates, and pick `count` of them by greedy farthest-point selection starting from the first draw, treating distances within `1e-12` as ties and breaking ties by the number of new trait pairs and then by draw order.
- **REQ-016-15** IF the pool of a first session holds fewer distinct valid personas than `count`, THEN THE SYSTEM SHALL put all of them in the session and say so.
- **REQ-016-16** THE SYSTEM SHALL compute pairwise coverage over discrete features made of categorical and ordinal values, numeric values in the bin `min(bins − 1, floor((x − min) · bins / (max − min)))`, and one in-or-out feature per set item, counting pairs of items of the same set, counting a pair as covered when one persona of any session has both values, and recomputing new pairs after every pick.
- **REQ-016-17** WHEN a session is generated, THE SYSTEM SHALL write, holding the run lock, `<dir>/sessions/S-NNN/session.json` and one `P-NNN.md` per new persona, numbering sessions and personas numerically after history, through a temporary folder named with a `.tmp-` prefix and renamed into place, so that either the whole folder is written or nothing is.
- **REQ-016-18** THE SYSTEM SHALL record in `session.json`, with no timestamp, the session ID, `generatorVersion: 1`, the seed, `spaceHash`, the temperature, the band, the anchors, `replay`, the covered and total pairs, and for each persona its ID, traits, anchor, distance, novelty, new pairs and band used, which in a first session are `null` for the anchor, the distance and the band used, and `null` for the novelty of the first pick.
- **REQ-016-19** THE SYSTEM SHALL render each persona file with frontmatter holding `id`, `session`, the dimensions in space order and the `fixed` values, followed by one section per set dimension, the can, cannot and critical failure sections when the space has a `role` dimension, and an origin line with two-decimal values.
- **REQ-016-20** WHEN the same seed, space, history and options are used, THE SYSTEM SHALL produce byte-identical session files.
- **REQ-016-21** WHEN a session is generated, THE SYSTEM SHALL print one row per persona with its anchor, distance, novelty, new pairs and band used, followed by the coverage as `covered/total`.
- **REQ-016-22** WHERE `--dry-run` is given, THE SYSTEM SHALL print the session without writing any file.
- **REQ-016-23** WHEN the owner runs `nyitl persona show` without an ID, THE SYSTEM SHALL list the sessions with their coverage.
- **REQ-016-24** WHEN the owner runs `nyitl persona show` with a session or persona ID, THE SYSTEM SHALL print that session or persona in detail.
- **REQ-016-25** THE SYSTEM SHALL read the persona history only from the `session.json` files under `<dir>/sessions/`, in numeric session order, ignoring folders whose names start with `.tmp-`.
- **REQ-016-26** IF a `session.json` does not parse or lacks a field of REQ-016-18, THEN THE SYSTEM SHALL exit 1 naming the file.
- **REQ-016-27** IF `--count` is not a positive integer, THEN THE SYSTEM SHALL exit 1 explaining it.
- **REQ-016-28** WHEN the owner runs `nyitl persona run`, THE SYSTEM SHALL print that it is not implemented yet, naming SPEC-006, and exit 1.

## Human verification

**Objective:** TODO(human)
