/**
 * CodexMix rack MCP over stdio. Start with "node server.mjs".
 * rack_insert uses the companion Studio MCP client to add a new rack.
 * Other tools work with local module discovery and per-instance inboxes.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const PLUGIN_ROOTS = ['C:\\Program Files\\Common Files\\VST3', 'D:\\A_Mixtool\\Plugins'];
const STUDIO_CLIENT = 'D:\\A_Mixtool\\CodexMix\\studio\\cli-call.mjs';
const RACK_NAME = 'Codex Mix Rack';
const run = promisify(execFile);
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const id = z.string().regex(INSTANCE_ID).describe('Exact case-sensitive id from rack_instances.');
const pluginPath = z.string().max(32767).describe('Absolute .vst3 path copied from rack_plugins.');
const classId = z.string().trim().min(1).max(256).optional().describe('Exact classId returned by rack_classes for this module.');
const label = z.string().trim().max(100);
const page = {
  query: z.string().max(256).optional(),
  offset: z.int().min(0).max(2147483647).optional(),
  limit: z.int().min(1).max(1024).optional()
};
const index = z.int().min(0).max(2147483647).describe('Zero-based parameter index from rack_params.');
const change = z.strictObject({
  index,
  id: z.string().min(1).max(256).optional().describe('Parameter id from rack_params. Include it to verify that the index still points to this parameter.'),
  value: z.number().min(0).max(1).optional().describe('Normalized value between 0 and 1.'),
  text: z.string().trim().min(1).max(127).optional().describe('Display text in the format accepted by this plug-in.')
}).refine(c => (c.value !== undefined) !== (c.text !== undefined), 'Specify exactly one of value or text per change.');
const snapshotName = z.string().trim().min(1).max(100)
  .regex(/^[^\\/:*?"<>|#@,;^\x00-\x1f]+$/, 'Use a plain snapshot name without path separators.')
  .refine(name => !name.includes('..') && !name.endsWith('.') && !/^(con|nul|aux|prn|com[1-9]|lpt[1-9])(\.|$)/i.test(name), 'Invalid snapshot name.');

const key = file => process.platform === 'win32' ? file.replaceAll('/', '\\').toLowerCase() : file;
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);

async function readJson(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid rack message file.');
  const data = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!isObject(data)) throw new Error('Expected a JSON object from the rack.');
  return data;
}

async function directories(root) {
  try {
    if (!(await lstat(root)).isDirectory()) return [];
    return await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function liveInstances(root, onlyId, skip) {
  const live = [];
  for (const dir of await directories(root)) {
    if (!dir.isDirectory() || !INSTANCE_ID.test(dir.name) || skip?.has(dir.name)) continue;
    if (onlyId !== undefined && dir.name !== onlyId) continue;
    const status = path.join(root, dir.name, 'status.json');
    let state;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        state = await readJson(status);
        break;
      } catch {
        // Some hosts replace the heartbeat file between the stat and read.
        if (!attempt) await delay(15);
      }
    }
    if (state?.id !== dir.name) continue;
    const age = Date.now() - Number(state.timeMs);
    if (Number.isFinite(age) && age >= -1000 && age <= 8000) live.push(state);
  }
  return live;
}

// A package ending in .vst3 is a single module even if its Contents directory
// contains another .vst3. Never descend into junctions, links or bundles.
async function discover(roots) {
  const plugins = [];
  const skipped = [];
  async function visit(dir) {
    let entries;
    try {
      entries = await directories(dir);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTDIR'].includes(err.code)) throw err;
      skipped.push(dir);
      return;
    }
    for (const item of entries) {
      if (!item.isFile() && !item.isDirectory()) continue;
      const file = path.join(dir, item.name);
      if (/\.vst3$/i.test(item.name)) {
        if (/Codex Mix Rack\.vst3/i.test(item.name)) continue; // Hosting the rack inside itself is unsupported.
        plugins.push({ name: item.name.slice(0, -5), path: file, bundle: item.isDirectory() });
      } else if (item.isDirectory()) await visit(file);
    }
  }
  for (const root of roots) await visit(root);
  plugins.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return { plugins, skipped };
}

async function resolveModule(roots, requested) {
  // Never stat a caller-supplied path. Only use an item from a fresh scan.
  const { plugins } = await discover(roots);
  const match = plugins.find(p => key(p.path) === key(requested));
  if (!match || key(await realpath(match.path)) !== key(match.path)) {
    throw new Error('Path not allowed. Supply the exact path of a module returned by rack_plugins.');
  }
  return match.path;
}

async function removeOwnFile(file) {
  for (let i = 0; i < 4; i++) {
    try {
      await unlink(file);
      return;
    } catch (err) {
      if (err.code === 'ENOENT') return;
      if (!['EBUSY', 'EACCES', 'EPERM'].includes(err.code) || i === 3) {
        console.error('Could not clean up rack message', file, err.message);
        return;
      }
      await delay(25);
    }
  }
}

async function exchange(root, instance, payload, signal, timeoutMs) {
  if (!(await liveInstances(root, instance)).length) {
    throw new Error('No live rack with that exact id. Refresh rack_instances and confirm the target.');
  }
  const prefix = path.join(root, instance, randomUUID());
  const tmp = prefix + '.tmp';
  const req = prefix + '.req.json';
  const res = prefix + '.res.json';
  const deadline = performance.now() + timeoutMs;
  let parseFailedAt;
  try {
    await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
    signal?.throwIfAborted();
    await rename(tmp, req);
    while (performance.now() < deadline) {
      signal?.throwIfAborted();
      try {
        return await readJson(res);
      } catch (err) {
        if (err instanceof SyntaxError) {
          parseFailedAt ??= performance.now();
          if (performance.now() - parseFailedAt > 500) {
            throw new Error('Malformed rack reply. Check rack_status before retrying.');
          }
        } else if (!['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      }
      await delay(40, undefined, { signal });
    }
    throw new Error('Rack request timed out. Its outcome is unknown. Check rack_status and rack_params before retrying.');
  } finally {
    // Withdraw any unclaimed work. A rack may already have accepted it.
    await Promise.all([tmp, req, res].map(removeOwnFile));
  }
}

function result(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    ...(data.error ? { isError: true } : {})
  };
}

async function addRack(client, channel, signal) {
  const args = JSON.stringify({ channel, plugin: RACK_NAME });
  let stdout;
  try {
    ({ stdout } = await run(process.execPath, [client, 'live_add_plugin', args], {
      cwd: path.dirname(client), windowsHide: true, shell: false, signal, timeout: 20000
    }));
  } catch (err) {
    const detail = err.stderr?.trim() || err.stdout?.trim() || err.message;
    throw new Error('Studio live_add_plugin failed: ' + detail.slice(0, 2000));
  }
  const reply = JSON.parse(stdout.trim());
  if (reply?.error) throw new Error(String(reply.error));
  if (reply?.added !== RACK_NAME || reply?.channel?.toLowerCase() !== channel.toLowerCase()) {
    throw new Error('Studio did not confirm the requested channel and rack.');
  }
  return reply;
}

async function identifyRack(root, before, channel, signal, timeoutMs) {
  const seen = new Set();
  const deadline = performance.now() + timeoutMs;
  let stableSince;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const fresh = await liveInstances(root, undefined, before);
    for (const entry of fresh) seen.add(entry.id);
    if (seen.size > 1) throw new Error('Multiple new rack instances appeared. No rack was selected.');
    if (fresh.length === 1) {
      stableSince ??= performance.now();
      if (performance.now() - stableSince >= 450) {
        const entry = fresh[0];
        if (entry.track?.trim() && entry.track.trim().toLowerCase() !== channel.toLowerCase()) {
          throw new Error('New rack reports a different host track: ' + entry.track);
        }
        return entry.id;
      }
    } else stableSince = undefined;
    await delay(75, undefined, { signal });
  }
  throw new Error('No unique new live rack appeared before the discovery timeout.');
}

async function insertRack({ root, roots, studioClient, timeoutMs }, args, signal) {
  // Resolve the module before changing the song. The lock also serializes
  // inserts from other MCP sessions and independent CLI processes.
  const modulePath = await resolveModule(roots, args.path);
  const lock = path.join(path.dirname(root), '.rack-insert.lock');
  await mkdir(path.dirname(lock), { recursive: true });
  try {
    await writeFile(lock, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error('Another rack insertion holds ' + lock + '. Check rack_instances before trying again.');
  }
  const receipt = { channel: args.channel, stage: 'studio' };
  try {
    // Include stale folders so a resumed instance cannot become our target.
    const before = new Set((await directories(root)).map(entry => entry.name));
    receipt.studio = await addRack(studioClient, args.channel, signal);
    receipt.stage = 'identify';
    receipt.id = await identifyRack(root, before, args.channel, signal, timeoutMs ?? 8000);
    receipt.stage = 'load';
    receipt.load = await exchange(root, receipt.id,
      { op: 'load', path: modulePath, classId: args.classId }, signal, timeoutMs ?? 50000);
    if (receipt.load.error) throw new Error(String(receipt.load.error));
    receipt.stage = 'label';
    receipt.label = args.label ?? args.channel.slice(0, 100);
    const tagged = await exchange(root, receipt.id, { op: 'label', label: receipt.label }, signal, timeoutMs ?? 10000);
    if (tagged.error) throw new Error(String(tagged.error));
    if (tagged.label !== receipt.label) throw new Error('The rack did not confirm the requested label.');
    receipt.stage = 'complete';
    return receipt;
  } catch (err) {
    // Never retry the insertion or send live_undo automatically. A failure at
    // a later stage can leave a valid insert, or user edits may have intervened.
    return { ...receipt, error: err.message, recovery: 'Check rack_instances and the Studio insert list before retrying. A rack may already exist. No undo was sent.' };
  } finally {
    await removeOwnFile(lock);
  }
}

// Alternate roots and deadlines are only injected by in-process unit tests.
// There is no MCP tool or CLI option to extend the VST3 allowlist.
export function createServer({
  local = process.env.LOCALAPPDATA, roots = PLUGIN_ROOTS, timeoutMs, studioClient = STUDIO_CLIENT
} = {}) {
  if (!local || !path.isAbsolute(local)) throw new Error('LOCALAPPDATA must be an absolute path.');
  const root = path.join(local, 'CodexMix', 'Instances');
  const server = new McpServer({ name: 'codexmix-rack', version: '1.0.0' });
  function register(name, description, schema, readOnly, handler) {
    server.registerTool(name, {
      description, inputSchema: z.strictObject(schema),
      annotations: { readOnlyHint: readOnly, openWorldHint: false }
    }, async (args, extra) => {
      try {
        return result(await handler(args, extra.signal));
      } catch (err) {
        return result({ error: err.message || String(err) });
      }
    });
  }

  register('rack_instances', 'List racks with heartbeats in the last eight seconds. Target the exact id, never a label.',
    {}, true, async () => ({ instances: await liveInstances(root) }));

  register('rack_plugins', 'List local VST3 files and bundles in the two approved folders. Query matches a module path. Use rack_classes to find individual WaveShell products.',
    page, true, async ({ query = '', offset = 0, limit = 100 }) => {
      const { plugins, skipped } = await discover(roots);
      const found = plugins.filter(p => p.path.toLowerCase().includes(query.trim().toLowerCase()));
      return { plugins: found.slice(offset, offset + limit), total: found.length, offset, skipped };
    });

  register('rack_insert', 'Add one new Codex Mix Rack to an existing Studio Pro channel via live_add_plugin, load its effect, and label it. The label defaults to the channel name. Use a unique channel name and a path from rack_plugins. Use rack_load for existing racks. If this fails check the song before retrying.',
    { channel: z.string().trim().min(1).max(512), path: pluginPath, classId, label: label.optional() }, false,
    (args, signal) => insertRack({ root, roots, studioClient, timeoutMs }, args, signal));

  function routed(op, description, schema, readOnly) {
    register('rack_' + op.replace('list_classes', 'classes'), description, { id, ...schema }, readOnly,
      async ({ id: instance, ...args }, signal) => {
        if (op === 'snapshot' && args.action !== 'list' && !args.name) throw new Error('Saving or restoring requires a snapshot name.');
        if (op === 'set' && new Set(args.changes.map(c => c.index)).size !== args.changes.length) {
          throw new Error('Each parameter index must occur only once in changes.');
        }
        if (op === 'list_classes' || op === 'load') args.path = await resolveModule(roots, args.path);
        const timeout = timeoutMs ?? (['load', 'list_classes', 'snapshot'].includes(op) ? 50000 : 15000);
        return exchange(root, instance, { op, ...args }, signal, timeout);
      });
  }

  routed('list_classes', 'Ask a rack to enumerate the classes in one approved VST3 module. This loads native module code. Use the exact classId for multi-product bundles.',
    { path: pluginPath }, true);
  routed('load', 'Load a VST3 mono or stereo effect into this rack. Check status and snapshot any previous sound first. This can replace an existing effect.',
    { path: pluginPath, classId }, false);
  routed('status', 'Read the current state of exactly one rack from the running instance.', {}, true);
  routed('params', 'Read plug-in parameter indices, names, values and display text. Search by query or request a specific index. Page large lists.',
    { ...page, index: index.optional() }, true);
  routed('set', 'Set one or more parameters of the hosted effect. Pass the parameter id alongside each index when available. Use either normalized value or plug-in display text. Check rack_params afterwards.',
    { changes: z.array(change).min(1).max(1024) }, false);
  routed('label', 'Set a human-readable rack label. The id remains the tool target.',
    { label }, false);
  routed('snapshot', 'List, save or restore snapshots shared by all racks. Save and restore require a name. Saving replaces the snapshot of the same name. Restoring may replace the effect and settings.',
    { action: z.enum(['save', 'restore', 'list']), name: snapshotName.optional() }, false);
  routed('editor', 'Show or hide the hosted plug-in editor in the DAW.',
    { open: z.boolean() }, false);
  routed('measure', 'Arm an output WAV capture of this rack only. By default it waits for host playback. Set waitForPlay=false to start on the next processed audio block. Replaces the previous capture task status. Check rack_measure_result for progress.',
    { seconds: z.number().min(0.1).max(30), waitForPlay: z.boolean().default(true) }, false);
  routed('measure_result', 'Read capture progress and the completed capture path for offline audio analysis. This does not start a recording.',
    {}, true);
  return server;
}

if (process.argv[1] && key(path.resolve(process.argv[1])) === key(fileURLToPath(import.meta.url))) {
  await createServer().connect(new StdioServerTransport());
}
