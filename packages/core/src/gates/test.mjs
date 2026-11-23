// The Test/Typecheck gate (design §5.5 step 6.4).
import { runProcess, shellArgv } from '../process.mjs';

/** @typedef {import('../types.mjs').GateResult} GateResult */

/**
 * Runs typecheck, then test; the first failure stops the gate. A missing
 * command is skipped. An abort stops the gate before the next command.
 * @param {{repo: string, commands: {test?: string, typecheck?: string}, timeoutMs: number, signal: AbortSignal}} args
 * @returns {Promise<GateResult & {aborted: boolean}>}
 */
export async function runTestGate({ repo, commands, timeoutMs, signal }) {
  /** @type {string[]} */
  const ran = [];
  for (const key of /** @type {const} */ (['typecheck', 'test'])) {
    const command = commands[key];
    if (command === undefined) continue;
    if (signal.aborted) return { name: 'test', status: 'skip', details: 'aborted', aborted: true };
    const r = await runProcess(shellArgv(command), { cwd: repo, timeoutMs, signal });
    const output = `${r.stdoutTail}${r.stderrTail}`;
    if (r.aborted) return { name: 'test', status: 'skip', details: 'aborted', output, exitCode: null, aborted: true };
    if (r.timedOut) return { name: 'test', status: 'fail', details: 'timeout', output, exitCode: null, aborted: false };
    if (r.exitCode !== 0) {
      return { name: 'test', status: 'fail', details: `${key} failed (exit ${r.exitCode ?? r.signal}): ${command}`, output, exitCode: r.exitCode, aborted: false };
    }
    ran.push(key);
  }
  if (ran.length === 0) return { name: 'test', status: 'skip', details: 'no verify commands configured', aborted: false };
  return { name: 'test', status: 'pass', details: `${ran.join(' and ')} passed`, exitCode: 0, aborted: false };
}
