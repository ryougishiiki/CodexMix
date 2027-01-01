import { createHash } from 'node:crypto';
import { openSync, closeSync, fstatSync, readSync } from 'node:fs';

// Studio Pro can leave a zero-byte placeholder for most of a render. Trust
// only a finalized RIFF file with the requested number of stereo frames.
export function verifyWave(file, rate, frames) {
  const fd = openSync(file, 'r');
  try {
    const {size, mtimeMs} = fstatSync(fd);
    function read(at, n) {
      const b = Buffer.alloc(n);
      if (readSync(fd, b, 0, n, at) !== n) throw new Error('Short WAV read');
      return b;
    }
    const head = read(0,12);
    if (head.toString('ascii',0,4) !== 'RIFF' || head.toString('ascii',8) !== 'WAVE' || head.readUInt32LE(4)+8 !== size)
      throw new Error('Incomplete RIFF/WAVE');
    let fmt, bytes, audioStart;
    for (let at = 12; at < size;) {
      const h = read(at,8);
      const n = h.readUInt32LE(4);
      const tag = h.toString('ascii',0,4);
      if (at + 8 + n > size) throw new Error('Truncated WAV chunk');
      if (tag === 'fmt ' && n >= 16) fmt = read(at+8, Math.min(n,40));
      if (tag === 'data') {
        if (bytes !== undefined) throw new Error('Multiple WAV data chunks');
        bytes = n;
        audioStart = at + 8;
      }
      at += 8 + n + (n & 1);
    }
    if (!fmt || !bytes) throw new Error('Missing WAV format or audio');
    let tag = fmt.readUInt16LE();
    if (tag === 65534 && fmt.length === 40) tag = fmt.readUInt16LE(24);
    const channels = fmt.readUInt16LE(2), sampleRate = fmt.readUInt32LE(4), block = fmt.readUInt16LE(12), bitDepth = fmt.readUInt16LE(14);
    if (channels !== 2 || sampleRate !== rate || !((tag===3 && bitDepth===32) || (tag===1 && [16,24,32].includes(bitDepth))) ||
        block !== channels*bitDepth/8 || frames !== bytes/block)
      throw new Error('Unexpected WAV format or length: '+[channels,sampleRate,bitDepth,bytes/block].join('/'));
    const hash = createHash('sha256');
    let nonzero = false;
    for (let pos=0; pos<size; pos+=1048576) {
      const b = read(pos, Math.min(1048576,size-pos));
      hash.update(b);
      const lo=Math.max(0,audioStart-pos), hi=Math.min(b.length,audioStart+bytes-pos);
      if (lo < hi && !nonzero) nonzero = b.subarray(lo,hi).some(v=>v!==0);
    }
    const stat = fstatSync(fd);
    if (!nonzero || stat.size !== size || stat.mtimeMs !== mtimeMs) throw new Error('WAV is silent or changing');
    return { channels, sampleRate, bitDepth, encoding: tag===3?'float':'pcm', frames, seconds: frames/rate, bytes:size, sha256:hash.digest('hex') };
  } finally { closeSync(fd); }
}
