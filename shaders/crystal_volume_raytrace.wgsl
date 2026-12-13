// Real 3D Grown Volume Pure-Ice Raytracer (Approach B: Q8.24 Gravner-Griffeath 3D Volumes).
// Strict portable WebGPU 1.0 WGSL (no f16, no read_write storage textures, no arrayLength()).
// Samples a mirrored half-volume r8unorm 3D occupancy texture with hardware trilinear filtering.

struct VolumeUniforms {
  resolution: vec2<f32>,
  time_phase: f32,
  studio_mode: u32,
  ssaa_samples: u32,
  crystal_scale: f32,
  half_z_world: f32,
  iso_level: f32,
  rot_quat: vec4<f32>,
  light_dir: vec3<f32>,
  pad0: f32,
};

@group(0) @binding(0) var<uniform> u: VolumeUniforms;
@group(0) @binding(1) var vol_tex: texture_3d<f32>;
@group(0) @binding(2) var vol_samp: sampler;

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

fn sample_sdf(p: vec3<f32>) -> f32 {
  let hz = max(u.half_z_world, 0.04);
  let dx = max(0.0, abs(p.x) - 0.99);
  let dy = max(0.0, abs(p.y) - 0.99);
  let dz = max(0.0, abs(p.z) - hz);
  let outside_d = sqrt(dx * dx + dy * dy + dz * dz);
  if (outside_d > 0.001) {
    return outside_d + 0.015;
  }
  let uvw = vec3<f32>(
    p.x * 0.5 + 0.5,
    p.y * 0.5 + 0.5,
    clamp(abs(p.z) / hz, 0.0, 1.0),
  );
  let occ = textureSampleLevel(vol_tex, vol_samp, uvw, 0.0).r;
  return (u.iso_level - occ) * 0.055;
}

fn calc_normal(p: vec3<f32>) -> vec3<f32> {
  let e = 0.0065;
  let k = vec2<f32>(1.0, -1.0);
  return normalize(
    k.xyy * sample_sdf(p + k.xyy * e) +
    k.yyx * sample_sdf(p + k.yyx * e) +
    k.yxy * sample_sdf(p + k.yxy * e) +
    k.xxx * sample_sdf(p + k.xxx * e)
  );
}

fn fresnel_schlick(cos_theta: f32, n1: f32, n2: f32) -> f32 {
  var r0 = (n1 - n2) / (n1 + n2);
  r0 = r0 * r0;
  let x = clamp(1.0 - cos_theta, 0.0, 1.0);
  let x2 = x * x;
  return r0 + (1.0 - r0) * x2 * x2 * x;
}

fn spec_lobe_aa(d: vec3<f32>, l: vec3<f32>, k: f32, edge_var: f32) -> f32 {
  let k_eff = k / (1.0 + k * edge_var);
  return pow(max(dot(d, l), 0.0), k_eff) * (k_eff + 2.0) / (k + 2.0);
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
    let warm_key = vec3<f32>(11.5, 8.2, 4.2) * spec_lobe_aa(d, l_key, 24.0, edge_var);
    let ruby_rim = vec3<f32>(5.6, 1.0, 0.9) * spec_lobe_aa(d, l_rim, 8.0, edge_var);
    let emerald_fill = vec3<f32>(0.9, 3.8, 1.5) * spec_lobe_aa(d, l_back, 6.0, edge_var) * 0.85;
    let blue_accent = vec3<f32>(1.1, 2.2, 5.2) * smoothstep(0.1, 0.9, d.y) * 0.45;
    let pine_amb = vec3<f32>(0.08, 0.16, 0.10);
    return pine_amb + warm_key + ruby_rim + emerald_fill + blue_accent;
  }

  let sky_t = smoothstep(-0.25, 0.85, d.y);
  let sky = mix(vec3<f32>(0.05, 0.09, 0.20), vec3<f32>(0.58, 0.98, 1.85), sky_t);
  let key_spec = vec3<f32>(14.0, 10.2, 6.4) * spec_lobe_aa(d, l_key, 26.0, edge_var);
  let key_halo = vec3<f32>(2.4, 1.55, 0.88) * spec_lobe_aa(d, l_key, 4.2, edge_var) * 0.50;
  let rim_spec = vec3<f32>(2.8, 4.0, 6.4) * spec_lobe_aa(d, l_rim, 14.0, edge_var) * 1.15;
  let back_glint = vec3<f32>(1.8, 2.5, 3.8) * spec_lobe_aa(d, l_back, 6.0, edge_var) * 0.55;
  return sky * 0.85 + key_spec + key_halo + rim_spec + back_glint;
}

fn trace_volume_ray(ro: vec3<f32>, rd: vec3<f32>) -> vec4<f32> {
  let b_sph = dot(ro, rd);
  let c_sph = dot(ro, ro) - 1.38 * 1.38;
  let disc = b_sph * b_sph - c_sph;
  if (disc < 0.0) {
    return vec4<f32>(0.0);
  }
  let sq = sqrt(disc);
  let t_enter = max(0.0, -b_sph - sq - 0.02);

  var p = ro + rd * t_enter;
  var dir = rd;
  var inside = false;
  var hit_any = false;
  var throughput = vec3<f32>(1.0);
  var accum = vec3<f32>(0.0);
  var tir_hits = 0.0;
  var max_slope = 0.0;

  for (var bounce: i32 = 0; bounce < 4; bounce = bounce + 1) {
    var t = 0.0;
    var hit = false;
    for (var i: i32 = 0; i < 128; i = i + 1) {
      let cur = p + dir * t;
      let sd = sample_sdf(cur);
      let sdist = select(sd, -sd, inside);
      if (sdist < 0.0022) {
        // 2 analytic plane-refinement steps smooth baked z-slice banding
        var rp = cur;
        for (var ri: i32 = 0; ri < 2; ri = ri + 1) {
          let rsd = sample_sdf(rp);
          let rs = select(rsd, -rsd, inside);
          let rn = calc_normal(rp);
          let dn = dot(select(rn, -rn, inside), dir);
          let denom = select(dn, -0.15, abs(dn) < 0.15);
          rp = rp - dir * clamp(rs / denom, -0.015, 0.015);
        }
        p = rp;
        hit = true;
        break;
      }
      t = t + max(sdist * 0.55, 0.005);
      if (t > 3.2 || (i > 4 && length(cur) > 1.50)) {
        break;
      }
    }

    if (!hit) {
      if (hit_any) {
        accum = accum + throughput * eval_environment(dir, u.studio_mode, 0.04);
      }
      break;
    }

    hit_any = true;
    var n = calc_normal(p);
    if (inside) {
      n = -n;
    }
    let cos_i = clamp(dot(-dir, n), 0.0, 1.0);
    max_slope = max(max_slope, 1.0 - cos_i);
    let edge_var = 0.03 + 0.18 * pow(1.0 - cos_i, 2.0) + f32(bounce) * 0.03;

    let n1 = select(1.0, N_GREEN, inside);
    let n2 = select(N_GREEN, 1.0, inside);
    let eta = n1 / n2;
    let f_refl = fresnel_schlick(cos_i, n1, n2);
    let r_dir = reflect(dir, n);
    let refl_env = eval_environment(r_dir, u.studio_mode, edge_var);
    accum = accum + throughput * refl_env * (f_refl * select(1.25, 0.85, inside));

    let sin2_t = eta * eta * max(0.0, 1.0 - cos_i * cos_i);
    let tir_blend = smoothstep(0.955, 1.005, sin2_t);
    let t_dir = refract(dir, n, eta);
    if (tir_blend > 0.99 || dot(t_dir, t_dir) < 0.0001) {
      tir_hits = tir_hits + 1.0;
      dir = normalize(r_dir);
      p = p + n * 0.008;
      throughput = throughput * 0.96;
    } else {
      if (bounce == 0 && (1.0 - cos_i) > 0.30 && u.studio_mode != 2u) {
        let tr = refract(dir, n, 1.0 / N_RED);
        let tb = refract(dir, n, 1.0 / N_BLUE);
        let er = eval_environment(normalize(tr), u.studio_mode, edge_var + 0.04).r;
        let eb = eval_environment(normalize(tb), u.studio_mode, edge_var + 0.04).b;
        accum = accum + throughput * vec3<f32>(er * 0.18, 0.0, eb * 0.24) * (1.0 - f_refl);
      }
      if (tir_blend > 0.02) {
        accum = accum + throughput * refl_env * (tir_blend * 0.55);
        tir_hits = tir_hits + tir_blend;
      }
      dir = normalize(t_dir);
      inside = !inside;
      p = p - n * 0.008;
      throughput = throughput * ((1.0 - f_refl) * (1.0 - tir_blend * 0.45) * 0.985);
    }
  }

  if (!hit_any) {
    return vec4<f32>(0.0);
  }
  if (u.studio_mode == 2u) {
    let edge = clamp(tir_hits * 0.55 + pow(max_slope, 1.6) * 0.9, 0.0, 1.0);
    let lum = dot(accum, vec3<f32>(0.33, 0.34, 0.33));
    let out_val = mix(lum * 0.45, 1.15, edge * 0.85);
    return vec4<f32>(vec3<f32>(out_val), clamp(0.18 + edge * 0.82, 0.0, 1.0));
  }
  let lum = max(accum.r, max(accum.g, accum.b));
  let alpha = clamp(0.18 + tir_hits * 0.34 + pow(max_slope, 1.7) * 0.55 + lum * 0.38, 0.0, 1.0);
  return vec4<f32>(accum, alpha);
}

fn rotate_by_quat(v: vec3<f32>, q: vec4<f32>) -> vec3<f32> {
  let uq = q.xyz;
  let t = 2.0 * cross(uq, v);
  return v + q.w * t + cross(uq, t);
}

fn shade_sample(uv: vec2<f32>, aspect: f32) -> vec4<f32> {
  let ndc = vec2<f32>((uv.x * 2.0 - 1.0) * aspect, (uv.y * 2.0 - 1.0));
  let cam_pos = vec3<f32>(0.0, 0.0, 2.35 / max(u.crystal_scale, 0.2));
  let ray_dir = normalize(vec3<f32>(ndc * 0.62, -1.0));
  let q = normalize(u.rot_quat);
  return trace_volume_ray(rotate_by_quat(cam_pos, q), rotate_by_quat(ray_dir, q));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let px = vec2<f32>(1.0) / max(u.resolution, vec2<f32>(1.0));
  var sum = vec4<f32>(0.0);
  if (u.ssaa_samples >= 4u) {
    sum = shade_sample(in.uv + vec2<f32>( 0.125,  0.375) * px, aspect)
        + shade_sample(in.uv + vec2<f32>( 0.375, -0.125) * px, aspect)
        + shade_sample(in.uv + vec2<f32>(-0.125, -0.375) * px, aspect)
        + shade_sample(in.uv + vec2<f32>(-0.375,  0.125) * px, aspect);
    sum = sum * 0.25;
  } else {
    sum = shade_sample(in.uv, aspect);
  }
  return vec4<f32>(max(sum.rgb, vec3<f32>(0.0)), sum.a);
}
