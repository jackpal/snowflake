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

export const SHADER_VERSION = '15';

export async function loadShaderModule(device, url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}v=${SHADER_VERSION}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch shader ${url}: HTTP ${res.status}`);
  }
  const code = await res.text();
  return device.createShaderModule({ label: url, code });
}

export function createHdrTarget(device, width, height) {
  const texture = device.createTexture({
    label: 'scene_hdr_rgba16f',
    size: [width, height, 1],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST,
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
  const module = device.createShaderModule({
    label: 'backdrop_blit',
    code: `
      @group(0) @binding(0) var src_tex: texture_2d<f32>;
      @group(0) @binding(1) var src_samp: sampler;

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
        return textureSampleLevel(src_tex, src_samp, in.uv, 0.0);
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
  function makeBindGroup(textureView) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: textureView },
        { binding: 1, resource: sampler },
      ],
    });
  }
  return { pipeline, sampler, makeBindGroup };
}

// Generates a soft out-of-focus neon script sign texture ("Merry" in red, "Christmas" in green).
export function createNeonBackdropPipeline(device, sceneFormat) {
  const W = 1024;
  const H = 512;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');

  // Deep nocturnal window base
  ctx.fillStyle = '#03050b';
  ctx.fillRect(0, 0, W, H);

  const font = 'italic 600 132px "Snell Roundhand", "Zapfino", "Brush Script MT", "Segoe Script", "Apple Chancery", cursive';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = font;

  // Helper to paint an out-of-focus glowing neon tube word via layered halos + hot core.
  function drawNeonWord(text, y, glowColor, midColor, coreColor, blurScale) {
    // Wide ambient wall wash (no filter dependency)
    for (const [blur, alpha] of [[78, 0.34], [46, 0.42], [26, 0.50]]) {
      ctx.save();
      ctx.shadowColor = glowColor;
      ctx.shadowBlur = blur * blurScale;
      ctx.fillStyle = midColor;
      ctx.globalAlpha = alpha;
      ctx.fillText(text, W * 0.5, y);
      ctx.restore();
    }
    // Soft out-of-focus tube body
    ctx.save();
    if ('filter' in ctx) ctx.filter = 'blur(7px)';
    ctx.fillStyle = midColor;
    ctx.globalAlpha = 0.92;
    ctx.fillText(text, W * 0.5, y);
    ctx.restore();
    // Defocused luminous core
    ctx.save();
    if ('filter' in ctx) ctx.filter = 'blur(4.5px)';
    ctx.fillStyle = coreColor;
    ctx.globalAlpha = 0.85;
    ctx.fillText(text, W * 0.5, y);
    ctx.restore();
  }

  // Cheat artistically: red neon for "Merry", emerald green neon for "Christmas".
  drawNeonWord('Merry', H * 0.34, 'rgb(255, 22, 36)', 'rgb(255, 48, 56)', 'rgb(255, 200, 205)', 1.0);
  ctx.font = 'italic 600 124px "Snell Roundhand", "Zapfino", "Brush Script MT", "Segoe Script", "Apple Chancery", cursive';
  drawNeonWord('Christmas', H * 0.67, 'rgb(18, 245, 96)', 'rgb(32, 235, 112)', 'rgb(205, 255, 220)', 1.0);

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
    size: 32,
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

      @fragment
      fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
        let aspect = u.resolution.x / max(u.resolution.y, 1.0);
        let tex_aspect = 2.0; // 1024x512
        var uv = in.uv - vec2<f32>(0.5);
        // Fit nicely on both widescreen 5K displays and portrait phones
        if (aspect >= tex_aspect) {
          uv.x = uv.x * (aspect / tex_aspect) * 1.18;
          uv.y = uv.y * 1.18;
        } else {
          uv.x = uv.x * 1.12;
          uv.y = uv.y * (tex_aspect / aspect) * 1.12;
        }
        uv = uv + vec2<f32>(0.5);

        // Soft 9-tap defocus kernel amplifies the dreamy out-of-focus bokeh feel
        let px = vec2<f32>(0.0045, 0.009);
        let s0 = textureSampleLevel(neon_tex, neon_samp, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.24;
        let s1 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>( px.x,  0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.12;
        let s2 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>(-px.x,  0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.12;
        let s3 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>( 0.0,  px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.12;
        let s4 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>( 0.0, -px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.12;
        let s5 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>( px.x,  px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.07;
        let s6 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>(-px.x,  px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.07;
        let s7 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>( px.x, -px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.07;
        let s8 = textureSampleLevel(neon_tex, neon_samp, clamp(uv + vec2<f32>(-px.x, -px.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb * 0.07;
        var sign_rgb = s0 + s1 + s2 + s3 + s4 + s5 + s6 + s7 + s8;

        // Subtle dark winter glow behind the sign + gentle neon tube warmth & bell pulse
        let r_hum = 0.96 + 0.04 * sin(u.time_phase * 2.1 + 0.4);
        let g_hum = 0.96 + 0.04 * sin(u.time_phase * 1.7 + 2.2);
        let pulse = 1.0 + u.bell_pulse * 0.25;
        let vig = 1.0 - smoothstep(0.25, 0.95, length(in.uv - vec2<f32>(0.5)) * 1.45);
        let base = vec3<f32>(0.008, 0.012, 0.024) + vec3<f32>(0.022, 0.010, 0.018) * vig;
        sign_rgb = vec3<f32>(sign_rgb.r * r_hum, sign_rgb.g * g_hum, sign_rgb.b) * (0.92 * pulse);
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
    size: 96,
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

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  return { pipeline, bindGroup, uniformBuffer };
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
