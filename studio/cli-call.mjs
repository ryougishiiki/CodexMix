import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Local one-shot MCP client. Pass a JSON object, @filename or "-" (stdin).
// Do not run simultaneous calls against this single-slot device mailbox.
const root = dirname(fileURLToPath(import.meta.url));
const [tool = '--list', raw = '{}'] = process.argv.slice(2);
if (tool === 'live_eval') throw new Error('live_eval is disabled on this installation');
const args = JSON.parse((raw === '-' ? readFileSync(0,'utf8') :
  raw.startsWith('@') ? readFileSync(raw.slice(1),'utf8') : raw).replace(/^\uFEFF/,''));
const runtime = join(root, 'runtime');
const app = 'D:/A_Mixtool/Studio Pro 8';
const data = 'D:/A_Mixtool/ProgramFiles';
const documents = 'D:/Documents/Studio Pro';
const env = {
  STUDIO_ONE_MCP_HOME: runtime,
  STUDIO_ONE_PROFILE: join(process.env.APPDATA, 'Fender', 'Studio Pro 8'),
  STUDIO_ONE_SONGS: [join(documents, 'Songs'), join(data, 'Songs')].join(';'),
  STUDIO_ONE_APP: app,
  STUDIO_ONE_REMOTE_MAP: join(runtime, 'factory-aliases.surfacedata'),
  STUDIO_ONE_PRESETS: [join(documents, 'Presets'), join(data, 'Presets'), join(app, 'Presets')].filter(existsSync).join(';'),
  MPLCONFIGDIR: join(runtime, 'mpl'), MPLBACKEND:'Agg',
  PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
};
for (const key of ['PATH','SYSTEMROOT','USERPROFILE','APPDATA','LOCALAPPDATA','WINDIR','TEMP','TMP','COMSPEC','PROGRAMFILES','PROGRAMDATA']) {
  if (process.env[key]) env[key] = process.env[key];
}
const transport = new StdioClientTransport({command:process.execPath, args:[join(root,'src','cli.js')],cwd:root,env});
const client = new Client({name:'codexmix-local',version:'1.0.0'});
try {
  await client.connect(transport);
  if (tool === '--list' || tool === '--tools') {
    const {tools} = await client.listTools();
    console.log(JSON.stringify(tool === '--list' ? tools.map(t => t.name) : tools, null, 2));
  } else {
    const result = await client.callTool({name:tool, arguments:args}, undefined, {timeout: 720000});
    for (const item of result.content || []) {
      if (item.type === 'text') console.log(item.text);
    }
    if (result.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}

