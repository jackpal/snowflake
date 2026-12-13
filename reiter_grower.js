/**
 * Live WebGPU Reiter (2005) Hexagonal Cellular Automaton Crystal Grower.
 * Runs entirely on the GPU with zero CPU readback and bakes directly into an
 * rgba8unorm 256x256 texture matching shaders/crystal_hires_raytrace.wgsl.
 */

const CLOUD_RECIPES = [
  {
    code: 'P1f-L',
    name: 'Live Fernlike Dendrite',
    steps: 520,
    stages: [
      { frac: 0.25, beta: 0.56, gamma: 0.0012, alpha: 1.00 },
      { frac: 0.50, beta: 0.54, gamma: 0.0008, alpha: 1.02 },
      { frac: 0.25, beta: 0.60, gamma: 0.0024, alpha: 0.98 },
    ],
  },
  {
    code: 'P1e-L',
    name: 'Live Sectored Star',
    steps: 380,
    stages: [
      { frac: 0.28, beta: 0.64, gamma: 0.0045, alpha: 0.98 },
      { frac: 0.44, beta: 0.56, gamma: 0.0010, alpha: 1.02 },
      { frac: 0.28, beta: 0.68, gamma: 0.0080, alpha: 0.96 },
    ],
  },
  {
    code: 'P1d-L',
    name: 'Live Hollow Lace Star',
    steps: 480,
    stages: [
      { frac: 0.30, beta: 0.60, gamma: 0.0018, alpha: 1.00 },
      { frac: 0.45, beta: 0.53, gamma: 0.0007, alpha: 1.02 },
      { frac: 0.25, beta: 0.62, gamma: 0.0032, alpha: 0.98 },
    ],
  },
  {
    code: 'P1b-L',
    name: 'Live Stellar Plate',
    isPlate: true,
    steps: 300,
    stages: [
      { frac: 0.38, beta: 0.68, gamma: 0.0100, alpha: 0.96 },
      { frac: 0.34, beta: 0.58, gamma: 0.0025, alpha: 1.00 },
      { frac: 0.28, beta: 0.66, gamma: 0.0075, alpha: 0.96 },
    ],
  },
  {
    code: 'P1a-L',
    name: 'Live Hexagonal Plate',
    isPlate: true,
    steps: 220,
    stages: [
      { frac: 0.40, beta: 0.80, gamma: 0.0240, alpha: 0.62 },
      { frac: 0.35, beta: 0.78, gamma: 0.0200, alpha: 0.58 },
      { frac: 0.25, beta: 0.82, gamma: 0.0280, alpha: 0.55 },
    ],
  },
  {
    code: 'P1c-L',
    name: 'Live Sectored Plate',
    isPlate: true,
    steps: 260,
    stages: [
      { frac: 0.34, beta: 0.74, gamma: 0.0160, alpha: 0.72 },
      { frac: 0.36, beta: 0.62, gamma: 0.0040, alpha: 0.92 },
      { frac: 0.30, beta: 0.76, gamma: 0.0200, alpha: 0.66 },
    ],
  },
  {
    code: 'P1b-H',
    name: 'Live Hollow Terraced Plate',
    isPlate: true,
    steps: 260,
    stages: [
      { frac: 0.32, beta: 0.78, gamma: 0.0220, alpha: 0.62 },
      { frac: 0.36, beta: 0.54, gamma: 0.0014, alpha: 1.00 },
      { frac: 0.32, beta: 0.82, gamma: 0.0280, alpha: 0.58 },
    ],
  },
];

function jitter(v, amt) {
  return Math.max(0.0005, v + (Math.random() * 2 - 1) * amt);
}

export class ReiterGrower {
  constructor(device, shaderModule, gridSize = 256) {
    this.device = device;
    this.gridSize = gridSize;
    this.totalCells = gridSize * gridSize;
    const byteSize = this.totalCells * 4;

    this.uniformBuf = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uData = new ArrayBuffer(32);
    this.uU32 = new Uint32Array(this.uData);
    this.uF32 = new Float32Array(this.uData);

    this.bufA = device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.bufB = device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.ageBuf = device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    this.stepPipe = device.createComputePipeline({
      label: 'reiter_step',
      layout: 'auto',
      compute: { module: shaderModule, entryPoint: 'cs_step' },
    });
    this.bakePipe = device.createComputePipeline({
      label: 'reiter_bake_hd',
      layout: 'auto',
      compute: { module: shaderModule, entryPoint: 'cs_bake_hd' },
    });

    this.stepBgA = device.createBindGroup({
      layout: this.stepPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuf } },
        { binding: 1, resource: { buffer: this.bufA } },
        { binding: 2, resource: { buffer: this.bufB } },
        { binding: 3, resource: { buffer: this.ageBuf } },
      ],
    });
    this.stepBgB = device.createBindGroup({
      layout: this.stepPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuf } },
        { binding: 1, resource: { buffer: this.bufB } },
        { binding: 2, resource: { buffer: this.bufA } },
        { binding: 3, resource: { buffer: this.ageBuf } },
      ],
    });
    this.bakeBgA = device.createBindGroup({
      layout: this.bakePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuf } },
        { binding: 1, resource: { buffer: this.bufA } },
        { binding: 3, resource: { buffer: this.ageBuf } },
      ],
    });
    this.bakeBgB = device.createBindGroup({
      layout: this.bakePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuf } },
        { binding: 1, resource: { buffer: this.bufB } },
        { binding: 3, resource: { buffer: this.ageBuf } },
      ],
    });

    this.active = null;
    this.initArr = new Float32Array(this.totalCells);
    this.zeroArr = new Float32Array(this.totalCells);
    this.counter = 0;
  }

  _pickRecipe() {
    const base = CLOUD_RECIPES[Math.floor(Math.random() * CLOUD_RECIPES.length)];
    return {
      code: base.code,
      name: base.name,
      isPlate: !!base.isPlate,
      steps: base.steps || 640,
      stages: base.stages.map((st) => ({
        frac: st.frac,
        beta: Math.max(0.32, Math.min(0.88, jitter(st.beta, 0.025))),
        gamma: Math.max(0.0006, Math.min(0.040, jitter(st.gamma, st.gamma * 0.20))),
        alpha: Math.max(0.42, Math.min(1.04, jitter(st.alpha, 0.05))),
      })),
    };
  }

  _stageFor(recipe, step, totalSteps) {
    const t = step / Math.max(1, totalSteps);
    let acc = 0;
    for (const st of recipe.stages) {
      acc += st.frac;
      if (t <= acc) return st;
    }
    return recipe.stages[recipe.stages.length - 1];
  }

  /** Begin growing a brand-new unique Reiter crystal in the background (non-blocking). */
  beginJob(totalSteps = null) {
    const recipe = this._pickRecipe();
    const resolvedSteps = totalSteps || Math.round(recipe.steps * (this.gridSize / 256));
    const seed = (Math.random() * 0xffffffff) >>> 0;
    const beta0 = recipe.stages[0].beta;
    this.initArr.fill(beta0);
    const mid = this.gridSize >> 1;
    // Tiny hexagonal seed embryo at the center of the lattice.
    this.initArr[mid * this.gridSize + mid] = 1.0;
    this.device.queue.writeBuffer(this.bufA, 0, this.initArr);
    this.device.queue.writeBuffer(this.bufB, 0, this.initArr);
    this.device.queue.writeBuffer(this.ageBuf, 0, this.zeroArr);

    this.counter++;
    this.active = {
      id: `reiter_${this.counter}_${seed.toString(16)}`,
      recipe,
      seed,
      step: 0,
      totalSteps: resolvedSteps,
      parity: 0,
    };
  }

  /**
   * Advance the active crystal growth by `stepsPerFrame` iterations.
   * When complete, bakes into a fresh rgba8unorm GPU texture and returns `{ id, code, name, texture, view, max_half_z, cells }`.
   */
  tick(stepsPerFrame = 22) {
    if (!this.active) {
      this.beginJob();
      return null;
    }
    const job = this.active;
    const wg = Math.ceil(this.gridSize / 8);
    const toRun = Math.min(stepsPerFrame, job.totalSteps - job.step);
    if (toRun > 0) {
      // One uniform write per frame batch (all steps in the batch share the same stage & age band).
      const st = this._stageFor(job.recipe, job.step, job.totalSteps);
      this.uU32[0] = this.gridSize;
      this.uU32[1] = job.step;
      this.uU32[2] = job.totalSteps;
      this.uU32[3] = job.seed;
      this.uF32[4] = st.beta;
      this.uF32[5] = st.gamma;
      this.uF32[6] = st.alpha;
      this.uF32[7] = 0.035; // gentle natural symmetry-breaking jitter
      this.device.queue.writeBuffer(this.uniformBuf, 0, this.uData);

      const encoder = this.device.createCommandEncoder();
      for (let k = 0; k < toRun; k++) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(this.stepPipe);
        pass.setBindGroup(0, job.parity === 0 ? this.stepBgA : this.stepBgB);
        pass.dispatchWorkgroups(wg, wg, 1);
        pass.end();
        job.parity ^= 1;
        job.step++;
      }
      this.device.queue.submit([encoder.finish()]);
    }

    if (job.step < job.totalSteps) return null;

    // Bake into a standalone rgba8unorm GPU texture compatible with crystal_hires_raytrace.wgsl.
    const texture = this.device.createTexture({
      label: job.id,
      size: [this.gridSize, this.gridSize, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const view = texture.createView();
    const bakeBg1 = this.device.createBindGroup({
      layout: this.bakePipe.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: view }],
    });

    this.uU32[0] = this.gridSize;
    this.uU32[1] = job.step;
    this.uU32[2] = job.totalSteps;
    this.uU32[3] = job.seed;
    this.device.queue.writeBuffer(this.uniformBuf, 0, this.uData);

    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.bakePipe);
    pass.setBindGroup(0, job.parity === 0 ? this.bakeBgA : this.bakeBgB);
    pass.setBindGroup(1, bakeBg1);
    pass.dispatchWorkgroups(wg, wg, 1);
    pass.end();
    this.device.queue.submit([enc.finish()]);

    const result = {
      id: job.id,
      code: job.recipe.code,
      name: `${job.recipe.name} #${job.seed.toString(16).slice(0, 4).toUpperCase()}`,
      texture,
      view,
      max_half_z: job.recipe.isPlate ? 0.095 : 0.068,
      cells: this.totalCells,
      isLiveReiter: true,
    };
    this.active = null;
    this.beginJob(); // Immediately start growing the next unique crystal in the background!
    return result;
  }

  destroy() {
    try {
      this.uniformBuf.destroy();
      this.bufA.destroy();
      this.bufB.destroy();
      this.ageBuf.destroy();
    } catch (_) {}
  }
}
