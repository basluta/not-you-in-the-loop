// Closure and human-verdict commit messages (design §5.6 and §5.7 step 3).

/** @typedef {import('./types.mjs').SpecFrontmatter} SpecFrontmatter */

/**
 * @param {string} h
 * @param {number} [max]
 */
export function truncateHeader(h, max = 100) {
  return h.length <= max ? h : h.slice(0, max).trimEnd();
}

/**
 * Wraps each line of `text` at word boundaries; a word longer than `width`
 * stays whole on its own line.
 * @param {string} text
 * @param {number} [width]
 */
export function wrapText(text, width = 80) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const words = line.split(/\s+/).filter(Boolean);
      /** @type {string[]} */
      const out = [];
      let current = '';
      for (const w of words) {
        if (!current) current = w;
        else if (current.length + 1 + w.length <= width) current += ` ${w}`;
        else {
          out.push(current);
          current = w;
        }
      }
      out.push(current);
      return out.join('\n');
    })
    .join('\n');
}

/** @param {Record<string, string>} trailers */
const trailerLines = (trailers) => Object.entries(trailers).map(([k, v]) => `${k}: ${v}`);

/**
 * `unknown` when every iteration counted reported null, `<sum> (partial)`
 * when some did or knew the figure only in part, `<sum>` otherwise.
 * @param {number|string} sum
 * @param {number} nulls
 * @param {number} partials
 * @param {number} iterations
 */
function usageValue(sum, nulls, partials, iterations) {
  if (iterations > 0 && nulls >= iterations) return 'unknown';
  return nulls > 0 || partials > 0 ? `${sum} (partial)` : `${sum}`;
}

/** @param {number} usd */
const roundUsd = (usd) => Number(usd.toFixed(4));

/**
 * Tokens and cost as the CLI shows them, by the trailers' rule: unknown when
 * every iteration left the figure unknown, `<sum> (partial)` when some did.
 * @param {{iterations: number, tokens: number, costUsd: number, nullUsage?: {tokens: number, costUsd: number},
 *   partialUsage?: {tokens: number, costUsd: number}}} usage
 * @returns {{tokens: string, cost: string}}
 */
export function describeUsage({ iterations, tokens, costUsd, nullUsage = { tokens: 0, costUsd: 0 }, partialUsage = { tokens: 0, costUsd: 0 } }) {
  const t = usageValue(tokens, nullUsage.tokens, partialUsage.tokens, iterations);
  const c = usageValue(costUsd.toFixed(2), nullUsage.costUsd, partialUsage.costUsd, iterations);
  return { tokens: `${t} tokens`, cost: c === 'unknown' ? 'cost unknown' : `$${c}` };
}

/**
 * @param {{frontmatter: SpecFrontmatter, configTrailers: Record<string, string>, round: number, iterations: number,
 *   tokens: number, costUsd: number, nullUsage: {tokens: number, costUsd: number}, partialUsage?: {tokens: number, costUsd: number}}} args
 *   `nullUsage` counts the iterations that left a figure unknown, `partialUsage` those that knew only part of it.
 * @returns {string}
 */
export function buildClosureMessage({ frontmatter, configTrailers, round, iterations, tokens, costUsd, nullUsage, partialUsage = { tokens: 0, costUsd: 0 } }) {
  const { type, scope } = frontmatter.commit;
  const title = frontmatter.title.charAt(0).toLowerCase() + frontmatter.title.slice(1);
  const header = truncateHeader(`${type}${scope ? `(${scope})` : ''}: ${title}`);
  // The config trailers are defaults: a spec trailer of the same key (git compares keys without case) replaces one.
  const specKeys = new Set(Object.keys(frontmatter.commit.trailers).map((k) => k.toLowerCase()));
  const defaults = Object.fromEntries(Object.entries(configTrailers).filter(([k]) => !specKeys.has(k.toLowerCase())));
  const trailers = [
    ...trailerLines(frontmatter.commit.trailers),
    ...trailerLines(defaults),
    `Nyitl-Spec: ${frontmatter.id}`,
    `Nyitl-Round: ${round}`,
    `Nyitl-Iterations: ${iterations}`,
    `Nyitl-Tokens: ${usageValue(tokens, nullUsage.tokens, partialUsage.tokens, iterations)}`,
    `Nyitl-Cost-USD: ${usageValue(roundUsd(costUsd), nullUsage.costUsd, partialUsage.costUsd, iterations)}`,
  ];
  return `${header}\n\n${trailers.join('\n')}\n`;
}

/**
 * @param {{frontmatter: SpecFrontmatter, configTrailers: Record<string, string>, specId: string, round: number,
 *   verdict: 'pass'|'fail', note: string, by: string, reopened: string[]}} args
 * @returns {string}
 */
export function buildVerdictMessage({ frontmatter, configTrailers, specId, round, verdict, note, by, reopened }) {
  const scope = frontmatter.commit.scope;
  const action = verdict === 'pass' ? `verify ${specId}` : `reopen ${specId} after human verification`;
  const header = truncateHeader(`chore${scope ? `(${scope})` : ''}: ${action}`);
  const trailers = [
    ...trailerLines(configTrailers),
    `Nyitl-Spec: ${specId}`,
    `Nyitl-Round: ${round}`,
    `Nyitl-Verification: ${verdict}`,
    `Nyitl-Verified-By: ${by}`,
    ...reopened.map((id) => `Nyitl-Reopened: ${id}`),
  ];
  const body = note.trim() ? `${wrapText(note.trim())}\n\n` : '';
  return `${header}\n\n${body}${trailers.join('\n')}\n`;
}
