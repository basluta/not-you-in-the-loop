// The `codex` adapter: `codex exec --json`, prompt on stdin (design §5.3).
import { emptyUsage, num, tryJson, runCaptured } from './usage.mjs';

/** @typedef {import('../types.mjs').Adapter} Adapter */
/** @typedef {import('../types.mjs').Usage} Usage */

/**
 * @param {Record<string, any>} options
 * @returns {string[]}
 */
export function codexArgv(options) {
  return ['codex', 'exec', '--json', '--sandbox', 'workspace-write', ...(options.model ? ['-m', String(options.model)] : []), '-'];
}

/** @param {string} stdout */
const events = (stdout) => stdout.split('\n').map((l) => tryJson(l)).filter((v) => v && typeof v === 'object');

/**
 * The first object, searched breadth-first, holding numeric input or output tokens.
 * @param {any} root
 * @returns {Record<string, any>|null}
 */
function tokenHolder(root) {
  const queue = [root];
  for (let seen = 0; queue.length && seen < 200; seen++) {
    const v = queue.shift();
    if (!v || typeof v !== 'object') continue;
    if (num(v.input_tokens) !== null || num(v.output_tokens) !== null) return v;
    queue.push(...Object.values(v));
  }
  return null;
}

/**
 * Usage from the last JSONL event holding numeric token counts (cumulative); cost is unknown.
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseCodexUsage(stdout) {
  /** @type {Record<string, any>|null} */
  let last = null;
  for (const e of events(stdout)) last = tokenHolder(e) ?? last;
  if (!last) return emptyUsage();
  return {
    inputTokens: num(last.input_tokens),
    outputTokens: num(last.output_tokens),
    cacheTokens: num(last.cached_input_tokens) ?? num(last.cache_read_input_tokens),
    costUsd: null,
  };
}

/**
 * The text of the last agent message.
 * @param {string} stdout
 */
export function parseCodexResult(stdout) {
  let text = '';
  for (const e of events(stdout)) {
    if (e.item?.type === 'agent_message' && typeof e.item.text === 'string') text = e.item.text;
    else if (e.msg?.type === 'agent_message' && typeof e.msg.message === 'string') text = e.msg.message;
  }
  return text;
}

/**
 * @param {Record<string, any>} options
 * @returns {Adapter}
 */
export function codexAdapter(options) {
  return {
    name: 'codex',
    async run(input) {
      const { proc, stdout } = await runCaptured(codexArgv(options), input, input.prompt);
      return {
        exitCode: proc.exitCode,
        timedOut: proc.timedOut,
        stdoutTail: proc.stdoutTail,
        stderrTail: proc.stderrTail,
        usage: parseCodexUsage(stdout),
        resultText: parseCodexResult(stdout),
      };
    },
  };
}
