// Verified saves on the single-slot Studio Pro bridge. Never trigger Save As.
import { openSync, closeSync, fstatSync, readFileSync, readdirSync, copyFileSync, constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { sleep } from './settle.js';

export function songPath(doc) {
  const f = doc.fileUrl ? fileURLToPath(doc.fileUrl) : doc.file;
  if (!f || !/\.song$/i.test(f)) throw new Error('Open a named .song first. No Save As dialog was opened.');
  return resolve(f);
}

export function checkSong(doc, expected) {
  const path = songPath(doc);
  if (expected && resolve(expected) !== path) throw new Error('Active song changed. Expected ' + expected + ', found ' + path);
  if (doc.transport?.recording) throw new Error('Stop recording before saving or exporting.');
  return path;
}

export function inspectSong(path) {
  const fd = openSync(path, 'r');
  try {
    const pre = fstatSync(fd, { bigint: true });
    const bytes = readFileSync(fd);
    const post = fstatSync(fd, { bigint: true });
    if (pre.mtimeNs !== post.mtimeNs || pre.size !== BigInt(bytes.length) || pre.size !== post.size)
      throw new Error('Song is still being written');
    const files = unzipSync(bytes, { filter: e => e.name === 'Song/song.xml' || e.name === 'metainfo.xml' });
    if (!files['Song/song.xml']?.length || !files['metainfo.xml']?.length) throw new Error('Incomplete .song archive');
    return { file: path, bytes: bytes.length, mtimeNs: post.mtimeNs.toString(), sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { closeSync(fd); }
}

export function validStem(s) {
  if (!s || s.length > 160 || /[\x00-\x1f<>:"/\\|?*]/.test(s) || /[. ]$/.test(s) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(s))
    throw new Error('Choose a simple file name without path components.');
  return s;
}

function history(path) {
  const folder = join(dirname(path), 'History');
  try {
    return readdirSync(folder).filter(n => /\.song$/i.test(n)).map(n => join(folder,n));
  } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

const canSave = async call => (await call('command', { category: 'File', name: 'Save', checkOnly: true })).enabled;
export async function saveSong(call, { new_version = false, expected_file, copy_name } = {}, { waitMs = 8000, settleMs = 150 } = {}) {
  if (copy_name && new_version) throw new Error('Use copy_name or new_version, not both.');
  const path = checkSong(await call('song'), expected_file);
  const copy = copy_name && join(dirname(path), validStem(copy_name.replace(/\.song$/i, '')) + '.song');
  const initial = inspectSong(path);
  const oldVersions = new_version ? new Set(history(path)) : null;
  let write = new_version || await canSave(call);
  // The host may finish a parameter edit on the next idle tick.
  if (!write) {
    await sleep(settleMs);
    write = await canSave(call);
  }
  let receipt;
  if (write) {
    checkSong(await call('song'), path);
    const response = await call('save', { newVersion: new_version }, { timeoutMs: 90000 });
    if (!response?.executed) throw new Error('Save command was refused. No save was verified.');
    const until = Date.now() + waitMs;
    let failure = 'No changed file or new version was found.';
    do {
      await sleep(settleMs);
      try {
        const candidates = new_version ? history(path).filter(f => !oldVersions.has(f)) : [path];
        if (candidates.length > 1) throw new Error('More than one new version was written.');
        if (!candidates.length) continue;
        const next = inspectSong(candidates[0]);
        if (!new_version && next.sha256 === initial.sha256 && next.mtimeNs === initial.mtimeNs) continue;
        await sleep(settleMs);
        const last = inspectSong(next.file);
        if (last.sha256 === next.sha256 && last.mtimeNs === next.mtimeNs) { receipt = last; break; }
      } catch (e) { failure = e.message; }
    } while (Date.now() < until);
    if (!receipt) throw new Error('Save could not be verified. ' + failure + ' Inspect the document before retrying.');
  } else {
    receipt = inspectSong(path);
    if (receipt.sha256 !== initial.sha256) throw new Error('The song changed on disk during the clean check.');
  }
  checkSong(await call('song'), path);
  if (!new_version && await canSave(call)) throw new Error('There are still pending changes. Save was not verified.');
  const result = { executed: !!write, state: new_version ? 'version' : write ? 'saved' : 'unchanged', verified: true, ...receipt };
  if (copy) {
    copyFileSync(path, copy, constants.COPYFILE_EXCL);
    const backup = inspectSong(copy);
    if (backup.sha256 !== receipt.sha256) throw new Error('Snapshot differs from the verified save: ' + copy);
    result.copy = copy;
  }
  return result;
}
