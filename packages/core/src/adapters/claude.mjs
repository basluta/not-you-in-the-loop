// The `claude` adapter: `claude -p --output-format json`, prompt on stdin (design §5.3).
import { emptyUsage, num, tryJson, runCaptured, bypassOf, modelOf } from './usage.mjs';

/** @typedef {import('../types.mjs').Adapter} Adapter */
/** @typedef {import('../types.mjs').Usage} Usage */

const FILE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'];

/**
 * Restricted permissions by default: file tools plus one Bash rule per verify
 * command. `options.bypassPermissions: true` opts into skipping permission checks.
 * @param {{verifyCommands?: string[], options?: Record<string, any>}} [args]
 * @returns {string[]}
 */
export function claudeArgv({ verifyCommands = [], options = {} } = {}) {
  const bypass = bypassOf(options);
  const model = modelOf(options);
  const argv = ['claude', '-p', '--output-format', 'json'];
  if (bypass) argv.push('--dangerously-skip-permissions');
  else argv.push('--permission-mode', 'acceptEdits');
  if (model) argv.push('--model', model);
  // --allowedTools is variadic, so it comes last; one argv element per rule.
  if (!bypass) argv.push('--allowedTools', ...FILE_TOOLS, ...verifyCommands.map((c) => `Bash(${c})`));
  return argv;
}

/** @param {string} stdout */
function envelope(stdout) {
  const whole = tryJson(stdout.trim());
  if (whole && typeof whole === 'object') return whole;
  const last = stdout.split('\n').filter((l) => l.trim()).pop() ?? '';
  const v = tryJson(last);
  return v && typeof v === 'object' ? v : null;
}

/**
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseClaudeUsage(stdout) {
  const e = envelope(stdout);
  if (!e) return emptyUsage();
  const u = e.usage && typeof e.usage === 'object' ? e.usage : {};
  const cacheParts = [num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens)].filter((v) => v !== null);
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheTokens: cacheParts.length ? cacheParts.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null,
    costUsd: num(e.total_cost_usd),
  };
}

/** @param {string} stdout */
export function parseClaudeResult(stdout) {
  const r = envelope(stdout)?.result;
  return typeof r === 'string' ? r : '';
}

/**
 * @param {Record<string, any>} options
 * @returns {Adapter}
 */
export function claudeAdapter(options) {
  claudeArgv({ options });
  return {
    name: 'claude',
    async run(input) {
      const { proc, stdout } = await runCaptured(claudeArgv({ verifyCommands: input.verifyCommands, options }), input, input.prompt);
      return {
        exitCode: proc.exitCode,
        timedOut: proc.timedOut,
        stdoutTail: proc.stdoutTail,
        stderrTail: proc.stderrTail,
        usage: parseClaudeUsage(stdout),
        resultText: parseClaudeResult(stdout),
      };
    },
  };
}
