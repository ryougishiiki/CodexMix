// Windows Studio Pro 8, native offline stereo export for saved audio sessions.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { dataDir, studioOneApps } from './paths.js';
import { checkSong, inspectSong, saveSong, songPath, validStem } from './save.js';
import { makePrintCopy } from './print-copy.js';
import { verifyWave } from './verify-wave.js';
import { readSong } from './song.js';
import { sleep, until } from './settle.js';

const render = { category:'Event', name:'Mixdown Selection' };
const dirty = async call => (await call('command',{category:'File',name:'Save',checkOnly:true})).enabled;
function requireStopped(doc, expected) {
  const path = checkSong(doc, expected);
  if (doc.transport?.playing) throw new Error('Stop playback before exporting.');
  return path;
}
function checkChannels(channels) {
  if (channels.some(c => c.solo || c.monitor || c.recordArmed || ['touch','latch','write'].includes(c.automation)))
    throw new Error('Clear solo, input monitoring, record arm and automation write modes first.');
  if (new Set(channels.map(c=>c.label)).size !== channels.length) throw new Error('Duplicate mixer labels');
}
export function programme(tracks, markers, rate, seconds) {
  if (!Number.isInteger(rate) || !(seconds > 0) || tracks.some(t=>t.mediaType !== 'Audio' && (t.eventCount || t.mediaType)))
    throw new Error('Only full-length audio sessions with optional automation tracks are supported.');
  const frames = Math.round(rate*seconds);
  const audio = tracks.filter(t=>t.mediaType==='Audio' && t.eventCount);
  const names = audio.map(t=>t.name);
  if (!audio.length || names.some(name=>!name || tracks.filter(t=>t.name===name).length !== 1) ||
      audio.some(t=>t.eventCount !== t.events?.length)) throw new Error('Need complete audio events and unique track names.');
  const events = audio.flatMap(t=>t.events);
  const range = (s,e) => Math.round(rate*s)===0 && Math.round(rate*e)===frames;
  if (!range(markers[0]?.seconds,markers.at(-1)?.seconds) ||
      !range(Math.min(...events.map(e=>e.start)), Math.max(...events.map(e=>e.end))))
    throw new Error('Event extent must match Start at zero and End. Use native Export Mixdown for other ranges.');
  if (frames*8 > 0xfff00000) throw new Error('Large RF64 output is unsupported.');
  return {names, frames, events:events.length};
}
const listTracks = call => call('tracks',{events:true,maxEvents:10000});
function checkRouting(before, after, busName, beforeFX, afterFX, inserts) {
  checkChannels(after);
  const mains = before.filter(c=>!c.output);
  const bus = after.find(c=>c.label===busName);
  const main = after.find(c=>c.label===mains[0]?.label);
  if (mains.length!==1 || !bus || bus.output!==main?.label || bus.mute || main.mute || main.volume!==1 || after.length!==before.length+1)
    throw new Error('Could not verify the stereo print route.');
  for (const c of before) {
    const target = after.find(d=>d.label===c.label);
    if (!target || target.output!==(c.output===main.label ? busName : c.output) || c.mute!==target.mute)
      throw new Error('Unexpected routing or mute on '+c.label);
  }
  if (afterFX.find(c=>c.channel===main.label)?.inserts.length!==0 ||
      afterFX.find(c=>c.channel===busName)?.inserts.length!==inserts) throw new Error('Main insert count mismatch');
  for (const src of beforeFX) {
    const dest = afterFX.find(c=>c.channel===(src.channel===main.label ? busName : src.channel));
    const chain = c=>JSON.stringify([c.bypassAll,c.inserts.map(i=>[i.name,i.bypassed])]);
    if (!dest || chain(src)!==chain(dest)) throw new Error('Changed insert chain on '+src.channel);
  }
}

async function activate(call, exe, file, from) {
  const p=spawn(exe,[file],{windowsHide:true,detached:true,stdio:'ignore',cwd:dirname(exe)});
  await once(p,'spawn');
  p.unref();
  await sleep(2000);
  await waitForSong(call,file,from);
}
async function waitForSong(call,file,from) {
  const active = await until(async ()=>{
    const doc=await call('song',{},{timeoutMs:60000});
    if (!doc.fileUrl && !doc.file) return false;
    const path = songPath(doc);
    if (path!==from && path!==file) throw new Error('Unexpected active song: '+path);
    return path===file;
  },Boolean,{timeoutMs:60000,everyMs:500});
  if (!active) throw new Error('Studio Pro did not activate '+file);
}
async function closeCopy(call, copy, source) {
  if (await dirty(call)) throw new Error('Temporary document still has pending changes.');
  requireStopped(await call('song'),copy);
  if (!(await call('command',{category:'File',name:'Close'},{timeoutMs:60000})).executed)
    throw new Error('Studio Pro refused to close the print copy.');
  await sleep(1000);
  await waitForSong(call,source,copy);
}
function freeSpace(path) {
  const s=statfsSync(path);
  return s.bavail*s.bsize;
}

export async function exportMixdown(call,{expected_file, name, save_first=false}) {
  const stem=validStem(name.replace(/\.wav$/i,''));
  const source=requireStopped(await call('song'),expected_file);
  const folder=join(dirname(source),'Mixdown');
  const wav=join(folder,stem+'.wav');
  if (existsSync(wav)) throw new Error('Refusing to overwrite '+wav);
  const exe=studioOneApps().map(d=>join(d,'Studio Pro.exe')).find(p=>isAbsolute(p)&&existsSync(p));
  if (process.platform!=='win32' || !exe) throw new Error('Configure STUDIO_ONE_APP for Studio Pro 8 on Windows.');
  if (save_first) await saveSong(call,{expected_file:source});
  else if (await dirty(call)) throw new Error('Pending edits. Run live_save first or request save_first.');
  const original=inspectSong(source);
  const saved=readSong(source);
  const rate=saved.sampleRate;
  const tracks=await listTracks(call);
  const markers=(await call('markers')).markers;
  const plan=programme(tracks,markers,rate,saved.lengthSeconds);
  const channels=await call('channels');
  checkChannels(channels);
  const fx=await call('inserts');
  let capacity=plan.frames*16 + 128*1024*1024;
  for (const m of saved.media) {
    if (!m.file || !isAbsolute(m.file) || !statSync(m.file).isFile()) throw new Error('Missing or embedded media '+m.id);
    capacity+=statSync(m.file).size;
  }
  if (freeSpace(dataDir)<capacity || freeSpace(dirname(source))<plan.frames*8+1048576)
    throw new Error('Insufficient disk space for a disposable Studio Pro document and WAV.');
  const root=resolve(dataDir);
  const temp=mkdtempSync(join(root,'print-job-'));
  const file=join(temp,basename(temp)+'.song');
  const bounce=join(temp,'Bounces');
  let launched=false, restored=false, pending=false;
  try {
    const {busName,inserts}=makePrintCopy(source,file);
    requireStopped(await call('song'),source);
    if (await dirty(call) || inspectSong(source).sha256!==original.sha256) throw new Error('Source changed before launch.');
    launched=true;
    await activate(call,exe,file,source);
    requireStopped(await call('song'),file);
    await call('setTransport',{positionSeconds:0});
    const loaded=programme(await listTracks(call),(await call('markers')).markers,rate,saved.lengthSeconds);
    if (JSON.stringify(plan)!==JSON.stringify(loaded)) throw new Error('Track, event or duration mismatch.');
    checkRouting(channels,await call('channels'),busName,fx,await call('inserts'),inserts);
    const sel=await call('selectEvents',{tracks:plan.names});
    if (!sel.eventCommandsEnabled || sel.selectedTracks.length!==plan.names.length ||
        !plan.names.every(n=>sel.selectedTracks.includes(n)) || !(await call('command',{...render,checkOnly:true})).enabled)
      throw new Error('Studio Pro did not select the full programme.');
    requireStopped(await call('song'),file);
    if (existsSync(bounce) && readdirSync(bounce).length) throw new Error('Unexpected files in Bounces');
    pending=true;
    const result=await call('command',render,{timeoutMs:540000});
    pending=false;
    if (!result.executed) throw new Error('Studio Pro refused Mixdown Selection.');
    await sleep(600);
    const files=readdirSync(bounce).filter(n=>/\.wav$/i.test(n));
    if (files.length!==1) throw new Error('Expected one new native WAV.');
    const printed=join(bounce,files[0]);
    const info=verifyWave(printed,rate,plan.frames);
    requireStopped(await call('song'),file);
    await saveSong(call,{expected_file:file});
    await closeCopy(call,file,source);
    restored=true;
    if (inspectSong(source).sha256!==original.sha256 || await dirty(call)) throw new Error('Source changed during export.');
    mkdirSync(folder,{recursive:true});
    copyFileSync(printed,wav,constants.COPYFILE_EXCL);
    if (verifyWave(wav,rate,plan.frames).sha256!==info.sha256) throw new Error('Export verification failed at '+wav);
    return {wav, ...info, verified:true, method:'Studio Pro Mixdown Selection on isolated master bus',
      tracks:plan.names.length, events:plan.events, masterInserts:inserts, source, sourceSha256:original.sha256, sourceUnchanged:true};
  } catch (error) {
    if (launched && !pending && !restored) {
      try { await closeCopy(call,file,source); restored=true; } catch { /* Preserve uncertain documents. */ }
    }
    throw new Error(error.message+(launched && !restored ? ' Check Studio Pro and the retained workspace '+temp+' before retrying.' : ''));
  } finally {
    if ((!launched || restored) && dirname(temp)===root && basename(temp).startsWith('print-job-')) {
      try { rmSync(temp,{recursive:true,maxRetries:3}); } catch { console.error('Retained temporary export files in '+temp); }
    }
  }
}
