import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * Atomic JSON store helpers shared by every on-disk store (orders, chats,
 * messages, catalog, status-bridge state).
 *
 * The old writers called fs.writeFileSync(dest, ...) directly, so a crash or
 * power loss mid-write left a truncated file behind — and every loader caught
 * the parse error and silently started from an empty/default value, erasing
 * real data. These helpers make writes atomic (tmp file + fsync + rename,
 * keeping the previous good copy as `<file>.bak`) and make loads fail closed:
 * a corrupt main file falls back to `.bak`, and if the backup is unusable
 * too, readJsonWithBackup throws instead of returning empty/default data.
 */

export function backupPathFor(file) {
  return `${file}.bak`;
}

function fsyncDirBestEffort(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Best-effort only (some platforms/filesystems cannot fsync a directory).
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Atomically replaces `file` with `text`: write to a unique tmp file in the
 * same directory, fsync it, copy the current destination to `<file>.bak`
 * (best-effort), rename the tmp file over the destination, then fsync the
 * directory best-effort. A crash at any point leaves either the old or the
 * new complete file in place — never a partial one.
 */
export function atomicWriteText(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;

  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, String(text));
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  try { fs.closeSync(fd); } catch {}

  // Preserve the previous good copy before replacing it. Failure to refresh
  // the backup must never block the write itself.
  try {
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, backupPathFor(file));
    }
  } catch {}

  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  fsyncDirBestEffort(dir);
}

/** Atomically writes `data` as pretty-printed JSON. See atomicWriteText. */
export function atomicWriteJson(file, data) {
  atomicWriteText(file, JSON.stringify(data, null, 2));
}

function parseAndValidate(raw, file, source, isValid) {
  const parsed = JSON.parse(raw);
  if (isValid && !isValid(parsed)) {
    throw new Error(`${source} file ${file} failed shape validation`);
  }
  return parsed;
}

/**
 * Reads and parses a JSON store file.
 *
 * - Missing file (ENOENT) -> `fallbackForMissing` (a value, or a factory
 *   function returning one — use a factory for mutable defaults). This is
 *   the genuinely-new-install case.
 * - Corrupt/unparseable main file (or one failing the optional `isValid`
 *   shape predicate) -> parses `<file>.bak` instead, logging a warning.
 * - Both unusable -> throws a clear Error. Callers at startup should let
 *   this fail closed rather than serve empty/default data over real data.
 */
export function readJsonWithBackup(file, fallbackForMissing, isValid = null) {
  const fallback = () =>
    (typeof fallbackForMissing === 'function' ? fallbackForMissing() : fallbackForMissing);

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback();
    throw err;
  }

  try {
    return parseAndValidate(raw, file, 'Store', isValid);
  } catch (mainErr) {
    const bak = backupPathFor(file);
    try {
      const recovered = parseAndValidate(fs.readFileSync(bak, 'utf8'), bak, 'Backup', isValid);
      console.warn(
        `[atomicJson] ${file} is corrupt (${mainErr.message}); recovered from backup ${bak}.`
      );
      return recovered;
    } catch (bakErr) {
      throw new Error(
        `[atomicJson] Store file ${file} is corrupt (${mainErr.message}) and its backup ${bak} ` +
        `is unusable (${bakErr.message}). Refusing to start with empty/default data over a ` +
        `corrupt store; restore ${file} or ${bak} manually.`,
        { cause: bakErr }
      );
    }
  }
}
