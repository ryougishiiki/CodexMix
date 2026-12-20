/**
 * Run a single tool through a fresh local stdio MCP session.
 *   node call.mjs --list
 *   node call.mjs rack_instances
 *   node call.mjs rack_plugins '{"query":"FabFilter"}'
 *   node call.mjs rack_set @changes.json
 *   '{"query":"WaveShell"}' | node call.mjs rack_plugins -
 * PowerShell users can pipe ConvertTo-Json -Depth 8 -Compress into this CLI.
 * Output is one UTF-8 JSON object. A nonzero exit code indicates an error.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const usage = 'node call.mjs --list | TOOL [JSON | @FILE.json | - for stdin]';
async function parseArguments(input) {
  let source;
  if (input?.startsWith('@')) {
    source = await readFile(input.slice(1));
  } else if (input === '-' || (input === undefined && !process.stdin.isTTY)) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    source = Buffer.concat(chunks);
  } else source = Buffer.from(input ?? '{}');
  const encoding = source[0] === 255 && source[1] === 254 ? 'utf16le' : 'utf8';
  const text = source.toString(encoding).replace(/^\uFEFF/, '').trim();
  const args = JSON.parse(text || '{}');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a JSON object of tool arguments.');
  return args;
}

async function run() {
  const [name, input, ...extra] = process.argv.slice(2);
  if (name === '--help' || name === '-h') return { usage };
  if (!name || extra.length || (name === '--list' && input !== undefined)) throw new Error(usage);
  const args = name === '--list' ? undefined : await parseArguments(input);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))]
  });
  const client = new Client({ name: 'codexmix-rack-cli', version: '1.0.0' });
  try {
    await client.connect(transport);
    if (name === '--list') return await client.listTools();
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: name === 'rack_insert' ? 95000 : 65000 });
    if (result.isError) process.exitCode = 1;
    if (result.structuredContent) return result.structuredContent;
    const text = result.content.find(c => c.type === 'text')?.text ?? '';
    try { return JSON.parse(text); } catch {
      return result.isError ? { error: text } : { text };
    }
  } finally {
    await client.close();
  }
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  process.exitCode = 1;
  console.log(JSON.stringify({ error: error.message || String(error) }));
}
