// High-Resolution 512x512 RGBA8 Physics-Grown 2.5D Extruded Pure-Ice Raytracer.
// Strict portable WebGPU 1.0 WGSL (zero f16, zero read_write storage textures).
// Channels:
//   R = Exact Euclidean signed distance (0.5 = edge, >0.5 = inside, <0.5 = outside)
//   G = 3D prism half-thickness (edge bevel + core taper + growth-age terrace rings)
//   B = Trapped internal air-cavity / thin-film interference mask
//   A = Normalized growth timestamp (0..1)

struct HiResUniforms {
  resolution: vec2<f32>,
  time_phase: f32,
  studio_mode: u32,
  ssaa_samples: u32,
  crystal_scale: f32,
  max_half_z: f32,
  depth_fade: f32,
  rot_quat: vec4<f32>,
  light_dir: vec3<f32>,
  bell_pulse: f32, // 0..1 subtle glint pulse synced to synthesized bell strikes
  offset_ndc: vec2<f32>,
  pad2: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u: HiResUniforms;
@group(0) @binding(1) var hd_tex: texture_2d<f32>;
@group(0) @binding(2) var hd_samp: sampler;
@group(0) @binding(3) var bg_tex: texture_2d<f32>;
@group(0) @binding(4) var bg_samp: sampler;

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
  out.uv = p * 0.5 + 0.5;
  return out;
}

const N_BLUE: f32 = 1.31569;
const N_GREEN: f32 = 1.31173;
const N_RED: f32 = 1.30900;
const SDF_SCALE_WORLD: f32 = 0.21875; // 2 * 28 px / 512 px * 2.0 world width

// Returns (signed_distance, cavity_mask, growth_age)
fn sample_hd(p: vec3<f32>) -> vec3<f32> {
  let hz_max = max(u.max_half_z, 0.04);
  let uv = clamp(p.xy * 0.5 + 0.5, vec2<f32>(0.0), vec2<f32>(1.0));
  let tex = textureSampleLevel(hd_tex, hd_samp, uv, 0.0);

  let d_xy = (0.5 - tex.r) * SDF_SCALE_WORLD;
  let local_h = tex.g * hz_max;
  let d_z = abs(p.z) - max(local_h, 0.008);

  // Smooth chamfered prism intersection between XY silhouette and beveled Z height
  let outside = length(max(vec2<f32>(d_xy, d_z), vec2<f32>(0.0)));
  let inside = min(max(d_xy, d_z), 0.0);
  var d = outside + inside - 0.0018;

  // Outside unit XY square safety clamp
  let bx = max(0.0, abs(p.x) - 1.0);
  let by = max(0.0, abs(p.y) - 1.0);
  if (bx > 0.0 || by > 0.0) {
    d = max(d, length(vec2<f32>(bx, by)) + 0.01);
  }
  return vec3<f32>(d, tex.b, tex.a);
}

fn calc_normal(p: vec3<f32>) -> vec3<f32> {
  let e = 0.0032;
  let k = vec2<f32>(1.0, -1.0);
  return normalize(
    k.xyy * sample_hd(p + k.xyy * e).x +
    k.yyx * sample_hd(p + k.yyx * e).x +
    k.yxy * sample_hd(p + k.yxy * e).x +
    k.xxx * sample_hd(p + k.xxx * e).x
  );
}

// 3-tap SDF ambient occlusion: darkens deep branch valleys & growth-ring crevices
// while keeping outer ridges and facet tips crisp and luminous.
fn calc_ao(p: vec3<f32>, n: vec3<f32>) -> f32 {
  var occ = 0.0;
  let d1 = sample_hd(p + n * 0.016).x;
  let d2 = sample_hd(p + n * 0.042).x;
  let d3 = sample_hd(p + n * 0.088).x;
  occ = occ + max(0.0, 0.016 - d1) * 18.0;
  occ = occ + max(0.0, 0.042 - d2) * 8.0;
  occ = occ + max(0.0, 0.088 - d3) * 3.5;
  return clamp(1.0 - occ * 0.65, 0.28, 1.0);
}

// 4-tap translucent soft self-shadow toward the primary key light.
fn calc_soft_shadow(p: vec3<f32>, l_dir: vec3<f32>) -> f32 {
  var sh = 1.0;
  let ts = array<f32, 4>(0.024, 0.064, 0.125, 0.210);
  for (var i: i32 = 0; i < 4; i = i + 1) {
    let t = ts[i];
    let sd = sample_hd(p + l_dir * t).x;
    sh = min(sh, clamp(sd / (t * 0.42), 0.34, 1.0));
  }
  return sh;
}

fn fresnel_schlick(cos_theta: f32, n1: f32, n2: f32) -> f32 {
  var r0 = (n1 - n2) / (n1 + n2);
  r0 = r0 * r0;
  let x = clamp(1.0 - cos_theta, 0.0, 1.0);
  let x2 = x * x;
  return r0 + (1.0 - r0) * x2 * x2 * x;
}

fn sinc(x: f32) -> f32 {
  let ax = abs(x);
  if (ax < 0.001) { return 1.0 - x * x / 6.0; }
  return sin(x) / x;
}

fn thin_film_rgb_aa(d_nm: f32, cos_theta: f32, d_grad_nm: f32) -> vec3<f32> {
  let ct = max(cos_theta, 0.18);
  let opd = 2.0 * d_nm * ct;
  let d_opd = 2.0 * d_grad_nm * ct;
  let inv_r = 6.2831853 / 650.0;
  let inv_g = 6.2831853 / 550.0;
  let inv_b = 6.2831853 / 450.0;
  return 0.075 * vec3<f32>(
    0.5 - 0.5 * cos(opd * inv_r) * sinc(d_opd * inv_r * 0.5),
    0.5 - 0.5 * cos(opd * inv_g) * sinc(d_opd * inv_g * 0.5),
    0.5 - 0.5 * cos(opd * inv_b) * sinc(d_opd * inv_b * 0.5),
  );
}

fn spec_lobe_aa(d: vec3<f32>, l: vec3<f32>, k: f32, edge_var: f32) -> f32 {
  let k_eff = k / (1.0 + k * edge_var);
  return pow(max(dot(d, l), 0.0), k_eff) * (k_eff + 2.0) / (k + 2.0);
}

// Evaluate the live blinking W-shaped Christmas garland illumination behind the crystal
// so each snowflake catches matching ruby, amber, gold, emerald, and cobalt reflections in sync.
fn eval_garland_ambient(screen_p: vec2<f32>, time: f32) -> vec3<f32> {
  let palette = array<vec3<f32>, 5>(
    vec3<f32>(1.55, 0.14, 0.08), // Warm Crimson Red
    vec3<f32>(1.60, 0.58, 0.06), // Warm Amber Orange
    vec3<f32>(1.52, 0.92, 0.10), // Vintage Honey Gold
    vec3<f32>(0.14, 1.05, 0.24), // Deep Emerald Green
    vec3<f32>(0.16, 0.34, 1.25), // Classic Cobalt Blue
  );
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let half_w = aspect * 0.52;
  var acc = vec3<f32>(0.0);
  for (var s: i32 = 0; s < 2; s = s + 1) {
    let fs = f32(s);
    let u_center = select(-0.46, 0.46, s == 1) * half_w;
    let u_span = half_w * 0.60;
    let bottom_y = select(-0.26, -0.24, s == 1);
    let arch = select(0.56, 0.54, s == 1);
    for (var i: i32 = 0; i < 12; i = i + 1) {
      let fi = f32(i);
      let seed = fs * 31.7 + fi;
      let h1 = fract(sin(seed * 12.9898 + 2.1) * 43758.5453);
      let h2 = fract(sin(seed * 78.233 + 5.9) * 43758.5453);
      let h4 = fract(sin(seed * 37.719 + 1.7) * 43758.5453);
      let t = (fi + 0.35 + h1 * 0.30) / 12.0;
      let gu = t * 2.0 - 1.0;
      let px = u_center + gu * u_span;
      let py = bottom_y + arch * (gu * gu) + (h2 * 2.0 - 1.0) * 0.016;
      let rate = 0.48 + h4 * 1.10;
      let wave = 0.5 + 0.5 * sin(time * rate + seed * 2.39996);
      let blink = smoothstep(0.28, 0.54, wave);
      let dist = length(screen_p - vec2<f32>(px, py));
      let falloff = exp(-dist * 2.8);
      acc = acc + palette[(s * 2 + i) % 5] * (falloff * blink * 0.065);
    }
  }
  return acc;
}

fn eval_environment(dir: vec3<f32>, studio: u32, edge_var: f32) -> vec3<f32> {
  let d = normalize(dir);
  let l_key = normalize(u.light_dir);
  let l_rim = normalize(vec3<f32>(-0.75, 0.52, -0.4));
  let l_back = normalize(vec3<f32>(0.25, -0.45, -0.85));

  if (studio == 1u) {
    let sapphire = vec3<f32>(0.55, 1.95, 5.80) * spec_lobe_aa(d, l_rim, 4.5, edge_var);
    let rose_gold = vec3<f32>(6.20, 2.25, 1.15) * spec_lobe_aa(d, l_key, 4.5, edge_var);
    let crisp_edge = vec3<f32>(7.50, 7.90, 8.60) * spec_lobe_aa(d, normalize(vec3<f32>(0.0, 1.0, -0.35)), 20.0, edge_var) * 1.45;
    let ring = smoothstep(0.15, 0.55, abs(d.z)) * smoothstep(0.95, 0.4, abs(d.z)) * vec3<f32>(0.28, 0.52, 0.95);
    return sapphire + rose_gold + crisp_edge + ring;
  }

  if (studio == 2u) {
    let forward = smoothstep(0.35, 0.98, -d.z);
    let oblique = smoothstep(0.0, 0.7, abs(d.z)) * 0.25;
    let glint = spec_lobe_aa(d, l_key, 30.0, edge_var) * 3.5;
    return vec3<f32>(0.92, 0.95, 1.00) * (forward * 1.15 + oblique) + vec3<f32>(glint);
  }

  if (studio == 3u) {
    // Dramatic full-spectrum key light + cool icy rim over deep pine shadows and garland glints.
    let pulse = 1.0 + u.bell_pulse * 0.42;
    let sample_p = u.offset_ndc * 0.5 + d.xy * 0.35;
    let garland_col = eval_garland_ambient(sample_p, u.time_phase) * pulse;
    let crisp_key = vec3<f32>(12.5, 11.8, 10.8) * spec_lobe_aa(d, l_key, 32.0, edge_var) * pulse;
    let key_halo = vec3<f32>(2.2, 2.0, 1.85) * spec_lobe_aa(d, l_key, 5.2, edge_var) * 0.42;
    let cool_rim = vec3<f32>(2.4, 4.4, 7.6) * spec_lobe_aa(d, l_rim, 16.0, edge_var) * 1.10;
    let back_glint = vec3<f32>(1.6, 2.2, 3.4) * spec_lobe_aa(d, l_back, 8.0, edge_var) * 0.50;
    let colored_glint = garland_col * (0.42 + 1.05 * spec_lobe_aa(d, normalize(vec3<f32>(d.x, d.y, -0.5)), 4.5, edge_var));
    let ruby_rim = vec3<f32>(2.6, 0.38, 0.30) * spec_lobe_aa(d, normalize(vec3<f32>(0.72, -0.38, -0.55)), 12.0, edge_var) * 0.55;
    let pine_amb = vec3<f32>(0.015, 0.028, 0.022);
    return pine_amb + crisp_key + key_halo + cool_rim + back_glint + colored_glint + ruby_rim;
  }

  if (studio == 4u) {
    // Gemini Neon: crisp white key + glowing red ("Merry") top rim & emerald green ("Christmas") lower rim.
    let pulse = 1.0 + u.bell_pulse * 0.45;
    let crisp_key = vec3<f32>(12.0, 11.6, 11.2) * spec_lobe_aa(d, l_key, 32.0, edge_var) * pulse;
    let neon_red = vec3<f32>(6.5, 0.45, 0.55) * spec_lobe_aa(d, normalize(vec3<f32>(-0.35, 0.80, -0.35)), 6.5, edge_var) * pulse;
    let neon_green = vec3<f32>(0.42, 6.2, 1.85) * spec_lobe_aa(d, normalize(vec3<f32>(0.35, -0.78, -0.35)), 6.5, edge_var) * pulse;
    let cool_edge = vec3<f32>(1.8, 2.8, 4.8) * spec_lobe_aa(d, l_rim, 16.0, edge_var) * 0.70;
    let amb = vec3<f32>(0.014, 0.018, 0.024);
    return amb + crisp_key + neon_red + neon_green + cool_edge;
  }

  let sky_t = smoothstep(-0.25, 0.85, d.y);
  let sky = mix(vec3<f32>(0.05, 0.09, 0.20), vec3<f32>(0.58, 0.98, 1.85), sky_t);
  let key_spec = vec3<f32>(14.0, 10.2, 6.4) * spec_lobe_aa(d, l_key, 26.0, edge_var);
  let key_halo = vec3<f32>(2.4, 1.55, 0.88) * spec_lobe_aa(d, l_key, 4.2, edge_var) * 0.50;
  let rim_spec = vec3<f32>(2.8, 4.0, 6.4) * spec_lobe_aa(d, l_rim, 14.0, edge_var) * 1.15;
  let back_glint = vec3<f32>(1.8, 2.5, 3.8) * spec_lobe_aa(d, l_back, 6.0, edge_var) * 0.55;
  return sky * 0.85 + key_spec + key_halo + rim_spec + back_glint;
}

// Samples the live rendered HDR backdrop with Snell-deflected RGB dispersion.
// screen_uv uses WebGPU render-target convention (y = 0 at top).
fn sample_refracted_backdrop(
  screen_uv: vec2<f32>,
  aspect: f32,
  orig_dir: vec3<f32>,
  exit_dir: vec3<f32>,
  q_inv: vec4<f32>,
) -> vec4<f32> {
  let d0 = rotate_by_quat(orig_dir, q_inv);
  let d1 = rotate_by_quat(exit_dir, q_inv);
  let p0 = d0.xy / max(-d0.z, 0.28);
  let p1 = d1.xy / max(-d1.z, 0.28);
  var delta = p1 - p0;
  let mag = length(delta);
  if (mag > 0.65) {
    delta = delta * (0.65 / mag);
  }
  let shift = vec2<f32>(delta.x / max(aspect, 0.5), -delta.y) * 0.19;
  let uv_r = clamp(screen_uv + shift * 0.84, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_g = clamp(screen_uv + shift * 1.00, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv_b = clamp(screen_uv + shift * 1.18, vec2<f32>(0.0), vec2<f32>(1.0));
  let br = textureSampleLevel(bg_tex, bg_samp, uv_r, 0.0).r;
  let bg = textureSampleLevel(bg_tex, bg_samp, uv_g, 0.0).g;
  let bb = textureSampleLevel(bg_tex, bg_samp, uv_b, 0.0).b;
  let bend = clamp(mag * 2.2, 0.0, 1.0);
  return vec4<f32>(br, bg, bb, bend);
}

fn trace_hd_ray(
  ro: vec3<f32>,
  rd: vec3<f32>,
  screen_uv: vec2<f32>,
  aspect: f32,
  q_inv: vec4<f32>,
) -> vec4<f32> {
  // Exact thin-slab clip (|z| <= max_half_z + 0.015) + unit sphere clip
  let b_sph = dot(ro, rd);
  let c_sph = dot(ro, ro) - 1.32 * 1.32;
  let disc = b_sph * b_sph - c_sph;
  if (disc < 0.0) { return vec4<f32>(0.0); }
  let sq = sqrt(disc);
  var t_enter = max(0.0, -b_sph - sq - 0.01);
  var t_exit = -b_sph + sq + 0.02;

  let hz = max(u.max_half_z, 0.04) + 0.015;
  if (abs(rd.z) > 1e-4) {
    let inv_z = 1.0 / rd.z;
    let tz0 = (-hz - ro.z) * inv_z;
    let tz1 = (hz - ro.z) * inv_z;
    t_enter = max(t_enter, min(tz0, tz1) - 0.005);
    t_exit = min(t_exit, max(tz0, tz1) + 0.005);
  } else if (abs(ro.z) > hz) {
    return vec4<f32>(0.0);
  }
  if (t_enter > t_exit) { return vec4<f32>(0.0); }

  var p = ro + rd * t_enter;
  var dir = rd;
  var inside = false;
  var hit_any = false;
  var throughput = vec3<f32>(1.0);
  var accum = vec3<f32>(0.0);
  var tir_hits = 0.0;
  var max_slope = 0.0;

  var refract_bend = 0.0;
  var bg_sampled = false;

  for (var bounce: i32 = 0; bounce < 4; bounce = bounce + 1) {
    var t = 0.0;
    var hit = false;
    var cav_mask = 0.0;
    var age_v = 0.0;
    let max_steps = select(72, 40, bounce > 0);
    for (var i: i32 = 0; i < max_steps; i = i + 1) {
      let cur = p + dir * t;
      let res = sample_hd(cur);
      let sdist = select(res.x, -res.x, inside);
      if (abs(sdist) < 0.0018) {
        p = cur - dir * (sdist * 0.5);
        cav_mask = res.y;
        age_v = res.z;
        hit = true;
        break;
      }
      t = t + max(sdist * 0.65, 0.0028);
      if (t > 2.6 || (i > 4 && length(cur.xy) > 1.08)) {
        break;
      }
    }

    if (!hit) {
      if (hit_any) {
        let env_exit = eval_environment(dir, u.studio_mode, 0.04);
        let rbg = sample_refracted_backdrop(screen_uv, aspect, rd, dir, q_inv);
        bg_sampled = true;
        refract_bend = rbg.a;
        if (u.studio_mode == 2u) {
          let bg_lum = dot(rbg.rgb, vec3<f32>(0.299, 0.587, 0.114));
          accum = accum + throughput * (vec3<f32>(bg_lum) * 0.72 + env_exit * 0.28);
        } else {
          accum = accum + throughput * (rbg.rgb * 0.92 + env_exit * 0.14);
        }
      }
      break;
    }

    hit_any = true;
    var n = calc_normal(p);
    if (inside) { n = -n; }

    let cos_i = clamp(dot(-dir, n), 0.0, 1.0);
    max_slope = max(max_slope, 1.0 - cos_i);
    let edge_var = 0.025 + 0.16 * pow(1.0 - cos_i, 2.0) + f32(bounce) * 0.03;

    let n1 = select(1.0, N_GREEN, inside);
    let n2 = select(N_GREEN, 1.0, inside);
    let eta = n1 / n2;
    let f_refl = fresnel_schlick(cos_i, n1, n2);
    let r_dir = reflect(dir, n);

    // Sinc-damped thin-film interference along internal growth-ring seams & cavities
    if (cav_mask > 0.08 && u.studio_mode != 2u) {
      let gap_nm = 220.0 + age_v * 480.0;
      let d_grad_nm = 85.0 + (1.0 - cos_i) * 380.0;
      accum = accum + throughput * thin_film_rgb_aa(gap_nm, cos_i, d_grad_nm) * cav_mask * 2.1;
    }

    let refl_env = eval_environment(r_dir, u.studio_mode, edge_var);
    var shade_mul = vec3<f32>(1.0);
    if (bounce == 0 && !inside) {
      let ao = calc_ao(p, n);
      let sh = calc_soft_shadow(p + n * 0.006, normalize(u.light_dir));
      // Cool sapphire shading in deep crevices, full warm-white contrast on sunlit outer ridges
      let crevice_tint = mix(vec3<f32>(0.44, 0.56, 0.80), vec3<f32>(1.0), ao);
      let shadow_tint = mix(0.50, 1.0, sh);
      shade_mul = crevice_tint * shadow_tint;
      // Gently attenuate transmitted light inside shadowed/occluded valleys for sculptural 3D depth
      throughput = throughput * mix(vec3<f32>(0.62, 0.74, 0.92), vec3<f32>(1.0), ao) * mix(0.72, 1.0, sh);
    }
    accum = accum + throughput * refl_env * (f_refl * select(1.25, 0.85, inside)) * shade_mul;

    let sin2_t = eta * eta * max(0.0, 1.0 - cos_i * cos_i);
    let tir_blend = smoothstep(0.955, 1.005, sin2_t);
    let t_dir = refract(dir, n, eta);
    if (tir_blend > 0.99 || dot(t_dir, t_dir) < 0.0001) {
      tir_hits = tir_hits + 1.0;
      dir = normalize(r_dir);
      p = p + n * 0.004;
      throughput = throughput * 0.96;
    } else {
      if (bounce == 0 && (1.0 - cos_i) > 0.28 && u.studio_mode != 2u) {
        let tr = refract(dir, n, 1.0 / N_RED);
        let tb = refract(dir, n, 1.0 / N_BLUE);
        let er = eval_environment(normalize(tr), u.studio_mode, edge_var + 0.04).r;
        let eb = eval_environment(normalize(tb), u.studio_mode, edge_var + 0.04).b;
        accum = accum + throughput * vec3<f32>(er * 0.20, 0.0, eb * 0.26) * (1.0 - f_refl);
      }
      if (tir_blend > 0.02) {
        accum = accum + throughput * refl_env * (tir_blend * 0.55);
        tir_hits = tir_hits + tir_blend;
      }
      dir = normalize(t_dir);
      inside = !inside;
      p = p - n * 0.004;
      throughput = throughput * ((1.0 - f_refl) * (1.0 - tir_blend * 0.45) * 0.985);
    }
  }

  if (!hit_any) { return vec4<f32>(0.0); }
  if (!bg_sampled && dot(throughput, vec3<f32>(0.33)) > 0.02) {
    let rbg = sample_refracted_backdrop(screen_uv, aspect, rd, dir, q_inv);
    refract_bend = max(refract_bend, rbg.a);
    accum = accum + throughput * rbg.rgb * select(0.75, 0.55, u.studio_mode == 2u);
  }
  if (u.studio_mode == 2u) {
    let edge = clamp(tir_hits * 0.55 + pow(max_slope, 1.5) * 0.95, 0.0, 1.0);
    let lum = dot(accum, vec3<f32>(0.33, 0.34, 0.33));
    let out_val = mix(lum * 0.42, 1.18, edge * 0.85);
    return vec4<f32>(vec3<f32>(out_val), clamp(0.28 + edge * 0.72 + refract_bend * 0.25, 0.0, 1.0));
  }
  let lum = max(accum.r, max(accum.g, accum.b));
  // Higher alpha where light bends lets refracted bokeh cleanly replace the undistorted backdrop.
  let alpha = clamp(0.22 + refract_bend * 0.58 + tir_hits * 0.32 + pow(max_slope, 1.7) * 0.45 + lum * 0.24, 0.0, 1.0);
  return vec4<f32>(accum, alpha);
}

fn rotate_by_quat(v: vec3<f32>, q: vec4<f32>) -> vec3<f32> {
  let uq = q.xyz;
  let t = 2.0 * cross(uq, v);
  return v + q.w * t + cross(uq, t);
}

fn shade_sample(uv: vec2<f32>, aspect: f32) -> vec4<f32> {
  let ndc = vec2<f32>((uv.x * 2.0 - 1.0) * aspect, (uv.y * 2.0 - 1.0)) - u.offset_ndc;
  let cam_pos = vec3<f32>(0.0, 0.0, 2.35 / max(u.crystal_scale, 0.12));
  let ray_dir = normalize(vec3<f32>(ndc * 0.62, -1.0));
  let q = normalize(u.rot_quat);
  let q_inv = vec4<f32>(-q.xyz, q.w);
  let screen_uv = vec2<f32>(uv.x, 1.0 - uv.y);
  let res = trace_hd_ray(rotate_by_quat(cam_pos, q), rotate_by_quat(ray_dir, q), screen_uv, aspect, q_inv);
  let df = select(clamp(u.depth_fade, 0.0, 1.0), 1.0, u.depth_fade <= 0.001);
  return vec4<f32>(res.rgb * mix(0.62, 1.0, df), res.a * df);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let px = vec2<f32>(1.0) / max(u.resolution, vec2<f32>(1.0));
  var sum = vec4<f32>(0.0);
  if (u.ssaa_samples >= 4u) {
    let s0 = shade_sample(in.uv + vec2<f32>( 0.125,  0.375) * px, aspect);
    if (s0.a <= 0.001) {
      sum = s0;
    } else {
      sum = (s0
          + shade_sample(in.uv + vec2<f32>( 0.375, -0.125) * px, aspect)
          + shade_sample(in.uv + vec2<f32>(-0.125, -0.375) * px, aspect)
          + shade_sample(in.uv + vec2<f32>(-0.375,  0.125) * px, aspect)) * 0.25;
    }
  } else {
    sum = shade_sample(in.uv, aspect);
  }
  return vec4<f32>(max(sum.rgb, vec3<f32>(0.0)), sum.a);
}
