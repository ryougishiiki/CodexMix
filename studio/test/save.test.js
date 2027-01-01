import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fixture, writeSong } from './helpers/fixtures.js';
import { inspectSong, saveSong, validStem } from '../src/save.js';

const quick = {waitMs:30,settleMs:1};
test('verified save, clean no-op, and exclusive snapshot', async ()=>{
  const file=fixture();
  let dirty=true, saves=0;
  const call=async op=>{
    if (op==='song') return {file};
    if (op==='command') return {enabled:dirty};
    assert.equal(op,'save');
    writeSong(file,{title:'Edited'});
    saves++;
    dirty=false;
    return {executed:true};
  };
  const before=inspectSong(file);
  const saved=await saveSong(call,{expected_file:file,copy_name:'Snapshot'},quick);
  assert.equal(saved.state,'saved');
  assert.equal(saved.verified,true);
  assert.notEqual(before.sha256,saved.sha256);
  assert.deepEqual(readFileSync(saved.copy),readFileSync(file));
  const clean=await saveSong(call,{},quick);
  assert.equal(clean.state,'unchanged');
  assert.equal(clean.executed,false);
  await assert.rejects(saveSong(call,{copy_name:'Snapshot.song'},quick),/EEXIST|overwrite/);
  assert.equal(saves,1);
});
test('save rejects a different song, recording, false command success and corrupt archives', async ()=>{
  const file=fixture();
  const mock=async op=>op==='song'?{file}:op==='command'?{enabled:true}:{executed:true};
  await assert.rejects(saveSong(mock,{expected_file:join(dirname(file),'Other.song')},quick),/changed/);
  await assert.rejects(saveSong(async()=>({file,transport:{recording:true}}),{},quick),/recording/);
  await assert.rejects(saveSong(mock,{},quick),/could not be verified/);
  writeFileSync(file,'PK');
  assert.throws(()=>inspectSong(file));
});
test('snapshot and WAV names stay inside their designated directory', ()=>{
  for (const name of ['../a','a\\b','C:\\x','xyz.','a:ads','NUL','COM1.txt','..','a ']) assert.throws(()=>validStem(name));
  assert.equal(validStem('歌曲 07'),'歌曲 07');
});
