/**
 * Compact Standard MIDI File (SMF format 0/1) parser and SFMP pack loader.
 */

export function parseSfmpPack(buf) {
  if (!buf || buf.byteLength < 8) return null;
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== 0x53 || bytes[1] !== 0x46 || bytes[2] !== 0x4D ||
      bytes[3] !== 0x50) {
    return null;
  }
  const dv = new DataView(buf);
  const ver = dv.getUint16(4, true);
  const count = dv.getUint16(6, true);
  if (ver !== 1 || count <= 0 || buf.byteLength < 8 + count * 8) return null;
  const ranges = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 8;
    const off = dv.getUint32(o, true);
    const len = dv.getUint32(o + 4, true);
    if (off >= 0 && len >= 14 && off + len <= buf.byteLength) {
      ranges.push([off, len]);
    } else {
      ranges.push([0, 0]);
    }
  }
  return {bytes, ranges};
}

export function parseSmf(bytes, offset, length) {
  const end = offset + length;
  if (length < 14 || end > bytes.length || bytes[offset] !== 0x4D ||
      bytes[offset + 1] !== 0x54 || bytes[offset + 2] !== 0x68 ||
      bytes[offset + 3] !== 0x64) {
    return {events: [], durationSec: 0};
  }
  const u16be = (p) => (bytes[p] << 8) | bytes[p + 1];
  const u32be = (p) => ((bytes[p] << 24) | (bytes[p + 1] << 16) |
                        (bytes[p + 2] << 8) | bytes[p + 3]) >>>
      0;

  const hdrLen = u32be(offset + 4);
  const nTracks = u16be(offset + 10);
  const division = u16be(offset + 12);
  if (division <= 0 || (division & 0x8000) !== 0)
    return {events: [], durationSec: 0};
  const ppqn = division;

  let pos = offset + 8 + hdrLen;
  const readVlq = (limit) => {
    let v = 0;
    let steps = 0;
    while (pos < limit && steps < 4) {
      const b = bytes[pos++];
      v = (v << 7) | (b & 0x7F);
      if ((b & 0x80) === 0) break;
      steps++;
    }
    return v;
  };

  const raw = [];
  let seq = 0;
  for (let t = 0; t < nTracks; t++) {
    if (pos + 8 > end) break;
    const isTrk = bytes[pos] === 0x4D && bytes[pos + 1] === 0x54 &&
        bytes[pos + 2] === 0x72 && bytes[pos + 3] === 0x6B;
    const trkLen = u32be(pos + 4);
    const trkEnd = Math.min(end, pos + 8 + trkLen);
    pos += 8;
    if (!isTrk) {
      pos = trkEnd;
      continue;
    }
    let tick = 0;
    let runningStatus = 0;
    while (pos < trkEnd) {
      tick += readVlq(trkEnd);
      if (pos >= trkEnd) break;
      const peek = bytes[pos];
      let status;
      if ((peek & 0x80) !== 0) {
        status = peek;
        pos++;
        if (status < 0xF0) runningStatus = status;
      } else {
        status = runningStatus;
      }
      if (status === 0xFF) {
        if (pos >= trkEnd) break;
        const metaType = bytes[pos++];
        const mLen = readVlq(trkEnd);
        if (metaType === 0x51 && mLen === 3 && pos + 3 <= trkEnd) {
          const us =
              (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          raw.push(
              {tick, order: seq++, type: 255, tempoUs: Math.max(10000, us)});
        }
        pos = Math.min(trkEnd, pos + mLen);
      } else if (status === 0xF0 || status === 0xF7) {
        const sLen = readVlq(trkEnd);
        pos = Math.min(trkEnd, pos + sLen);
      } else {
        const cmd = status & 0xF0;
        const ch = status & 0x0F;
        if (cmd === 0xC0 || cmd === 0xD0) {
          if (pos >= trkEnd) break;
          const d1 = bytes[pos++] & 0x7F;
          if (cmd === 0xC0)
            raw.push({tick, order: seq++, type: 2, ch, d1, d2: 0});
        } else if (
            cmd === 0x80 || cmd === 0x90 || cmd === 0xA0 || cmd === 0xB0 ||
            cmd === 0xE0) {
          if (pos + 2 > trkEnd) break;
          const d1 = bytes[pos++] & 0x7F;
          const d2 = bytes[pos++] & 0x7F;
          if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
            raw.push({tick, order: seq++, type: 1, ch, d1, d2: 0});
          } else if (cmd === 0x90) {
            raw.push({tick, order: seq++, type: 0, ch, d1, d2});
          } else if (cmd === 0xB0) {
            if (d1 === 7)
              raw.push({tick, order: seq++, type: 3, ch, d1: d2, d2: 0});
            else if (d1 === 10)
              raw.push({tick, order: seq++, type: 4, ch, d1: d2, d2: 0});
          }
        } else {
          break;
        }
      }
    }
    pos = trkEnd;
  }

  raw.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.order - b.order));
  let curTick = 0;
  let curSec = 0;
  let curUs = 500000;
  const events = [];
  for (const e of raw) {
    if (e.tick > curTick) {
      curSec += ((e.tick - curTick) * (curUs / 1000000)) / ppqn;
      curTick = e.tick;
    }
    if (e.type === 255)
      curUs = e.tempoUs;
    else
      events.push(
          {timeSec: curSec, type: e.type, ch: e.ch, d1: e.d1, d2: e.d2});
  }
  return {events, durationSec: curSec};
}
