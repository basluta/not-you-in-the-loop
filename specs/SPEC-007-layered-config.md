---
id: SPEC-007
title: Layered external configuration
kind: task
status: ready
depends_on: []
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/config.mjs"
    - "packages/core/src/types.mjs"
    - "packages/core/src/tamper.mjs"
    - "tests/specs/SPEC-007/**"
  deny: []
  locked:
    - "tests/specs/SPEC-007/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-007 — Layered external configuration

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 3 and 9 (amendment 11 for the review of the locked tests).

## Requirements

- **REQ-007-01** WHEN `loadConfig(repoRoot, opts)` is called, THE SYSTEM SHALL load at most three layers in this order of increasing precedence: the user layer at `opts.userConfigPath`, the repository layer at `<repoRoot>/nyitl.config.mjs`, and the local layer at `opts.configPath` or, when it is absent, `<repoRoot>/nyitl.local.mjs`, skipping a layer whose file does not exist except an explicit `opts.configPath` (REQ-007-14).
- **REQ-007-02** IF `opts.userConfigPath` is not provided, THEN THE SYSTEM SHALL NOT read any user-layer file outside the repository, while still loading an explicit `opts.configPath`.
- **REQ-007-03** THE SYSTEM SHALL replace `builder`, `auditor`, `decision`, `commit.sign`, `verify.test`, `verify.typecheck` and `verify.timeout_ms`, each on its own, with the value of the highest layer that sets it.
- **REQ-007-04** THE SYSTEM SHALL take `paths.specs` and `paths.constitution` only from the repository layer, and SHALL record a warning in `configWarnings` when the user or local layer sets them.
- **REQ-007-05** THE SYSTEM SHALL compute `tamper.watch` and `context.files` as the deduplicated union of every layer, so that no layer can remove an entry set by another layer.
- **REQ-007-06** THE SYSTEM SHALL concatenate the declared `gates` and `plugins` entries, unchanged, in the order user, repository, local, and SHALL raise a ConfigError naming the shared name when two gates, or two inline plugins, share a name, in one layer or across layers.
- **REQ-007-07** THE SYSTEM SHALL combine hooks of the same name into one hook that calls every layer's function with the hook's arguments, one after the other in the order user, repository, local, awaiting each, catching each function's exception separately without skipping the remaining functions, and finally rejecting with an error whose message holds the message of every function that failed.
- **REQ-007-08** THE SYSTEM SHALL merge `budget`, `goalBudget`, `commit.trailers` and `compressors` key by key, the higher layer winning per key.
- **REQ-007-09** THE SYSTEM SHALL validate the `plugins` entries (an inline object with `name`, `setup` and optional `version`, `apiVersion` and `optional`; a module path string; `{ module, options?, optional? }`; or `{ binary, args?, mode?, timeout_ms?, optional?, options? }` with `mode` either `worker` or `oneshot`), `decision` (`{ provider, timeout_ms?, options? }`, `null` by default) and `compressors` (`{ log?, diff? }` of names, `{}` by default) in every layer, and SHALL raise a ConfigError naming the offending field for an unknown key or an invalid shape.
- **REQ-007-10** THE SYSTEM SHALL list in `protectedPaths` the path `nyitl.local.mjs`, whether or not it exists, and the repository-relative path of `opts.configPath` and of every declared plugin path that resolves inside the repository, and SHALL add each of them that exists when the configuration loads to `tamper.watch` and to the list returned by `globalDeny`.
- **REQ-007-11** THE SYSTEM SHALL fingerprint in every tamper snapshot each protected path, whether or not it exists, and, by absolute path, `opts.userConfigPath` whether or not it exists and every loaded configuration file and declared plugin path outside the repository, so that creating or changing one during a run trips the `tamper` breaker.
- **REQ-007-12** THE SYSTEM SHALL list every loaded configuration file in `sources`, in load order.
- **REQ-007-13** THE SYSTEM SHALL treat a bare plugin binary name (one without a `/`) as a command on `PATH` and SHALL NOT add it to `protectedPaths`.
- **REQ-007-14** IF `opts.configPath` names a file that does not exist, THEN THE SYSTEM SHALL raise a ConfigError naming it.
- **REQ-007-15** THE SYSTEM SHALL treat as not set a top-level key other than `gates` and `plugins` whose value is `null` and a `null` `opts.userConfigPath` or `opts.configPath`, and SHALL never let a `null` value in `goalBudget` replace a value set by a lower layer, keeping it `null` when no lower layer sets that key.
- **REQ-007-16** THE SYSTEM SHALL resolve a relative `opts.configPath`, and a relative plugin module or binary path declared in any layer, against `repoRoot`.

## Human verification

**Objective:** On a throwaway repo I add a gitignored `nyitl.local.mjs` that replaces the builder with a different command, and I see `nyitl run` use that builder instead of the one in `nyitl.config.mjs`. Then I make that builder edit `nyitl.local.mjs`, and I see the run stop on the `tamper` breaker.
