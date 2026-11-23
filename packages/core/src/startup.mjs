// The shared startup of `run`, `resume` and `verify` (design §5.7): take the
// run lock, then reconcile a verdict that crashed while being recorded.

/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {(args: {repo: string, store: Store, config: ResolvedConfig, state: State}) => Promise<'none'|'replayed'|'rolledBack'>} ReconcileVerifying */

/** The seam's default until verification is wired in: nothing to reconcile. */
const noReconcile = async () => /** @type {const} */ ('none');

/**
 * Acquires `.nyitl/run.lock` (a stale lock of a dead process is taken over)
 * and reconciles a pending `verifying` entry before anything else reads the
 * state. Throws LockHeldError when another nyitl process holds the lock; the
 * lock is released if the reconciliation throws.
 * @param {{repo: string, store: Store, config: ResolvedConfig, deps?: {reconcileVerifying?: ReconcileVerifying}, log?: (line: string) => void}} args
 * @returns {Promise<{release: () => Promise<void>, state: State|null, staleTakeover: boolean}>}
 */
export async function sharedStartup({ repo, store, config, deps = {}, log = () => {} }) {
  const reconcileVerifying = deps.reconcileVerifying ?? noReconcile;
  const lock = await store.acquireLock();
  if (lock.staleTakeover) log('warning: took over a stale .nyitl/run.lock left by a process that no longer runs');
  try {
    let state = await store.readState();
    if (state?.verifying) {
      const spec = state.verifying.spec;
      const outcome = await reconcileVerifying({ repo, store, config, state });
      if (outcome !== 'none') {
        log(`reconciled an interrupted human verification of ${spec}: ${outcome}`);
        state = await store.readState();
      }
    }
    return { release: lock.release, state, staleTakeover: lock.staleTakeover };
  } catch (e) {
    await lock.release();
    throw e;
  }
}
