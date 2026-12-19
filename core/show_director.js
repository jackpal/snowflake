/**
 * Multi-Timescale Ballet & Cinema Choreography Director — Port of Apple
 * ShowDirector.swift. Synchronizes 7 3D snowflakes, lighting studios,
 * materials, color-temperature gels, camera dolly zoom, and exposure/bloom to
 * the 25 holiday carols in `assets/carols_show.json`.
 *
 * Includes:
 * - StageMode ('off' | 'gentle' | 'theatrical') with Reduce Motion + WCAG
 * <= 2.0 Hz luma limiter
 * - 5 fixed shot scales (EWS, WS, MS, CU, ECU) & steady flake sizes
 * - 20 off-screen ballet blockings (handbellRow, clockface, mirrorRorschach,
 * kaleidoscopeTick, diagonalCanon, manege, opposingLines, procession,
 * fliesDrop, pasDeDeux, hexRose, cathedralArch, pendulum, vortex, goldenRing,
 * thirdsSolo, ecuSweep, dirtySingle, etc.)
 * - Multi-timescale choreography (T1 note strikes -> T2 beat -> T3
 * measure/anticipation -> T4 1-bar concert-film solo & Kuleshov reaction
 * cutaways -> T5 dip-to-dark & passing-flake wipes)
 * - Laban Effort 2nd-order springs, relational gaze, Seventh Flake protagonist,
 * and "The Lesson"
 */

import {HABITS} from './crystal_dna.js?v=9';
import {applyRelationalPerformance, applyTheLesson, GAZE_RULE, LABAN_EFFORT, quatSlerp, SeventhFlake, SlotDynamics, softenEffortForGentle, stepDampedSpring,} from './show_performance.js?v=1';
import {quatFromAxisAngle, quatMul, quatNormalize} from './trackball.js?v=5';

export const STAGE_MODES = ['off', 'gentle', 'theatrical'];
export const STAGE_LABELS = {
  off: 'Stage: Off',
  gentle: 'Stage: Gentle',
  theatrical: 'Stage: Theatrical',
};

export const STUDIO_MODE = Object.freeze({
  MIDNIGHT_MITTEN: 0,
  LIBBRECHT_DARK_FIELD: 1,
  BENTLEY_SILVER_PLATE: 2,
  CHRISTMAS_TREE: 3,
  GEMINI_NEON: 4,
});

export const MATERIAL_MODE = Object.freeze({
  MIXED: 0,
  PURE_ICE: 1,
  SILVER: 2,
  SNOW: 3,
});

// Curated theatrical gel colors (bright enough to read cleanly as tinted
// ice/silver).
const GEL_GOLD = [1.45, 1.12, 0.42];
const GEL_AMBER = [1.42, 0.88, 0.36];
const GEL_SAPPHIRE = [0.52, 0.92, 1.50];
const GEL_ICE_BLUE = [0.68, 1.08, 1.48];
const GEL_ROSE_GOLD = [1.48, 0.86, 0.98];
const GEL_EMERALD = [0.48, 1.38, 0.82];
const GEL_CRIMSON = [1.48, 0.48, 0.56];
const GEL_CHAMPAGNE = [1.36, 1.24, 0.92];
const GEL_IVORY = [1.32, 1.26, 1.08];
const GEL_AMETHYST = [1.14, 0.68, 1.48];
const GEL_COOL_SILVER = [0.88, 0.96, 1.14];

const DEFAULT_LIGHT_DIR = normalizeVec3([0.5, 0.56, 0.65]);

function normalizeVec3(v) {
  const len = Math.hypot(v[0], v[1], v[2]) || 1.0;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function makeSlotPose() {
  return {
    x: 0,
    y: 0,
    scale: 0.4,
    depthFade: 0.0,
    quat: [0, 0, 0, 1],
    pulseBoost: 0,
    tint: [1, 1, 1, 0],
    visible: false,
  };
}

function cloneSlotPose(p) {
  return {
    x: p.x,
    y: p.y,
    scale: p.scale,
    depthFade: p.depthFade,
    quat: [p.quat[0], p.quat[1], p.quat[2], p.quat[3]],
    pulseBoost: p.pulseBoost,
    tint: [p.tint[0], p.tint[1], p.tint[2], p.tint[3]],
    visible: p.visible,
  };
}

function makeDefaultFrame() {
  return {
    active: false,
    poses: [],
    studioMode: STUDIO_MODE.CHRISTMAS_TREE,
    materialMode: MATERIAL_MODE.MIXED,
    lightDir: [...DEFAULT_LIGHT_DIR],
    exposureMul: 1.0,
    bloomStrength: 0.54,
    bloomThresh: 0.80,
    tempShift: 0.0,
    bgZoom: 1.0,
    bgPanX: 0.0,
    blendWeight: 0.0,
    matchCutHabitIndex: null,
    suppressHeroLabel: false,
    recastMask: 0,
    recastMood: '',
    seventhReset: false,
  };
}

function hsvToRgb(h, s, v) {
  const hh = (h - Math.floor(h)) * 6.0;
  const c = v * s;
  const x = c * (1.0 - Math.abs((hh % 2.0) - 1.0));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 1) {
    r = c;
    g = x;
    b = 0;
  } else if (hh < 2) {
    r = x;
    g = c;
    b = 0;
  } else if (hh < 3) {
    r = 0;
    g = c;
    b = x;
  } else if (hh < 4) {
    r = 0;
    g = x;
    b = c;
  } else if (hh < 5) {
    r = x;
    g = 0;
    b = c;
  } else {
    r = c;
    g = 0;
    b = x;
  }
  return [r + m, g + m, b + m];
}

function makeShotSpec({
  studio,
  material,
  blocking,
  scale,
  cast,
  transition,
  tempBias,
  palette,
  allowInsert = false,
  backlit = false,
  splitTempo = false,
  effort = LABAN_EFFORT.glide,
  gaze = GAZE_RULE.NONE,
}) {
  return {
    studio,
    material,
    blocking,
    scale,
    cast,
    transition,
    tempBias,
    palette,
    allowInsert,
    backlit,
    splitTempo,
    effort,
    gaze,
  };
}

export class ShowDirector {
  constructor(showData = null) {
    this.carols = {};
    if (showData) this.setShowData(showData);

    this.lastEpoch = -1;
    this.lastMatchCutBar = -1;
    this.lastLumaJumpTime = -10.0;

    // T1 (note-to-note) strike tracking & handbell ring envelopes.
    this.lastLeadStrikeSeq = 0;
    this.lastDuetStrikeSeq = 0;
    this.noteKick = 0;
    this.duetKick = 0;
    this.noteTiltSign = 1.0;
    this.noteRingPhase = 0;
    this.handbellEnvs = [];

    // T4 (phrase insert cutaway) state.
    this.insertActive = false;
    this.insertDipTimer = 0;

    // Active vs pending scene state for dip-to-dark and passing-flake wipe
    // transitions.
    this.hasCommittedScene = false;
    this.committedStudio = STUDIO_MODE.CHRISTMAS_TREE;
    this.committedMaterial = MATERIAL_MODE.MIXED;
    this.pendingStudio = null;
    this.pendingMaterial = null;
    this.activeTransition = 'dipToDark';
    this.transElapsed = 0;
    this.transDuration = 0;
    this.transSwapped = false;
    this.snapPosesOnMidpoint = false;
    this.wipeDir = 1.0;

    // Per-slot smoothed poses, second-order spring dynamics, and the Seventh
    // Flake protagonist.
    this.smoothedPoses = [];
    this.dynamics = [];
    this.seventh = new SeventhFlake();
    this.smoothedExposureMul = 1.0;
    this.smoothedTempShift = 0.0;
    this.smoothedLightDir = [...DEFAULT_LIGHT_DIR];
    this.blend = 0.0;
    this.smoothedBeat = 0.0;
    this.hasSmoothedBeat = false;
    this.smoothedPitchY = 0.0;
    this.lastFrame = makeDefaultFrame();

    // Central photosensitivity safety (WCAG 2.3.1: <= 2.0 Hz full-screen
    // luminance jumps).
    this.minLumaJumpInterval = 0.65;
  }

  setShowData(data) {
    if (!data || typeof data !== 'object') return;
    if (data.carols && typeof data.carols === 'object') {
      this.carols = data.carols;
    } else {
      this.carols = data;
    }
  }

  get isActive() {
    return this.blend > 0.004;
  }

  reset() {
    this.lastEpoch = -1;
    this.lastMatchCutBar = -1;
    this.hasCommittedScene = false;
    this.pendingStudio = null;
    this.pendingMaterial = null;
    this.transDuration = 0;
    this.transElapsed = 0;
    this.transSwapped = false;
    this.snapPosesOnMidpoint = false;
    this.insertActive = false;
    this.insertDipTimer = 0;
    this.noteKick = 0;
    this.duetKick = 0;
    this.handbellEnvs = [];
    this.smoothedPoses = [];
    this.dynamics = [];
    this.seventh.reset();
    this.blend = 0;
    this.hasSmoothedBeat = false;
    this.smoothedPitchY = 0;
    this.lastFrame = makeDefaultFrame();
  }

  _startTransition(toStudio, toMaterial, style, duration, snapPoses) {
    this.pendingStudio = toStudio;
    this.pendingMaterial = toMaterial;
    if (this.transDuration <= 0 || this.transSwapped) {
      this.activeTransition = style;
      this.transElapsed = 0;
      this.transDuration = Math.max(0.28, duration);
      this.transSwapped = false;
      this.wipeDir = -this.wipeDir;
    }
    this.snapPosesOnMidpoint = this.snapPosesOnMidpoint || snapPoses;
  }

  evaluate({
    mode = 'off',
    snapshot = null,
    targetHostTime = 0,
    dt = 1 / 60,
    aspect = 1.0,
    slotCount = 7,
    hdrEnabled = false,
    isTvOS = false,
    focusedHold = false,
    reduceMotion = false,
  }) {
    const out = makeDefaultFrame();
    const effectiveMode =
        mode === 'theatrical' && reduceMotion ? 'gentle' : mode;
    const isPlaying = !!(snapshot && snapshot.isPlaying);
    const shouldRun = effectiveMode !== 'off' && isPlaying && slotCount > 0;

    const fadeRate = shouldRun ? 1.5 : 1.3;
    this.blend +=
        ((shouldRun ? 1.0 : 0.0) - this.blend) * Math.min(1.0, dt * fadeRate);
    if (!shouldRun && this.blend < 0.004) {
      this.reset();
      return out;
    }
    if (!shouldRun) {
      return {
        ...this.lastFrame,
        active: true,
        blendWeight: this.blend,
        recastMask: 0,
        matchCutHabitIndex: null,
        seventhReset: false,
      };
    }

    out.active = true;
    out.blendWeight = this.blend;

    const isTheatrical = effectiveMode === 'theatrical';
    const cdt = Math.min(0.05, Math.max(0.001, dt));

    if (this.smoothedPoses.length !== slotCount) {
      this.smoothedPoses =
          Array.from({length: slotCount}, () => makeSlotPose());
      this.handbellEnvs = new Array(slotCount).fill(0);
      this.dynamics = Array.from({length: slotCount}, () => new SlotDynamics());
    }

    // T1 (note-to-note): detect new note strikes even on repeated pitches.
    const kickDecay = Math.exp(-dt * 11.0);
    const bellDecay = Math.exp(-dt * 5.2);
    this.noteKick *= kickDecay;
    this.duetKick *= kickDecay;
    this.noteRingPhase += dt * 34.0;
    for (let i = 0; i < slotCount; i++) this.handbellEnvs[i] *= bellDecay;

    const leadStrikeSeq = snapshot.leadStrikeSeq | 0;
    const duetStrikeSeq = snapshot.duetStrikeSeq | 0;
    const leadEnv = snapshot.leadEnv || 0;
    const duetEnv = snapshot.duetEnv || 0;
    const bassEnv = snapshot.bassEnv || 0;
    const accentEnv = snapshot.accentEnv || 0;
    const leadMidi = snapshot.leadMidi ?? 67;

    if (leadStrikeSeq !== this.lastLeadStrikeSeq) {
      this.lastLeadStrikeSeq = leadStrikeSeq;
      this.noteKick = Math.max(this.noteKick, Math.max(0.55, leadEnv));
      this.noteTiltSign = -this.noteTiltSign;
      const norm = Math.max(0, Math.min(1, (leadMidi - 57) / 22.0));
      const bucket = Math.round(norm * Math.max(1, slotCount - 1));
      this.handbellEnvs[Math.max(0, Math.min(slotCount - 1, bucket))] = 1.0;
    }
    if (duetStrikeSeq !== this.lastDuetStrikeSeq) {
      this.lastDuetStrikeSeq = duetStrikeSeq;
      this.duetKick = Math.max(this.duetKick, Math.max(0.50, duetEnv));
    }

    // Extrapolate beat to the display's target presentation timestamp.
    const snapTimeSec =
        snapshot.hostTimeSec ?? snapshot.timeSec ?? targetHostTime;
    const bps = snapshot.beatsPerSecond || 0;
    let rawBeat;
    if (snapshot.isPaused || snapshot.isIntermission) {
      rawBeat = snapshot.beat || 0;
    } else {
      const leadSec =
          Math.max(-0.25, Math.min(0.35, targetHostTime - snapTimeSec));
      rawBeat = Math.max(0.0, (snapshot.beat || 0) + leadSec * bps);
    }
    if (!this.hasSmoothedBeat || Math.abs(rawBeat - this.smoothedBeat) > 1.5) {
      this.smoothedBeat = rawBeat;
      this.hasSmoothedBeat = true;
    } else {
      this.smoothedBeat +=
          (rawBeat - this.smoothedBeat) * Math.min(1.0, dt * 20.0);
    }
    const beat = this.smoothedBeat;

    const trackTitle = snapshot.trackTitle || '';
    const carol = this.carols[trackTitle] || null;
    const meter = carol?.meter ?? 4.0;
    const archetype = carol?.archetype ?? 'carousel';
    const sections = (snapshot.isGM ? carol?.gm : carol?.score) || [];
    let activeSection = null;
    for (let i = sections.length - 1; i >= 0; i--) {
      if (beat >= sections[i].s && beat < sections[i].e) {
        activeSection = sections[i];
        break;
      }
    }
    if (!activeSection && sections.length > 0) {
      activeSection = sections[sections.length - 1];
    }

    const style = activeSection?.st ?? 'full';
    const mood = activeSection?.m ?? 0;
    const tag = activeSection?.tag ?? '';

    const secStart = activeSection?.s ?? 0.0;
    const secEnd = activeSection?.e ?? (secStart + 32.0);
    const secBeat = Math.max(0.0, beat - secStart);
    const secProgress = Math.max(
        0.0, Math.min(1.0, secBeat / Math.max(1.0, secEnd - secStart)));

    // T2 (beat) and T3 (measure) indices.
    const beatIdx = Math.max(0, Math.floor(beat));
    const safeMeter = Math.max(1.0, meter);
    const barIdx = Math.max(0, Math.floor(beat / safeMeter));
    const barFrac = (beat / safeMeter) - Math.floor(beat / safeMeter);

    // Active cue inspection.
    let activeGoldenRing = 0;
    let isFrozen = false;
    let isDolly = false;
    let vanishPulse = false;
    if (carol?.cues &&
        (snapshot.isGM || trackTitle === 'The Twelve Days of Christmas')) {
      for (const c of carol.cues) {
        const endB = c.e ?? (c.b + 2.0);
        if (beat >= c.b && beat < endB) {
          if (c.a === 'golden_ring')
            activeGoldenRing = c.n ?? 1;
          else if (c.a === 'freeze')
            isFrozen = true;
          else if (c.a === 'dolly')
            isDolly = true;
          else if (c.a === 'vanish')
            vanishPulse = true;
        }
      }
    }

    const shot = this._resolveShot({
      archetype,
      style,
      tag,
      mood,
      goldenRing: activeGoldenRing,
      beat,
      meter,
      secBeat,
      isTheatrical,
    });
    this._assignEffortAndGaze(shot, archetype, tag);

    // T4 (phrase): concert-film solo insert cutaway on bar 2 of each 4-bar
    // phrase, returning seamlessly to the continuously running master shot on
    // bar 3.
    const phraseBar = barIdx % 4;
    const phraseGroup = Math.floor(barIdx / 4);
    const wantInsert = isTheatrical && shot.allowInsert &&
        !snapshot.isIntermission && activeGoldenRing === 0 && phraseBar === 2 &&
        secBeat >= meter * 1.5;

    let didSnapMidpoint = false;
    if (wantInsert !== this.insertActive && this.transDuration <= 0) {
      if (targetHostTime - this.lastLumaJumpTime >= this.minLumaJumpInterval) {
        this.insertActive = wantInsert;
        this.insertDipTimer = 0.24;
        didSnapMidpoint = true;
        this.lastLumaJumpTime = targetHostTime;
      }
    } else if (!shot.allowInsert || snapshot.isIntermission) {
      this.insertActive = false;
    }
    if (this.insertDipTimer > 0) {
      this.insertDipTimer = Math.max(0, this.insertDipTimer - dt);
    }

    // T5 (section / epoch): dip-to-dark or passing-flake wipe transitions.
    let epochChanged = false;
    const snapEpoch = snapshot.epoch ?? snapshot.songEpoch ?? 0;
    if (snapEpoch !== this.lastEpoch) {
      epochChanged = true;
      this.lastEpoch = snapEpoch;
      this.lastMatchCutBar = -1;
      this.hasSmoothedBeat = false;
      this.insertActive = false;
      this.seventh.reset();
      if (!this.hasCommittedScene) {
        this.committedStudio = shot.studio;
        this.committedMaterial = shot.material;
        this.hasCommittedScene = true;
        didSnapMidpoint = true;
      } else {
        this._startTransition(
            shot.studio,
            shot.material,
            'dipToDark',
            isTheatrical ? 0.56 : 0.72,
            true,
        );
      }
    } else if (!this.hasCommittedScene) {
      this.committedStudio = shot.studio;
      this.committedMaterial = shot.material;
      this.hasCommittedScene = true;
      didSnapMidpoint = true;
    } else if (
        shot.studio !== this.committedStudio ||
        shot.material !== this.committedMaterial) {
      const alreadyQueued = this.pendingStudio === shot.studio &&
          this.pendingMaterial === shot.material;
      const canSwap =
          targetHostTime - this.lastLumaJumpTime >= this.minLumaJumpInterval;
      if (!alreadyQueued && canSwap) {
        const tStyle = isTheatrical && shot.studio !== this.committedStudio &&
                shot.transition === 'passingWipe' ?
            'passingWipe' :
            'dipToDark';
        const dur = isTheatrical ?
            (tStyle === 'passingWipe' ? 0.56 :
                                        (activeGoldenRing > 0 ? 0.40 : 0.54)) :
            0.78;
        this._startTransition(
            shot.studio,
            shot.material,
            tStyle,
            dur,
            shot.studio !== this.committedStudio,
        );
      }
    }

    let dipMul = 1.0;
    let wipeU = -1.0;
    if (this.transDuration > 0) {
      this.transElapsed += dt;
      const half = this.transDuration * 0.5;
      if (!this.transSwapped && this.transElapsed >= half) {
        this.transSwapped = true;
        if (this.pendingStudio !== null)
          this.committedStudio = this.pendingStudio;
        if (this.pendingMaterial !== null)
          this.committedMaterial = this.pendingMaterial;
        this.pendingStudio = null;
        this.pendingMaterial = null;
        this.lastLumaJumpTime = targetHostTime;
        didSnapMidpoint = this.snapPosesOnMidpoint;
        this.snapPosesOnMidpoint = false;
      }
      if (this.transElapsed >= this.transDuration) {
        this.transDuration = 0;
        this.transElapsed = 0;
        this.transSwapped = false;
      } else {
        const u = this.transElapsed / this.transDuration;
        const s = Math.sin(u * Math.PI);
        if (this.activeTransition === 'passingWipe') {
          wipeU = u;
          dipMul = 1.0 - 0.36 * (s * s);
        } else {
          dipMul = 1.0 - 0.94 * (s * s);
        }
      }
    }
    if (this.insertDipTimer > 0) {
      const s = Math.sin((this.insertDipTimer / 0.24) * Math.PI);
      dipMul *= 1.0 - 0.42 * s;
    }

    const blocking = snapshot.isIntermission ?
        {type: 'wingsExit'} :
        (activeGoldenRing > 0 ? {type: 'goldenRing'} : shot.blocking);
    const castCount =
        snapshot.isIntermission ? slotCount : Math.min(slotCount, shot.cast);
    const batonRank = barIdx % Math.max(1, castCount);
    // Every 3rd insert cutaway becomes a Kuleshov reaction shot of the Seventh
    // Flake (rank 6).
    const insertRank = isTheatrical && slotCount >= 7 &&
            castCount < slotCount && phraseGroup % 3 === 2 ?
        slotCount - 1 :
        phraseGroup % Math.min(3, Math.max(1, castCount));

    // Envelopes & gentle pitch-to-altitude.
    const energy = Math.min(
        1.0,
        leadEnv * 0.48 + duetEnv * 0.22 + bassEnv * 0.42 + accentEnv * 0.28,
    );
    const targetPitchY =
        Math.max(-0.12, Math.min(0.16, (leadMidi - 67.0) * 0.012));
    this.smoothedPitchY +=
        (targetPitchY - this.smoothedPitchY) * Math.min(1.0, dt * 2.8);

    let localBeat = beat;
    if (isFrozen && isTheatrical) {
      const freezeCue = carol?.cues?.find((c) => c.a === 'freeze');
      if (freezeCue && typeof freezeCue.b === 'number') {
        localBeat = freezeCue.b;
      }
    }

    // Match-on-action habit swap during Carol of the Bells manege climax (bars
    // 25-32).
    if (isTheatrical && tag === 'cotb_5' && barIdx !== this.lastMatchCutBar) {
      this.lastMatchCutBar = barIdx;
      out.matchCutHabitIndex = (barIdx * 3) % Math.max(1, HABITS.length);
      out.suppressHeroLabel = true;
    } else if (tag !== 'cotb_5') {
      this.lastMatchCutBar = -1;
    }

    out.bgZoom =
        isTheatrical && isDolly ? 1.0 - 0.12 * Math.sin(localBeat * 0.25) : 1.0;

    // Key light sweeps smoothly; backlit mode pushes Z negative for luminous
    // rim silhouettes.
    const lightAngle = beat * (isFrozen ? 0.38 : 0.14) +
        accentEnv * (isTheatrical ? 0.40 : 0.14);
    const lightY =
        tag.startsWith('wtk_') ? 0.24 : 0.50 + 0.14 * Math.sin(beat * 0.08);
    const lightZ = shot.backlit ? -0.78 : 0.48 + Math.sin(lightAngle) * 0.26;
    const targetLight =
        normalizeVec3([Math.cos(lightAngle) * 0.86, lightY, lightZ]);
    const lBlend = Math.min(1.0, dt * 3.0);
    this.smoothedLightDir = normalizeVec3([
      this.smoothedLightDir[0] +
          (targetLight[0] - this.smoothedLightDir[0]) * lBlend,
      this.smoothedLightDir[1] +
          (targetLight[1] - this.smoothedLightDir[1]) * lBlend,
      this.smoothedLightDir[2] +
          (targetLight[2] - this.smoothedLightDir[2]) * lBlend,
    ]);
    out.lightDir = [...this.smoothedLightDir];

    // Color temperature.
    let targetTemp = shot.tempBias;
    if (activeGoldenRing > 0) targetTemp = 0.86;
    if (tag === 'sn_2' || tag === 'sn_3')
      targetTemp = -0.15 + 0.35 * secProgress;
    this.smoothedTempShift +=
        (targetTemp - this.smoothedTempShift) * Math.min(1.0, dt * 1.8);
    out.tempShift = this.smoothedTempShift;

    // Exposure & bloom.
    let targetExp = 1.0 + energy * (isTheatrical ? 0.12 : 0.05);
    if (snapshot.isIntermission) targetExp = 0.56;
    if (tag === 'sn_3') targetExp = 1.0 - 0.58 * secProgress;
    this.smoothedExposureMul +=
        (targetExp - this.smoothedExposureMul) * Math.min(1.0, dt * 6.0);
    out.exposureMul = this.smoothedExposureMul * dipMul;

    const swell = (isFrozen ? 0.42 : energy) * (isTheatrical ? 1.0 : 0.45);
    if (hdrEnabled) {
      out.bloomStrength = 0.54 + swell * 0.28;
      out.bloomThresh = Math.max(0.62, 0.80 - swell * 0.14);
    } else {
      out.bloomStrength = Math.min(0.68, 0.54 + swell * 0.14);
      out.bloomThresh = Math.max(0.56, 0.80 - swell * 0.22);
    }

    out.studioMode = this.committedStudio;
    out.materialMode = this.committedMaterial;
    out.recastMood = tag.startsWith('wtk_') ? tag : archetype;
    if (epochChanged && slotCount <= 8) {
      out.recastMask = (1 << slotCount) - 1;
      out.seventhReset = true;
    }

    const safeAspect = Math.max(0.40, aspect * (isTvOS ? 0.78 : 0.88));
    const wingX = Math.max(aspect, 0.42) + 0.58;
    const flyY = 1.52;
    const isPortrait = aspect < 0.85;
    const sixtyDeg = Math.PI / 3.0;

    const effort =
        isTheatrical ? shot.effort : softenEffortForGentle(shot.effort);
    const scaleAlpha = 1.0 - Math.exp(-cdt * 2.6);
    const quatAlpha = 1.0 - Math.exp(-cdt * effort.omegaRot);
    const fadeAlpha = 1.0 - Math.exp(-cdt * 2.8);
    const tintAlpha = 1.0 - Math.exp(-cdt * 4.5);

    const activePalette =
        activeGoldenRing > 0 ? {type: 'goldAll'} : shot.palette;
    const isLateralTraffic = blocking.type === 'diagonalCanon' ||
        blocking.type === 'opposingLines' || blocking.type === 'manege' ||
        blocking.type === 'procession';
    const isRehearseScene = blocking.type === 'handbellRow' ||
        blocking.type === 'clockface' || blocking.type === 'kaleidoscopeTick';

    const targets = new Array(slotCount);
    for (let i = 0; i < slotCount; i++) {
      const isHero = i === slotCount - 1;
      const rankFromHero = slotCount - 1 - i;
      const target = this._computeTargetPose({
        index: i,
        slotCount,
        castCount,
        isHero,
        blocking,
        shotScale: shot.scale,
        tag,
        beat: localBeat,
        secBeat,
        meter,
        secProgress,
        beatIdx,
        barIdx,
        barFrac,
        batonRank,
        aspect,
        safeAspect,
        wingX,
        flyY,
        isPortrait,
        pitchY: this.smoothedPitchY,
        leadEnv,
        duetEnv,
        bassEnv,
        accentEnv,
        noteKick: this.noteKick,
        duetKick: this.duetKick,
        noteTiltSign: this.noteTiltSign,
        noteRingPhase: this.noteRingPhase,
        bellEnv: this.handbellEnvs[i],
        sixtyDeg,
        isTheatrical,
        vanishPulse,
        splitTempo: shot.splitTempo,
      });
      target.tint = this._computeTint({
        palette: activePalette,
        index: i,
        rankFromHero,
        castCount,
        isHero,
        beat: localBeat,
        beatIdx,
        batonRank,
        bellEnv: this.handbellEnvs[i],
        noteKick: this.noteKick,
      });
      targets[i] = target;
    }

    // Update the Seventh Flake protagonist (slot 0) before relational gaze so
    // the hero can look back.
    if (didSnapMidpoint) {
      this.seventh.snapToHome(safeAspect, isPortrait, isLateralTraffic);
    }
    let seventhOwnsZero = false;
    if (slotCount >= 7 && !snapshot.isIntermission && !this.insertActive &&
        wipeU < 0) {
      const zeroPose = cloneSlotPose(targets[0]);
      seventhOwnsZero = this.seventh.update({
        targets,
        castCount,
        slotCount,
        tag,
        archetype,
        beat: localBeat,
        secProgress,
        phraseGroup,
        batonRank,
        accentEnv,
        noteKick: this.noteKick,
        bellEnv: this.handbellEnvs[0],
        isRehearseScene,
        isLateralTraffic,
        isFrozen,
        isTheatrical,
        safeAspect,
        isPortrait,
        dt: cdt,
        outPose: zeroPose,
      });
      if (seventhOwnsZero) {
        targets[0] = zeroPose;
      }
    }

    // Apply swing-only relational gaze, anticipation wind-up, and courtesy
    // edge-slip.
    if (!snapshot.isIntermission && !this.insertActive && wipeU < 0) {
      applyRelationalPerformance({
        targets,
        dynamics: this.dynamics,
        gazeRule: shot.gaze,
        effort,
        batonRank,
        handbellEnvs: this.handbellEnvs,
        barFrac,
        dt: cdt,
        isLateralTraffic,
        isTheatrical,
        skipSlotZero: seventhOwnsZero,
        heroLookAtZero: tag === 'cotb_7' && seventhOwnsZero,
      });
      const lessonActive = applyTheLesson({
        targets,
        tag,
        secBeat,
        meter,
        barFrac,
        secProgress,
        safeAspect,
        isPortrait,
        isTheatrical,
      });
      if (lessonActive) {
        this.insertActive = false;
      }
    }

    const joinWash = this.seventh.joinWash;
    for (let i = 0; i < slotCount; i++) {
      const isHero = i === slotCount - 1;
      const rankFromHero = slotCount - 1 - i;
      const target = targets[i];

      if (joinWash > 0.01 && i > 0) {
        const g = SeventhFlake.AMBER_GEL;
        const w = joinWash * 0.55;
        target.tint = [
          target.tint[0] * (1 - w) + g[0] * w,
          target.tint[1] * (1 - w) + g[1] * w,
          target.tint[2] * (1 - w) + g[2] * w,
          Math.max(target.tint[3], g[3] * w),
        ];
      }

      // T4: concert-film solo insert cutaway (includes Seventh Flake Kuleshov
      // reaction shot).
      if (this.insertActive && wipeU < 0) {
        if (rankFromHero === insertRank) {
          const isReaction = i === 0 && castCount < slotCount;
          const side = phraseGroup % 2 === 0 ? 0.42 : -0.42;
          target.x = side * safeAspect + Math.sin(localBeat * 0.4) * 0.04;
          target.y = 0.06 + this.smoothedPitchY * 0.25;
          target.scale = isReaction ? (isPortrait ? 0.62 : 0.74) :
                                      (isPortrait ? 0.78 : 0.92);
          target.depthFade = 1.0;
          if (isReaction) target.tint = [...SeventhFlake.AMBER_GEL];
          const kickTilt = this.noteTiltSign * this.noteKick * 0.14;
          target.quat = quatNormalize(
              quatMul(
                  quatFromAxisAngle([0, 0, 1], localBeat * sixtyDeg * 0.5),
                  quatFromAxisAngle([0, 1, 0], kickTilt + 0.18),
                  ),
          );
          target.pulseBoost = Math.max(
              target.pulseBoost,
              this.noteKick * 0.75 + this.duetKick * 0.55,
          );
          target.visible = true;
        } else {
          target.visible = false;
          target.depthFade = 0;
        }
      }

      // Passing-flake wipe: sweep oversized hero crystal across lens to mask
      // studio swap.
      if (isHero && wipeU >= 0.0 && wipeU <= 1.0) {
        const smoothU = wipeU * wipeU * (3.0 - 2.0 * wipeU);
        const wipeSpan = wingX + 0.95;
        target.x = this.wipeDir * (-wipeSpan + smoothU * 2.0 * wipeSpan);
        target.y = Math.sin(wipeU * Math.PI) * 0.06;
        target.scale = isPortrait ? 1.55 : 1.75;
        target.depthFade = 0.92;
        const axisLen = Math.hypot(0.2, 1.0);
        target.quat = quatNormalize(
            quatMul(
                quatFromAxisAngle([0, 0, 1], wipeU * Math.PI * 0.7),
                quatFromAxisAngle([0.2 / axisLen, 1.0 / axisLen, 0], 0.14),
                ),
        );
        target.visible = true;
      }

      let cur = this.smoothedPoses[i];
      const targetFade = target.visible ? target.depthFade : 0.0;
      const curOffScreen =
          Math.abs(cur.x) > wingX - 0.08 || Math.abs(cur.y) > flyY - 0.08;
      const largeWrap =
          Math.hypot(target.x - cur.x, target.y - cur.y) > wingX * 1.45;

      const wasVisible = cur.depthFade > 0.01;
      if (didSnapMidpoint || (isHero && wipeU >= 0.0) ||
          (curOffScreen && largeWrap)) {
        cur = cloneSlotPose(target);
        cur.depthFade = targetFade;
        this.dynamics[i].zeroVelocity();
        if (i < 8 && (didSnapMidpoint || (curOffScreen && largeWrap))) {
          // Keep Seventh Flake (slot 0) consistent within a song; recast only
          // on epoch change.
          if (i > 0 || epochChanged) {
            out.recastMask |= 1 << i;
          }
        }
      } else if (
          seventhOwnsZero && i === 0 && !this.insertActive && wipeU < 0) {
        // Seventh Flake integrates its own spring directly.
        cur = cloneSlotPose(target);
        cur.depthFade = targetFade;
        this.dynamics[i].zeroVelocity();
      } else if (cur.depthFade < 0.015 && targetFade > 0.015) {
        cur.x = target.x;
        cur.y = target.y;
        cur.scale = target.scale;
        cur.quat = [...target.quat];
        cur.tint = [...target.tint];
        cur.depthFade += (targetFade - cur.depthFade) * fadeAlpha;
        this.dynamics[i].zeroVelocity();
      } else if (!target.visible) {
        cur.depthFade += (0.0 - cur.depthFade) * fadeAlpha;
        this.dynamics[i].zeroVelocity();
      } else {
        [cur.x, this.dynamics[i].vx] = stepDampedSpring(
            cur.x,
            this.dynamics[i].vx,
            target.x,
            effort.omegaPos,
            effort.zetaPos,
            cdt,
        );
        [cur.y, this.dynamics[i].vy] = stepDampedSpring(
            cur.y,
            this.dynamics[i].vy,
            target.y,
            effort.omegaPos,
            effort.zetaPos,
            cdt,
        );
        cur.scale += (target.scale - cur.scale) * scaleAlpha;
        cur.quat = quatSlerp(cur.quat, target.quat, quatAlpha);
        cur.depthFade += (targetFade - cur.depthFade) * fadeAlpha;
        cur.tint = [
          cur.tint[0] + (target.tint[0] - cur.tint[0]) * tintAlpha,
          cur.tint[1] + (target.tint[1] - cur.tint[1]) * tintAlpha,
          cur.tint[2] + (target.tint[2] - cur.tint[2]) * tintAlpha,
          cur.tint[3] + (target.tint[3] - cur.tint[3]) * tintAlpha,
        ];
      }

      cur.pulseBoost = target.pulseBoost;
      cur.visible = cur.depthFade > 0.01;
      if (wasVisible && !cur.visible && i > 0 && i < 8) {
        out.recastMask |= 1 << i;
      }
      this.smoothedPoses[i] = cur;
    }

    out.poses = this.smoothedPoses.map((p) => cloneSlotPose(p));
    this.lastFrame = out;
    return out;
  }

  _computeTint({
    palette,
    index,
    rankFromHero,
    castCount,
    isHero,
    beat,
    beatIdx,
    batonRank,
    bellEnv,
    noteKick,
  }) {
    switch (palette.type) {
      case 'none':
        return [1, 1, 1, 0];
      case 'accentSolo': {
        const active = isHero || (rankFromHero === batonRank && castCount > 3);
        const a = active ? palette.str : 0.0;
        return [palette.col[0], palette.col[1], palette.col[2], a];
      }
      case 'dualTeam': {
        const c = rankFromHero % 2 === 0 ? palette.cA : palette.cB;
        return [c[0], c[1], c[2], palette.str];
      }
      case 'trioMagi': {
        if (rankFromHero === 0)
          return [...GEL_CHAMPAGNE, 0.55];                    // Guiding star
        if (rankFromHero === 1) return [...GEL_GOLD, 0.78];   // Gold
        if (rankFromHero === 2) return [...GEL_IVORY, 0.55];  // Frankincense
        return [...GEL_AMETHYST, 0.78];                       // Myrrh
      }
      case 'rainbow': {
        const shift = palette.chase ? beat * 0.08 : 0.0;
        const hue = index / Math.max(1, castCount) + shift;
        const rgb = hsvToRgb(hue, 0.62, 1.38);
        return [rgb[0], rgb[1], rgb[2], palette.str];
      }
      case 'goldAll':
        return [...GEL_GOLD, 0.85];
      case 'beatChase': {
        const activeIdx = beatIdx % Math.max(1, castCount);
        const isLit = rankFromHero === activeIdx || bellEnv > 0.35;
        if (isLit) {
          const boost = Math.max(
              palette.str,
              Math.min(0.92, palette.str + Math.max(bellEnv, noteKick) * 0.25),
          );
          return [palette.hot[0], palette.hot[1], palette.hot[2], boost];
        }
        return [
          palette.base[0], palette.base[1], palette.base[2], palette.str * 0.45
        ];
      }
      default:
        return [1, 1, 1, 0];
    }
  }

  _assignEffortAndGaze(spec, archetype, tag) {
    switch (tag) {
      case 'sn_1':
      case 'sn_2':
      case 'sn_3':
        spec.effort = LABAN_EFFORT.float;
        spec.gaze = tag === 'sn_1' ? GAZE_RULE.CAMERA : GAZE_RULE.PARTNER;
        return;
      case 'wtk_1':
      case 'wtk_2':
        spec.effort = LABAN_EFFORT.press;
        spec.gaze = spec.cast === 1 ? GAZE_RULE.CAMERA : GAZE_RULE.HERO;
        return;
      case 'wtk_3':
        spec.effort = LABAN_EFFORT.glide;
        spec.gaze = GAZE_RULE.HERO;
        return;
      case 'cotb_1':
      case 'cotb_2':
      case 'cotb_6':
      case 'cotb_8':
        spec.effort = LABAN_EFFORT.flick;
        spec.gaze =
            tag === 'cotb_6' ? GAZE_RULE.ACTIVE_BELL : GAZE_RULE.BATON_HOLDER;
        return;
      case 'cotb_3':
      case 'cotb_4':
        spec.effort = LABAN_EFFORT.flick;
        spec.gaze = GAZE_RULE.TRAVEL_TANGENT;
        return;
      case 'cotb_5':
      case 'cotb_9':
      case 'cotb_10':
        spec.effort = LABAN_EFFORT.punch;
        spec.gaze = GAZE_RULE.HERO;
        return;
      case 'ohn_intimate':
      case 'ohn_verse':
        spec.effort = LABAN_EFFORT.float;
        spec.gaze = GAZE_RULE.CAMERA;
        return;
      case 'ohn_duet':
        spec.effort = LABAN_EFFORT.glide;
        spec.gaze = GAZE_RULE.PARTNER;
        return;
      case 'ohn_grand':
        spec.effort = LABAN_EFFORT.press;
        spec.gaze = GAZE_RULE.HERO;
        return;
      default:
        break;
    }

    switch (spec.blocking.type) {
      case 'handbellRow':
        spec.gaze = GAZE_RULE.ACTIVE_BELL;
        break;
      case 'clockface':
      case 'kaleidoscopeTick':
        spec.gaze = GAZE_RULE.BATON_HOLDER;
        break;
      case 'mirrorRorschach':
      case 'pasDeDeux':
      case 'dirtySingle':
        spec.gaze = GAZE_RULE.PARTNER;
        break;
      case 'hexRose':
      case 'cathedralArch':
      case 'vortex':
      case 'goldenRing':
        spec.gaze = GAZE_RULE.HERO;
        break;
      case 'diagonalCanon':
      case 'opposingLines':
      case 'manege':
      case 'procession':
        spec.gaze = GAZE_RULE.TRAVEL_TANGENT;
        break;
      default:
        spec.gaze = GAZE_RULE.CAMERA;
        break;
    }

    switch (archetype) {
      case 'stillness':
      case 'lullaby':
        spec.effort = LABAN_EFFORT.float;
        break;
      case 'clockwork':
      case 'carousel':
        spec.effort = LABAN_EFFORT.flick;
        break;
      case 'masque':
      case 'caravan':
        spec.effort = LABAN_EFFORT.press;
        break;
      case 'sleigh':
      case 'pageant':
        spec.effort = LABAN_EFFORT.punch;
        break;
      default:
        spec.effort = LABAN_EFFORT.glide;
        break;
    }
  }

  _resolveShot({
    archetype,
    style,
    tag,
    mood,
    goldenRing,
    beat,
    meter,
    secBeat,
    isTheatrical,
  }) {
    const baseTemp = mood < 0 ? -0.34 : (mood > 0 ? 0.20 : 0.0);

    if (goldenRing > 0) {
      return makeShotSpec({
        studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
        material: MATERIAL_MODE.SILVER,
        blocking: {type: 'goldenRing'},
        scale: 'ws',
        cast: 5,
        transition: 'passingWipe',
        tempBias: 0.86,
        palette: {type: 'goldAll'},
      });
    }

    const palNone = {type: 'none'};
    const saphAmber =
        {type: 'dualTeam', cA: GEL_SAPPHIRE, cB: GEL_AMBER, str: 0.72};
    const emCrim =
        {type: 'dualTeam', cA: GEL_EMERALD, cB: GEL_CRIMSON, str: 0.70};
    const iceRose =
        {type: 'dualTeam', cA: GEL_ICE_BLUE, cB: GEL_ROSE_GOLD, str: 0.68};
    const silvChamp =
        {type: 'dualTeam', cA: GEL_COOL_SILVER, cB: GEL_CHAMPAGNE, str: 0.58};
    const goldSolo = {type: 'accentSolo', col: GEL_GOLD, str: 0.82};
    const chaseGold =
        {type: 'beatChase', hot: GEL_GOLD, base: GEL_ICE_BLUE, str: 0.68};

    switch (tag) {
      // 1. Carol of the Bells — multi-timescale showpiece (note, beat, bar,
      // insert cutaways, section)
      case 'cotb_1':
        return makeShotSpec({
          studio: STUDIO_MODE.BENTLEY_SILVER_PLATE,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'ecuSweep', side: 1},
          scale: 'ecu',
          cast: 1,
          transition: 'dipToDark',
          tempBias: -0.38,
          palette: palNone,
          backlit: true,
        });
      case 'cotb_2':
        return makeShotSpec({
          studio: STUDIO_MODE.BENTLEY_SILVER_PLATE,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'clockface'},
          scale: 'ws',
          cast: 6,
          transition: 'dipToDark',
          tempBias: -0.36,
          palette: chaseGold,
        });
      case 'cotb_3':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'diagonalCanon', dir: 1},
          scale: 'ws',
          cast: 5,
          transition: 'passingWipe',
          tempBias: -0.32,
          palette: saphAmber,
          splitTempo: true,
        });
      case 'cotb_4':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'opposingLines'},
          scale: 'ws',
          cast: 6,
          transition: 'passingWipe',
          tempBias: -0.28,
          palette: saphAmber,
          allowInsert: true,
        });
      case 'cotb_5':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.SILVER,
          blocking: {type: 'manege', dir: 1},
          scale: 'ms',
          cast: 2,
          transition: 'passingWipe',
          tempBias: -0.22,
          palette: goldSolo,
        });
      case 'cotb_6':
        return makeShotSpec({
          studio: STUDIO_MODE.BENTLEY_SILVER_PLATE,
          material: MATERIAL_MODE.SILVER,
          blocking: {type: 'handbellRow'},
          scale: 'ws',
          cast: 6,
          transition: 'dipToDark',
          tempBias: -0.30,
          palette: chaseGold,
          allowInsert: true,
        });
      case 'cotb_7': {
        const blk = secBeat < 1.5 && isTheatrical ?
            {type: 'emptyStage'} :
            {type: 'thirdsSolo', side: 1};
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: blk,
          scale: 'ews',
          cast: 1,
          transition: 'dipToDark',
          tempBias: -0.45,
          palette: {type: 'accentSolo', col: GEL_ICE_BLUE, str: 0.72},
          backlit: true,
        });
      }
      case 'cotb_8':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'kaleidoscopeTick'},
          scale: 'ws',
          cast: 6,
          transition: 'passingWipe',
          tempBias: -0.30,
          palette: saphAmber,
          allowInsert: true,
        });
      case 'cotb_9':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'vortex'},
          scale: 'ws',
          cast: 7,
          transition: 'passingWipe',
          tempBias: -0.18,
          palette: {type: 'rainbow', str: 0.62, chase: true},
          allowInsert: true,
          splitTempo: true,
        });
      case 'cotb_10':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'hexRose'},
          scale: 'ws',
          cast: 7,
          transition: 'dipToDark',
          tempBias: -0.10,
          palette: goldSolo,
        });
      case 'cotb_11':
        return makeShotSpec({
          studio: STUDIO_MODE.BENTLEY_SILVER_PLATE,
          material: MATERIAL_MODE.SILVER,
          blocking: {type: 'ecuSweep', side: -1},
          scale: 'ecu',
          cast: 1,
          transition: 'dipToDark',
          tempBias: -0.38,
          palette: palNone,
          backlit: true,
        });

      // 2. O Holy Night
      case 'ohn_intimate':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'ecuSweep', side: 0.7},
          scale: 'ecu',
          cast: 1,
          transition: 'dipToDark',
          tempBias: -0.30,
          palette: palNone,
          backlit: true,
        });
      case 'ohn_verse':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'fliesDrop'},
          scale: 'ews',
          cast: 6,
          transition: 'dipToDark',
          tempBias: -0.18,
          palette: palNone,
        });
      case 'ohn_duet':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'mirrorRorschach'},
          scale: 'ms',
          cast: 4,
          transition: 'dipToDark',
          tempBias: 0.05,
          palette: iceRose,
        });
      case 'ohn_full':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'opposingLines'},
          scale: 'ws',
          cast: 6,
          transition: 'dipToDark',
          tempBias: 0.25,
          palette: iceRose,
        });
      case 'ohn_grand':
        return makeShotSpec({
          studio: STUDIO_MODE.CHRISTMAS_TREE,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'cathedralArch'},
          scale: 'ws',
          cast: 7,
          transition: 'dipToDark',
          tempBias: 0.46,
          palette: {type: 'rainbow', str: 0.66, chase: false},
        });

      // 3. Silent Night — unbroken long take
      case 'sn_1':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.SNOW,
          blocking: {type: 'thirdsSolo', side: -0.7},
          scale: 'cu',
          cast: 1,
          transition: 'dipToDark',
          tempBias: -0.22,
          palette: palNone,
        });
      case 'sn_2':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'dirtySingle'},
          scale: 'ms',
          cast: 2,
          transition: 'dipToDark',
          tempBias: 0.08,
          palette: {type: 'accentSolo', col: GEL_CHAMPAGNE, str: 0.48},
        });
      case 'sn_3':
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'pasDeDeux'},
          scale: 'ms',
          cast: 2,
          transition: 'dipToDark',
          tempBias: 0.18,
          palette: {type: 'accentSolo', col: GEL_CHAMPAGNE, str: 0.40},
        });

      // 4. We Three Kings — trio gift tints + shot/reverse-shot
      case 'wtk_1':
      case 'wtk_2': {
        const phraseIdx = Math.floor(beat / Math.max(1.0, meter * 4.0));
        const isStarShot = isTheatrical && phraseIdx % 2 === 1;
        if (isStarShot) {
          return makeShotSpec({
            studio: STUDIO_MODE.MIDNIGHT_MITTEN,
            material: MATERIAL_MODE.PURE_ICE,
            blocking: {type: 'thirdsSolo', side: 0.9},
            scale: 'cu',
            cast: 1,
            transition: 'dipToDark',
            tempBias: 0.48,
            palette: goldSolo,
          });
        }
        return makeShotSpec({
          studio: tag === 'wtk_1' ? STUDIO_MODE.BENTLEY_SILVER_PLATE :
                                    STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'procession', dir: 1},
          scale: 'ws',
          cast: 4,
          transition: 'dipToDark',
          tempBias: tag === 'wtk_1' ? -0.36 : -0.16,
          palette: {type: 'trioMagi'},
          backlit: tag === 'wtk_1',
        });
      }
      case 'wtk_3':
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'hexRose'},
          scale: 'ws',
          cast: 7,
          transition: 'dipToDark',
          tempBias: 0.52,
          palette: goldSolo,
        });

      default:
        // 5. The Twelve Days of Christmas
        if (tag.startsWith('day_')) {
          const day = parseInt(tag.slice(4), 10);
          if (!Number.isNaN(day)) {
            const studio = day === 12 ? STUDIO_MODE.GEMINI_NEON :
                                        STUDIO_MODE.CHRISTMAS_TREE;
            let blk;
            let sc;
            if (day === 1) {
              blk = {type: 'thirdsSolo', side: -0.4};
              sc = 'cu';
            } else if (day === 2) {
              blk = {type: 'pasDeDeux'};
              sc = 'ms';
            } else if (day <= 4) {
              blk = {type: 'diagonalCanon', dir: 1};
              sc = 'ws';
            } else if (day === 5 || day === 6) {
              blk = {type: 'handbellRow'};
              sc = 'ws';
            } else if (day <= 8) {
              blk = day % 2 === 1 ? {type: 'manege', dir: 1} :
                                    {type: 'opposingLines'};
              sc = 'ws';
            } else if (day <= 10) {
              blk = day % 2 === 0 ? {type: 'clockface'} :
                                    {type: 'kaleidoscopeTick'};
              sc = 'ws';
            } else if (day === 11) {
              blk = {type: 'hexRose'};
              sc = 'ws';
            } else {
              blk = {type: 'vortex'};
              sc = 'ws';
            }
            const pal = day <= 2 ?
                goldSolo :
                {type: 'rainbow', str: 0.68, chase: day >= 10};
            return makeShotSpec({
              studio,
              material: MATERIAL_MODE.MIXED,
              blocking: blk,
              scale: sc,
              cast: Math.min(7, day),
              transition: 'passingWipe',
              tempBias: 0.18,
              palette: pal,
              allowInsert: day >= 7 && day <= 10,
            });
          }
        }
        break;
    }

    // Remaining 20 carols.
    switch (archetype) {
      case 'lullaby':
      case 'stillness':
        if (style === 'intimate') {
          return makeShotSpec({
            studio: STUDIO_MODE.MIDNIGHT_MITTEN,
            material: MATERIAL_MODE.SNOW,
            blocking: {type: 'thirdsSolo', side: -0.6},
            scale: 'cu',
            cast: 1,
            transition: 'dipToDark',
            tempBias: baseTemp,
            palette: palNone,
          });
        }
        if (style === 'duet') {
          return makeShotSpec({
            studio: STUDIO_MODE.MIDNIGHT_MITTEN,
            material: MATERIAL_MODE.PURE_ICE,
            blocking: {type: 'dirtySingle'},
            scale: 'ms',
            cast: 2,
            transition: 'dipToDark',
            tempBias: baseTemp + 0.1,
            palette: {type: 'accentSolo', col: GEL_CHAMPAGNE, str: 0.45},
          });
        }
        return makeShotSpec({
          studio: STUDIO_MODE.MIDNIGHT_MITTEN,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'fliesDrop'},
          scale: 'ews',
          cast: 5,
          transition: 'dipToDark',
          tempBias: baseTemp,
          palette: palNone,
        });

      case 'cathedral':
        if (style === 'intimate') {
          return makeShotSpec({
            studio: STUDIO_MODE.MIDNIGHT_MITTEN,
            material: MATERIAL_MODE.PURE_ICE,
            blocking: {type: 'fliesDrop'},
            scale: 'ews',
            cast: 4,
            transition: 'dipToDark',
            tempBias: baseTemp,
            palette: goldSolo,
          });
        }
        if (style === 'grand') {
          return makeShotSpec({
            studio: STUDIO_MODE.CHRISTMAS_TREE,
            material: MATERIAL_MODE.PURE_ICE,
            blocking: {type: 'cathedralArch'},
            scale: 'ws',
            cast: 7,
            transition: 'dipToDark',
            tempBias: 0.36,
            palette: {type: 'rainbow', str: 0.60, chase: false},
          });
        }
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'diagonalCanon', dir: 1},
          scale: 'ws',
          cast: 6,
          transition: 'dipToDark',
          tempBias: baseTemp + 0.12,
          palette: {type: 'rainbow', str: 0.55, chase: true},
          allowInsert: true,
        });

      case 'masque':
      case 'caravan':
        if (style === 'intimate' || style === 'verse') {
          return makeShotSpec({
            studio: STUDIO_MODE.BENTLEY_SILVER_PLATE,
            material: MATERIAL_MODE.SILVER,
            blocking: {type: 'procession', dir: 1},
            scale: 'ws',
            cast: 4,
            transition: 'dipToDark',
            tempBias: -0.32,
            palette: silvChamp,
            backlit: true,
          });
        }
        if (style === 'duet' || style === 'full') {
          return makeShotSpec({
            studio: STUDIO_MODE.MIDNIGHT_MITTEN,
            material: MATERIAL_MODE.SILVER,
            blocking: {type: 'mirrorRorschach'},
            scale: 'ms',
            cast: 4,
            transition: 'dipToDark',
            tempBias: -0.18,
            palette: iceRose,
          });
        }
        return makeShotSpec({
          studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'opposingLines'},
          scale: 'ws',
          cast: 6,
          transition: 'dipToDark',
          tempBias: 0.10,
          palette: silvChamp,
          allowInsert: true,
        });

      case 'carousel':
        if (style === 'verse') {
          return makeShotSpec({
            studio: STUDIO_MODE.CHRISTMAS_TREE,
            material: MATERIAL_MODE.MIXED,
            blocking: {type: 'handbellRow'},
            scale: 'ws',
            cast: 6,
            transition: 'passingWipe',
            tempBias: 0.16,
            palette: emCrim,
          });
        }
        if (style === 'duet') {
          return makeShotSpec({
            studio: STUDIO_MODE.LIBBRECHT_DARK_FIELD,
            material: MATERIAL_MODE.SILVER,
            blocking: {type: 'opposingLines'},
            scale: 'ws',
            cast: 6,
            transition: 'passingWipe',
            tempBias: 0.22,
            palette: emCrim,
            allowInsert: true,
          });
        }
        return makeShotSpec({
          studio: STUDIO_MODE.CHRISTMAS_TREE,
          material: MATERIAL_MODE.MIXED,
          blocking: {type: 'hexRose'},
          scale: 'ws',
          cast: 7,
          transition: 'passingWipe',
          tempBias: 0.24,
          palette: emCrim,
        });

      default:  // sleigh
        if (style === 'intimate' || style === 'verse') {
          return makeShotSpec({
            studio: STUDIO_MODE.CHRISTMAS_TREE,
            material: MATERIAL_MODE.MIXED,
            blocking: {type: 'manege', dir: 1},
            scale: 'ms',
            cast: 2,
            transition: 'passingWipe',
            tempBias: 0.20,
            palette: emCrim,
          });
        }
        if (style === 'duet') {
          return makeShotSpec({
            studio: STUDIO_MODE.CHRISTMAS_TREE,
            material: MATERIAL_MODE.MIXED,
            blocking: {type: 'diagonalCanon', dir: -1},
            scale: 'ws',
            cast: 5,
            transition: 'passingWipe',
            tempBias: 0.24,
            palette: chaseGold,
            allowInsert: true,
          });
        }
        if (style === 'full') {
          return makeShotSpec({
            studio: STUDIO_MODE.GEMINI_NEON,
            material: MATERIAL_MODE.MIXED,
            blocking: {type: 'opposingLines'},
            scale: 'ws',
            cast: 6,
            transition: 'passingWipe',
            tempBias: 0.18,
            palette: emCrim,
            allowInsert: true,
          });
        }
        return makeShotSpec({
          studio: STUDIO_MODE.GEMINI_NEON,
          material: MATERIAL_MODE.PURE_ICE,
          blocking: {type: 'vortex'},
          scale: 'ws',
          cast: 7,
          transition: 'passingWipe',
          tempBias: 0.26,
          palette: {type: 'rainbow', str: 0.65, chase: true},
          splitTempo: true,
        });
    }
  }

  _baseCrystalScale(shotScale, isPortrait) {
    switch (shotScale) {
      case 'ews':
        return isPortrait ? 0.24 : 0.28;
      case 'ws':
        return isPortrait ? 0.34 : 0.40;
      case 'ms':
        return isPortrait ? 0.48 : 0.54;
      case 'cu':
        return isPortrait ? 0.78 : 0.92;
      case 'ecu':
        return isPortrait ? 1.38 : 1.56;
      default:
        return isPortrait ? 0.34 : 0.40;
    }
  }

  _computeTargetPose({
    index,
    slotCount,
    castCount,
    isHero,
    blocking,
    shotScale,
    tag,
    beat,
    secBeat,
    meter,
    secProgress,
    beatIdx,
    barIdx,
    barFrac,
    batonRank,
    aspect,
    safeAspect,
    wingX,
    flyY,
    isPortrait,
    pitchY,
    leadEnv,
    duetEnv,
    bassEnv,
    accentEnv,
    noteKick,
    duetKick,
    noteTiltSign,
    noteRingPhase,
    bellEnv,
    sixtyDeg,
    isTheatrical,
    vanishPulse,
    splitTempo,
  }) {
    const p = makeSlotPose();
    const rankFromHero = slotCount - 1 - index;
    if (rankFromHero >= castCount) {
      p.visible = false;
      p.depthFade = 0;
      return p;
    }

    const unitScale = this._baseCrystalScale(shotScale, isPortrait);
    const fi = index;
    const fc = Math.max(1, slotCount - 1);
    const fr = rankFromHero;
    const tempoMul = splitTempo ? (isHero ? 1.25 : 0.22) : 1.0;
    let x = 0;
    let y = 0;
    let scale = unitScale;
    let fade = 0.92;
    let tiltX = 0.16;
    let tiltY = 0.22;
    let cSpin =
        beat * tempoMul * (isTheatrical ? sixtyDeg * 0.40 : sixtyDeg * 0.16);

    switch (blocking.type) {
      case 'emptyStage':
        p.visible = false;
        return p;

      case 'wingsExit': {
        const side = index % 2 === 0 ? -1.0 : 1.0;
        x = side * (wingX + 0.15);
        y = ((fi / Math.max(1.0, slotCount - 1)) * 2.0 - 1.0) * 0.55 - 0.12;
        scale = 0.34;
        fade = 0.0;
        tiltX = 0.55;
        break;
      }

      case 'thirdsSolo': {
        if (!isHero) {
          p.visible = false;
          return p;
        }
        const side = blocking.side;
        const drift = Math.sin((beat * Math.PI) / Math.max(6.0, meter * 4.0)) *
            safeAspect * 0.10;
        x = side * safeAspect * 0.34 - side * drift;
        y = tag === 'wtk_1' || tag === 'wtk_2' ?
            0.40 :
            (tag === 'sn_1' ? -0.06 + pitchY * 0.25 : 0.08 + pitchY * 0.40);
        scale = unitScale;
        fade = shotScale === 'ews' ? 0.78 : 1.0;
        if (tag === 'sn_1') {
          cSpin = beat * ((Math.PI * 2.0) / (meter * 4.0));
        } else if (tag === 'wtk_1' || tag === 'wtk_2') {
          cSpin = beat * (sixtyDeg / Math.max(1.0, meter));
        }
        break;
      }

      case 'ecuSweep': {
        if (!isHero) {
          p.visible = false;
          return p;
        }
        const side = blocking.side;
        const slowDrift = Math.sin(beat * 0.18) * 0.10;
        x = side * (Math.max(aspect, 0.42) * 0.72) + slowDrift;
        y = Math.cos(beat * 0.14) * 0.14;
        scale = unitScale;
        fade = 0.96;
        if (tag === 'cotb_1' && isTheatrical) {
          tiltY = Math.PI * 0.44 * (1.0 - Math.min(1.0, noteKick * 1.15));
          cSpin = beat * sixtyDeg * 0.35;
        } else {
          tiltX = 0.20;
          tiltY = -side * 0.28;
          cSpin = beat * sixtyDeg * 0.18;
        }
        break;
      }

      case 'dirtySingle':
        if (isHero) {
          x = safeAspect * 0.26 + Math.sin(beat * 0.22) * safeAspect * 0.08;
          y = 0.20 + Math.cos(beat * 0.18) * 0.06 + pitchY * 0.25;
          scale = isPortrait ? 0.50 : 0.58;
          fade = 1.0;
          cSpin = beat * sixtyDeg * 0.22;
        } else if (rankFromHero === 1) {
          x = -(Math.max(aspect, 0.42) * 0.62) - Math.sin(beat * 0.16) * 0.04;
          y = -0.58 + Math.cos(beat * 0.14) * 0.03;
          scale = isPortrait ? 1.02 : 1.16;
          fade = 0.30;
          tiltY = 0.38;
          cSpin = -beat * sixtyDeg * 0.10;
        } else {
          p.visible = false;
          return p;
        }
        break;

      case 'handbellRow': {
        // Pitched horizontal handbell choir: active note lifts and rings its
        // matching flake.
        const u = (fr / Math.max(1.0, castCount - 1)) * 2.0 -
            1.0;  // -1 (low) .. +1 (high)
        x = -u * safeAspect *
            0.80;  // lower notes on left, higher on right (index 0..N-1)
        const arch = (1.0 - u * u) * 0.14 - 0.06;
        y = arch + bellEnv * 0.12;
        scale = isPortrait ? 0.30 : 0.36;
        fade = 0.46 + bellEnv * 0.54;
        tiltX = 0.14 + bellEnv * Math.sin(noteRingPhase) * 0.42;
        tiltY = 0.18;
        cSpin = beat * sixtyDeg * 0.12;
        break;
      }

      case 'clockface': {
        // 6 flakes at 12, 2, 4, 6, 8, 10 o'clock; beat lights and nods the
        // active hour.
        const a = Math.PI * 0.5 - fr * sixtyDeg;
        const radX = Math.min(0.74, safeAspect * (isPortrait ? 0.82 : 0.68));
        const radY = 0.54;
        const isHour = rankFromHero === beatIdx % Math.max(1, castCount);
        x = Math.cos(a) * radX;
        y = Math.sin(a) * radY;
        scale = isPortrait ? 0.32 : 0.38;
        fade = isHour ? 1.0 : 0.34;
        tiltX = isHour ? 0.12 + noteKick * 0.28 : 0.28;
        tiltY = 0.16;
        cSpin = isHour ? beat * sixtyDeg * 0.5 : fr * sixtyDeg * 0.5;
        break;
      }

      case 'mirrorRorschach': {
        // Strict bilateral mirror symmetry across x = 0 with counter-rotating
        // pairs.
        const pairIdx = Math.floor(rankFromHero / 2);
        const side = rankFromHero % 2 === 0 ? -1.0 : 1.0;
        const w = beat * 0.28 + pairIdx * 1.4;
        x = side * (safeAspect * (0.30 + 0.36 * (0.5 + 0.5 * Math.sin(w))));
        y = (pairIdx === 0 ? 0.22 : -0.26) + Math.cos(w * 1.3) * 0.14;
        scale = isPortrait ? 0.40 : 0.46;
        fade = 0.90;
        tiltY = side * (0.24 + 0.22 * Math.cos(w));
        cSpin = side * beat * sixtyDeg * 0.35;
        break;
      }

      case 'kaleidoscopeTick': {
        // Escapement motion: hold still for 2/3 of the bar, then tick 60 deg in
        // unison.
        const tickEase = barFrac < 0.34 ? (barFrac / 0.34) * (barFrac / 0.34) *
                (3.0 - 2.0 * (barFrac / 0.34)) :
                                          1.0;
        const steppedAngle = (barIdx + tickEase) * sixtyDeg;
        const a = fr * sixtyDeg + steppedAngle * 0.33;
        const radX = Math.min(0.74, safeAspect * (isPortrait ? 0.84 : 0.70));
        const radY = 0.54;
        x = Math.cos(a) * radX;
        y = Math.sin(a) * radY;
        scale = isPortrait ? 0.32 : 0.38;
        fade = 0.86;
        tiltY =
            0.20 + (barFrac < 0.34 ? 0.26 * Math.sin(tickEase * Math.PI) : 0.0);
        cSpin = steppedAngle;
        break;
      }

      case 'diagonalCanon': {
        const dir = blocking.dir;
        const cycleBeats = Math.max(10.0, meter * 4.0);
        const stagger = cycleBeats / Math.max(3, castCount);
        const rawU = (beat - fr * stagger) / cycleBeats;
        const u = rawU - Math.floor(rawU);
        x = dir * (-wingX + u * 2.0 * wingX);
        const arc =
            Math.sin(u * Math.PI) * 0.26 - Math.sin(u * Math.PI * 2.0) * 0.06;
        y = 0.58 - u * 1.12 + arc;
        scale = unitScale;
        fade = 0.88;
        tiltY = dir * (0.28 + Math.sin(u * Math.PI) * 0.24);
        cSpin = dir * (beat * tempoMul * sixtyDeg * 0.55 + fr * 0.8);
        break;
      }

      case 'manege': {
        const dir = blocking.dir;
        const rx = wingX * 1.04;
        const ry = 0.56;
        const a = dir * beat * 0.38 + fr * Math.PI;
        x = Math.cos(a) * rx;
        y = Math.sin(a) * ry + pitchY * 0.15;
        scale = isHero ? unitScale : unitScale * 0.86;
        fade = isHero ? 1.0 : 0.88;
        tiltY = -Math.sin(a) * 0.42;
        cSpin = dir * beat * sixtyDeg * (isTheatrical ? 1.0 : 0.35);
        break;
      }

      case 'opposingLines': {
        const lane = rankFromHero % 2 === 0 ? 1.0 : -1.0;
        const laneIdx = Math.floor(rankFromHero / 2);
        const cycleBeats = Math.max(9.0, meter * 3.0);
        const rawU = beat / cycleBeats +
            laneIdx / Math.max(2.0, Math.ceil(castCount * 0.5));
        const u = rawU - Math.floor(rawU);
        x = lane * (-wingX + u * 2.0 * wingX);
        y = lane * (0.24 - 0.14 * Math.sin(u * Math.PI)) +
            Math.sin(u * Math.PI * 2.0) * 0.08;
        scale = unitScale;
        fade = 0.86;
        tiltY = lane * 0.32;
        cSpin = lane * beat * sixtyDeg * 0.50;
        break;
      }

      case 'procession': {
        const dir = blocking.dir;
        if (isHero && tag.startsWith('wtk_')) {
          x = safeAspect * 0.54;
          y = 0.48 + Math.sin(beat * 0.4) * 0.02;
          scale = 0.28;
          fade = 1.0;
          cSpin = beat * (sixtyDeg / Math.max(1.0, meter));
        } else {
          const travelIdx = tag.startsWith('wtk_') ?
              Math.max(0, rankFromHero - 1) :
              rankFromHero;
          const count =
              Math.max(1, tag.startsWith('wtk_') ? castCount - 1 : castCount);
          const cycleBeats = Math.max(16.0, meter * 6.0);
          const rawU = beat / cycleBeats - travelIdx / count;
          const u = rawU - Math.floor(rawU);
          x = dir * (-wingX + u * 2.0 * wingX);
          const gait =
              Math.abs(Math.sin(
                  (beat * Math.PI) / Math.max(1.0, meter) + travelIdx * 0.8)) *
              0.04;
          y = -0.32 + (travelIdx % 2) * 0.08 + gait;
          scale = unitScale;
          fade = 0.88;
          tiltY = dir * 0.30;
          cSpin = dir * beat * sixtyDeg * 0.20;
        }
        break;
      }

      case 'fliesDrop': {
        const cycleBeats = Math.max(14.0, meter * 5.0);
        const rawU = beat / cycleBeats + fr / Math.max(3, castCount);
        const u = rawU - Math.floor(rawU);
        const col = ((fr * 1.618034) % 1.0) * 2.0 - 1.0;
        x = col * safeAspect * 0.82 + Math.sin(u * Math.PI * 2.0 + fr) * 0.08;
        y = flyY - u * 2.0 * flyY;
        scale = unitScale;
        fade = Math.sin(u * Math.PI) * 0.82;
        tiltX = 0.22;
        tiltY = Math.sin(beat * 0.4 + fr) * 0.35;
        break;
      }

      case 'pasDeDeux': {
        if (rankFromHero >= 2) {
          p.visible = false;
          return p;
        }
        const sign = isHero ? 1.0 : -1.0;
        if (tag === 'sn_3') {
          const converge = 1.0 - 0.85 * secProgress;
          const exitShift = Math.max(0, (secProgress - 0.65) / 0.35) * wingX;
          x = sign * (safeAspect * 0.28 * converge + exitShift);
          y = isHero ? -0.14 : 0.24;
          scale = isHero ? 0.56 : 0.46;
          fade = isHero ? 1.0 - secProgress : 0.85 * (1.0 - secProgress * 0.7);
          tiltY = isHero ? Math.PI * 0.48 * secProgress : 0.16;
          cSpin = sign * beat * ((Math.PI * 2.0) / (meter * 4.0));
        } else {
          const entry = isHero ?
              Math.min(1.0, secBeat / 3.0) :
              Math.min(1.0, Math.max(0.0, (secBeat - 1.5) / 3.0));
          const smoothE = entry * entry * (3.0 - 2.0 * entry);
          const w = beat * 0.24;
          const targetX =
              sign * (safeAspect * 0.30 + Math.sin(w) * safeAspect * 0.22);
          const targetY =
              (isPortrait ? sign * 0.24 : 0.0) + Math.sin(w * 2.0) * 0.18;
          x = sign * wingX * (1.0 - smoothE) + targetX * smoothE;
          y = targetY;
          scale = isHero ? 0.50 : 0.46;
          fade = smoothE * (isHero ? 1.0 : 0.90);
          cSpin = sign * beat * sixtyDeg * 0.32;
        }
        break;
      }

      case 'hexRose': {
        const radX = Math.min(0.76, safeAspect * (isPortrait ? 0.86 : 0.72));
        const radY = 0.56;
        if (isHero) {
          x = 0;
          y = pitchY * 0.20;
          scale = isPortrait ? 0.42 : 0.50;
          fade = 1.0;
          cSpin = isTheatrical ? beat * tempoMul * sixtyDeg :
                                 beat * sixtyDeg * 0.25;
        } else {
          const a = fi * sixtyDeg + beat * 0.22;
          x = Math.cos(a) * radX;
          y = Math.sin(a) * radY;
          scale = isPortrait ? 0.30 : 0.36;
          fade = rankFromHero === batonRank ? 1.0 : 0.74;
          tiltY = 0.22 + 0.38 * Math.sin(beat * 1.2 - fi * 0.9);
        }
        break;
      }

      case 'cathedralArch':
        if (isHero) {
          x = 0;
          y = 0.42 + pitchY * 0.16;
          scale = isPortrait ? 0.46 : 0.56;
          fade = 1.0;
          cSpin = beat * sixtyDeg * 0.25;
        } else {
          const u = (fi / Math.max(1.0, fc - 1.0)) * 2.0 - 1.0;
          x = u * safeAspect * 0.82;
          y = 0.22 - Math.pow(Math.abs(u), 1.45) * 0.72;
          scale = isPortrait ? 0.30 : 0.36;
          fade = 0.64 +
              0.32 * Math.max(0, Math.sin(beat * 1.4 - Math.abs(u) * 2.4));
          tiltX = 0.14;
          tiltY = u * 0.32;
        }
        break;

      case 'pendulum': {
        const slotPos =
            isHero ? 0.0 : (fi / Math.max(1.0, fc - 1.0)) * 2.0 - 1.0;
        const phaseOff = index * ((Math.PI * 2.0) / 3.0);
        const swing =
            Math.sin((beat * Math.PI) / Math.max(1.0, meter) + phaseOff);
        const pivotX = slotPos * safeAspect * (isHero ? 0.0 : 0.80);
        x = pivotX + swing * (isHero ? 0.20 : 0.16) * safeAspect;
        y = (isHero ? 0.32 : -0.18 + Math.abs(slotPos) * 0.24) -
            Math.cos(swing * 0.85) * 0.10;
        scale = isHero ? 0.40 : 0.32;
        fade = isHero ? 1.0 : 0.84;
        tiltY = swing * 0.50;
        cSpin = beat * sixtyDeg * (isHero ? 0.4 : -0.4);
        break;
      }

      case 'vortex': {
        const radX = Math.min(0.76, safeAspect * (isPortrait ? 0.86 : 0.72));
        const radY = 0.56;
        if (isHero) {
          x = 0;
          y = 0;
          scale = isPortrait ? 0.42 : 0.50;
          fade = 1.0;
          cSpin = beat * tempoMul * sixtyDeg;
        } else {
          const dir = index % 2 === 0 ? 1.0 : -1.0;
          const a = fi * sixtyDeg + dir * beat * 0.62;
          x = Math.cos(a) * radX;
          y = Math.sin(a) * radY;
          scale = isPortrait ? 0.30 : 0.36;
          fade = rankFromHero === batonRank ? 1.0 : 0.76;
          cSpin = dir * beat * tempoMul * sixtyDeg * 0.7;
        }
        break;
      }

      case 'goldenRing': {
        const a = fr * ((Math.PI * 2.0) / 5.0) - Math.PI * 0.5 + beat * 0.30;
        x = Math.cos(a) * Math.min(safeAspect * 0.74, 0.52);
        y = Math.sin(a) * 0.44;
        scale = isHero ? 0.40 : 0.38;
        fade = 1.0;
        tiltX = 0.06;
        tiltY = 0.08;
        cSpin = beat * sixtyDeg * 0.25;
        break;
      }

      default:
        break;
    }

    // T1 (note-to-note): subtle micro-tilt & glint on active lead/duet strikes
    // (zero size change).
    if (isTheatrical && tag !== 'sn_1' && tag !== 'sn_2' && tag !== 'sn_3') {
      if (isHero || rankFromHero === batonRank) {
        tiltY += noteTiltSign * noteKick * 0.11;
      } else if (rankFromHero % 2 === 1) {
        tiltY -= noteTiltSign * duetKick * 0.09;
      }
    }

    if (vanishPulse && isTheatrical && !isHero) {
      tiltY = Math.PI * 0.49;
      fade *= 0.20;
    } else if (vanishPulse && isTheatrical && isHero && tag === 'cotb_11') {
      tiltY = Math.PI * 0.49;
    }

    const qX = quatFromAxisAngle([1, 0, 0], tiltX);
    const qY = quatFromAxisAngle([0, 1, 0], tiltY);
    const qZ = quatFromAxisAngle([0, 0, 1], cSpin);

    const teamPulse = rankFromHero % 2 === 0 ?
        leadEnv * 0.52 + noteKick * 0.35 + accentEnv * 0.30 :
        duetEnv * 0.48 + duetKick * 0.32 + bassEnv * 0.32;
    p.x = x;
    p.y = y;
    p.scale = scale;
    p.depthFade = Math.max(0, Math.min(1.0, fade));
    p.quat = quatNormalize(quatMul(qZ, quatMul(qY, qX)));
    p.pulseBoost = Math.max(teamPulse, bellEnv * 0.85);
    p.visible = p.depthFade > 0.01;
    return p;
  }
}
