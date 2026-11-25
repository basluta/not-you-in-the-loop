// Atomic writes: a temp file in the same directory, flushed, then renamed
// over the target (design §5.5 step 8).
import { mkdir, open, rename, rm, readFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * @param {string} path
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(path, text) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fh = await open(tmp, 'wx');
    try {
      await fh.writeFile(text);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(path, value) {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new TypeError(`cannot write ${path}: the value is not JSON-serializable`);
  await writeFileAtomic(path, `${json}\n`);
}

/**
 * The parsed JSON at `path`, or null when the file does not exist. A parse
 * error names the file.
 * @param {string} path
 * @returns {Promise<any|null>}
 */
export async function readJsonOrNull(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new SyntaxError(`${path} is not valid JSON: ${/** @type {Error} */ (e).message}`);
  }
}
