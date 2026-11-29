// `nyitl status [--json]`: the state, what awaits the human and what is blocked.
import { goalStatus, describeUsage } from '@nyitl/core';

/** @typedef {Awaited<ReturnType<typeof goalStatus>>} GoalStatusView */

/**
 * @param {{tokens: number, costUsd: number}[]} counts
 * @returns {{tokens: number, costUsd: number}}
 */
const sum = (counts) => counts.reduce((a, c) => ({ tokens: a.tokens + c.tokens, costUsd: a.costUsd + c.costUsd }), { tokens: 0, costUsd: 0 });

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
      const usage = describeUsage(s);
      lines.push(`  ${id}  ${s.status}  round ${s.round}  ${s.iterations} iterations  ${usage.tokens}  ${usage.cost}`);
    }
    const specs = Object.values(state.specs);
    const totals = describeUsage({
      ...state.totals, nullUsage: sum(specs.map((s) => s.nullUsage ?? { tokens: 0, costUsd: 0 })), partialUsage: sum(specs.map((s) => s.partialUsage ?? { tokens: 0, costUsd: 0 })),
    });
    lines.push(`totals: ${state.totals.iterations} iterations, ${totals.tokens}, ${totals.cost}`);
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
