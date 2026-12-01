---
id: SPEC-009
title: Binary plugin protocol over NDJSON
kind: task
status: ready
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

Design: `docs/superpowers/specs/2026-11-24-plugin-extension-system-design.md`, sections 5 and 9 (amendment 13 for the locked tests).

## Requirements

- **REQ-009-01** THE SYSTEM SHALL spawn a binary plugin without a shell, passing its `args` literally, in its own process group, with `GIT_TERMINAL_PROMPT=0`, in the repository root, resolving a `binary` without `/` on `PATH` and any other against the repository root.
- **REQ-009-02** THE SYSTEM SHALL exchange one JSON object per line on the plugin's stdin and stdout, SHALL reassemble lines split across output chunks, and SHALL never parse stderr as protocol.
- **REQ-009-03** WHEN `loadPlugins` meets a binary plugin, in either mode, THE SYSTEM SHALL start it, send a `handshake` request with `apiVersion: 1` and the entry's options (or `{}`), bounded by the entry's `timeout_ms` (default 30000), and SHALL terminate the plugin's process group and raise a ConfigError, holding the end of its stderr, when the plugin cannot start, the handshake fails or times out, the reply's `apiVersion` is not `1`, or a capability is unknown or malformed, naming that capability.
- **REQ-009-04** THE SYSTEM SHALL register, from the handshake's capabilities, a compressor named after the handshake's `name` whose `compressor.compressLog` and `compressor.sliceDiff` send their input without the signal, a gate for each `gate.run:<name>[:<phase>]` (post-test by default) sending `{ gate, ctx }`, a decision provider for each `decision.evaluate:<provider>` sending `{ provider, state, questions, timeoutMs }`, and, for `stall.assess`, a stall detector named after the handshake's `name` sending its input without the signal, each call resolving to the reply's `result`.
- **REQ-009-05** WHILE a plugin runs in `worker` mode, THE SYSTEM SHALL reuse the process started by `loadPlugins` for every call of the run and SHALL send calls one at a time.
- **REQ-009-06** WHERE a plugin runs in `oneshot` mode, the default, THE SYSTEM SHALL terminate the process group of the load-time handshake, start one process per call, send it the handshake and then the request, terminate its process group when the call ends, and reject a call whose process cannot start, fails its handshake or exits with a PluginProtocolError, never a ConfigError.
- **REQ-009-07** IF a call exceeds the entry's `timeout_ms` or its signal aborts, THEN THE SYSTEM SHALL terminate the plugin's process group, reject the call with a PluginProtocolError, exported from `packages/core/src/index.mjs`, whose `code` is `TIMEOUT` or `ABORTED`, and treat a terminated worker as one that exited, its warning and single restart included.
- **REQ-009-08** IF a worker exits during a call, THEN THE SYSTEM SHALL reject that call with a PluginProtocolError whose `code` is `EXITED` without retrying it, terminate what is left of its process group, record a warning in the runtime's `warnings`, restart the worker once for the next call, reject that call with a PluginProtocolError if the restart fails, and reject every later call once the restarted worker exits too.
- **REQ-009-09** WHEN `dispose()` is called, THE SYSTEM SHALL send `shutdown`, close the worker's stdin, wait up to 2 seconds for it to exit, and then terminate its process group, so that no process of the group is left.
- **REQ-009-10** THE SYSTEM SHALL document, in the JSDoc of `packages/core/src/plugins/binary-client.mjs`, that a binary plugin must exit when its stdin closes.
- **REQ-009-11** WHEN a binary gate is called, THE SYSTEM SHALL send as `ctx` the result of `serializeGateCtx(ctx)`, exported from `packages/core/src/index.mjs`, which resolves to `{ spec: { id, path, text, requirements }, changedFiles, baseSha, round, reopenFeedback, constitution, diff }`, `diff` being the full diff, and holds no function or signal.
- **REQ-009-12** THE SYSTEM SHALL export from `packages/core/src/process.mjs` `terminateProcessGroup(pid, { graceMs } = {})`, which sends `SIGTERM` to the group, `SIGKILL` after `graceMs` (default 5000), and resolves once no process of the group is left, and SHALL use it in `runProcess` and in the binary client.
- **REQ-009-13** IF a reply carries `ok: false`, THEN THE SYSTEM SHALL reject the call with a PluginProtocolError holding the reply's `code` and `message`, and IF a stdout line is not a JSON object or answers another `id`, THEN THE SYSTEM SHALL reject the call with the `code` `PROTOCOL` and terminate the plugin's process group, a terminated worker counting as one that exited.
- **REQ-009-14** IF an optional binary plugin cannot start, or its handshake fails or times out, THEN THE SYSTEM SHALL record in the runtime's `warnings` a warning naming its `binary` and continue without it, while a wrong `apiVersion` or an unknown or malformed capability stays a ConfigError.

## Human verification

**Objective:** On a throwaway repo I declare as a `worker` binary plugin a small script that answers the NDJSON protocol and offers `compressor.compressLog` returning its own process id, and I call `loadPlugins` from a short Node script: I see two `compressLog` calls answered by the same process id, and after `dispose()` I see no process of the plugin left running. Then I make its handshake reply `apiVersion: 2`, and I see a ConfigError.
