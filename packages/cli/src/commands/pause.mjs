// `nyitl pause` (design §5.9): asks the live runner to stop safely.
import { pauseGoal } from '@nyitl/core';
import { report } from '../options.mjs';

/**
 * @param {import('../options.mjs').Io} io
 * @returns {Promise<number>}
 */
export async function pauseCommand(io) {
  return report(io, await pauseGoal({ cwd: io.cwd }));
}
