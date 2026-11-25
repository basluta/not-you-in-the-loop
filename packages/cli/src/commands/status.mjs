// `nyitl status [--json]`: the state, what awaits the human and what is blocked.
import { goalStatus } from '@nyitl/core';

/** @typedef {Awaited<ReturnType<typeof goalStatus>>} GoalStatusView */

/**
 * @param {number} usd
 * @returns {string}
 */
const dollars = (usd) => `$${usd.toFixed(2)}`;

/**
 * @param {GoalStatusView} view
 * @returns {string}
 */
function describe({ state, awaiting, blocked }) {
  /** @type {string[]} */
  const lines = [];
  if (!state) lines.push('no goal has run here yet: start one with nyitl run');
  else {
    lines.push(`goal ${state.goalId} on ${state.branch}: ${state.status}${state.breakerReason ? ` (${state.breakerReason})` : ''}`);
    if (state.currentSpec) lines.push(`current spec: ${state.currentSpec}`);
    for (const [id, s] of Object.entries(state.specs)) {
      lines.push(`  ${id}  ${s.status}  round ${s.round}  ${s.iterations} iterations  ${s.tokens} tokens  ${dollars(s.costUsd)}`);
    }
    lines.push(`totals: ${state.totals.iterations} iterations, ${state.totals.tokens} tokens, ${dollars(state.totals.costUsd)}`);
  }
  if (awaiting.length) lines.push(`awaiting verification: ${awaiting.join(', ')} (run nyitl verify)`);
  for (const b of blocked) lines.push(`blocked: ${b}`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {import('../options.mjs').Values} values
 * @param {import('../options.mjs').Io} io
 * @returns {Promise<number>}
 */
export async function statusCommand(values, io) {
  const view = await goalStatus({ cwd: io.cwd });
  io.stdout.write(values.json === true ? `${JSON.stringify(view, null, 2)}\n` : describe(view));
  return 0;
}
