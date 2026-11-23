// The DB gate: wired stub until SPEC-003 implements it.

/** @type {import('../types.mjs').Gate} */
export const dbGate = {
  name: 'db',
  run: async () => ({ status: 'skip', details: 'DB gate not implemented yet, see SPEC-003' }),
};
