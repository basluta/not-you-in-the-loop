// The `command` adapter: an argv array run without a shell (design §5.3).
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runProcess } from '../process.mjs';
import { ConfigError } from '../config.mjs';
import { parseNyitlUsage, stripNyitlUsage, tmpFile } from './usage.mjs';

/** @typedef {import('../types.mjs').Adapter} Adapter */

/**
 * `options.argv` is required. `{promptFile}` in it is replaced by a temp file
 * holding the prompt; otherwise the prompt goes on stdin.
 * @param {Record<string, any>} options
 * @returns {Adapter}
 */
export function commandAdapter(options) {
  const raw = options.argv;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((a) => typeof a !== 'string') || raw[0].trim() === '') {
    throw new ConfigError('the command adapter needs options.argv, a non-empty array of strings starting with a program', 'options.argv');
  }
  const argv = [...raw];
  return {
    name: 'command',
    async run(input) {
      const usesFile = argv.some((a) => a.includes('{promptFile}'));
      const promptFile = usesFile ? `${tmpFile(input.cwd, 'prompt')}.md` : null;
      try {
        if (promptFile) {
          await mkdir(dirname(promptFile), { recursive: true });
          await writeFile(promptFile, input.prompt);
        }
        const finalArgv = promptFile ? argv.map((a) => a.replaceAll('{promptFile}', () => promptFile)) : argv;
        const r = await runProcess(finalArgv, {
          cwd: input.cwd,
          input: promptFile ? '' : input.prompt,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
        });
        return {
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          stdoutTail: r.stdoutTail,
          stderrTail: r.stderrTail,
          usage: parseNyitlUsage(r.stdoutTail),
          resultText: stripNyitlUsage(r.stdoutTail),
        };
      } finally {
        if (promptFile) await rm(promptFile, { force: true });
      }
    },
  };
}
