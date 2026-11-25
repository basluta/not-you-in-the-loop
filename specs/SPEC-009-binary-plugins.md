---
id: SPEC-009
title: Binary plugin protocol over NDJSON
kind: task
status: draft
depends_on: ["SPEC-008"]
context_files: []
commit:
  type: feat
  scope: core
scope:
  allow:
    - "packages/core/src/plugins/binary-client.mjs"
    - "packages/core/src/plugins/serialize.mjs"
    - "packages/core/src/plugins/loader.mjs"
    - "packages/core/src/process.mjs"
    - "packages/core/src/index.mjs"
    - "packages/core/src/types.mjs"
    - "tests/specs/SPEC-009/**"
  deny: []
  locked:
    - "tests/specs/SPEC-009/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-009 — Binary plugin protocol over NDJSON

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 5 and 9.

## Requirements

- **REQ-009-01** THE SYSTEM SHALL spawn a binary plugin without a shell, in its own process group, with `GIT_TERMINAL_PROMPT=0`, in the repository root.
- **REQ-009-02** THE SYSTEM SHALL exchange one JSON object per line on the plugin's stdin and stdout, SHALL reassemble lines split across output chunks, and SHALL never parse stderr as protocol.
- **REQ-009-03** WHEN a binary plugin starts, THE SYSTEM SHALL send a `handshake` request with `apiVersion: 1` and the plugin's options, and SHALL raise a ConfigError if the reply's `apiVersion` is not `1`.
- **REQ-009-04** THE SYSTEM SHALL map the capabilities `compressor.compressLog`, `compressor.sliceDiff`, `gate.run:<name>[:<phase>]`, `decision.evaluate:<provider>` and `stall.assess` to the matching registry extensions.
- **REQ-009-05** WHILE a plugin runs in `worker` mode, THE SYSTEM SHALL reuse one process for every call of the run and SHALL send calls one at a time.
- **REQ-009-06** WHERE a plugin runs in `oneshot` mode, THE SYSTEM SHALL start one process per call and SHALL terminate its process group when the call ends.
- **REQ-009-07** IF a call exceeds its timeout or its signal aborts, THEN THE SYSTEM SHALL terminate the plugin's process group and reject the call with a PluginProtocolError whose code is `TIMEOUT` or `ABORTED`.
- **REQ-009-08** IF a worker exits during a call, THEN THE SYSTEM SHALL fail that call without retrying it, SHALL restart the worker once for the next call, and SHALL fail every later call if the restarted worker exits too.
- **REQ-009-09** WHEN `dispose()` is called, THE SYSTEM SHALL send `shutdown`, close the worker's stdin, and terminate its process group if it has not exited within 2 seconds.
- **REQ-009-10** THE SYSTEM SHALL document, in the protocol's JSDoc, that a binary plugin must exit when its stdin closes.
- **REQ-009-11** WHEN a binary gate, decision provider or stall detector is called, THE SYSTEM SHALL send a payload built by `serializeGateCtx`, containing the spec id, path, text and requirements, the changed files, `baseSha`, `round`, `reopenFeedback`, the constitution and the full diff, and no function or signal.
- **REQ-009-12** THE SYSTEM SHALL reuse one process-group termination routine exported by `packages/core/src/process.mjs`, with a grace period that callers can set.

## Human verification

**Objective:** TODO(human)
