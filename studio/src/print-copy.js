// Prepare a disposable Studio Pro document for the native Mixdown Selection command.
// That command can omit the hardware output strip. Put the saved master strip
// on a unity-routed bus in the copy, including its original fader automation.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';

function uid() { return '{' + randomUUID().toUpperCase() + '}'; }
const one = (list, name) => {
  if (list.length !== 1) throw new Error('Need one ' + name + ', found ' + list.length);
  return list[0];
};
const blank = id => '<Attributes x:id="' + id + '"><Attributes x:id="Presets" pname="" dirty="0"/><Attributes x:id="Combinator" name="Combinator"><UID x:id="uniqueID" uid="' + uid() + '"/></Attributes></Attributes>';
export function makePrintCopy(source, file) {
  const zip = unzipSync(readFileSync(source));
  const xml = n => strFromU8(zip[n]);
  const set = (n, s) => { zip[n] = strToU8(s); };
  let mix = xml('Devices/audiomixer.xml');
  let song = xml('Song/song.xml');
  const out = one(mix.match(/<AudioOutputChannel\s[^]*?<\/AudioOutputChannel>/g) || [], 'stereo output');
  if (!out.includes('type="Stereo"') || !out.includes('mute="0"')) throw new Error('Need an unmuted stereo output');
  const output = out.match(/<UID x:id="uniqueID" uid="([^"]+)"/)?.[1];
  const gain = out.match(/\bgain="([^"]+)"/)?.[1];
  const insertStart = out.indexOf('<Attributes x:id="Inserts"');
  const postStart = out.indexOf('<Attributes x:id="PostFaderInserts"');
  if (!output || !gain || insertStart < 0 || postStart < insertStart) throw new Error('Unknown output schema');
  const inserts = out.slice(insertStart, postStart);
  if (out.slice(postStart).includes('name="FX') || out.includes('passThrough="0"')) throw new Error('Unsupported post-fader or mix engine processing');
  const id = uid();
  const busName = 'CodexMix Print ' + id.substring(1,9);
  const groupCount = (mix.match(/<AudioGroupChannel /g) || []).length;
  const dest = '<Connection x:id="destination" objectID="' + output + '/Input" friendlyName="' + out.match(/ label="(.*?)"/)[1] + '"/>';
  const input = '<Connection x:id="destination" objectID="' + id + '/Input" friendlyName="' + busName + '"/>';
  if (!mix.includes(dest)) throw new Error('No direct output connections');
  const main = out.replace(inserts, blank('Inserts')).replace(/ gain="[^"]+"/, ' gain="1"').replace(/<Attributes x:id="Automation"[^>]*\/>/,'');
  mix = mix.replace(out, () => main).replaceAll(dest, () => input);
  if (mix.includes('objectID="' + output + '/Input"')) throw new Error('Unresolved main routing');
  const auto = out.match(/<Attributes x:id="Automation"[^>]*\/>/)?.[0] || '';
  const bus = '<AudioGroupChannel gain="' + gain + '" pan="0.5" iconid="" name="Channel' + String(groupCount+1).padStart(2,'0') +
    '" label="' + busName + '" mute="0" solo="0" soloSafe="0" color="FF587C9A"><SpeakerSetup x:id="speakerType" type="Stereo"/><UID x:id="uniqueID" uid="' + id + '"/>' +
    dest + auto + inserts + '<Attributes x:id="Panner" panX1="0.5" panX2="0" panWidth="1" stereoMode="0" spatialObjectMode="0" panMode="2" name="Panner"><UID x:id="uniqueID" uid="' + uid() + '"/></Attributes>' +
    '<Attributes x:id="Sends"><Attributes x:id="Presets" pname="" dirty="0"/></Attributes><Attributes x:id="InputFX" gain="0" invertPhaseL="0" invertPhaseR="0"/><Attributes x:id="AudioBusMixFX" passThrough="1"><Attributes x:id="Presets" pname="" dirty="0"/></Attributes></AudioGroupChannel>';
  mix = mix.replace(/(<ChannelGroup name="AudioGroup"[^>]*?)\/>/, '$1></ChannelGroup>');
  const groups = mix.match(/<ChannelGroup name="AudioGroup"[^>]*>[^]*?<\/ChannelGroup>/)?.[0];
  if (!groups) throw new Error('No bus section in mixer');
  mix = mix.replace(groups, () => groups.replace('</ChannelGroup>', () => bus + '</ChannelGroup>'));
  song = song.replaceAll('AudioMixer/' + output + '/', 'AudioMixer/' + id + '/').replaceAll('metaIdentity="AudioOutputChannel/', 'metaIdentity="AudioGroupChannel/');
  set('Devices/audiomixer.xml', mix);
  set('Song/song.xml',song);
  set('Song/mediapool.xml',xml('Song/mediapool.xml').replace(/(<Attributes x:id="documentPath"[^>]*url=")[^"]+"/, (_,p) => p + pathToFileURL(file).href + '"'));
  set('metainfo.xml',xml('metainfo.xml').replace(/(id="Document:Title" value=")[^"]+"/, (_,p) => p + basename(file, '.song') + '"'));
  writeFileSync(file,zipSync(zip),{flag:'wx'});
  return {busName, file, gain:Number(gain), inserts:(inserts.match(/name="FX/g)||[]).length};
}
