// Client side of the file mailbox (see device/StudioOneMCP/BridgeComponent.js).
import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mailboxDir } from './paths.js';
import { nudge as midiNudge } from './midi.js';

const RENUDGE_MS = 150;

const readJson = (p) => {
  try {
    // Studio One's createTextFile writes a UTF-8 BOM.
    return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};

// The bridge only runs when nudged, so status.json says whether it has loaded,
// not whether it is alive; call('ping') is the liveness check.
export function bridgeStatus(dir = mailboxDir) {
  const s = readJson(join(dir, 'status.json'));
  if (!s) return { loaded: false, reason: 'No status.json yet — is the MCP Bridge device added in Studio One (Studio One → Preferences / Options → External Devices)?' };
  if (s.closed) return { loaded: false, reason: 'Studio One closed the bridge (song or app closed).', ...s };
  return { loaded: true, ...s };
}

let queue = Promise.resolve();

// Reserve the single request slot across an entire save or render, including
// time spent waiting for Studio Pro to open/close the temporary document.
// Other stdio server instances must also respect the reservation.
const owner = new AsyncLocalStorage();
export async function withMailbox(task, dir = mailboxDir) {
  const lock = join(dir, 'transaction.json');
  if (owner.getStore() === lock) return task();
  mkdirSync(dir,{recursive:true});
  const token = randomUUID();
  try {
    writeFileSync(lock, JSON.stringify({pid:process.pid,token}), {flag:'wx'});
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const other = readJson(lock);
    throw new Error('Studio Pro mailbox busy (PID '+(other?.pid ?? 'unknown')+'). Wait for the active operation. If the owner exited, inspect Studio Pro before removing '+lock);
  }
  try {
    return await owner.run(lock, task);
  } finally {
    if (readJson(lock)?.token === token) unlinkSync(lock);
  }
}

// One request in flight at a time: the mailbox has a single slot.
export function call(op, args = {}, { timeoutMs = 5000, dir = mailboxDir, nudge = midiNudge } = {}) {
  const run = () => withMailbox(async () => {
    const status = bridgeStatus(dir);
    if (!status.loaded) throw new Error(`Studio One bridge not loaded: ${status.reason}`);
    mkdirSync(dir, { recursive: true });
    const id = randomUUID();
    const tmp = join(dir, `request.${id}.tmp`);
    writeFileSync(tmp, JSON.stringify({ id, op, args }) + '\n');
    renameSync(tmp, join(dir, 'request.json'));
    // A stale destructive request can replay on the next device initialization.
    const retire = () => {
      const file = join(dir,'request.json');
      if (readJson(file)?.id === id) {
        try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    };
    const deadline = Date.now() + timeoutMs;
    let lastNudge = 0;
    let nudgeError = null;
    while (Date.now() < deadline) {
      if (Date.now() - lastNudge >= RENUDGE_MS) {
        // Best-effort: on Studio Pro 8 the device's own surface timer polls the
        // mailbox, so a missing MIDI loopback is not fatal — the response still
        // arrives within the timer interval. The nudge only speeds older Studio
        // One versions (5/6) that have no script timer.
        try { nudge(); } catch (e) { nudgeError = e; }
        lastNudge = Date.now();
      }
      await new Promise((r) => setTimeout(r, 20));
      const res = readJson(join(dir, 'response.json'));
      if (res && res.id === id) {
        retire();
        if (!res.ok) throw new Error(`Studio One: ${res.error}`);
        return res.result;
      }
    }
    retire();
    throw new Error(
      `Studio One did not answer "${op}" within ${timeoutMs}ms. Check for a dialog or a pending render before retrying. Is the MCP Bridge device loaded?` +
        (nudgeError ? ` (MIDI nudge unavailable — ${nudgeError.message} — relying on the device's surface timer.)` : ''),
    );
  }, dir);
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}
