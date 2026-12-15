/**
 * Pure Web Audio API synthesized handbells / celesta engine with cathedral reverb.
 * Zero external audio assets; 100% static-site / GitHub Pages compatible.
 */

import { CAROLS, noteToMidi } from './carols.js?v=31';

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function shuffleOrder(n) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

export class BellsPlayer {
  constructor({ onTrackChange = null, onNoteStrike = null } = {}) {
    this.ctx = null;
    this.master = null;
    this.reverb = null;
    this.noiseBuf = null;
    this.playing = false;
    this.volume = 0.55;
    this.voice = 'xylophone'; // 'xylophone' | 'bells' | 'organ'
    this.onTrackChange = onTrackChange;
    this.onNoteStrike = onNoteStrike;

    this.playlist = shuffleOrder(CAROLS.length);
    this.trackPos = 0;
    this.schedTimer = null;

    this.melodyIdx = 0;
    this.melodyBeatPos = 0;
    this.melodyNextTime = 0;
    this.bassIdx = 0;
    this.bassNextTime = 0;
    this.intermissionUntil = 0;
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
    master.connect(tone);
    tone.connect(comp);
    tone.connect(reverb);
    reverb.connect(revGain);
    revGain.connect(comp);
    comp.connect(ctx.destination);
  }

  _currentCarol() {
    return CAROLS[this.playlist[this.trackPos % this.playlist.length]];
  }

  _startTrack(now) {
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

  setVoice(voice) {
    if (voice === 'bells' || voice === 'organ' || voice === 'xylophone') {
      this.voice = voice;
    } else {
      this.voice = 'xylophone';
    }
    return this.voice;
  }

  toggleVoice() {
    const order = ['xylophone', 'bells', 'organ'];
    const next = order[(order.indexOf(this.voice) + 1) % order.length];
    return this.setVoice(next);
  }

  _strikeOrgan(midi, time, durationSec, velocity = 0.7, isBass = false) {
    const ctx = this.ctx;
    const freq = midiToFreq(isBass ? midi + 12 : midi);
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
    pan.connect(this.master);
    if (this.reverb) {
      pipeFilter.connect(wetSend);
      wetSend.connect(this.reverb);
    }

    if (this.onNoteStrike) {
      const delayMs = Math.max(0, (time - ctx.currentTime) * 1000);
      setTimeout(() => {
        if (this.playing) this.onNoteStrike(midi, velocity, isBass);
      }, delayMs);
    }
  }

  _strikeBell(midi, time, durationSec, velocity = 0.7, isBass = false) {
    if (this.voice === 'organ') {
      this._strikeOrgan(midi, time, durationSec, velocity, isBass);
      return;
    }
    const ctx = this.ctx;
    const isXylo = this.voice === 'xylophone';
    // Lift bass voices up an octave so they sit cleanly with the melody
    const playMidi = isBass ? midi + 12 : midi;
    const freq = midiToFreq(playMidi);

    // Pan slightly left-to-right across the stereo stage by pitch
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.65, Math.min(0.65, (playMidi - 72) / 26));
    pan.connect(this.master);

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
      const peak = amp * velocity * (isBass ? 0.38 : 0.74);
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
    if (!this.playing || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.intermissionUntil > 0) {
      if (now >= this.intermissionUntil) {
        this.intermissionUntil = 0;
        this.trackPos = (this.trackPos + 1) % this.playlist.length;
        if (this.trackPos === 0) this.playlist = shuffleOrder(CAROLS.length);
        this._startTrack(now);
      }
      return;
    }

    const carol = this._currentCarol();
    // Gentle voice-specific pacing: Xylophone lively (1.05x), Organ stately (0.94x), Bells serene (0.88x)
    const tempoScale = this.voice === 'xylophone' ? 1.05 : (this.voice === 'organ' ? 0.94 : 0.88);
    const secPerBeat = 60 / (carol.bpm * tempoScale);
    const lookAhead = 0.22;

    while (this.melodyIdx < carol.melody.length && this.melodyNextTime < now + lookAhead) {
      const [note, beats] = carol.melody[this.melodyIdx++];
      const dur = beats * secPerBeat;
      const midi = noteToMidi(note);
      if (midi !== null) {
        const vel = this._metricVelocity(this.melodyBeatPos, carol.meter, midi);
        this._strikeBell(midi, this.melodyNextTime, dur, vel, false);
        // Gentle xylophone decrescendo roll on long held notes (> 1.45s) so pitch stays alive
        if (this.voice === 'xylophone' && dur > 1.45) {
          const stepSec = Math.max(0.42, Math.min(0.65, secPerBeat));
          let tRoll = this.melodyNextTime + stepSec;
          let decayMul = 0.58;
          while (tRoll < this.melodyNextTime + dur - 0.25 && decayMul > 0.22) {
            this._strikeBell(midi, tRoll, stepSec, vel * decayMul, false);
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
          if (this.voice === 'xylophone' && beats >= 2.0) {
            // Music-box broken-chord arpeggio (root -> fifth -> octave -> fifth) — zero chord clash!
            const pattern = [0, 7, 12, 7];
            const stepBeats = beats >= 6 ? 1.0 : (beats >= 4 ? 1.0 : 0.75);
            const nSteps = Math.max(2, Math.floor(beats / stepBeats));
            const stepDur = dur / nSteps;
            for (let k = 0; k < nSteps; k++) {
              const arpMidi = midi + pattern[k % pattern.length];
              const arpVel = k === 0 ? 0.50 : (0.30 + (k % 2 === 0 ? 0.06 : 0.0));
              this._strikeBell(arpMidi, this.bassNextTime + k * stepDur, stepDur, arpVel, true);
            }
          } else {
            this._strikeBell(midi, this.bassNextTime, dur, 0.55, true);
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
      this.intermissionUntil = endTime + 1.0;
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
    if (this.schedTimer) {
      clearInterval(this.schedTimer);
      this.schedTimer = null;
    }
    this.intermissionUntil = 0;
  }

  pause() {
    if (!this.playing || !this.ctx || this.paused) return;
    this.paused = true;
    this.ctx.suspend?.();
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

  skip() {
    if (!this.playing || !this.ctx) return;
    this.intermissionUntil = 0;
    this.trackPos = (this.trackPos + 1) % this.playlist.length;
    this._startTrack(this.ctx.currentTime);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = this.volume;
  }

  currentTitle() {
    return this.playing ? this._currentCarol().title : '';
  }

  progress() {
    if (!this.playing || !this.ctx) return 0;
    if (this.intermissionUntil > 0) return 1;
    const carol = this._currentCarol();
    if (!carol) return 0;
    const tempoScale = this.voice === 'xylophone' ? 1.05 : (this.voice === 'organ' ? 0.94 : 0.88);
    const totalSec = Math.max(0.5, (this.trackTotalBeats || 1) * (60 / (carol.bpm * tempoScale)));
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
