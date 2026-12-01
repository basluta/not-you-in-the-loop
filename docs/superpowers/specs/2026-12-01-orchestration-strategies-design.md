# nyitl — Orchestration strategies

Date: 2026-12-01 · Status: draft for owner review · Builds on SPEC-001 (auditor), the plugin system (SPEC-007…011) and the planner (SPEC-015)

Delivery: after the tag `v0.1.0-bootstrap`, through `nyitl run`, as the draft specs SPEC-018 → SPEC-025. Source: the talk *"7 agent orchestration patterns backed by research"* (CS Dojo, 2026-11-30), whose transcript the owner asked to turn into nyitl features.

## 1. Intent

The talk's thesis fits nyitl's own: more agents do not mean better results. Coordination has a cost, and only a few patterns pay for it. One of them, a builder checked by a separate verifier with fresh context, is already nyitl's core (SPEC-001); another, passing instructions verbatim, is already its rule for objectives and reopen notes. This design adds the rest, each as an **opt-in strategy** the owner chooses:

| # | Pattern from the talk | nyitl feature | Spec |
|---|---|---|---|
| 5 | Team of specialised reviewers | **Auditor lenses**: several focused audits instead of one generalist audit | SPEC-018 |
| — | (foundation) | **Attempt workspaces**: isolated git worktrees the harness creates, checks and harvests | SPEC-019 |
| 3 | Best-of-N with automatic checks | **Best-of-N iterations**: N builders in parallel, the locked tests and gates pick the winner | SPEC-020 |
| 2 | Lanes for cleanly separable work | **Parallel lanes**: independent specs with disjoint scopes run at the same time | SPEC-021 |
| 4 | Council of models, blind voting | **Planner council**: models of different families propose plans and rank them blind; the owner picks | SPEC-022 |
| 6 | Verbatim relay | **Verbatim brief**: the client's words travel unparaphrased into every planned spec | SPEC-023 |
| 7 | Combine the patterns | **Per-spec strategy**: the owner states, per spec, which strategies apply | SPEC-024 |
| — | ("backed by research") | **Strategy report**: nyitl measures, from its own receipts, what each strategy costs and delivers | SPEC-025 |

The talk itself warns that the combined pipeline is not backed by research as a whole. nyitl does not have to take it on faith: every iteration already leaves a receipt, so the last spec turns those receipts into evidence on the owner's own projects.

### Goals

- Each strategy is opt-in, configurable per project and per spec, and off by default: a project that sets nothing runs exactly as today.
- No strategy weakens a boundary. Every attempt and every lane passes the same Scope, tamper, side-effect and auditor checks as today's single builder, and only the harness merges anything.
- Every strategy is budgeted: the usage of every attempt, lens and council member counts against the per-spec and goal budgets.
- The owner keeps the last word: a council ranks plans but the owner picks one; no strategy records a verdict.

### Non-goals

- The harness choosing a strategy by itself ("orchestration by vibe"). It never infers one; the owner states it.
- A manager agent that coordinates other agents. The talk's "middle manager problem" is avoided by not having one: the harness is deterministic code.
- Merging two attempts' work into one (synthesis). A best-of-N iteration keeps one attempt; a council keeps one plan.
- Distributed execution across machines.

### Anti-goals (failure even if it works)

- An attempt or a lane whose changes reach the branch without passing every gate.
- Lost work: an attempt's or a lane's tree that disappears on a pause, a crash or a losing ranking without a ref that still holds it.
- Parallel specs that touch the same files, or a spec that runs before a dependency is built.
- A strategy whose cost the budgets do not see.
- A council or a lens that writes or changes a human verification objective.

## 2. Approaches considered

| # | Approach | Trade-off | Outcome |
|---|---|---|---|
| 1 | **Strategies as opt-in features of the core loop, with one shared worktree layer (SPEC-019) under best-of-N and lanes, and the planning patterns in the intake plugin** | One isolation mechanism, reviewed once; the loop keeps one code path with a strategy switch; planning stays in the plugin that owns planning | **Chosen** |
| 2 | Each strategy as a separate plugin through the plugin registry | Light core, but best-of-N and lanes change the loop's shape (several builders, merging), which the closed extension points cannot express without a dangerous "replace the loop" hook | Rejected |
| 3 | A multi-agent framework (a manager agent that spawns workers) | Flexible, but it reintroduces the middle manager and non-deterministic coordination, which nyitl exists to avoid | Rejected |

## 3. Auditor lenses (SPEC-018)

The talk's fifth pattern: reviewers who each specialise in one aspect find more defects than generalists. nyitl's own reviews showed the same: Gemini found more when the review was split.

### 3.1 Configuration

```js
auditor: {
  adapter: 'agy', model: 'gemini-4-neon-xhigh',
  lenses: ['requirements', 'test-integrity', 'scope-security', 'simplicity'],
  // or custom ones: { name: 'accessibility', instructions: 'Check every new UI element for …' }
},
```

- Without `lenses`, the auditor runs one generalist audit exactly as SPEC-001 specifies.
- A lens is a built-in name or `{ name, instructions, adapter?, model? }`. Names match `^[a-z][a-z0-9-]*$` and are unique.

### 3.2 Built-in lenses

| Lens | Focus written into the audit prompt |
|---|---|
| `requirements` | Every requirement of the spec is implemented and exercised by a test that would fail without it; nothing the spec does not ask for was added. |
| `test-integrity` | No test was weakened, skipped, made tautological or bypassed; no code changes its behaviour when it detects a test run; locked tests are untouched. |
| `scope-security` | No change outside the spirit of `scope.allow`; no secret, no new dependency, no shell injection, no unsafe file or network operation. |
| `simplicity` | The change is the smallest that satisfies the spec: no dead code, no speculative abstraction, no unrelated refactoring. |

### 3.3 Behaviour

- Each lens is one auditor call with SPEC-001's prompt plus a `# Lens: <name>` section holding its focus. The lens may name its own adapter and model; otherwise the auditor's are used.
- Lenses run one after the other, never in parallel, because each call is checked for tree changes (REQ-001-05) on its own.
- Every lens runs, even after one fails, so the builder's next prompt carries every lens's findings at once.
- The gate fails when any lens fails or is unavailable; its details name each lens with its verdict and findings. `meta.lenses` (SPEC-010) holds `{ name, verdict, findings, usage }` per lens.
- The gate's usage is the sum of the lenses' usage.
- The shared-brain warning of REQ-001-07 is computed per lens.

## 4. Attempt workspaces (SPEC-019)

Best-of-N and lanes both need a builder working away from the branch's tree. The bootstrap design deferred "each spec in an isolated git worktree" (approach 3); this is that layer, used only by those two strategies.

### 4.1 Lifecycle

- **Create.** `createWorkspace({ repo, base, label })` runs `git worktree add --detach <path> <base>`. The path is `<git common dir>/nyitl-workspaces/<label>`, outside the working tree, so the main tree's Scope gate and `git status` never see it. Labels match `^[A-Za-z0-9._-]+$`.
- **Run.** The loop runs an iteration in the workspace exactly as in the main tree: same prompt, same gates, with `repo` set to the workspace path. Receipts, state and the lock stay in the main repository's `.nyitl/`.
- **Keep.** Before any removal, the workspace's tree is committed (unsigned, no hooks) and the commit is stored at `refs/nyitl/workspaces/<spec>/<label>`, so no attempt's work is ever lost.
- **Harvest.** Only the harness moves work into the branch: it fast-forwards the main tree to the workspace's commit when its parent is the branch's `HEAD`, and otherwise applies the workspace's diff with `git apply --index --3way` and fails without changing anything when the patch does not apply.
- **Remove.** `git worktree remove --force`, then `git worktree prune`.

### 4.2 Safety

- `state.workspaces` lists the live workspaces (`{ label, spec, path, base }`) before each is created, so the shared startup removes the ones a crash left behind, after storing their trees under `refs/nyitl/workspaces/…`.
- Tamper detection runs for each workspace: its `HEAD`, its in-progress operations and the shared git metadata (config, hooks, `refs/nyitl/**`). A builder that commits inside a workspace is treated as in the main tree (`agent-commit`).
- The main tree must be clean before workspaces are created, and stays untouched until the harvest.
- On a pause, every workspace's builder is aborted, Scope runs on each, every tree is kept as a ref, and the workspaces are removed; `resume` starts the iteration again.

## 5. Best-of-N iterations (SPEC-020)

The talk's third pattern works best "when you have automatic tests to see if your agents are able to solve the problem". nyitl has exactly that: locked acceptance tests and deterministic gates.

### 5.1 When it runs

- `bestOf: { n, when, adapters?, maxParallel? }` in the configuration, overridden per spec (SPEC-024), overridden by `nyitl run --best-of <n>`.
- `n` from 2 to 8. `when` is `always` (every iteration) or `stall` (only an iteration that follows one without progress, i.e. a spec whose `stallCount` is above 0). Default: off.
- `adapters` lists the builder adapters to rotate through, attempt k using `adapters[k mod length]`: mixing model families diversifies the attempts. Default: the builder's adapter for every attempt.
- `maxParallel` caps the attempts running at once (default `n`).

### 5.2 One best-of-N iteration

1. N workspaces are created from the branch's `HEAD`, labelled `<spec>-i<iteration>-a<k>`.
2. Each attempt runs the builder with the same stateless prompt, plus one line: `Attempt k of N: an independent attempt; other attempts may take another approach.`
3. Each attempt runs the deterministic gates (Scope, builder, DB, test, side effects, custom gates) in its workspace.
4. **Ranking:** attempts that passed every deterministic gate first; then fewer failed gates; then the smaller diff (insertions plus deletions); then the lower k.
5. **Auditor:** the auditor (with its lenses) runs on the ranked attempts that passed every deterministic gate, in ranking order, until one passes or none is left. Losing attempts never reach the auditor once one has passed.
6. **Winner:** the first attempt that passed every gate, auditor included, is harvested into the branch and closes the spec as today. Without one, the best-ranked attempt's tree is harvested as the iteration's failing work (so stall detection and the next prompt see real progress), and the iteration fails with that attempt's gate results.
7. Every attempt's tree is kept at `refs/nyitl/workspaces/<spec>/<label>`; the workspaces are removed.

### 5.3 Accounting

- One best-of-N iteration counts as one iteration for `max_iterations`.
- Its usage is the sum of every attempt's builder and gate usage, and counts toward the per-spec and goal token and cost budgets.
- The receipt gains `attempts: [{ k, adapter, usage, gates, diff, rank, harvested }]`; its top-level gates are the harvested attempt's.

## 6. Parallel lanes (SPEC-021)

The talk's second pattern: parallel agents pay off only when the work splits cleanly, and backfire on sequential work. nyitl can check "cleanly" mechanically.

### 6.1 Which specs may run together

- `lanes: <n>` in the configuration, or `nyitl run --lanes <n>` (2 to 8). Default 1: today's sequential run.
- Two `ready` specs may run in parallel only when neither depends on the other, directly or transitively, and their `scope.allow` lists do not overlap. Two globs overlap when one matches a literal path of the other, or when their literal prefixes (the segments before the first one holding `*` or `?`) are prefixes of one another — the rule of REQ-015-14.
- A spec whose strategy says `lane: false` (SPEC-024) always runs alone.

### 6.2 Running

- Each lane is a workspace (SPEC-019) labelled `<spec>-lane`, created from the branch's `HEAD` when the lane starts, running the spec's whole loop (iterations, gates, auditor, budgets) inside it.
- When a lane's spec passes, its closure is **integrated** into the branch, one lane at a time: the lane's work is harvested onto the current `HEAD`; the spec's verify commands run again on the main tree (the **integration check**); on success the spec's closure (squash, hooks, `status: built`) happens in the main tree as today.
- If the harvest does not apply or the integration check fails, the branch is restored, the spec goes back to `ready` in the queue with a receipt naming the reason, and it runs again later from the new `HEAD`.
- A lane that trips a breaker stops only itself; a tamper breaker stops every lane and the run.
- Pause stops every lane (section 4.2); resume restarts each unfinished lane from its kept tree.

## 7. Planner council (SPEC-022)

The talk's fourth pattern: models of different families propose designs and vote blind, which works where no automatic check exists — exactly the planning step.

- `nyitl plan <id> --council <adapter>,<adapter>[,…]` (two to five distinct adapters).
- **Proposals.** Each council member runs the SPEC-015 planner through `runReadOnly`. Invalid results (REQ-015-13) are dropped and reported; at least two valid plans are required.
- **Anonymity.** The valid plans are labelled `A`, `B`, `C`… in an order shuffled with `sfc32` seeded from the bundle hash and the council number, so no judge can tell whose plan is whose.
- **Votes.** Each member then judges every plan, its own included without knowing it, through `runReadOnly`, answering `{ "ranking": ["B", "A", …], "reasons": { "A": "…", … } }`. A vote that is invalid is dropped and reported.
- **Ranking.** Borda count: a plan ranked first by a judge gets `m − 1` points among `m` plans, the last 0; ties go to the earlier label.
- **Record.** Plans, votes, the label map and the ranking are saved under `.nyitl/intake/<id>/council-<n>/`; the command prints the ranking with every judge's reasons, writes no spec, and tells the owner how to pick.
- **The owner picks.** `nyitl plan <id> --use council-<n>:<label>` renders that plan into draft specs with SPEC-015's validation and rendering, recording the council number and label in `.nyitl/intake/<id>/plan-<k>.json`. Nothing is written until the owner picks.
- Every member's usage is printed and recorded; councils are outside `nyitl run`, so goal budgets do not apply, but the council refuses to start when the plugin option `councilMaxUsd` is set and the previous council's recorded cost already exceeds it.

## 8. Verbatim brief (SPEC-023)

The talk's sixth pattern: a coordinator that paraphrases loses intent; quoting verbatim keeps it. nyitl already relays objectives and reopen notes verbatim; the intake path is where paraphrase can creep in.

- `bundle.yaml` gains `brief`: the client's or the owner's own words, any length, optional.
- `nyitl plan` puts the brief in the planner prompt under `# Brief (verbatim — do not paraphrase)`, and copies it, byte for byte, into each planned spec's body as a section `## Brief (verbatim)` holding it in a blockquote. The rendered spec must still parse with one human verification section whose objective is `TODO(human)` (REQ-015-18): a brief that holds a `## ` heading or `**Objective:**` is quoted line by line, so it cannot open a section.
- `nyitl intake show` prints the brief.
- The persona driver relays each scenario step verbatim to the agent that drives the persona (a requirement added to SPEC-006).

## 9. Per-spec strategy (SPEC-024)

The talk's seventh pattern combines the others; its flowchart picks a pattern by the size of the task. nyitl lets the owner state the combination per spec, never inferring it.

```yaml
strategy:
  lenses: [requirements, test-integrity]   # overrides auditor.lenses for this spec
  bestOf: { n: 3, when: stall, adapters: [claude, codex] }
  lane: false                              # never run in parallel with another spec
```

- Read from `frontmatter.extensions.strategy` (SPEC-011). Unknown keys and invalid values are a parse error naming the field.
- Precedence: CLI flags, then the spec's `strategy`, then the configuration, then off.
- The resolved strategy is recorded in every receipt as `strategy`, with a stable signature string (for example `lenses=requirements+test-integrity;bestOf=3@stall`), and in the closure commit as the trailer `Nyitl-Strategy`.
- `nyitl run --dry-run` prints each spec's resolved strategy.

## 10. Strategy report (SPEC-025)

`nyitl report [--json] [--spec <id>]` reads `.nyitl/receipts/**` and `state.json`, never writes, and prints, per spec and per round:

- the strategy signature;
- iterations, attempts, tokens and cost (with `unknown` and `partial` as in the closure trailers);
- wall time (the sum of each receipt's `endedAt − startedAt`);
- whether the first iteration passed;
- the auditor's findings per lens;
- the human verdicts recorded for that round.

It then groups rounds by strategy signature and prints, per group, the number of rounds, the median cost and iterations per built round, and the share of human `pass` verdicts at the first verification. Groups with fewer than five rounds are printed with the note `too few rounds to compare`. The report states what happened; it never recommends a strategy.

## 11. Specs

| Spec | Title | Depends on |
|---|---|---|
| SPEC-018 | Auditor lenses | SPEC-001, SPEC-010, SPEC-026 (external memory design, section 5) |
| SPEC-019 | Attempt workspaces | SPEC-011 |
| SPEC-020 | Best-of-N iterations | SPEC-018, SPEC-019 |
| SPEC-021 | Parallel lanes for independent specs | SPEC-019, SPEC-020 (section 14, item 10) |
| SPEC-022 | Planner council | SPEC-015 |
| SPEC-023 | Verbatim brief | SPEC-015, SPEC-022 (section 14, item 14) |
| SPEC-024 | Per-spec strategy | SPEC-020, SPEC-021 |
| SPEC-025 | Strategy report | SPEC-024 |

## 12. Testing

- No model calls: fake builders, auditors and planners through the `command` adapter, temporary git repos.
- Lenses: one fake auditor answering per lens (it reads the `# Lens:` section of its prompt); every lens runs after a failure; usage sums; a lens that modifies the tree is restored.
- Workspaces: creation outside the working tree; refs kept before removal; harvest by fast-forward and by 3-way apply; a failing apply changes nothing; crash leftovers cleaned by the startup; tamper and agent commits inside a workspace.
- Best-of-N: ranking order; auditor only on deterministic winners, in order; harvest of the winner; harvest of the best failing attempt; usage summed; one iteration counted; adapters rotated; `when: stall`.
- Lanes: disjointness and dependency rules; integration check failure sends the spec back; a tamper breaker stops all lanes; pause and resume.
- Council: anonymity shuffle reproducible from the seed; Borda ranking and ties; invalid plans and votes dropped; `--use` renders exactly the chosen plan; nothing written before `--use`.
- Brief: byte-for-byte copy; a brief holding a heading or an objective line cannot open a section.
- Strategy and report: precedence; signature; trailer; report figures on hand-made receipts; the small-sample note.

## 13. Calls made by Claude (to be checked by the owner)

1. Every strategy is off by default and never inferred.
2. Workspaces live under the git common dir, outside the working tree; every attempt's and lane's tree is kept as a ref before removal.
3. Lenses run sequentially and all of them run, for complete feedback; cost grows with the number of lenses.
4. In best-of-N the auditor runs only on attempts that passed every deterministic gate, best-ranked first, and a failing iteration still harvests its best attempt.
5. One best-of-N iteration counts as one iteration; its full usage counts against the budgets.
6. Lanes require disjoint scopes and no dependency between the specs, and an integration check on the main tree before closure.
7. The council ranks with a Borda count, and the owner picks with `--use`; no synthesis of plans.
8. The brief is quoted line by line so it cannot open a section of the spec.
9. The report never recommends a strategy, and flags groups under five rounds.

## 14. Amendments from the design review

Gemini reviewed this design and SPEC-018…025 on 2026-12-01 (10 high, 9 medium, 3 low findings). Every finding is applied below; this section overrides any earlier section it contradicts, and SPEC-018…025 are rewritten to match.

1. **One writer, moving baselines (H1).** Inside one nyitl process, every harness mutation — `state.json`, receipts, `refs/nyitl/**`, `git worktree add/remove/prune` — goes through one queue, one at a time. Each harness write also updates the tamper baseline it touches, so a sibling attempt's or lane's check never mistakes the harness's own writes for tampering.
2. **The main tree is guarded too (H1).** While attempts or lanes run, the main working tree must stay clean and `refs/heads/<branch>` unchanged, except during a harvest by the harness. Any other change trips the `tamper` breaker. Each workspace's check also covers its own git metadata under `<git common dir>/worktrees/<name>/`.
3. **Workspaces outside the repository and `.git` (H5).** Workspaces live in `<workspaces.dir>/<repo hash>/<label>`, with `workspaces.dir` defaulting to `<os.tmpdir()>/nyitl-workspaces`. An optional `workspaces.setup` argv (for example `["npm", "ci"]`) runs in each new workspace, without a shell and with a timeout, so its dependencies are its own and never the main tree's.
4. **Crash recovery and pause (H2).** Leftover workspaces are recovered only by `resume` from `running`, after the branch check and the verdict reconciliation of the shared startup. For each one: tamper detection against its snapshot, the Scope gate (restoring violations), then keep and remove. A missing directory is pruned and its entry dropped. A pause aborts the builder and verify process groups, then runs the same sequence.
5. **Keep and harvest (H4).** Keep points the ref at the workspace's `HEAD` when it is clean; otherwise it commits, unsigned and without hooks, with `Nyitl-Spec` and `Nyitl-Checkpoint: agent`. That commit lives only under `refs/nyitl/workspaces/**`, never on the branch. Each workspace records `originBase` (the branch commit its work started from) and `checkout` (what it was created from). The harvest always applies `git diff --binary --full-index <originBase> <kept>` to the main tree with `git apply --index --3way`, never moving `HEAD`, so the existing checkpoint and closure flow squashes, hooks and signs it as today. A failed apply runs `git reset -q --hard HEAD` and `git clean -fd` on the main tree, which was clean before.
6. **Best-of-N ranking and safety (H6).** Attempts that passed every deterministic gate rank first, by smaller diff, then by lower k. Failing attempts rank by the furthest gate they reached in pipeline order, then a non-zero diff before a zero diff, then lower k. A `tamper` result in any attempt aborts every attempt and trips the breaker. Each attempt runs the SPEC-010 `post-test` gates and their side-effect check. The `pre-auditor` gates, their side-effect check and the auditor run only on fully passing attempts, in ranking order.
7. **Lane integration is a full check (H3, H7).** Before touching the main tree, the runner persists `integrating: { spec, preHarvestHead, ref }`. It then runs a tamper snapshot, the harvest, the Scope gate on the harvested changes, the DB, test and `post-test` gates, the side-effect check, the `pre-auditor` gates, the side-effect check again, and the auditor whenever `HEAD` moved since the lane's `originBase`. Closure follows. Any failure, closure included, resets the main tree to `preHarvestHead` and cleans it. It also counts one failing iteration with an `integration` gate in its receipt (budgets and stall included) and moves the spec's `baseSha` to the current `HEAD` before the spec is queued again. `resume` rolls back an `integrating` entry left by a crash.
8. **Lanes: labels, breakers, state (H7, L3).**
   - Lane labels are `<spec>-r<round>-l<n>`, with n increasing, so no ref is ever overwritten.
   - Any breaker in a lane pauses the other lanes (keeping their work) and stops the run with one `breakerReason` and a `breakerSpec`. `resume` continues every lane.
   - `state.lanes` lists `{ spec, label, originBase, ref, status }`.
   - A lone runnable spec runs in the main tree as today.
   - Lanes start eagerly: as soon as a slot is free and an eligible spec exists.
   - Integration is a critical section: a pause waits for it to finish or roll back.
   - On `resume` from `paused`, the human's changes become a `manual` checkpoint as today. Each lane then restarts from its kept tree, keeping its `originBase`, so its harvest applies on top of the human's commit.
9. **Case folding (H9).** When `core.ignorecase=true`, scope overlap is decided on case-folded globs and prefixes. An empty literal prefix (`**/x`) overlaps every glob.
10. **Best-of-N never runs in a lane (H10).** A spec whose resolved strategy uses best-of-N runs alone, as if `lane: false`. SPEC-021 depends on SPEC-020.
11. **Adapter descriptors (M3).** Lenses, `bestOf.adapters` and council members accept an adapter name or `{ adapter, model?, options? }`. A model is never inherited across different adapters. A bare name gets the builder's options only when it is the builder's adapter. Council members can also name a profile from the intake plugin option `profiles`.
12. **Usage sums (M6).** Combining usage across lenses, attempts or council members sums the known numbers and is `null` only when every part is `null`. A `partial` flag records that some parts were unknown, and `roundNullUsage` counts the iteration as partial.
13. **Council (M1, M2, L3).**
   - It inherits every SPEC-015 precondition (lock, clean tree, bundle checks, capability checks for every member, all before any spawn).
   - It rejects bad `--council` lists and its combination with `--use` or `--adapter`.
   - Every member votes, including one whose proposal failed. A vote may be fenced and must give a reason for each label. Zero valid votes means no ranking and exit 1.
   - The shuffle is a Fisher–Yates pass over the valid plans in `--council` order, from the last index down, with `j = floor(u · (i + 1))`. `u` comes from `sfc32` seeded with the first 16 bytes of `sha256(bundleHash + ':' + n)` as four big-endian uint32 words, after 15 discarded outputs. Councils are numbered from 1.
   - A record is saved even when a council fails: `labels.json`, `proposals/<label>.json`, `votes/<member>.json`, `ranking.json` and `record.json`.
   - `councilMaxUsd` is checked against the bundle's cumulative recorded council cost, before proposals and before votes. An unknown cost counts as 0 with a warning.
   - `--use` refuses a council whose bundle hash differs from the current one.
14. **Brief (M4).**
   - `brief` must be a string.
   - It is split on `\r\n`, `\r` or `\n`, quoted with `> `, and blank lines become `>`.
   - It is placed before `## Requirements` and counts toward `maxContextBytes`.
   - It also goes into the council's vote prompt.
   - SPEC-023 depends on SPEC-022. The SPEC-006 change (REQ-006-12) lives in SPEC-006 itself.
15. **Strategy (M5).**
   - Precedence applies field by field. `--best-of <n>` sets n with `when: always`, and `--best-of 1` turns best-of-N off. `--lanes` never overrides `lane: false`. `lenses: []` and `bestOf: false` turn a strategy off.
   - `receipt.strategy` is `{ signature, lenses, bestOf, lane }`.
   - The signature joins with `;`, in this order and omitting unset parts: `lenses=<names, sorted, joined by +>`, `bestOf=<n>@<when>[:<adapters joined by +>]`, `lane=off`. With no strategy it is `default`.
   - A strategy is resolved when a spec starts and again whenever flags change on `resume`.
   - The closure preflight message carries `Nyitl-Strategy`.
   - `report` becomes a reserved built-in command name in SPEC-011.
16. **Report definitions (M8).**
   - "Never recommends" is a property of the design, not a requirement.
   - A single-builder iteration counts as one attempt.
   - Paused receipts count neither as iterations nor in wall time.
   - A generalist audit's findings appear under the lens `general`.
   - The first-verification share is the rounds whose first verdict was `pass` over the rounds with at least one verdict.
   - Medians: the middle value, the mean of the two middle values for an even count, and `null` for zero rounds. A partially known cost counts its known part and is flagged.
   - Receipts without a strategy count as `default`. `--spec` filters both views.
   - The JSON schema is fixed in SPEC-025.
17. **Specs and scopes (H8, M7, M9, L1, L2).**
   - `scope.allow` lists gain the modules each spec must touch.
   - SPEC-021 depends on SPEC-020, and SPEC-023 on SPEC-022, with their verify suites.
   - `createWorkspace` takes `spec`, `originBase` and `checkout`.
   - Attempts are numbered `k = 1…N`, with `adapters[(k − 1) mod length]`, `1 ≤ maxParallel ≤ n`, `iteration_timeout_ms` per attempt, iteration hooks once per iteration, and budgets checked before each batch and each auditor call.
   - Custom lens names cannot reuse built-in names. Lens verdicts are `pass | fail | unavailable | modified`. `auditor.timeout_ms` applies per lens. Lenses without a configured auditor are a ConfigError.
   - The EARS keywords are corrected.
