// The External Auditor gate: wired stub until SPEC-001 implements it. It
// already receives the full gate ctx (config.auditor, fullDiff, round,
// reopenFeedback, builder); SPEC-001 replaces the body and keeps the export.

/** @type {import('../types.mjs').Gate} */
export const auditorGate = {
  name: 'auditor',
  run: async () => ({ status: 'skip', details: 'External Auditor not implemented yet, see SPEC-001' }),
};
