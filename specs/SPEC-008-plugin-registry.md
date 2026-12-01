---
id: SPEC-008
title: Plugin registry and ESM plugin loader
kind: task
status: draft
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

- **REQ-008-01** THE SYSTEM SHALL export from `packages/core/src/index.mjs` `loadPlugins` and `createPluginRegistry()`, whose registry offers `registerAdapter(name, factory)`, `registerDecisionProvider(name, provider)`, `registerGate(gate)`, `registerCompressor(compressor)`, `registerStallDetector(detector)`, `registerHook(name, fn)` and `snapshot()`, the snapshot holding `adapters` and `decisionProviders` (by name), `gates`, `compressors` and `stallDetectors` (lists) and `hooks` (a list of functions per hook name).
- **REQ-008-02** IF a plugin registers a name already registered in the same capability, THEN THE SYSTEM SHALL raise a ConfigError naming the plugin and the capability.
- **REQ-008-03** IF a plugin registers the adapter name `claude`, `codex`, `agy` or `command`, or the gate name `scope`, `builder`, `db`, `test`, `verify-side-effects` or `auditor`, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-008-04** IF a registered gate declares a `phase` other than `post-test` or `pre-auditor`, THEN THE SYSTEM SHALL raise a ConfigError; a gate without `phase` SHALL be treated as `post-test`.
- **REQ-008-05** WHEN `getAdapter(name, options, extraAdapters)` is called, THE SYSTEM SHALL resolve built-in adapters first and plugin adapters second.
- **REQ-008-06** THE SYSTEM SHALL accept as plugin entries an inline plugin object and a module path that starts with `./` or `../`, resolved against the repository root, or is absolute, and SHALL raise a ConfigError for any other module string, such as a bare package specifier.
- **REQ-008-07** WHEN a plugin module is loaded, THE SYSTEM SHALL import a fresh module instance, accept a default export that is a plugin object or a function returning one, and await its `setup(registry, options)`.
- **REQ-008-08** IF a plugin declares an `apiVersion` other than `1`, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-008-09** IF a plugin marked `optional: true` cannot be loaded because its file is missing or its import fails, THEN THE SYSTEM SHALL record in the runtime's `warnings` a warning naming it and continue without it.
- **REQ-008-10** WHEN `loadPlugins(config, { repoRoot, signal })` returns, THE SYSTEM SHALL expose `adapters` (factories by name, accepted by `getAdapter` as its third argument), `gates.postTest` and `gates.preAuditor`, `compressors.log` and `compressors.diff` (a compressor or `null`), `decision` (the configured provider or `null`), `stallDetectors`, `hooks` (a list of functions per hook name, in registration order), `warnings` and `dispose()`.
- **REQ-008-11** IF `config.decision.provider` names a provider no plugin registered, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-008-12** THE SYSTEM SHALL select the compressor named in `config.compressors.log` and `config.compressors.diff`, or else the last registered compressor that implements the method, or else `null`, and SHALL raise a ConfigError when a named compressor is not registered or does not implement the method.
- **REQ-008-13** IF loading fails after some plugins were loaded, THEN THE SYSTEM SHALL call the teardowns of the loaded plugins, in reverse load order, before raising the error.
- **REQ-008-14** THE SYSTEM SHALL treat a function returned by a plugin's `setup` as its teardown, and the runtime's `dispose()` SHALL call every teardown once, in reverse load order, keep calling the others when one throws, and resolve.
- **REQ-008-15** IF a loaded plugin is not an object with a string `name` and a `setup` function, or registers a hook other than `beforeIteration`, `afterGates`, `onBreaker`, `onSpecBuilt` and `onSpecVerified`, THEN THE SYSTEM SHALL raise a ConfigError.

## Human verification

**Objective:** TODO(human)
