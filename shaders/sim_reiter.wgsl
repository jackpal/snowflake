// Live WebGPU 1.0 Reiter (2005) Hexagonal Cellular Automaton with Cloud-Flight Stages.
// Grows unique fernlike dendrites, stellar stars, and sectored plates directly on the GPU
// and bakes them into an rgba8unorm 256x256 SDF/bevel/cavity/age texture for crystal_hires_raytrace.wgsl.
// Strict portable WebGPU 1.0 WGSL (zero f16, zero read_write storage textures).

struct ReiterUniforms {
  grid_size: u32,
  step_index: u32,
  total_steps: u32,
  seed: u32,
  beta: f32,    // background ambient vapor (0.35..0.72)
  gamma: f32,   // receptive-cell vapor addition (0.001..0.025)
  alpha: f32,   // diffusion weight (0.7..1.05)
  asym: f32,    // subtle symmetry-breaking jitter (0.0..0.06)
};

@group(0) @binding(0) var<uniform> u: ReiterUniforms;
@group(0) @binding(1) var<storage, read> s_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> s_out: array<f32>;
@group(0) @binding(3) var<storage, read_write> age_buf: array<f32>;

@group(1) @binding(0) var out_tex: texture_storage_2d<rgba8unorm, write>;

fn cell_idx(x: i32, y: i32, n: i32) -> u32 {
  return u32(clamp(y, 0, n - 1) * n + clamp(x, 0, n - 1));
}

fn hash_u32(v: u32) -> f32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return f32(x & 0xffffu) / 65535.0;
}

fn is_rec_at(x: i32, y: i32, n: i32) -> bool {
  let odd = (y & 1) == 1;
  let ox = select(-1, 0, odd);
  return (s_in[cell_idx(x, y, n)] >= 1.0)
      || (s_in[cell_idx(x - 1, y, n)] >= 1.0)
      || (s_in[cell_idx(x + 1, y, n)] >= 1.0)
      || (s_in[cell_idx(x + ox, y - 1, n)] >= 1.0)
      || (s_in[cell_idx(x + ox + 1, y - 1, n)] >= 1.0)
      || (s_in[cell_idx(x + ox, y + 1, n)] >= 1.0)
      || (s_in[cell_idx(x + ox + 1, y + 1, n)] >= 1.0);
}

// Free diffusible vapor u(x,y): 0 on receptive cells, s on non-receptive cells (Reiter 2005).
fn u_at(x: i32, y: i32, n: i32) -> f32 {
  if (is_rec_at(x, y, n)) { return 0.0; }
  return s_in[cell_idx(x, y, n)];
}

@compute @workgroup_size(8, 8, 1)
fn cs_step(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.grid_size);
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= n || y >= n) { return; }

  let idx = u32(y * n + x);
  // Keep an 8-cell vapor border clamped to ambient vapor beta so crystals never clip flat at the texture edge.
  if (x <= 8 || y <= 8 || x >= n - 9 || y >= n - 9) {
    s_out[idx] = u.beta;
    return;
  }

  let odd = (y & 1) == 1;
  let ox = select(-1, 0, odd);
  let rec = is_rec_at(x, y, n);
  let c = s_in[idx];

  // Hexagonal Laplacian diffusion strictly on the free vapor field u.
  let u_c = select(c, 0.0, rec);
  let u_avg = (
    u_at(x - 1, y, n) +
    u_at(x + 1, y, n) +
    u_at(x + ox, y - 1, n) +
    u_at(x + ox + 1, y - 1, n) +
    u_at(x + ox, y + 1, n) +
    u_at(x + ox + 1, y + 1, n)
  ) * (1.0 / 6.0);
  let diffused = max(0.0, u_c + 0.5 * u.alpha * (u_avg - u_c));

  if (rec) {
    // Receptive cell binds vapor from the cloud + absorbs diffused vapor + gentle asymmetry jitter.
    let j = (hash_u32(idx ^ u.seed ^ (u.step_index * 1664525u)) * 2.0 - 1.0) * u.asym;
    let next_s = c + u.gamma * (1.0 + j) + diffused;
    s_out[idx] = next_s;
    if (next_s >= 1.0 && age_buf[idx] <= 0.0001) {
      age_buf[idx] = clamp(f32(u.step_index + 1u) / max(1.0, f32(u.total_steps)), 0.01, 1.0);
    }
  } else {
    s_out[idx] = diffused;
  }
}

fn sample_hex_bake(tx: f32, ty: f32, n: i32) -> vec4<f32> {
  let mid = f32(n) * 0.5;
  let y = i32(round(mid + ty * 1.1547005)); // 1 / (sqrt(3)/2)
  let x = i32(round(mid + tx - select(0.0, 0.5, (y & 1) == 1)));
  if (x < 0 || x >= n || y < 0 || y >= n) {
    return vec4<f32>(0.0);
  }

  let idx = u32(y * n + x);
  let frozen = s_in[idx] >= 1.0;
  let age = age_buf[idx];

  // 13x13 search (radius 6 px) with continuous sub-texel Euclidean distance and smoothed age.
  var min_d2 = 49.0;
  var edge_age_diff = 0.0;
  var age_sum = select(0.0, age, frozen);
  var age_cnt = select(0.0, 1.0, frozen);
  let fx = mid + tx;
  let fy = mid * 0.8660254 + ty;
  for (var dy: i32 = -6; dy <= 6; dy = dy + 1) {
    let sy = clamp(y + dy, 0, n - 1);
    let s_cx_off = select(0.0, 0.5, (sy & 1) == 1);
    let s_cy = f32(sy) * 0.8660254;
    for (var dx: i32 = -6; dx <= 6; dx = dx + 1) {
      let sx = clamp(x + dx, 0, n - 1);
      let s_idx = u32(sy * n + sx);
      let s_frz = s_in[s_idx] >= 1.0;
      if (s_frz != frozen) {
        let ddx = (f32(sx) + s_cx_off) - fx;
        let ddy = s_cy - fy;
        let d2 = ddx * ddx + ddy * ddy;
        if (d2 < min_d2) { min_d2 = d2; }
      }
      if (frozen && s_frz && abs(dx) <= 1 && abs(dy) <= 1) {
        let sa = age_buf[s_idx];
        edge_age_diff = max(edge_age_diff, abs(age - sa));
        age_sum = age_sum + sa;
        age_cnt = age_cnt + 1.0;
      }
    }
  }

  let dist_px = max(0.0, sqrt(min_d2) - 0.5);
  let signed_px = select(-dist_px, dist_px, frozen);
  let r_sdf = clamp(0.5 + signed_px / 14.0, 0.0, 1.0);
  let bevel = smoothstep(0.0, 4.2, signed_px);
  let core_taper = 1.0 - 0.25 * clamp(length(vec2<f32>(tx, ty)) / mid, 0.0, 1.0);
  let smooth_age = select(0.0, age_sum / max(age_cnt, 1.0), frozen);
  let terrace = 0.96 + 0.04 * sin(smooth_age * 12.566);
  // Extend g_thick smoothly past the silhouette to avoid filtering across a sharp cliff.
  let g_thick = clamp((0.36 + 0.64 * bevel) * core_taper * terrace, 0.28, 1.0);
  let b_cav = select(0.0, clamp(edge_age_diff * 2.2 + (1.0 - bevel) * 0.25, 0.0, 1.0), frozen);
  return vec4<f32>(r_sdf, g_thick, b_cav, select(0.0, age, frozen));
}

// Bake final crystal into the 4-channel RGBA8 format expected by crystal_hires_raytrace.wgsl:
//   R = signed distance (0.5 = edge, >0.5 = inside)
//   G = beveled 3D prism half-thickness + gentle terrace rings
//   B = internal air-cavity / thin-film iridescence mask
//   A = normalized growth timestamp (0..1)
// Resamples hex rows by 1 / (sqrt(3)/2) so every crystal is a geometrically exact regular hexagon.
// Bit 31 of u.seed composites a 30-degree rotated twin to form 12-branched snowflakes at zero extra sim cost.
@compute @workgroup_size(8, 8, 1)
fn cs_bake_hd(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = i32(u.grid_size);
  let ox = i32(gid.x);
  let oy = i32(gid.y);
  if (ox >= n || oy >= n) { return; }

  let mid = f32(n) * 0.5;
  let tx = f32(ox) - mid;
  let ty = f32(oy) - mid;
  var out_val = sample_hex_bake(tx, ty, n);

  if ((u.seed & 0x80000000u) != 0u) {
    // Rotate by 30 deg (cos=0.8660254, sin=0.5) and union into a 12-branched twin crystal.
    let rx = tx * 0.8660254 - ty * 0.5;
    let ry = tx * 0.5 + ty * 0.8660254;
    let twin = sample_hex_bake(rx, ry, n);
    out_val = max(out_val, twin);
  }

  textureStore(out_tex, vec2<i32>(ox, oy), out_val);
}
