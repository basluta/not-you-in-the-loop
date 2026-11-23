// Atomic writes: a temp file in the same directory, then rename (design §5.5 step 8).
import { mkdir, writeFile, rename, rm, readFile } from 'node:fs/promises';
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
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(path, value) {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * The parsed JSON at `path`, or null when the file does not exist.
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
  return JSON.parse(text);
}
