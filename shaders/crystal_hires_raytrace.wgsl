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
  material_mode: u32, // 0=Pure Ice, 1=Silver Metal, 2=Matte Snow
  sdf_scale: f32,     // world-space SDF range (0.21875 for 512 atlas, 28/gridSize for Reiter)
  tint: vec4<f32>,    // RGB gel + alpha strength (0 = untinted)
};

fn apply_flake_tint(col: vec3<f32>, tint: vec4<f32>) -> vec3<f32> {
  if (tint.a <= 0.001) { return col; }
  // Preserve pure-white HDR specular sparkle cores while gelling midtones and edges.
  let peak = max(col.r, max(col.g, col.b));
  let spec_keep = smoothstep(1.35, 3.2, peak);
  let gel = mix(vec3<f32>(1.0), tint.rgb, clamp(tint.a, 0.0, 1.0) * (1.0 - spec_keep * 0.72));
  return col * gel;
}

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
  let hz_max = max(u.max_half_z, 0.008);
  let sdf_s = select(u.sdf_scale, SDF_SCALE_WORLD, u.sdf_scale <= 0.001);
  let uv = clamp(p.xy * 0.5 + 0.5, vec2<f32>(0.0), vec2<f32>(1.0));
  let tex = textureSampleLevel(hd_tex, hd_samp, uv, 0.0);

  let d_xy = (0.5 - tex.r) * sdf_s;
  let local_h = tex.g * hz_max;
  let d_z = abs(p.z) - max(local_h, 0.0022);

  // Smooth chamfered prism intersection between XY silhouette and beveled Z height
  let outside = length(max(vec2<f32>(d_xy, d_z), vec2<f32>(0.0)));
  let inside = min(max(d_xy, d_z), 0.0);
  var d = outside + inside - min(0.0014, (sdf_s / 14.0) * 0.18);

  // Outside unit XY square safety clamp
  let bx = max(0.0, abs(p.x) - 0.995);
  let by = max(0.0, abs(p.y) - 0.995);
  if (bx > 0.0 || by > 0.0) {
    d = max(d, length(vec2<f32>(bx, by)) + max(0.02, sdf_s * 0.5));
  }
  return vec3<f32>(d, tex.b, tex.a);
}

fn calc_normal_eps(p: vec3<f32>, e: f32) -> vec3<f32> {
  let k = vec2<f32>(1.0, -1.0);
  let g =
    k.xyy * sample_hd(p + k.xyy * e).x +
    k.yyx * sample_hd(p + k.yyx * e).x +
    k.yxy * sample_hd(p + k.yxy * e).x +
    k.xxx * sample_hd(p + k.xxx * e).x;
  let l = length(g);
  return select(vec3<f32>(0.0, 0.0, 1.0), g / l, l > 1e-6);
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

// Deterministic object-space micro-facet glint ("diamond dust" sparkle anchored to crystal p).
fn snow_sparkle(p: vec3<f32>, n: vec3<f32>, view_dir: vec3<f32>, light_dir: vec3<f32>, density: f32) -> f32 {
  let cell = floor(p * density);
  let h1 = fract(sin(dot(cell, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453);
  let h2 = fract(sin(dot(cell, vec3<f32>(269.5, 183.3, 246.1))) * 43758.5453);
  let h3 = fract(sin(dot(cell, vec3<f32>(113.5, 271.9, 124.6))) * 43758.5453);
  // Perturb local facet normal slightly per crystal grain so glints flash as the flake rotates.
  let jitter_n = normalize(n + (vec3<f32>(h1, h2, h3) * 2.0 - 1.0) * 0.42);
  let half_v = normalize(light_dir + view_dir);
  let ndh = max(dot(jitter_n, half_v), 0.0);
  return pow(ndh, 96.0) * step(0.62, h3);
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

// Samples the live half-res rendered garland bokeh texture in place of re-evaluating 24 bulbs per bounce.
fn sample_garland_bg(d: vec3<f32>) -> vec3<f32> {
  let uv = clamp(vec2<f32>(0.5 + u.offset_ndc.x * 0.25 + d.x * 0.22, 0.5 - u.offset_ndc.y * 0.25 - d.y * 0.22), vec2<f32>(0.0), vec2<f32>(1.0));
  return textureSampleLevel(bg_tex, bg_samp, uv, 0.0).rgb * 1.35;
}

fn eval_environment(dir: vec3<f32>, studio: u32, edge_var: f32) -> vec3<f32> {
  let d = normalize(dir);
  let l_key = u.light_dir; // pre-normalized on CPU
  let l_rim = vec3<f32>(-0.75188, 0.52130, -0.40100);
  let l_back = vec3<f32>(0.25126, -0.45227, -0.85428);

  if (studio == 1u) {
    let sapphire = vec3<f32>(0.55, 1.95, 5.80) * spec_lobe_aa(d, l_rim, 4.5, edge_var);
    let rose_gold = vec3<f32>(6.20, 2.25, 1.15) * spec_lobe_aa(d, l_key, 4.5, edge_var);
    let crisp_edge = vec3<f32>(7.50, 7.90, 8.60) * spec_lobe_aa(d, vec3<f32>(0.0, 0.94386, -0.33035), 20.0, edge_var) * 1.45;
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
    // Dramatic full-spectrum key light + cool icy rim over deep pine shadows and sampled garland glints.
    let pulse = 1.0 + u.bell_pulse * 0.42;
    let garland_col = sample_garland_bg(d) * pulse;
    let crisp_key = vec3<f32>(12.5, 11.8, 10.8) * spec_lobe_aa(d, l_key, 32.0, edge_var) * pulse;
    let key_halo = vec3<f32>(2.2, 2.0, 1.85) * spec_lobe_aa(d, l_key, 5.2, edge_var) * 0.42;
    let cool_rim = vec3<f32>(2.4, 4.4, 7.6) * spec_lobe_aa(d, l_rim, 16.0, edge_var) * 1.10;
    let back_glint = vec3<f32>(1.6, 2.2, 3.4) * spec_lobe_aa(d, l_back, 8.0, edge_var) * 0.50;
    let colored_glint = garland_col * (0.42 + 1.05 * spec_lobe_aa(d, normalize(vec3<f32>(d.x, d.y, -0.5)), 4.5, edge_var));
    let ruby_rim = vec3<f32>(2.6, 0.38, 0.30) * spec_lobe_aa(d, vec3<f32>(0.73276, -0.38673, -0.55975), 12.0, edge_var) * 0.55;
    let pine_amb = vec3<f32>(0.015, 0.028, 0.022);
    return pine_amb + crisp_key + key_halo + cool_rim + back_glint + colored_glint + ruby_rim;
  }

  if (studio == 4u) {
    // Gemini Neon: crisp white key + glowing red ("Merry") top rim & emerald green ("Christmas") lower rim.
    let pulse = 1.0 + u.bell_pulse * 0.45;
    let crisp_key = vec3<f32>(12.0, 11.6, 11.2) * spec_lobe_aa(d, l_key, 32.0, edge_var) * pulse;
    let neon_red = vec3<f32>(6.5, 0.45, 0.55) * spec_lobe_aa(d, vec3<f32>(-0.37198, 0.85024, -0.37198), 6.5, edge_var) * pulse;
    let neon_green = vec3<f32>(0.42, 6.2, 1.85) * spec_lobe_aa(d, vec3<f32>(0.37878, -0.84414, -0.37878), 6.5, edge_var) * pulse;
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
  let sdf_s = select(u.sdf_scale, SDF_SCALE_WORLD, u.sdf_scale <= 0.001);
  let texel = sdf_s / 14.0;
  let cam_d = 2.35 / max(u.crystal_scale, 0.12);
  let px_obj = (2.0 * 0.62 * cam_d) / max(u.resolution.y, 1.0);
  let hz = max(u.max_half_z, 0.008) + 0.004 + px_obj;
  let r_bound_sq = 1.04 + hz * hz;
  let b_sph = dot(ro, rd);
  let c_sph = dot(ro, ro) - r_bound_sq;
  let disc = b_sph * b_sph - c_sph;
  if (disc < 0.0) { return vec4<f32>(0.0); }
  let sq = sqrt(disc);
  var t_enter = max(0.0, -b_sph - sq - 0.01);
  var t_exit = -b_sph + sq + 0.02;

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

  // 1-tap midplane SDF empty-space rejection using the active sdf_scale (with grazing margin).
  let slab_span = max(0.02, t_exit - t_enter);
  let p_mid = ro + rd * (0.5 * (t_enter + t_exit));
  if (abs(p_mid.x) < 0.995 && abs(p_mid.y) < 0.995) {
    let uv_mid = p_mid.xy * 0.5 + 0.5;
    let d_mid_xy = (0.5 - textureSampleLevel(hd_tex, hd_samp, uv_mid, 0.0).r) * sdf_s;
    if (d_mid_xy > 0.5 * length(rd.xy) * slab_span + 0.008 + px_obj * 1.25) {
      return vec4<f32>(0.0);
    }
  }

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

  let is_hero = u.depth_fade <= 0.001 || u.depth_fade >= 0.99;
  let max_bounces = select(2, 3, is_hero);
  var edge_cov = 1.0;
  let hit_eps = max(0.0005, texel * 0.28);
  let min_step = max(0.0008, texel * 0.42);
  let primary_steps = select(56, 112, slab_span > 0.14);
  for (var bounce: i32 = 0; bounce < max_bounces; bounce = bounce + 1) {
    var t = 0.0;
    var hit = false;
    var cav_mask = 0.0;
    var age_v = 0.0;
    var min_d = 1e6;
    var best_p = p;
    var best_cav = 0.0;
    var best_age = 0.0;
    let max_steps = select(primary_steps, 24, bounce > 0);
    for (var i: i32 = 0; i < max_steps; i = i + 1) {
      let cur = p + dir * t;
      let res = sample_hd(cur);
      let sdist = select(res.x, -res.x, inside);
      if (bounce == 0 && sdist < min_d && abs(cur.x) < 0.99 && abs(cur.y) < 0.99) {
        min_d = sdist;
        best_p = cur;
        best_cav = res.y;
        best_age = res.z;
      }
      if (abs(sdist) < hit_eps) {
        p = cur - dir * (sdist * 0.5);
        cav_mask = res.y;
        age_v = res.z;
        hit = true;
        break;
      }
      t = t + max(sdist * 0.70, min_step);
      if (bounce == 0 && t > slab_span) {
        break;
      }
      if (bounce > 0 && abs(cur.z) > hz + 0.01 && cur.z * dir.z > 0.0) {
        break;
      }
      if (t > 2.6 || (i > 4 && dot(cur.xy, cur.xy) > 1.1664)) {
        break;
      }
    }

    if (!hit && bounce == 0) {
      let cone_r = px_obj * 0.95;
      if (min_d < cone_r) {
        p = best_p;
        cav_mask = best_cav;
        age_v = best_age;
        hit = true;
        edge_cov = smoothstep(cone_r, -cone_r * 0.25, min_d);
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
    let n_eps = max(0.0016, max(texel * 1.15, px_obj * 0.75));
    var n = calc_normal_eps(p, n_eps);
    let n_coarse = calc_normal_eps(p, n_eps * 2.5);
    let n_var = clamp(length(n - n_coarse) * 0.85, 0.0, 0.70);
    if (inside) { n = -n; }

    let cos_i = clamp(dot(-dir, n), 0.0, 1.0);
    max_slope = max(max_slope, 1.0 - cos_i);
    let edge_var = 0.065 + 0.22 * pow(1.0 - cos_i, 2.0) + f32(bounce) * 0.05 + n_var * 0.50;
    let r_dir = reflect(dir, n);

    // Material Mode 1: Opaque Silvery Metal (bright cloudless blue sky ambient + warm yellow sunlight highlights)
    if (u.material_mode == 1u) {
      var ao = 1.0;
      var sh = 1.0;
      if (is_hero) {
        ao = calc_ao(p, n);
        sh = calc_soft_shadow(p + n * 0.006, u.light_dir);
      } else {
        ao = clamp(1.0 - max(0.0, 0.028 - sample_hd(p + n * 0.028).x) * 14.0, 0.42, 1.0);
      }
      let pulse = 1.0 + u.bell_pulse * 0.45;
      let env_sharp = eval_environment(r_dir, u.studio_mode, edge_var * 0.65);
      let sky_blue = mix(vec3<f32>(0.24, 0.54, 1.18), vec3<f32>(0.58, 0.88, 1.55), r_dir.y * 0.5 + 0.5);
      let sun_sharp = vec3<f32>(7.2, 5.8, 1.8) * spec_lobe_aa(r_dir, u.light_dir, 42.0, edge_var * 0.55) * pulse;
      let sun_satin = vec3<f32>(2.4, 1.9, 0.55) * spec_lobe_aa(r_dir, u.light_dir, 7.5, edge_var + 0.14);
      let f0 = vec3<f32>(0.90, 0.94, 0.99);
      let x = clamp(1.0 - cos_i, 0.0, 1.0);
      let x5 = x * x * x * x * x;
      let fresnel = f0 + (vec3<f32>(1.0) - f0) * x5;
      let rim = pow(1.0 - cos_i, 2.8) * vec3<f32>(0.75, 1.15, 1.85) * ao;
      let spk = snow_sparkle(p, n, -dir, u.light_dir, 46.0) * vec3<f32>(7.5, 6.2, 2.2) * sh * pulse;
      let col = (fresnel * (sky_blue * 0.95 + env_sharp * 0.25 + (sun_sharp + sun_satin) * mix(0.32, 1.0, sh))) * mix(0.42, 1.0, ao) + rim * 0.45 + spk;
      return vec4<f32>(col, edge_cov);
    }

    // Material Mode 2: Opaque Matte White Powdered Snow in Bright Cloudless Sunlight (crisp sunlit ridges + deep blue sky shadows)
    if (u.material_mode == 2u) {
      var ao = 1.0;
      var sh = 1.0;
      if (is_hero) {
        ao = calc_ao(p, n);
        sh = calc_soft_shadow(p + n * 0.006, u.light_dir);
      } else {
        ao = clamp(1.0 - max(0.0, 0.028 - sample_hd(p + n * 0.028).x) * 14.0, 0.35, 1.0);
      }
      let ndl_raw = dot(n, u.light_dir);
      let key_diff = clamp((ndl_raw + 0.06) / 1.06, 0.0, 1.0);
      let ao_c = pow(clamp(ao, 0.0, 1.0), 1.45);
      let sun_col = vec3<f32>(0.76, 0.72, 0.62);
      // Deep cloudless winter-sky blue ambient light in shadowed valleys and undersides (stays well below bloom threshold).
      let sky_gi = mix(vec3<f32>(0.06, 0.17, 0.44), vec3<f32>(0.14, 0.30, 0.62), n.y * 0.5 + 0.5);
      let sss_rim = pow(1.0 - cos_i, 2.8) * (0.25 + 0.55 * max(0.0, dot(-dir, -u.light_dir) * 0.5 + 0.5)) * vec3<f32>(0.42, 0.52, 0.72);
      let pulse = 1.0 + u.bell_pulse * 0.35;
      let spk = snow_sparkle(p, n, -dir, u.light_dir, 60.0) * vec3<f32>(3.4, 3.2, 2.8) * (0.15 + 0.85 * sh) * pulse;
      let albedo = vec3<f32>(0.96, 0.98, 1.00);
      let direct = albedo * sun_col * key_diff * mix(0.06, 1.0, sh) * mix(0.24, 1.0, ao_c);
      let indirect = albedo * sky_gi * mix(0.32, 1.0, ao_c);
      return vec4<f32>(direct + indirect + sss_rim * 0.22 + spk, edge_cov);
    }

    let n1 = select(1.0, N_GREEN, inside);
    let n2 = select(N_GREEN, 1.0, inside);
    let eta = n1 / n2;
    let f_refl = fresnel_schlick(cos_i, n1, n2);

    // Sinc-damped thin-film interference along internal growth-ring seams & cavities
    if (cav_mask > 0.08 && u.studio_mode != 2u) {
      let gap_nm = 220.0 + age_v * 480.0;
      let d_grad_nm = 140.0 + (1.0 - cos_i) * 420.0;
      accum = accum + throughput * thin_film_rgb_aa(gap_nm, cos_i, d_grad_nm) * cav_mask * 1.9;
    }

    let refl_env = eval_environment(r_dir, u.studio_mode, edge_var);
    var shade_mul = vec3<f32>(1.0);
    if (bounce == 0 && !inside && is_hero) {
      let ao = calc_ao(p, n);
      let sh = calc_soft_shadow(p + n * 0.006, u.light_dir);
      // Cool sapphire shading in deep crevices, full warm-white contrast on sunlit outer ridges
      let crevice_tint = mix(vec3<f32>(0.44, 0.56, 0.80), vec3<f32>(1.0), ao);
      let shadow_tint = mix(0.50, 1.0, sh);
      shade_mul = crevice_tint * shadow_tint;
      // Gently attenuate transmitted light inside shadowed/occluded valleys for sculptural 3D depth
      throughput = throughput * mix(vec3<f32>(0.62, 0.74, 0.92), vec3<f32>(1.0), ao) * mix(0.72, 1.0, sh);
      // Subtle diamond-facet sparkle on sunlit pure ice edges for extra jewel-like bling.
      let ice_spk = snow_sparkle(p, n, -dir, u.light_dir, 42.0) * vec3<f32>(4.2, 4.6, 5.4) * sh * (1.0 + u.bell_pulse * 0.55);
      accum = accum + throughput * ice_spk;
    }
    accum = accum + throughput * refl_env * (f_refl * select(1.38, 0.90, inside)) * shade_mul;

    let sin2_t = eta * eta * max(0.0, 1.0 - cos_i * cos_i);
    let tir_blend = smoothstep(0.955, 1.005, sin2_t);
    let t_dir = refract(dir, n, eta);
    if (tir_blend > 0.99 || dot(t_dir, t_dir) < 0.0001) {
      tir_hits = tir_hits + 1.0;
      dir = normalize(r_dir);
      p = p + n * 0.004;
      throughput = throughput * 0.96;
    } else {
      if (bounce == 0 && is_hero && (1.0 - cos_i) > 0.28 && u.studio_mode != 2u) {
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
    return vec4<f32>(vec3<f32>(out_val), clamp(0.28 + edge * 0.72 + refract_bend * 0.25, 0.0, 1.0) * edge_cov);
  }
  let lum = max(accum.r, max(accum.g, accum.b));
  // Richer presence on pure ice so snowflakes stand out boldly over glowing backdrops.
  let alpha = clamp(0.32 + refract_bend * 0.58 + tir_hits * 0.34 + pow(max_slope, 1.5) * 0.48 + lum * 0.28, 0.0, 1.0) * edge_cov;
  return vec4<f32>(accum, alpha);
}

fn rotate_by_quat(v: vec3<f32>, q: vec4<f32>) -> vec3<f32> {
  let uq = q.xyz;
  let t = 2.0 * cross(uq, v);
  return v + q.w * t + cross(uq, t);
}

fn shade_sample(uv: vec2<f32>, aspect: f32, ro: vec3<f32>, q: vec4<f32>, q_inv: vec4<f32>) -> vec4<f32> {
  let ndc = vec2<f32>((uv.x * 2.0 - 1.0) * aspect, (uv.y * 2.0 - 1.0)) - u.offset_ndc;
  let ray_dir = normalize(vec3<f32>(ndc * 0.62, -1.0));
  let screen_uv = vec2<f32>(uv.x, 1.0 - uv.y);
  let res = trace_hd_ray(ro, rotate_by_quat(ray_dir, q), screen_uv, aspect, q_inv);
  let df = select(clamp(u.depth_fade, 0.0, 1.0), 1.0, u.depth_fade <= 0.001);
  let fade_gate = select(1.0, smoothstep(0.0, 0.14, df), u.depth_fade > 0.001);
  let focus_dim = smoothstep(0.0, 0.48, df);
  let out_a = select(res.a * df, res.a * mix(0.22, 1.0, focus_dim) * fade_gate, u.material_mode != 0u);
  let rgb_mul = select(mix(0.25, 1.0, df), mix(0.28, mix(0.78, 1.0, df), focus_dim), u.material_mode != 0u);
  return vec4<f32>(max(apply_flake_tint(res.rgb * rgb_mul, u.tint), vec3<f32>(0.0)), out_a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let px = vec2<f32>(1.0) / max(u.resolution, vec2<f32>(1.0));
  // Hoist per-flake invariant camera origin & quaternion out of SSAA samples.
  let q = normalize(u.rot_quat);
  let q_inv = vec4<f32>(-q.xyz, q.w);
  let ro = rotate_by_quat(vec3<f32>(0.0, 0.0, 2.35 / max(u.crystal_scale, 0.12)), q);
  var sum = vec4<f32>(0.0);
  if (u.ssaa_samples >= 4u) {
    let s0 = shade_sample(in.uv + vec2<f32>( 0.125,  0.375) * px, aspect, ro, q, q_inv);
    if (s0.a <= 0.001) {
      sum = s0;
    } else {
      sum = (s0
          + shade_sample(in.uv + vec2<f32>( 0.375, -0.125) * px, aspect, ro, q, q_inv)
          + shade_sample(in.uv + vec2<f32>(-0.125, -0.375) * px, aspect, ro, q, q_inv)
          + shade_sample(in.uv + vec2<f32>(-0.375,  0.125) * px, aspect, ro, q, q_inv)) * 0.25;
    }
  } else if (u.ssaa_samples >= 2u) {
    let s0 = shade_sample(in.uv + vec2<f32>(-0.25,  0.25) * px, aspect, ro, q, q_inv);
    let s1 = shade_sample(in.uv + vec2<f32>( 0.25, -0.25) * px, aspect, ro, q, q_inv);
    sum = (s0 + s1) * 0.5;
  } else {
    sum = shade_sample(in.uv, aspect, ro, q, q_inv);
  }
  return vec4<f32>(max(sum.rgb, vec3<f32>(0.0)), sum.a);
}
