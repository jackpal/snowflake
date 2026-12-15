/**
 * Thin WebGPU pipeline manager (strictly standard WebGPU 1.0).
 * Renders backdrop + crystals into a linear rgba16float HDR buffer, then runs
 * selective glint bloom + AgX tone mapping (or extended HDR passthrough on HDR displays).
 */

export async function initWebGPU(canvas) {
  if (!navigator.gpu) {
    throw new Error('navigator.gpu is unavailable in this browser.');
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    throw new Error('No compatible WebGPU adapter found.');
  }
  const device = await adapter.requestDevice();
  const context = canvas.getContext('webgpu');

  // Default to AgX tone mapping so dark-field backdrops never crush on non-XDR displays;
  // opt into raw extended rgba16float HDR with ?hdr=1.
  let format = navigator.gpu.getPreferredCanvasFormat();
  let hdrMode = 0;
  const forceHdr = new URLSearchParams(window.location.search).get('hdr') === '1';
  if (forceHdr) {
    try {
      context.configure({
        device,
        format: 'rgba16float',
        alphaMode: 'opaque',
        toneMapping: { mode: 'extended' },
      });
      format = 'rgba16float';
      hdrMode = 1;
    } catch (_) {
      context.configure({ device, format, alphaMode: 'opaque' });
    }
  } else {
    context.configure({ device, format, alphaMode: 'opaque' });
  }

  return { adapter, device, context, format, hdrMode };
}

export const SHADER_VERSION = '34';

export async function loadShaderModule(device, url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}v=${SHADER_VERSION}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch shader ${url}: HTTP ${res.status}`);
  }
  const code = await res.text();
  return device.createShaderModule({ label: url, code });
}

export function createHdrTarget(device, width, height, allowCopy = false) {
  let usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
  if (allowCopy) usage |= GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
  const texture = device.createTexture({
    label: 'scene_hdr_rgba16f',
    size: [width, height, 1],
    format: 'rgba16float',
    usage,
  });
  return { texture, view: texture.createView(), width, height };
}

export function createBackdropPipeline(device, sceneFormat, module) {
  const uniformBuffer = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const pipeline = device.createRenderPipeline({
    label: 'backdrop_wool',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{ format: sceneFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  return { pipeline, bindGroup, uniformBuffer };
}

export function createBlitPipeline(device, sceneFormat) {
  const uniformBuffer = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(uniformBuffer, 0, new Float32Array([1.0, 0.0, 0.0, 0.0]));

  const module = device.createShaderModule({
    label: 'backdrop_blit',
    code: `
      struct BlitUniforms {
        progress: f32, // 0..1 (>=1 means idle, single tap)
        style: f32,    // 0=diagonal frost tear, 1=radial frost iris, 2=vertical snow curtain
        time: f32,
        pad0: f32,
      };
      @group(0) @binding(0) var src_tex: texture_2d<f32>;
      @group(0) @binding(1) var src_samp: sampler;
      @group(0) @binding(2) var prev_tex: texture_2d<f32>;
      @group(0) @binding(3) var<uniform> bu: BlitUniforms;

      struct VsOut {
        @builtin(position) pos: vec4<f32>,
        @location(0) uv: vec2<f32>,
      };

      @vertex
      fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
        let p = vec2<f32>(
          select(-1.0, 3.0, vid == 1u),
          select(-1.0, 3.0, vid == 2u),
        );
        var out: VsOut;
        out.pos = vec4<f32>(p, 0.0, 1.0);
        out.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
        return out;
      }

      @fragment
      fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
        let cur = textureSampleLevel(src_tex, src_samp, in.uv, 0.0);
        if (bu.progress >= 0.999) {
          return cur;
        }
        let prev = textureSampleLevel(prev_tex, src_samp, in.uv, 0.0);
        let p = smoothstep(0.0, 1.0, bu.progress);
        let tear = sin(in.uv.y * 23.0 + bu.time * 1.5) * 0.024
                 + sin(in.uv.x * 31.0 - in.uv.y * 17.0) * 0.014
                 + sin((in.uv.x + in.uv.y) * 53.0) * 0.007;
        var field = 0.0;
        if (bu.style < 0.5) {
          field = in.uv.x * 0.72 + in.uv.y * 0.28 + tear;
        } else if (bu.style < 1.5) {
          field = length(in.uv - vec2<f32>(0.5)) * 1.38 + tear * 0.8;
        } else {
          field = in.uv.y + tear * 1.1;
        }
        let cut = mix(-0.14, 1.14, p);
        let mask = 1.0 - smoothstep(cut - 0.032, cut + 0.032, field);
        let seam = exp(-abs(field - cut) * 44.0) * sin(p * 3.1415926);
        let glint = 0.75 + 0.55 * sin(in.uv.y * 120.0 + in.uv.x * 95.0 + bu.time * 8.0);
        let frost = vec3<f32>(0.55, 0.82, 1.25) * seam * glint * 0.72;
        return vec4<f32>(mix(prev.rgb, cur.rgb, mask) + frost, 1.0);
      }
    `,
  });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const pipeline = device.createRenderPipeline({
    label: 'backdrop_blit',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{ format: sceneFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });
  function makeBindGroup(textureView, prevView = textureView) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: textureView },
        { binding: 1, resource: sampler },
        { binding: 2, resource: prevView },
        { binding: 3, resource: { buffer: uniformBuffer } },
      ],
    });
  }
  return { pipeline, sampler, uniformBuffer, makeBindGroup };
}

// Generates a soft out-of-focus neon-tube sign texture ("MERRY" in red, "CHRISTMAS" in green).
export function createNeonBackdropPipeline(device, sceneFormat) {
  const INNER_W = 1024;
  const INNER_H = 512;
  const PAD_X = 160;
  const PAD_Y = 160;
  const W = INNER_W + PAD_X * 2;
  const H = INNER_H + PAD_Y * 2;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');

  // Pure black background so additive neon light has zero rectangular edge seam.
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.translate(PAD_X, PAD_Y);

  // Hand-bent monoline rounded neon-tube letter paths on normalized [0..1, 0..1] box.
  function traceGlyph(ch, x, y, w, h) {
    const x0 = x, xm = x + w * 0.5, x1 = x + w;
    const y0 = y, ym = y + h * 0.5, y1 = y + h;
    ctx.beginPath();
    switch (ch) {
      case 'M':
        ctx.moveTo(x0, y1); ctx.lineTo(x0, y0);
        ctx.lineTo(xm, y0 + h * 0.58);
        ctx.lineTo(x1, y0); ctx.lineTo(x1, y1);
        break;
      case 'E':
        ctx.moveTo(x1, y0); ctx.lineTo(x0, y0);
        ctx.lineTo(x0, y1); ctx.lineTo(x1, y1);
        ctx.moveTo(x0, ym); ctx.lineTo(x0 + w * 0.78, ym);
        break;
      case 'R':
        ctx.moveTo(x0, y1); ctx.lineTo(x0, y0);
        ctx.lineTo(x0 + w * 0.52, y0);
        ctx.bezierCurveTo(x1 + w * 0.06, y0, x1 + w * 0.06, ym + h * 0.04, x0 + w * 0.52, ym + h * 0.04);
        ctx.lineTo(x0, ym + h * 0.04);
        ctx.moveTo(x0 + w * 0.48, ym + h * 0.04);
        ctx.lineTo(x1, y1);
        break;
      case 'Y':
        ctx.moveTo(x0, y0); ctx.lineTo(xm, ym + h * 0.02);
        ctx.lineTo(x1, y0);
        ctx.moveTo(xm, ym + h * 0.02); ctx.lineTo(xm, y1);
        break;
      case 'C':
        ctx.moveTo(x1, y0 + h * 0.16);
        ctx.bezierCurveTo(x0 + w * 0.72, y0 - h * 0.06, x0 - w * 0.06, y0 + h * 0.08, x0, ym);
        ctx.bezierCurveTo(x0 - w * 0.06, y1 - h * 0.08, x0 + w * 0.72, y1 + h * 0.06, x1, y1 - h * 0.16);
        break;
      case 'H':
        ctx.moveTo(x0, y0); ctx.lineTo(x0, y1);
        ctx.moveTo(x1, y0); ctx.lineTo(x1, y1);
        ctx.moveTo(x0, ym); ctx.lineTo(x1, ym);
        break;
      case 'I':
        ctx.moveTo(xm, y0); ctx.lineTo(xm, y1);
        break;
      case 'S':
        ctx.moveTo(x1 - w * 0.06, y0 + h * 0.14);
        ctx.bezierCurveTo(x0 + w * 0.65, y0 - h * 0.08, x0 - w * 0.05, y0 + h * 0.02, x0 + w * 0.04, y0 + h * 0.28);
        ctx.bezierCurveTo(x0 + w * 0.12, y0 + h * 0.50, x1 - w * 0.02, ym - h * 0.02, x1 - w * 0.02, y1 - h * 0.24);
        ctx.bezierCurveTo(x1 - w * 0.02, y1 + h * 0.06, x0 + w * 0.28, y1 + h * 0.06, x0 + w * 0.02, y1 - h * 0.14);
        break;
      case 'T':
        ctx.moveTo(x0, y0); ctx.lineTo(x1, y0);
        ctx.moveTo(xm, y0); ctx.lineTo(xm, y1);
        break;
      case 'A':
        ctx.moveTo(x0, y1); ctx.lineTo(xm, y0); ctx.lineTo(x1, y1);
        ctx.moveTo(x0 + w * 0.22, y0 + h * 0.66); ctx.lineTo(x1 - w * 0.22, y0 + h * 0.66);
        break;
      default:
        break;
    }
  }

  function drawNeonTubeWord(text, centerY, letterH, letterW, gap, tubeW, glowColor, midColor, coreColor) {
    const narrow = { I: 0.42 };
    const widths = [...text].map((ch) => letterW * (narrow[ch] ?? 1.0));
    const totalW = widths.reduce((a, b) => a + b, 0) + gap * (text.length - 1);
    const startX = (INNER_W - totalW) * 0.5;
    const topY = centerY - letterH * 0.5;

    function strokeAll(lw, color, alpha, blurPx = 0, shadowBlur = 0, shadowCol = '') {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = lw;
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      if (shadowBlur > 0) {
        ctx.shadowColor = shadowCol;
        ctx.shadowBlur = shadowBlur;
      }
      if (blurPx > 0 && 'filter' in ctx) ctx.filter = `blur(${blurPx}px)`;
      let cx = startX;
      for (let i = 0; i < text.length; i++) {
        traceGlyph(text[i], cx, topY, widths[i], letterH);
        ctx.stroke();
        cx += widths[i] + gap;
      }
      ctx.restore();
    }

    // Wide colored gas-discharge halo
    strokeAll(tubeW * 1.9, midColor, 0.30, 0, 74, glowColor);
    strokeAll(tubeW * 1.35, midColor, 0.44, 0, 40, glowColor);
    strokeAll(tubeW * 1.05, midColor, 0.55, 0, 20, glowColor);
    // Out-of-focus neon glass tube body (baked stronger so runtime shader needs only 1 tap)
    strokeAll(tubeW * 1.02, midColor, 0.90, 9.5);
    // Soft hot inner core inside the glass tube
    strokeAll(tubeW * 0.46, coreColor, 0.88, 6.0);
  }

  // Cheat artistically: red neon tubing for "MERRY" (larger), emerald green for "CHRISTMAS", separated vertically.
  drawNeonTubeWord('MERRY', INNER_H * 0.28, 212, 134, 42, 20, 'rgb(255, 22, 36)', 'rgb(255, 42, 52)', 'rgb(255, 215, 220)');
  drawNeonTubeWord('CHRISTMAS', INNER_H * 0.77, 122, 74, 28, 13, 'rgb(16, 248, 96)', 'rgb(28, 238, 110)', 'rgb(212, 255, 225)');
  ctx.restore();

  const texture = device.createTexture({
    label: 'gemini_neon_sign',
    size: [W, H, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture(
    { source: c },
    { texture },
    [W, H],
  );

  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const uniformBuffer = device.createBuffer({
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const module = device.createShaderModule({
    label: 'backdrop_gemini_neon',
    code: `
      struct NeonUniforms {
        resolution: vec2<f32>,
        time_phase: f32,
        studio_mode: u32,
        light_dir: vec3<f32>,
        bell_pulse: f32,
        neon_age: f32,
        pad0: f32,
        pad1: f32,
        pad2: f32,
      };
      @group(0) @binding(0) var<uniform> u: NeonUniforms;
      @group(0) @binding(1) var neon_tex: texture_2d<f32>;
      @group(0) @binding(2) var neon_samp: sampler;

      struct VsOut {
        @builtin(position) pos: vec4<f32>,
        @location(0) uv: vec2<f32>,
      };

      @vertex
      fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
        let p = vec2<f32>(
          select(-1.0, 3.0, vid == 1u),
          select(-1.0, 3.0, vid == 2u),
        );
        var out: VsOut;
        out.pos = vec4<f32>(p, 0.0, 1.0);
        out.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
        return out;
      }

      // Authentic neon starter-ballast flicker-on curve: dark -> 2-3 quick blips -> solidly ON.
      fn letter_power_on(age: f32, start_t: f32, seed: f32) -> f32 {
        let dt = age - start_t;
        if (dt <= 0.0) { return 0.0; }
        if (dt >= 0.48) { return 1.0; }
        let b1 = smoothstep(0.00, 0.02, dt) * (1.0 - smoothstep(0.05 + seed * 0.02, 0.08 + seed * 0.02, dt));
        let b2 = smoothstep(0.12 + seed * 0.03, 0.14 + seed * 0.03, dt) * (1.0 - smoothstep(0.19 + seed * 0.03, 0.22 + seed * 0.03, dt));
        let b3 = smoothstep(0.28 + seed * 0.02, 0.31 + seed * 0.02, dt) * (1.0 - smoothstep(0.35 + seed * 0.02, 0.38 + seed * 0.02, dt)) * step(0.35, seed);
        let on = smoothstep(0.36 + seed * 0.05, 0.42 + seed * 0.05, dt);
        return clamp(max(max(b1 * 0.85, b2 * 0.92), max(b3 * 0.78, on)), 0.0, 1.0);
      }

      // Map texture UV to per-letter warm-up gain using the exact letter layout of drawNeonTubeWord.
      fn sign_warmup_mask(tex_uv: vec2<f32>, age: f32) -> f32 {
        if (age > 2.6) { return 1.0; }
        let x = tex_uv.x;
        let y = tex_uv.y;
        // Upper word: MERRY (5 letters, startX=93/1024, step=176/1024)
        var merry_on = 0.0;
        let m_starts = array<f32, 5>(0.22, 0.48, 0.34, 0.62, 0.40);
        let m_seeds  = array<f32, 5>(0.15, 0.72, 0.41, 0.88, 0.26);
        let m_x0 = 0.0908;
        let m_step = 0.1719;
        for (var i: i32 = 0; i < 5; i = i + 1) {
          let lx = m_x0 + f32(i) * m_step + m_step * 0.5;
          let half_w = m_step * 0.52;
          let w = 1.0 - smoothstep(half_w - 0.018, half_w + 0.018, abs(x - lx));
          let p = letter_power_on(age, m_starts[i], m_seeds[i]);
          merry_on = max(merry_on, w * p);
        }
        // Lower word: CHRISTMAS (9 letters, I is narrow at index 3)
        var xmas_on = 0.0;
        let c_centers = array<f32, 9>(0.123, 0.222, 0.322, 0.399, 0.478, 0.577, 0.677, 0.776, 0.876);
        let c_halfws  = array<f32, 9>(0.052, 0.052, 0.050, 0.032, 0.052, 0.052, 0.052, 0.052, 0.052);
        let c_starts  = array<f32, 9>(1.30, 1.56, 1.42, 1.78, 1.36, 1.64, 1.48, 1.84, 1.52);
        let c_seeds   = array<f32, 9>(0.62, 0.18, 0.85, 0.33, 0.74, 0.22, 0.91, 0.47, 0.55);
        for (var j: i32 = 0; j < 9; j = j + 1) {
          let w = 1.0 - smoothstep(c_halfws[j] - 0.016, c_halfws[j] + 0.016, abs(x - c_centers[j]));
          let p = letter_power_on(age, c_starts[j], c_seeds[j]);
          xmas_on = max(xmas_on, w * p);
        }
        let split = smoothstep(0.50, 0.56, y);
        return mix(merry_on, xmas_on, split);
      }

      @fragment
      fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
        let aspect = u.resolution.x / max(u.resolution.y, 1.0);
        // Map screen space so the inner 1024x512 letters fit boldly, while the 160px glow margin overflows freely.
        let inner_aspect = 2.0; // 1024x512
        let pad_scale = vec2<f32>(1024.0 / 1344.0, 512.0 / 832.0);
        var iuv = in.uv - vec2<f32>(0.5);
        if (aspect >= inner_aspect) {
          iuv.x = iuv.x * (aspect / inner_aspect) * 1.04;
          iuv.y = iuv.y * 1.04;
        } else {
          iuv.x = iuv.x * 1.04;
          iuv.y = iuv.y * (inner_aspect / aspect) * 1.04;
        }
        let inner_uv = iuv + vec2<f32>(0.5);
        let tex_uv = iuv * pad_scale + vec2<f32>(0.5);

        // Single bilinear tap — 160px pure-black glow margin guarantees zero rectangle edge or clamp smear.
        var sign_rgb = textureSampleLevel(neon_tex, neon_samp, clamp(tex_uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;

        // Apply per-letter flicker-on startup sequence using inner 1024x512 coordinates.
        let warmup = sign_warmup_mask(inner_uv, u.neon_age);

        // Gentle, independent neon tube breathing + rare soft transformer dips (never harsh strobing).
        let t = u.time_phase;
        let r_base = 0.94 + 0.05 * sin(t * 1.3 + 0.4) + 0.025 * sin(t * 6.7 + 1.1);
        let g_base = 0.94 + 0.05 * sin(t * 1.05 + 2.3) + 0.025 * sin(t * 5.9 + 0.6);
        let r_dip = 1.0 - 0.14 * pow(max(0.0, sin(t * 0.62 + 0.9) * sin(t * 2.13)), 8.0);
        let g_dip = 1.0 - 0.12 * pow(max(0.0, sin(t * 0.47 + 2.7) * sin(t * 1.87)), 8.0);
        let r_hum = clamp(r_base * r_dip, 0.72, 1.06);
        let g_hum = clamp(g_base * g_dip, 0.74, 1.06);
        let pulse = 1.0 + u.bell_pulse * 0.25;
        let base = vec3<f32>(0.008, 0.012, 0.024);
        sign_rgb = vec3<f32>(sign_rgb.r * r_hum, sign_rgb.g * g_hum, sign_rgb.b * mix(r_hum, g_hum, 0.5)) * (0.94 * pulse * warmup);
        return vec4<f32>(base + sign_rgb * vec3<f32>(1.15, 1.05, 1.05), 1.0);
      }
    `,
  });
  const pipeline = device.createRenderPipeline({
    label: 'backdrop_gemini_neon',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{ format: sceneFormat }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: texture.createView() },
      { binding: 2, resource: sampler },
    ],
  });
  return { pipeline, bindGroup, uniformBuffer, texture };
}

export function createCrystalPipeline(device, sceneFormat, module) {
  const uniformBuffer = device.createBuffer({
    size: 112,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const pipeline = device.createRenderPipeline({
    label: 'crystal_raytrace',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{
        format: sceneFormat,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });

  function makeBindGroupWithBuffer(buffer) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer } }],
    });
  }

  const bindGroup = makeBindGroupWithBuffer(uniformBuffer);
  return { pipeline, bindGroup, uniformBuffer, makeBindGroupWithBuffer };
}

export function createVolumePipeline(device, sceneFormat, module) {
  const uniformBuffer = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  });

  const pipeline = device.createRenderPipeline({
    label: 'crystal_volume_raytrace',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{
        format: sceneFormat,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });

  function makeBindGroupWithBuffer(buffer, textureView) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: textureView },
        { binding: 2, resource: sampler },
      ],
    });
  }

  function makeBindGroup(textureView) {
    return makeBindGroupWithBuffer(uniformBuffer, textureView);
  }

  return { pipeline, uniformBuffer, sampler, makeBindGroup, makeBindGroupWithBuffer };
}

export function uploadVolumeTexture(device, bytes, vx, vy, vz, label = 'snowflake_vol3d') {
  const texture = device.createTexture({
    label,
    size: [vx, vy, vz],
    dimension: '3d',
    format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    bytes,
    { bytesPerRow: vx, rowsPerImage: vy },
    [vx, vy, vz],
  );
  return { texture, view: texture.createView() };
}

export function createHiResPipeline(device, sceneFormat, module) {
  const uniformBuffer = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const bgSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const pipeline = device.createRenderPipeline({
    label: 'crystal_hires_raytrace',
    layout: 'auto',
    vertex: { module, entryPoint: 'vs_main' },
    fragment: {
      module,
      entryPoint: 'fs_main',
      targets: [{
        format: sceneFormat,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });

  function makeBindGroupWithBuffer(buffer, textureView, backdropView) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: textureView },
        { binding: 2, resource: sampler },
        { binding: 3, resource: backdropView },
        { binding: 4, resource: bgSampler },
      ],
    });
  }

  function makeBindGroup(textureView, backdropView) {
    return makeBindGroupWithBuffer(uniformBuffer, textureView, backdropView);
  }

  return { pipeline, uniformBuffer, sampler, bgSampler, makeBindGroup, makeBindGroupWithBuffer };
}

export function uploadHiResTexture(device, bytes, size, label = 'snowflake_hd25d') {
  const texture = device.createTexture({
    label,
    size: [size, size, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    bytes,
    { bytesPerRow: size * 4, rowsPerImage: size },
    [size, size, 1],
  );
  return { texture, view: texture.createView() };
}

export function createPostPipeline(device, sceneFormat, outputFormat, module) {
  const uniformBuffer = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const make = (label, entryPoint, targetFmt) =>
    device.createRenderPipeline({
      label,
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint, targets: [{ format: targetFmt }] },
      primitive: { topology: 'triangle-list' },
    });

  const brightHPipe = make('post_bright_h', 'fs_bright_h', sceneFormat);
  const blurVPipe = make('post_blur_v', 'fs_blur_v', sceneFormat);
  const composePipe = make('post_compose', 'fs_compose', outputFormat);

  function makeBindGroups(sceneView, bloomHView, bloomVView) {
    // With layout: 'auto', WebGPU strips unused bindings per entry point:
    //   fs_bright_h / fs_blur_v only reference bindings {0, 1, 3}
    //   fs_compose references bindings {0, 1, 2, 3}
    const mkBlur = (pipe, viewA) =>
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: viewA },
          { binding: 3, resource: sampler },
        ],
      });
    const mkCompose = (viewA, viewB) =>
      device.createBindGroup({
        layout: composePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: viewA },
          { binding: 2, resource: viewB },
          { binding: 3, resource: sampler },
        ],
      });
    return {
      brightH: mkBlur(brightHPipe, sceneView),
      blurV: mkBlur(blurVPipe, bloomHView),
      compose: mkCompose(sceneView, bloomVView),
    };
  }

  return { brightHPipe, blurVPipe, composePipe, uniformBuffer, sampler, makeBindGroups };
}
