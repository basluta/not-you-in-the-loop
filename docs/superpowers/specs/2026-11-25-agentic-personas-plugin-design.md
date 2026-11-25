# nyitl — Agentic personas: seeded generation and variance

Date: 2026-11-25 · Status: draft for owner review · Uses the plugin commands of SPEC-011 (`2026-11-25-intake-approval-planner-design.md`, 7.1)

Delivery: after the tag `v0.1.0-bootstrap`, through `nyitl run`, as the draft specs SPEC-016 → SPEC-017.

## 1. Intent

Agentic personas exist to find the bugs that happy-path tests miss: the ones born where realistic human behaviour (double taps, reloads, a network lost mid-form, a twenty-minute pause, a dirty paste) meets the application's state. The reference is the design imported from the metrima prototype (`metrima/docs/testing/agentic-personas/`):
- a persona is an identity, executable behaviours and permissions (can / cannot), plus the failure that would hurt it most;
- scenarios say what to do, and a human writes what is expected;
- the database is the arbiter;
- a bug counts only once it is a failing repro test.

Hand-written personas have two limits. They are the same in every project, and they stop finding bugs once the application has learned to survive them. This design makes personas:
- **configured by the owner:** the owner describes the space of traits once, in generic terms: devices, networks, interruptions, behaviours, roles;
- **generated per project from a seed:** the project's seed decides its personas. Two projects with the same space get different personas, and the same project always regenerates the same ones;
- **varied after each session with a temperature:** after a session, the owner asks for the next one with a temperature τ between 0 and 1. τ = 0 replays the session. A higher τ moves the new personas further from the previous ones, and among the candidates at that distance the generator picks the ones furthest from everything already tested.

Generation is deterministic mathematics, not a model: it is reproducible, testable, and explained in its record. Models come in only when a persona is driven against the application (SPEC-006).

It ships as the first-party plugin `nyitl:personas` (package `packages/plugin-personas`), which will also host the SPEC-006 driver.

### Goals

- A trait space the owner writes in generic terms, starting from a template based on the metrima guidance.
- A per-project seed, written once.
- Seeded, reproducible sessions of N personas, with a first session spread as widely as possible.
- A temperature that sets how far a session moves from the previous one, with mathematical properties the tests check (5.6).
- Pairwise coverage of trait values, reported after every session.
- No new runtime dependency, and no model in generation.

### Non-goals

- The driver that runs personas against the application (SPEC-006): Playwright, read-only SQL truth checks, repro tests.
- Mapping trait values to Playwright settings (SPEC-006).
- Generating scenarios or their expected outcomes: humans write those.
- Automatic search guided by findings (bandits, Bayesian optimisation). The owner steers by anchoring a session to chosen personas with `--from`, e.g. a low temperature around a persona that found a bug.

### Anti-goals (failure even if it works)

- Personas that cannot be regenerated from what is committed.
- A session with τ > 0 that repeats a persona already tested.
- A persona that breaks a constraint the owner wrote, e.g. a technician on the backoffice app.
- Personas that record a verdict or write expected outcomes.
- A model call during generation.

## 2. Approaches considered

How personas become a plugin is shared with the intake design: the owner chose plugin commands in the core (SPEC-011) and a first-party plugin. For the variance:

| # | Approach | Trade-off | Outcome |
|---|---|---|---|
| 1 | **Maximin within a temperature band, with pairwise coverage** | τ maps to a distance; each pick is the most novel candidate at that distance; pairwise coverage breaks ties; deterministic and explainable | **Chosen by the owner** |
| 2 | Low-discrepancy sequences (Sobol, Halton) | Even coverage over time, but no natural temperature, and a poor fit for categorical traits | Rejected |
| 3 | Evolutionary mutation, with τ as the per-trait mutation probability | Intuitive and stays near what found bugs, but can revisit tested ground and guarantees no coverage | Rejected as the selection rule; kept as the candidate source (5.4) |

## 3. Files

The plugin option `dir` defaults to `<specs>/personas/`, which the spec index already skips and the global deny already protects during runs:

```text
specs/personas/
  space.yaml              # the trait space and the project seed, written by the owner
  scenarios/              # scenarios, written by the owner (SPEC-006); not touched here
  sessions/
    S-001/
      session.json        # the generator's record
      P-001.md … P-004.md # the generated personas
    S-002/ …
```

- `nyitl persona next` writes the session folders. It is a command a person invokes, like `nyitl init`; the owner reviews and commits what it writes.
- Everything needed to regenerate a session is committed: the seed, the space and the earlier sessions.
- Hand-written personas such as the bootstrap's `developer-impatient.md` or `nyitl init`'s `example.md` stay where they are. The generator reads only `space.yaml` and the `session.json` files.

## 4. The trait space (`space.yaml`)

```yaml
version: 1
seed: "9f3c2a…"          # 32 hex digits, written once by `nyitl persona init`
count: 4                 # personas per session
pool: 256                # candidates per persona slot
band: 0.1                # half-width of the temperature band
fixed:                   # copied into every persona's frontmatter
  locale: it-IT
  timezone: Europe/Rome
dimensions:
  role:          { type: categorical, values: [admin, backoffice, technician] }
  device:        { type: categorical, values: [desktop-1440, desktop-1920, tablet-landscape, phone-portrait] }
  network:       { type: ordinal, values: [offline-bursts, slow-3g, unstable-4g, stable] }
  interruptions: { type: ordinal, values: [none, short, long] }
  patience_s:    { type: numeric, min: 2, max: 60, step: 1, bins: 4 }
  behaviours:
    type: set
    min: 1
    max: 3
    values: [double-tap-save, reload-mid-form, back-button-mid-flow, multi-tab-same-record,
             keyboard-only, comma-decimals, paste-with-spaces, required-fields-only, rereads-before-saving]
constraints:
  - if:   { role: [technician] }
    then: { device: [tablet-landscape, phone-portrait] }
  - if:   { device: [phone-portrait] }
    then: { behaviours: { exclude: [keyboard-only] } }
roles:                   # text written by the owner, rendered into the personas of each role
  technician:
    can: [Read and edit their own tickets]
    cannot: [See other technicians' tickets, Open the backoffice app]
    critical_failure: Losing a mapping already filled in.
```

**Dimension types:**
- `categorical`: at least two `values`, and optional sampling `weights`, positive and as many as the values (default uniform);
- `ordinal`: at least two ordered `values`, with optional `weights`;
- `numeric`: `min < max`, an optional `step > 0`, and `bins ≥ 2` for coverage (default 4);
- `set`: a catalogue of `values`, with `0 ≤ min ≤ max ≤` the catalogue size.

Every dimension takes an optional distance `weight ≥ 0` (default 1); at least one weight must be positive.

**Constraints.** `if` maps dimensions to value lists, and every one of them must match. `then` restricts dimensions to a list of allowed values, or, for a set, lists items to `exclude` or `require`. The generator never produces a persona that breaks a constraint.

**Roles.** When a dimension is named `role`, `roles` must give every value `can`, `cannot` and `critical_failure`. Without a `role` dimension, `roles` must be absent.

**Validation.** Unknown keys, invalid shapes, and a `fixed` key equal to a dimension name are errors that name the YAML path. `spaceHash` is the SHA-256 of the file's bytes.

`nyitl persona init` writes this template, with the role section as a commented example and a fresh seed from `crypto.randomBytes(16)`. It refuses when `space.yaml` exists.

## 5. Generation

### 5.1 Distance

A persona is a vector of traits, one value per dimension. Each dimension contributes a distance δ between 0 and 1:

| Type | δ(a, b) |
|---|---|
| categorical | 0 if a = b, else 1 |
| ordinal | \|rank(a) − rank(b)\| / (n − 1) |
| numeric | \|a − b\| / (max − min) |
| set | Jaccard distance: 1 − \|A ∩ B\| / \|A ∪ B\|, and 0 when both are empty |

The distance between two personas is the weighted Gower distance:

```text
d(x, y) = Σ_dim weight · δ(x_dim, y_dim) / Σ_dim weight
```

Each δ is a metric on its dimension (the discrete metric, a normalized absolute difference, the Jaccard distance), and a weighted average of metrics with non-negative weights is again a metric (a pseudometric if some weight is 0). So d is symmetric, d(x, x) = 0, and the triangle inequality holds. "Furthest from everything tested" is therefore well defined, and so is the guarantee of 5.3.

**Values from an older space.** The owner may edit `space.yaml` between sessions. A categorical or ordinal value no longer in the space has δ = 1 against any other value and 0 against itself. A number outside the range is clamped after normalization. A dimension missing on one side has δ = 1, and 0 when it is missing on both.

### 5.2 Randomness

- The generator uses `sfc32`, a 32-bit generator with 128 bits of state, seeded from the first 16 bytes of `sha256(seed + ':' + sessionId)` and warmed up by discarding its first 15 outputs.
- The order in which random numbers are consumed is part of the contract: slot by slot, candidate by candidate, dimension by dimension in space order. With the same seed, space, history, options and `generatorVersion`, a session is reproduced byte for byte.
- `session.json` records `generatorVersion: 1`. A change of algorithm increments it. Older sessions stay valid history and are never regenerated.
- **A draw from the prior:**
  - categorical and ordinal: by `weights`;
  - numeric: uniform on the `step` grid, or on the interval when there is no `step`;
  - set: a size uniform in `[min, max]`, then that many items drawn without replacement.

  A draw that breaks a constraint is redrawn, up to 1000 times per candidate, after which the candidate is dropped. If constraints leave no valid persona at all, the command exits 1 and says so.

### 5.3 The first session

With no history, the generator draws `count × pool` personas from the prior, drops duplicates, and picks `count` of them by greedy farthest-point selection. If the pool holds fewer distinct personas than `count`, the session takes them all and the command says so.
- the first pick is the first draw;
- each next pick is the candidate whose minimum distance to the picks so far is greatest;
- ties go to the candidate with more new trait pairs (5.5), then to the earlier draw.

**Guarantee.** Let OPT be the best possible minimum pairwise distance among `count` personas of the pool. Any persona p already picked can lie within OPT/2 of at most one persona of an optimal set: if two of them were both that close to p, they would be closer than OPT to each other by the triangle inequality. While fewer than `count` personas are picked, some persona of the optimal set is therefore at least OPT/2 from all of them, and the greedy pick is at least as far. Hence the first session's minimum pairwise distance is at least OPT/2, the classical 2-approximation for max-min dispersion. The bound is relative to the pool.

### 5.4 Next sessions, with a temperature

`nyitl persona next --temperature τ [--from P-…,P-…] [--count n]`

- **Anchors:** the personas of the latest session, or the ones `--from` names, taken from any session. Slot i uses anchor i modulo the number of anchors. `count` comes from the space unless `--count` overrides it.
- **τ = 0 is a replay.** The new session lists the anchors' persona IDs and traits unchanged, with `replay: true`, and writes no persona file. It is a regression run.
- **τ between 0 and 1** (0 excluded), for each slot:
  1. **Candidates:** `pool` mutations of the anchor. Each dimension is redrawn from the prior with probability τ, excluding the anchor's value. For a set, each item is toggled with probability τ, and the set is then repaired to its `min` and `max`. When no dimension was redrawn, one dimension, chosen uniformly, is. Candidates that break a constraint, equal a persona in history, or equal a persona already picked in this session are dropped. If no candidate is left, the slot stays empty and the command reports it. If every slot is empty, it exits 1: that region of the space is exhausted, so the owner raises the temperature, anchors elsewhere or edits the space.
  2. **Band:** keep the candidates whose distance from the anchor is within `band` of τ. If none is, the band is widened by 0.05 until some are, or the band reaches 1. The band used is recorded.
  3. **Novelty:** the novelty of a candidate is its minimum distance to every persona of every earlier session and to the personas already picked in this session. The candidate with the greatest novelty wins; ties go to more new trait pairs, then to the earlier candidate.

**Why mutation is the candidate source.** A draw from the prior usually lies near the space's average distance from the anchor, so at a low or high τ the band would often be empty. Redrawing each dimension with probability τ puts the expected distance from the anchor near τ, scaled by how far a redraw moves each dimension, and the band then keeps only the candidates at the requested distance.

### 5.5 Pairwise coverage

- Every dimension is projected onto discrete features: categorical and ordinal values as they are, numbers into `bins` equal-width bins, and each set item as a feature that is in or out.
- A pair is two values of two different features. The total is Σ over pairs of features of |values of f| × |values of g|.
- A pair is covered when at least one persona, in any session, has both values. A candidate's new pairs are those it would cover for the first time.
- Constraints can make some pairs impossible. The report gives covered and total pairs, and never claims that the total is reachable.

### 5.6 Properties the tests check

| | Property |
|---|---|
| P1 | **Determinism:** the same seed, space, history and options produce byte-identical session files |
| P2 | **Replay:** at τ = 0 the traits equal the anchors' |
| P3 | **Band:** without widening, every pick is within `band` of τ from its anchor; any widening is recorded |
| P4 | **Monotonic distance:** for τ_a + 2·band < τ_b, both without widening, the mean distance from the anchors is greater at τ_b (follows from P3) |
| P5 | **Maximin:** no candidate in a slot's band has greater novelty than the pick |
| P6 | **No repetition:** at τ > 0, no pick equals a persona in history |
| P7 | **Metric:** symmetry, d(x, x) = 0 and the triangle inequality, on random triples |
| P8 | **Constraints:** every generated persona satisfies them |
| P9 | **Coverage:** covered pairs never decrease from one session to the next |
| P10 | **Dispersion:** in a first session, the minimum pairwise distance is at least half the optimum over the pool, checked by brute force on small pools |

### 5.7 Persona file

`sessions/S-002/P-005.md`:

```markdown
---
id: P-005
session: S-002
role: technician
device: phone-portrait
network: unstable-4g
interruptions: long
patience_s: 7
behaviours: [double-tap-save, back-button-mid-flow]
locale: it-IT
timezone: Europe/Rome
---
# P-005 — technician

## Executable behaviours
- double-tap-save
- back-button-mid-flow

## Can
- Read and edit their own tickets

## Cannot
- See other technicians' tickets
- Open the backoffice app

## Critical failure
Losing a mapping already filled in.

## Origin
Session S-002 · anchor P-001 · temperature 0.6 · distance 0.58 · novelty 0.41 · 7 new trait pairs.
```

The frontmatter holds `id`, `session`, the dimensions in space order, then the `fixed` values. The role sections appear only when the space has a `role` dimension. The file is a rendering: `session.json` is the truth.

### 5.8 Session record

`sessions/S-002/session.json`:

```json
{
  "session": "S-002",
  "generatorVersion": 1,
  "seed": "9f3c2a…",
  "spaceHash": "sha256:…",
  "temperature": 0.6,
  "band": 0.1,
  "anchors": ["P-001", "P-002", "P-003", "P-004"],
  "replay": false,
  "personas": [
    { "id": "P-005", "anchor": "P-001", "traits": { "role": "technician" }, "distance": 0.58, "novelty": 0.41, "newPairs": 7, "bandUsed": 0.1 }
  ],
  "coverage": { "covered": 212, "total": 498 }
}
```

- Session IDs `S-NNN` and persona IDs `P-NNN` increase across the project and are never reused.
- History is read from the `session.json` files only, and holds each persona ID once.
- A replay session lists persona IDs whose files live in the folders of the sessions that created them.
- There is no timestamp, so P1 holds byte for byte. Git records when.
- The first session records `temperature: null` and `anchors: []`.

### 5.9 Commands

- **`nyitl persona init`** writes `space.yaml` (section 4).
- **`nyitl persona next [--temperature τ] [--from <ids>] [--count n] [--dry-run]`**
  - With no session yet, it generates the first session (5.3); `--temperature` and `--from` are errors there.
  - `--count` overrides the space's `count` in any session.
  - After the first session `--temperature` is required: the owner chooses the step consciously. The error message explains the scale: 0 replays, values near 0 stay close, values near 1 go far.
  - It validates the space, writes the session folder all at once (a temporary folder, then a rename), and prints one row per persona (anchor, distance, novelty, new pairs, band used) plus the coverage.
  - `--dry-run` prints the same without writing anything.
- **`nyitl persona show [S-NNN | P-NNN]`** lists the sessions with their coverage, or prints one session or persona in detail.
- **`nyitl persona run`** is reserved for SPEC-006. Until then it prints "not implemented yet, see SPEC-006" and exits 1.

Plugin options: `{ dir }` only. Unknown options are a ConfigError.

## 6. Relation to SPEC-006 and to the bootstrap plan

- Task 21 of the bootstrap plan gave SPEC-006 the scope `packages/core/src/persona/**` and `packages/cli/src/commands/persona.mjs`. With personas as a plugin, and Playwright kept out of the core, SPEC-006's scope becomes the driver modules of `packages/plugin-personas`, and it depends on SPEC-017 (which covers SPEC-016, amendment 8) as well as SPEC-003. The owner approved the move on 2026-11-25, and Task 21 is amended accordingly.
- The driver reads personas from `sessions/` (and any hand-written ones), together with the scenarios. It never writes `space.yaml`, session files or expected outcomes, and it never records a verdict.

## 7. Package layout

```text
packages/plugin-personas/
  package.json        # "@nyitl/plugin-personas"; depends only on @nyitl/core and yaml (the core's pinned version)
  src/index.mjs       # the plugin: the `persona` command
  src/…               # space, prng, distance, coverage, generation, rendering
```

## 8. Testing

- No model calls; temporary repos; small space fixtures.
- Space validation errors with their YAML paths.
- P1–P10 as property tests with fixed seeds.
- Reference outputs of `sfc32` for a fixed seed, so any change to the generator is caught.
- Replay, `--from`, the numbering of sessions and personas, coverage counted by hand on a tiny space, tight constraints and the "no valid persona" error.

## 9. Specs

| Spec | Title | Depends on | Main scope |
|---|---|---|---|
| SPEC-016 | Persona trait space and seeded first session | SPEC-011 | `packages/plugin-personas` |
| SPEC-017 | Persona variance with a temperature | SPEC-016 | `packages/plugin-personas` |

## 10. Left to the builder

- The module split, and the exact layout of the printed tables.
- How the template's generic catalogue is phrased, within the dimensions of section 4.

## 11. Calls made by Claude (to be checked by the owner)

1. Generated personas live under `<specs>/personas/sessions/`, and the owner commits them.
2. `--temperature` is required after the first session; there is no default.
3. Mutation is the candidate source, and maximin within the band is the selection rule; ties go to coverage, then to order.
4. The band's half-width defaults to 0.1, and widening goes in steps of 0.05, recorded in the session.
5. `count` defaults to 4 and `pool` to 256.
6. `sfc32`, seeded from `sha256(seed:session)`.
7. `session.json` has no timestamps.
8. A replay at τ = 0 reuses the anchors' persona IDs.
9. The role texts bind to a dimension named `role`.
10. SPEC-006 moves into the plugin (approved by the owner on 2026-11-25).

## 12. Amendments from the design review

Gemini reviewed both designs and SPEC-011…017 on 2026-11-25. Every finding about this design is applied below. This section overrides any earlier section it contradicts; the command-context and startup amendments are in the intake design, section 14.

1. **Floating point (H12).** `EPS = 1e-12` is used for band membership (`|d − τ| ≤ band + EPS`), for ties (`|a − b| ≤ EPS`) and in the P7 checks. The Jaccard distance is computed as `(|A ∪ B| − |A ∩ B|) / |A ∪ B|`. At widening step k the band is `min(1, round((band + 0.05·k) · 1e6) / 1e6)`. A number's bin is `min(bins − 1, floor((x − min) · bins / (max − min)))`.
2. **Mutation (H13).** Every dimension, sets included, is redrawn with probability τ. A redraw draws from the prior while excluding the anchor's value (for a set, the anchor's exact set), by rejection, up to 1000 attempts. The fallback that redraws one dimension when none was redrawn follows the same rule. A candidate that breaks a constraint is generated again by the same procedure, up to 1000 times, and then dropped; first-session draws follow the same rule.
3. **Reachable temperatures (H13).** τ is a target Gower distance. How far a persona can get from its anchor depends on where the anchor sits: one in the middle of the ordinal and numeric ranges cannot be far from everything. Widening near τ = 1 is therefore expected and recorded, and P4 holds for temperatures in the reachable range.
4. **Validation (H13, H15, M7, M8).**
   - A numeric dimension needs `min + step ≤ max`. Values are unique and non-empty. A set must allow at least two different subsets.
   - Dimension names and `fixed` keys may not be `id` or `session`.
   - Constraints use only categorical and ordinal dimensions in their `if` and `then` lists, plus `exclude` and `require` on sets. Every value they name must exist, `if` must not be empty, and `exclude` and `require` may not overlap.
   - Defaults and ranges: `count` 4 (1–50), `pool` 256 (1–10000), `band` 0.1 (0–1), `fixed` `{}`, `constraints` `[]`.
   - The `persona init` template keeps the `role` dimension, its constraint and `roles` together as one commented example, so a fresh template validates.
5. **Determinism (H14).**
   - `sfc32` follows the PractRand/bryc variant. The state words a, b, c and d are the first 16 bytes of the SHA-256, read as big-endian uint32. Each step computes `t = (a + b | 0) + d | 0; d = d + 1 | 0; a = b ^ b >>> 9; b = c + (c << 3) | 0; c = c << 21 | c >>> 11; c = c + t | 0` and returns `(t >>> 0) / 4294967296`.
   - A weighted draw takes one uniform u and picks the first value whose cumulative weight exceeds `u · total`. The numeric grid is `min + k·step` for k from 0 to `floor((max − min) / step)`.
   - A set draw takes a size `min + floor(u · (max − min + 1))`, then runs a partial Fisher–Yates shuffle over the catalogue. Sets are always stored sorted in catalogue order.
   - The plugin exports `sfc32`, `personaDistance`, `pairCoverage`, `firstSession` and `nextSession`; the last two return `{ session, candidates }`. The locked tests can then check P5, P7 and P10 directly.
6. **Records (M7).**
   - In S-001, `anchor`, `distance` and `bandUsed` are `null`. `novelty` is `null` for the first pick, and for each later pick it is the minimum distance to the earlier picks.
   - `session.json` holds raw floats; persona files show two decimals. S-001's origin line reads `Session S-001 · first session · novelty <n> · <k> new trait pairs`.
   - A replay lists each anchor once, with distance 0, novelty 0, `newPairs` 0 and `bandUsed` `null`. At τ = 0, duplicate `--from` IDs and `--count` are errors. P8 applies only to newly generated personas.
   - `## Executable behaviours` renders every set dimension, under a heading named after it. Without a `role` dimension, the title is `# P-NNN`.
7. **Space edits and coverage (M8).**
   - Distance, coverage and equality project personas onto the current space. Dimensions removed from it are ignored. Values no longer in it keep the distance rules of 5.1 and are left out of coverage.
   - Pairs include two items of the same set.
   - `newPairs` is recomputed after every pick, so it can break ties among later picks.
   - With fewer than two features the total is 0, and coverage prints as `0/0`.
8. **History and safety (M8, M9).**
   - Sessions sort by number. Folders whose names start with `.tmp-` are ignored, and a corrupt `session.json` is an error naming the file.
   - `persona init` and `persona next` run inside `withRunLock`, and `dir` must be inside the repository.
   - SPEC-006 depends on SPEC-017, which covers SPEC-016, and on SPEC-003.
9. **Proof wording (L1).** In 5.3, "within OPT/2" reads "strictly closer than OPT/2".
10. **Input checks (L3).** `--count` must be a positive integer, and `--temperature` must parse as a number from 0 to 1.
