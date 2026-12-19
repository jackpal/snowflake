/**
 * Minimal-UI Ambient 3D Snowflake Screensaver (index.html).
 * - One giant hero crystal slowly drifting downward & rotating in true 3D.
 * - Four smaller background crystals drifting at staggered depths, speeds & phases.
 * - When any crystal exits off the bottom, it seamlessly respawns above the top
 *   with a freshly picked crystal from live Reiter GPU growth, 3D DNA, or the curated atlas.
 * - Uses per-flake scissor rects + per-slot uniform buffers for locked 30 fps on high-DPR displays.
 */

import {BellsPlayer} from './core/bells_synth.js?v=48';
import {generateCrystalDna, generateCrystalDnaForMood, HABITS, randomCrystalSeed, SCULPTURAL_HABIT_KINDS, SCULPTURAL_KIND_SET, STAR_HABIT_KINDS,} from './core/crystal_dna.js?v=9';
import {ShowDirector, STAGE_LABELS, STAGE_MODES} from './core/show_director.js?v=1';
import {quatSlerp} from './core/show_performance.js?v=1';
import {quatFromAxisAngle, quatMul, quatNormalize} from './core/trackball.js?v=5';

import {createBackdropPipeline, createBlitPipeline, createCrystalPipeline, createHdrTarget, createHiResPipeline, createNeonBackdropPipeline, createPostPipeline, initWebGPU, loadShaderModule, uploadHiResTexture,} from './gpu.js?v=38';
import {mountLab} from './lab.js?v=67';
import {ReiterGrower} from './reiter_grower.js?v=9';

const STUDIOS = ['Midnight Mitten', 'Libbrecht Dark-Field', 'Bentley Silver Plate', 'Christmas Tree', 'Holiday Neon'];
const MATERIALS = ['Mixed', 'Pure Ice', 'Silver', 'Snow'];
const MATERIAL_KEYS = ['mixed', 'ice', 'silver', 'snow'];
const CYCLE_MODES = ['off', 'backdrop', 'material', 'both'];
const CYCLE_LABELS = { off: 'Cycle', backdrop: 'Cycle: BG', material: 'Cycle: Style', both: 'Cycle: Both' };
const CYCLE_INTERVAL_SEC = 25.0;
const DEFAULT_FPS = 30;
const SETTINGS_KEY = 'snowflake.screensaver.settings.v1';

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      studioMode: state.studioMode,
      materialKey: MATERIAL_KEYS[state.materialMode] || 'mixed',
      cycleMode: state.cycleMode,
      renderMode: state.activeMode,
      musicVoice: state.bells?.voice || state.savedVoice || 'orchestra',
      musicEngine: state.bells?.engineMode || state.savedEngine || 'gm',
      targetFps: state.preferredFps || DEFAULT_FPS,
      stageMode: state.stageMode || 'off',
      audioDefaultsV2: true,
    }));
  } catch (_) {}
}

const initialSettings = loadSettings();

const state = {
  studioMode: Number.isInteger(initialSettings.studioMode) &&
          initialSettings.studioMode >= 0 &&
          initialSettings.studioMode < STUDIOS.length ?
      initialSettings.studioMode :
      3,  // Default: Christmas Tree W-garland bokeh
  materialMode: MATERIAL_KEYS.includes(initialSettings.materialKey) ?
      MATERIAL_KEYS.indexOf(initialSettings.materialKey) :
      0,  // Default: Mixed (Pure Ice + Silver + Matte Snow together)
  cycleMode: CYCLE_MODES.includes(initialSettings.cycleMode) ?
      initialSettings.cycleMode :
      (initialSettings.autoCycle === true ?
           'both' :
           'backdrop'),  // Default: cycle backdrop while keeping Mixed
                         // rendering
  cycleTimer: 0,
  savedVoice: initialSettings.audioDefaultsV2 &&
          ['orchestra', 'xylophone', 'bells', 'organ'].includes(
              initialSettings.musicVoice) ?
      initialSettings.musicVoice :
      'orchestra',
  savedEngine: initialSettings.audioDefaultsV2 &&
          ['classic', 'studio', 'gm'].includes(initialSettings.musicEngine) ?
      initialSettings.musicEngine :
      'gm',
  preferredFps: [30, 48, 60, 120].includes(initialSettings.targetFps) ?
      initialSettings.targetFps :
      DEFAULT_FPS,
  supportedFps: [30, 60],
  targetFps: [30, 60].includes(initialSettings.targetFps) ?
      initialSettings.targetFps :
      DEFAULT_FPS,
  dirty: true,
  paused: false,
  uiHidden: false,
  ssaaSamples: (window.devicePixelRatio || 1) >= 1.5 ? 1 : 2,
  atlas: [],
  atlasIdx: 0,
  texCache: new Map(),  // id -> { texture, view }
  slots: [],
  elapsed: 0,
  lastTime: performance.now(),
  idleTimer: null,
  wakeLock: null,
  bellPulse: 0,
  bells: null,
  backdropTarget: null,
  reiterGrower: null,
  reiterQueue: [],
  reiterPool: [],
  reiterPoolCursor: 0,
  stageMode: STAGE_MODES.includes(initialSettings.stageMode) ?
      initialSettings.stageMode :
      'off',
  savedStudioBeforeStage: 3,
  savedMaterialBeforeStage: 0,
  showDirector: new ShowDirector(),
  showDataPromise: null,
  reduceMotionQuery: typeof window !== 'undefined' && window.matchMedia ?
      window.matchMedia('(prefers-reduced-motion: reduce)') :
      null,
  activeMode: '3d',           // '3d' | '2d'
  activeView: 'screensaver',  // 'screensaver' | 'lab'
  labHandle: null,
  renderGen: 0,
  rafId: 0,
  gpuDevice: null,
  switching: false,
  neonEnterTime: 0,
};
state.savedStudioBeforeStage = state.studioMode;
state.savedMaterialBeforeStage = state.materialMode;

function loadShowData() {
  if (state.showDataPromise) return state.showDataPromise;
  const url = new URL('./assets/carols_show.json?v=1', import.meta.url);
  state.showDataPromise =
      fetch(url)
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (data) state.showDirector.setShowData(data);
            return data;
          })
          .catch((err) => {
            console.error('Failed to fetch carols_show.json', err);
            return null;
          });
  return state.showDataPromise;
}

function randomQuat() {
  const ax = Math.random() * 2 - 1;
  const ay = Math.random() * 2 - 1;
  const az = Math.random() * 2 - 1;
  const al = Math.hypot(ax, ay, az) || 1;
  return quatNormalize(quatFromAxisAngle([ax / al, ay / al, az / al], Math.random() * Math.PI * 2));
}

function randomSpinAxis() {
  const ax = (Math.random() * 2 - 1) * 0.45;
  const ay = 0.75 + Math.random() * 0.5;
  const az = (Math.random() * 2 - 1) * 0.35;
  const al = Math.hypot(ax, ay, az) || 1;
  return [ax / al, ay / al, az / al];
}

function nextAtlasMeta(excludeSlot = null) {
  if (state.atlas.length === 0) return null;
  const activeIds = new Set();
  const activeCodes = new Set();
  for (const s of state.slots) {
    if (s === excludeSlot || !s.meta) continue;
    activeIds.add(s.meta.id);
    activeCodes.add(s.meta.code);
  }
  // Pass 1: pick a crystal whose Nakaya family (code) is NOT currently on screen
  for (let tries = 0; tries < state.atlas.length; tries++) {
    const idx = (state.atlasIdx + tries) % state.atlas.length;
    const cand = state.atlas[idx];
    if (!activeIds.has(cand.id) && !activeCodes.has(cand.code)) {
      state.atlasIdx = (idx + 1) % state.atlas.length;
      return cand;
    }
  }
  // Pass 2 fallback: pick any crystal not currently on screen
  for (let tries = 0; tries < state.atlas.length; tries++) {
    const idx = (state.atlasIdx + tries) % state.atlas.length;
    const cand = state.atlas[idx];
    if (!activeIds.has(cand.id)) {
      state.atlasIdx = (idx + 1) % state.atlas.length;
      return cand;
    }
  }
  const meta = state.atlas[state.atlasIdx % state.atlas.length];
  state.atlasIdx = (state.atlasIdx + 1) % state.atlas.length;
  return meta;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  return arr;
}

function makeSlot(isHero, idx, device, hiresPipe, crystalPipe) {
  const uniformBuffer = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const data = new ArrayBuffer(96);
  const f32 = new Float32Array(data);
  const u32 = new Uint32Array(data);

  const dnaUniformBuffer = device.createBuffer({
    size: 128,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const dnaData = new ArrayBuffer(128);
  const dnaF32 = new Float32Array(dnaData);
  const dnaU32 = new Uint32Array(dnaData);
  const dnaBindGroup = crystalPipe.makeBindGroupWithBuffer(dnaUniformBuffer);

  const slot = {
    isHero,
    idx,
    kind: 'hires', // 'hires' | 'dna' | 'reiter'
    material: idx % 3, // per-flake material (0=Ice, 1=Silver, 2=Snow) used in Mixed mode
    uniformBuffer,
    data,
    f32,
    u32,
    dnaUniformBuffer,
    dnaData,
    dnaF32,
    dnaU32,
    dnaBindGroup,
    dna: null,
    liveTex: null,
    meta: null,
    texView: null,
    bindGroup: null,
    bindGroupTexId: null,
    x: 0,
    y: 0,
    scale: isHero ? 0.92 : 0.30,
    depthFade: isHero ? 1.0 : 0.50,
    fallSpeed: isHero ? 0.022 : 0.015,
    vx: 0,
    flingVx: 0,
    flingVy: 0,
    flingSpin: 0,
    swayAmp: isHero ? 0.08 : 0.05,
    swayFreq: 0.12,
    phase: Math.random() * Math.PI * 2,
    spinSpeed: isHero ? 0.045 : 0.06,
    cSpinSpeed: isHero ? 0.08 : 0.12,
    spinAxis: randomSpinAxis(),
    quat: randomQuat(),
    loading: false,
  };
  return slot;
}

// Exact NDC half-size of a crystal matching crystal_hires_raytrace.wgsl camera math:
// cam_z = 2.35 / scale, ray_dir.xy = ndc * 0.62 => ndc_r = scale / (2.35 * 0.62)
function projectedRadius(scale) {
  return (scale / (2.35 * 0.62)) * 1.08;
}

// Best-candidate (Mitchell/Poisson) X chooser: picks the horizontal spawn position
// with maximum clearance from all other active flakes so they never clump.
function pickSpacedX(slot, targetY, xHalfRange, others) {
  const myR = projectedRadius(slot.scale);
  let bestX = (Math.random() * 2 - 1) * xHalfRange;
  let bestScore = -1;
  for (let c = 0; c < 18; c++) {
    const candX = (Math.random() * 2 - 1) * xHalfRange;
    let minClear = 999;
    for (const o of others) {
      if (o === slot || o.isHero) continue;
      const dx = candX - o.x;
      const dy = (targetY - o.y) * 1.15;
      const sep = Math.hypot(dx, dy) - (myR + projectedRadius(o.scale)) * 0.55;
      if (sep < minClear) minClear = sep;
    }
    if (minClear > bestScore) {
      bestScore = minClear;
      bestX = candX;
    }
  }
  return bestX;
}

function resetSlotPose(slot, aspect, initial = false, staggerIdx = 0, totalBg = 6) {
  // Fit snowflake scale gracefully on portrait phones as well as widescreen desktops
  const fit = Math.min(1.0, aspect * 1.15);
  if (slot.isHero) {
    slot.scale = (1.28 + Math.random() * 0.18) * fit;
    slot.depthFade = 1.0;
    slot.fallSpeed = 0.018 + Math.random() * 0.010;
    slot.vx = (Math.random() * 2 - 1) * 0.014; // gentle diagonal hero glide
    slot.swayAmp = 0.12 + Math.random() * 0.08;
    slot.swayFreq = 0.10 + Math.random() * 0.06;
    slot.spinSpeed = (Math.random() < 0.5 ? 1 : -1) * (0.014 + Math.pow(Math.random(), 1.5) * 0.095);
    // Rotation around the crystal's main 6-fold symmetry axis (local +Z)
    slot.cSpinSpeed = (Math.random() < 0.5 ? 1 : -1) * (0.025 + Math.pow(Math.random(), 1.4) * 0.165);
    slot.x = (Math.random() * 2 - 1) * Math.min(0.42, aspect * 0.22);
    slot.y = initial ? 0.08 : 1.0 + projectedRadius(slot.scale) * 0.96;
  } else {
    const depth = 0.46 + Math.random() * 0.36;
    slot.scale = depth * 1.04 * fit;
    slot.depthFade = 0.42 + (depth - 0.46) * 0.85;
    slot.fallSpeed = 0.015 + depth * 0.028;
    // Distinct diagonal drift vector per flake (left, right, nearly straight)
    slot.vx = (Math.random() * 2 - 1) * (0.018 + depth * 0.030);
    slot.swayAmp = 0.08 + Math.random() * 0.10;
    slot.swayFreq = 0.11 + Math.random() * 0.12;
    slot.spinSpeed = (Math.random() < 0.5 ? 1 : -1) * (0.018 + Math.pow(Math.random(), 1.5) * 0.210);
    // Independent rotation around each flake's own 6-fold symmetry axis (local +Z)
    slot.cSpinSpeed = (Math.random() < 0.5 ? 1 : -1) * (0.028 + Math.pow(Math.random(), 1.4) * 0.300);
    const visR = projectedRadius(slot.scale);
    const xRange = aspect * 0.84;
    if (initial) {
      // Distribute background flakes evenly across both Y bands and X lanes on startup
      const band = (staggerIdx + 0.5) / totalBg;
      slot.y = -0.92 + band * 1.92 + (Math.random() * 0.14 - 0.07);
      const laneOrder = [0, 3, 1, 4, 2, 5];
      const lane = laneOrder[staggerIdx % laneOrder.length];
      const laneWidth = (xRange * 2) / totalBg;
      slot.x = -xRange + (lane + 0.5) * laneWidth + (Math.random() * 0.35 - 0.175) * laneWidth;
    } else {
      // Respawn at the top edge in the widest open horizontal gap
      slot.y = 1.0 + visR * 0.92 + Math.random() * 0.06;
      slot.x = pickSpacedX(slot, slot.y, xRange, state.slots);
    }
  }
  slot.phase = Math.random() * Math.PI * 2;
  slot.flingVx = 0;
  slot.flingVy = 0;
  slot.flingSpin = 0;
  slot.spinAxis = randomSpinAxis();
  slot.quat = randomQuat();
  if (!initial) slot.material = Math.floor(Math.random() * 3);
}

// Downsample the 512x512 SDF R-channel into a compact 64x64 Uint8Array for exact shape hit-testing.
function buildSdfHitGrid(rgbaBytes, size, gridSize = 64) {
  const grid = new Uint8Array(gridSize * gridSize);
  const step = size / gridSize;
  for (let gy = 0; gy < gridSize; gy++) {
    const sy = Math.min(size - 1, Math.floor((gy + 0.5) * step));
    for (let gx = 0; gx < gridSize; gx++) {
      const sx = Math.min(size - 1, Math.floor((gx + 0.5) * step));
      grid[gy * gridSize + gx] = rgbaBytes[(sy * size + sx) * 4];
    }
  }
  return { grid, gridSize };
}

function rotateVecByQuat(v, q) {
  const uq = [q[0], q[1], q[2]];
  const qw = q[3];
  const tx = 2 * (uq[1] * v[2] - uq[2] * v[1]);
  const ty = 2 * (uq[2] * v[0] - uq[0] * v[2]);
  const tz = 2 * (uq[0] * v[1] - uq[1] * v[0]);
  return [
    v[0] + qw * tx + (uq[1] * tz - uq[2] * ty),
    v[1] + qw * ty + (uq[2] * tx - uq[0] * tz),
    v[2] + qw * tz + (uq[0] * ty - uq[1] * tx),
  ];
}

// Exact ray-plane intersection against the crystal's rotated z=0 plane + 64x64 SDF silhouette test.
function hitTest3DFlake(slot, ndcX, ndcY) {
  if (!slot.meta) return false;
  const cx = slot.x + Math.sin(state.elapsed * slot.swayFreq + slot.phase) * slot.swayAmp;
  const cy = slot.y + Math.cos(state.elapsed * slot.swayFreq * 0.63 + slot.phase * 1.7) * (slot.swayAmp * 0.22);
  const rad = projectedRadius(slot.scale) * 1.05;
  if (Math.hypot(ndcX - cx, ndcY - cy) > rad) return false;

  const entry = state.texCache.get(slot.meta.id);
  const hitGrid = entry?.hitGrid;
  if (!hitGrid) return Math.hypot(ndcX - cx, ndcY - cy) <= rad * 0.85;

  // Match crystal_hires_raytrace.wgsl camera math exactly.
  const camPos = [0, 0, 2.35 / Math.max(slot.scale, 0.12)];
  const dx = (ndcX - cx) * 0.62;
  const dy = (ndcY - cy) * 0.62;
  const dz = -1.0;
  const dl = Math.hypot(dx, dy, dz) || 1;
  const ro = rotateVecByQuat(camPos, slot.quat);
  const rd = rotateVecByQuat([dx / dl, dy / dl, dz / dl], slot.quat);

  let px, py;
  if (Math.abs(rd[2]) > 0.03) {
    const t = -ro[2] / rd[2];
    if (t < 0) return false;
    px = ro[0] + rd[0] * t;
    py = ro[1] + rd[1] * t;
  } else {
    // Almost edge-on: project closest point to slab center.
    const t = -(ro[0] * rd[0] + ro[1] * rd[1]);
    px = ro[0] + rd[0] * t;
    py = ro[1] + rd[1] * t;
    const hz = Math.max(slot.meta.max_half_z || 0.08, 0.05) + 0.05;
    if (Math.abs(ro[2] + rd[2] * t) > hz) return false;
  }
  if (Math.abs(px) > 1.04 || Math.abs(py) > 1.04) return false;
  const gx = Math.max(0, Math.min(hitGrid.gridSize - 1, Math.floor((px * 0.5 + 0.5) * hitGrid.gridSize)));
  const gy = Math.max(0, Math.min(hitGrid.gridSize - 1, Math.floor((py * 0.5 + 0.5) * hitGrid.gridSize)));
  // SDF encoding: 128 = exact edge, >128 = inside ice; allow ~4px grab tolerance on thin tips.
  return hitGrid.grid[gy * hitGrid.gridSize + gx] >= 112;
}

// Precise 6-fold wedge hit test for procedural 2D snowflakes.
function hitTest2DFlake(f, px, py, w, h, scaleFactor) {
  const s = f.size * (f.isHero ? Math.max(0.45, Math.min(1.45, scaleFactor * 0.92)) : Math.min(1.25, scaleFactor * 0.95 + 0.32));
  const dx = (px - f.x) * w;
  const dy = (py - f.y) * h;
  const dist = Math.hypot(dx, dy);
  if (dist > s * 1.08) return false;
  if (dist < s * 0.24) return true;
  // Rotate into flake-local coords and fold into 1/12 symmetry wedge [0, pi/6].
  let theta = Math.atan2(dy, dx) - f.angle + Math.PI * 0.5;
  const sector = Math.PI / 3;
  theta = ((theta % sector) + sector) % sector;
  if (theta > sector * 0.5) theta = sector - theta;
  const perp = dist * Math.sin(theta);
  const along = dist * Math.cos(theta);
  const tol = Math.max(10, s * (f.isHero ? 0.08 : 0.14));
  if (f.kind === 2) {
    // Sectored hexagonal plate envelope
    return perp <= along * 0.36 + tol;
  }
  // Main stem or dendritic side-branch envelope
  if (perp <= tol) return true;
  return along >= s * 0.16 && along <= s * 0.96 && perp <= s * (f.isHero ? 0.34 : 0.30) * (1.12 - along / (s * 1.15)) + tol;
}

async function ensureTextureLoaded(device, meta) {
  if (!meta) return null;
  if (state.texCache.has(meta.id)) return state.texCache.get(meta.id);
  const res = await fetch(`./assets/hires/${meta.file}`, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let ab;
  if (meta.file.endsWith('.gz') && typeof DecompressionStream !== 'undefined') {
    ab = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  } else {
    ab = await res.arrayBuffer();
  }
  const rgbaBytes = new Uint8Array(ab);
  const tex = uploadHiResTexture(device, rgbaBytes, meta.size, meta.id);
  tex.hitGrid = buildSdfHitGrid(rgbaBytes, meta.size, 64);
  state.texCache.set(meta.id, tex);
  // Keep VRAM bounded (~14 MB) across overnight runs through the curated atlas
  if (state.texCache.size > 14) {
    const activeIds = new Set(state.slots.map((s) => s.meta?.id).filter(Boolean));
    for (const key of state.texCache.keys()) {
      if (!activeIds.has(key)) {
        state.texCache.get(key)?.texture?.destroy?.();
        state.texCache.delete(key);
        if (state.texCache.size <= 14) break;
      }
    }
  }
  return tex;
}

function releaseSlotLiveTex(slot) {
  const tex = slot.liveTex;
  if (!tex) return;
  slot.liveTex = null;
  if (!tex._pooled) {
    try {
      tex.texture?.destroy?.();
    } catch (_) {
    }
  } else if (
      tex._evicted && !state.slots.some((s) => s.liveTex === tex) &&
      !state.reiterQueue.includes(tex)) {
    try {
      tex.texture?.destroy?.();
    } catch (_) {
    }
  }
}

function assignDnaObjToSlot(slot, dna, suppressHeroLabel = false) {
  releaseSlotLiveTex(slot);
  const kind = dna.habit.kind;
  const isThick3D = kind === 1 || kind === 2 || kind === 3 || kind === 7 || kind === 9;
  slot.kind = 'dna';
  slot.dna = dna;
  slot.texView = null;
  slot.bindGroup = null;
  slot.bindGroupTexId = null;
  slot.meta = {
    id: `dna_${dna.seedHex}`,
    code: dna.habit.code,
    name: `${dna.habit.name} #${dna.seedHex.slice(0, 4)}`,
    max_half_z: isThick3D ? 0.55 : 0.14,
    cells: 0,
    isDna: true,
  };
  if (slot.isHero && !suppressHeroLabel) {
    const hm = document.getElementById('hero-meta');
    if (hm) hm.textContent = `${slot.meta.code} · ${slot.meta.name} · 3D DNA`;
  }
  state.dirty = true;
}

function assignDnaCrystal(slot, forcedKind = null, suppressHeroLabel = false) {
  let kind = forcedKind;
  if (kind === null) {
    const usedKinds = new Set();
    for (const s of state.slots) {
      if (s !== slot && s.kind === 'dna' && s.dna)
        usedKinds.add(s.dna.habit.kind);
    }
    const poolKinds =
        Math.random() < 0.78 ? STAR_HABIT_KINDS : SCULPTURAL_HABIT_KINDS;
    const candidates = poolKinds.filter((k) => !usedKinds.has(k));
    const pool = candidates.length > 0 ? candidates : poolKinds;
    kind = pool[Math.floor(Math.random() * pool.length)];
  }
  assignDnaObjToSlot(
      slot, generateCrystalDna(randomCrystalSeed(), kind), suppressHeroLabel);
}

function assignLiveReiterCrystal(
    hiresPipe, slot, reiterObj, suppressHeroLabel = false) {
  releaseSlotLiveTex(slot);
  slot.kind = 'reiter';
  slot.dna = null;
  slot.liveTex = reiterObj;
  slot.meta = reiterObj;
  slot.texView = reiterObj.view;
  if (state.backdropTarget) {
    slot.bindGroup = hiresPipe.makeBindGroupWithBuffer(slot.uniformBuffer, reiterObj.view, state.backdropTarget.view);
    slot.bindGroupTexId = reiterObj.id;
  } else {
    slot.bindGroup = null;
    slot.bindGroupTexId = null;
  }
  if (slot.isHero && !suppressHeroLabel) {
    const hm = document.getElementById('hero-meta');
    if (hm) hm.textContent = `${reiterObj.code} · ${reiterObj.name} · Live GPU`;
  }
  state.dirty = true;
}

/**
 * Recasts a Stage-mode slot using the rolling GPU-grown Reiter pool (~78%) or
 * deduplicated mood-weighted CrystalDNA (at most 1 sculptural habit at once
 * except `wtk_`).
 */
function assignStageCrystal(
    hiresPipe, slot, index, mood = '', keepStarOnly = false,
    suppressHeroLabel = false) {
  const usedDna = new Set();
  const usedReiterIds = new Set();
  let sculpturalCount = 0;
  for (let j = 0; j < state.slots.length; j++) {
    if (j === index) continue;
    const other = state.slots[j];
    if (other.kind === 'dna' && other.dna) {
      usedDna.add(other.dna.habit.kind);
      if (SCULPTURAL_KIND_SET.has(other.dna.habit.kind)) sculpturalCount++;
    } else if (other.liveTex?.id) {
      usedReiterIds.add(other.liveTex.id);
    } else if (other.meta?.id) {
      usedReiterIds.add(other.meta.id);
    }
  }

  const isWtk = typeof mood === 'string' && mood.startsWith('wtk_');
  const preferReiter = !isWtk && !keepStarOnly && Math.random() < 0.78;
  if (preferReiter && state.reiterPool.length > 0) {
    const count = state.reiterPool.length;
    for (let offset = 0; offset < count; offset++) {
      const candidate =
          state.reiterPool[(state.reiterPoolCursor + offset) % count];
      if (!usedReiterIds.has(candidate.id)) {
        state.reiterPoolCursor = (state.reiterPoolCursor + offset + 1) % count;
        assignLiveReiterCrystal(hiresPipe, slot, candidate, suppressHeroLabel);
        return;
      }
    }
    const fallback = state.reiterPool[state.reiterPoolCursor % count];
    state.reiterPoolCursor = (state.reiterPoolCursor + 1) % count;
    assignLiveReiterCrystal(hiresPipe, slot, fallback, suppressHeroLabel);
    return;
  }

  if (keepStarOnly) {
    const delicate = [4, 10, 5, 6];
    const avail = delicate.filter((k) => !usedDna.has(k));
    const pool = avail.length > 0 ? avail : delicate;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    assignDnaObjToSlot(
        slot, generateCrystalDna(randomCrystalSeed(), pick), suppressHeroLabel);
    return;
  }

  const rank = state.slots.length - 1 - index;
  const allowSculptural = sculpturalCount < 1 || isWtk;
  const dna = generateCrystalDnaForMood(mood, rank, allowSculptural, usedDna);
  assignDnaObjToSlot(slot, dna, suppressHeroLabel);
}

async function assignNextCrystal(device, hiresPipe, slot, preferredKind = null) {
  if (slot.loading) return;
  if (preferredKind === 'dna') {
    assignDnaCrystal(slot);
    return;
  }
  if (preferredKind === null) {
    // 50% Live Reiter (when queued) · 30% 3D DNA · 20% curated 512x512 atlas.
    if (state.reiterQueue.length > 0 && Math.random() < 0.50) {
      assignLiveReiterCrystal(hiresPipe, slot, state.reiterQueue.shift());
      return;
    }
    if (Math.random() < 0.60 || state.atlas.length === 0) {
      assignDnaCrystal(slot);
      return;
    }
  }
  if (state.atlas.length === 0) return;
  const meta = nextAtlasMeta(slot);
  if (!meta) return;
  // Reserve meta immediately so simultaneous startup fetches never pick the same family!
  releaseSlotLiveTex(slot);
  slot.kind = 'hires';
  slot.dna = null;
  slot.meta = meta;
  slot.loading = true;
  try {
    const tex = await ensureTextureLoaded(device, meta);
    if (tex && slot.meta === meta) {
      slot.texView = tex.view;
      if (state.backdropTarget) {
        slot.bindGroup = hiresPipe.makeBindGroupWithBuffer(slot.uniformBuffer, tex.view, state.backdropTarget.view);
        slot.bindGroupTexId = meta.id;
      } else {
        slot.bindGroup = null;
        slot.bindGroupTexId = null;
      }
      if (slot.isHero) {
        const hm = document.getElementById('hero-meta');
        if (hm) hm.textContent = `${meta.code} · ${meta.name} · ${meta.cells.toLocaleString()} cells`;
      }
      state.dirty = true;
    }
  } catch (err) {
    console.error('Failed to load ambient crystal', meta.id, err);
  } finally {
    slot.loading = false;
  }
}

function showFallback(msg) {
  document.getElementById('fallback').classList.remove('hidden');
  document.getElementById('fallback-msg').textContent = msg;
  document.getElementById('chrome').style.display = 'none';
}

function updateCycleUI() {
  const cycleBtn = document.getElementById('btn-cycle');
  if (!cycleBtn) return;
  const active = state.cycleMode !== 'off';
  cycleBtn.textContent = CYCLE_LABELS[state.cycleMode] || 'Cycle';
  cycleBtn.classList.toggle('active', active);
  cycleBtn.setAttribute('aria-pressed', String(active));
  if (!active) cycleBtn.style.setProperty('--progress', '0');
}

function updateStageUI() {
  const stageBtn = document.getElementById('btn-stage');
  if (!stageBtn) return;
  const active = state.stageMode !== 'off';
  stageBtn.textContent = STAGE_LABELS[state.stageMode] || 'Stage: Off';
  stageBtn.classList.toggle('active', active);
  stageBtn.setAttribute('aria-pressed', String(active));
  const canvas = document.getElementById('gpu-canvas');
  if (canvas && state.activeView === 'screensaver' &&
      state.activeMode === '3d') {
    canvas.style.cursor = active ? 'default' : 'grab';
  }
}

let lastRimUpdateMs = 0;
function updateProgressRims(force = false) {
  const chrome = document.getElementById('chrome');
  if (!force && (!chrome || chrome.classList.contains('idle'))) return;
  const now = performance.now();
  if (!force && now - lastRimUpdateMs < 90) return;
  lastRimUpdateMs = now;
  const cycleBtn = document.getElementById('btn-cycle');
  if (cycleBtn) {
    const p = state.cycleMode !== 'off' ? Math.max(0, Math.min(1, state.cycleTimer / CYCLE_INTERVAL_SEC)) : 0;
    cycleBtn.style.setProperty('--progress', p.toFixed(4));
  }
  const musicBtn = document.getElementById('btn-music');
  if (musicBtn) {
    const p = state.bells?.playing ? state.bells.progress() : 0;
    musicBtn.style.setProperty('--progress', p.toFixed(4));
  }
}

function bumpIdleChrome() {
  const chrome = document.getElementById('chrome');
  if (!chrome || state.uiHidden) return;
  chrome.classList.remove('idle');
  updateProgressRims(true);
  clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    if (!state.uiHidden) chrome.classList.add('idle');
  }, 4500);
}

async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try { state.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
  }
}

function startDevChannels() {
  // Only poll dev endpoints on Cloudtop/localhost (zero 404 noise on GitHub Pages)
  const h = location.hostname;
  if (h !== 'localhost' && h !== '127.0.0.1' && !h.endsWith('.c.googlers.com')) return;
  let baseline = null;
  setInterval(async () => {
    try {
      const res = await fetch('/__version', { cache: 'no-store' });
      if (!res.ok) return;
      const v = (await res.text()).trim();
      if (baseline === null) baseline = v;
      else if (v !== baseline) location.reload();
    } catch (_) {}
  }, 1500);

  setInterval(async () => {
    try {
      const res = await fetch('/__cmd', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      for (const c of data?.commands || []) {
        if (c.cmd === 'reload') location.reload();
        else if (c.cmd === 'set_studio' && Number.isFinite(c.studio)) {
          state.studioMode = ((c.studio | 0) % STUDIOS.length + STUDIOS.length) % STUDIOS.length;
          document.getElementById('btn-studio').textContent = STUDIOS[state.studioMode];
        } else if (c.cmd === 'set_paused' && typeof c.paused === 'boolean') {
          state.paused = c.paused;
          document.getElementById('btn-pause').textContent = state.paused ? 'Resume' : 'Pause';
        }
      }
    } catch (_) {}
  }, 600);
}

function updateMusicUI(title = '') {
  const btn = document.getElementById('btn-music');
  const engineBtn = document.getElementById('btn-engine');
  const voiceBtn = document.getElementById('btn-voice');
  const prevTrackBtn = document.getElementById('btn-prev-track');
  const skipBtn = document.getElementById('btn-skip');
  const meta = document.getElementById('track-meta');
  const on = !!state.bells?.playing;
  if (btn) {
    btn.textContent = 'Music';
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  if (engineBtn) {
    engineBtn.style.display = on ? '' : 'none';
    const eLabels = {classic: 'Classic', studio: 'Studio', gm: 'GM'};
    engineBtn.textContent = eLabels[state.bells?.engineMode] || 'GM';
  }
  if (voiceBtn) {
    voiceBtn.style.display = on ? '' : 'none';
    const labels = {
      orchestra: 'Orchestra',
      xylophone: 'Music Box',
      bells: 'Bells',
      organ: 'Organ'
    };
    voiceBtn.textContent = labels[state.bells?.voice] || 'Orchestra';
  }
  if (prevTrackBtn) prevTrackBtn.style.display = on ? '' : 'none';
  if (skipBtn) skipBtn.style.display = on ? '' : 'none';
  if (meta) {
    if (on && title) {
      meta.textContent = `♪ ${title}`;
      meta.style.display = '';
    } else if (!on) {
      meta.style.display = 'none';
    }
  }
}

function bindUI() {
  state.bells = new BellsPlayer({
    onTrackChange: (title) => {
      updateMusicUI(title);
      bumpIdleChrome();
    },
    onNoteStrike: (_midi, velocity, isBass) => {
      const impulse = isBass ? velocity * 0.65 : velocity * 0.92;
      state.bellPulse = Math.min(1.0, Math.max(state.bellPulse, impulse));
    },
  });
  state.bells.setVoice(state.savedVoice);
  state.bells.setEngineMode(state.savedEngine);

  const studioBtn = document.getElementById('btn-studio');
  if (studioBtn) studioBtn.textContent = STUDIOS[state.studioMode];
  studioBtn?.addEventListener('click', () => {
    state.studioMode = (state.studioMode + 1) % STUDIOS.length;
    if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
    state.cycleTimer = 0;
    studioBtn.textContent = STUDIOS[state.studioMode];
    state.labHandle?.setStudioMode(state.studioMode);
    state.dirty = true;
    saveSettings();
    bumpIdleChrome();
  });
  const matBtn = document.getElementById('btn-material');
  if (matBtn) {
    matBtn.textContent = MATERIALS[state.materialMode];
    matBtn.addEventListener('click', () => {
      state.materialMode = (state.materialMode + 1) % MATERIALS.length;
      state.cycleTimer = 0;
      matBtn.textContent = MATERIALS[state.materialMode];
      state.labHandle?.setMaterialMode(state.materialMode);
      state.dirty = true;
      saveSettings();
      bumpIdleChrome();
    });
  }
  const cycleBtn = document.getElementById('btn-cycle');
  if (cycleBtn) {
    updateCycleUI();
    cycleBtn.addEventListener('click', () => {
      const idx = CYCLE_MODES.indexOf(state.cycleMode);
      state.cycleMode = CYCLE_MODES[(idx + 1) % CYCLE_MODES.length];
      state.cycleTimer = 0;
      updateCycleUI();
      updateProgressRims(true);
      saveSettings();
      bumpIdleChrome();
    });
  }
  const stageBtn = document.getElementById('btn-stage');
  if (stageBtn) {
    updateStageUI();
    stageBtn.addEventListener('click', () => {
      const prev = state.stageMode;
      const idx = Math.max(0, STAGE_MODES.indexOf(prev));
      let next = STAGE_MODES[(idx + 1) % STAGE_MODES.length];
      const reduceMotion = !!state.reduceMotionQuery?.matches;
      if (next === 'theatrical' && reduceMotion) next = 'off';
      state.stageMode = next;
      if (prev === 'off' && next !== 'off') {
        state.savedStudioBeforeStage = state.studioMode;
        state.savedMaterialBeforeStage = state.materialMode;
        state.grab = null;
        loadShowData();
        if (state.bells && !state.bells.playing) {
          state.bells.start();
          updateMusicUI(state.bells.currentTitle());
        } else if (
            state.bells?.playing && state.bells?.paused && !state.paused) {
          state.bells.resume();
        }
      } else if (prev !== 'off' && next === 'off') {
        state.studioMode = state.savedStudioBeforeStage;
        state.materialMode = state.savedMaterialBeforeStage;
        const sBtn = document.getElementById('btn-studio');
        if (sBtn) sBtn.textContent = STUDIOS[state.studioMode];
        const mBtn = document.getElementById('btn-material');
        if (mBtn) mBtn.textContent = MATERIALS[state.materialMode];
      }
      updateStageUI();
      state.dirty = true;
      saveSettings();
      bumpIdleChrome();
    });
  }
  const viewBtn = document.getElementById('btn-view');
  if (viewBtn && !navigator.gpu) {
    viewBtn.style.display = 'none';
  }
  viewBtn?.addEventListener('click', () => {
    if (state.switching) return;
    switchRenderMode(state.activeView === 'lab' ? state.activeMode : 'lab');
    bumpIdleChrome();
  });
  const modeBtn = document.getElementById('btn-mode');
  if (modeBtn) {
    const inFallback = new URLSearchParams(window.location.search).get('fallback') === '1';
    modeBtn.textContent = inFallback ? '3D' : '2D';
    if (!navigator.gpu) {
      modeBtn.style.display = 'none';
    } else {
      modeBtn.addEventListener('click', () => {
        if (state.switching) return;
        const nextMode = state.activeMode === '2d' ? '3d' : '2d';
        switchRenderMode(nextMode);
        bumpIdleChrome();
      });
    }
  }
  const pauseBtn = document.getElementById('btn-pause');
  pauseBtn?.addEventListener('click', () => {
    state.paused = !state.paused;
    pauseBtn.textContent = state.paused ? 'Paused' : 'Pause';
    pauseBtn.classList.toggle('active', state.paused);
    pauseBtn.setAttribute('aria-pressed', String(state.paused));
    if (state.paused) {
      if (state.bells?.playing) {
        state.resumeMusicOnUnpause = true;
        state.bells.pause();
      }
    } else if (state.resumeMusicOnUnpause) {
      state.resumeMusicOnUnpause = false;
      state.bells?.resume();
    }
    state.labHandle?.setPaused(state.paused);
    state.dirty = true;
    updateMusicUI(state.bells?.currentTitle() || '');
    bumpIdleChrome();
  });
  document.getElementById('btn-music').addEventListener('click', () => {
    const playing = state.bells.toggle();
    if (!playing) {
      state.resumeMusicOnUnpause = false;
    } else if (state.stageMode !== 'off') {
      state.savedStudioBeforeStage = state.studioMode;
      state.savedMaterialBeforeStage = state.materialMode;
      loadShowData();
    }
    updateMusicUI(state.bells.currentTitle());
    bumpIdleChrome();
  });
  document.getElementById('btn-engine')?.addEventListener('click', () => {
    state.bells.toggleEngineMode();
    saveSettings();
    updateMusicUI(state.bells.currentTitle());
    bumpIdleChrome();
  });
  document.getElementById('btn-voice')?.addEventListener('click', () => {
    state.bells.toggleVoice();
    saveSettings();
    updateMusicUI(state.bells.currentTitle());
    bumpIdleChrome();
  });
  document.getElementById('btn-prev-track')?.addEventListener('click', () => {
    state.bells.prev();
    updateMusicUI(state.bells.currentTitle());
    bumpIdleChrome();
  });
  document.getElementById('btn-skip').addEventListener('click', () => {
    state.bells.skip();
    updateMusicUI(state.bells.currentTitle());
    bumpIdleChrome();
  });
  const fpsBtn = document.getElementById('btn-fps');
  const syncFpsBtn = () => {
    if (!fpsBtn) return;
    fpsBtn.textContent = `${state.targetFps} Hz`;
    fpsBtn.style.display = state.supportedFps.length > 1 ? '' : 'none';
  };
  syncFpsBtn();
  fpsBtn?.addEventListener('click', () => {
    const idx = Math.max(0, state.supportedFps.indexOf(state.targetFps));
    const next = state.supportedFps[(idx + 1) % state.supportedFps.length];
    state.preferredFps = next;
    state.targetFps = next;
    state.labHandle?.setTargetFps?.(next);
    syncFpsBtn();
    saveSettings();
    bumpIdleChrome();
  });
  // Probe native rAF refresh rate (~16 frames) to unlock 48 & 120 Hz only
  // when the display refreshes at an integer multiple (120 Hz -> 30/60/120,
  // 144/240 Hz -> 30/48/60/120).
  {
    let prev = 0;
    let samples = 0;
    let fastCount = 0;
    let ultraCount = 0;
    const probe = (ts) => {
      if (prev > 0) {
        const dt = ts - prev;
        if (dt > 2 && dt < 50) {
          samples++;
          if (dt <= 7.2) ultraCount++;
          if (dt <= 10.5) fastCount++;
        }
      }
      prev = ts;
      if (samples < 16) {
        requestAnimationFrame(probe);
      } else if (ultraCount >= 6 || fastCount >= 6) {
        state.supportedFps =
            ultraCount >= 6 ? [30, 48, 60, 120] : [30, 60, 120];
        if (state.supportedFps.includes(state.preferredFps)) {
          state.targetFps = state.preferredFps;
          state.labHandle?.setTargetFps?.(state.targetFps);
        }
        syncFpsBtn();
      }
    };
    requestAnimationFrame(probe);
  }
  const fsBtn = document.getElementById('btn-fs');
  if (!document.documentElement.requestFullscreen) {
    fsBtn.style.display = 'none';
  }
  fsBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
    else document.exitFullscreen?.();
  });

  window.addEventListener('pointermove', bumpIdleChrome);
  window.addEventListener('pointerdown', bumpIdleChrome);
  // Reusable grab-and-fling state shared by both 3D and 2D modes.
  state.grab = null;
  state.flakes2D = [];
  window.addEventListener('keydown', (e) => {
    if (e.key === 'm' || e.key === 'M') document.getElementById('btn-studio').click();
    else if (e.key === 'c' || e.key === 'C') document.getElementById('btn-material')?.click();
    else if (e.key === 't' || e.key === 'T') document.getElementById('btn-cycle')?.click();
    else if ((e.key === 'k' || e.key === 'K') && state.activeView !== 'lab')
      document.getElementById('btn-stage')?.click();
    else if (e.key === 'u' || e.key === 'U') document.getElementById('btn-music').click();
    else if (e.key === 'e' || e.key === 'E')
      document.getElementById('btn-engine')?.click();
    else if (e.key === 'v' || e.key === 'V') document.getElementById('btn-voice')?.click();
    else if (e.key === 'p' || e.key === 'P')
      document.getElementById('btn-prev-track')?.click();
    else if (e.key === 'n' || e.key === 'N') document.getElementById('btn-skip').click();
    else if (e.key === ' ') document.getElementById('btn-pause').click();
    else if (e.key === 'f' || e.key === 'F') document.getElementById('btn-fs').click();
    else if (e.key === 'l' || e.key === 'L') document.getElementById('btn-view')?.click();
    else if (e.key === '2') document.getElementById('btn-mode')?.click();
    else if (e.key === 'h' || e.key === 'H') {
      state.uiHidden = !state.uiHidden;
      document.getElementById('chrome').classList.toggle('idle', state.uiHidden);
    }
    bumpIdleChrome();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestWakeLock();
  });
  setInterval(() => {
    if (state.activeView === 'lab' && state.bells?.playing) updateProgressRims();
  }, 180);
  bumpIdleChrome();
}

function replaceCanvas() {
  const old = document.getElementById('gpu-canvas');
  const fresh = document.createElement('canvas');
  fresh.id = 'gpu-canvas';
  fresh.style.cssText = old.style.cssText;
  old.parentNode.replaceChild(fresh, old);
  return fresh;
}

function stopActiveRenderer() {
  state.renderGen++;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
  if (state.labHandle) {
    const h = state.labHandle;
    state.labHandle = null;
    try { h.destroy(); } catch (_) {}
  }
  if (state.reiterGrower) {
    state.reiterGrower.destroy();
    state.reiterGrower = null;
  }
  const toDestroy = new Set();
  for (const r of state.reiterQueue) {
    if (r?.texture) toDestroy.add(r.texture);
  }
  for (const r of state.reiterPool) {
    if (r?.texture) toDestroy.add(r.texture);
  }
  for (const s of state.slots) {
    if (s.liveTex?.texture) toDestroy.add(s.liveTex.texture);
    s.liveTex = null;
  }
  for (const tex of toDestroy) {
    try {
      tex.destroy();
    } catch (_) {
    }
  }
  state.reiterQueue = [];
  state.reiterPool = [];
  state.reiterPoolCursor = 0;
  state.showDirector.reset();
  if (state.gpuDevice) {
    const d = state.gpuDevice;
    state.gpuDevice = null;
    try { d.destroy(); } catch (_) {}
  }
  state.texCache.clear();
  state.slots = [];
  state.backdropTarget = null;
}

async function switchRenderMode(targetMode, reason = '') {
  if (state.switching) return;
  state.switching = true;
  try {
    stopActiveRenderer();
    const myGen = state.renderGen;
    const url = new URL(window.location.href);
    const modeBtn = document.getElementById('btn-mode');
    const sceneTray = document.getElementById('tray-scene');
    const studioBtn = document.getElementById('btn-studio');
    const matBtn = document.getElementById('btn-material');
    const cycleBtn = document.getElementById('btn-cycle');
    const stageBtn = document.getElementById('btn-stage');
    const viewBtn = document.getElementById('btn-view');
    const heroMeta = document.getElementById('hero-meta');
    const caption = document.getElementById('caption');
    const labRow = document.getElementById('lab-row');
    const kbdHint = document.getElementById('kbd-hint');
    const canvas = replaceCanvas();

    if (targetMode === 'lab' && navigator.gpu) {
      state.activeView = 'lab';
      state.dirty = true;
      url.searchParams.set('view', 'lab');
      url.searchParams.delete('fallback');
      window.history.replaceState(null, '', url.toString());
      if (viewBtn) viewBtn.textContent = '← Screensaver';
      if (modeBtn) modeBtn.style.display = 'none';
      if (sceneTray) sceneTray.classList.remove('hidden');
      if (studioBtn) {
        studioBtn.style.visibility = '';
        studioBtn.style.display = '';
        studioBtn.textContent = STUDIOS[state.studioMode];
      }
      if (matBtn) {
        matBtn.style.visibility = '';
        matBtn.style.display = '';
        matBtn.textContent = MATERIALS[state.materialMode];
      }
      if (cycleBtn) cycleBtn.style.display = 'none';
      if (stageBtn) stageBtn.style.display = 'none';
      heroMeta?.classList.add('hidden');
      caption?.classList.remove('hidden');
      labRow?.classList.remove('hidden');
      if (kbdHint) kbdHint.textContent = 'Drag to spin · ←/→ shape · R new seed · D/G/E mode · C material · L screensaver · M studio · U music · Space pause · H hide UI';
      state.labHandle = await mountLab(canvas, {
        getStudioMode: () => state.studioMode,
        getMaterialMode: () => state.materialMode,
        getPaused: () => state.paused,
        getTargetFps: () => state.targetFps,
      });
    } else if (targetMode === '2d' || !navigator.gpu) {
      state.activeView = 'screensaver';
      state.activeMode = '2d';
      state.dirty = true;
      saveSettings();
      url.searchParams.delete('view');
      if (url.searchParams.get('fallback') !== '1') {
        url.searchParams.set('fallback', '1');
      }
      window.history.replaceState(null, '', url.toString());
      if (viewBtn) viewBtn.textContent = 'Optical Lab →';
      if (modeBtn) { modeBtn.style.display = ''; modeBtn.textContent = '3D'; }
      if (stageBtn) stageBtn.style.display = '';
      if (sceneTray) sceneTray.classList.add('hidden');
      heroMeta?.classList.remove('hidden');
      caption?.classList.add('hidden');
      labRow?.classList.add('hidden');
      if (kbdHint) kbdHint.textContent = 'Drag/fling flakes · M studio · L lab · 2 2D/3D · U music · V voice · N next · Space pause · F fullscreen · H hide UI';
      startFallback2D(canvas, reason || '2D Canvas mode enabled.', myGen);
    } else {
      state.activeView = 'screensaver';
      state.activeMode = '3d';
      state.dirty = true;
      saveSettings();
      url.searchParams.delete('view');
      url.searchParams.delete('fallback');
      window.history.replaceState(null, '', url.toString());
      if (viewBtn) viewBtn.textContent = 'Optical Lab →';
      if (modeBtn) { modeBtn.style.display = ''; modeBtn.textContent = '2D'; }
      if (sceneTray) sceneTray.classList.remove('hidden');
      if (studioBtn) {
        studioBtn.style.visibility = '';
        studioBtn.style.display = '';
        studioBtn.textContent = STUDIOS[state.studioMode];
      }
      if (matBtn) {
        matBtn.style.visibility = '';
        matBtn.style.display = '';
        matBtn.textContent = MATERIALS[state.materialMode];
      }
      if (cycleBtn) {
        cycleBtn.style.display = '';
        updateCycleUI();
      }
      if (stageBtn) {
        stageBtn.style.display = '';
        updateStageUI();
      }
      heroMeta?.classList.remove('hidden');
      caption?.classList.add('hidden');
      labRow?.classList.add('hidden');
      if (kbdHint)
        kbdHint.textContent =
            'Drag/fling flakes · M studio · C material · T cycle · K stage · L lab · 2 2D/3D · U music · V voice · N next · Space pause · F fullscreen · H hide UI';
      if (heroMeta) heroMeta.textContent = 'Loading snowflake atlas…';
      await startWebGPU3D(canvas, myGen);
    }
  } finally {
    state.switching = false;
  }
}

function startFallback2D(canvas, reason, myGen) {
  const fb = document.getElementById('fallback');
  if (fb) fb.classList.add('hidden');
  const studioBtn = document.getElementById('btn-studio');
  if (studioBtn) studioBtn.style.visibility = 'hidden';
  const heroMeta = document.getElementById('hero-meta');
  if (heroMeta) {
    heroMeta.textContent = '2D mode · 3D ice requires WebGPU (Chrome 113+, Safari 26+, Firefox 141+)';
  }
  const statusPill = document.getElementById('status-pill');
  if (statusPill) {
    statusPill.textContent = 'Canvas 2D';
    statusPill.title = reason || 'WebGPU unavailable';
  }

  // Replace the canvas so any partial WebGPU context acquisition never blocks 2D rendering.
  const c2d = document.createElement('canvas');
  c2d.id = 'gpu-canvas';
  c2d.style.cssText = canvas.style.cssText;
  canvas.parentNode.replaceChild(c2d, canvas);
  const ctx = c2d.getContext('2d');
  if (!ctx) {
    if (fb) fb.classList.remove('hidden');
    const msg = document.getElementById('fallback-msg');
    if (msg) msg.textContent = reason || 'WebGPU is unavailable on this browser.';
    return;
  }

  // Warm Christmas garland bokeh lights along two crossed U-shaped garlands (W shape), no white.
  const lightPalette = [
    [255, 72, 52],   // warm red
    [255, 178, 56],  // amber gold
    [64, 210, 108],  // emerald
    [255, 118, 42],  // tangerine
    [92, 150, 255],  // sapphire
  ];
  const lights = [];
  for (let g = 0; g < 2; g++) {
    const count = 14;
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const x = g === 0 ? 0.04 + t * 0.56 : 0.40 + t * 0.56;
      const u = t * 2 - 1;
      const y = 0.08 + (1 - u * u) * 0.24 + (g === 1 ? 0.02 : 0);
      lights.push({
        x, y,
        r: 0.032 + Math.random() * 0.012,
        color: lightPalette[(i + g * 2) % lightPalette.length],
        phase: Math.random() * Math.PI * 2,
        speed: 0.55 + Math.random() * 0.75,
      });
    }
  }

  // Five sparse matte glass ornaments in classic Christmas colors (no fake specular dot).
  const ornaments = [
    { x: 0.14, y: 0.26, r: 0.085, color: [168, 26, 34] },   // red
    { x: 0.34, y: 0.52, r: 0.062, color: [24, 96, 52] },    // green
    { x: 0.56, y: 0.30, r: 0.095, color: [188, 146, 52] },  // gold
    { x: 0.74, y: 0.56, r: 0.072, color: [26, 52, 128] },   // dark blue
    { x: 0.88, y: 0.32, r: 0.055, color: [168, 178, 196] }, // silver
  ];

  // Procedural 6-fold 2D snowflakes: 14 small/medium + 3 large companions + 1 giant screen-filling hero.
  const flakes = [];
  state.flakes2D = flakes;
  const makeFlake = (init = false, tier = 'bg') => {
    const isHero = tier === 'hero';
    const isLarge = tier === 'large';
    const depth = isHero ? 1.0 : (isLarge ? 0.78 : (0.28 + Math.random() * 0.56));
    const size = isHero
      ? (380 + Math.random() * 140)
      : (isLarge ? (135 + Math.random() * 75) : (24 + depth * 56));
    const yMargin = isHero ? 0.68 : (isLarge ? 0.36 : 0.14);
    return {
      tier,
      isHero,
      x: isHero ? (0.34 + Math.random() * 0.32) : Math.random(),
      y: init ? Math.random() * (1 + yMargin * 2) - yMargin : -yMargin - Math.random() * 0.12,
      size,
      depth,
      fallSpeed: isHero ? (0.008 + Math.random() * 0.005) : (isLarge ? (0.011 + Math.random() * 0.008) : (0.012 + depth * 0.026)),
      vx: isHero ? ((Math.random() * 2 - 1) * 0.005) : ((Math.random() * 2 - 1) * 0.012),
      flingVx: 0,
      flingVy: 0,
      flingSpin: 0,
      swayAmp: isHero ? (0.008 + Math.random() * 0.009) : (0.012 + Math.random() * 0.024),
      swayFreq: isHero ? (0.08 + Math.random() * 0.06) : (0.18 + Math.random() * 0.22),
      phase: Math.random() * Math.PI * 2,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() < 0.5 ? 1 : -1) * (
        isHero ? (0.006 + Math.pow(Math.random(), 1.5) * 0.069)
        : (isLarge ? (0.012 + Math.pow(Math.random(), 1.5) * 0.133)
        : (0.020 + Math.pow(Math.random(), 1.4) * 0.320))
      ),
      kind: (isHero || isLarge) ? Math.floor(Math.random() * 2) : Math.floor(Math.random() * 3),
      branches: isHero ? (5 + Math.floor(Math.random() * 2)) : (isLarge ? 4 : (2 + Math.floor(Math.random() * 3))),
      yMargin,
    };
  };
  for (let i = 0; i < 14; i++) flakes.push(makeFlake(true, 'bg'));
  for (let i = 0; i < 3; i++) flakes.push(makeFlake(true, 'large'));
  flakes.push(makeFlake(true, 'hero'));

  function drawFlake(f, w, h, pulse) {
    const scaleFactor = Math.min(w, h) / 760;
    const s = f.size * (f.isHero ? Math.max(0.45, Math.min(1.45, scaleFactor * 0.92)) : Math.min(1.25, scaleFactor * 0.95 + 0.32));
    const alpha = (f.isHero ? 0.58 : (f.tier === 'large' ? 0.48 : (0.28 + f.depth * 0.50))) * (1 + pulse * 0.20);
    ctx.save();
    ctx.translate(f.x * w, f.y * h);
    ctx.rotate(f.angle);
    ctx.strokeStyle = `rgba(218, 236, 255, ${Math.min(0.95, alpha).toFixed(3)})`;
    ctx.fillStyle = `rgba(195, 224, 255, ${(alpha * (f.isHero ? 0.11 : 0.16)).toFixed(3)})`;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.8, s * (f.isHero ? 0.008 : (f.tier === 'large' ? 0.016 : (f.kind === 2 ? 0.045 : 0.036))));

    for (let arm = 0; arm < 6; arm++) {
      ctx.save();
      ctx.rotate((arm * Math.PI) / 3);
      if (f.kind === 2) {
        // Sectored hexagonal plate
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(s * 0.72, -s * 0.18);
        ctx.lineTo(s * 0.96, 0);
        ctx.lineTo(s * 0.72, s * 0.18);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        // Main stem
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -s);
        ctx.stroke();
        // Primary side branches + secondary/tertiary fernlets on large/hero crystals
        const steps = f.kind === 1 ? f.branches + 2 : f.branches + 1;
        for (let b = 1; b <= steps; b++) {
          const frac = 0.18 + (b / (steps + 0.5)) * 0.72;
          const by = -s * frac;
          const blen = s * (f.kind === 1 ? 0.36 : 0.42) * (1.08 - frac * 0.70);
          ctx.beginPath();
          ctx.moveTo(0, by);
          ctx.lineTo(-blen * 0.86, by - blen * 0.5);
          ctx.moveTo(0, by);
          ctx.lineTo(blen * 0.86, by - blen * 0.5);
          ctx.stroke();
          if ((f.isHero || f.tier === 'large') && blen > s * 0.10) {
            const subCount = f.isHero ? 3 : 1;
            for (let k = 1; k <= subCount; k++) {
              const sf = f.isHero ? (0.28 + k * 0.21) : 0.48;
              const sub = blen * (f.isHero ? (0.40 - k * 0.06) : 0.36);
              for (const dir of [-1, 1]) {
                const sx = dir * blen * sf * 0.86;
                const sy = by - blen * sf * 0.5;
                ctx.beginPath();
                ctx.moveTo(sx, sy);
                ctx.lineTo(sx + dir * sub * 0.28, sy - sub * 0.88);
                ctx.moveTo(sx, sy);
                ctx.lineTo(sx + dir * sub * 0.86, sy - sub * 0.22);
                ctx.stroke();
              }
            }
          }
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // Shape-accurate grab, fling, and two-finger rotate/pinch-zoom for 2D snowflakes.
  const ptrs2D = new Map();
  let pinch2D = null;
  const pick2D = (p) => {
    const scaleFactor = Math.min(p.w, p.h) / 760;
    for (let i = flakes.length - 1; i >= 0; i--) {
      if (hitTest2DFlake(flakes[i], p.x, p.y, p.w, p.h, scaleFactor)) return flakes[i];
    }
    return null;
  };
  const startPinch2D = (targetItem) => {
    const pts = [...ptrs2D.values()];
    if (pts.length < 2 || !targetItem) return;
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    const midX = (pts[0].x + pts[1].x) * 0.5;
    const midY = (pts[0].y + pts[1].y) * 0.5;
    pinch2D = {
      item: targetItem,
      dist: Math.max(0.02, Math.hypot(dx * pts[0].w, dy * pts[0].h)),
      angle: Math.atan2(dy * pts[0].h, dx * pts[0].w),
      size: targetItem.size,
      flakeAngle: targetItem.angle,
      offX: targetItem.x - midX,
      offY: targetItem.y - midY,
    };
    targetItem.flingVx = 0;
    targetItem.flingVy = 0;
    targetItem.flingSpin = 0;
  };
  c2d.style.touchAction = 'none';
  c2d.style.cursor = 'grab';
  const to2D = (e) => {
    const r = c2d.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) / Math.max(1, r.width),
      y: (e.clientY - r.top) / Math.max(1, r.height),
      w: r.width,
      h: r.height,
    };
  };
  c2d.addEventListener('pointerdown', (e) => {
    if (myGen !== state.renderGen) return;
    const p = to2D(e);
    ptrs2D.set(e.pointerId, p);
    c2d.setPointerCapture?.(e.pointerId);
    if (ptrs2D.size === 2) {
      const target = (state.grab?.mode === '2d' ? state.grab.item : null) || pick2D({
        x: ([...ptrs2D.values()][0].x + [...ptrs2D.values()][1].x) * 0.5,
        y: ([...ptrs2D.values()][0].y + [...ptrs2D.values()][1].y) * 0.5,
        w: p.w, h: p.h,
      }) || flakes[flakes.length - 1];
      startPinch2D(target);
      state.grab = null;
      state.dirty = true;
      return;
    }
    if (ptrs2D.size === 1) {
      const f = pick2D(p);
      if (f) {
        c2d.style.cursor = 'grabbing';
        state.grab = { mode: '2d', item: f, pointerId: e.pointerId, offX: f.x - p.x, offY: f.y - p.y, lx: p.x, ly: p.y, lt: performance.now(), vx: 0, vy: 0 };
        f.flingVx = 0;
        f.flingVy = 0;
        const sizeNorm = f.isHero ? 1.0 : (f.tier === 'large' ? 0.65 : 0.25);
        const panPos = (f.x - 0.5) * 1.4;
        if (!state.bells?.playing || state.bells?.paused) {
          state.bells?.playNextMelodyTing(0.75, panPos);
          state.bellPulse = Math.min(1.0, Math.max(state.bellPulse, 0.65));
        } else {
          state.bells?.playGlassTing(sizeNorm, 0.55, panPos);
        }
        state.dirty = true;
      }
    }
  });
  c2d.addEventListener('pointermove', (e) => {
    if (myGen !== state.renderGen || !ptrs2D.has(e.pointerId)) return;
    const p = to2D(e);
    ptrs2D.set(e.pointerId, p);
    if (ptrs2D.size >= 2 && pinch2D) {
      const pts = [...ptrs2D.values()];
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      const curDist = Math.max(0.02, Math.hypot(dx * p.w, dy * p.h));
      const curAngle = Math.atan2(dy * p.h, dx * p.w);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      pinch2D.item.size = Math.max(24, Math.min(720, pinch2D.size * (curDist / pinch2D.dist)));
      pinch2D.item.angle = pinch2D.flakeAngle + (curAngle - pinch2D.angle);
      pinch2D.item.x = midX + pinch2D.offX;
      pinch2D.item.y = midY + pinch2D.offY;
      state.dirty = true;
      return;
    }
    const g = state.grab;
    if (!g || g.mode !== '2d' || g.pointerId !== e.pointerId) return;
    const now = performance.now();
    const dt = Math.max(0.008, (now - g.lt) * 0.001);
    const ivx = Math.max(-2.6, Math.min(2.6, (p.x - g.lx) / dt));
    const ivy = Math.max(-2.6, Math.min(2.6, (p.y - g.ly) / dt));
    g.vx = g.vx * 0.55 + ivx * 0.45;
    g.vy = g.vy * 0.55 + ivy * 0.45;
    g.lx = p.x; g.ly = p.y; g.lt = now;
    g.item.x = p.x + g.offX;
    g.item.y = p.y + g.offY;
    g.item.angle += ivx * 0.012;
    state.dirty = true;
  });
  const endGrab2D = (e) => {
    ptrs2D.delete(e.pointerId);
    if (ptrs2D.size < 2) pinch2D = null;
    const g = state.grab;
    if (!g || g.mode !== '2d' || g.pointerId !== e.pointerId) return;
    g.item.flingVx = g.vx;
    g.item.flingVy = g.vy;
    g.item.flingSpin = Math.max(-3.5, Math.min(3.5, g.vx * 2.1));
    const speed = Math.hypot(g.vx, g.vy);
    if (speed > 0.28) {
      const sizeNorm = g.item.isHero ? 1.0 : (g.item.tier === 'large' ? 0.65 : 0.25);
      state.bells?.playGlassTing(sizeNorm, Math.min(1.0, 0.45 + speed * 0.28), (g.item.x - 0.5) * 1.4);
    }
    state.grab = null;
    c2d.style.cursor = 'grab';
    state.dirty = true;
  };
  c2d.addEventListener('pointerup', endGrab2D);
  c2d.addEventListener('pointercancel', endGrab2D);

  let last = performance.now();
  let lastDraw = 0;
  let elapsed = 0;
  function render2D(now) {
    if (myGen !== state.renderGen) return;
    const minIntervalMs = 1000 / (state.targetFps || DEFAULT_FPS) - 1.5;
    if (now - lastDraw < minIntervalMs && !state.dirty) {
      state.rafId = requestAnimationFrame(render2D);
      return;
    }
    if (state.paused && !state.dirty) {
      last = now;
      state.rafId = requestAnimationFrame(render2D);
      return;
    }
    lastDraw = now;
    state.dirty = false;
    const dt = Math.min(Math.max((now - last) * 0.001, 0), 0.1);
    last = now;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(c2d.clientWidth * dpr));
    const h = Math.max(1, Math.floor(c2d.clientHeight * dpr));
    if (c2d.width !== w || c2d.height !== h) {
      c2d.width = w;
      c2d.height = h;
    }

    state.bellPulse *= Math.exp(-dt * 4.2);
    if (state.bellPulse < 0.002) state.bellPulse = 0;
    if (!state.paused) elapsed += dt;

    // Deep winter midnight gradient
    const bg = ctx.createRadialGradient(w * 0.5, h * 0.38, 0, w * 0.5, h * 0.5, Math.max(w, h) * 0.75);
    bg.addColorStop(0, '#101c30');
    bg.addColorStop(0.6, '#08101e');
    bg.addColorStop(1, '#03060d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Soft glass ornaments
    const minDim = Math.min(w, h);
    for (const o of ornaments) {
      const ox = o.x * w;
      const oy = o.y * h;
      const or = o.r * minDim;
      const g = ctx.createRadialGradient(ox, oy, or * 0.08, ox, oy, or);
      g.addColorStop(0, `rgba(${o.color[0]}, ${o.color[1]}, ${o.color[2]}, 0.30)`);
      g.addColorStop(0.68, `rgba(${o.color[0]}, ${o.color[1]}, ${o.color[2]}, 0.16)`);
      g.addColorStop(1, `rgba(${o.color[0]}, ${o.color[1]}, ${o.color[2]}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ox, oy, or, 0, Math.PI * 2);
      ctx.fill();
    }

    // Softly blinking W-garland bokeh lights (fade all the way to off)
    for (const l of lights) {
      const wave = 0.5 + 0.5 * Math.sin(elapsed * l.speed + l.phase);
      const on = Math.max(0, (wave - 0.18) / 0.82);
      const intensity = on * on * (0.48 + state.bellPulse * 0.28);
      if (intensity < 0.02) continue;
      const lx = l.x * w;
      const ly = l.y * h;
      const lr = l.r * minDim;
      const g = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr);
      g.addColorStop(0, `rgba(${l.color[0]}, ${l.color[1]}, ${l.color[2]}, ${intensity.toFixed(3)})`);
      g.addColorStop(0.55, `rgba(${l.color[0]}, ${l.color[1]}, ${l.color[2]}, ${(intensity * 0.45).toFixed(3)})`);
      g.addColorStop(1, `rgba(${l.color[0]}, ${l.color[1]}, ${l.color[2]}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(lx, ly, lr, 0, Math.PI * 2);
      ctx.fill();
    }

    // Drifting 2D snowflakes (with air-drag fling momentum)
    for (const f of flakes) {
      const grabbed = state.grab && state.grab.mode === '2d' && state.grab.item === f;
      if (!state.paused && !grabbed) {
        const drag = Math.exp(-dt * 1.35);
        f.y += (f.fallSpeed + f.flingVy) * dt;
        f.x += (f.vx + f.flingVx + Math.sin(elapsed * f.swayFreq + f.phase) * f.swayAmp) * dt;
        f.angle += (f.spin + f.flingSpin) * dt;
        f.flingVx *= drag;
        f.flingVy *= drag;
        f.flingSpin *= drag;
        if (f.x < -0.15) f.x = 1.15;
        else if (f.x > 1.15) f.x = -0.15;
        if (f.y > 1.0 + f.yMargin) Object.assign(f, makeFlake(false, f.tier));
      }
      drawFlake(f, w, h, state.bellPulse);
    }

    updateProgressRims();
    state.rafId = requestAnimationFrame(render2D);
  }
  state.rafId = requestAnimationFrame(render2D);
}

async function startWebGPU3D(canvas, myGen) {
  // Fetch atlas manifest in parallel with WebGPU init and shader loads to cut startup waterfall.
  const manifestPromise = fetch('./assets/hires/manifest.json')
    .then((res) => (res.ok ? res.json() : null))
    .catch((err) => {
      console.error('Failed to fetch atlas manifest', err);
      return null;
    });

  let gpu;
  try {
    gpu = await initWebGPU(canvas);
  } catch (err) {
    if (myGen !== state.renderGen) return;
    stopActiveRenderer();
    state.activeMode = '2d';
    const modeBtn = document.getElementById('btn-mode');
    if (modeBtn) modeBtn.textContent = '3D Mode';
    const studioBtn = document.getElementById('btn-studio');
    if (studioBtn) studioBtn.style.display = 'none';
    startFallback2D(replaceCanvas(), err.message, state.renderGen);
    return;
  }
  if (myGen !== state.renderGen) {
    try { gpu.device.destroy(); } catch (_) {}
    return;
  }

  const { device, context, format, hdrMode, hdrCompactFormat } = gpu;
  state.gpuDevice = device;
  const statusPill = document.getElementById('status-pill');
  device.lost.then((info) => {
    if (myGen === state.renderGen && statusPill) {
      statusPill.textContent = `WebGPU lost: ${info.reason}`;
    }
  });

  const sceneFormat = 'rgba16float';
  const [backdropMod, crystalMod, hiresMod, reiterMod, postMod, manifest] =
      await Promise.all([
        loadShaderModule(device, './shaders/backdrop_wool.wgsl'),
        loadShaderModule(device, './shaders/crystal_raytrace.wgsl'),
        loadShaderModule(device, './shaders/crystal_hires_raytrace.wgsl?v=14'),
        loadShaderModule(device, './shaders/sim_reiter.wgsl?v=4'),
        loadShaderModule(device, './shaders/post_hdr.wgsl'),
        manifestPromise,
      ]);
  if (myGen !== state.renderGen) return;

  const backdrop = createBackdropPipeline(device, hdrCompactFormat, backdropMod);
  const blit = createBlitPipeline(device, sceneFormat);
  const neonBackdrop = createNeonBackdropPipeline(device, hdrCompactFormat);
  const crystal = createCrystalPipeline(device, sceneFormat, crystalMod);
  const hires = createHiResPipeline(device, sceneFormat, hiresMod);
  const post = createPostPipeline(device, hdrCompactFormat, format, postMod);

  state.reiterGrower = new ReiterGrower(device, reiterMod, 256);
  state.reiterGrower.beginJob();

  // Create 7 true 3D crystal slots: 6 evenly staggered background companions + 1 giant hero (drawn last)
  state.slots = [
    makeSlot(false, 0, device, hires, crystal),
    makeSlot(false, 1, device, hires, crystal),
    makeSlot(false, 2, device, hires, crystal),
    makeSlot(false, 3, device, hires, crystal),
    makeSlot(false, 4, device, hires, crystal),
    makeSlot(false, 5, device, hires, crystal),
    makeSlot(true, 6, device, hires, crystal),
  ];

  // Populate all 7 slots with a deduplicated star-favoring cast (slot 0 starts
  // as a lacy fern).
  if (manifest && Array.isArray(manifest.hires)) {
    state.atlas = shuffle(manifest.hires.slice());
  }
  const initialKinds = shuffle(STAR_HABIT_KINDS.slice());
  initialKinds.push(
      SCULPTURAL_HABIT_KINDS[Math.floor(
          Math.random() * SCULPTURAL_HABIT_KINDS.length)],
  );
  const fernIdx = initialKinds.indexOf(4);
  if (fernIdx > 0) {
    [initialKinds[0], initialKinds[fernIdx]] =
        [initialKinds[fernIdx], initialKinds[0]];
  }
  const aspectInit = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
  const totalBg = state.slots.length - 1;
  for (let i = 0; i < state.slots.length; i++) {
    const slot = state.slots[i];
    resetSlotPose(slot, aspectInit, true, i, totalBg);
    const forceDna = state.stageMode !== 'off' || i === 0 || i === 1 ||
        i === 3 || i === 5 || state.atlas.length === 0;
    if (forceDna) {
      assignDnaCrystal(slot, initialKinds[i % initialKinds.length]);
    } else {
      assignNextCrystal(device, hires, slot, 'hires');
    }
  }

  let backdropTarget = null;
  let blitBindGroup = null;
  let hdrTarget = null;
  let bloomH = null;
  let bloomV = null;
  let postBindGroups = null;

  const backdropData = new ArrayBuffer(48);
  const backdropF32 = new Float32Array(backdropData);
  const backdropU32 = new Uint32Array(backdropData);
  const neonData = new ArrayBuffer(48);
  const neonF32 = new Float32Array(neonData);
  const neonU32 = new Uint32Array(neonData);

  const postData = new ArrayBuffer(32);
  const postF32 = new Float32Array(postData);
  const postU32 = new Uint32Array(postData);
  let wasShowActive = false;

  let fpsAcc = 0;
  let fpsFrames = 0;
  let teleAcc = 0;

  let needsResize = true;
  let renderedBgKey = '';
  let bgFrameCount = 0;
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { needsResize = true; state.dirty = true; }) : null;
  ro?.observe(canvas);
  const onWinResize = () => { needsResize = true; state.dirty = true; };
  window.addEventListener('resize', onWinResize);

  function resize() {
    if (!needsResize && hdrTarget) return;
    needsResize = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    if (!hdrTarget || hdrTarget.width !== w || hdrTarget.height !== h) {
      if (backdropTarget) backdropTarget.texture.destroy();
      if (hdrTarget) hdrTarget.texture.destroy();
      if (bloomH) bloomH.texture.destroy();
      if (bloomV) bloomV.texture.destroy();
      const bw = Math.max(1, Math.floor(w / 2));
      const bh = Math.max(1, Math.floor(h / 2));
      const bloomW = Math.max(1, Math.floor(w / 4));
      const bloomH_ = Math.max(1, Math.floor(h / 4));
      // Half-res bokeh buffer (compact rg11b10ufloat when supported cuts bandwidth 50%).
      backdropTarget = createHdrTarget(device, bw, bh, hdrCompactFormat);
      blitBindGroup = blit.makeBindGroup(backdropTarget.view);
      state.backdropTarget = backdropTarget;
      hdrTarget = createHdrTarget(device, w, h, sceneFormat);
      // Quarter-res bloom buffers cut post-process bandwidth by ~85%.
      bloomH = createHdrTarget(device, bloomW, bloomH_, hdrCompactFormat);
      bloomV = createHdrTarget(device, bloomW, bloomH_, hdrCompactFormat);
      postBindGroups = post.makeBindGroups(hdrTarget.view, bloomH.view, bloomV.view);
      // Upload static post uniforms only on resize (not every frame).
      postF32[0] = w;
      postF32[1] = h;
      postF32[2] = hdrMode === 1 ? 1.15 : 0.68;
      postU32[3] = hdrMode;
      postF32[4] = 0.54;
      postF32[5] = 0.80;
      postF32[6] = 2.0;
      postF32[7] = 0;
      device.queue.writeBuffer(post.uniformBuffer, 0, postData);
      renderedBgKey = '';
      state.dirty = true;
      for (const slot of state.slots) {
        if ((slot.kind === 'hires' || slot.kind === 'reiter') && slot.texView && slot.meta) {
          slot.bindGroup = hires.makeBindGroupWithBuffer(slot.uniformBuffer, slot.texView, backdropTarget.view);
          slot.bindGroupTexId = slot.meta.id;
        }
      }
    }
  }

  // Oriented projected half-extents of a rotated crystal disc for tight scissor rects.
  function projectedHalfExtents(q, scale, maxHalfZ) {
    const qx = -q[0], qy = -q[1], qz = -q[2], qw = q[3];
    const xx = 1 - 2 * (qy * qy + qz * qz);
    const xy = 2 * (qx * qy + qz * qw);
    const yx = 2 * (qx * qy - qz * qw);
    const yy = 1 - 2 * (qx * qx + qz * qz);
    const zx = 2 * (qx * qz + qy * qw);
    const zy = 2 * (qy * qz - qx * qw);
    const hz = Math.max(maxHalfZ || 0.08, 0.04) + 0.03;
    const D = 2.35 / Math.max(scale, 0.12);
    const proj = 1.0 / (Math.max(0.25, D - 0.92) * 0.62);
    const hx = (Math.abs(xx) + Math.abs(yx) + Math.abs(zx) * hz) * proj * 1.10;
    const hy = (Math.abs(xy) + Math.abs(yy) + Math.abs(zy) * hz) * proj * 1.10;
    return [hx, hy];
  }

  // Grab & fling interaction for 3D snowflakes (mouse and touch; disabled in
  // Stage mode)
  canvas.style.touchAction = 'none';
  canvas.style.cursor = state.stageMode !== 'off' ? 'default' : 'grab';
  const toNdc = (e) => {
    const r = canvas.getBoundingClientRect();
    const aspect = Math.max(1, r.width) / Math.max(1, r.height);
    const nx = ((e.clientX - r.left) / Math.max(1, r.width) * 2 - 1) * aspect;
    const ny = 1 - (e.clientY - r.top) / Math.max(1, r.height) * 2;
    return { x: nx, y: ny };
  };
  // Shape-accurate grab, fling, and two-finger rotate/pinch-zoom for 3D snowflakes.
  const ptrs3D = new Map();
  let pinch3D = null;
  const pick3D = (p) => {
    for (let i = state.slots.length - 1; i >= 0; i--) {
      if (hitTest3DFlake(state.slots[i], p.x, p.y)) return state.slots[i];
    }
    return null;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (myGen !== state.renderGen) return;
    if (state.stageMode !== 'off') return;
    const p = toNdc(e);
    ptrs3D.set(e.pointerId, p);
    canvas.setPointerCapture?.(e.pointerId);
    if (ptrs3D.size === 2) {
      const pts = [...ptrs3D.values()];
      const mid = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
      const target = (state.grab?.mode === '3d' ? state.grab.item : null)
        || pick3D(mid)
        || state.slots.find((s) => s.isHero && s.meta);
      if (target) {
        pinch3D = {
          item: target,
          dist: Math.max(0.05, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
          angle: Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x),
          scale: target.scale,
          quat: target.quat.slice(),
          offX: target.x - mid.x,
          offY: target.y - mid.y,
        };
        target.flingVx = 0;
        target.flingVy = 0;
        target.flingSpin = 0;
        state.grab = null;
        state.dirty = true;
      }
      return;
    }
    if (ptrs3D.size === 1) {
      const slot = pick3D(p);
      if (slot) {
        canvas.style.cursor = 'grabbing';
        state.grab = {
          mode: '3d',
          item: slot,
          pointerId: e.pointerId,
          offX: slot.x - p.x,
          offY: slot.y - p.y,
          lx: p.x,
          ly: p.y,
          lt: performance.now(),
          vx: 0,
          vy: 0,
        };
        slot.flingVx = 0;
        slot.flingVy = 0;
        slot.flingSpin = 0;
        const sizeNorm = slot.isHero ? 1.0 : Math.min(0.8, Math.max(0.15, (slot.scale - 0.45) / 0.5));
        const panPos = Math.max(-0.75, Math.min(0.75, slot.x * 0.55));
        if (!state.bells?.playing || state.bells?.paused) {
          state.bells?.playNextMelodyTing(0.82, panPos);
          state.bellPulse = Math.min(1.0, Math.max(state.bellPulse, 0.72));
        } else {
          state.bells?.playGlassTing(sizeNorm, 0.62, panPos);
        }
        state.dirty = true;
      }
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (myGen !== state.renderGen || !ptrs3D.has(e.pointerId)) return;
    const p = toNdc(e);
    ptrs3D.set(e.pointerId, p);
    if (ptrs3D.size >= 2 && pinch3D) {
      const pts = [...ptrs3D.values()];
      const curDist = Math.max(0.05, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const curAngle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      pinch3D.item.scale = Math.max(0.28, Math.min(2.6, pinch3D.scale * (curDist / pinch3D.dist)));
      const dAngle = curAngle - pinch3D.angle;
      // Camera ray is rotated by q, so negate twist angle so the 3D crystal follows your fingers.
      const dqTwist = quatFromAxisAngle([0, 0, 1], -dAngle);
      pinch3D.item.quat = quatNormalize(quatMul(dqTwist, pinch3D.quat));
      pinch3D.item.x = midX + pinch3D.offX;
      pinch3D.item.y = midY + pinch3D.offY;
      state.dirty = true;
      return;
    }
    const g = state.grab;
    if (!g || g.mode !== '3d' || g.pointerId !== e.pointerId) return;
    const now = performance.now();
    const dt = Math.max(0.008, (now - g.lt) * 0.001);
    const ivx = Math.max(-4.5, Math.min(4.5, (p.x - g.lx) / dt));
    const ivy = Math.max(-4.5, Math.min(4.5, (p.y - g.ly) / dt));
    g.vx = g.vx * 0.55 + ivx * 0.45;
    g.vy = g.vy * 0.55 + ivy * 0.45;
    g.lx = p.x; g.ly = p.y; g.lt = now;
    g.item.x = p.x + g.offX;
    g.item.y = p.y + g.offY;
    const dqDrag = quatFromAxisAngle([0, 0, 1], ivx * 0.015);
    g.item.quat = quatNormalize(quatMul(dqDrag, g.item.quat));
    state.dirty = true;
  });
  const endGrab3D = (e) => {
    ptrs3D.delete(e.pointerId);
    if (ptrs3D.size < 2) pinch3D = null;
    const g = state.grab;
    if (!g || g.mode !== '3d' || g.pointerId !== e.pointerId) return;
    g.item.flingVx = g.vx;
    g.item.flingVy = g.vy;
    g.item.flingSpin = Math.max(-4.0, Math.min(4.0, g.vx * 1.4));
    const speed = Math.hypot(g.vx, g.vy);
    if (speed > 0.35) {
      const sizeNorm = g.item.isHero ? 1.0 : Math.min(0.8, Math.max(0.15, (g.item.scale - 0.45) / 0.5));
      state.bells?.playGlassTing(sizeNorm, Math.min(1.0, 0.48 + speed * 0.22), Math.max(-0.75, Math.min(0.75, g.item.x * 0.55)));
    }
    state.grab = null;
    canvas.style.cursor = 'grab';
    state.dirty = true;
  };
  canvas.addEventListener('pointerup', endGrab3D);
  canvas.addEventListener('pointercancel', endGrab3D);

  let frameTimer = 0;
  let lastDraw = 0;
  const scheduleNext = (delayMs = 0) => {
    if (myGen !== state.renderGen) return;
    if (delayMs > 4) {
      frameTimer = setTimeout(() => {
        if (myGen === state.renderGen) state.rafId = requestAnimationFrame(frame);
      }, delayMs);
    } else {
      state.rafId = requestAnimationFrame(frame);
    }
  };
  function frame(now) {
    if (myGen !== state.renderGen) {
      ro?.disconnect();
      window.removeEventListener('resize', onWinResize);
      clearTimeout(frameTimer);
      return;
    }
    if (state.paused && !state.dirty && !needsResize) {
      state.lastTime = now;
      scheduleNext(120);
      return;
    }
    const sinceLast = now - lastDraw;
    const fps = state.targetFps || DEFAULT_FPS;
    const frameIntervalMs = 1000 / fps;
    const margin = fps >= 120 ? 1.5 : 4.0;
    if (sinceLast < frameIntervalMs - margin && !state.dirty && !needsResize) {
      state.rafId = requestAnimationFrame(frame);
      return;
    }
    resize();
    lastDraw = now;
    state.dirty = false;
    const rawDt = (now - state.lastTime) * 0.001;
    state.lastTime = now;
    const dt = Math.min(Math.max(rawDt, 0), 0.1);
    const w = canvas.width;
    const h = canvas.height;
    const aspect = w / Math.max(1, h);

    // Smooth exponential decay for the bell chime visual pulse
    state.bellPulse *= Math.exp(-dt * 4.2);
    if (state.bellPulse < 0.002) state.bellPulse = 0;

    if (!state.paused) {
      state.elapsed += dt;
      // Auto-Cycle mode: paused while Stage choreography owns the stage.
      const stageOwnsCycle =
          state.stageMode !== 'off' && !!state.bells?.playing;
      if (!stageOwnsCycle && state.cycleMode !== 'off') {
        state.cycleTimer += dt;
        if (state.cycleTimer >= CYCLE_INTERVAL_SEC) {
          state.cycleTimer = 0;
          if (state.cycleMode === 'backdrop' || state.cycleMode === 'both') {
            state.studioMode = (state.studioMode + 1) % STUDIOS.length;
            if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
            const sBtn = document.getElementById('btn-studio');
            if (sBtn) sBtn.textContent = STUDIOS[state.studioMode];
          }
          if (state.cycleMode === 'material' || state.cycleMode === 'both') {
            state.materialMode = (state.materialMode + 1) % MATERIALS.length;
            const mBtn = document.getElementById('btn-material');
            if (mBtn) mBtn.textContent = MATERIALS[state.materialMode];
          }
          state.dirty = true;
        }
      }
      // Grow rolling live GPU Reiter crystals (faster in Stage mode until pool
      // reaches 8).
      const needStagePool =
          state.stageMode !== 'off' && state.reiterPool.length < 8;
      const minElapsed = state.stageMode !== 'off' ? 0.1 : 1.5;
      if (state.reiterGrower && state.elapsed > minElapsed &&
          (state.reiterQueue.length < 2 || needStagePool)) {
        const steps =
            (state.stageMode !== 'off' && state.reiterPool.length < 4) ?
            16 :
            (state.stageMode !== 'off' ? 8 : 4);
        const grown = state.reiterGrower.tick(steps);
        if (grown) {
          grown._pooled = true;
          grown._evicted = false;
          state.reiterPool.push(grown);
          if (state.reiterPool.length > 8) {
            const old = state.reiterPool.shift();
            old._evicted = true;
            const qIdx = state.reiterQueue.indexOf(old);
            if (qIdx >= 0) state.reiterQueue.splice(qIdx, 1);
            if (!state.slots.some((s) => s.liveTex === old)) {
              try {
                old.texture?.destroy?.();
              } catch (_) {
              }
            }
          }
          if (state.reiterQueue.length < 4) {
            state.reiterQueue.push(grown);
          }
        }
      }
      // Gentle pairwise separation between background flakes so cross-winds don't clump them
      for (let i = 0; i < state.slots.length; i++) {
        const a = state.slots[i];
        if (a.isHero) continue;
        for (let j = i + 1; j < state.slots.length; j++) {
          const b = state.slots[j];
          if (b.isHero) continue;
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dist = Math.hypot(dx, dy);
          const minSep = (projectedRadius(a.scale) + projectedRadius(b.scale)) * 0.92;
          if (dist > 0.001 && dist < minSep) {
            const push = (minSep - dist) * 0.18 * dt;
            const nx = dx / dist;
            a.x += nx * push;
            b.x -= nx * push;
          }
        }
      }

      for (const slot of state.slots) {
        const grabbed = state.grab && state.grab.mode === '3d' && state.grab.item === slot;
        const dqTumble = quatFromAxisAngle(slot.spinAxis, (slot.spinSpeed + slot.flingSpin * 0.35) * dt);
        const dqSym = quatFromAxisAngle([0, 0, 1], (slot.cSpinSpeed + slot.flingSpin) * dt);
        if (!grabbed) {
          const drag = Math.exp(-dt * 1.25);
          slot.x += (slot.vx + slot.flingVx) * dt;
          slot.y += (-slot.fallSpeed + slot.flingVy) * dt;
          slot.flingVx *= drag;
          slot.flingVy *= drag;
          slot.flingSpin *= drag;
          // Right-multiply world tumble, left-multiply local c-axis symmetry spin ([0, 0, 1])
          slot.quat = quatNormalize(quatMul(dqSym, quatMul(slot.quat, dqTumble)));
          const visR = projectedRadius(slot.scale);
          const sideLimit = aspect + visR * 0.98;
          if (visR >= aspect * 1.05) {
            // Oversized flake (clipped on both sides on portrait phones): softly recenter instead of wrapping.
            const maxX = Math.max(0.22, aspect * 0.55);
            if (slot.x > maxX) {
              slot.x = maxX;
              slot.vx = -Math.abs(slot.vx);
              slot.flingVx = Math.min(slot.flingVx, 0);
            } else if (slot.x < -maxX) {
              slot.x = -maxX;
              slot.vx = Math.abs(slot.vx);
              slot.flingVx = Math.max(slot.flingVx, 0);
            }
          } else {
            const netVx = slot.vx + slot.flingVx;
            if (slot.x > sideLimit && netVx >= 0) {
              slot.x = -sideLimit + 0.04;
            } else if (slot.x < -sideLimit && netVx <= 0) {
              slot.x = sideLimit - 0.04;
            } else if (Math.abs(slot.x) > sideLimit + 0.25) {
              slot.x = slot.x > 0 ? sideLimit : -sideLimit;
            }
          }
          const bottomLimit = -(1.0 + visR * 0.96);
          if (!stageOwnsCycle && slot.y < bottomLimit) {
            resetSlotPose(slot, aspect, false);
            assignNextCrystal(device, hires, slot);
          } else if (
              !stageOwnsCycle && slot.y > 1.0 + visR * 1.2 &&
              slot.flingVy < 0.05) {
            slot.flingVy = Math.min(slot.flingVy, -0.02);
          }
        }
      }
    }

    const t = state.elapsed;
    const phase = t % 628.3185;
    const lxRaw = Math.cos(t * 0.05 + 0.6) * 0.82;
    const lyRaw = 0.56;
    const lzRaw = 0.45 + Math.sin(t * 0.05 + 0.6) * 0.25;
    const lLen = Math.hypot(lxRaw, lyRaw, lzRaw) || 1;
    let lx = lxRaw / lLen;
    let ly = lyRaw / lLen;
    let lz = lzRaw / lLen;

    // Evaluate Stage choreography director when Stage is enabled or blending
    // out.
    let showFrame = null;
    if (state.stageMode !== 'off' || state.showDirector.isActive) {
      const reduceMotion = !!state.reduceMotionQuery?.matches;
      const snap = state.bells ? state.bells.getShowSnapshot() : null;
      showFrame = state.showDirector.evaluate({
        mode: state.stageMode,
        snapshot: snap,
        targetHostTime: performance.now() * 0.001,
        dt: Math.max(dt, 1 / 120),
        aspect,
        slotCount: state.slots.length,
        hdrEnabled: hdrMode === 1,
        isTvOS: false,
        focusedHold: false,
        reduceMotion,
      });
    }

    const sw = showFrame && showFrame.active ? showFrame.blendWeight : 0;
    if (showFrame && showFrame.active) {
      if (sw > 0.05 && state.stageMode !== 'off') {
        if (state.studioMode !== showFrame.studioMode) {
          state.studioMode = showFrame.studioMode;
          if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
          renderedBgKey = '';
          const sBtn = document.getElementById('btn-studio');
          if (sBtn) sBtn.textContent = STUDIOS[state.studioMode];
        }
        if (state.materialMode !== showFrame.materialMode) {
          state.materialMode = showFrame.materialMode;
          const mBtn = document.getElementById('btn-material');
          if (mBtn) mBtn.textContent = MATERIALS[state.materialMode];
        }
        if (showFrame.recastMask !== 0) {
          const nRecast = Math.min(state.slots.length, 8);
          for (let i = 0; i < nRecast; i++) {
            if ((showFrame.recastMask & (1 << i)) !== 0) {
              assignStageCrystal(
                  hires,
                  state.slots[i],
                  i,
                  showFrame.recastMood,
                  i === 0,
                  showFrame.suppressHeroLabel,
              );
            }
          }
        }
        if (showFrame.matchCutHabitIndex !== null && state.slots.length > 0) {
          const heroIdx = state.slots.length - 1;
          assignStageCrystal(
              hires,
              state.slots[heroIdx],
              heroIdx,
              showFrame.recastMood,
              false,
              showFrame.suppressHeroLabel,
          );
        }
      }
      const blx = lx * (1.0 - sw) + showFrame.lightDir[0] * sw;
      const bly = ly * (1.0 - sw) + showFrame.lightDir[1] * sw;
      const blz = lz * (1.0 - sw) + showFrame.lightDir[2] * sw;
      const blLen = Math.hypot(blx, bly, blz) || 1;
      lx = blx / blLen;
      ly = bly / blLen;
      lz = blz / blLen;
    }

    const bgZoom = showFrame && showFrame.active ?
        1.0 + (showFrame.bgZoom - 1.0) * sw :
        1.0;
    const bgPanX = showFrame && showFrame.active ? showFrame.bgPanX * sw : 0.0;

    backdropF32[0] = backdropTarget.width;
    backdropF32[1] = backdropTarget.height;
    backdropF32[2] = phase;
    backdropU32[3] = state.studioMode;
    backdropF32[4] = lx;
    backdropF32[5] = ly;
    backdropF32[6] = lz;
    backdropF32[7] = state.bellPulse;
    backdropF32[8] = bgZoom;
    backdropF32[9] = bgPanX;
    backdropF32[10] = 0;
    backdropF32[11] = 0;
    const activeBg = state.studioMode === 4 ? neonBackdrop : backdrop;
    if (state.studioMode === 4) {
      neonF32[0] = backdropTarget.width;
      neonF32[1] = backdropTarget.height;
      neonF32[2] = phase;
      neonU32[3] = state.studioMode;
      neonF32[4] = lx;
      neonF32[5] = ly;
      neonF32[6] = lz;
      neonF32[7] = state.bellPulse;
      neonF32[8] = Math.max(0, state.elapsed - state.neonEnterTime);
      neonF32[9] = bgZoom;
      neonF32[10] = bgPanX;
      neonF32[11] = 0;
      device.queue.writeBuffer(neonBackdrop.uniformBuffer, 0, neonData);
    } else {
      device.queue.writeBuffer(backdrop.uniformBuffer, 0, backdropData);
    }

    // Prepare each snowflake slot's own uniform buffer (avoids multi-draw overwrite race)
    const drawList = [];
    for (let idx = 0; idx < state.slots.length; idx++) {
      const slot = state.slots[idx];
      const isDna = slot.kind === 'dna';
      if (isDna) {
        if (!slot.dna || !slot.meta) continue;
      } else if (!slot.bindGroup || !slot.meta || slot.bindGroupTexId !== slot.meta.id) {
        continue;
      }
      let cx = slot.x + Math.sin(t * slot.swayFreq + slot.phase) * slot.swayAmp;
      let cy = slot.y +
          Math.cos(t * slot.swayFreq * 0.63 + slot.phase * 1.7) *
              (slot.swayAmp * 0.22);
      let scale = slot.scale;
      let quat = slot.quat;
      let depthFade = slot.depthFade;
      let pulseBoost = 0;
      let tintR = 1.0;
      let tintG = 1.0;
      let tintB = 1.0;
      let tintA = 0.0;

      const grabbed =
          state.grab && state.grab.mode === '3d' && state.grab.item === slot;
      if (showFrame && showFrame.active && idx < showFrame.poses.length &&
          !grabbed) {
        const sp = showFrame.poses[idx];
        if (sw > 0.99 && !sp.visible) continue;
        cx = cx * (1.0 - sw) + sp.x * sw;
        cy = cy * (1.0 - sw) + sp.y * sw;
        scale = scale * (1.0 - sw) + sp.scale * sw;
        quat = quatSlerp(quat, sp.quat, sw);
        depthFade = depthFade * (1.0 - sw) + sp.depthFade * sw;
        pulseBoost = sp.pulseBoost * sw;
        tintR = sp.tint[0];
        tintG = sp.tint[1];
        tintB = sp.tint[2];
        tintA = sp.tint[3] * sw;
        if (sw > 0.5) {
          slot.x = cx;
          slot.y = cy;
        }
      }
      if (depthFade <= 0.005) continue;

      // Compute tight oriented pixel scissor rect (saves 4x-8x overdraw on edge-on crystals).
      const [hxNdc, hyNdc] =
          projectedHalfExtents(quat, scale, slot.meta.max_half_z);
      const uCenter = (cx / aspect) * 0.5 + 0.5;
      const vCenter = 0.5 - cy * 0.5;
      const halfW = (hxNdc / aspect) * 0.5;
      const halfH = hyNdc * 0.5;
      const sx0 = Math.max(0, Math.floor((uCenter - halfW) * w));
      const sy0 = Math.max(0, Math.floor((vCenter - halfH) * h));
      const sx1 = Math.min(w, Math.ceil((uCenter + halfW) * w));
      const sy1 = Math.min(h, Math.ceil((vCenter + halfH) * h));
      if (sx1 <= sx0 || sy1 <= sy0) continue;

      const effPulse = state.bellPulse + pulseBoost;
      if (isDna) {
        const f32 = slot.dnaF32;
        const u32 = slot.dnaU32;
        f32[0] = w;
        f32[1] = h;
        f32[2] = phase;
        u32[3] = slot.dna.habit.kind;
        u32[4] = state.studioMode;
        u32[5] = slot.isHero ? state.ssaaSamples : 1;
        f32[6] = scale;
        f32[7] = 0;
        f32[8] = quat[0];
        f32[9] = quat[1];
        f32[10] = quat[2];
        f32[11] = quat[3];
        f32[12] = lx;
        f32[13] = ly;
        f32[14] = lz;
        f32[15] = effPulse;
        f32[16] = slot.dna.dna0[0];
        f32[17] = slot.dna.dna0[1];
        f32[18] = slot.dna.dna0[2];
        f32[19] = slot.dna.dna0[3];
        f32[20] = slot.dna.dna1[0];
        f32[21] = slot.dna.dna1[1];
        f32[22] = slot.dna.dna1[2];
        f32[23] = slot.dna.dna1[3];
        f32[24] = cx;
        f32[25] = cy;
        f32[26] = depthFade;
        u32[27] = state.materialMode === 0 ? slot.material : (state.materialMode - 1);
        f32[28] = tintR;
        f32[29] = tintG;
        f32[30] = tintB;
        f32[31] = tintA;
        device.queue.writeBuffer(slot.dnaUniformBuffer, 0, slot.dnaData);
      } else {
        const f32 = slot.f32;
        const u32 = slot.u32;
        f32[0] = w;
        f32[1] = h;
        f32[2] = phase;
        u32[3] = state.studioMode;
        u32[4] = slot.isHero ? state.ssaaSamples : 1;
        f32[5] = scale;
        f32[6] = slot.meta.max_half_z;
        f32[7] = depthFade;
        f32[8] = quat[0];
        f32[9] = quat[1];
        f32[10] = quat[2];
        f32[11] = quat[3];
        f32[12] = lx;
        f32[13] = ly;
        f32[14] = lz;
        f32[15] = effPulse;
        f32[16] = cx;
        f32[17] = cy;
        u32[18] = state.materialMode === 0 ? slot.material : (state.materialMode - 1);
        f32[19] = slot.meta.sdf_scale || 0.21875;
        f32[20] = tintR;
        f32[21] = tintG;
        f32[22] = tintB;
        f32[23] = tintA;
        device.queue.writeBuffer(slot.uniformBuffer, 0, slot.data);
      }
      drawList.push({ slot, isDna, sx: sx0, sy: sy0, sw: sx1 - sx0, sh: sy1 - sy0 });
    }

    // Update post-process uniforms dynamically during Stage choreography (and
    // reset cleanly on exit).
    if ((showFrame && showFrame.active) || wasShowActive) {
      const baseExp = hdrMode === 1 ? 1.15 : 0.68;
      const expMul = showFrame && showFrame.active ?
          1.0 + (showFrame.exposureMul - 1.0) * sw :
          1.0;
      const bloomStr = showFrame && showFrame.active ?
          0.54 + (showFrame.bloomStrength - 0.54) * sw :
          0.54;
      const bloomThr = showFrame && showFrame.active ?
          0.80 + (showFrame.bloomThresh - 0.80) * sw :
          0.80;
      const tempShift =
          showFrame && showFrame.active ? showFrame.tempShift * sw : 0.0;
      postF32[0] = w;
      postF32[1] = h;
      postF32[2] = baseExp * expMul;
      postU32[3] = hdrMode;
      postF32[4] = bloomStr;
      postF32[5] = bloomThr;
      postF32[6] = 2.0;
      postF32[7] = tempShift;
      device.queue.writeBuffer(post.uniformBuffer, 0, postData);
      wasShowActive = !!(showFrame && showFrame.active);
    }

    const encoder = device.createCommandEncoder();
    const isStaticStudio = state.studioMode === 1 || state.studioMode === 2;
    const bgKey =
        `${state.studioMode}:${backdropTarget.width}x${backdropTarget.height}:${
            Math.round(bgZoom * 100)}:${Math.round(bgPanX * 100)}`;
    const neonWarming =
        state.studioMode === 4 && (state.elapsed - state.neonEnterTime) < 3.0;
    // Cache static studios; throttle slow animated backdrops to 15 Hz (full
    // rate on chimes/switch/warmup).
    const needBg = renderedBgKey !== bgKey || neonWarming ||
        (!isStaticStudio && (bgFrameCount % 2 === 0 || state.bellPulse > 0.05));
    bgFrameCount++;
    if (needBg) {
      const bgPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: backdropTarget.view,
          clearValue: { r: 0.002, g: 0.003, b: 0.008, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      bgPass.setPipeline(activeBg.pipeline);
      bgPass.setBindGroup(0, activeBg.bindGroup);
      bgPass.draw(3);
      bgPass.end();
      renderedBgKey = bgKey;
    }

    // Bilinear-upsample half-res bokeh into hdrTarget, then draw crystals refracting the clean half-res target.
    const scenePass = encoder.beginRenderPass({
      colorAttachments: [{
        view: hdrTarget.view,
        clearValue: { r: 0.002, g: 0.003, b: 0.008, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    scenePass.setPipeline(blit.pipeline);
    scenePass.setBindGroup(0, blitBindGroup);
    scenePass.draw(3);
    let curPipe = null;
    for (const d of drawList) {
      const nextPipe = d.isDna ? crystal.pipeline : hires.pipeline;
      if (curPipe !== nextPipe) {
        scenePass.setPipeline(nextPipe);
        curPipe = nextPipe;
      }
      scenePass.setScissorRect(d.sx, d.sy, d.sw, d.sh);
      scenePass.setBindGroup(0, d.isDna ? d.slot.dnaBindGroup : d.slot.bindGroup);
      scenePass.draw(3);
    }
    scenePass.end();

    const bloomHPass = encoder.beginRenderPass({
      colorAttachments: [{ view: bloomH.view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    });
    bloomHPass.setPipeline(post.brightHPipe);
    bloomHPass.setBindGroup(0, postBindGroups.brightH);
    bloomHPass.draw(3);
    bloomHPass.end();

    const bloomVPass = encoder.beginRenderPass({
      colorAttachments: [{ view: bloomV.view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    });
    bloomVPass.setPipeline(post.blurVPipe);
    bloomVPass.setBindGroup(0, postBindGroups.blurV);
    bloomVPass.draw(3);
    bloomVPass.end();

    const postPass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    postPass.setPipeline(post.composePipe);
    postPass.setBindGroup(0, postBindGroups.compose);
    postPass.draw(3);
    postPass.end();

    device.queue.submit([encoder.finish()]);
    updateProgressRims();

    fpsAcc += rawDt;
    teleAcc += rawDt;
    fpsFrames++;
    if (fpsAcc >= 0.5) {
      const fps = fpsFrames / fpsAcc;
      const ms = 1000 / Math.max(fps, 0.01);
      statusPill.textContent = `${w}×${h} · ${fps.toFixed(0)} fps (${ms.toFixed(1)} ms) · ${drawList.length} 3D flakes`;
      if (teleAcc >= 1.2 && (location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname.endsWith('.c.googlers.com'))) {
        const hero = state.slots[state.slots.length - 1];
        fetch('/__telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            page: 'index-ambient',
            mode: 'ambient',
            kind: hero?.meta?.id || 'loading',
            code: hero?.meta?.code || '',
            name: hero?.meta?.name || '',
            aa: state.ssaaSamples,
            w, h,
            flakes: drawList.length,
            fps: Number(fps.toFixed(1)),
            ms: Number(ms.toFixed(1)),
            hdrMode,
          }),
        }).catch(() => {});
        teleAcc = 0;
      }
      fpsAcc = 0;
      fpsFrames = 0;
    }

    state.rafId = requestAnimationFrame(frame);
  }

  state.rafId = requestAnimationFrame(frame);
}

async function main() {
  bindUI();
  loadShowData();
  startDevChannels();
  requestWakeLock();
  const params = new URLSearchParams(window.location.search);
  const explicitView = params.get('view');
  const explicitFallback = params.get('fallback');
  const wantsFallback = explicitFallback === '1' || (explicitFallback !== '0' && initialSettings.renderMode === '2d');
  if (explicitView === 'lab' && navigator.gpu) {
    await switchRenderMode('lab');
  } else if (wantsFallback || !navigator.gpu) {
    await switchRenderMode('2d', wantsFallback ? '2D Canvas mode enabled.' : 'WebGPU is unavailable in this browser.');
  } else {
    await switchRenderMode('3d');
  }
}

main();
