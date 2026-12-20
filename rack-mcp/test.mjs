/**
 * Protocol and file transport tests. Each test has an isolated temporary
 * LOCALAPPDATA under this directory. No DAW or VST3 binary is launched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './server.mjs';

const id = 'rack_Abc-01';
const expected = [
  'rack_instances', 'rack_plugins', 'rack_classes', 'rack_load', 'rack_status',
  'rack_params', 'rack_set', 'rack_label', 'rack_snapshot', 'rack_editor',
  'rack_measure', 'rack_measure_result', 'rack_insert'
];

async function fixture(t, timeoutMs = 2000) {
  const local = await mkdtemp(path.join(import.meta.dirname, '.test-'));
  t.after(async () => {
    assert.equal(path.dirname(local), import.meta.dirname);
    assert.ok(path.basename(local).startsWith('.test-'));
    await rm(local, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(local, 'CodexMix', 'Instances');
  const instance = path.join(root, id);
  const moduleDir = path.join(local, 'allowed');
  const file = path.join(moduleDir, 'One.vst3');
  const bundle = path.join(moduleDir, 'WaveShell.vst3');
  const inner = path.join(bundle, 'Contents', 'x86_64-win');
  await mkdir(inner, { recursive: true });
  await writeFile(path.join(inner, 'Inner.vst3'), '');
  await writeFile(file, '');
  await writeFile(path.join(moduleDir, 'Codex Mix Rack.vst3'), '');
  const studioClient = path.join(local, 'mock-studio.mjs');
  await writeFile(studioClient, [
    "import { mkdir, writeFile } from 'node:fs/promises';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    "import assert from 'node:assert/strict';",
    "const [tool, args] = process.argv.slice(2);",
    "assert.equal(tool, 'live_add_plugin');",
    "const {channel, plugin} = JSON.parse(args);",
    "assert.equal(plugin, 'Codex Mix Rack');",
    "await writeFile('invoked.json', args, {flag:'wx'});",
    "if (channel === 'Rejected') { console.error('Ambiguous channel'); process.exit(1); }",
    "const ids = channel === 'None' ? [] : channel === 'Multiple' ? ['New1','New2'] : ['New1'];",
    "for (const id of ids) {",
    "  const dir = 'CodexMix/Instances/' + id;",
    "  await mkdir(dir, {recursive:true});",
    "  const track = channel === 'Mismatch' ? 'Other' : channel;",
    "  await writeFile(dir + '/status.json', JSON.stringify({id, timeMs: Date.now(), track}));",
    "}",
    "console.log(JSON.stringify({channel, added:plugin, inserts:[{slot:0,name:plugin,bypassed:false}]}));"
  ].join('\n'));
  const server = createServer({ local, roots: [moduleDir, path.join(local, 'absent')], timeoutMs, studioClient });
  const client = new Client({ name: 'rack-protocol-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const status = async (directory = id, overrides = {}) => {
    const dir = path.join(root, directory);
    await mkdir(dir, { recursive: true });
    const data = { id: directory, timeMs: Date.now(), name: 'Example', label: '主唱', pid: 123, ...overrides };
    await writeFile(path.join(dir, 'status.json'), '\uFEFF' + JSON.stringify(data));
    return data;
  };
  return { call, client, local, root, moduleDir, instance, file, bundle, status };
}

async function request(dir) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const name = (await readdir(dir)).find(n => n.endsWith('.req.json'));
    if (!name) { await delay(10); continue; }
    assert.match(name, /^[0-9a-f-]{36}\.req\.json$/);
    const file = path.join(dir, name);
    const message = JSON.parse(await readFile(file, 'utf8'));
    await unlink(file);
    const out = file.replace(/\.req\.json$/, '.res.json');
    const reply = async data => {
      await writeFile(out + '.tmp', '\uFEFF' + JSON.stringify(data));
      await rename(out + '.tmp', out);
    };
    return { message, reply };
  }
  throw new Error('Expected a request file');
}

test('13 registered tools, fresh matching heartbeats only, no creation of missing directories', async t => {
  const { call, client, local, status, root } = await fixture(t);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...expected].sort());
  assert.deepEqual((await call('rack_instances')).structuredContent, { instances: [] });
  assert.deepEqual((await readdir(local)).sort(), ['allowed', 'mock-studio.mjs']);
  const live = await status();
  await status('Stale', { timeMs: Date.now() - 9000 });
  await status('Wrong', { id });
  await status('Future', { timeMs: Date.now() + 60000 });
  await status('Broken');
  await writeFile(path.join(root, 'Broken', 'status.json'), '{');
  assert.deepEqual((await call('rack_instances')).structuredContent.instances, [live]);
  for (const bad of ['Stale', 'Wrong', 'Future', 'Broken', id.toUpperCase(), id.slice(0, 6), '../elsewhere']) {
    assert.equal((await call('rack_status', { id: bad })).isError, true);
  }
});

test('allowlist rejects external paths, links, bundle interiors and arbitrary message fields', async t => {
  const { call, moduleDir, file, bundle, local, status, instance } = await fixture(t);
  const outside = path.join(local, 'outside');
  await mkdir(outside);
  const other = path.join(outside, 'Other.vst3');
  await writeFile(other, '');
  await symlink(outside, path.join(moduleDir, 'junction'), 'junction');
  await status();
  const list = (await call('rack_plugins')).structuredContent;
  assert.equal(list.total, 2);
  assert.deepEqual(list.plugins.map(p => [p.path, p.bundle]), [[file, false], [bundle, true]]);
  assert.equal((await call('rack_plugins', { query: 'SHeLL', limit: 1 })).structuredContent.total, 1);
  assert.equal((await call('rack_plugins', { offset: 1 })).structuredContent.plugins.length, 1);
  for (const bad of [other, path.join(moduleDir, 'junction', 'Other.vst3'), file + ':x', 'One.vst3',
    path.join(bundle, 'Contents', 'x86_64-win', 'Inner.vst3')]) {
    assert.equal((await call('rack_load', { id, path: bad })).isError, true);
    assert.equal((await call('rack_classes', { id, path: bad })).isError, true);
  }
  assert.equal((await call('rack_status', { id, op: 'set' })).isError, true);
  assert.deepEqual(await readdir(instance), ['status.json']);
});

test('commands cross the JSON inbox with the exact operation and arguments, matched replies removed', async t => {
  const { call, instance, status, bundle } = await fixture(t);
  await status();
  for (const [tool, args] of [
    ['classes', { path: bundle }],
    ['load', { path: bundle, classId: '12345' }],
    ['status', {}],
    ['params', { query: 'Gain', offset: 2, limit: 12 }],
    ['params', { index: 0 }],
    ['set', { changes: [{ index: 0, id: '06123', value: 0 }, { index: 1, text: '-2.5 dB' }] }],
    ['label', { label: '主唱 / Vox' }],
    ['snapshot', { action: 'save', name: 'A' }],
    ['snapshot', { action: 'list' }],
    ['snapshot', { action: 'restore', name: 'B' }],
    ['editor', { open: false }],
    ['measure', { seconds: 0.1 }],
    ['measure', { seconds: 30, waitForPlay: false }],
    ['measure_result', {}]
  ]) {
    const pending = call('rack_' + tool, { id, ...args });
    const { message, reply } = await request(instance);
    assert.deepEqual(message, { op: tool === 'classes' ? 'list_classes' : tool, ...(tool === 'measure' && { waitForPlay: true }), ...args });
    await reply({ received: message });
    assert.deepEqual((await pending).structuredContent, { received: message });
    assert.deepEqual(await readdir(instance), ['status.json']);
  }
});

test('invalid writes and invalid capture bounds never reach the inbox', async t => {
  const { call, status, instance } = await fixture(t, 120);
  await status();
  for (const changes of [[], [{ index: 0 }], [{ index: 0, value: 0.5, text: 'test' }],
    [{ index: -1, value: 0.5 }], [{ index: 0, value: 1.5 }], [{ index: 0, text: '' }],
    [{ index: 0, id: 123, value: 0.5 }], [{ index: 2, value: 1 }, { index: 2, value: 0 }]]) {
    assert.equal((await call('rack_set', { id, changes })).isError, true);
  }
  for (const seconds of [0, 0.0999, 30.001]) {
    assert.equal((await call('rack_measure', { id, seconds })).isError, true);
  }
  for (const name of [undefined, ' ', '../bad', 'a..b', 'C:\\bad', 'CON', 'bad#name']) {
    assert.equal((await call('rack_snapshot', { id, name, action: 'save' })).isError, true);
  }
  assert.deepEqual(await readdir(instance), ['status.json']);
});

test('insert calls the companion CLI and targets only a new unique instance', async t => {
  const { call, local, instance, root, status, file } = await fixture(t);
  await status();
  const channel = '演唱 "Vox" 1 & 2';
  const pending = call('rack_insert', { path: file, classId: '0000abcd', channel, label: '声部 EQ' });
  const target = path.join(root, 'New1');
  for (let i = 0; i < 100 && !(await readdir(root)).includes('New1'); i++) await delay(10);
  const duplicate = await call('rack_insert', { path: file, channel });
  assert.match(duplicate.structuredContent.error, /Another rack insertion/);
  const load = await request(target);
  assert.deepEqual(load.message, { op: 'load', path: file, classId: '0000abcd' });
  await load.reply({ name: 'One' });
  const label = await request(target);
  assert.deepEqual(label.message, { op: 'label', label: '声部 EQ' });
  await label.reply({ label: '声部 EQ' });
  const result = await pending;
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(result.structuredContent.id, 'New1');
  assert.equal(result.structuredContent.stage, 'complete');
  assert.deepEqual(JSON.parse(await readFile(path.join(local, 'invoked.json'), 'utf8')), { channel, plugin: 'Codex Mix Rack' });
  assert.deepEqual(await readdir(instance), ['status.json']);
  assert.deepEqual(await readdir(target), ['status.json']);
  assert.deepEqual(await readdir(path.dirname(root)), ['Instances']);
});

test('insert stops on invalid paths, failed Studio commands, ambiguous, resumed or mismatched instances', async t => {
  for (const [channel, partial] of [
    ['Rejected', /Ambiguous channel/], ['Multiple', /Multiple new/], ['None', /No unique/],
    ['Resumed', /No unique/], ['Mismatch', /different host track/]
  ]) {
    const { call, local, root, file, status } = await fixture(t, 720);
    await status();
    if (channel === 'Resumed') await status('New1', { timeMs: Date.now() - 10000 });
    const rejected = await call('rack_insert', { channel, path: 'other.vst3' });
    assert.equal(rejected.isError, true);
    assert.equal((await readdir(local)).includes('invoked.json'), false);
    const result = await call('rack_insert', { channel, path: file });
    assert.equal(result.isError, true);
    assert.match(result.structuredContent.error, partial);
    assert.match(result.structuredContent.recovery, /No undo/);
    for (const entry of await readdir(root)) assert.deepEqual(await readdir(path.join(root, entry)), ['status.json']);
    assert.deepEqual(await readdir(path.dirname(root)), ['Instances']);
  }
});

test('a failed load retains the confirmed new id and reports the incomplete stage', async t => {
  const { call, root, status, file } = await fixture(t);
  await status();
  const pending = call('rack_insert', { channel: 'Bass', path: file });
  const target = path.join(root, 'New1');
  for (let i = 0; i < 100 && !(await readdir(root)).includes('New1'); i++) await delay(10);
  const load = await request(target);
  await load.reply({ error: 'class missing' });
  const { isError, structuredContent: data } = await pending;
  assert.equal(isError, true);
  assert.equal(data.id, 'New1');
  assert.equal(data.stage, 'load');
  assert.equal(data.error, 'class missing');
  assert.deepEqual(await readdir(target), ['status.json']);
});

test('concurrent replies remain distinct and errors preserve rack details', async t => {
  const { call, status, instance } = await fixture(t);
  await status();
  const a = call('rack_status', { id });
  const b = call('rack_measure_result', { id });
  const requests = [await request(instance), await request(instance)];
  for (const { message, reply } of requests.reverse()) {
    await reply(message.op === 'status' ? { ok: true } : { error: 'not armed', active: false });
  }
  assert.deepEqual((await a).structuredContent, { ok: true });
  assert.equal((await b).isError, true);
  assert.deepEqual((await b).structuredContent, { error: 'not armed', active: false });
  assert.deepEqual(await readdir(instance), ['status.json']);
});

test('timeout withdraws an unclaimed request and reports an unknown outcome', async t => {
  const { call, instance, status } = await fixture(t, 130);
  await status();
  const result = await call('rack_status', { id });
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.error, /outcome is unknown.*rack_status/);
  assert.deepEqual(await readdir(instance), ['status.json']);
});

test('CLI uses stdio MCP for JSON, stdin and @file and reports validation errors as JSON', async t => {
  const { status, local } = await fixture(t);
  const live = await status();
  const file = path.join(local, 'args.json');
  await writeFile(file, '\uFEFF{}', 'utf16le');
  for (const [args, input, code] of [
    [['rack_instances', '{}'], '', 0], [['rack_instances', '-'], '{}', 0],
    [['rack_instances', '@' + file], '', 0], [['rack_instances'], '{}', 0],
    [['rack_set', '{}'], '', 1], [['rack_set', '{'], '', 1]
  ]) {
    const out = spawnSync(process.execPath, [path.join(import.meta.dirname, 'call.mjs'), ...args], {
      input, encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: local }, windowsHide: true, timeout: 10000
    });
    assert.equal(out.status, code, out.stderr || out.error?.message);
    const data = JSON.parse(out.stdout);
    if (code) assert.ok(data.error);
    else assert.deepEqual(data.instances, [live]);
  }
});
