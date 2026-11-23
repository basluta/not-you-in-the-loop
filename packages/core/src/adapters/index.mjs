// Adapter registry (design §5.3).
import { ConfigError } from '../config.mjs';
import { commandAdapter } from './command.mjs';
import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';
import { agyAdapter } from './agy.mjs';

export { emptyUsage, totalTokens, parseNyitlUsage } from './usage.mjs';
export { claudeArgv, parseClaudeUsage } from './claude.mjs';
export { codexArgv, parseCodexUsage } from './codex.mjs';
export { agyArgv, parseAgyUsage } from './agy.mjs';

/** @typedef {import('../types.mjs').Adapter} Adapter */

const ADAPTERS = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  command: commandAdapter,
};

/**
 * @param {string} name
 * @param {Record<string, any>} options
 * @returns {Adapter}
 */
export function getAdapter(name, options) {
  if (!Object.hasOwn(ADAPTERS, name)) {
    throw new ConfigError(`unknown adapter "${name}" (known: ${Object.keys(ADAPTERS).join(', ')})`, 'adapter');
  }
  return ADAPTERS[/** @type {keyof typeof ADAPTERS} */ (name)](options ?? {});
}
