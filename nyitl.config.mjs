// nyitl's own configuration (dogfooding). Governance file: agents never edit it.
export default {
  builder: { adapter: 'claude' },
  auditor: { adapter: 'agy', model: 'gemini-4-neon-xhigh' },
  context: { files: ['AGENTS.md'] },
  verify: { typecheck: 'npm run typecheck' },
  tamper: { watch: [] },
};
