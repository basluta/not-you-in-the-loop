#!/usr/bin/env node
// Takes `<repo>/.nyitl/run.lock` and prints the outcome as one JSON line:
// `node lock-child.mjs <repo>`. It exits without releasing, as a crash would.
import { createStore } from '../../packages/core/src/state-store.mjs';

try {
  const lock = await createStore(process.argv[2]).acquireLock();
  process.stdout.write(`${JSON.stringify({ won: true, staleTakeover: lock.staleTakeover })}\n`);
} catch (e) {
  const err = /** @type {Error} */ (e);
  process.stdout.write(`${JSON.stringify({ won: false, error: err.name, message: err.message })}\n`);
}
