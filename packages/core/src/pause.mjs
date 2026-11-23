// The pause controller (design §5.9): a pause request aborts in-flight work,
// but never interrupts a critical section (commits, receipt and state writes).

/**
 * @typedef {object} PauseController
 * @property {boolean} requested
 * @property {() => void} request
 * @property {AbortSignal} signal
 * @property {<T>(fn: () => Promise<T>) => Promise<T>} critical
 */

/** @returns {PauseController} */
export function createPauseController() {
  const ac = new AbortController();
  let requested = false;
  let depth = 0;
  let deferred = false;
  return {
    get requested() {
      return requested;
    },
    request() {
      requested = true;
      if (depth > 0) deferred = true;
      else ac.abort();
    },
    get signal() {
      return ac.signal;
    },
    async critical(fn) {
      depth++;
      try {
        return await fn();
      } finally {
        depth--;
        if (depth === 0 && deferred) {
          deferred = false;
          ac.abort();
        }
      }
    },
  };
}
