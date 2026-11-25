// `nyitl resume` (design §5.9).
import { resumeGoal } from '@nyitl/core';
import { numberOption, report, logTo, withSigintPause } from '../options.mjs';

/**
 * @param {import('../options.mjs').Values} values
 * @param {import('../options.mjs').Io} io
 * @returns {Promise<number>}
 */
export async function resumeCommand(values, io) {
  const maxIterations = numberOption(values, 'max-iterations');
  const maxUsd = numberOption(values, 'max-usd');
  const result = await withSigintPause((pause) => resumeGoal({
    cwd: io.cwd,
    ackTamper: values['ack-tamper'] === true,
    maxIterations,
    maxUsd,
    pause,
    log: logTo(io),
  }));
  return report(io, result);
}
