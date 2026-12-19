/**
 * True 3D WebGPU Snowflake Screensaver — Dual Engine:
 *   - Approach A (DNA): Parametric 3D SDF driven by deterministic 64-bit seed DNA (0 ms, infinite variety).
 *   - Approach B (Grown 3D): Real Q8.24 Gravner–Griffeath 3D occupancy volumes (r8unorm, mirrored in z).
 * Both share pure-ice PBR optics, Virtual Trackball + momentum, 3-pass Gaussian HDR bloom, and AgX.
 */

import {generateCrystalDna, HABITS, randomCrystalSeed} from './core/crystal_dna.js?v=9';
import {quatFromAxisAngle, quatMul, quatNormalize, VirtualTrackball} from './core/trackball.js?v=5';

import {createBackdropPipeline, createBlitPipeline, createCrystalPipeline, createHdrTarget, createHiResPipeline, createNeonBackdropPipeline, createPostPipeline, createVolumePipeline, initWebGPU, loadShaderModule, uploadHiResTexture, uploadVolumeTexture,} from './gpu.js?v=38';
import {ReiterGrower} from './reiter_grower.js?v=9';

const STUDIOS = ['Midnight Mitten', 'Libbrecht Dark-Field', 'Bentley Silver Plate', 'Christmas Tree', 'Holiday Neon'];
const MATERIALS = ['Mixed', 'Pure Ice', 'Silver', 'Snow'];
const DEFAULT_FPS = 30;

const INITIAL_QUAT = quatNormalize(
  quatMul(quatFromAxisAngle([0, 1, 0], 0.22), quatFromAxisAngle([1, 0, 0], 0.36))
);

const state = {
  mode: 'showcase', // 'showcase' | 'hires' | 'dna' | 'vol'
  activeEngine: 'hires', // current engine rendered in showcase mode ('hires' | 'dna')
  autoAdvance: true,
  showcaseTimer: 0,
  showcaseCount: 1,
  habitIdx: 0,
  dna: generateCrystalDna(0x5A0F1A4En, 0),
  volIdx: 0,
  volumes: [],       // metadata from manifest.json
  volCache: new Map(), // id -> { texture, view, bindGroup }
  lastVolMeta: null,
  lastVolGpu: null,
  volLoading: false,
  hiresIdx: 0,
  hiresList: [],
  hiresCache: new Map(),
  lastHiResMeta: null,
  lastHiResGpu: null,
  studioMode: 0,
  materialMode: 0, // 0=Mixed, 1=Pure Ice, 2=Silver, 3=Snow
  mixedMatIdx: 0,
  ssaaSamples: (window.devicePixelRatio || 1) >= 1.5 ? 1 : 2,
  paused: false,
  uiHidden: false,
  showCaption: true,
  trackball: new VirtualTrackball(INITIAL_QUAT),
  scale: 1.15,
  elapsed: 0,
  lastTime: performance.now(),
  wakeLock: null,
  backdropTarget: null,
  neonEnterTime: 0,
  reiterGrower: null,
  reiterHistory: [],
  reiterIdx: -1,
  reiterWantNew: false,
  reiterGrowingLabel: '',
};

function effectiveEngine() {
  return state.mode === 'showcase' ? state.activeEngine : state.mode;
}

function updateUI() {
  const isShow = state.mode === 'showcase';
  const isDna = state.mode === 'dna';
  const isVol = state.mode === 'vol';
  const isHiRes = state.mode === 'hires';
  const isReiter = state.mode === 'reiter';
  const eng = effectiveEngine();
  document.getElementById('btn-mode-showcase')?.classList.toggle('active', isShow);
  document.getElementById('btn-mode-hires')?.classList.toggle('active', isHiRes);
  document.getElementById('btn-mode-dna')?.classList.toggle('active', isDna);
  document.getElementById('btn-mode-vol')?.classList.toggle('active', isVol);
  document.getElementById('btn-mode-reiter')?.classList.toggle('active', isReiter);
  const autoBtn = document.getElementById('btn-auto');
  if (autoBtn) {
    autoBtn.classList.toggle('active', state.autoAdvance);
    autoBtn.setAttribute('aria-pressed', String(state.autoAdvance));
    autoBtn.style.display = isShow ? '' : 'none';
  }
  const seedBtn = document.getElementById('btn-seed');
  if (seedBtn) seedBtn.style.display = (eng === 'dna' || eng === 'reiter') ? '' : 'none';

  const prefix = isShow ? `SHOWCASE #${state.showcaseCount} · ` : '';
  if (eng === 'hires') {
    if (state.hiresList.length > 0) {
      const h = state.hiresList[state.hiresIdx];
      document.getElementById('cap-code').textContent =
        `${prefix}HI-RES 2.5D · ${state.hiresIdx + 1}/${state.hiresList.length} · ${h.code} · ${h.cells.toLocaleString()} cells · ${STUDIOS[state.studioMode]}`;
      document.getElementById('cap-name').textContent = h.name;
      document.getElementById('cap-story').textContent = h.story;
    } else {
      document.getElementById('cap-code').textContent = `${prefix}HI-RES 2.5D · Loading…`;
      document.getElementById('cap-name').textContent = 'Physics-Grown HD Crystal';
      document.getElementById('cap-story').textContent = 'Fetching 512×512 multi-stage Gravner–Griffeath RGBA8 crystal…';
    }
  } else if (eng === 'reiter') {
    if (state.reiterWantNew) {
      document.getElementById('cap-code').textContent =
        `LIVE REITER (2005) · GPU CA · ${state.reiterGrowingLabel || 'Growing…'} · ${STUDIOS[state.studioMode]}`;
      document.getElementById('cap-name').textContent =
        state.reiterIdx >= 0 ? state.reiterHistory[state.reiterIdx].name : 'Growing Crystal on GPU…';
      document.getElementById('cap-story').textContent =
        'Simulating 3-stage hexagonal vapor diffusion and growth directly in WebGPU compute shaders with zero CPU readback.';
    } else if (state.reiterIdx >= 0) {
      const r = state.reiterHistory[state.reiterIdx];
      document.getElementById('cap-code').textContent =
        `LIVE REITER (2005) · ${state.reiterIdx + 1}/${state.reiterHistory.length} · ${r.code} · 512×512 GPU CA · ${STUDIOS[state.studioMode]}`;
      document.getElementById('cap-name').textContent = r.name;
      document.getElementById('cap-story').textContent =
        'Freshly grown on your GPU via the Reiter (2005) hexagonal cellular automaton with 3-stage cloud-flight recipes and chamfer SDF baking.';
    } else {
      document.getElementById('cap-code').textContent = `LIVE REITER (2005) · Initializing GPU CA…`;
      document.getElementById('cap-name').textContent = 'Live GPU Crystal';
      document.getElementById('cap-story').textContent = 'Starting Reiter (2005) hexagonal cellular automaton compute pipeline…';
    }
  } else if (eng === 'dna') {
    const h = HABITS[state.habitIdx];
    document.getElementById('cap-code').textContent =
      `${prefix}3D DNA · ${state.habitIdx + 1}/${HABITS.length} · ${h.code} · #${state.dna.seedHex} · ${STUDIOS[state.studioMode]}`;
    document.getElementById('cap-name').textContent = h.name;
    document.getElementById('cap-story').textContent = h.desc;
  } else if (state.volumes.length > 0) {
    const v = state.volumes[state.volIdx];
    document.getElementById('cap-code').textContent =
      `GROWN 3D · ${state.volIdx + 1}/${state.volumes.length} · ${v.code} · ${v.cells.toLocaleString()} cells · ${STUDIOS[state.studioMode]}`;
    document.getElementById('cap-name').textContent = v.name;
    document.getElementById('cap-story').textContent = v.story;
  } else {
    document.getElementById('cap-code').textContent = 'GROWN 3D · Loading volume…';
    document.getElementById('cap-name').textContent = 'Physics-Grown 3D Crystal';
    document.getElementById('cap-story').textContent = 'Fetching real Q8.24 Gravner–Griffeath 3D volume…';
  }
  document.getElementById('btn-studio').textContent = STUDIOS[state.studioMode];
  const aaBtn = document.getElementById('btn-aa');
  if (aaBtn) aaBtn.textContent = `AA ${state.ssaaSamples}×`;
}

// Showcase alternates between curated physics-grown HD crystals and freshly seeded 3D DNA habits
const DNA_3D_KINDS = [1, 2, 3, 5, 6, 7, 8, 9, 10, 0];

function effectiveMaterial() {
  return state.materialMode === 0 ? state.mixedMatIdx : (state.materialMode - 1);
}

function advanceShowcase(delta = 1) {
  state.showcaseTimer = 0;
  state.showcaseCount = Math.max(1, state.showcaseCount + delta);
  if (state.materialMode === 0) state.mixedMatIdx = (state.mixedMatIdx + 1) % 3;
  // Alternate engines so viewers seamlessly see tall 3D columns/twins/rosettes AND intricate HD plates/ferns
  const wantHiRes = (state.showcaseCount % 2 === 1) && state.hiresList.length > 0;
  if (wantHiRes) {
    state.activeEngine = 'hires';
    state.hiresIdx = (state.hiresIdx + (delta > 0 ? 1 : -1) + state.hiresList.length) % state.hiresList.length;
    prefetchNextHiRes(2);
  } else {
    state.activeEngine = 'dna';
    const pick = DNA_3D_KINDS[Math.floor(Math.random() * DNA_3D_KINDS.length)];
    state.habitIdx = HABITS.findIndex((h) => h.kind === pick);
    if (state.habitIdx < 0) state.habitIdx = 0;
    state.dna = generateCrystalDna(randomCrystalSeed(), HABITS[state.habitIdx].kind);
  }
  // Gently vary scale and studio slightly for an endless organic gallery feel
  state.scale = 1.02 + Math.random() * 0.24;
  state.trackball.resetUserRotated();
  updateUI();
}

function cycleShape(delta) {
  if (state.materialMode === 0) state.mixedMatIdx = (state.mixedMatIdx + 1) % 3;
  if (state.mode === 'showcase') {
    advanceShowcase(delta);
    return;
  }
  if (state.mode === 'hires' && state.hiresList.length > 0) {
    state.hiresIdx = (state.hiresIdx + delta + state.hiresList.length) % state.hiresList.length;
    prefetchNextHiRes(2);
  } else if (state.mode === 'dna') {
    state.habitIdx = (state.habitIdx + delta + HABITS.length) % HABITS.length;
    state.dna = generateCrystalDna(randomCrystalSeed(), HABITS[state.habitIdx].kind);
  } else if (state.mode === 'reiter') {
    if (delta > 0 && state.reiterIdx >= state.reiterHistory.length - 1) {
      growNewReiter();
      return;
    }
    if (state.reiterHistory.length > 0) {
      state.reiterIdx = (state.reiterIdx + delta + state.reiterHistory.length) % state.reiterHistory.length;
    }
  } else if (state.mode === 'vol' && state.volumes.length > 0) {
    state.volIdx = (state.volIdx + delta + state.volumes.length) % state.volumes.length;
    ensureVolumeLoaded(state.volumes[state.volIdx]);
  }
  state.trackball.resetUserRotated();
  updateUI();
}

function growNewReiter(forceRestart = false, forcedRecipe = null) {
  state.reiterWantNew = true;
  if (state.reiterGrower && (forceRestart || !state.reiterGrower.active)) {
    state.reiterGrower.beginJob(null, forcedRecipe);
  }
  const total = state.reiterGrower?.active?.totalSteps || 480;
  state.reiterGrowingLabel = `Growing 0/${total} steps…`;
  updateUI();
}

function rerollSeed() {
  if (effectiveEngine() === 'reiter') {
    const activeRecipe =
        (state.reiterIdx >= 0 ? state.reiterHistory[state.reiterIdx]?.recipe :
                                null) ||
        state.reiterGrower?.active?.recipe || null;
    growNewReiter(true, activeRecipe);
    return;
  }
  if (effectiveEngine() !== 'dna') {
    state.activeEngine = 'dna';
    if (state.mode === 'showcase') advanceShowcase(1);
    return;
  }
  state.dna = generateCrystalDna(randomCrystalSeed(), HABITS[state.habitIdx].kind);
  updateUI();
}

function setMode(nextMode) {
  if (state.mode === nextMode) return;
  state.mode = nextMode;
  if (nextMode === 'showcase') {
    state.showcaseTimer = 0;
    state.activeEngine = state.hiresList.length > 0 ? 'hires' : 'dna';
  } else if (nextMode === 'vol' && state.volumes.length > 0) {
    ensureVolumeLoaded(state.volumes[state.volIdx]);
  } else if (nextMode === 'hires' && state.hiresList.length > 0) {
    ensureHiResLoaded(state.hiresList[state.hiresIdx]);
  } else if (nextMode === 'reiter' && state.reiterHistory.length === 0) {
    growNewReiter();
    return;
  }
  state.trackball.resetUserRotated();
  updateUI();
}

let gpuRef = null;
let volPipelineRef = null;
let hiresPipelineRef = null;

async function ensureHiResLoaded(meta) {
  if (!meta || !gpuRef || !hiresPipelineRef || state.hiresCache.has(meta.id)) return;
  try {
    const res = await fetch(`./assets/hires/${meta.file}`, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let ab;
    if (meta.file.endsWith('.gz') && typeof DecompressionStream !== 'undefined') {
      ab = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } else {
      ab = await res.arrayBuffer();
    }
    const bytes = new Uint8Array(ab);
    const tex = uploadHiResTexture(gpuRef.device, bytes, meta.size, meta.id);
    const bindGroup = state.backdropTarget
      ? hiresPipelineRef.makeBindGroup(tex.view, state.backdropTarget.view)
      : null;
    state.hiresCache.set(meta.id, { ...tex, bindGroup });
    // Keep GPU VRAM bounded (~8 MB) while browsing the curated atlas
    if (state.hiresCache.size > 10) {
      const oldestKey = state.hiresCache.keys().next().value;
      if (oldestKey && oldestKey !== meta.id && oldestKey !== state.lastHiResMeta?.id) {
        const old = state.hiresCache.get(oldestKey);
        old?.texture?.destroy?.();
        state.hiresCache.delete(oldestKey);
      }
    }
  } catch (err) {
    console.error('Failed to load hires crystal', meta.id, err);
  }
}

function prefetchNextHiRes(count = 2) {
  const n = state.hiresList.length;
  if (n === 0) return;
  for (let i = 0; i <= count; i++) {
    ensureHiResLoaded(state.hiresList[(state.hiresIdx + i) % n]);
  }
}

async function ensureVolumeLoaded(meta) {
  if (!meta || !gpuRef || !volPipelineRef || state.volCache.has(meta.id)) return;
  state.volLoading = true;
  try {
    const res = await fetch(`./assets/volumes/${meta.file}`, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const tex = uploadVolumeTexture(gpuRef.device, bytes, meta.vx, meta.vy, meta.vz, meta.id);
    const bindGroup = volPipelineRef.makeBindGroup(tex.view);
    state.volCache.set(meta.id, { ...tex, bindGroup });
  } catch (err) {
    console.error('Failed to load volume', meta.id, err);
  } finally {
    state.volLoading = false;
  }
}

function prefetchAllVolumes() {
  for (const meta of state.volumes) {
    ensureVolumeLoaded(meta);
  }
}

function showFallback(msg) {
  document.getElementById('fallback')?.classList.remove('hidden');
  const fm = document.getElementById('fallback-msg');
  if (fm) fm.textContent = msg;
  document.getElementById('overlay')?.classList.add('hidden');
  document.getElementById('chrome')?.classList.add('hidden');
}

async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try { state.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
  }
}

function bindControls(canvas, signal = null, isEmbedded = false) {
  const opts = signal ? { signal } : undefined;
  const overlay = document.getElementById('overlay') || document.getElementById('chrome');
  const caption = document.getElementById('caption');
  const btnPause = document.getElementById('btn-pause');

  const togglePause = () => {
    state.paused = !state.paused;
    btnPause.textContent = state.paused ? 'Resume' : 'Pause';
  };

  document.getElementById('btn-mode-showcase')?.addEventListener('click', () => setMode('showcase'), opts);
  document.getElementById('btn-mode-hires')?.addEventListener('click', () => setMode('hires'), opts);
  document.getElementById('btn-mode-dna')?.addEventListener('click', () => setMode('dna'), opts);
  document.getElementById('btn-mode-vol')?.addEventListener('click', () => setMode('vol'), opts);
  document.getElementById('btn-mode-reiter')?.addEventListener('click', () => setMode('reiter'), opts);
  document.getElementById('btn-auto')?.addEventListener('click', () => {
    state.autoAdvance = !state.autoAdvance;
    state.showcaseTimer = 0;
    updateUI();
  }, opts);
  document.getElementById('btn-prev')?.addEventListener('click', () => cycleShape(-1), opts);
  document.getElementById('btn-next')?.addEventListener('click', () => cycleShape(1), opts);
  document.getElementById('btn-seed')?.addEventListener('click', rerollSeed, opts);
  document.getElementById('btn-aa')?.addEventListener('click', () => {
    state.ssaaSamples = state.ssaaSamples === 1 ? 2 : (state.ssaaSamples === 2 ? 4 : 1);
    updateUI();
  }, opts);
  if (!isEmbedded) {
    document.getElementById('btn-studio')?.addEventListener('click', () => {
      state.studioMode = (state.studioMode + 1) % STUDIOS.length;
      if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
      updateUI();
    }, opts);
    btnPause?.addEventListener('click', togglePause, opts);
    const fsBtn = document.getElementById('btn-fs');
    if (fsBtn && !document.documentElement.requestFullscreen) {
      fsBtn.style.display = 'none';
    }
    fsBtn?.addEventListener('click', () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
      else document.exitFullscreen?.();
    }, opts);
  }

  let activePointerId = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (activePointerId !== null) return;
    activePointerId = e.pointerId;
    state.trackball.begin(e.clientX, e.clientY, canvas.getBoundingClientRect());
    canvas.setPointerCapture(e.pointerId);
  }, opts);
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointerId) return;
    state.trackball.move(e.clientX, e.clientY, canvas.getBoundingClientRect());
  }, opts);
  const endDrag = (e) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    state.trackball.end();
  };
  canvas.addEventListener('pointerup', endDrag, opts);
  canvas.addEventListener('pointercancel', endDrag, opts);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    state.scale = Math.max(0.6, Math.min(2.2, state.scale - e.deltaY * 0.001));
  }, { passive: false, ...(signal ? { signal } : {}) });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || (!isEmbedded && (e.key === 'n' || e.key === 'N'))) cycleShape(1);
    else if (e.key === 'ArrowLeft' || e.key === 'p' || e.key === 'P') cycleShape(-1);
    else if (e.key === 'r' || e.key === 'R') rerollSeed();
    else if (e.key === 's' || e.key === 'S') setMode('showcase');
    else if (e.key === 'x' || e.key === 'X') setMode('hires');
    else if (e.key === 'd' || e.key === 'D') setMode('dna');
    else if (e.key === 'g' || e.key === 'G') setMode('vol');
    else if (e.key === 'e' || e.key === 'E') setMode('reiter');
    else if (e.key === 'a' || e.key === 'A') {
      state.ssaaSamples = state.ssaaSamples === 1 ? 2 : (state.ssaaSamples === 2 ? 4 : 1);
      updateUI();
    } else if (e.key === 'i' || e.key === 'I') {
      state.showCaption = !state.showCaption;
      if (caption) caption.style.opacity = state.showCaption ? '1' : '0';
    } else if (!isEmbedded && (e.key === 'm' || e.key === 'M')) {
      state.studioMode = (state.studioMode + 1) % STUDIOS.length;
      if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
      updateUI();
    } else if (!isEmbedded && e.key === ' ') togglePause();
    else if (!isEmbedded && (e.key === 'h' || e.key === 'H')) {
      state.uiHidden = !state.uiHidden;
      overlay?.classList.toggle('hidden', state.uiHidden);
    } else if (!isEmbedded && (e.key === 'f' || e.key === 'F')) {
      document.getElementById('btn-fs')?.click();
    }
  }, opts);

  if (!isEmbedded) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') requestWakeLock();
    }, opts);
  }
}

function startDevAutoReload() {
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

  // Bidirectional control channel: poll /__cmd for live automated FPS/visual tests.
  setInterval(async () => {
    try {
      const res = await fetch('/__cmd', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !Array.isArray(data.commands)) return;
      for (const c of data.commands) {
        if (!c || typeof c !== 'object') continue;
        if (c.cmd === 'set_mode' && (c.mode === 'showcase' || c.mode === 'hires' || c.mode === 'dna' || c.mode === 'vol')) setMode(c.mode);
        else if (c.cmd === 'next') cycleShape(1);
        else if (c.cmd === 'set_hires' && Number.isFinite(c.idx) && state.hiresList.length > 0) {
          state.mode = 'hires';
          state.hiresIdx = ((c.idx | 0) % state.hiresList.length + state.hiresList.length) % state.hiresList.length;
          ensureHiResLoaded(state.hiresList[state.hiresIdx]);
          updateUI();
        }
        else if (c.cmd === 'set_habit' && Number.isFinite(c.kind)) {
          const idx = HABITS.findIndex((h) => h.kind === c.kind);
          if (idx >= 0) {
            state.mode = 'dna';
            state.habitIdx = idx;
            state.dna = generateCrystalDna(c.seed ? BigInt(c.seed) : state.dna.seed, HABITS[idx].kind);
            updateUI();
          }
        } else if (c.cmd === 'set_vol' && Number.isFinite(c.idx) && state.volumes.length > 0) {
          state.mode = 'vol';
          state.volIdx = ((c.idx | 0) % state.volumes.length + state.volumes.length) % state.volumes.length;
          ensureVolumeLoaded(state.volumes[state.volIdx]);
          updateUI();
        } else if (c.cmd === 'set_aa' && (c.aa === 1 || c.aa === 4)) {
          state.ssaaSamples = c.aa;
          updateUI();
        } else if (c.cmd === 'set_studio' && Number.isFinite(c.studio)) {
          state.studioMode = ((c.studio | 0) % STUDIOS.length + STUDIOS.length) % STUDIOS.length;
          updateUI();
        } else if (c.cmd === 'set_scale' && Number.isFinite(c.scale)) {
          state.scale = Math.max(0.5, Math.min(2.5, c.scale));
        } else if (c.cmd === 'set_paused' && typeof c.paused === 'boolean') {
          state.paused = c.paused;
          const btn = document.getElementById('btn-pause');
          if (btn) btn.textContent = state.paused ? 'Resume' : 'Pause';
        } else if (c.cmd === 'reroll') {
          rerollSeed();
        } else if (c.cmd === 'reload') {
          location.reload();
        }
      }
    } catch (_) {}
  }, 450);
}

export async function mountLab(canvas, host = null) {
  const isEmbedded = !!host;
  const ac = new AbortController();
  let alive = true;
  let rafId = 0;
  let frameTimer = 0;
  let activeDevice = null;

  if (host) {
    state.studioMode = host.getStudioMode();
    state.materialMode = host.getMaterialMode ? host.getMaterialMode() : 0;
    state.paused = host.getPaused();
    if (state.studioMode === 4) state.neonEnterTime = state.elapsed;
  }

  updateUI();
  if (!isEmbedded) {
    startDevAutoReload();
    requestWakeLock();
  }
  bindControls(canvas, ac.signal, isEmbedded);

  // Fetch hi-res 512x512 crystal atlas manifest (18 curated plates, lazy-loaded via gzip)
  fetch('./assets/hires/manifest.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => {
      if (!alive) return;
      if (m && Array.isArray(m.hires)) {
        // Fisher-Yates shuffle so every session opens a fresh random page of the atlas
        const arr = m.hires.slice();
        for (let i = arr.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
        }
        state.hiresList = arr;
        if (state.mode === 'hires' || state.mode === 'showcase') {
          prefetchNextHiRes(2);
          updateUI();
        }
      }
    })
    .catch(() => {});

  // Fetch grown-volume manifest in the background (non-blocking)
  fetch('./assets/volumes/manifest.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => {
      if (!alive) return;
      if (m && Array.isArray(m.volumes)) {
        state.volumes = m.volumes;
        prefetchAllVolumes();
        if (state.mode === 'vol') {
          ensureVolumeLoaded(state.volumes[state.volIdx]);
          updateUI();
        }
      }
    })
    .catch(() => {});

  const destroy = () => {
    alive = false;
    ac.abort();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (frameTimer) {
      clearTimeout(frameTimer);
      frameTimer = 0;
    }
    if (state.reiterGrower) {
      state.reiterGrower.destroy();
      state.reiterGrower = null;
    }
    for (const r of state.reiterHistory) {
      try { r.texture?.destroy?.(); } catch (_) {}
    }
    state.reiterHistory = [];
    state.reiterIdx = -1;
    state.reiterWantNew = false;
    state.hiresCache.clear();
    state.volCache.clear();
    state.lastHiResGpu = null;
    state.lastVolGpu = null;
    state.backdropTarget = null;
    gpuRef = null;
    if (activeDevice) {
      try { activeDevice.destroy(); } catch (_) {}
      activeDevice = null;
    }
  };

  let gpu;
  try {
    gpu = await initWebGPU(canvas);
  } catch (err) {
    if (alive) showFallback(err.message);
    return { destroy, setStudioMode: () => {}, setPaused: () => {} };
  }
  if (!alive) {
    try { gpu.device.destroy(); } catch (_) {}
    return { destroy, setStudioMode: () => {}, setPaused: () => {} };
  }
  gpuRef = gpu;
  activeDevice = gpu.device;

  const { device, context, format, hdrMode, hdrCompactFormat } = gpu;
  const statusPill = document.getElementById('status-pill');

  device.lost.then((info) => {
    if (alive && statusPill) statusPill.textContent = `WebGPU lost: ${info.reason}`;
  });

  const sceneFormat = 'rgba16float';
  const [backdropMod, crystalMod, volumeMod, hiresMod, reiterMod, postMod] =
      await Promise.all([
        loadShaderModule(device, './shaders/backdrop_wool.wgsl'),
        loadShaderModule(device, './shaders/crystal_raytrace.wgsl'),
        loadShaderModule(device, './shaders/crystal_volume_raytrace.wgsl'),
        loadShaderModule(device, './shaders/crystal_hires_raytrace.wgsl?v=14'),
        loadShaderModule(device, './shaders/sim_reiter.wgsl?v=4'),
        loadShaderModule(device, './shaders/post_hdr.wgsl'),
      ]);

  const backdrop = createBackdropPipeline(device, hdrCompactFormat, backdropMod);
  const blit = createBlitPipeline(device, sceneFormat);
  const neonBackdrop = createNeonBackdropPipeline(device, hdrCompactFormat);
  const crystal = createCrystalPipeline(device, sceneFormat, crystalMod);
  const volume = createVolumePipeline(device, sceneFormat, volumeMod);
  volPipelineRef = volume;
  const hires = createHiResPipeline(device, sceneFormat, hiresMod);
  hiresPipelineRef = hires;
  const post = createPostPipeline(device, hdrCompactFormat, format, postMod);
  state.reiterGrower = new ReiterGrower(device, reiterMod, 512);

  if (state.mode === 'vol' && state.volumes.length > 0) {
    ensureVolumeLoaded(state.volumes[state.volIdx]);
  }
  prefetchAllVolumes();
  if (state.mode === 'hires' || state.mode === 'showcase') {
    prefetchNextHiRes(2);
  }

  let backdropTarget = null;
  let blitBindGroup = null;
  let renderedBgKey = '';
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

  const crystalData = new ArrayBuffer(128);
  const crystalF32 = new Float32Array(crystalData);
  const crystalU32 = new Uint32Array(crystalData);

  const volumeData = new ArrayBuffer(64);
  const volumeF32 = new Float32Array(volumeData);
  const volumeU32 = new Uint32Array(volumeData);

  const hiresData = new ArrayBuffer(96);
  const hiresF32 = new Float32Array(hiresData);
  const hiresU32 = new Uint32Array(hiresData);

  const postData = new ArrayBuffer(32);
  const postF32 = new Float32Array(postData);
  const postU32 = new Uint32Array(postData);

  let fpsAcc = 0;
  let fpsFrames = 0;
  let teleAcc = 0;

  function sendTelemetry(fps, ms, isVolMode, activeVolMeta, isHiResMode, activeHiResMeta) {
    const hn = location.hostname;
    if (hn !== 'localhost' && hn !== '127.0.0.1' && !hn.endsWith('.c.googlers.com')) return;
    const h = HABITS[state.habitIdx];
    const modeStr = state.mode === 'reiter' || (state.mode === 'showcase' && state.activeEngine === 'reiter')
      ? 'reiter'
      : (isHiResMode ? 'hires' : (isVolMode ? 'vol' : 'dna'));
    const payload = {
      page: 'lab',
      mode: modeStr,
      kind: isHiResMode ? (activeHiResMeta?.id || 'loading') : (isVolMode ? (activeVolMeta?.id || 'loading') : h.kind),
      code: isHiResMode ? (activeHiResMeta?.code || '') : (isVolMode ? (activeVolMeta?.code || '') : h.code),
      name: isHiResMode ? (activeHiResMeta?.name || '') : (isVolMode ? (activeVolMeta?.name || '') : h.name),
      aa: state.ssaaSamples,
      w: canvas.width,
      h: canvas.height,
      fps: Number(fps.toFixed(1)),
      ms: Number(ms.toFixed(1)),
      hdrMode,
    };
    fetch('/__telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  let needsResize = true;
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { needsResize = true; }) : null;
  ro?.observe(canvas);
  const onWinResize = () => { needsResize = true; };
  window.addEventListener('resize', onWinResize, { signal: ac.signal });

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
      // Half-res bokeh buffer cuts backdrop VRAM and fragment work by 75%.
      backdropTarget = createHdrTarget(device, bw, bh, hdrCompactFormat);
      blitBindGroup = blit.makeBindGroup(backdropTarget.view);
      state.backdropTarget = backdropTarget;
      hdrTarget = createHdrTarget(device, w, h, sceneFormat);
      // Quarter-res bloom buffers cut post-process bandwidth by ~85%.
      bloomH = createHdrTarget(device, bloomW, bloomH_, hdrCompactFormat);
      bloomV = createHdrTarget(device, bloomW, bloomH_, hdrCompactFormat);
      renderedBgKey = '';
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
      for (const entry of state.hiresCache.values()) {
        if (entry?.view) {
          entry.bindGroup = hires.makeBindGroup(entry.view, backdropTarget.view);
        }
      }
      for (const entry of state.reiterHistory) {
        if (entry?.view) {
          entry.bindGroup = hires.makeBindGroup(entry.view, backdropTarget.view);
        }
      }
    }
  }

  let lastDraw = 0;
  let lastRenderSig = '';
  let targetFps = host?.getTargetFps?.() || DEFAULT_FPS;

  function frame(now) {
    if (!alive) {
      ro?.disconnect();
      return;
    }
    const sinceLast = now - lastDraw;
    const frameIntervalMs = 1000 / targetFps;
    const margin = targetFps >= 120 ? 1.5 : 4.0;
    if (sinceLast < frameIntervalMs - margin) {
      rafId = requestAnimationFrame(frame);
      return;
    }
    lastDraw = now;
    resize();
    const rawDt = (now - state.lastTime) * 0.001;
    state.lastTime = now;
    const dt = Math.min(Math.max(rawDt, 0), 0.1);

    const coasting = state.trackball.stepMomentum(dt);
    const isStaticBg = state.studioMode === 1 || state.studioMode === 2;
    const isGrowing = state.mode === 'reiter' && !!state.reiterGrower &&
        state.reiterWantNew && !state.paused;
    const isAutoAdvancing =
        state.mode === 'showcase' && state.autoAdvance && !state.paused;
    const isMoving = state.trackball.dragging || coasting ||
        (!state.paused && !state.trackball.hasUserRotated);
    const qPre = state.trackball.quat;
    const engPre = effectiveEngine();
    const renderSig = `${canvas.width}x${canvas.height}|${qPre[0].toFixed(6)},${
        qPre[1].toFixed(6)},${qPre[2].toFixed(6)},${qPre[3].toFixed(6)}|${
        state.scale.toFixed(5)}|${state.studioMode}|${effectiveMaterial()}|${
        engPre}|${state.mode}|${state.hiresIdx}|${state.volIdx}|${
        state.reiterIdx}|${state.reiterHistory.length}|${state.habitIdx}|${
        state.dna?.seed ?? ''}|${state.ssaaSamples}|${state.hiresCache.size}|${
        state.volCache.size}`;
    if ((state.paused || (isStaticBg && !isAutoAdvancing)) && !isGrowing &&
        !isMoving && renderSig === lastRenderSig) {
      fpsAcc = 0;
      fpsFrames = 0;
      rafId = requestAnimationFrame(frame);
      return;
    }
    lastRenderSig = renderSig;
    if (!state.paused && !state.trackball.dragging && !coasting) {
      state.elapsed += dt;
      if (state.mode === 'showcase' && state.autoAdvance) {
        state.showcaseTimer += dt;
        if (state.showcaseTimer >= 18.0) {
          advanceShowcase(1);
        }
      }
      if (!state.trackball.hasUserRotated) {
        const tAxis = state.elapsed;
        const ax = 0.14 * Math.sin(tAxis * 0.11);
        const ay = 1.0;
        const az = 0.08 * Math.cos(tAxis * 0.08);
        const al = Math.hypot(ax, ay, az);
        state.trackball.stepAuto([ax / al, ay / al, az / al], dt * 0.035);
      }
    }

    const t = state.elapsed;
    const phase = t % 628.3185;
    const q = state.trackball.quat;

    const lxRaw = Math.cos(t * 0.06 + 0.6) * 0.82;
    const lyRaw = 0.56;
    const lzRaw = 0.45 + Math.sin(t * 0.06 + 0.6) * 0.25;
    const lLen = Math.hypot(lxRaw, lyRaw, lzRaw) || 1;
    const lx = lxRaw / lLen;
    const ly = lyRaw / lLen;
    const lz = lzRaw / lLen;

    // Grow a live Reiter (2005) crystal when requested in the Live Reiter tab.
    if (state.mode === 'reiter' && state.reiterGrower && state.reiterWantNew && !state.paused) {
      const prevStep = state.reiterGrower.active?.step || 0;
      const grown = state.reiterGrower.tick(10);
      if (grown) {
        grown.bindGroup = hires.makeBindGroup(grown.view, backdropTarget.view);
        state.reiterHistory.push(grown);
        if (state.reiterHistory.length > 12) {
          const old = state.reiterHistory.shift();
          try { old?.texture?.destroy?.(); } catch (_) {}
        }
        state.reiterIdx = state.reiterHistory.length - 1;
        state.reiterWantNew = false;
        state.reiterGrowingLabel = '';
        updateUI();
      } else if (state.reiterGrower.active && (state.reiterGrower.active.step - prevStep > 0)) {
        state.reiterGrowingLabel = `Growing ${state.reiterGrower.active.step}/${state.reiterGrower.active.totalSteps} steps…`;
        const capCode = document.getElementById('cap-code');
        if (capCode) {
          capCode.textContent = `LIVE REITER (2005) · GPU CA · ${state.reiterGrowingLabel} · ${STUDIOS[state.studioMode]}`;
        }
      }
    }

    backdropF32[0] = backdropTarget.width;
    backdropF32[1] = backdropTarget.height;
    backdropF32[2] = phase;
    backdropU32[3] = state.studioMode;
    backdropF32[4] = lx;
    backdropF32[5] = ly;
    backdropF32[6] = lz;
    backdropF32[7] = 0;
    backdropF32[8] = 1.0;
    backdropF32[9] = 0.0;
    backdropF32[10] = 0.0;
    backdropF32[11] = 0.0;
    const activeBg = state.studioMode === 4 ? neonBackdrop : backdrop;
    if (state.studioMode === 4) {
      neonF32[0] = backdropTarget.width;
      neonF32[1] = backdropTarget.height;
      neonF32[2] = phase;
      neonU32[3] = state.studioMode;
      neonF32[4] = lx;
      neonF32[5] = ly;
      neonF32[6] = lz;
      neonF32[7] = 0;
      neonF32[8] = Math.max(0, state.elapsed - state.neonEnterTime);
      neonF32[9] = 1.0;
      neonF32[10] = 0.0;
      neonF32[11] = 0.0;
      device.queue.writeBuffer(neonBackdrop.uniformBuffer, 0, neonData);
    } else {
      device.queue.writeBuffer(backdrop.uniformBuffer, 0, backdropData);
    }

    const eng = effectiveEngine();
    const isReiterMode = eng === 'reiter';
    const isHiResMode = eng === 'hires' || isReiterMode;
    const wantedHiResMeta = isReiterMode
      ? (state.reiterIdx >= 0 ? state.reiterHistory[state.reiterIdx] : null)
      : (isHiResMode ? state.hiresList[state.hiresIdx] : null);
    const wantedHiResGpu = isReiterMode
      ? wantedHiResMeta
      : (wantedHiResMeta ? state.hiresCache.get(wantedHiResMeta.id) : null);
    if (!isReiterMode && wantedHiResGpu) {
      state.lastHiResMeta = wantedHiResMeta;
      state.lastHiResGpu = wantedHiResGpu;
    }
    const activeHiResMeta = isReiterMode
      ? wantedHiResMeta
      : (isHiResMode ? (wantedHiResMeta && wantedHiResGpu ? wantedHiResMeta : state.lastHiResMeta) : null);
    const activeHiResGpu = isReiterMode
      ? wantedHiResGpu
      : (isHiResMode ? (wantedHiResGpu || state.lastHiResGpu) : null);

    const isVolMode = eng === 'vol';
    const wantedVolMeta = isVolMode ? state.volumes[state.volIdx] : null;
    const wantedVolGpu = wantedVolMeta ? state.volCache.get(wantedVolMeta.id) : null;
    if (wantedVolGpu) {
      state.lastVolMeta = wantedVolMeta;
      state.lastVolGpu = wantedVolGpu;
    }
    // Never flash back to the DNA crystal while switching between grown volumes.
    const activeVolMeta = isVolMode ? (wantedVolMeta && wantedVolGpu ? wantedVolMeta : state.lastVolMeta) : null;
    const activeVolGpu = isVolMode ? (wantedVolGpu || state.lastVolGpu) : null;

    if (activeHiResGpu && activeHiResMeta) {
      hiresF32[0] = canvas.width;
      hiresF32[1] = canvas.height;
      hiresF32[2] = phase;
      hiresU32[3] = state.studioMode;
      hiresU32[4] = state.ssaaSamples;
      hiresF32[5] = state.scale;
      hiresF32[6] = activeHiResMeta.max_half_z;
      hiresF32[7] = 1.0; // depth_fade (hero full opacity)
      hiresF32[8] = q[0];
      hiresF32[9] = q[1];
      hiresF32[10] = q[2];
      hiresF32[11] = q[3];
      hiresF32[12] = lx;
      hiresF32[13] = ly;
      hiresF32[14] = lz;
      hiresF32[15] = 0;
      hiresF32[16] = 0; // offset_ndc.x
      hiresF32[17] = 0; // offset_ndc.y
      hiresU32[18] = effectiveMaterial();
      hiresF32[19] = activeHiResMeta.sdf_scale || 0.21875;
      hiresF32[20] = 1.0;
      hiresF32[21] = 1.0;
      hiresF32[22] = 1.0;
      hiresF32[23] = 0.0;
      device.queue.writeBuffer(hires.uniformBuffer, 0, hiresData);
    } else if (activeVolGpu && activeVolMeta) {
      volumeF32[0] = canvas.width;
      volumeF32[1] = canvas.height;
      volumeF32[2] = phase;
      volumeU32[3] = state.studioMode;
      volumeU32[4] = state.ssaaSamples;
      volumeF32[5] = state.scale;
      volumeF32[6] = activeVolMeta.half_z_world;
      volumeF32[7] = activeVolMeta.iso ?? 0.45;
      volumeF32[8] = q[0];
      volumeF32[9] = q[1];
      volumeF32[10] = q[2];
      volumeF32[11] = q[3];
      volumeF32[12] = lx;
      volumeF32[13] = ly;
      volumeF32[14] = lz;
      volumeF32[15] = 0;
      device.queue.writeBuffer(volume.uniformBuffer, 0, volumeData);
    } else if (!isVolMode && !isHiResMode) {
      crystalF32[0] = canvas.width;
      crystalF32[1] = canvas.height;
      crystalF32[2] = phase;
      crystalU32[3] = HABITS[state.habitIdx].kind;
      crystalU32[4] = state.studioMode;
      crystalU32[5] = state.ssaaSamples;
      crystalF32[6] = state.scale;
      crystalF32[7] = 0;
      crystalF32[8] = q[0];
      crystalF32[9] = q[1];
      crystalF32[10] = q[2];
      crystalF32[11] = q[3];
      crystalF32[12] = lx;
      crystalF32[13] = ly;
      crystalF32[14] = lz;
      crystalF32[15] = 0;
      crystalF32[16] = state.dna.dna0[0];
      crystalF32[17] = state.dna.dna0[1];
      crystalF32[18] = state.dna.dna0[2];
      crystalF32[19] = state.dna.dna0[3];
      crystalF32[20] = state.dna.dna1[0];
      crystalF32[21] = state.dna.dna1[1];
      crystalF32[22] = state.dna.dna1[2];
      crystalF32[23] = state.dna.dna1[3];
      crystalF32[24] = 0; // offset_ndc.x
      crystalF32[25] = 0; // offset_ndc.y
      crystalF32[26] = 1.0; // depth_fade
      crystalU32[27] = effectiveMaterial();
      crystalF32[28] = 1.0;
      crystalF32[29] = 1.0;
      crystalF32[30] = 1.0;
      crystalF32[31] = 0.0;
      device.queue.writeBuffer(crystal.uniformBuffer, 0, crystalData);
    }

    const encoder = device.createCommandEncoder();
    const isStaticStudio = state.studioMode === 1 || state.studioMode === 2;
    const bgKey = `${state.studioMode}:${backdropTarget.width}x${backdropTarget.height}`;
    if (!isStaticStudio || renderedBgKey !== bgKey) {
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

    // Bilinear-upsample half-res bokeh into hdrTarget, then draw crystal refracting the clean half-res target.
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
    // Scissor crystal pass to its projected bounding box (skips ~40-65% empty sky on wide Retina screens).
    const camZ = 2.35 / Math.max(state.scale, 0.12);
    const boundR = isHiResMode ? 1.06 : 1.12;
    let halfW = 0.5;
    let halfH = 0.5;
    if (camZ > boundR * 1.06) {
      const ndcR = (boundR / Math.sqrt(camZ * camZ - boundR * boundR)) / 0.62;
      const aspect = canvas.width / Math.max(1, canvas.height);
      halfW = Math.min(0.5, (ndcR / aspect) * 0.5 * 1.04);
      halfH = Math.min(0.5, ndcR * 0.5 * 1.04);
    }
    const sx0 = Math.max(0, Math.floor((0.5 - halfW) * canvas.width));
    const sy0 = Math.max(0, Math.floor((0.5 - halfH) * canvas.height));
    const sx1 = Math.min(canvas.width, Math.ceil((0.5 + halfW) * canvas.width));
    const sy1 = Math.min(canvas.height, Math.ceil((0.5 + halfH) * canvas.height));
    if (sx1 > sx0 && sy1 > sy0) {
      scenePass.setScissorRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
      if (activeHiResGpu?.bindGroup) {
        scenePass.setPipeline(hires.pipeline);
        scenePass.setBindGroup(0, activeHiResGpu.bindGroup);
        scenePass.draw(3);
      } else if (activeVolGpu) {
        scenePass.setPipeline(volume.pipeline);
        scenePass.setBindGroup(0, activeVolGpu.bindGroup);
        scenePass.draw(3);
      } else if (!isVolMode && !isHiResMode) {
        scenePass.setPipeline(crystal.pipeline);
        scenePass.setBindGroup(0, crystal.bindGroup);
        scenePass.draw(3);
      }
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

    fpsAcc += rawDt;
    teleAcc += rawDt;
    fpsFrames++;
    if (fpsAcc >= 0.5) {
      const fps = fpsFrames / fpsAcc;
      const ms = 1000 / Math.max(fps, 0.01);
      const modeLbl = hdrMode === 1 ? 'HDR-Ext' : 'HDR→AgX';
      const engineLbl = isHiResMode ? 'HD2.5D' : (isVolMode ? 'Vol3D' : 'DNA');
      statusPill.textContent = `${canvas.width}×${canvas.height} · ${fps.toFixed(0)} fps (${ms.toFixed(1)} ms) · ${engineLbl} ${state.ssaaSamples}× · ${modeLbl}`;
      if (teleAcc >= 1.0) {
        sendTelemetry(fps, ms, isVolMode, activeVolMeta, isHiResMode, activeHiResMeta);
        teleAcc = 0;
      }
      fpsAcc = 0;
      fpsFrames = 0;
    }

    if (!alive) return;
    rafId = requestAnimationFrame(frame);
  }

  rafId = requestAnimationFrame(frame);

  return {
    destroy,
    setStudioMode(mode) {
      state.studioMode = mode;
      if (mode === 4) state.neonEnterTime = state.elapsed;
      updateUI();
    },
    setMaterialMode(mode) {
      state.materialMode = mode;
      updateUI();
    },
    setPaused(p) {
      state.paused = p;
    },
    setTargetFps(fps) {
      if (fps > 0) targetFps = fps;
    },
  };
}

if (!window.__SNOWFLAKE_UNIFIED_SPA__) {
  const c = document.getElementById('gpu-canvas');
  if (c) mountLab(c);
}
