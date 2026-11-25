// `nyitl run` (design §5.8).
import { runGoal } from '@nyitl/core';
import { numberOption, stringOption, report, logTo, withSigintPause } from '../options.mjs';

/**
 * @param {import('../options.mjs').Values} values
 * @param {import('../options.mjs').Io} io
 * @returns {Promise<number>}
 */
export async function runCommand(values, io) {
  const maxIterations = numberOption(values, 'max-iterations');
  const maxUsd = numberOption(values, 'max-usd');
  const result = await withSigintPause((pause) => runGoal({
    cwd: io.cwd,
    goalPath: stringOption(values, 'goal'),
    targetSpec: stringOption(values, 'spec') ?? null,
    adapter: stringOption(values, 'adapter') ?? null,
    maxIterations,
    maxUsd,
    dryRun: values['dry-run'] === true,
    pause,
    log: logTo(io),
  }));
  return report(io, result);
}
