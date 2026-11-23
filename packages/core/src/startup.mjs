// The shared startup of `run`, `resume` and `verify` (design §5.7): take the
// run lock, then reconcile a verdict that crashed while being recorded.

/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {(args: {repo: string, store: Store, config: ResolvedConfig, state: State}) => Promise<'none'|'replayed'|'rolledBack'>} ReconcileVerifying */

/**
 * Acquires `.nyitl/run.lock` (a stale lock of a dead process is taken over)
 * and reconciles a pending `verifying` entry before anything else reads the
 * state. Throws LockHeldError when another nyitl process holds the lock.
 * @param {{repo: string, store: Store, config: ResolvedConfig, reconcileVerifying?: ReconcileVerifying, log?: (line: string) => void}} args
 * @returns {Promise<{release: () => Promise<void>, state: State|null, staleTakeover: boolean}>}
 */
export async function sharedStartup({ repo, store, config, reconcileVerifying, log = () => {} }) {
  const lock = await store.acquireLock();
  if (lock.staleTakeover) log('warning: took over a stale .nyitl/run.lock left by a process that no longer runs');
  try {
    let state = await store.readState();
    if (state?.verifying && reconcileVerifying) {
      const outcome = await reconcileVerifying({ repo, store, config, state });
      log(`reconciled an interrupted human verification of ${state.verifying.spec}: ${outcome}`);
      state = await store.readState();
    }
    return { release: lock.release, state, staleTakeover: lock.staleTakeover };
  } catch (e) {
    await lock.release();
    throw e;
  }
}
