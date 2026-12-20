import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { readPreset, remoteMap } from './src/plugins.js';

// Studio Pro 8.0.3 ships "Studio Verb" presets with class name "StudioVerb".
// Generate a local parameter-name index for the MCP reader. This is never
// installed in the DAW and contains neither preset values nor audio data.
const local = dirname(fileURLToPath(import.meta.url));
const target = join(local, 'runtime', 'factory-aliases.surfacedata');
const factory = join(process.env.STUDIO_ONE_APP || 'D:/A_Mixtool/Studio Pro 8','Presets');
const specs = [['Fender','Studio Verb','StudioVerb'], ['PreSonus','Ampire Basic','Ampire']];
const lines = ['<?xml version="1.0" encoding="utf-8"?>','<LocalParameterIndex>'];
for (const [vendor, label, canonical] of specs) {
  const path = join(factory, vendor, label);
  const names = new Set();
  let cid;
  for (const f of readdirSync(path,{recursive:true}).filter(n=>n.endsWith('.preset')).sort()) {
    const preset = readPreset(join(path,f));
    if (preset?.className !== canonical || !/^\{[\da-f-]{36}\}$/i.test(preset.classId)) continue;
    if (cid && cid!==preset.classId) continue;
    cid = preset.classId;
    for (const n of preset.names) if (/^[\w.-]+$/.test(n)) names.add(n);
  }
  if (!names.size) continue;
  for (const k of (canonical === 'StudioVerb' ? [label,canonical] : [label])) {
    lines.push('  <SurfaceDeviceAssignment friendlyName="'+k+'">');
    for (const [index,n] of Array.from(names).entries()) lines.push('    <Association key="'+index+'" value="'+cid+'/'+n+'"/>');
    lines.push('  </SurfaceDeviceAssignment>');
  }
}
lines.push('</LocalParameterIndex>');
mkdirSync(dirname(target),{recursive:true});
writeFileSync(target,lines.join('\n')+'\n');
console.log(Object.fromEntries(Array.from(remoteMap(target), ([k,v])=>[k,v.length])));
