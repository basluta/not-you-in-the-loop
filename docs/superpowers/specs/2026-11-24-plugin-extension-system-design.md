# nyitl — Plugin & External Configuration System Design

Date: 2026-11-24 · Status: draft for owner review, amended by the plan review (section 9) · Phase 1 of 3 (Plugins & Contracts → Rust Token-Efficiency Engine → Model-Agnostic System One Decision Engine)

Delivery: after the tag `v0.1.0-bootstrap`, through `nyitl run`, as the draft specs SPEC-007 (layered configuration), SPEC-008 (registry and ESM loader), SPEC-009 (binary protocol) and SPEC-010 (loop and runner integration). Section 9 overrides any earlier section it contradicts.

## 1. Intent

`nyitl` is a local, model-agnostic, light harness (`MANIFESTO.md`, Principle 10). As `nyitl` grows to support local System One decision models (e.g. `llama.cpp`, MLX, ONNX, or Jev), high-efficiency native internal programs (e.g. a future Rust `packages/engine` for `tree-sitter` AST slicing, BM25 retrieval, and log compression), and project-specific policies, the core must stay light (ESM `.mjs`, zero build step, `yaml` as its only runtime dependency) while opening explicit, tamper-proof extension points.

This design specifies **Phase 1: the Plugin & External Configuration System** in `packages/core`:

- **Two-tier explicit configuration** separating repo-owned contracts (`nyitl.config.mjs`, committed) from machine/user-specific overrides (`~/.config/nyitl/config.mjs`, `nyitl.local.mjs`, or `--config <path>`).
- **A typed `PluginRegistry`** with six closed, auditable extension points: `adapters`, `decisionProviders`, `gates`, `compressors`, `stallDetectors`, and `hooks`.
- **Hybrid plugin execution:** in-process ESM plugins (JS/npm/local `.mjs`) and external binary plugins communicating via a minimal **NDJSON over stdin/stdout** protocol (`oneshot` and persistent `worker` modes), enabling plugins in Rust, Go, Python, or any compiled language.
- **Strict security invariants:** external configuration and plugins can never weaken `scope`, `tamper`, `verify-side-effects`, or human verification.

### Goals

- Allow external custom configurations and plugins without modifying `packages/core`.
- Keep `packages/core` free of new runtime dependencies (Node ≥ 22 built-ins only).
- Define stable, versioned (`apiVersion: 1`) contracts that Phase 2 (Rust token-efficiency engine) and Phase 3 (System One decision providers + calibration/SPRT math) plug into cleanly.
- Guarantee safe degradation for optional plugins and compressors so a plugin crash never breaks the core loop.

### Non-goals (deferred to Phase 2 and Phase 3)

- Implementing the Rust native engine (`packages/engine`, `tree-sitter` AST slicing, BM25, static anti-cheating) — Phase 2.
- Implementing concrete System One decision providers (`local-llama`, `local-mlx`, `local-onnx`, `typesafe`) and mathematical calibration/SPRT modules — Phase 3.
- Plugin marketplaces, remote package downloading, or implicit auto-discovery from `node_modules`.
- OS-level sandboxing of plugin code (consistent with `MANIFESTO.md`: OS isolation stays with the user's container or host environment).

## 2. Approaches Considered

| # | Approach | Trade-off | Outcome |
|---|---|---|---|
| A | **`PluginRegistry` with explicit extension points + hybrid ESM/NDJSON binary protocol** | Preserves `nyitl`'s strict integrity gate ordering; one external plugin (e.g. a Rust binary) can provide multiple capabilities; easy to test and audit. | **Chosen** |
| B | Generic pipeline middleware (Vite/Express style) | Maximum flexibility, but a middleware could mutate `state`, hide violations, or bypass `verify-side-effects`; hard to map cleanly onto external binaries. | Rejected |
| C | Individual single-slot config callbacks (`logCompressor`, `decisionProvider`, etc.) without a registry | Minimal code, but poor ergonomics for multi-capability external plugins; no manifest, versioning, or capability negotiation. | Rejected |

## 3. Layered External Configuration & Security Model

### 3.1 Configuration layers and load order

`loadConfig(repoRoot, { configPath })` loads and merges up to **three explicit layers**, from lowest to highest precedence:

1. **User global config (optional):** `$XDG_CONFIG_HOME/nyitl/config.mjs` (falling back to `~/.config/nyitl/config.mjs`). Disabled when `NYITL_NO_USER_CONFIG=1` (always set in automated tests). Intended for machine-wide settings such as a local `llama.cpp`/MLX endpoint or the path to a locally installed `nyitl-engine` binary.
2. **Repository config (committed):** `<repoRoot>/nyitl.config.mjs`. Defines project contracts: `paths`, `verify`, `budget`, `goalBudget`, project `gates`, project `plugins`, and `tamper.watch`.
3. **Local / external override (optional):**
   - If CLI `--config <path>` is provided, load that file (resolved relative to `cwd`, persisted in `state.runOptions.configPath` so it survives `pause`/`resume`).
   - Otherwise, load `<repoRoot>/nyitl.local.mjs` if it exists (gitignored, recommended by `nyitl init`).

There is **no implicit auto-discovery** of plugins from `package.json` or `node_modules`. Every loaded file is explicit and recorded in `ResolvedConfig.sources` for auditability.

### 3.2 Merge semantics

Merging is field-aware so a user/local layer can never silently weaken repository integrity:

| Field(s) | Merge rule | Rationale |
|---|---|---|
| `builder`, `auditor`, `decision`, `commit.sign`, `verify.timeout_ms` | **Replace** (higher precedence wins) | Machine-specific model/provider choice |
| `verify.test`, `verify.typecheck` | **Repo wins over user**; local `--config`/`nyitl.local.mjs` may override | Repo defines verification commands; local may adapt for host |
| `paths.specs`, `paths.constitution` | **Repo only** (ignored with warning if set in user config; error if overridden inconsistently) | Contract paths belong to the repository |
| `tamper.watch`, `context.files` | **Additive union** (deduplicated) | Local config can never un-watch a repo-protected path |
| `commit.trailers` | **Shallow object merge** (repo overrides user; local overrides repo per key) | Allows local/project trailers |
| `budget`, `goalBudget` | **Shallow merge per key** (`repo` overrides `user`; `local` overrides `repo`; CLI flags still win) | Keeps existing precedence rules |
| `gates`, `plugins` | **Ordered concatenation** `[user, repo, local]` | All declared gates/plugins run; duplicate names raise `ConfigError` |
| `hooks` | **Chained execution** `[user, repo, local]` per hook name | Multiple observers can coexist; each runs fail-safe |

### 3.3 Tamper and scope protection

- If `nyitl.local.mjs` exists inside `repoRoot`, it is automatically added to **`globalDeny`** and **`tamper.watch`**.
- If `--config <path>` resolves to a file inside `repoRoot`, that repo-relative path is automatically added to **`globalDeny`** and **`tamper.watch`**.
- Every repo-relative path referenced by a plugin declaration (local `.mjs` module or local binary inside `repoRoot`) is automatically added to **`globalDeny`** and **`tamper.watch`**.
- Plugins never receive mutable access to `state.json`, the `Store`, `globalDeny`, or git mutation helpers. They receive frozen/read-only context snapshots and serializable payloads.

## 4. Plugin Contract & Extension Points

### 4.1 Declaring plugins in config

The top-level `plugins` array accepts three entry shapes:

1. **Inline ESM plugin object:**
   ```js
   {
     name: 'my-policy',
     version: '1.0.0',
     apiVersion: 1,
     optional: false,
     setup(registry, options) { /* ... */ },
   }
   ```
2. **ESM module specifier** (npm package or repo-relative `.mjs` path):
   ```js
   './tools/nyitl-policy.mjs'
   // or with options:
   { module: './tools/nyitl-policy.mjs', options: { strict: true }, optional: false }
   ```
   The module must default-export a plugin object (or factory function returning one) matching shape (1).
3. **External binary plugin descriptor:**
   ```js
   {
     binary: 'nyitl-engine',        // executable on PATH or repo-relative path
     args: ['serve'],               // optional argv array (no shell)
     mode: 'worker',                // 'worker' | 'oneshot' (default: 'oneshot')
     timeout_ms: 30000,             // default: 30000
     optional: true,                // if missing or handshake fails: warn + skip
     options: { maxLogBytes: 4096 },
   }
   ```

### 4.2 `PluginRegistry` and the six extension points

`setup(registry, options)` registers capabilities against a typed `PluginRegistry`. Duplicate names within the same capability namespace raise `ConfigError`. Built-in names (`claude`, `codex`, `agy`, `command` for adapters; `scope`, `builder`, `db`, `test`, `verify-side-effects`, `auditor` for gates) cannot be overridden.

1. **`registerAdapter(name, factory)`**
   - Signature: `factory(options) => Adapter` (existing `Adapter` contract in `packages/core/src/types.mjs`).
   - Allows plugging custom Builder or Auditor CLIs.

2. **`registerDecisionProvider(name, provider)`**
   - Model-agnostic System One contract:
     ```ts
     type Question =
       | { id: string; type: 'noul'; instructions: string; criteria?: unknown }
       | { id: string; type: 'choice'; instructions: string; options: string[]; criteria?: unknown }
       | { id: string; type: 'score'; instructions: string; levels: string[]; criteria?: unknown };

     type Answer =
       | { type: 'noul'; probability: number }
       | { type: 'choice'; value: string; distribution: Record<string, number>; confidence: number }
       | { type: 'score'; value: number; distribution: Record<string, number>; confidence: number };

     interface DecisionProvider {
       name: string;
       evaluate(input: {
         state: unknown;
         questions: Question[];
         signal: AbortSignal;
         timeoutMs: number;
       }): Promise<{
         answers: Record<string, Answer>;
         usage: Usage | null;
         latencyMs: number;
       }>;
     }
     ```
   - Selected via top-level config `decision: { provider: '<name>', timeout_ms?: number, options?: Record<string, any> }`.

3. **`registerGate(gate)`**
   - Extends the existing `Gate` contract with:
     - `phase?: 'post-test' | 'pre-auditor'` (default: `'post-test'`).
     - Optional `meta?: Record<string, unknown>` on `GateResult`, persisted in the receipt and visible to subsequent gates (e.g. a `pre-auditor` static screen or System One pre-screen passing structured risk/coverage scores to the Auditor).
   - Security invariant: plugins can **never** register a gate before `scope`, `tamper`, or `verify-side-effects`.

4. **`registerCompressor(compressor)`**
   - Contract:
     ```ts
     interface Compressor {
       name: string;
       compressLog?(input: {
         gateName: string;
         rawOutput: string;
         maxBytes: number;
         signal: AbortSignal;
       }): Promise<{ output: string; stats?: { rawBytes: number; outBytes: number } }>;
       sliceDiff?(input: {
         fullDiff: string;
         requirements: Requirement[];
         changedFiles: ChangedFile[];
         maxBytes?: number;
         signal: AbortSignal;
       }): Promise<{ diff: string; byRequirement?: Record<string, string>; stats?: { rawBytes: number; outBytes: number } }>;
     }
     ```
   - At most one active `compressLog` and one active `sliceDiff` are selected (by config `compressors: { log?: '<name>', diff?: '<name>' }` or the last registered compressor providing that method).

5. **`registerStallDetector(detector)`**
   - Contract:
     ```ts
     interface StallDetector {
       name: string;
       assess(input: {
         specId: string;
         round: number;
         recentReceipts: Receipt[];
         currentReceipt: Receipt;
         signal: AbortSignal;
       }): Promise<{ stalled: boolean; score?: number; reason: string }>;
     }
     ```
   - Additive safety: a plugin stall detector can trip the `stall` breaker **earlier** (e.g. oscillation/SPRT), but can never disable the deterministic `stall_limit` in `goal-runner.mjs`.

6. **`registerHook(name, fn)`**
   - Registers an observer on any of the existing `HOOK_NAMES` (`beforeIteration`, `afterGates`, `onBreaker`, `onSpecBuilt`, `onSpecVerified`).

## 5. Binary Plugin Protocol (NDJSON over stdin/stdout)

Designed to be trivial to implement in Rust (`serde_json`), Go, Python, or Node without external RPC dependencies.

### 5.1 Framing

- One UTF-8 JSON object per line (`\n`-delimited) on `stdin` (requests) and `stdout` (responses).
- `stderr` is never parsed as protocol; it is buffered (tail-capped) for diagnostic warnings.
- Child processes are spawned with `detached: true`, `GIT_TERMINAL_PROMPT=0`, and no shell (`argv` array). On timeout or `AbortSignal`, `nyitl` sends `SIGTERM` to the process group (`-pid`), followed by `SIGKILL` after 5 s (reusing `packages/core/src/process.mjs`).

### 5.2 Messages

**Request:**
```json
{"id":1,"method":"handshake","params":{"apiVersion":1,"options":{}}}
```

**Success response:**
```json
{"id":1,"ok":true,"result":{"name":"nyitl-engine","version":"0.1.0","apiVersion":1,"capabilities":["compressor.compressLog","compressor.sliceDiff","gate.run:static-screen:pre-auditor","decision.evaluate:local-onnx"]}}
```

**Error response:**
```json
{"id":1,"ok":false,"error":{"code":"TIMEOUT","message":"inference exceeded 30000ms"}}
```

### 5.3 Capability strings and method mapping

| Capability declared in `handshake` | Protocol `method` | Registered extension |
|---|---|---|
| `compressor.compressLog` | `compressor.compressLog` | `Compressor.compressLog` |
| `compressor.sliceDiff` | `compressor.sliceDiff` | `Compressor.sliceDiff` |
| `gate.run:<name>[:post-test\|pre-auditor]` | `gate.run` (with `params.gate`) | `Gate` |
| `decision.evaluate:<providerName>` | `decision.evaluate` (with `params.provider`) | `DecisionProvider` |
| `stall.assess` | `stall.assess` | `StallDetector` |

### 5.4 Lifecycle modes

- **`oneshot`:** Each method call spawns the binary, writes `handshake` (or validates cached manifest on first run) + method request, reads the response line, and terminates the process.
- **`worker`:** Spawned once at `loadPlugins()` during `runGoal`/`resumeGoal`. `handshake` runs once; subsequent requests reuse the warm process over stdin/stdout (serialized via a single in-flight queue per worker). On `dispose()`, `nyitl` sends `{"id":N,"method":"shutdown","params":{}}`, closes `stdin`, and kills the process group if it does not exit within 2 s. If a worker exits unexpectedly mid-run, `nyitl` records a warning and attempts **one** automatic restart before falling back / failing according to §6.2.

## 6. Integration into `goal-runner` & `loop-engine`

### 6.1 Execution flow

1. **Startup (`goal-runner.mjs`):**
   - `loadConfig(repo, { configPath })` loads and merges `user → repo → local/--config`.
   - `loadPlugins(config, { repoRoot, signal })` loads ESM plugins, runs binary handshakes, and returns `{ registry, warnings, dispose }`.
   - `dispose()` is guaranteed to run in the `finally` block of `runGoal` and `resumeGoal`.
   - In `--dry-run`, `loadPlugins` validates all manifests/capabilities and immediately calls `dispose()`.
2. **Gate order (`loop-engine.mjs`):**
   ```text
   scope → builder → db → test → verify-side-effects → [post-test gates] → verify-side-effects → [pre-auditor gates] → verify-side-effects → auditor
   ```
   Running `verify-side-effects` after `pre-auditor` gates preserves the core invariant that the Auditor only ever runs on a tree that has passed every integrity check, even if a plugin gate has side effects.
   - `GateCtx` gains two optional read-only helpers:
     - `ctx.slicedDiff(opts?)` → calls the active `sliceDiff` compressor, falling back to `ctx.fullDiff()` with a warning on failure.
     - `ctx.decision` → the configured `DecisionProvider` (or `null` if none configured), wrapped so its `usage` is automatically accumulated into the iteration and goal budgets.
   - `ReceiptGate` gains optional `meta?: Record<string, unknown>` for structured gate output (e.g. per-requirement scores from a `pre-auditor` gate).
   - Failed gate outputs pass through the active `compressLog` compressor before truncation (`tail(8192)` fallback on error or if no compressor is registered).
3. **Stall check (`goal-runner.mjs`):**
   - After `updateStall(specState, ...)` runs the deterministic check, if a `stallDetector` is registered and the deterministic breaker did not already trip, `nyitl` invokes `stallDetector.assess(...)`. If `stalled === true`, the `stall` breaker trips with the detector's `reason`.

### 6.2 Error handling & safe degradation

| Failure | Behavior |
|---|---|
| Required plugin missing, invalid `apiVersion`, or duplicate name | `ConfigError` (exit 1) before any git mutation or builder run |
| `optional: true` plugin missing or handshake failed | Warning logged and recorded; capability skipped with deterministic fallback |
| `compressor` throws, times out, or returns invalid output | Warning in receipt; fallback to deterministic `tail(8192)` or `fullDiff()` |
| `hook` throws | Warning in receipt; verdict unchanged (existing behavior) |
| `stallDetector` throws or times out | Warning in receipt; deterministic `stall_limit` continues normally |
| `gate` throws or times out | Gate returns `status: 'fail'` (existing `runGate` behavior) |
| `worker` binary crashes mid-run | Kill process group, record warning, attempt 1 restart; if restart fails, apply the capability rule above |

## 7. File Map (`packages/core`)

New and modified modules in `packages/core/src/`:

- `plugins/registry.mjs` *(new)* — `PluginRegistry`, manifest validation, duplicate/reserved name checks.
- `plugins/binary-client.mjs` *(new)* — NDJSON stdin/stdout client for `oneshot` and `worker` modes, timeout/abort handling, single restart, clean shutdown.
- `plugins/loader.mjs` *(new)* — `loadPlugins(config, { repoRoot, signal })` resolving inline ESM, module specifiers, and binary plugins; builds `PluginRuntime` with `dispose()`.
- `config.mjs` *(modified)* — multi-layer loading (`user → repo → local/--config`), field-aware merge, `plugins`, `decision`, and `compressors` validation, automatic `globalDeny` + `tamper.watch` registration of local config and repo-local plugin paths.
- `types.mjs` *(modified)* — JSDoc typedefs for plugins, `DecisionProvider`, `Compressor`, `StallDetector`, `PluginRuntime`, `GateCtx.slicedDiff`, `GateCtx.decision`, `ReceiptGate.meta`, `RunOptions.configPath`.
- `loop-engine.mjs` *(modified)* — `compressLog` hook-in with `tail()` fallback, `ctx.slicedDiff`, `ctx.decision` with usage accounting, `pre-auditor` gate phase.
- `goal-runner.mjs` *(modified)* — `loadPlugins` + `dispose` lifecycle, `registry.adapters` lookup, `stallDetector` integration, `--config` persistence in `runOptions`.
- `packages/cli/bin/nyitl.mjs` *(modified)* — `--config <path>` CLI flag on `run`.

## 8. Testing Strategy

All tests use `node:test`, temporary git repos, and fake builders/plugins (zero real LLMs, `NYITL_NO_USER_CONFIG=1` by default unless explicitly testing the user config layer):

1. **Config layering & security:**
   - Precedence across `user`, `repo`, `local`, and `--config`; additive union of `tamper.watch` and `context.files`; `paths` immutability from user config.
   - Builder attempting to edit `nyitl.local.mjs` or a repo-local plugin `.mjs`/binary triggers `scope` fail / `tamper breaker`.
2. **ESM plugins & `PluginRegistry`:**
   - Inline and file-based `.mjs` plugins registering all 6 extension points.
   - Rejection of `apiVersion !== 1`, duplicate names, and attempts to override built-in adapters or core integrity gates.
3. **Binary NDJSON protocol:**
   - Fixture script (`node fake-binary-plugin.mjs`) exercising both `oneshot` and `worker` modes: handshake, `compressLog`, `sliceDiff`, `gate.run`, `decision.evaluate`, `stall.assess`.
   - Worker reuse across multiple iterations, crash + single restart, timeout + process-group kill, invalid JSON / stderr noise, and `optional: true` on a missing binary.
4. **Loop integration:**
   - `compressLog` active on failed test gate + fallback to `tail()` when the compressor throws.
   - `pre-auditor` gate fast-fail skipping the Auditor, and passing `meta` when green.
   - `ctx.decision` usage added to iteration and goal budgets.
   - Custom `stallDetector` tripping `stall` early while deterministic `stall_limit` remains enforced if the detector throws.
   - `run --dry-run` validating plugins and cleanly shutting down workers.

## 9. Amendments from the plan review

These amendments come from the review of the first implementation plan. They override any earlier section they contradict.

1. **Delivery.** Hand-writing this system during the bootstrap would collide with bootstrap tasks 18–24, which change the same modules, and would skip `nyitl`'s own loop. It is delivered after the tag `v0.1.0-bootstrap` as four `draft` specs run by `nyitl run`: SPEC-007 → SPEC-008 → SPEC-009 → SPEC-010. The owner declares each spec's human verification objective, writes its locked acceptance tests and promotes it to `ready`. The plan `docs/superpowers/plans/2026-11-24-plugin-extension-system.md` is superseded.
2. **Hermetic core configuration.** `loadConfig` reads the user layer only from an explicit `opts.userConfigPath`. The core never derives a path from the home directory. The CLI resolves the default user path and honours `NYITL_NO_USER_CONFIG=1`. Automated tests that do not pass the option are therefore unaffected by the developer's machine.
3. **Configuration outside the repository.** Configuration files and plugin paths outside the repository are fingerprinted by absolute path in every tamper snapshot. A change trips the `tamper` breaker. Inside the repository, `nyitl.local.mjs` is gitignored, so the Scope gate never sees it; `tamper.watch` protects it, and a change trips the `tamper` breaker.
4. **Isolated hook chains.** Hooks of the same name from several layers run in order. Each function's exception is caught on its own and reported, and the remaining functions still run.
5. **No bare package specifiers in v1.** Module plugins are inline objects or paths relative to the repository root or absolute. A dynamic `import()` from `packages/core` would resolve bare specifiers against `nyitl`'s own `node_modules`, not the project's. npm package plugins are deferred.
6. **Serialized gate context.** Binary gates, decision providers and stall detectors receive `serializeGateCtx(ctx)`: the spec id, path, text and requirements, the changed files, `baseSha`, `round`, `reopenFeedback`, the constitution and the full diff. The payload carries no function and no signal.
7. **Worker lifecycle.** A binary plugin must exit when its stdin closes, so a crashed runner leaves no orphan workers. If a worker exits during a call, that call fails and is not retried, because `gate.run` may have side effects. The worker restarts once for the next call. Process-group termination reuses the routine in `process.mjs`, exported with a grace period callers can set.
8. **Compression never changes stall detection.** `failureSignature` is computed from the raw gate output. A log compressor changes only `outputTail`, and therefore what the builder reads in the next prompt.
9. **Receipt history for stall detectors.** The store gains `machineReceipts(spec, round, limit)`, which returns the newest non-paused machine receipts of the round, newest first.
10. **Persisted `--config`.** `state.runOptions.configPath` stores the path relative to the repository when the file is inside it, and absolute otherwise. A missing field in an existing `state.json` reads as `null`.
11. **Review of SPEC-007's locked tests (2026-12-01).** The review pinned what the configuration layers do at the edges. Paths set in the user or local layer are ignored with a warning, never an error. `null` means "not set here" for a top-level key (except `gates` and `plugins`) and the two path options, and a `null` `goalBudget` value never replaces a lower layer's value (it stays `null` when no layer sets the key, as SPEC-000 pins), so a local file can never silently disable the repository's auditor or lift a goal cap; the leaf validations SPEC-000 pins stay. `nyitl.local.mjs` is a protected path, and the user configuration path is fingerprinted, even when the file does not exist: creating one during a run trips the `tamper` breaker, instead of loading the builder's configuration on the next run. A protected path joins `tamper.watch` and the global deny only when it exists, so the exact lists SPEC-000 pins for a repository without layers (`config.test.mjs`, `init.test.mjs`) stay valid; the snapshot keeps its fingerprint groups for a configuration built by `resolveConfig` alone (`tamper.test.mjs`). `verify.test` and `verify.typecheck` are replaced each on its own, `compressors` merges per key, and a combined hook rejects with every failure's message, which is what the loop engine reports. A missing explicit `--config` is an error; relative paths resolve against the repository root. Bare package specifiers and `apiVersion` stay with SPEC-008 (REQ-008-06, REQ-008-08).
12. **SPEC-008's runtime contract (2026-12-01).** Before its locked tests, SPEC-008 pins what section 6.1 left loose. `loadPlugins` and `createPluginRegistry` are exported from the core index. The runtime exposes `adapters` (factories by name, `getAdapter`'s third argument), `gates.postTest` and `gates.preAuditor`, `compressors.log` and `compressors.diff` (or `null`), `decision` (or `null`), `stallDetectors`, `hooks` (functions per hook name), `warnings` and `dispose()`. An ESM plugin frees what it holds through a teardown: `setup` may return a function, which `dispose()` calls once, in reverse load order; a load that fails calls the teardowns already collected. This keeps the inline plugin shape SPEC-007 validates. A missing `apiVersion` reads as `1`. Module strings start with `./`, `../` or `/`; anything else is refused as a bare specifier. Built-in names are refused with the name in the error, a named compressor must exist and implement its method, and a plugin that is not `{ name, setup }` or registers an unknown hook is a ConfigError. The review of the locked tests added: the runtime holds only what plugins registered (never `config.gates` or `config.hooks`), all five hook names are present, `setup` receives `{}` without options, `decision` stays `null` when not configured, gate names share one namespace across phases, `optional: true` only turns a missing file or a failed import into a warning, a failing `setup` or factory becomes a ConfigError naming the plugin, and teardowns are awaited, past failures, once even under concurrent `dispose()` calls.
13. **SPEC-009's protocol contract (2026-12-01).** Before its locked tests, SPEC-009 pins what section 5 left open. Only binary gates receive `serializeGateCtx(ctx)`, which resolves to `{ spec: { id, path, text, requirements }, changedFiles, baseSha, round, reopenFeedback, constitution, diff }`: a decision provider sends `{ provider, state, questions, timeoutMs }` and a stall detector its input, both already plain data (this narrows amendment 6). Compressor and stall-detector extensions take the handshake's `name`; inputs travel without their signal. Both modes handshake at load time to learn the capabilities, and a `oneshot` call repeats the handshake in its own process. Failures are `PluginProtocolError`s with `code` `TIMEOUT`, `ABORTED`, `EXITED`, `PROTOCOL` (a line that is not JSON or answers another id) or the plugin's own code; a terminated worker counts as exited, so it gets the single restart. An optional binary plugin that cannot start or fails its handshake is a warning; a wrong `apiVersion` or an unknown capability is always a ConfigError. `process.mjs` exports `terminateProcessGroup(pid, { graceMs })`, used by `runProcess` and the binary client; the dispose grace stays 2 seconds and the kill grace 5. The review of the locked tests added: `oneshot` is the default mode (as section 4.1 shows); a failure after loading (a `oneshot` call whose process cannot start, fails its handshake or exits, a failed worker restart) rejects that call with a PluginProtocolError and never raises a ConfigError mid-run; every worker exit or termination records a warning and counts toward the single restart; a malformed capability is a ConfigError naming it. Like `runProcess`, the binary client never leaves a plugin's process group behind: after a clean `dispose()`, an exit, a terminated call or the load-time `oneshot` handshake, whatever is left of the group is terminated.
14. **SPEC-010's loop contract (2026-12-02).** Before its locked tests, SPEC-010 pins what section 6 left loose and adds what the run needs to use the whole runtime. The configuration's `gates` run first among the post-test gates, then the plugins' post-test gates; every gate appears once in the receipt, in the canonical order, and one `verify-side-effects` entry holds the check that failed. A gate's `meta` is stored in its receipt entry and is visible to the gates after it as `ctx.gateMeta[<name>]`, so a pre-auditor screen can hand scores to the Auditor. The log compressor sees `{ gateName, rawOutput, maxBytes: 8192, signal }` for a failed gate with output; its `outputTail` is the last 8 KiB of what it returns. `ctx.slicedDiff(opts)` always resolves to `{ diff, byRequirement? }`: the full diff without a diff compressor (no warning) and, with a warning, when the compressor fails. `ctx.decision.evaluate({ state, questions })` supplies the signal and `timeoutMs` (`decision.timeout_ms`, default 30000), and its usage counts as one more participant in the iteration's usage. ESM extensions get no timeout of their own, like configuration gates; "times out" in section 6.2 is a binary plugin's `timeout_ms`, which rejects. Stall detectors are asked in registration order, after the budget checks, with the round's ten newest machine receipts, the current one first; a malformed answer counts as a failure. The run loads the plugins under the run lock, after reconciling an interrupted verdict and before any branch, manual checkpoint, status change or iteration, so a plugin that fails to load changes nothing but the lock; an unknown builder adapter is reported only after the plugins load, since a plugin may register it. Plugin hooks run after the configuration's hook of the same name, each failure recorded as a configuration hook's is; `nyitl verify` loads the plugins too, so `onSpecVerified` reaches them. `--config` resolves against the directory nyitl starts in, like `--goal`; `resume`, `status` and `verify` reload the stored path. A run without `--config` leaves `runOptions.configPath` out, which reads as `null` (amendment 10), because SPEC-000's locked suites compare `runOptions` whole. `XDG_CONFIG_HOME` counts only when absolute, as the XDG specification says. The test helpers set `NYITL_NO_USER_CONFIG=1`, so the developer's own user configuration never reaches the suites; tests of the user layer clear it in the child's environment. The review of the locked tests added: a configuration gate and a plugin gate never share a name, since the receipt lists each gate once; a dry run may report plugin warnings in its output or its log; a stall detector's answer needs a boolean `stalled` and a string `reason`, and may carry more (a `score`). `ctx.gateMeta` starts as `{}` in each iteration, so a gate can read it without guarding; `nyitl verify` loads the plugins once, when the session starts, so a broken plugin is reported before any prompt.
