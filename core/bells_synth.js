/**
 * Pure Web Audio API synthesized handbells / celesta engine with cathedral reverb.
 * Zero external audio assets; 100% static-site / GitHub Pages compatible.
 */

import {CAROLS, noteToMidi} from './carols.js?v=34';
import {parseSfmpPack, parseSmf} from './midi_parser.js?v=1';

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export class BellsPlayer {
  constructor({ onTrackChange = null, onNoteStrike = null } = {}) {
    this.ctx = null;
    this.master = null;
    this.reverb = null;
    this.noiseBuf = null;
    this.playing = false;
    this.volume = 0.55;
    this.voice = 'orchestra';  // 'orchestra' | 'xylophone' | 'bells' | 'organ'
    this.engineMode = 'gm';    // 'classic' | 'studio' | 'gm'
    this.gmBank = null;
    this.gmBankPromise = null;
    this.midiPack = null;
    this.midiPackPromise = null;
    this.midiNotes = [];
    this.midiCursor = 0;
    this.midiDurationSec = 0;
    this.onTrackChange = onTrackChange;
    this.onNoteStrike = onNoteStrike;

    this.playlist = Array.from({length: CAROLS.length}, (_, i) => i);
    this.trackPos = 0;
    this.schedTimer = null;

    this.melodyIdx = 0;
    this.melodyBeatPos = 0;
    this.melodyNextTime = 0;
    this.bassIdx = 0;
    this.bassNextTime = 0;
    this.intermissionUntil = 0;

    // Synchronized Stage choreography snapshot state (latency-compensated).
    this._showEpoch = 0;
    this._showEvents = [];
    this._showLeadEnv = 0;
    this._showDuetEnv = 0;
    this._showBassEnv = 0;
    this._showAccentEnv = 0;
    this._showLeadMidi = 67;
    this._showBassMidi = 48;
    this._showLeadStrikeSeq = 0;
    this._showDuetStrikeSeq = 0;
    this._showLastAudibleTime = 0;
  }

  _resetShowEnvs(bumpEpoch = false) {
    if (bumpEpoch) this._showEpoch = (this._showEpoch + 1) >>> 0;
    this._showEvents = [];
    this._showLeadEnv = 0;
    this._showDuetEnv = 0;
    this._showBassEnv = 0;
    this._showAccentEnv = 0;
  }

  _pushShowEvent(time, kind, vel, midi) {
    const ev = {time, kind, vel, midi};
    const arr = this._showEvents;
    let i = arr.length;
    while (i > 0 && arr[i - 1].time > time) i--;
    arr.splice(i, 0, ev);
    if (arr.length > 256) arr.splice(0, arr.length - 256);
  }

  _audibleAudioTime() {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const outLat = typeof ctx.outputLatency === 'number' &&
            Number.isFinite(ctx.outputLatency) && ctx.outputLatency > 0 ?
        ctx.outputLatency :
        0;
    const baseLat = typeof ctx.baseLatency === 'number' &&
            Number.isFinite(ctx.baseLatency) && ctx.baseLatency > 0 ?
        ctx.baseLatency :
        0;
    if (typeof ctx.getOutputTimestamp === 'function') {
      try {
        const ts = ctx.getOutputTimestamp();
        if (ts && Number.isFinite(ts.contextTime) && ts.contextTime > 0 &&
            Number.isFinite(ts.performanceTime) && ts.performanceTime > 0) {
          const dt = Math.max(
              -0.15,
              Math.min(0.15, (performance.now() - ts.performanceTime) * 0.001));
          return Math.max(0, ts.contextTime + dt);
        }
      } catch (_) {
      }
    }
    return Math.max(0, ctx.currentTime - (outLat + baseLat));
  }

  _ensureAudio() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('Web Audio API unavailable');
    const ctx = new AudioCtx();
    this.ctx = ctx;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.005;
    comp.release.value = 0.25;

    const master = ctx.createGain();
    master.gain.value = this.volume;

    // Brighter tone filter so bell overtones sparkle clearly without harshness
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.value = 9800;
    tone.Q.value = 0.5;

    // Procedural 3.0s stereo cathedral convolution reverb
    const irLen = Math.floor(ctx.sampleRate * 3.0);
    const ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      for (let i = 0; i < irLen; i++) {
        const t = i / irLen;
        const env = Math.pow(1 - t, 2.8);
        data[i] = (Math.random() * 2 - 1) * env * 0.45;
      }
    }
    const reverb = ctx.createConvolver();
    reverb.buffer = ir;

    const revGain = ctx.createGain();
    revGain.gain.value = 0.36;

    // Short metallic strike transient noise buffer
    const nLen = Math.floor(ctx.sampleRate * 0.04);
    const nBuf = ctx.createBuffer(1, nLen, ctx.sampleRate);
    const nd = nBuf.getChannelData(0);
    for (let i = 0; i < nLen; i++) {
      nd[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.008));
    }
    this.noiseBuf = nBuf;

    this.reverb = reverb;
    this.master = master;
    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = 1.0;
    this.musicBus.connect(master);
    this.musicWetBus = ctx.createGain();
    this.musicWetBus.gain.value = 1.0;
    this.musicWetBus.connect(reverb);
    master.connect(tone);
    tone.connect(comp);
    tone.connect(reverb);
    reverb.connect(revGain);
    revGain.connect(comp);
    comp.connect(ctx.destination);
    if (this.engineMode === 'gm') {
      this._ensureGmBank();
      this._ensureMidiPack();
    }
  }

  _currentCarol() {
    return CAROLS[this.playlist[this.trackPos % this.playlist.length]];
  }

  _silenceMusic(fadeSec = 0.06) {
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    const now = ctx.currentTime;
    const oldBus = this.musicBus;
    const oldWet = this.musicWetBus;
    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = 1.0;
    this.musicBus.connect(this.master);
    if (this.reverb) {
      this.musicWetBus = ctx.createGain();
      this.musicWetBus.gain.value = 1.0;
      this.musicWetBus.connect(this.reverb);
    }
    const fadeOut = (node) => {
      if (!node) return;
      try {
        node.gain.cancelScheduledValues(now);
        node.gain.setValueAtTime(Math.max(0.0001, node.gain.value), now);
        node.gain.exponentialRampToValueAtTime(0.0001, now + fadeSec);
      } catch (_) {
      }
      setTimeout(() => {
        try {
          node.disconnect();
        } catch (_) {
        }
      }, Math.ceil((fadeSec + 0.04) * 1000));
    };
    fadeOut(oldBus);
    fadeOut(oldWet);
  }

  _startTrack(now) {
    this._resetShowEnvs(true);
    this._silenceMusic();
    const carol = this._currentCarol();
    const melodyBeats = (carol.melody || []).reduce((acc, [, b]) => acc + b, 0);
    const bassBeats = Array.isArray(carol.bass) ? carol.bass.reduce((acc, [, b]) => acc + b, 0) : 0;
    this.trackStartTime = now + 0.15;
    this.trackTotalBeats = Math.max(1, melodyBeats, bassBeats);
    this.melodyIdx = 0;
    this.melodyBeatPos = 0;
    this.bassIdx = 0;
    this.tapNoteIdx = 0;
    this.melodyNextTime = now + 0.15;
    this.bassNextTime = now + 0.15;
    this.lastAudibleEnd = now + 0.15;
    this._prepareMidiForCurrentTrack();
    if (this.onTrackChange) this.onTrackChange(carol.title);
  }

  _metricVelocity(beatPos, meter, midi) {
    const m = meter || 4;
    const inBar = ((beatPos % m) + m) % m;
    const frac = inBar - Math.floor(inBar);
    let vel = 0.62;
    if (inBar < 0.08) vel = 0.88;                           // strong downbeat
    else if (m === 4 && Math.abs(inBar - 2.0) < 0.08) vel = 0.74; // secondary beat 3
    else if (frac < 0.08) vel = 0.64;                       // regular beat
    else vel = 0.54;                                        // lighter off-beat / passing note
    if (midi >= 79) vel += 0.05;                            // subtle lift on high phrase peaks
    return Math.min(0.95, vel + (Math.random() - 0.5) * 0.04);
  }

  _tempoScale(voice = this.voice) {
    if (voice === 'orchestra') return 1.0;
    return voice === 'xylophone' ? 1.05 : (voice === 'organ' ? 0.94 : 0.88);
  }

  setVoice(voice) {
    const nextVoice = (voice === 'orchestra' || voice === 'bells' ||
                       voice === 'organ' || voice === 'xylophone') ?
        voice :
        'orchestra';
    const oldVoice = this.voice;
    const oldScale = this._tempoScale(oldVoice);
    const newScale = this._tempoScale(nextVoice);
    this.voice = nextVoice;
    if (this.playing && oldVoice !== nextVoice) {
      this._resetShowEnvs(true);
      this._silenceMusic();
    }
    if (this.playing && this.ctx && this.intermissionUntil === 0 &&
        oldScale !== newScale) {
      const now = this.ctx.currentTime;
      const ratio = oldScale / newScale;
      const elapsed = Math.max(0, now - (this.trackStartTime || now));
      this.trackStartTime = now - elapsed * ratio;
    }
    return this.voice;
  }

  toggleVoice() {
    const order = ['orchestra', 'xylophone', 'bells', 'organ'];
    const next = order[(order.indexOf(this.voice) + 1) % order.length];
    return this.setVoice(next);
  }

  setEngineMode(mode) {
    const next = (mode === 'studio' || mode === 'gm' || mode === 'classic') ?
        mode :
        'gm';
    const changed = this.engineMode !== next;
    this.engineMode = next;
    if (changed && this.playing) {
      this._resetShowEnvs(true);
      this._silenceMusic();
    }
    if (next === 'gm') {
      this._ensureGmBank();
      this._ensureMidiPack();
      this._prepareMidiForCurrentTrack();
    }
    return this.engineMode;
  }

  _ensureMidiPack() {
    if (this.midiPack || this.midiPackPromise) return this.midiPackPromise;
    const url = new URL('../assets/carols_midi.pack?v=3', import.meta.url);
    this.midiPackPromise = fetch(
        url).then((res) => (res.ok ? res.arrayBuffer() : null))
                               .then((buf) => {
                                 this.midiPack = parseSfmpPack(buf);
                                 if (this.midiPack && this.playing)
                                   this._prepareMidiForCurrentTrack();
                                 return this.midiPack;
                               })
                               .catch(() => null);
    return this.midiPackPromise;
  }

  _prepareMidiForCurrentTrack() {
    this.midiNotes = [];
    this.midiCursor = 0;
    this.midiDurationSec = 0;
    if (!this.midiPack) return;
    const idx = this.playlist[this.trackPos % this.playlist.length];
    if (idx < 0 || idx >= this.midiPack.ranges.length) return;
    const [off, len] = this.midiPack.ranges[idx];
    if (len <= 0) return;
    const {events, durationSec} = parseSmf(this.midiPack.bytes, off, len);
    const chProg = new Int16Array(16);
    const chVol = new Float32Array(16).fill(1);
    const chPan = new Float32Array(16);
    const active = new Map();
    const notes = [];
    for (const ev of events) {
      const ch = ev.ch & 0x0F;
      if (ev.type === 2) {
        chProg[ch] = ev.d1;
      } else if (ev.type === 3) {
        chVol[ch] = ev.d1 / 127;
      } else if (ev.type === 4) {
        chPan[ch] = (ev.d1 - 64) / 64;
      } else if (ev.type === 0) {
        const key = (ch << 8) | ev.d1;
        const noteObj = {
          timeSec: ev.timeSec,
          durSec: 0.5,
          ch,
          midi: ev.d1,
          vel: (ev.d2 / 127) * chVol[ch],
          rawVel: ev.d2 / 127,
          prog: chProg[ch],
          pan: chPan[ch],
        };
        active.set(key, noteObj);
        notes.push(noteObj);
      } else if (ev.type === 1) {
        const key = (ch << 8) | ev.d1;
        const open = active.get(key);
        if (open) {
          open.durSec = Math.max(0.04, ev.timeSec - open.timeSec);
          active.delete(key);
        }
      }
    }
    this.midiNotes = notes;
    this.midiDurationSec = durationSec;
    if (this.ctx && this.trackStartTime) {
      const elapsed = Math.max(0, this.ctx.currentTime - this.trackStartTime);
      while (this.midiCursor < notes.length &&
             notes[this.midiCursor].timeSec < elapsed) {
        this.midiCursor++;
      }
    }
  }

  _gmCutoffHz(prog, isDrum) {
    if (isDrum) return 8500;
    if (prog === 45 || prog === 46) return 5000;
    if (prog === 47) return 1800;
    if (prog <= 7) return 5400;
    if (prog <= 15) return 6200;
    if (prog <= 23) return 4200;
    if (prog <= 31) return 4800;
    if (prog <= 39) return 2800;
    if (prog <= 55) return 3600;
    if (prog <= 63) return 3800;
    if (prog <= 79) return 4800;
    return 4200;
  }

  _effectiveGmProg(rawProg, ch) {
    if (ch === 9) return this.voice === 'organ' ? -1 : 128;
    if (this.voice === 'orchestra') return rawProg;
    if (this.voice === 'xylophone') {
      const map = {0: 10, 1: 8, 2: 49, 3: 46, 4: 45, 5: 9};
      return map[ch] !== undefined ? map[ch] : rawProg;
    }
    if (this.voice === 'bells') {
      const map = {0: 14, 1: 9, 2: 49, 3: 46, 4: 43, 5: 60};
      return map[ch] !== undefined ? map[ch] : rawProg;
    }
    if (this.voice === 'organ') {
      const map = {0: 19, 1: 52, 2: 52, 3: 19, 4: 19, 5: 60};
      return map[ch] !== undefined ? map[ch] : rawProg;
    }
    return rawProg;
  }

  toggleEngineMode() {
    const order = ['classic', 'studio', 'gm'];
    const next = order[(order.indexOf(this.engineMode) + 1) % order.length];
    return this.setEngineMode(next);
  }

  _ensureGmBank() {
    if (this.gmBank || this.gmBankPromise) return this.gmBankPromise;
    const bankUrl = new URL('../assets/gm_holiday_bank.bin', import.meta.url);
    this.gmBankPromise =
        fetch(bankUrl)
            .then((res) => (res.ok ? res.arrayBuffer() : null))
            .then((buf) => {
              if (!buf || buf.byteLength < 16) return null;
              const dv = new DataView(buf);
              const bytes = new Uint8Array(buf);
              if (bytes[0] !== 0x53 || bytes[1] !== 0x46 || bytes[2] !== 0x47 ||
                  bytes[3] !== 0x4D) {
                return null;
              }
              const version = dv.getUint16(4, true);
              const pCount = dv.getUint16(6, true);
              const rCount = dv.getUint16(8, true);
              const pcmCount = dv.getUint32(12, true);
              const progOff = 16;
              const regOff = progOff + pCount * 4;
              const pcmOff = regOff + rCount * 40;
              if (version !== 1 || buf.byteLength < pcmOff + pcmCount)
                return null;

              const progs = [];
              for (let p = 0; p < pCount; p++) {
                const o = progOff + p * 4;
                progs.push({
                  firstRegion: dv.getUint16(o, true),
                  regionCount: dv.getUint16(o + 2, true),
                });
              }
              const regs = [];
              for (let r = 0; r < rCount; r++) {
                const o = regOff + r * 40;
                regs.push({
                  rangeLow: bytes[o],
                  rangeHigh: bytes[o + 1],
                  isLooped: (bytes[o + 2] & 1) !== 0,
                  tuningCents: dv.getInt16(o + 4, true),
                  gainQ15: dv.getUint16(o + 6, true),
                  waveOffset: dv.getUint32(o + 8, true),
                  waveLength: dv.getUint32(o + 12, true),
                  loopStart: dv.getUint32(o + 16, true),
                  loopEnd: dv.getUint32(o + 20, true),
                  attackSec: dv.getFloat32(o + 24, true),
                  decaySec: dv.getFloat32(o + 28, true),
                  sustainLevel: dv.getFloat32(o + 32, true),
                  releaseSec: dv.getFloat32(o + 36, true),
                });
              }
              const pcmSigned = new Int8Array(buf, pcmOff, pcmCount);
              const waveCache = new Map();
              this.gmBank = {progs, regs, pcmSigned, waveCache};
              return this.gmBank;
            })
            .catch(() => null);
    return this.gmBankPromise;
  }

  _inferTriadThird(carol, bassMidi, bassBeats) {
    const rootPc = ((bassMidi % 12) + 12) % 12;
    const startIdx = Math.max(0, this.melodyIdx - 1);
    let coveredBeats = 0;
    let idx = startIdx;
    let hasMinor = false;
    let hasMajor = false;
    let hasSus4 = false;
    while (idx < carol.melody.length && coveredBeats < bassBeats + 0.1) {
      const [note, beats] = carol.melody[idx++];
      const m = noteToMidi(note);
      if (m !== null) {
        const iv = ((m - rootPc) % 12 + 12) % 12;
        if (iv === 3 || iv === 8 || iv === 10)
          hasMinor = true;
        else if (iv === 4 || iv === 9 || iv === 11)
          hasMajor = true;
        else if (iv === 5)
          hasSus4 = true;
      }
      coveredBeats += beats;
      if (idx - startIdx >= 5) break;
    }
    if (hasMinor && !hasMajor) return 3;
    if (hasSus4 && !hasMajor && !hasMinor) return 5;
    return 4;
  }

  _playKsHarp(midi, time, durationSec, velocity) {
    const ctx = this.ctx;
    const freq = midiToFreq(midi);
    const len =
        Math.max(16, Math.min(2048, Math.round(ctx.sampleRate / freq - 0.5)));
    const totalSec = Math.min(durationSec + 1.2, 3.0);
    const nSamp = Math.max(len + 1, Math.floor(totalSec * ctx.sampleRate));
    const buf = ctx.createBuffer(1, nSamp, ctx.sampleRate);
    const out = buf.getChannelData(0);
    const ring = new Float32Array(len);
    let lp = 0;
    const periodScale = (2 * Math.PI) / len;
    for (let k = 0; k < len; k++) {
      const white = Math.random() * 2 - 1;
      lp = lp * 0.55 + white * 0.45;
      ring[k] = lp * 0.72 + Math.sin(k * periodScale) * 0.30;
    }
    const damp = 0.9964;
    let rIdx = 0;
    for (let i = 0; i < nSamp; i++) {
      const nextIdx = (rIdx + 1 >= len) ? 0 : (rIdx + 1);
      const avg = 0.5 * (ring[rIdx] + ring[nextIdx]) * damp;
      ring[rIdx] = avg;
      out[i] = avg;
      rIdx = nextIdx;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.55, Math.min(0.55, (midi - 64) / 28));
    const g = ctx.createGain();
    g.gain.value = Math.min(0.42, velocity * 0.35);
    src.connect(g);
    g.connect(pan);
    pan.connect(this.musicBus || this.master);
    src.start(time);
    this.lastAudibleEnd = Math.max(this.lastAudibleEnd, time + totalSec);
  }

  _strikeGm(
      progSlot, midi, time, durationSec, velocity, panBias, lpCutoffHz,
      gainScale, isBass = false, notify = false) {
    const bank = this.gmBank;
    if (!bank || progSlot < 0 || progSlot >= bank.progs.length) return false;
    const prog = bank.progs[progSlot];
    if (prog.regionCount <= 0) return false;
    let reg = bank.regs[prog.firstRegion + prog.regionCount - 1];
    let matched = false;
    for (let r = prog.firstRegion; r < prog.firstRegion + prog.regionCount;
         r++) {
      const cand = bank.regs[r];
      if (midi >= cand.rangeLow && midi <= cand.rangeHigh) {
        reg = cand;
        matched = true;
        break;
      }
    }
    if (progSlot === 128 && !matched) return false;
    if (reg.waveLength <= 1) return false;

    const ctx = this.ctx;
    const key = `${reg.waveOffset}:${reg.waveLength}`;
    let ab = bank.waveCache.get(key);
    if (!ab) {
      ab = ctx.createBuffer(1, reg.waveLength, 22050);
      const ch = ab.getChannelData(0);
      for (let i = 0; i < reg.waveLength; i++) {
        ch[i] = bank.pcmSigned[reg.waveOffset + i] / 128;
      }
      bank.waveCache.set(key, ab);
    }

    const src = ctx.createBufferSource();
    src.buffer = ab;
    src.playbackRate.setValueAtTime(
        Math.pow(2, (midi + reg.tuningCents * 0.01) / 12), time);
    if (reg.isLooped) {
      src.loop = true;
      src.loopStart = reg.loopStart / 22050;
      src.loopEnd = reg.loopEnd / 22050;
    }

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(lpCutoffHz, time);
    lp.Q.value = 0.5;

    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.68, Math.min(0.68, (midi - 69) / 26 + panBias));

    const env = ctx.createGain();
    const peak = Math.max(0.001, velocity * (reg.gainQ15 / 32768) * gainScale);
    const atk = Math.max(0.004, reg.attackSec);
    const dec = Math.max(0.02, reg.decaySec);
    const sus = Math.max(0.0, Math.min(1.0, reg.sustainLevel));
    const rel = Math.max(0.03, reg.releaseSec);
    const tAtkEnd = time + atk;
    const tHoldEnd = Math.max(tAtkEnd, time + durationSec);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(peak, tAtkEnd);
    let stopAt;
    if (sus < 0.001) {
      env.gain.exponentialRampToValueAtTime(0.0001, tAtkEnd + dec);
      stopAt = tAtkEnd + dec + 0.05;
      this.lastAudibleEnd = Math.max(this.lastAudibleEnd, tAtkEnd + dec + 0.25);
    } else {
      const susGain = Math.max(0.0002, peak * sus);
      env.gain.exponentialRampToValueAtTime(
          susGain, Math.min(tHoldEnd, tAtkEnd + dec));
      env.gain.setValueAtTime(susGain, tHoldEnd);
      env.gain.exponentialRampToValueAtTime(0.0001, tHoldEnd + rel);
      stopAt = tHoldEnd + rel + 0.05;
      this.lastAudibleEnd =
          Math.max(this.lastAudibleEnd, tHoldEnd + rel + 0.35);
    }

    src.connect(lp);
    lp.connect(env);
    env.connect(pan);
    pan.connect(this.musicBus || this.master);
    src.start(time);
    src.stop(stopAt);

    if (notify && this.onNoteStrike) {
      const delayMs = Math.max(0, (time - ctx.currentTime) * 1000);
      setTimeout(() => {
        if (this.playing) this.onNoteStrike(midi, velocity, isBass);
      }, delayMs);
    }
    return true;
  }

  _strikeStudio(midi, time, durationSec, velocity, isBass, role) {
    const ctx = this.ctx;
    const freq = midiToFreq(midi);
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.65, Math.min(0.65, (midi - 72) / 26));
    pan.connect(this.musicBus || this.master);

    if (this.voice === 'xylophone' && (role === 3 || isBass)) {
      this._playKsHarp(midi, time, durationSec, velocity);
      return;
    }
    if ((this.voice === 'bells' || this.voice === 'orchestra') && role === 2) {
      // Warm detuned string-ensemble pad (-5c, 0, +5c) with slow swell.
      const atk = 0.15;
      const hold = Math.max(0.18, durationSec * 0.88);
      const rel = 0.48;
      const env = ctx.createGain();
      const peak = 0.11 * velocity;
      env.gain.setValueAtTime(0.0001, time);
      env.gain.linearRampToValueAtTime(peak, time + atk);
      env.gain.setValueAtTime(peak, time + Math.max(atk, hold));
      env.gain.exponentialRampToValueAtTime(
          0.0001, time + Math.max(atk, hold) + rel);
      env.connect(pan);
      for (const detune of [-5, 0, 5]) {
        const osc1 = ctx.createOscillator();
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(freq, time);
        osc1.detune.setValueAtTime(detune, time);
        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(freq * 2, time);
        osc2.detune.setValueAtTime(detune, time);
        const g2 = ctx.createGain();
        g2.gain.value = 0.28;
        osc1.connect(env);
        osc2.connect(g2);
        g2.connect(env);
        const stopAt = time + Math.max(atk, hold) + rel + 0.04;
        osc1.start(time);
        osc2.start(time);
        osc1.stop(stopAt);
        osc2.stop(stopAt);
      }
      this.lastAudibleEnd = Math.max(this.lastAudibleEnd, time + hold + rel);
      return;
    }
    if (this.voice === 'xylophone' && !isBass) {
      // FM Celesta carrier + decaying 3:1 modulator + crisp upper shimmer.
      const dec = Math.max(0.95, Math.min(2.1, durationSec * 1.55 + 0.55));
      const car = ctx.createOscillator();
      car.type = 'sine';
      car.frequency.setValueAtTime(freq, time);
      const mod = ctx.createOscillator();
      mod.type = 'sine';
      mod.frequency.setValueAtTime(freq * 3, time);
      const modGain = ctx.createGain();
      modGain.gain.setValueAtTime(freq * 1.15, time);
      modGain.gain.exponentialRampToValueAtTime(0.5, time + 0.075);
      mod.connect(modGain);
      modGain.connect(car.frequency);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, time);
      env.gain.linearRampToValueAtTime(0.42 * velocity, time + 0.0025);
      env.gain.exponentialRampToValueAtTime(0.0001, time + dec);
      car.connect(env);
      env.connect(pan);
      car.start(time);
      mod.start(time);
      car.stop(time + dec + 0.04);
      mod.stop(time + 0.12);

      for (const [ratio, amp, decScale] of [
               [2, 0.11, 0.48], [4, 0.045, 0.22]]) {
        const f = freq * ratio;
        if (f > 11500) continue;
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.setValueAtTime(f, time);
        const og = ctx.createGain();
        og.gain.setValueAtTime(0.0001, time);
        og.gain.linearRampToValueAtTime(amp * velocity, time + 0.002);
        og.gain.exponentialRampToValueAtTime(0.0001, time + dec * decScale);
        o.connect(og);
        og.connect(pan);
        o.start(time);
        o.stop(time + dec * decScale + 0.04);
      }
      this.lastAudibleEnd = Math.max(this.lastAudibleEnd, time + dec * 0.85);
      if (this.onNoteStrike) {
        const delayMs = Math.max(0, (time - ctx.currentTime) * 1000);
        setTimeout(() => {
          if (this.playing) this.onNoteStrike(midi, velocity, isBass);
        }, delayMs);
      }
      return;
    }
    if (this.voice === 'organ') {
      if (!isBass && role === 0 && this.noiseBuf) {
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuf;
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = Math.min(2400, freq * 1.8);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(0.03 * velocity, time);
        ng.gain.exponentialRampToValueAtTime(0.0001, time + 0.035);
        src.connect(lp);
        lp.connect(ng);
        ng.connect(pan);
        src.start(time);
      }
      this._strikeOrgan(
          midi, time, durationSec, role === 2 ? velocity * 0.65 : velocity,
          isBass);
      return;
    }
    this._strikeBell(midi, time, durationSec, velocity, isBass, role);
  }

  _strikeRoleNote(midi, time, durationSec, velocity, isBass, role = 0) {
    if (this.engineMode === 'gm' && this.gmBank) {
      let ok = false;
      if (this.voice === 'xylophone') {
        if (role === 3) {
          ok = this._strikeGm(
              46, midi, time, durationSec + 0.35, velocity, -0.14, 5000, 0.38,
              isBass);
        } else if (isBass) {
          ok = this._strikeGm(
              45, midi, time, durationSec + 0.4, velocity, -0.12, 4600, 0.34,
              true);
        } else {
          ok = this._strikeGm(
              10, midi, time, durationSec, velocity, 0.12, 6200, 0.50, false,
              true);
          this._strikeGm(
              8, midi, time, durationSec, velocity * 0.45, -0.08, 5600, 0.34,
              false);
        }
      } else if (this.voice === 'bells' || this.voice === 'orchestra') {
        if (role === 2 || isBass) {
          ok = this._strikeGm(
              49, midi, time, durationSec * 0.94, velocity, -0.10, 3400, 0.30,
              isBass);
        } else if (role === 4) {
          ok = this._strikeGm(
              9, midi, time, durationSec, velocity, 0.18, 6200, 0.28, false);
        } else {
          ok = this._strikeGm(
              14, midi, time, durationSec + 0.4, velocity, 0.08, 5600, 0.48,
              false, true);
        }
      } else {
        if (role === 2) {
          ok = this._strikeGm(
              19, midi, time, durationSec * 0.95, velocity, -0.12, 4000, 0.28,
              false);
          this._strikeGm(
              52, midi, time, durationSec * 0.95, velocity * 0.48, 0.12, 3000,
              0.26, false);
        } else {
          ok = this._strikeGm(
              19, midi, time, durationSec * 0.96, velocity,
              isBass ? -0.10 : 0.04, isBass ? 2400 : 4400, isBass ? 0.34 : 0.44,
              isBass, !isBass);
        }
      }
      if (ok) return;
    }
    if (this.engineMode === 'studio' ||
        (this.engineMode === 'gm' && !this.gmBank)) {
      this._strikeStudio(midi, time, durationSec, velocity, isBass, role);
      return;
    }
    this._strikeBell(midi, time, durationSec, velocity, isBass, role);
  }

  _strikeOrgan(midi, time, durationSec, velocity = 0.7, isBass = false) {
    const ctx = this.ctx;
    const freq = midiToFreq(midi);
    const susDur = Math.max(0.14, durationSec * 0.96);
    const rel = isBass ? 0.24 : 0.16;

    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.55, Math.min(0.55, (midi - 68) / 28));

    // Gentle low-pass keeps pipe harmonics warm and majestic
    const pipeFilter = ctx.createBiquadFilter();
    pipeFilter.type = 'lowpass';
    pipeFilter.frequency.value = isBass ? 1600 : 3800;
    pipeFilter.Q.value = 0.4;

    // Extra cathedral reverb send specifically for the church organ
    const wetSend = ctx.createGain();
    wetSend.gain.value = 0.72;

    const env = ctx.createGain();
    const peak = velocity * (isBass ? 0.24 : 0.30);
    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(peak, time + (isBass ? 0.065 : 0.042));
    env.gain.setValueAtTime(peak * 0.94, time + susDur);
    env.gain.exponentialRampToValueAtTime(0.0001, time + susDur + rel);

    // Classic church organ registration: [ratio, gain, detuneCents]
    const stops = isBass
      ? [
          [0.5, 0.38, 0.0],   // 16' sub-bass pedal
          [1.0, 0.46, 0.0],   // 8' diapason
          [1.0, 0.24, 1.8],   // gentle celeste chorus pipe
          [2.0, 0.18, -1.2],  // 4' octave
        ]
      : [
          [0.5, 0.14, 0.0],   // 16' soft sub-octave warmth
          [1.0, 0.46, 0.0],   // 8' principal
          [1.0, 0.26, 2.0],   // 8' voix celeste detuned pair
          [2.0, 0.24, -1.0],  // 4' octave
          [2.996, 0.10, 0.8], // 2-2/3' nazard
          [4.0, 0.09, -0.8],  // 2' superoctave shimmer
        ];

    const stopAt = time + susDur + rel + 0.05;
    // Account for cathedral reverb tail so the 1.0s inter-song rest starts after sound fades.
    this.lastAudibleEnd = Math.max(this.lastAudibleEnd, time + susDur + rel + 1.8);
    for (const [ratio, amp, cents] of stops) {
      const f = freq * ratio;
      if (f > 9000) continue;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, time);
      osc.detune.setValueAtTime(cents, time);
      const sg = ctx.createGain();
      sg.gain.value = amp;
      osc.connect(sg);
      sg.connect(env);
      osc.start(time);
      osc.stop(stopAt);
    }

    env.connect(pipeFilter);
    pipeFilter.connect(pan);
    pan.connect(this.musicBus || this.master);
    if (this.reverb) {
      pipeFilter.connect(wetSend);
      wetSend.connect(this.musicWetBus || this.reverb);
    }

    if (this.onNoteStrike) {
      const delayMs = Math.max(0, (time - ctx.currentTime) * 1000);
      setTimeout(() => {
        if (this.playing) this.onNoteStrike(midi, velocity, isBass);
      }, delayMs);
    }
  }

  _strikeBell(
      midi, time, durationSec, velocity = 0.7, isBass = false, role = 0) {
    if (this.voice === 'organ') {
      this._strikeOrgan(midi, time, durationSec, velocity, isBass);
      return;
    }
    const ctx = this.ctx;
    const isXylo = this.voice === 'xylophone';
    const playMidi = midi;
    const freq = midiToFreq(playMidi);

    // Pan slightly left-to-right across the stereo stage by pitch
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.65, Math.min(0.65, (playMidi - 72) / 26));
    pan.connect(this.musicBus || this.master);

    let baseDecay;
    let partials;
    if (isXylo) {
      // Tuned concert xylophone/glockenspiel bar partials (1x, 3x, 6x) — zero minor-third clash on chords!
      baseDecay = isBass ? 1.55 : Math.max(0.85, Math.min(1.95, durationSec * 1.45 + 0.50));
      partials = isBass
        ? [
            [1.0, 0.58, baseDecay],
            [2.0, 0.14, baseDecay * 0.50],
            [3.0, 0.09, baseDecay * 0.28],
          ]
        : [
            [1.0, 0.62, baseDecay],
            [2.0, 0.12, baseDecay * 0.45],
            [3.0, 0.20, baseDecay * 0.26],
            [6.0, 0.06, baseDecay * 0.10],
          ];
    } else {
      // Classic inharmonic carillon/handbell partial recipe: [ratio, gain, decaySec]
      baseDecay = isBass ? 3.4 : Math.max(1.5, Math.min(3.0, durationSec * 2.2 + 1.0));
      partials = isBass
        ? [
            [0.5, 0.08, baseDecay * 1.15],
            [1.0, 0.34, baseDecay],
            [1.189, 0.16, baseDecay * 0.78],
            [1.504, 0.11, baseDecay * 0.62],
            [2.0, 0.24, baseDecay * 0.55],
            [2.756, 0.10, baseDecay * 0.36],
          ]
        : [
            [0.5, 0.06, baseDecay * 1.05],
            [1.0, 0.38, baseDecay],
            [1.2, 0.18, baseDecay * 0.74],
            [1.504, 0.13, baseDecay * 0.60],
            [2.0, 0.30, baseDecay * 0.52],
            [2.756, 0.14, baseDecay * 0.32],
            [4.07, 0.07, baseDecay * 0.18],
          ];
    }

    for (const [ratio, amp, dec] of partials) {
      const f = freq * ratio;
      if (f > 11500) continue;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, time);

      const g = ctx.createGain();
      const peak =
          amp * velocity * (role === 2 ? 0.28 : (isBass ? 0.38 : 0.74));
      g.gain.setValueAtTime(0.0001, time);
      g.gain.linearRampToValueAtTime(peak, time + (isXylo ? 0.0025 : (isBass ? 0.012 : 0.004)));
      g.gain.exponentialRampToValueAtTime(0.0001, time + dec);

      osc.connect(g);
      g.connect(pan);
      osc.start(time);
      osc.stop(time + dec + 0.04);
    }
    this.lastAudibleEnd = Math.max(this.lastAudibleEnd, time + baseDecay * 0.85);

    // Subtle wooden/metallic mallet strike transient
    if (!isBass && this.noiseBuf) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = Math.min(7200, freq * (isXylo ? 2.6 : 3.1));
      bp.Q.value = isXylo ? 2.2 : 3.5;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime((isXylo ? 0.085 : 0.06) * velocity, time);
      ng.gain.exponentialRampToValueAtTime(0.0001, time + (isXylo ? 0.022 : 0.035));
      src.connect(bp);
      bp.connect(ng);
      ng.connect(pan);
      src.start(time);
    }

    // Schedule visual pulse callback roughly at actual note onset
    if (this.onNoteStrike) {
      const delayMs = Math.max(0, (time - ctx.currentTime) * 1000);
      setTimeout(() => {
        if (this.playing) this.onNoteStrike(midi, velocity, isBass);
      }, delayMs);
    }
  }

  _tick() {
    if (!this.playing || this.paused || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.intermissionUntil > 0) {
      if (now >= this.intermissionUntil) {
        this.intermissionUntil = 0;
        this.trackPos = (this.trackPos + 1) % this.playlist.length;
        this._startTrack(now);
      }
      return;
    }

    const carol = this._currentCarol();
    const lookAhead = 0.22;
    if (this.engineMode === 'gm' && this.gmBank && this.midiNotes.length > 0) {
      while (this.midiCursor < this.midiNotes.length &&
             this.trackStartTime + this.midiNotes[this.midiCursor].timeSec <
                 now + lookAhead) {
        const n = this.midiNotes[this.midiCursor++];
        const eff = this._effectiveGmProg(n.prog, n.ch);
        if (eff < 0) continue;
        const isDrum = n.ch === 9;
        const scale =
            isDrum ? 0.34 : (n.ch === 0 ? 0.46 : (n.ch === 4 ? 0.40 : 0.32));
        const noteTime = this.trackStartTime + n.timeSec;
        this._strikeGm(
            eff, n.midi, noteTime, n.durSec, n.vel, n.pan * 0.5,
            this._gmCutoffHz(eff, isDrum), scale, n.ch === 4, n.ch === 0);
        if (n.ch === 0) {
          this._pushShowEvent(noteTime, 'lead', n.rawVel, n.midi);
        } else if (n.ch === 1) {
          this._pushShowEvent(noteTime, 'duet', n.rawVel, n.midi);
        } else if (n.ch === 4) {
          this._pushShowEvent(noteTime, 'bass', n.rawVel, n.midi);
        } else if (n.ch === 5 || n.ch === 9) {
          this._pushShowEvent(noteTime, 'accent', n.rawVel, n.midi);
        }
      }
      if (this.midiCursor >= this.midiNotes.length &&
          now >= this.trackStartTime + this.midiDurationSec) {
        this.intermissionUntil = Math.max(now + 1.5, this.lastAudibleEnd + 1.2);
      }
      return;
    }

    // Gentle voice-specific pacing: Xylophone lively (1.05x), Organ stately (0.94x), Bells serene (0.88x)
    const tempoScale = this._tempoScale(this.voice);
    const secPerBeat = 60 / (carol.bpm * tempoScale);
    const fancy = this.engineMode !== 'classic';
    const phraseMul = fancy ?
        (0.88 +
         0.16 *
             Math.sin(
                 (this.melodyBeatPos * Math.PI) /
                 Math.max(4.0, (carol.meter || 4) * 2.0))) :
        1.0;

    while (this.melodyIdx < carol.melody.length && this.melodyNextTime < now + lookAhead) {
      const [note, beats] = carol.melody[this.melodyIdx++];
      const dur = beats * secPerBeat;
      const midi = noteToMidi(note);
      if (midi !== null) {
        const vel =
            this._metricVelocity(this.melodyBeatPos, carol.meter, midi) *
            phraseMul;
        this._strikeRoleNote(midi, this.melodyNextTime, dur, vel, false, 0);
        this._pushShowEvent(this.melodyNextTime, 'lead', vel, midi);
        const m = carol.meter || 4;
        const inBar = ((this.melodyBeatPos % m) + m) % m;
        if (fancy && this.voice === 'bells' && inBar < 0.08) {
          this._strikeRoleNote(
              Math.min(96, midi + 12), this.melodyNextTime, dur * 0.75,
              vel * 0.34, false, 4);
          this._pushShowEvent(
              this.melodyNextTime, 'accent', vel * 0.85,
              Math.min(96, midi + 12));
        }
        // Gentle xylophone decrescendo roll on long held notes (> 1.45s) so pitch stays alive
        if (this.voice === 'xylophone' && dur > 1.45) {
          const stepSec = Math.max(0.42, Math.min(0.65, secPerBeat));
          let tRoll = this.melodyNextTime + stepSec;
          let decayMul = 0.58;
          while (tRoll < this.melodyNextTime + dur - 0.25 && decayMul > 0.22) {
            this._strikeRoleNote(
                midi, tRoll, stepSec, vel * decayMul, false, 0);
            tRoll += stepSec;
            decayMul *= 0.76;
          }
        }
      }
      this.melodyNextTime += dur;
      this.melodyBeatPos += beats;
    }

    if (Array.isArray(carol.bass)) {
      while (this.bassIdx < carol.bass.length && this.bassNextTime < now + lookAhead) {
        const [note, beats] = carol.bass[this.bassIdx++];
        const dur = beats * secPerBeat;
        const midi = noteToMidi(note);
        if (midi !== null) {
          this._pushShowEvent(
              this.bassNextTime, 'bass', 0.72 * phraseMul, midi);
          if (this.voice === 'xylophone' && beats >= 2.0) {
            // Music-box broken-chord arpeggio (root -> fifth -> octave ->
            // octave+third)
            const baseMidi = midi < 52 ? midi + 12 : midi;
            const third = fancy ? this._inferTriadThird(carol, midi, beats) : 7;
            const pattern = fancy ? [0, 7, 12, 12 + third] : [0, 7, 12, 7];
            const role = fancy ? 3 : 1;
            const stepBeats = 1.0;
            const nSteps = Math.max(2, Math.floor(beats / stepBeats));
            const stepDur = dur / nSteps;
            for (let k = 0; k < nSteps; k++) {
              const arpMidi = baseMidi + pattern[k % pattern.length];
              const arpVel =
                  (k === 0 ? 0.50 : (0.30 + (k % 2 === 0 ? 0.06 : 0.0))) *
                  phraseMul;
              const jitterSec = fancy ? (k % 2) * 0.008 : 0.0;
              this._strikeRoleNote(
                  arpMidi, this.bassNextTime + k * stepDur + jitterSec, stepDur,
                  arpVel, true, role);
            }
          } else if (fancy) {
            const third = this._inferTriadThird(carol, midi, beats);
            const bassMidi = midi < 48 ? midi + 12 : midi;
            this._strikeRoleNote(
                bassMidi, this.bassNextTime, dur, 0.52 * phraseMul, true, 1);
            const innerRoot = bassMidi + 12;
            const triad = [innerRoot, innerRoot + third, innerRoot + 7];
            const rollSec = this.voice === 'xylophone' ?
                0.012 :
                (this.voice === 'organ' ? 0.014 : 0.0);
            const padRole = this.voice === 'xylophone' ? 3 : 2;
            triad.forEach((tm, ti) => {
              if (tm <= 84) {
                this._strikeRoleNote(
                    tm, this.bassNextTime + ti * rollSec, dur, 0.28 * phraseMul,
                    false, padRole);
              }
            });
          } else {
            const bassMidi = midi < 55 ? midi + 12 : midi;
            this._strikeRoleNote(
                bassMidi, this.bassNextTime, dur, 0.55, true, 1);
          }
        }
        this.bassNextTime += dur;
      }
    }

    const endTime = Array.isArray(carol.bass)
      ? Math.max(this.melodyNextTime, this.bassNextTime, this.lastAudibleEnd)
      : Math.max(this.melodyNextTime, this.lastAudibleEnd);
    const bassDone = !Array.isArray(carol.bass) || this.bassIdx >= carol.bass.length;
    if (this.melodyIdx >= carol.melody.length && bassDone && now >= Math.max(this.melodyNextTime, this.bassNextTime) - 0.1) {
      this.intermissionUntil = endTime + 1.2;
    }
  }

  start() {
    this._ensureAudio();
    if (this.ctx.state === 'suspended') this.ctx.resume();
    if (this.playing) return;
    this.playing = true;
    this._startTrack(this.ctx.currentTime);
    this.schedTimer = setInterval(() => this._tick(), 50);
  }

  stop() {
    this.playing = false;
    this.paused = false;
    this._resetShowEnvs(true);
    this._silenceMusic();
    if (this.schedTimer) {
      clearInterval(this.schedTimer);
      this.schedTimer = null;
    }
    this.intermissionUntil = 0;
  }

  pause() {
    if (!this.playing || !this.ctx || this.paused) return;
    this.paused = true;
    this._silenceMusic(0.04);
    setTimeout(() => {
      if (this.paused) this.ctx?.suspend?.();
    }, 60);
  }

  resume() {
    if (!this.playing || !this.ctx || !this.paused) return;
    this.paused = false;
    this.ctx.resume?.();
  }

  toggle() {
    if (this.playing) {
      this.stop();
      return false;
    }
    this.start();
    return true;
  }

  stepTrack(delta) {
    if (!this.playing || !this.ctx) return;
    this.intermissionUntil = 0;
    const n = this.playlist.length;
    this.trackPos = ((this.trackPos + delta) % n + n) % n;
    this._startTrack(this.ctx.currentTime);
  }

  prev() {
    this.stepTrack(-1);
  }

  skip() {
    this.stepTrack(1);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = this.volume;
  }

  currentTitle() {
    return this.playing ? this._currentCarol().title : '';
  }

  /**
   * Returns a latency-compensated AudioShowSnapshot matching Apple's
   * SnowflakeAudio for frame-accurate Stage choreography sync.
   */
  getShowSnapshot() {
    const nowSec = performance.now() * 0.001;
    const carol = this._currentCarol();
    const songIdx = this.playlist[this.trackPos % this.playlist.length] ?? 0;
    if (!this.playing || !this.ctx || !carol) {
      return {
        epoch: this._showEpoch,
        songEpoch: this._showEpoch,
        trackIndex: songIdx,
        songIndex: songIdx,
        trackTitle: carol?.title || '',
        isPlaying: false,
        isPaused: !!this.paused,
        isIntermission: false,
        isGM: false,
        beat: 0,
        beatsPerSecond: 0,
        bpm: carol?.bpm || 120,
        hostTimeSec: nowSec,
        timeSec: nowSec,
        leadEnv: 0,
        duetEnv: 0,
        bassEnv: 0,
        accentEnv: 0,
        leadMidi: this._showLeadMidi,
        bassMidi: this._showBassMidi,
        leadStrikeSeq: this._showLeadStrikeSeq,
        duetStrikeSeq: this._showDuetStrikeSeq,
      };
    }

    const audible = this._audibleAudioTime();
    const dt = Math.max(0, Math.min(0.1, audible - this._showLastAudibleTime));
    this._showLastAudibleTime = audible;
    const envDecay = Math.exp(-dt * 7.0);
    this._showLeadEnv *= envDecay;
    this._showDuetEnv *= envDecay;
    this._showBassEnv *= envDecay;
    this._showAccentEnv *= envDecay;

    let consumeCount = 0;
    while (consumeCount < this._showEvents.length &&
           this._showEvents[consumeCount].time <= audible) {
      const ev = this._showEvents[consumeCount++];
      if (audible - ev.time > 0.5) continue;
      if (ev.kind === 'lead') {
        this._showLeadEnv = Math.max(this._showLeadEnv, ev.vel);
        this._showLeadMidi = ev.midi;
        this._showLeadStrikeSeq = (this._showLeadStrikeSeq + 1) >>> 0;
      } else if (ev.kind === 'duet') {
        this._showDuetEnv = Math.max(this._showDuetEnv, ev.vel);
        this._showDuetStrikeSeq = (this._showDuetStrikeSeq + 1) >>> 0;
      } else if (ev.kind === 'bass') {
        this._showBassEnv = Math.max(this._showBassEnv, ev.vel);
        this._showBassMidi = ev.midi;
      } else if (ev.kind === 'accent') {
        this._showAccentEnv = Math.max(this._showAccentEnv, ev.vel);
      }
    }
    if (consumeCount > 0) {
      this._showEvents.splice(0, consumeCount);
    }

    const isGM =
        this.engineMode === 'gm' && !!this.gmBank && this.midiNotes.length > 0;
    const isIntermission = this.intermissionUntil > 0;
    const effBpm = isGM ? carol.bpm : carol.bpm * this._tempoScale(this.voice);
    const bps = effBpm / 60.0;
    const startT = this.trackStartTime || audible;
    const beat = Math.max(0, (audible - startT) * bps);
    const activeBps =
        this.playing && !this.paused && !isIntermission ? bps : 0.0;

    return {
      epoch: this._showEpoch,
      songEpoch: this._showEpoch,
      trackIndex: songIdx,
      songIndex: songIdx,
      trackTitle: carol.title,
      isPlaying: this.playing,
      isPaused: !!this.paused,
      isIntermission,
      isGM,
      beat,
      beatsPerSecond: activeBps,
      bpm: effBpm,
      hostTimeSec: nowSec,
      timeSec: nowSec,
      leadEnv: this._showLeadEnv,
      duetEnv: this._showDuetEnv,
      bassEnv: this._showBassEnv,
      accentEnv: this._showAccentEnv,
      leadMidi: this._showLeadMidi,
      bassMidi: this._showBassMidi,
      leadStrikeSeq: this._showLeadStrikeSeq,
      duetStrikeSeq: this._showDuetStrikeSeq,
    };
  }

  progress() {
    if (!this.playing || !this.ctx) return 0;
    if (this.intermissionUntil > 0) return 1;
    const carol = this._currentCarol();
    if (!carol) return 0;
    const totalSec = (this.engineMode === 'gm' && this.midiDurationSec > 0) ?
        this.midiDurationSec :
        Math.max(
            0.5,
            (this.trackTotalBeats || 1) *
                (60 / (carol.bpm * this._tempoScale(this.voice))));
    const elapsed = Math.max(0, this.ctx.currentTime - (this.trackStartTime || this.ctx.currentTime));
    return Math.min(1, elapsed / totalSec);
  }

  _ensureTingCtx() {
    if (!this.tingCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.tingCtx = new AC();
      this.tingMaster = this.tingCtx.createGain();
      this.tingMaster.gain.value = this.volume;
      this.tingMaster.connect(this.tingCtx.destination);
    }
    if (this.tingCtx.state === 'suspended') this.tingCtx.resume();
    return { ctx: this.tingCtx, out: this.tingMaster };
  }

  // Delicate crystalline glass "ting" for grabbing/flinging snowflakes (works even when music is off).
  // When `overrideMidi` is passed, rings at that exact melody pitch.
  playGlassTing(sizeNorm = 0.5, intensity = 0.65, panPos = 0.0, overrideMidi = null) {
    try {
      // Keep a paused carol AudioContext frozen by routing taps through a separate AudioContext.
      let ctx, out;
      if (this.paused) {
        ({ ctx, out } = this._ensureTingCtx());
      } else {
        this._ensureAudio();
        if (this.ctx.state === 'suspended') this.ctx.resume();
        ctx = this.ctx;
        out = this.master;
      }
      const now = ctx.currentTime;
      // Larger crystals ring lower & longer; melody taps use exact carol pitch.
      const baseFreq = overrideMidi !== null
        ? midiToFreq(overrideMidi + (overrideMidi < 64 ? 12 : 0))
        : 1380 + (1.0 - Math.max(0, Math.min(1, sizeNorm))) * 2450 + (Math.random() - 0.5) * 140;
      const baseDecay = overrideMidi !== null
        ? 0.92
        : 0.42 + Math.max(0, Math.min(1, sizeNorm)) * 0.58;
      const pan = ctx.createStereoPanner();
      pan.pan.value = Math.max(-0.75, Math.min(0.75, panPos));
      pan.connect(out);

      const partials = [
        [1.0, overrideMidi !== null ? 0.28 : 0.22, baseDecay],
        [2.756, 0.11, baseDecay * 0.52],
        [5.404, 0.045, baseDecay * 0.24],
      ];
      for (const [ratio, amp, dec] of partials) {
        const f = baseFreq * ratio;
        if (f > 13500) continue;
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, now);
        const g = ctx.createGain();
        const peak = amp * Math.max(0.15, Math.min(1.0, intensity));
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(peak, now + 0.0018);
        g.gain.exponentialRampToValueAtTime(0.0001, now + dec);
        osc.connect(g);
        g.connect(pan);
        osc.start(now);
        osc.stop(now + dec + 0.03);
      }
    } catch (_) {}
  }

  // Step through the current carol's melody one crystalline note per tap when music is off/paused.
  playNextMelodyTing(intensity = 0.78, panPos = 0.0) {
    const carol = this._currentCarol();
    if (!carol?.melody?.length) {
      this.playGlassTing(0.5, intensity, panPos);
      return;
    }
    const len = carol.melody.length;
    if (typeof this.tapNoteIdx !== 'number') this.tapNoteIdx = 0;
    let midi = null;
    for (let tries = 0; tries < len; tries++) {
      const [note] = carol.melody[this.tapNoteIdx % len];
      this.tapNoteIdx = (this.tapNoteIdx + 1) % len;
      midi = noteToMidi(note);
      if (midi !== null) break;
    }
    this.playGlassTing(0.5, intensity, panPos, midi);
  }
}
