// Linear HDR Post-Process: Smooth Separable Gaussian Glint Bloom + AgX Tone Mapping.
// Strict portable WebGPU 1.0 WGSL (zero f16, zero read_write storage textures).
//
// Entry points:
//   fs_bright_h : Threshold bright HDR glints (lum > threshold) + Horizontal Gaussian blur
//   fs_blur_v   : Vertical Gaussian blur
//   fs_compose  : Add silky bloom to linear HDR scene + AgX (SDR) or extended HDR passthrough

struct PostUniforms {
  resolution: vec2<f32>,
  exposure: f32,
  hdr_mode: u32,
  bloom_strength: f32,
  bloom_threshold: f32,
  blur_scale: f32,
  temp_shift: f32,
};

@group(0) @binding(0) var<uniform> u: PostUniforms;
@group(0) @binding(1) var tex_a: texture_2d<f32>;
@group(0) @binding(2) var tex_b: texture_2d<f32>;
@group(0) @binding(3) var lin_samp: sampler;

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
  // WebGPU texture coordinates have v=0 at the top (clip y=+1) and v=1 at the bottom (clip y=-1).
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

// 7-tap Gaussian weights (paired with quarter-res bloom buffers for ~85% less bandwidth)
const G_W0: f32 = 0.2270;
const G_W1: f32 = 0.1946;
const G_W2: f32 = 0.1216;
const G_W3: f32 = 0.0703;

fn bright_extract(c: vec3<f32>) -> vec3<f32> {
  let lum = max(c.r, max(c.g, c.b));
  let knee = smoothstep(u.bloom_threshold, u.bloom_threshold + 1.1, lum);
  // Softly compress ultra-bright spikes so bloom stays silky even at 1,500+ nits
  let scale = knee * (lum / (1.0 + 0.12 * lum)) / max(lum, 1e-4);
  return c * scale;
}

@fragment
fn fs_bright_h(in: VsOut) -> @location(0) vec4<f32> {
  let dx = vec2<f32>(u.blur_scale * 1.4 / max(u.resolution.x, 1.0), 0.0);
  var acc = bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv, 0.0).rgb) * G_W0;
  acc = acc + (bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv + dx * 1.0, 0.0).rgb)
             + bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv - dx * 1.0, 0.0).rgb)) * G_W1;
  acc = acc + (bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv + dx * 2.0, 0.0).rgb)
             + bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv - dx * 2.0, 0.0).rgb)) * G_W2;
  acc = acc + (bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv + dx * 3.0, 0.0).rgb)
             + bright_extract(textureSampleLevel(tex_a, lin_samp, in.uv - dx * 3.0, 0.0).rgb)) * G_W3;
  return vec4<f32>(acc, 1.0);
}

@fragment
fn fs_blur_v(in: VsOut) -> @location(0) vec4<f32> {
  let step_x = u.blur_scale * 1.4 / max(u.resolution.x, 1.0);
  let step_y = u.blur_scale * 1.4 / max(u.resolution.y, 1.0);
  let dy = vec2<f32>(0.0, step_y);
  // Bilinear tap-folding: combine taps 1 & 2 (w=0.1946+0.1216=0.3162, offset=1.3846) into 1 hardware linear fetch.
  let w12 = G_W1 + G_W2;
  let off12 = (G_W1 * 1.0 + G_W2 * 2.0) / w12;
  var acc = textureSampleLevel(tex_a, lin_samp, in.uv, 0.0).rgb * G_W0;
  acc = acc + (textureSampleLevel(tex_a, lin_samp, in.uv + dy * off12, 0.0).rgb
             + textureSampleLevel(tex_a, lin_samp, in.uv - dy * off12, 0.0).rgb) * w12;
  acc = acc + (textureSampleLevel(tex_a, lin_samp, in.uv + dy * 3.0, 0.0).rgb
             + textureSampleLevel(tex_a, lin_samp, in.uv - dy * 3.0, 0.0).rgb) * G_W3;
  // Subtle 4-point diagonal diffraction star-glint on ultra-bright HDR highlights (zero extra render passes).
  let d1 = vec2<f32>(step_x * 2.2, step_y * 2.2);
  let d2 = vec2<f32>(step_x * 2.2, -step_y * 2.2);
  let s1 = max(textureSampleLevel(tex_a, lin_samp, in.uv + d1, 0.0).rgb - vec3<f32>(0.45), vec3<f32>(0.0))
         + max(textureSampleLevel(tex_a, lin_samp, in.uv - d1, 0.0).rgb - vec3<f32>(0.45), vec3<f32>(0.0));
  let s2 = max(textureSampleLevel(tex_a, lin_samp, in.uv + d2, 0.0).rgb - vec3<f32>(0.45), vec3<f32>(0.0))
         + max(textureSampleLevel(tex_a, lin_samp, in.uv - d2, 0.0).rgb - vec3<f32>(0.45), vec3<f32>(0.0));
  return vec4<f32>(acc + (s1 + s2) * 0.14, 1.0);
}

fn agx_default_contrast_approx(x: vec3<f32>) -> vec3<f32> {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2
       - 40.14 * x4 * x
       + 31.96 * x4
       - 6.868 * x2 * x
       + 0.4298 * x2
       + 0.1191 * x
       - 0.00232;
}

fn agx_tonemap(color: vec3<f32>) -> vec3<f32> {
  let mat_in = mat3x3<f32>(
    vec3<f32>(0.84247906, 0.04232824, 0.04237565),
    vec3<f32>(0.07843360, 0.87846864, 0.07843360),
    vec3<f32>(0.07922375, 0.07916613, 0.87914297),
  );
  let mat_out = mat3x3<f32>(
    vec3<f32>(1.19687900, -0.05289685, -0.05297163),
    vec3<f32>(-0.09802088, 1.15190313, -0.09804345),
    vec3<f32>(-0.09902974, -0.09896118, 1.15107368),
  );
  var c = mat_in * max(color, vec3<f32>(1e-6));
  c = clamp(log2(c), vec3<f32>(-12.47393), vec3<f32>(4.026069));
  c = (c - (-12.47393)) / (4.026069 - (-12.47393));
  c = agx_default_contrast_approx(c);
  c = mat_out * c;
  return clamp(max(c, vec3<f32>(0.0)), vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment
fn fs_compose(in: VsOut) -> @location(0) vec4<f32> {
  let scene = textureSampleLevel(tex_a, lin_samp, in.uv, 0.0).rgb;
  let bloom = textureSampleLevel(tex_b, lin_samp, in.uv, 0.0).rgb;
  var hdr = (scene + bloom * u.bloom_strength) * u.exposure;
  if (abs(u.temp_shift) > 0.001) {
    let temp = clamp(u.temp_shift, -1.0, 1.0);
    let tint = select(
      mix(vec3<f32>(1.0), vec3<f32>(0.84, 0.96, 1.18), -temp),
      mix(vec3<f32>(1.0), vec3<f32>(1.18, 1.02, 0.80), temp),
      temp >= 0.0,
    );
    hdr = hdr * tint;
  }

  if (u.hdr_mode == 1u) {
    return vec4<f32>(max(hdr, vec3<f32>(0.0)), 1.0);
  }
  return vec4<f32>(agx_tonemap(hdr), 1.0);
}
