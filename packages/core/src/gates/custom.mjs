// Custom gates from nyitl.config.mjs (design §5.2), run in order.

/** @typedef {import('../types.mjs').Gate} Gate */
/** @typedef {import('../types.mjs').GateCtx} GateCtx */
/** @typedef {import('../types.mjs').GateResult} GateResult */

const STATUSES = ['pass', 'fail', 'skip'];

/**
 * An exception or a malformed result is a failure; after the first failure
 * the remaining gates are skipped.
 * @param {Gate[]} gates
 * @param {GateCtx} ctx
 * @returns {Promise<GateResult[]>}
 */
export async function runCustomGates(gates, ctx) {
  /** @type {GateResult[]} */
  const out = [];
  /** @type {string|null} */
  let failedAt = null;
  for (const gate of gates) {
    if (failedAt) {
      out.push({ name: gate.name, status: 'skip', details: `skipped after ${failedAt} failed` });
      continue;
    }
    /** @type {GateResult} */
    let result;
    try {
      const r = await gate.run(ctx);
      result = r && STATUSES.includes(r.status)
        ? { ...r, name: gate.name, details: typeof r.details === 'string' ? r.details : '' }
        : { name: gate.name, status: 'fail', details: `gate returned an invalid result: ${JSON.stringify(r)}` };
    } catch (e) {
      result = { name: gate.name, status: 'fail', details: `gate threw: ${e instanceof Error ? e.message : String(e)}` };
    }
    out.push(result);
    if (result.status === 'fail') failedAt = gate.name;
  }
  return out;
}
