// Spec parser (design §5.1): YAML frontmatter, EARS requirements, the human
// verification section, and the one-line `status:` rewrite.
import YAML from 'yaml';
import { validatePattern, GlobError } from './glob.mjs';
import { budgetValueError, trailerError } from './config.mjs';

/** @typedef {import('./types.mjs').ParsedSpec} ParsedSpec */
/** @typedef {import('./types.mjs').SpecFrontmatter} SpecFrontmatter */
/** @typedef {import('./types.mjs').SpecStatus} SpecStatus */
/** @typedef {import('./types.mjs').Requirement} Requirement */
/** @typedef {import('./types.mjs').EarsKind} EarsKind */

export class SpecParseError extends Error {
  /**
   * @param {string} message
   * @param {string|null} field The offending field path, e.g. `scope.allow`.
   * @param {string[]} [errors] Every error found, the first one included.
   */
  constructor(message, field, errors) {
    super(message);
    this.name = 'SpecParseError';
    /** @type {string|null} */
    this.field = field;
    /** @type {string[]} */
    this.errors = errors ?? [message];
  }
}

const STATUSES = ['draft', 'ready', 'built', 'done'];
const KINDS = ['task', 'master'];
const COMMIT_TYPES = ['feat', 'fix', 'refactor', 'docs', 'style', 'test', 'chore', 'perf', 'build', 'ci'];
const STATUS_LINE = /^(status[ \t]*:[ \t]+)(['"]?)([a-z]+)\2([ \t]+#.*|[ \t]*)$/;

/**
 * Splits a spec into its frontmatter source and body, both with `\n` line endings.
 * @param {string} text
 */
function splitFrontmatter(text) {
  const stripped = text.startsWith('\uFEFF') ? text.slice(1) : text;
  /** @type {'\n'|'\r\n'} */
  const eol = stripped.includes('\r\n') ? '\r\n' : '\n';
  const lines = stripped.replace(/\r\n/g, '\n').split('\n');
  if (lines[0].trimEnd() !== '---') throw new SpecParseError('a spec must start with a --- frontmatter block', null);
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (end < 0) throw new SpecParseError('the frontmatter block is not closed with ---', null);
  return { yaml: lines.slice(1, end).join('\n'), body: lines.slice(end + 1).join('\n'), eol };
}

/** @param {unknown} v */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * @param {Record<string, any>} raw
 * @param {(field: string, message: string) => void} err
 * @returns {SpecFrontmatter}
 */
function checkFrontmatter(raw, err) {
  /**
   * @param {unknown} v
   * @param {string} field
   * @param {boolean} globs
   * @returns {string[]}
   */
  const stringList = (v, field, globs) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) {
      err(field, `${field} must be a list of strings`);
      return [];
    }
    if (globs) {
      for (const p of v) {
        try {
          validatePattern(p);
        } catch (e) {
          if (!(e instanceof GlobError)) throw e;
          err(field, `${field}: ${e.message}`);
        }
      }
    }
    return v;
  };

  const id = raw.id;
  if (typeof id !== 'string' || !/^SPEC-\d{3}$/.test(id)) err('id', `id must look like SPEC-001, got ${JSON.stringify(id)}`);
  if (typeof raw.title !== 'string' || raw.title.trim() === '') err('title', 'title must be a non-empty string');
  else if (/[\u0000-\u001f\u007f]/.test(raw.title)) err('title', 'title must be one line of printable text: it ends up in the commit header');
  const kind = raw.kind ?? 'task';
  if (!KINDS.includes(kind)) err('kind', `kind must be one of ${KINDS.join(', ')}, got ${JSON.stringify(kind)}`);
  const status = raw.status ?? undefined;
  if (status === undefined) {
    if (kind === 'task') err('status', `status is required for a task spec (${STATUSES.join(' | ')})`);
  } else if (!STATUSES.includes(status)) {
    err('status', `status must be one of ${STATUSES.join(', ')}, got ${JSON.stringify(status)}`);
  }

  const dependsOn = stringList(raw.depends_on, 'depends_on', false);
  for (const d of dependsOn) if (!/^SPEC-\d{3}$/.test(d)) err('depends_on', `depends_on has an invalid spec id: ${d}`);
  const contextFiles = stringList(raw.context_files, 'context_files', true);

  const commitRaw = raw.commit ?? {};
  /** @type {SpecFrontmatter['commit']} */
  const commit = { type: 'feat', trailers: {} };
  if (!isObject(commitRaw)) err('commit', 'commit must be a mapping');
  else {
    const type = commitRaw.type ?? 'feat';
    if (!COMMIT_TYPES.includes(type)) err('commit.type', `commit.type must be one of ${COMMIT_TYPES.join('|')}, got ${JSON.stringify(type)}`);
    commit.type = type;
    if (commitRaw.scope !== undefined && commitRaw.scope !== null) {
      if (typeof commitRaw.scope !== 'string' || commitRaw.scope.trim() === '') err('commit.scope', 'commit.scope must be a non-empty string');
      else if (/[\u0000-\u001f\u007f()]/.test(commitRaw.scope)) err('commit.scope', 'commit.scope must fit inside type(scope): printable text, no parentheses');
      else commit.scope = commitRaw.scope;
    }
    const trailers = commitRaw.trailers ?? {};
    if (!isObject(trailers)) err('commit.trailers', 'commit.trailers must map trailer names to strings');
    else {
      const bad = Object.entries(trailers).map(([k, v]) => trailerError(k, v)).filter(Boolean);
      for (const why of bad) err('commit.trailers', `commit.trailers: ${why}`);
      if (bad.length === 0) commit.trailers = trailers;
    }
  }

  const scopeRaw = raw.scope ?? {};
  if (!isObject(scopeRaw)) err('scope', 'scope must be a mapping');
  const scopeObj = isObject(scopeRaw) ? scopeRaw : {};
  const scope = {
    allow: stringList(scopeObj.allow, 'scope.allow', true),
    deny: stringList(scopeObj.deny, 'scope.deny', true),
    locked: stringList(scopeObj.locked, 'scope.locked', true),
  };
  const allowWellTyped = isObject(scopeRaw) && (scopeObj.allow === undefined || scopeObj.allow === null
    || (Array.isArray(scopeObj.allow) && scopeObj.allow.every((/** @type {unknown} */ s) => typeof s === 'string')));
  if (kind === 'task' && status !== undefined && status !== 'draft' && allowWellTyped && scope.allow.length === 0) {
    err('scope.allow', 'scope.allow must list at least one path once the spec is not a draft');
  }

  const verifyRaw = raw.verify ?? {};
  /** @type {SpecFrontmatter['verify']} */
  const verify = {};
  if (!isObject(verifyRaw)) err('verify', 'verify must be a mapping');
  else {
    for (const key of /** @type {const} */ (['test', 'typecheck'])) {
      const v = verifyRaw[key];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string' || v.trim() === '') err(`verify.${key}`, `verify.${key} must be a non-empty command string`);
      else verify[key] = v;
    }
  }

  const budgetRaw = raw.budget ?? {};
  /** @type {Record<string, number>} */
  const budget = {};
  if (!isObject(budgetRaw)) err('budget', 'budget must be a mapping');
  else {
    for (const [k, v] of Object.entries(budgetRaw)) {
      const why = budgetValueError(k, v);
      if (why) err(`budget.${k}`, `budget: ${why}`);
      else budget[k] = v;
    }
  }

  return {
    id,
    title: raw.title,
    kind,
    ...(status === undefined ? {} : { status }),
    depends_on: dependsOn,
    context_files: contextFiles,
    commit,
    scope,
    verify,
    budget,
  };
}

/**
 * Marks the lines that belong to fenced code blocks (``` or ~~~, CommonMark
 * rules), fence lines included, so examples never count as spec structure.
 * @param {string[]} lines
 * @returns {boolean[]}
 */
function fenceMask(lines) {
  /** @type {boolean[]} */
  const mask = [];
  /** @type {string|null} */
  let open = null;
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open !== null) {
      mask.push(true);
      if (m && m[1][0] === open[0] && m[1].length >= open.length && m[2].trim() === '') open = null;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      mask.push(true);
      open = m[1];
    } else mask.push(false);
  }
  return mask;
}

/** A line that starts a new Markdown block: heading, bold label, fence, list item or quote. */
const BLOCK_START = /^(?:#|\*\*[^*]+:\*\*|\s*(?:`{3,}|~{3,})|\s*(?:[-*+]|\d+\.)\s|>)/;

/**
 * @param {string} beforeShall
 * @returns {EarsKind}
 */
function classify(beforeShall) {
  /** @type {EarsKind[]} */
  const found = [];
  if (/\bWHEN\b/i.test(beforeShall)) found.push('event');
  if (/\bWHILE\b/i.test(beforeShall)) found.push('state');
  if (/\bIF\b[\s\S]*\bTHEN\b/i.test(beforeShall)) found.push('unwanted');
  if (/\bWHERE\b/i.test(beforeShall)) found.push('optional');
  if (found.length === 0) return 'ubiquitous';
  return found.length === 1 ? found[0] : 'complex';
}

/**
 * @param {string} body
 * @param {string|null} specNumber
 * @param {(field: string, message: string) => void} err
 * @returns {Requirement[]}
 */
function parseRequirements(body, specNumber, err) {
  const lines = body.split('\n');
  const fenced = fenceMask(lines);
  /** @type {Requirement[]} */
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const m = /^\s*[-*]\s+\*\*(REQ-[^*]*)\*\*\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const id = m[1];
    let text = m[2];
    // Indented continuation lines belong to the same list item.
    while (i + 1 < lines.length && !fenced[i + 1] && /^\s+\S/.test(lines[i + 1]) && !/^\s*[-*]\s/.test(lines[i + 1])) {
      text += ` ${lines[++i].trim()}`;
    }
    text = text.trim();
    const idMatch = /^REQ-(\d{3})-(\d{2})$/.exec(id);
    if (!idMatch) {
      err('requirements', `${id}: a requirement ID must look like REQ-001-01`);
      continue;
    }
    if (specNumber !== null && idMatch[1] !== specNumber) {
      err('requirements', `${id}: the ID prefix must match the spec number ${specNumber}`);
    }
    if (seen.has(id)) err('requirements', `${id}: duplicate requirement ID`);
    seen.add(id);
    let tracedTo = null;
    const tag = /\s*\[(core|SPEC-\d{3})\]$/.exec(text);
    if (tag) {
      tracedTo = tag[1];
      text = text.slice(0, tag.index).trim();
    }
    const shall = /\bSHALL\b/i.exec(text);
    if (!shall) {
      err('requirements', `${id}: a requirement must contain SHALL`);
      continue;
    }
    out.push({ id, kind: classify(text.slice(0, shall.index)), text, tracedTo });
  }
  return out;
}

/**
 * @param {string} body
 * @returns {{count: number, section: {objective: string|null, text: string, hasTodo: boolean}|null}}
 */
function findHumanVerification(body) {
  const lines = body.split('\n');
  const fenced = fenceMask(lines);
  const heads = lines.flatMap((l, i) => (!fenced[i] && /^##\s+human verification\s*$/i.test(l) ? [i] : []));
  if (heads.length === 0) return { count: 0, section: null };
  const start = heads[0];
  let end = lines.findIndex((l, i) => i > start && !fenced[i] && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  const sectionLines = lines.slice(start, end);
  const sectionFenced = fenced.slice(start, end);
  while (sectionLines.length && sectionLines[sectionLines.length - 1].trim() === '') sectionLines.pop();
  /** @type {string|null} */
  let objective = null;
  const at = sectionLines.findIndex((l, i) => !sectionFenced[i] && l.startsWith('**Objective:**'));
  if (at >= 0) {
    const parts = [sectionLines[at].slice('**Objective:**'.length).trim()];
    for (let i = at + 1; i < sectionLines.length; i++) {
      const l = sectionLines[i];
      if (l.trim() === '' || sectionFenced[i] || BLOCK_START.test(l)) break;
      parts.push(l.trim());
    }
    objective = parts.filter(Boolean).join(' ');
  }
  const text = sectionLines.join('\n');
  return { count: heads.length, section: { objective, text, hasTodo: text.includes('TODO(human)') } };
}

/**
 * Parses and validates a spec. Throws SpecParseError naming the first offending field.
 * @param {string} text
 * @param {{path?: string}} [opts]
 * @returns {ParsedSpec}
 */
export function parseSpec(text, opts = {}) {
  const where = opts.path ? `${opts.path}: ` : '';
  /** @type {{field: string, message: string}[]} */
  const errors = [];
  /** @param {string} field @param {string} message */
  const err = (field, message) => errors.push({ field, message });

  let split;
  try {
    split = splitFrontmatter(text);
  } catch (e) {
    if (e instanceof SpecParseError) throw new SpecParseError(`${where}${e.message}`, null);
    throw e;
  }
  const { yaml, body, eol } = split;
  let raw;
  try {
    raw = YAML.parse(yaml);
  } catch (e) {
    throw new SpecParseError(`${where}invalid YAML frontmatter: ${/** @type {Error} */ (e).message}`, null);
  }
  if (!isObject(raw)) throw new SpecParseError(`${where}the frontmatter must be a YAML mapping`, null);

  const frontmatter = checkFrontmatter(raw, err);
  // Whatever YAML accepts here, rewriteStatusLine must find it again later.
  if (frontmatter.status !== undefined && STATUSES.includes(frontmatter.status)) {
    const lines = yaml.split('\n').map((l) => STATUS_LINE.exec(l)).filter((m) => m !== null);
    if (lines.length !== 1 || lines[0][3] !== frontmatter.status) {
      err('status', 'status must sit on a line of its own, `status: <value>`, so nyitl can update it');
    }
  }
  const specNumber = typeof frontmatter.id === 'string' ? (/^SPEC-(\d{3})$/.exec(frontmatter.id)?.[1] ?? null) : null;
  const requirements = parseRequirements(body, specNumber, err);

  const hv = findHumanVerification(body);
  const enforced = frontmatter.kind === 'task' && ['ready', 'built', 'done'].includes(frontmatter.status ?? '');
  if (enforced) {
    const st = frontmatter.status;
    if (hv.count === 0) err('humanVerification', `a ${st} spec needs a "## Human verification" section`);
    else if (hv.count > 1) err('humanVerification', `the "## Human verification" heading appears ${hv.count} times`);
    if (hv.section && !hv.section.objective) err('humanVerification', 'the human verification section needs an "**Objective:**" line with text');
    if (hv.section?.hasTodo) err('humanVerification', `a ${st} spec cannot keep TODO(human) in its human verification section`);
  }

  if (errors.length) {
    const messages = errors.map((e) => `${where}${e.message}`);
    throw new SpecParseError(messages.join('\n'), errors[0].field, messages);
  }

  const humanVerification = hv.section?.objective ? { objective: hv.section.objective, text: hv.section.text } : null;
  return { frontmatter, requirements, humanVerification, body, eol };
}

/**
 * Rewrites only the frontmatter `status:` line from `from` to `to`, keeping
 * everything else (BOM, line endings, quotes, comments) byte for byte.
 * @param {string} text
 * @param {SpecStatus} from
 * @param {SpecStatus} to
 * @returns {string}
 */
export function rewriteStatusLine(text, from, to) {
  if (!STATUSES.includes(to)) throw new SpecParseError(`cannot set status to ${JSON.stringify(to)}`, 'status');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const parts = text.slice(bom.length).split(/(\r?\n)/);
  if (parts[0].trimEnd() !== '---') throw new SpecParseError('a spec must start with a --- frontmatter block', null);
  let found = -1;
  /** @type {RegExpExecArray|null} */
  let match = null;
  let closed = false;
  for (let i = 2; i < parts.length; i += 2) {
    if (parts[i].trimEnd() === '---') {
      closed = true;
      break;
    }
    const m = STATUS_LINE.exec(parts[i]);
    if (m) {
      if (found >= 0) throw new SpecParseError('the frontmatter has more than one status line', 'status');
      found = i;
      match = m;
    }
  }
  if (!closed) throw new SpecParseError('the frontmatter block is not closed with ---', null);
  if (found < 0 || !match) throw new SpecParseError('the frontmatter has no status line', 'status');
  if (match[3] !== from) throw new SpecParseError(`expected status ${from}, found ${match[3]}`, 'status');
  parts[found] = `${match[1]}${match[2]}${to}${match[2]}${match[4]}`;
  return bom + parts.join('');
}
