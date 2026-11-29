// Spec index, GOAL.json and the dependency graph (design §5.8 and §5.10).
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSpec } from './spec-parser.mjs';

/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').Goal} Goal */
/** @typedef {Map<string, IndexedSpec>} SpecIndex */

export class GraphError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'GraphError';
  }
}

const EXCLUDED_DIRS = new Set(['personas', 'skills']);

/**
 * Repo-relative paths of every `*.md` under `dir`, sorted, skipping the excluded top-level folders.
 * @param {string} repoRoot
 * @param {string} dir
 * @param {boolean} top
 * @returns {Promise<string[]>}
 */
async function markdownFiles(repoRoot, dir, top) {
  const entries = await readdir(join(repoRoot, dir), { withFileTypes: true });
  /** @type {string[]} */
  const out = [];
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (top && EXCLUDED_DIRS.has(e.name)) continue;
      out.push(...(await markdownFiles(repoRoot, rel, false)));
    } else if (e.isFile() && e.name.endsWith('.md')) out.push(rel);
  }
  return out;
}

/**
 * Indexes every spec under `specsDir` by ID. Markdown without frontmatter is skipped.
 * @param {string} repoRoot
 * @param {string} specsDir Repo-relative.
 * @returns {Promise<SpecIndex>}
 */
export async function loadSpecIndex(repoRoot, specsDir) {
  specsDir = specsDir.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  let files;
  try {
    files = await markdownFiles(repoRoot, specsDir, true);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new GraphError(`the specs directory ${specsDir}/ does not exist (nyitl init creates it)`);
    throw e;
  }
  /** @type {SpecIndex} */
  const index = new Map();
  for (const path of files) {
    const text = await readFile(join(repoRoot, path), 'utf8');
    if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) continue;
    const parsed = parseSpec(text, { path });
    const id = parsed.frontmatter.id;
    const prev = index.get(id);
    if (prev) throw new GraphError(`duplicate spec id ${id} in ${prev.path} and ${path}`);
    index.set(id, { id, path, text, parsed });
  }
  return index;
}

/**
 * @param {string} repoRoot
 * @param {string} goalPath Repo-relative.
 * @returns {Promise<Goal>}
 */
export async function loadGoal(repoRoot, goalPath) {
  let text;
  try {
    text = await readFile(join(repoRoot, goalPath), 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') throw new GraphError(`${goalPath} does not exist`);
    throw e;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new GraphError(`${goalPath} is not valid JSON: ${/** @type {Error} */ (e).message}`);
  }
  const bad = (/** @type {string} */ m) => new GraphError(`${goalPath}: ${m}`);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad('the goal must be a JSON object');
  if (typeof raw.id !== 'string' || raw.id.trim() === '') throw bad('"id" must be a non-empty string');
  if (!Array.isArray(raw.specs) || raw.specs.some((/** @type {unknown} */ s) => typeof s !== 'string' || s.trim() === '')) throw bad('"specs" must be an array of spec ids');
  if (new Set(raw.specs).size !== raw.specs.length) throw bad('"specs" lists a spec twice');
  if (raw.title !== undefined && typeof raw.title !== 'string') throw bad('"title" must be a string');
  /** @type {Goal} */
  const goal = { id: raw.id, specs: [...raw.specs] };
  if (raw.title !== undefined) goal.title = raw.title;
  if (raw.budget !== undefined) {
    const b = raw.budget;
    if (typeof b !== 'object' || b === null || Array.isArray(b)) throw bad('"budget" must be an object');
    /** @type {Record<string, number|null>} */
    const budget = {};
    for (const [k, v] of Object.entries(b)) {
      if (k !== 'max_tokens' && k !== 'max_usd') throw bad(`unknown budget key "${k}"`);
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) throw bad(`budget.${k} must be a positive number or null`);
      budget[k] = v;
    }
    goal.budget = budget;
  }
  return goal;
}

/**
 * @param {SpecIndex} index
 * @param {string} id
 */
const depsOf = (index, id) => index.get(id)?.parsed.frontmatter.depends_on ?? [];

/**
 * @param {SpecIndex} index
 * @param {string} id
 */
const statusOf = (index, id) => index.get(id)?.parsed.frontmatter.status;

/**
 * Every spec `id` depends on, directly or through other specs. On a cycle
 * through `id`, the result contains `id` itself.
 * @param {SpecIndex} index
 * @param {string} id
 * @returns {Set<string>}
 */
export function transitiveDeps(index, id) {
  const seen = new Set();
  const stack = [...depsOf(index, id)];
  while (stack.length) {
    const d = /** @type {string} */ (stack.pop());
    if (seen.has(d)) continue;
    seen.add(d);
    stack.push(...depsOf(index, d));
  }
  return seen;
}

/**
 * Throws a GraphError on unknown IDs, master specs in the goal or as dependencies, and cycles.
 * @param {SpecIndex} index
 * @param {Goal} goal
 */
export function validateGraph(index, goal) {
  for (const id of goal.specs) {
    const s = index.get(id);
    if (!s) throw new GraphError(`the goal ${goal.id} lists ${id}, which is not in the spec index`);
    if (s.parsed.frontmatter.kind === 'master') throw new GraphError(`the goal ${goal.id} lists ${id}, a master spec, which is never executed`);
  }
  // Every spec reachable from the goal through depends_on.
  const seen = new Set();
  const stack = [...goal.specs];
  while (stack.length) {
    const id = /** @type {string} */ (stack.pop());
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of depsOf(index, id)) {
      const d = index.get(dep);
      if (!d) throw new GraphError(`${id} depends on ${dep}, which is not in the spec index`);
      if (d.parsed.frontmatter.kind === 'master') throw new GraphError(`${id} depends on ${dep}, a master spec, which cannot be a dependency`);
      stack.push(dep);
    }
  }
  /** @type {Map<string, 'visiting'|'done'>} */
  const mark = new Map();
  /** @type {string[]} */
  const path = [];
  /** @param {string} id */
  const visit = (id) => {
    if (mark.get(id) === 'done') return;
    if (mark.get(id) === 'visiting') {
      const cycle = [...path.slice(path.indexOf(id)), id];
      throw new GraphError(`dependency cycle: ${cycle.join(' -> ')}`);
    }
    mark.set(id, 'visiting');
    path.push(id);
    for (const dep of depsOf(index, id)) visit(dep);
    path.pop();
    mark.set(id, 'done');
  };
  for (const id of [...seen].sort()) visit(id);
}

/**
 * Kahn's algorithm over `ids`, ties broken by ID. Ordering constraints that
 * pass through specs outside `ids` are kept.
 * @param {SpecIndex} index
 * @param {string[]} ids
 * @returns {string[]}
 */
export function topoOrder(index, ids) {
  const set = new Set(ids);
  /** @type {Map<string, number>} */
  const indegree = new Map();
  /** @type {Map<string, string[]>} */
  const dependents = new Map();
  for (const id of set) {
    const deps = [...transitiveDeps(index, id)].filter((d) => set.has(d));
    indegree.set(id, deps.length);
    for (const d of deps) dependents.set(d, [...(dependents.get(d) ?? []), id]);
  }
  const ready = [...set].filter((id) => indegree.get(id) === 0).sort();
  /** @type {string[]} */
  const out = [];
  while (ready.length) {
    const id = /** @type {string} */ (ready.shift());
    out.push(id);
    for (const dep of dependents.get(id) ?? []) {
      const n = /** @type {number} */ (indegree.get(dep)) - 1;
      indegree.set(dep, n);
      if (n === 0) {
        ready.push(dep);
        ready.sort();
      }
    }
  }
  if (out.length !== set.size) throw new GraphError(`dependency cycle among ${[...set].filter((id) => !out.includes(id)).join(', ')}`);
  return out;
}

/**
 * @param {SpecIndex} index
 * @param {string} id
 */
const unmetDeps = (index, id) => [...transitiveDeps(index, id)].filter((d) => !['built', 'done'].includes(statusOf(index, d) ?? '')).sort();

/**
 * The first `ready` goal spec, in topological order, whose dependencies (transitively) are all `built` or `done`.
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @param {{targetSpec?: string|null}} opts
 * @returns {string|null}
 */
export function nextRunnable(index, goal, { targetSpec = null } = {}) {
  const ids = targetSpec !== null && targetSpec !== undefined ? goal.specs.filter((id) => id === targetSpec) : goal.specs;
  for (const id of topoOrder(index, ids)) {
    if (statusOf(index, id) === 'ready' && unmetDeps(index, id).length === 0) return id;
  }
  return null;
}

/**
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @returns {'done'|'awaiting-verification'|'idle'}
 */
export function goalStatusFromSpecs(index, goal) {
  const statuses = goal.specs.map((id) => statusOf(index, id));
  if (statuses.length > 0 && statuses.every((s) => s === 'done')) return 'done';
  if (statuses.some((s) => s === 'built')) return 'awaiting-verification';
  return 'idle';
}

/**
 * Goal specs that depend on `specId`, directly or transitively, in topological order.
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @param {string} specId
 * @returns {string[]}
 */
export function dependentsOf(index, goal, specId) {
  const found = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of index.keys()) {
      if (found.has(id) || id === specId) continue;
      if (depsOf(index, id).some((d) => d === specId || found.has(d))) {
        found.add(id);
        changed = true;
      }
    }
  }
  return topoOrder(index, goal.specs.filter((id) => found.has(id)));
}

/**
 * Human-readable reasons why goal specs cannot run, e.g. `SPEC-005 waits for SPEC-004 (draft)`.
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @returns {string[]}
 */
export function explainBlocked(index, goal) {
  /** @type {string[]} */
  const out = [];
  for (const id of topoOrder(index, goal.specs)) {
    const status = statusOf(index, id);
    if (status === 'draft') out.push(`${id} is draft`);
    else if (status === 'ready') {
      const waiting = unmetDeps(index, id);
      if (waiting.length) out.push(`${id} waits for ${waiting.map((d) => `${d} (${statusOf(index, d) ?? 'unknown'})`).join(', ')}`);
    }
  }
  return out;
}
