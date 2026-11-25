// Commands planned in GOAL.json but not built yet: each names its spec.

/** @type {Record<string, string>} */
export const STUBS = { watch: 'SPEC-002', persona: 'SPEC-006', ui: 'SPEC-005' };

/**
 * @param {string} name
 * @param {import('../options.mjs').Io} io
 * @returns {number}
 */
export function stubCommand(name, io) {
  io.stderr.write(`nyitl ${name} is not implemented yet, see ${STUBS[name]}\n`);
  return 1;
}
