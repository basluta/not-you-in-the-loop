# Plugin & External Configuration System Implementation Plan

> **Superseded on 2026-11-24.** The review found that hand-writing this plan during the bootstrap would collide with bootstrap tasks 18–24 and skip `nyitl`'s own loop. The work is delivered after the tag `v0.1.0-bootstrap` as the draft specs SPEC-007, SPEC-008, SPEC-009 and SPEC-010 in `specs/`, run by `nyitl run`. See section 9 of the design. This file is kept for history only; do not execute it.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add two-tier external configuration (`user → repo → local/--config`) and a hybrid ESM + NDJSON binary plugin system (`PluginRegistry`, `PluginRuntime`, 6 extension points) to `packages/core` with full tamper protection and safe degradation.

**Architecture:** `config.mjs` loads and merges up to three explicit config layers with field-aware security semantics and auto-registers local config and repo-local plugin paths into `globalDeny` and `tamper.watch`. `packages/core/src/plugins/` introduces `registry.mjs` (typed 6-capability registry), `binary-client.mjs` (NDJSON stdin/stdout `oneshot` and `worker` runner), and `loader.mjs` (`loadPlugins` + `dispose`). `loop-engine.mjs` and `goal-runner.mjs` consume compressors (`compressLog`/`sliceDiff`), `pre-auditor` gates, `ctx.decision` (with usage accounting), custom adapters, and additive `stallDetectors` with deterministic fallbacks.

**Tech Stack:** Node.js ≥ 22, ESM `.mjs`, JSDoc types checked by `tsc --noEmit --checkJs --strict` (`npm run typecheck`), `node:test`, zero new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`

## Global Constraints

- Node ≥ 22, ESM `.mjs` only, JSDoc strict (`npm run typecheck` must pass after every task).
- `yaml` remains the **only** runtime dependency of `packages/core` (use Node built-ins only).
- Everything in the repository (code, JSDoc, tests, fixtures, commit messages) is in English.
- Conventional Commits (`<type>(<scope>): <description>`).
- Automated tests never call real LLMs; always set `NYITL_NO_USER_CONFIG=1` in tests unless explicitly testing the user global config layer.
- Core security invariants are non-negotiable: no plugin may run before `scope`, `tamper`, or `verify-side-effects`, override built-in adapters/core gates, disable deterministic `stall_limit`, or mutate `state.json`.

## Review Focus

1. **User config trying to alter `paths.specs`/`paths.constitution` or drop `tamper.watch` entries** — repo `paths` win (warning recorded), and `tamper.watch` is strictly additive union (pinned in Task 1).
2. **Binary plugin splitting a large NDJSON response across multiple `stdout` chunks while writing noise to `stderr`** — line buffer reassembles frames cleanly and ignores `stderr` in protocol parsing (pinned in Task 3).
3. **Binary `worker` crashing mid-run or hanging during `dispose()`** — process group (`-pid`) is killed, 1 automatic restart is attempted on mid-run crash, and `dispose()` resolves cleanly with no orphan process (pinned in Task 3).
4. **A `pre-auditor` plugin gate mutating a locked file** — `verify-side-effects` runs after `pre-auditor` gates, restores the locked file, and prevents the Auditor from running on a tampered tree (pinned in Task 5).
5. **Builder editing `nyitl.local.mjs` or a repo-local plugin `.mjs` file during `nyitl run`** — automatically caught by `globalDeny` and `tamper.watch` (`tamper` breaker / `scope` restore) (pinned in Task 6).

---

### Task 1: Layered External Configuration & Tamper-Safe Merging

**Files:**
- Modify: `packages/core/src/types.mjs`
- Modify: `packages/core/src/config.mjs`
- Test: `tests/specs/SPEC-000/config-layers.test.mjs`

**Interfaces:**
- Consumes: existing `resolveConfig`, `loadConfig`, `globalDeny`, `ConfigError` in `packages/core/src/config.mjs`.
- Produces:
  - New JSDoc typedefs in `packages/core/src/types.mjs`: `PluginEntry`, `EsmPlugin`, `BinaryPluginSpec`, `DecisionQuestion`, `DecisionAnswer`, `DecisionProvider`, `Compressor`, `StallDetector`, `PluginRuntime`, `DecisionConfig`, `CompressorsConfig`.
  - Updated `ResolvedConfig`: adds `plugins: PluginEntry[]`, `decision: DecisionConfig|null`, `compressors: CompressorsConfig`, `sources: string[]`, `configWarnings: string[]`, `protectedPaths: string[]` (repo-relative paths of local config and repo-local plugins).
  - Updated `RunOptions`: adds `configPath: string|null`.
  - Updated `loadConfig(repoRoot, opts?: { configPath?: string|null, userConfigPath?: string|null }): Promise<ResolvedConfig>`.
  - Updated `globalDeny({ config, goalPath, spec })`: includes `...config.protectedPaths`.
  - Updated `ResolvedConfig.tamper.watch`: automatically includes `...config.protectedPaths`.

- [ ] **Step 1: Write failing tests in `tests/specs/SPEC-000/config-layers.test.mjs`**

Tests to write:
1. `loadConfig merges user -> repo -> local with field-aware precedence`:
   - `user` sets `builder.adapter = 'codex'`, `tamper.watch = ['a']`, `context.files = ['A.md']`, `paths.specs = 'evil-specs'`, `hooks.beforeIteration = fn1`.
   - `repo` sets `tamper.watch = ['b']`, `context.files = ['B.md']`, `paths.specs = 'specs'`, `hooks.beforeIteration = fn2`.
   - `local` (`nyitl.local.mjs`) sets `builder.adapter = 'agy'`, `tamper.watch = ['c']`, `decision = { provider: 'local-llama' }`.
   - Assert: `builder.adapter === 'agy'`, `paths.specs === 'specs'` (and `configWarnings` mentions user `paths` ignored), `tamper.watch` contains `'a'`, `'b'`, `'c'`, `'nyitl.local.mjs'`, `context.files` contains `'A.md'`, `'B.md'`, `sources` lists all three files, chained `hooks.beforeIteration` calls both `fn1` and `fn2`.
2. `loadConfig with explicit configPath overrides nyitl.local.mjs and protects repo-internal paths`:
   - Pass `{ configPath: 'custom.nyitl.mjs' }` inside repo; assert `nyitl.local.mjs` is not loaded, `'custom.nyitl.mjs'` is in `protectedPaths`, `tamper.watch`, and `globalDeny(...)`.
3. `loadConfig protects repo-relative plugin module and binary paths`:
   - Repo config declares `plugins: [{ module: './tools/p.mjs' }, { binary: './bin/eng' }, { binary: 'nyitl-engine' }]`.
   - Assert `protectedPaths` contains `'tools/p.mjs'` and `'bin/eng'`, and does **not** contain bare PATH command `'nyitl-engine'`.
4. `loadConfig validates plugins, decision, and compressors shapes and rejects unknown keys or duplicate plugin names`.
5. `NYITL_NO_USER_CONFIG=1 skips user global config`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/config-layers.test.mjs`
Expected: FAIL (missing `plugins`/`decision`/`compressors` keys and multi-layer `loadConfig` signature).

- [ ] **Step 3: Add JSDoc typedefs in `packages/core/src/types.mjs`**

Add `PluginEntry`, `EsmPlugin`, `BinaryPluginSpec`, `DecisionQuestion`, `DecisionAnswer`, `DecisionProvider`, `Compressor`, `StallDetector`, `PluginRuntime`, `DecisionConfig`, `CompressorsConfig`. Extend `Gate` (`phase?: 'post-test'|'pre-auditor'`), `GateResult` (`meta?: Record<string, unknown>`), `ReceiptGate` (`meta?: Record<string, unknown>`), `GateCtx` (`slicedDiff?: (opts?: { maxBytes?: number }) => Promise<{ diff: string, byRequirement?: Record<string, string> }>`, `decision?: DecisionProvider|null`), `RunOptions` (`configPath?: string|null`), and `ResolvedConfig` (`plugins`, `decision`, `compressors`, `sources`, `configWarnings`, `protectedPaths`).

- [ ] **Step 4: Implement multi-layer loading and validation in `packages/core/src/config.mjs`**

Update `TOP_LEVEL_KEYS` to include `'plugins'`, `'decision'`, `'compressors'`. Implement `resolveConfig(raw)` validation for the new sections, `mergeConfigs(layers, { repoRoot, localPaths })` with the exact merge rules in Spec §3.2, `loadConfig(repoRoot, opts)` resolving `user` (`$XDG_CONFIG_HOME/nyitl/config.mjs` or `~/.config/nyitl/config.mjs`, skipped when `process.env.NYITL_NO_USER_CONFIG === '1'`), `repo` (`nyitl.config.mjs`), and `local` (`opts.configPath` or `nyitl.local.mjs`). Auto-add repo-relative local config and plugin paths to `protectedPaths`, `tamper.watch`, and `globalDeny`.

- [ ] **Step 5: Run tests and typecheck**

Run: `node --test tests/specs/SPEC-000/config-layers.test.mjs tests/specs/SPEC-000/config.test.mjs && npm run typecheck`
Expected: PASS and 0 typecheck errors.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/types.mjs packages/core/src/config.mjs tests/specs/SPEC-000/config-layers.test.mjs
git commit -m "feat(core): add layered external config and plugin tamper protection"
```

---

### Task 2: `PluginRegistry` & Capability Validation

**Files:**
- Create: `packages/core/src/plugins/registry.mjs`
- Modify: `packages/core/src/adapters/index.mjs`
- Test: `tests/specs/SPEC-000/plugin-registry.test.mjs`

**Interfaces:**
- Consumes: `ConfigError` from `../config.mjs`; `Adapter`, `DecisionProvider`, `Gate`, `Compressor`, `StallDetector` from `../types.mjs`.
- Produces:
  - `createPluginRegistry()` returning `{ registerAdapter, registerDecisionProvider, registerGate, registerCompressor, registerStallDetector, registerHook, snapshot() }`.
  - `RESERVED_ADAPTERS` (`['claude', 'codex', 'agy', 'command']`) and `RESERVED_GATES` (`['scope', 'builder', 'db', 'test', 'verify-side-effects', 'auditor']`).
  - Updated `getAdapter(name, options, extraAdapters?: Map<string, (opts: Record<string, any>) => Adapter>): Adapter` in `packages/core/src/adapters/index.mjs`.

- [ ] **Step 1: Write failing tests in `tests/specs/SPEC-000/plugin-registry.test.mjs`**

Tests to write:
1. Registers all 6 extension points (`adapter`, `decisionProvider`, `gate` with `post-test` and `pre-auditor`, `compressor`, `stallDetector`, `hook`) and exposes them via `snapshot()`.
2. Rejects duplicate names within `adapters`, `decisionProviders`, `gates`, `compressors`, `stallDetectors` with `ConfigError`.
3. Rejects attempts to register reserved adapter names (`claude`, `codex`, `agy`, `command`) or reserved gate names (`scope`, `builder`, `db`, `test`, `verify-side-effects`, `auditor`) with `ConfigError`.
4. Rejects invalid `gate.phase` (anything other than `'post-test'` or `'pre-auditor'`).
5. `getAdapter('custom-cli', opts, registry.snapshot().adapters)` resolves plugin adapter while built-ins remain unchanged.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/plugin-registry.test.mjs`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `packages/core/src/plugins/registry.mjs` and update `packages/core/src/adapters/index.mjs`**

Implement `createPluginRegistry()` validating non-empty names, function types, reserved names, duplicate names, and `phase` values. Update `getAdapter(name, options, extraAdapters)` to check built-in `ADAPTERS` first, then `extraAdapters?.get(name)`.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/specs/SPEC-000/plugin-registry.test.mjs tests/specs/SPEC-000/adapters.test.mjs && npm run typecheck`
Expected: PASS and 0 typecheck errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/plugins/registry.mjs packages/core/src/adapters/index.mjs tests/specs/SPEC-000/plugin-registry.test.mjs
git commit -m "feat(core): add typed PluginRegistry and custom adapter lookup"
```

---

### Task 3: Binary Plugin NDJSON Client (`oneshot` & `worker`)

**Files:**
- Create: `packages/core/src/plugins/binary-client.mjs`
- Create: `tests/helpers/fake-binary-plugin.mjs`
- Test: `tests/specs/SPEC-000/plugin-binary.test.mjs`

**Interfaces:**
- Consumes: `ConfigError` from `../config.mjs`, `BinaryPluginSpec` from `../types.mjs`.
- Produces:
  - `PluginProtocolError` (with `code: string`).
  - `createBinaryPluginClient(spec: BinaryPluginSpec, { cwd: string, signal?: AbortSignal }): Promise<{ manifest: { name: string, version: string, apiVersion: number, capabilities: string[] }, call(method: string, params: Record<string, unknown>, opts?: { timeoutMs?: number, signal?: AbortSignal }): Promise<any>, dispose(): Promise<void>, stderrTail(): string }>`.

- [ ] **Step 1: Write `tests/helpers/fake-binary-plugin.mjs` and failing tests in `tests/specs/SPEC-000/plugin-binary.test.mjs`**

`fake-binary-plugin.mjs`: a small Node script reading NDJSON lines from `stdin` and replying on `stdout`, controllable via env/args (`FAKE_MODE=chunked|crash-once|hang|bad-version|stderr-noise`) so tests exercise every protocol edge case cleanly.

Tests to write:
1. `oneshot mode completes handshake and method call, then exits cleanly`.
2. `worker mode keeps PID alive across multiple sequential calls and exits cleanly on dispose()`.
3. `handles chunked multi-buffer NDJSON stdout responses and ignores stderr noise` *(Review Focus #2)*.
4. `worker crashes mid-run -> kills process group, restarts once, and succeeds on retry; second crash rejects` *(Review Focus #3)*.
5. `call timeout kills process group and rejects with PluginProtocolError(TIMEOUT); dispose() on hanging worker kills group and resolves` *(Review Focus #3)*.
6. `rejects handshake with apiVersion !== 1`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/plugin-binary.test.mjs`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `packages/core/src/plugins/binary-client.mjs`**

Spawn with `detached: true`, `GIT_TERMINAL_PROMPT: '0'`, no shell (`spawn(binary, args)`). Implement NDJSON line accumulator on `stdout`, bounded tail buffer on `stderr`, monotonic request `id`, serialized request queue for `worker` mode, per-call `timeoutMs` + `AbortSignal` killing process group (`-pid`, `SIGTERM` → `SIGKILL` after 5 s; 2 s grace on `shutdown` in `dispose()`), and 1 automatic restart when a `worker` exits unexpectedly.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/specs/SPEC-000/plugin-binary.test.mjs && npm run typecheck`
Expected: PASS and 0 typecheck errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/plugins/binary-client.mjs tests/helpers/fake-binary-plugin.mjs tests/specs/SPEC-000/plugin-binary.test.mjs
git commit -m "feat(core): add NDJSON binary plugin client for oneshot and worker modes"
```

---

### Task 4: Hybrid Plugin Loader & `PluginRuntime`

**Files:**
- Create: `packages/core/src/plugins/loader.mjs`
- Modify: `packages/core/src/index.mjs`
- Test: `tests/specs/SPEC-000/plugin-loader.test.mjs`

**Interfaces:**
- Consumes: `createPluginRegistry` (Task 2), `createBinaryPluginClient` (Task 3), `ResolvedConfig` (Task 1).
- Produces:
  - `loadPlugins(config: ResolvedConfig, { repoRoot: string, signal?: AbortSignal }): Promise<PluginRuntime>` where `PluginRuntime` has `{ registry, adapters, gates: { postTest: Gate[], preAuditor: Gate[] }, compressors: { log: Compressor|null, diff: Compressor|null }, decisionProvider: DecisionProvider|null, stallDetectors: StallDetector[], hooks: ConfigHooks, warnings: string[], dispose(): Promise<void> }`.
  - Exports `createPluginRegistry`, `createBinaryPluginClient`, `PluginProtocolError`, `loadPlugins` from `packages/core/src/index.mjs`.

- [ ] **Step 1: Write failing tests in `tests/specs/SPEC-000/plugin-loader.test.mjs`**

Tests to write:
1. Loads inline ESM plugin + file-based `.mjs` plugin + binary plugin (`fake-binary-plugin.mjs`) together and maps all declared capabilities (`compressor.compressLog`, `compressor.sliceDiff`, `gate.run:<name>:pre-auditor`, `decision.evaluate:<provider>`, `stall.assess`).
2. `optional: true` on missing binary or missing `.mjs` module records a warning in `runtime.warnings` and does not throw.
3. Required plugin (`optional: false`) missing or returning `apiVersion !== 1` throws `ConfigError` and disposes already-started workers.
4. Resolves active `decisionProvider` from `config.decision.provider` (throws `ConfigError` if configured provider is not registered) and active `compressors.log` / `compressors.diff` from `config.compressors` (or last registered).
5. `runtime.dispose()` shuts down all binary workers cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/plugin-loader.test.mjs`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `packages/core/src/plugins/loader.mjs` and export from `packages/core/src/index.mjs`**

Load entries in order, import `.mjs` modules with cache-busting query string (matching `config.mjs`), parse binary capability strings per Spec §5.3, wrap binary calls into the typed `Compressor`, `Gate`, `DecisionProvider`, and `StallDetector` interfaces, and guarantee `dispose()` cleans up all clients even if a later plugin fails during `loadPlugins`.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/specs/SPEC-000/plugin-loader.test.mjs && npm run typecheck`
Expected: PASS and 0 typecheck errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/plugins/loader.mjs packages/core/src/index.mjs tests/specs/SPEC-000/plugin-loader.test.mjs
git commit -m "feat(core): add hybrid ESM and binary plugin loader"
```

---

### Task 5: `loop-engine` Integration (Compressors, `pre-auditor` Gates, `ctx.decision` Usage)

**Files:**
- Modify: `packages/core/src/loop-engine.mjs`
- Test: `tests/specs/SPEC-000/plugin-loop.test.mjs`

**Interfaces:**
- Consumes: `PluginRuntime` (Task 4), existing `runIteration` in `packages/core/src/loop-engine.mjs`.
- Produces:
  - Updated `runIteration(args)` accepting optional `plugins?: PluginRuntime` in `args`.
  - `GateCtx` populated with `slicedDiff(opts?)` and `decision` (wrapped to track `usage` into `iterationUsage`).
  - Gate pipeline: `scope → builder → db → test → verify-side-effects → [post-test gates] → verify-side-effects → [pre-auditor gates] → verify-side-effects → auditor`.
  - Receipt gate `outputTail` uses `plugins.compressors.log` on failed gates with `tail()` fallback + warning on error; `ReceiptGate.meta` persisted when present.

- [ ] **Step 1: Write failing tests in `tests/specs/SPEC-000/plugin-loop.test.mjs`**

Tests to write:
1. `compressLog` compresses failed test gate output in receipt; when `compressLog` throws, falls back to `tail(8192)` and records a warning.
2. `ctx.slicedDiff()` calls active `sliceDiff` compressor; falls back to `ctx.fullDiff()` with warning when it throws.
3. `pre-auditor` gate returning `fail` skips the Auditor (`auditor` status `'skip'`); returning `pass` with `meta` persists `meta` in the receipt and allows Auditor to run.
4. `pre-auditor` gate mutating a locked file is caught by `verify-side-effects`, restored, and skips the Auditor *(Review Focus #4)*.
5. `ctx.decision.evaluate(...)` called inside a `pre-auditor` gate has its `usage` summed into `result.usage.tokens` and `result.usage.costUsd`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/plugin-loop.test.mjs`
Expected: FAIL (new `plugins` argument and `pre-auditor` phase not wired yet).

- [ ] **Step 3: Update `packages/core/src/loop-engine.mjs`**

Wire `plugins` into `runIteration`:
- Merge `config.gates` with `plugins.gates.postTest` in step 6.6; add `plugins.gates.preAuditor` + `runSideEffectsGate` before step 6.7 (`auditor`).
- Wrap `plugins.decisionProvider` so every `evaluate()` call accumulates returned `usage` into `decisionUsages`, included in `iterationUsage`.
- Add `ctx.slicedDiff` with try/catch fallback to `ctx.fullDiff()`.
- Apply `plugins.compressors.log` to failed gate outputs before `tail()` with try/catch fallback and warning.
- Preserve `g.meta` on `ReceiptGate` when defined.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test tests/specs/SPEC-000/plugin-loop.test.mjs tests/specs/SPEC-000/loop-engine.test.mjs && npm run typecheck`
Expected: PASS and 0 typecheck errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/loop-engine.mjs tests/specs/SPEC-000/plugin-loop.test.mjs
git commit -m "feat(core): integrate plugin compressors, pre-auditor gates, and decision provider in loop-engine"
```

---

### Task 6: `goal-runner` Integration (Lifecycle, Custom Adapters, Stall Detectors, `configPath` Persistence & Tamper Protection)

**Files:**
- Modify: `packages/core/src/state-store.mjs`
- Modify: `packages/core/src/goal-runner.mjs`
- Test: `tests/specs/SPEC-000/plugin-goal-run.test.mjs`

**Interfaces:**
- Consumes: `loadConfig(repo, { configPath })` (Task 1), `loadPlugins` (Task 4), `getAdapter(..., extraAdapters)` (Task 2), `runIteration({ ..., plugins })` (Task 5).
- Produces:
  - Updated `loadProject(repo, cwd, goalPathOpt, configPathOpt?)`.
  - Updated `runGoal({ ..., configPath?: string|null })` persisting `configPath` in `state.runOptions` so `resumeGoal` reloads the same external config.
  - Full `PluginRuntime` lifecycle in `runGoal` and `resumeGoal` (`dispose()` in `finally`, `--dry-run` validates and disposes).
  - Additive `stallDetector` check after deterministic `updateStall`.

- [ ] **Step 1: Write failing tests in `tests/specs/SPEC-000/plugin-goal-run.test.mjs`**

Tests to write:
1. `runGoal` with custom adapter registered by a plugin runs and closes a spec; binary worker plugin is reused across iterations and cleanly disposed when `runGoal` returns.
2. `runGoal({ configPath })` persists `configPath` in `state.runOptions` across `pause` and `resumeGoal`.
3. `runGoal({ dryRun: true })` validates plugins and disposes workers without mutating git.
4. Custom `stallDetector` returning `{ stalled: true, reason: 'oscillation' }` trips `stall` breaker on iteration 2 (before `stall_limit: 3`), while a throwing `stallDetector` logs a warning and still trips on deterministic `stall_limit`.
5. Builder editing `nyitl.local.mjs` or a repo-local plugin `.mjs` file during `runGoal` triggers `tamper` breaker / `scope` restore *(Review Focus #5)*.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/specs/SPEC-000/plugin-goal-run.test.mjs`
Expected: FAIL (`configPath` and `loadPlugins` not wired in `goal-runner.mjs`).

- [ ] **Step 3: Update `packages/core/src/state-store.mjs` and `packages/core/src/goal-runner.mjs`**

Add `configPath: null` default in `newState` (`state-store.mjs`). In `goal-runner.mjs`:
- Thread `configPath` through `loadProject`, `runGoal`, `resumeGoal`, and `goalStatus`.
- Call `loadPlugins(config, { repoRoot: repo, signal: pause.signal })` before running specs (and in `--dry-run`), always calling `await plugins.dispose()` in `finally`.
- Pass `plugins.adapters` to `getAdapter(...)` and `plugins` to `runIteration(...)`.
- After `updateStall(...)` on a failing iteration, run `plugins.stallDetectors` (each wrapped in try/catch with warning) and trip `stall` breaker if any returns `stalled: true`.

- [ ] **Step 4: Run full test suite and typecheck**

Run: `npm test && npm run typecheck`
Expected: All existing SPEC-000 tests + all 6 new plugin test suites PASS, 0 typecheck errors.

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/state-store.mjs packages/core/src/goal-runner.mjs tests/specs/SPEC-000/plugin-goal-run.test.mjs
git commit -m "feat(core): wire plugin lifecycle, stall detectors, and external config into goal-runner"
```
