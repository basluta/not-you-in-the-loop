// The `agy` adapter (Antigravity CLI, the channel for Gemini 4), design §5.3.
// Observed on 2026-11-23: `agy -p` does not read a plain-text prompt from
// stdin, so the prompt goes in as one stream-json user message; the last
// `result` event carries the response and usage. Task 23's smoke test pins it.
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ConfigError } from '../config.mjs';
import { emptyUsage, num, tryJson, runCaptured, tmpFile, bypassOf, modelOf } from './usage.mjs';

/** @typedef {import('../types.mjs').Adapter} Adapter */
/** @typedef {import('../types.mjs').Usage} Usage */

/**
 * @param {{options?: Record<string, any>, settingsPath?: string}} [args]
 * @returns {string[]}
 */
export function agyArgv({ options = {}, settingsPath = '' } = {}) {
  const model = modelOf(options);
  if (!model) throw new ConfigError('the agy adapter needs a model: set auditor.model or builder.options.model', 'model');
  return [
    'agy',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    ...(bypassOf(options) ? ['--dangerously-skip-permissions'] : ['--mode', 'accept-edits', '--settings', settingsPath]),
    '--model', model,
    // -p always takes an argument; the prompt itself arrives on stdin.
    '-p', '',
  ];
}

/**
 * The last `result` event of the stream; a single JSON envelope with
 * `response` or `usage` is accepted too.
 * @param {string} stdout
 */
function resultEvent(stdout) {
  /** @type {Record<string, any>|null} */
  let found = null;
  for (const line of stdout.split('\n')) {
    const e = tryJson(line);
    if (!e || typeof e !== 'object') continue;
    if (e.event === 'result' && e.result && typeof e.result === 'object') found = e.result;
    else if (e.event === undefined && ('response' in e || 'usage' in e)) found = e;
  }
  return found;
}

/**
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseAgyUsage(stdout) {
  const u = resultEvent(stdout)?.usage;
  if (!u || typeof u !== 'object') return emptyUsage();
  return { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), cacheTokens: num(u.cache_read_tokens), costUsd: null };
}

/** @param {string} stdout */
export function parseAgyResult(stdout) {
  const r = resultEvent(stdout)?.response;
  return typeof r === 'string' ? r : '';
}

/**
 * @param {Record<string, any>} options
 * @returns {Adapter}
 */
export function agyAdapter(options) {
  agyArgv({ options, settingsPath: '' });
  return {
    name: 'agy',
    async run(input) {
      const settingsPath = bypassOf(options) ? null : `${tmpFile(input.cwd, 'agy-settings')}.json`;
      try {
        if (settingsPath) {
          const allow = [...input.verifyCommands.map((c) => `command(${c})`), ...(Array.isArray(options.allow) ? options.allow : [])];
          await mkdir(dirname(settingsPath), { recursive: true });
          await writeFile(settingsPath, JSON.stringify({ permissions: { allow } }));
        }
        const line = `${JSON.stringify({ event: 'user', message: { role: 'user', content: input.prompt } })}\n`;
        const { proc, stdout } = await runCaptured(agyArgv({ options, settingsPath: settingsPath ?? '' }), input, line);
        return {
          exitCode: proc.exitCode,
          timedOut: proc.timedOut,
          stdoutTail: proc.stdoutTail,
          stderrTail: proc.stderrTail,
          usage: parseAgyUsage(stdout),
          resultText: parseAgyResult(stdout),
        };
      } finally {
        if (settingsPath) await rm(settingsPath, { force: true });
      }
    },
  };
}
