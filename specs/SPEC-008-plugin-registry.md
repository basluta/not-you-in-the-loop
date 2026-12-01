---
id: SPEC-008
title: Plugin registry and ESM plugin loader
kind: task
status: ready
depends_on: ["SPEC-007"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/plugins/registry.mjs"
    - "packages/core/src/plugins/loader.mjs"
    - "packages/core/src/adapters/index.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/types.mjs"
    - "tests/specs/SPEC-008/**"
  deny: []
  locked:
    - "tests/specs/SPEC-008/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-008 — Plugin registry and ESM plugin loader

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 4 and 9 (amendment 12 for the locked tests).

## Requirements

- **REQ-008-01** THE SYSTEM SHALL export from `packages/core/src/index.mjs` `loadPlugins` and `createPluginRegistry()`, whose registry offers `registerAdapter(name, factory)`, `registerDecisionProvider(name, provider)`, `registerGate(gate)`, `registerCompressor(compressor)`, `registerStallDetector(detector)`, `registerHook(name, fn)` and `snapshot()`, the snapshot holding `adapters` and `decisionProviders` (by registered name), `gates`, `compressors` and `stallDetectors` (lists) and `hooks` (a list of functions per hook name), unchanged by later registrations.
- **REQ-008-02** IF a plugin registers a name already registered in the same capability, THEN THE SYSTEM SHALL raise a ConfigError naming that plugin and the capability, gates sharing one namespace whatever their phase.
- **REQ-008-03** IF a plugin registers the adapter name `claude`, `codex`, `agy` or `command`, or the gate name `scope`, `builder`, `db`, `test`, `verify-side-effects` or `auditor`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-008-04** IF a registered gate declares a `phase` other than `post-test` or `pre-auditor`, an empty or `null` one included, THEN THE SYSTEM SHALL raise a ConfigError; a gate without `phase` SHALL be treated as `post-test`.
- **REQ-008-05** WHEN `getAdapter(name, options, extraAdapters)` is called, THE SYSTEM SHALL resolve built-in adapters first and then the own properties of `extraAdapters`, which may be absent or `null`, passing `{}` when `options` is absent, and SHALL raise a ConfigError for any other name.
- **REQ-008-06** THE SYSTEM SHALL accept as plugin entries an inline plugin object, a module string, and `{ module, options?, optional? }`, where the module string starts with `./` or `../`, resolved against the repository root, or is absolute, inside the repository or outside it, and SHALL raise a ConfigError for any other module string, such as a bare package specifier.
- **REQ-008-07** WHEN a plugin module is loaded, THE SYSTEM SHALL import a fresh module instance, accept a default export that is a plugin object or a function returning one, and await its `setup(registry, options)`, `options` being the entry's options or `{}`.
- **REQ-008-08** IF a plugin declares an `apiVersion` other than `1`, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-008-09** IF a plugin marked `optional: true` cannot be loaded because its file is missing or its import fails, THEN THE SYSTEM SHALL record in the runtime's `warnings` a warning naming it and continue without it, and SHALL raise a ConfigError for a required plugin that cannot be loaded and for any other failure of an optional one.
- **REQ-008-10** WHEN `loadPlugins(config, { repoRoot, signal? })` returns, THE SYSTEM SHALL expose only what plugins registered, never `config.gates` or `config.hooks`: `adapters` (factories by name, accepted by `getAdapter` as its third argument), `gates.postTest` and `gates.preAuditor`, `compressors.log` and `compressors.diff` (a compressor or `null`), `decision` (the configured provider, or `null` when `config.decision` is not set, whatever is registered), `stallDetectors`, `hooks` (a list of functions for each of the five hook names, in registration order), `warnings` and `dispose()`.
- **REQ-008-11** IF `config.decision.provider` names a provider no plugin registered, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-008-12** THE SYSTEM SHALL select the compressor named in `config.compressors.log` and `config.compressors.diff`, or else the last registered compressor that implements the method, or else `null`, and SHALL raise a ConfigError when a named compressor is not registered or does not implement the method.
- **REQ-008-13** IF loading fails after some plugins were loaded, the decision and compressor checks included, THEN THE SYSTEM SHALL await the teardowns of the loaded plugins, in reverse load order, keep going when one throws, and then raise the original error.
- **REQ-008-14** THE SYSTEM SHALL treat a function returned by a plugin's `setup` as its teardown, ignoring any other returned value, and the runtime's `dispose()` SHALL await every teardown once, even when called again or concurrently, in reverse load order, keep going when one throws or rejects, and resolve.
- **REQ-008-15** IF a loaded plugin is not an object with a string `name` that is not blank and a `setup` function, or registers a hook other than `beforeIteration`, `afterGates`, `onBreaker`, `onSpecBuilt` and `onSpecVerified`, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-008-16** IF a plugin's factory or `setup` throws, THEN THE SYSTEM SHALL raise a ConfigError naming the plugin, with the thrown error as its cause.

## Human verification

**Objective:** On a throwaway repo I declare in `nyitl.config.mjs` a plugin module that registers an adapter `echo` and a gate `scope`, and I call `loadPlugins` from a short Node script: I see a ConfigError naming the built-in gate `scope`. Then I rename the gate to `lint` and add an `optional: true` plugin whose file is missing, and I see the runtime list the `echo` adapter, the `lint` gate under `postTest`, and one warning for the missing plugin.
