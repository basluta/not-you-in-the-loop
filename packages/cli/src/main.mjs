// The nyitl command line (design §5.13): parses argv, dispatches to a
// command and returns its exit code. bin/nyitl.mjs only wires the process.
import { parseArgs } from 'node:util';
import { version } from '@nyitl/core';
import { runCommand } from './commands/run.mjs';
import { pauseCommand } from './commands/pause.mjs';
import { resumeCommand } from './commands/resume.mjs';
import { statusCommand } from './commands/status.mjs';
import { runVerifySession } from './commands/verify.mjs';
import { STUBS, stubCommand } from './commands/stubs.mjs';
import { initCommand } from './commands/init.mjs';
import { UsageError } from './options.mjs';

/** @typedef {import('./options.mjs').Io} Io */
/** @typedef {import('./options.mjs').Values} Values */

export const USAGE = `usage: nyitl <command> [options]

  init [--force] [--specs-dir <path>]
  run [--goal <path>] [--spec <id>] [--adapter <name>] [--max-iterations <n>] [--max-usd <x>] [--dry-run]
  pause
  resume [--ack-tamper] [--max-iterations <n>] [--max-usd <x>]
  status [--json]
  verify [<spec-id>]
  watch | persona | ui     not implemented yet
  --version | --help
`;

const BUDGET_OPTIONS = /** @type {const} */ ({ 'max-iterations': { type: 'string' }, 'max-usd': { type: 'string' } });

/**
 * @typedef {object} Command
 * @property {import('node:util').ParseArgsConfig['options']} options
 * @property {number} positionals The most positional arguments it takes.
 * @property {(values: Values, positionals: string[], io: Io) => Promise<number>} run
 */

/** @type {Record<string, Command>} */
const COMMANDS = {
  init: { options: { force: { type: 'boolean' }, 'specs-dir': { type: 'string' } }, positionals: 0, run: (values, _p, io) => initCommand(values, io) },
  run: {
    options: { goal: { type: 'string' }, spec: { type: 'string' }, adapter: { type: 'string' }, ...BUDGET_OPTIONS, 'dry-run': { type: 'boolean' } },
    positionals: 0,
    run: (values, _p, io) => runCommand(values, io),
  },
  pause: { options: {}, positionals: 0, run: (_v, _p, io) => pauseCommand(io) },
  resume: { options: { 'ack-tamper': { type: 'boolean' }, ...BUDGET_OPTIONS }, positionals: 0, run: (values, _p, io) => resumeCommand(values, io) },
  status: { options: { json: { type: 'boolean' } }, positionals: 0, run: (values, _p, io) => statusCommand(values, io) },
  verify: { options: {}, positionals: 1, run: (_v, positionals, io) => runVerifySession({ cwd: io.cwd, specId: positionals[0], io }) },
};

/**
 * @param {Io} io
 * @param {string} message
 * @returns {number}
 */
function usageError(io, message) {
  io.stderr.write(`nyitl: ${message}\n\n${USAGE}`);
  return 1;
}

/**
 * Runs one nyitl command line.
 * @param {string[]} argv the arguments after `nyitl`
 * @param {Io} io
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io) {
  if (argv.length === 1 && argv[0] === '--version') {
    io.stdout.write(`${version}\n`);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.stdout.write(USAGE);
    return 0;
  }
  const [name, ...rest] = argv;
  if (!name) return usageError(io, 'no command given');
  // A stub names its spec whatever flags it is given.
  if (Object.hasOwn(STUBS, name)) return stubCommand(name, io);
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  if (!command) return usageError(io, `unknown command ${JSON.stringify(name)}`);
  try {
    const parsed = parseArgs({ args: rest, options: command.options, allowPositionals: true, strict: true });
    if (parsed.positionals.length > command.positionals) throw new UsageError(`too many arguments for nyitl ${name}`);
    return await command.run(parsed.values, parsed.positionals, io);
  } catch (e) {
    const code = /** @type {{code?: unknown}} */ (e).code;
    if (e instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'))) return usageError(io, /** @type {Error} */ (e).message);
    // Anything else is an exit code too, never an unhandled rejection; the stack helps a bug report.
    io.stderr.write(`nyitl: unexpected error: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    return 1;
  }
}
