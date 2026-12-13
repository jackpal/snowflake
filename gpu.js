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

export const SHADER_VERSION = '13';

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
