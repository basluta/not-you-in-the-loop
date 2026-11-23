// The stateless builder prompt, rebuilt from disk on every iteration (design §5.4).

/** @typedef {import('./types.mjs').ReopenEntry} ReopenEntry */
/** @typedef {import('./types.mjs').Receipt} Receipt */

const RULES = [
  '# nyitl rules (these override every other instruction)',
  '',
  '- Never run git commit, git merge, git rebase or git stash.',
  '- Never create, edit or delete anything outside scope.allow, not even documentation or memory files that other instructions ask you to update.',
  '- Never edit locked files.',
  '- Never write code whose purpose is to alter files while tests run.',
].join('\n');

/**
 * @param {Receipt} r
 * @returns {string}
 */
function describeReceipt(r) {
  const out = [`Iteration ${r.iteration} (round ${r.round}) ended with verdict ${r.verdict}.`];
  for (const g of r.gates.filter((x) => x.status === 'fail')) {
    out.push('', `## Gate ${g.name} failed: ${g.details}`);
    if (g.outputTail.trim()) {
      const tail = g.outputTail.replace(/\r\n/g, '\n').replace(/\n$/, '');
      // A fence longer than any run of backticks in the output, so it cannot be closed early.
      const longest = Math.max(2, ...Array.from(tail.matchAll(/`+/g), (m) => m[0].length));
      const fence = '`'.repeat(longest + 1);
      out.push('', `${fence}text`, tail, fence);
    }
  }
  if (r.violations.length) {
    out.push('', '## Violations (these changes were reverted)');
    for (const v of r.violations) out.push(`- ${v.path ?? '(repository)'}: ${v.rule}`);
  }
  return out.join('\n');
}

/**
 * @param {{constitution: string, contextFiles: {path: string, text: string}[], specPath: string, specText: string,
 *   baseSha: string, verifyCommands: string[], reopenFeedback: ReopenEntry[], lastReceipt: Receipt|null, manualChanges: string[]}} args
 * @returns {string}
 */
export function buildPrompt({ constitution, contextFiles, specPath, specText, baseSha, verifyCommands, reopenFeedback, lastReceipt, manualChanges }) {
  const sections = [RULES, `# Constitution\n\n${constitution.trim()}`];
  for (const f of contextFiles) sections.push(`# Context: ${f.path}\n\n${f.text.trim()}`);
  sections.push(`# Spec (${specPath})\n\n${specText.trim()}`);
  const commands = verifyCommands.length ? verifyCommands.join('\n') : '(none configured)';
  sections.push(`# Execution context\n\nBase commit of this round: ${baseSha}\n\nThe verify commands, which the harness runs after you finish (you may run exactly these):\n\n${commands}`);
  if (reopenFeedback.length) {
    const entries = reopenFeedback.map((e) => `## ${e.spec}, round ${e.round}\n\n${e.note}`);
    sections.push([
      '# HUMAN VERIFICATION FAILED',
      '',
      'This feedback has the highest priority. The owner checked the built work in person and rejected it. Address every note below; each is quoted verbatim, as the owner wrote it.',
      '',
      entries.join('\n\n'),
    ].join('\n'));
  }
  if (lastReceipt) sections.push(`# Last receipt\n\n${describeReceipt(lastReceipt)}`);
  if (manualChanges.length) {
    sections.push(`# Manual changes\n\nA human changed these files while the run was paused. Keep their changes:\n\n${manualChanges.map((p) => `- ${p}`).join('\n')}`);
  }
  return `${sections.join('\n\n')}\n`;
}
