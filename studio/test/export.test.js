import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fixture } from './helpers/fixtures.js';
import { programme, exportMixdown } from '../src/export.js';
import { verifyWave } from '../src/verify-wave.js';

test('export requires complete tracks and exact full-song bounds', ()=>{
  const t={name:'A',mediaType:'Audio',eventCount:1,events:[{start:0,end:2}]};
  const plan=tracks=>programme(tracks,[{seconds:0},{seconds:2}],48000,2);
  assert.deepEqual(plan([t,{name:'B',mediaType:null,eventCount:0}]),{names:['A'],events:1,frames:96000});
  assert.throws(()=>plan([t,t]),/unique/);
  assert.throws(()=>plan([{...t,eventCount:2}]),/complete/);
  assert.throws(()=>plan([{...t,mediaType:'Instrument'}]),/audio/);
  assert.throws(()=>plan([{...t,events:[{start:1,end:2}]}]),/extent/);
});
test('refuses an existing WAV before launching or saving anything',async()=>{
  const file=fixture();
  const dir=join(dirname(file),'Mixdown');
  mkdirSync(dir);
  writeFileSync(join(dir,'Old.wav'),'user file');
  await assert.rejects(exportMixdown(async op=>{assert.equal(op,'song');return {file};},
    {expected_file:file,name:'Old.wav',save_first:true}),/overwrite/);
});
test('RIFF parser verifies stereo, length and rejects placeholders or partial output',()=>{
  const file=join(dirname(fixture()),'test.wav');
  const b=Buffer.alloc(52);
  b.write('RIFF'); b.writeUInt32LE(44,4); b.write('WAVEfmt ',8); b.writeUInt32LE(16,16);
  b.writeUInt16LE(3,20); b.writeUInt16LE(2,22); b.writeUInt32LE(48000,24);
  b.writeUInt32LE(384000,28); b.writeUInt16LE(8,32); b.writeUInt16LE(32,34);
  b.write('data',36); b.writeUInt32LE(8,40);
  const verify=()=>verifyWave(file,48000,1);
  for (const n of [0,10,48,52]) {
    writeFileSync(file,b.subarray(0,n));
    assert.throws(verify);
  }
  b.writeFloatLE(0.25,44);
  writeFileSync(file,b);
  assert.equal(verify().encoding,'float');
  assert.throws(()=>verifyWave(file,48000,2),/length/);
  b.writeUInt16LE(1,22);
  writeFileSync(file,b);
  assert.throws(verify,/format/);
});
