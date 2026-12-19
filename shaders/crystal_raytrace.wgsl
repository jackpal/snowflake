// Unified Virtual Photomicroscope: Multi-bounce pure-ice dielectric raytracer.
// Strict portable WebGPU 1.0 WGSL (no f16, no read_write storage textures, no arrayLength()).
// Implements Warren & Brandt (2008) optical constants for hexagonal ice Ih:
//   n(450nm) = 1.31569, n(550nm) = 1.31173, n(650nm) = 1.30900, R0 = 1.80%, theta_c = 49.76 deg.

struct RenderUniforms {
  resolution: vec2<f32>,
  time_phase: f32,
  crystal_kind: u32, // 0=Stepped Cavity Plate, 1=Hollow Column, 2=Capped Column, 3=Bullet Rosette
  studio_mode: u32,  // 0=Midnight Mitten, 1=Libbrecht Dark-Field, 2=Bentley Silver Plate
  ssaa_samples: u32, // 1 or 4 (RGSS inside hero bounds)
  crystal_scale: f32,
  pad0: f32,
  rot_quat: vec4<f32>, // unit quaternion (x, y, z, w) from Virtual Trackball (zero gimbal lock)
  light_dir: vec3<f32>,
  bell_pulse: f32,
  dna0: vec4<f32>, // (core_radius, arm_thickness, cavity_scale, branch_density)
  dna1: vec4<f32>, // (branch_spread, taper_power, seed_phase, asym_strength)
  offset_ndc: vec2<f32>,
  depth_fade: f32,
  material_mode: u32, // 0=Pure Ice, 1=Silver Metal, 2=Matte Snow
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

@group(0) @binding(0) var<uniform> u: RenderUniforms;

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

fn rot_x(a: f32) -> mat3x3<f32> {
  let c = cos(a);
  let s = sin(a);
  return mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, c, s),
    vec3<f32>(0.0, -s, c),
  );
}

fn rot_y(a: f32) -> mat3x3<f32> {
  let c = cos(a);
  let s = sin(a);
  return mat3x3<f32>(
    vec3<f32>(c, 0.0, -s),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(s, 0.0, c),
  );
}

fn rot_z(a: f32) -> mat3x3<f32> {
  let c = cos(a);
  let s = sin(a);
  return mat3x3<f32>(
    vec3<f32>(c, s, 0.0),
    vec3<f32>(-s, c, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
}

// Exact signed distance to a regular hexagonal prism aligned with Z axis,
// with a microscopic physical chamfer (r_bevel) so corners produce smooth
// specular edge glints rather than zero-width aliasing discontinuities.
fn sd_hex_prism_z(p: vec3<f32>, r: f32, h: f32) -> f32 {
  let k = vec3<f32>(-0.866025404, 0.5, 0.577350269);
  var q = abs(p);
  q = vec3<f32>(q.xy - 2.0 * min(dot(k.xy, q.xy), 0.0) * k.xy, q.z);
  let r_bevel = min(0.0028, min(r, h) * 0.12);
  let ri = max(0.001, r - r_bevel);
  let hi = max(0.001, h - r_bevel);
  let d_xy = length(q.xy - vec2<f32>(clamp(q.x, -k.z * ri, k.z * ri), ri)) * sign(q.y - ri);
  let d_z = q.z - hi;
  return min(max(d_xy, d_z), 0.0) + length(max(vec2<f32>(d_xy, d_z), vec2<f32>(0.0))) - r_bevel;
}

// Fold 2D point into 1/12 hexagonal fundamental wedge (0 <= theta <= 30 deg).
fn fold_d6_2d(p: vec2<f32>) -> vec2<f32> {
  let angle = atan2(p.y, p.x);
  let sector = 1.04719755; // pi / 3
  var a = angle - sector * floor((angle + sector * 0.5) / sector);
  a = abs(a);
  return vec2<f32>(cos(a), sin(a)) * length(p);
}

// Analytical 3D Optical Calibration Crystal #0:
// Stepped hexagonal sectored plate with radial corner ribs, broad sector arms,
// and an enclosed pinched sub-micron air cavity (for 2-beam thin-film rings).
fn sd_stepped_cavity_plate(p: vec3<f32>) -> vec2<f32> {
  let q_xy = fold_d6_2d(p.xy);
  let q = vec3<f32>(q_xy.x, q_xy.y, abs(p.z));

  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let cav_s = u.dna0.z;
  let dens_s = u.dna0.w;
  let spread_s = u.dna1.x;
  let phase = u.dna1.z;

  // Core hexagonal plate with slight terraced profile
  let r_core = 0.40 * core_s;
  let h_core = 0.064 * thick_s;
  var d = sd_hex_prism_z(p, r_core, h_core);
  // Subtle recessed inner hexagonal terrace
  let terrace1 = sd_hex_prism_z(vec3<f32>(p.xy, abs(p.z) - h_core * 1.05), r_core * (0.52 + 0.12 * fract(phase * 0.13)), 0.018 * thick_s);
  d = max(d, -terrace1);

  // Broad-branched sectored arms (6-fold exact symmetry via fold_d6_2d)
  let arm_x = 0.54 * spread_s;
  let arm_r = 0.185 * mix(0.82, 1.18, clamp(dens_s - 0.5, 0.0, 1.0));
  let arm_box = sd_hex_prism_z(vec3<f32>(q.x - arm_x, q.y, q.z), arm_r, 0.046 * thick_s);
  let tip_x = arm_x + 0.17 * spread_s;
  let arm_tip = sd_hex_prism_z(vec3<f32>(q.x - tip_x, q.y, q.z), arm_r * 0.72, 0.040 * thick_s);
  let rib = max(
    max(q.x - (tip_x + 0.12), r_core * 0.62 - q.x),
    max(q.y - (0.020 * core_s), q.z - h_core * 0.96),
  );
  // Delicate secondary branches along each primary arm
  let b1_p = vec3<f32>(q.x - (arm_x - 0.06), q.y - 0.125 * spread_s, q.z);
  let r_b1 = rot_z(-1.04719755) * b1_p;
  let branch1 = sd_hex_prism_z(r_b1, 0.082 * dens_s, 0.035 * thick_s);

  let b2_p = vec3<f32>(q.x - (arm_x + 0.12 * spread_s), q.y - 0.105 * spread_s, q.z);
  let r_b2 = rot_z(-1.04719755) * b2_p;
  let branch2 = sd_hex_prism_z(r_b2, 0.062 * dens_s, 0.030 * thick_s);

  d = min(d, min(arm_box, arm_tip));
  d = min(d, min(rib, min(branch1, branch2)));

  // Raised facet bevel rim along outer hex edge
  let rim = max(sd_hex_prism_z(p, r_core * 0.86, h_core * 1.08), -sd_hex_prism_z(p, r_core * 0.72, h_core * 1.25));
  d = min(d, rim);

  // Enclosed pinched air cavity inside each broad sector plate (triggers TIR + thin film!)
  let cav_center = vec3<f32>(q.x - (arm_x - 0.03), q.y, q.z);
  let cav_d = sd_hex_prism_z(cav_center, 0.078 * cav_s, 0.021 * thick_s * cav_s);
  let is_cavity_near = smoothstep(0.038, 0.0, abs(cav_d));
  d = max(d, -cav_d);

  // Return (signed distance, thin-film cavity proximity mask)
  return vec2<f32>(d, is_cavity_near);
}

// Analytical 3D Optical Calibration Crystal #1:
// Exact 60-degree hollow hexagonal column (conical stepped cavities at both ends).
fn sd_hollow_column(p: vec3<f32>) -> vec2<f32> {
  // Orient c-axis along X for natural horizontal free-fall posture
  let cp = vec3<f32>(p.y, p.z, p.x);
  let r_col = 0.24 * u.dna0.x;
  let h_col = 0.68 * mix(0.82, 1.18, clamp(u.dna1.x - 0.65, 0.0, 1.0));
  let cav_s = u.dna0.z;
  let wall_s = clamp(u.dna0.y, 0.7, 1.3);
  var d = sd_hex_prism_z(cp, r_col, h_col);

  // Stepped conical hollow air cavities penetrating from both ends toward center
  let az = abs(cp.z);
  let cav_r_max = r_col * clamp(0.82 / wall_s, 0.48, 0.88);
  let cav_start = h_col * clamp(0.14 / cav_s, 0.08, 0.34);
  let r_hex = sd_hex_prism_z(vec3<f32>(cp.xy, 0.0), max(0.022, cav_r_max * smoothstep(cav_start, h_col, az)), 2.0);
  let hollow = max(r_hex, cav_start - az);
  d = max(d, -hollow);

  // Inner concentric hexagonal step ridge inside the cavity
  let ridge_start = h_col * (0.48 + 0.16 * fract(u.dna1.z * 0.17));
  let hollow_inner = max(sd_hex_prism_z(vec3<f32>(cp.xy, 0.0), cav_r_max * 0.56, 2.0), ridge_start - az);
  d = max(d, -hollow_inner);

  let film_mask = smoothstep(0.06, 0.0, abs(az - cav_start - 0.02)) * smoothstep(r_col * 0.75, 0.04, length(cp.xy));
  return vec2<f32>(d, film_mask);
}

// Analytical 3D Optical Calibration Crystal #2:
// Capped hollow column ("tsuzumi") — column grown at -6 C, then wide plates at -15 C.
fn sd_capped_column(p: vec3<f32>) -> vec2<f32> {
  let cp = vec3<f32>(p.y, p.z, p.x);
  let az = abs(cp.z);

  let shaft_r = 0.125 * u.dna0.x;
  let shaft_h = 0.52 * mix(0.80, 1.18, clamp(u.dna1.x - 0.65, 0.0, 1.0));
  let cap_r = 0.44 * mix(0.76, 1.18, clamp(u.dna0.w - 0.6, 0.0, 1.0));
  let cap_h = 0.034 * u.dna0.y;
  let cav_s = u.dna0.z;

  // Central hollow shaft
  var shaft = sd_hex_prism_z(cp, shaft_r, shaft_h + 0.04);
  let shaft_hole = max(sd_hex_prism_z(vec3<f32>(cp.xy, 0.0), shaft_r * 0.66, 2.0), shaft_h * clamp(0.22 / cav_s, 0.10, 0.40) - az);
  shaft = max(shaft, -shaft_hole);

  // Two wide hexagonal end-cap plates with delicate sector recesses
  let cap_p = vec3<f32>(cp.xy, az - shaft_h);
  var cap = sd_hex_prism_z(cap_p, cap_r, cap_h);
  let cap_recess = sd_hex_prism_z(vec3<f32>(cap_p.xy, abs(cap_p.z) - cap_h * 1.05), cap_r * 0.71, 0.015 * u.dna0.y);
  cap = max(cap, -cap_recess);

  let d = min(shaft, cap);
  let film_mask = smoothstep(0.04, 0.0, abs(az - shaft_h)) * smoothstep(cap_r * 0.78, shaft_r, length(cp.xy));
  return vec2<f32>(d, film_mask);
}

// Analytical 3D Optical Calibration Crystal #3:
// Bullet rosette (C2a) — 6 hollow hexagonal bullets radiating along cubic/octahedral axes.
fn sd_bullet_rosette(p: vec3<f32>) -> vec2<f32> {
  let dirs = array<vec3<f32>, 6>(
    vec3<f32>( 1.0,  0.0,  0.0),
    vec3<f32>(-1.0,  0.0,  0.0),
    vec3<f32>( 0.0,  1.0,  0.0),
    vec3<f32>( 0.0, -1.0,  0.0),
    vec3<f32>( 0.0,  0.0,  1.0),
    vec3<f32>( 0.0,  0.0, -1.0),
  );
  let base_r = 0.130 * u.dna0.x;
  let base_len = 0.33 * mix(0.80, 1.18, clamp(u.dna1.x - 0.65, 0.0, 1.0));
  let cav_s = u.dna0.z;
  let phase = u.dna1.z;
  let asym = u.dna1.w * 0.16;

  var d = 100.0;
  var mask = 0.0;
  for (var i: i32 = 0; i < 6; i = i + 1) {
    let fi = f32(i);
    let len_var = 1.0 + asym * (fract(sin((fi + phase) * 12.9898) * 43758.5453) * 2.0 - 1.0);
    let b_len = base_len * len_var;
    let b_off = b_len + 0.04;
    var lp: vec3<f32>;
    if (i < 2) {
      lp = vec3<f32>(p.y, p.z, p.x * dirs[i].x - b_off);
    } else if (i < 4) {
      lp = vec3<f32>(p.x, p.z, p.y * dirs[i].y - b_off);
    } else {
      lp = vec3<f32>(p.x, p.y, p.z * dirs[i].z - b_off);
    }
    var b = sd_hex_prism_z(lp, base_r, b_len);
    let hollow = max(sd_hex_prism_z(vec3<f32>(lp.xy, 0.0), base_r * 0.65, 1.0), b_len * clamp(0.42 / cav_s, 0.18, 0.68) - lp.z);
    b = max(b, -hollow);
    // Tapered pyramidal bullet base meeting embryo center
    let cone_r = max(0.01, (lp.z + b_off) * (0.36 + 0.12 * u.dna0.y));
    let bullet_tip = length(lp.xy) - cone_r;
    b = max(b, bullet_tip);
    if (b < d) {
      d = b;
      mask = smoothstep(0.06, 0.0, abs(lp.z - b_len * 0.72)) * 0.45;
    }
  }
  return vec2<f32>(d, mask);
}

// Analytical 3D Optical Calibration Crystal #4:
// Feathery Fernlike Stellar Dendrite (P1f) — true 3D pure-ice model!
// Slender primary spines, closely-spaced 60-deg secondary branches in a fern
// envelope, and delicate tertiary barbules with tapered 3D ridge thickness.
fn sd_box_3d(p: vec3<f32>, b: vec3<f32>) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn sd_feathery_dendrite(p: vec3<f32>) -> vec2<f32> {
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let dens_s = u.dna0.w;
  let spread_s = u.dna1.x;
  let taper_p = u.dna1.y;
  let phase = u.dna1.z;

  // Tight bounding-disc early out: skips the branch loop for all empty-space march steps.
  let max_z = (0.044 + 0.014) * thick_s;
  let rad = length(p.xy);
  let az = abs(p.z);
  let dx_b = max(rad - 0.96, 0.0);
  let dz_b = max(az - max_z, 0.0);
  let d_bound = sqrt(dx_b * dx_b + dz_b * dz_b);
  if (d_bound > 0.008) {
    return vec2<f32>(d_bound, 0.0);
  }

  let q_xy = fold_d6_2d(p.xy);
  let q = vec3<f32>(q_xy.x, q_xy.y, az);

  // Tapered basal thickness: thicker near embryo core, razor-delicate at outer tips
  let z_spine = mix(0.038, 0.015, clamp(rad / 0.92, 0.0, 1.0)) * thick_s;

  // Tiny faceted hexagonal embryo core
  var d = sd_hex_prism_z(p, 0.092 * core_s, 0.043 * thick_s);

  // Slender faceted primary arm spine with raised central ridge rib
  let spine_w = 0.0165 * mix(0.82, 1.22, clamp(thick_s - 0.5, 0.0, 1.0));
  let spine = sd_box_3d(vec3<f32>(q.x - 0.46, q.y, q.z), vec3<f32>(0.44, spine_w, z_spine));
  let rib = sd_box_3d(vec3<f32>(q.x - 0.44, q.y, q.z), vec3<f32>(0.40, 0.006 * core_s, z_spine + 0.012 * thick_s));
  d = min(d, min(spine, rib));

  // Tapered diamond-faceted tip
  let tip = sd_hex_prism_z(vec3<f32>(q.x - 0.89, q.y, q.z), 0.034 * core_s, 0.016 * thick_s);
  d = min(d, tip);

  // Skip secondary plume loop when squarely inside embryo core or past arm tip
  if (q.x < 0.09 || q.x > 0.94) {
    return vec2<f32>(d, 0.0);
  }

  // Distance cull for the secondary plumes: project onto the 60-deg branch-normal coordinate.
  let c60 = 0.5;
  let s60 = 0.866025404;
  var film_mask = 0.0;
  let n_branches = i32(clamp(round(7.0 + dens_s * 2.2), 6.0, 10.0));
  let x_stride = 0.68 / f32(max(n_branches - 1, 1));
  let sec_w = 0.0102 * mix(0.8, 1.2, dens_s * 0.5);

  let i_center = i32(floor((q.x - q.y * 0.577350269 - 0.14) / x_stride + 0.5));
  let i_lo = max(0, i_center - 1);
  let i_hi = min(n_branches - 1, i_center + 1);

  for (var i: i32 = i_lo; i <= i_hi; i = i + 1) {
    let fi = f32(i);
    let x_base = 0.14 + fi * x_stride;
    let local = vec2<f32>(q.x - x_base, q.y);
    let bx = local.x * c60 + local.y * s60;
    let by = -local.x * s60 + local.y * c60;
    if (abs(by) > 0.095) {
      continue;
    }

    let env = sin(clamp((fi + 0.6) / (f32(n_branches) + 0.2), 0.0, 1.0) * 3.14159265);
    let rnd = fract(sin((fi + phase) * 12.9898) * 43758.5453);
    let sec_len = (0.055 + 0.165 * pow(env, taper_p) * (0.78 + 0.42 * rnd)) * spread_s;
    let z_sec = mix(0.025, 0.011, fi / f32(max(n_branches, 1))) * thick_s;

    let sec = sd_box_3d(vec3<f32>(bx - sec_len * 0.5, by, q.z), vec3<f32>(sec_len * 0.5, sec_w, z_sec));
    d = min(d, sec);

    // Subtle pinched thin-film highlight region near wider inner secondary junctions
    if (i >= 1 && i <= 5) {
      let fm = smoothstep(0.032, 0.0, length(vec2<f32>(bx - sec_len * 0.35, by))) * (1.0 - fi * 0.10);
      film_mask = max(film_mask, fm);
    }

    // Delicate tertiary barbules branching at 60 deg off longer secondary arms
    if (sec_len > 0.11 && bx > -0.02 && bx < sec_len + 0.04 && abs(by) < 0.075) {
      for (var j: i32 = 0; j < 2; j = j + 1) {
        let fj = f32(j);
        let tx_base = sec_len * (0.36 + fj * 0.30);
        let tlen = sec_len * (0.34 - fj * 0.10) * mix(0.85, 1.15, rnd);
        let tloc = vec2<f32>(bx - tx_base, abs(by));
        let tx = tloc.x * c60 + tloc.y * s60;
        let ty = -tloc.x * s60 + tloc.y * c60;
        let tert = sd_box_3d(vec3<f32>(tx - tlen * 0.5, ty, q.z), vec3<f32>(tlen * 0.5, 0.0066, z_sec * 0.85));
        d = min(d, tert);
      }
    }
  }

  return vec2<f32>(d, film_mask);
}

// #5 Broad-Branched Sector Star (P1e): wide leaf-like faceted blades & enclosed gem pockets.
fn sd_broad_sector_star(p: vec3<f32>) -> vec2<f32> {
  let q_xy = fold_d6_2d(p.xy);
  let q = vec3<f32>(q_xy.x, q_xy.y, abs(p.z));
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let cav_s = u.dna0.z;
  let spread_s = u.dna1.x;

  let h = 0.042 * thick_s;
  var d = sd_hex_prism_z(p, 0.24 * core_s, h * 1.15);

  // Broad diamond/hex sector blade spanning most of each 60-deg wedge
  let b1 = sd_hex_prism_z(vec3<f32>(q.x - 0.50 * spread_s, q.y, q.z), 0.26 * core_s, h);
  let b2 = sd_hex_prism_z(vec3<f32>(q.x - 0.74 * spread_s, q.y, q.z), 0.19 * core_s, h * 0.88);
  let spine = sd_box_3d(vec3<f32>(q.x - 0.45, q.y, q.z), vec3<f32>(0.42, 0.022, h * 1.28));
  d = min(d, min(b1, min(b2, spine)));

  // Enclosed pinched hexagonal air pocket in the middle of each broad blade
  let pocket = sd_hex_prism_z(vec3<f32>(q.x - 0.50 * spread_s, q.y, q.z), 0.095 * cav_s, h * 0.48);
  let fm = smoothstep(0.045, 0.0, abs(pocket));
  d = max(d, -pocket);

  // Recessed side notch to carve crisp broad leaf silhouettes
  let notch = sd_hex_prism_z(vec3<f32>(q.x - 0.34, q.y - 0.19, q.z), 0.075, h * 1.4);
  d = max(d, -notch);
  return vec2<f32>(d, fm);
}

// #6 12-Branched Twin Star (P6): two 6-fold stellar crystals fused 30 deg offset.
fn sd_twelve_branch_twin(p: vec3<f32>) -> vec2<f32> {
  let thick_s = u.dna0.y;
  let core_s = u.dna0.x;
  let spread_s = u.dna1.x;

  let q1 = fold_d6_2d(p.xy);
  let p2 = (rot_z(0.52359878) * vec3<f32>(p.xy, 0.0)).xy; // 30 deg
  let q2 = fold_d6_2d(p2);
  let az = abs(p.z);
  let h = 0.032 * thick_s;

  // First 6-fold star slightly above z=0, second slightly below
  let s1_arm = sd_box_3d(vec3<f32>(q1.x - 0.46, q1.y, abs(p.z - h * 0.35)), vec3<f32>(0.42 * spread_s * 0.85, 0.024 * core_s, h));
  let s1_tip = sd_hex_prism_z(vec3<f32>(q1.x - 0.68, q1.y, abs(p.z - h * 0.35)), 0.11 * core_s, h * 0.9);
  let s2_arm = sd_box_3d(vec3<f32>(q2.x - 0.43, q2.y, abs(p.z + h * 0.35)), vec3<f32>(0.39 * spread_s * 0.85, 0.022 * core_s, h));
  let s2_tip = sd_hex_prism_z(vec3<f32>(q2.x - 0.64, q2.y, abs(p.z + h * 0.35)), 0.10 * core_s, h * 0.9);
  let core = sd_hex_prism_z(p, 0.22 * core_s, h * 1.45);

  let d = min(core, min(min(s1_arm, s1_tip), min(s2_arm, s2_tip)));
  let fm = smoothstep(0.05, 0.0, abs(az - h * 0.35)) * smoothstep(0.45, 0.12, length(p.xy)) * 0.55;
  return vec2<f32>(d, fm);
}

// #7 Double Plate (CP1b): two parallel hexagonal plates linked by a short central column.
fn sd_double_plate(p: vec3<f32>) -> vec2<f32> {
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let cav_s = u.dna0.z;
  let spread_s = u.dna1.x;
  let az = abs(p.z);

  let gap = 0.24 * spread_s;
  let shaft = sd_hex_prism_z(p, 0.14 * core_s, gap + 0.02);
  let plate_r = 0.62 * core_s * (0.9 + 0.15 * fract(u.dna1.z * 0.11));
  let plate_h = 0.042 * thick_s;

  // Lower and upper plates (slight natural asymmetry in radius from seed)
  let r_top = plate_r * select(1.0, 0.86, p.z < 0.0);
  var plate = sd_hex_prism_z(vec3<f32>(p.xy, az - gap), r_top, plate_h);
  let recess = sd_hex_prism_z(vec3<f32>(p.xy, abs(az - gap) - plate_h * 1.05), r_top * 0.72, plate_h * 0.42);
  plate = max(plate, -recess);

  // Inner concentric cavity ring inside each plate
  let cav = sd_hex_prism_z(vec3<f32>(p.xy, az - gap), r_top * 0.42 * cav_s, plate_h * 0.38);
  let fm = smoothstep(0.045, 0.0, abs(cav));
  plate = max(plate, -cav);

  return vec2<f32>(min(shaft, plate), fm);
}

// #8 Triangular Crystal (P1a asymmetric): 3 long sides and 3 short sides.
fn sd_triangular_plate(p: vec3<f32>) -> vec2<f32> {
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let cav_s = u.dna0.z;
  let h = 0.058 * thick_s;

  // Intersect regular hexagon with 3 offset half-planes to form a classic truncated triangle
  var d = sd_hex_prism_z(p, 0.68 * core_s, h);
  let trim_r = 0.46 * core_s * (0.85 + 0.25 * u.dna1.w);
  let a = atan2(p.y, p.x);
  let sec3 = 2.0943951; // 2*pi/3
  let a3 = abs(a - sec3 * floor((a + sec3 * 0.5) / sec3));
  let px = length(p.xy) * cos(a3);
  d = max(d, px - trim_r);

  // Terraced concentric hexagonal rings inside the triangular crystal
  let r1 = sd_hex_prism_z(vec3<f32>(p.xy, abs(p.z) - h * 1.04), 0.36 * core_s, h * 0.34);
  let r2 = sd_hex_prism_z(vec3<f32>(p.xy, abs(p.z) - h * 1.04), 0.22 * core_s, h * 0.40);
  d = max(d, -max(r1, -r2));

  let cav = sd_hex_prism_z(p, 0.16 * cav_s, h * 0.45);
  let fm = smoothstep(0.04, 0.0, abs(cav));
  d = max(d, -cav);
  return vec2<f32>(d, fm);
}

// #9 Spatial Radiating Dendrite (P7b): basal 6-fold star + 6 tilted 3D out-of-plane arms.
fn sd_spatial_dendrite(p: vec3<f32>) -> vec2<f32> {
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let spread_s = u.dna1.x;
  let h = 0.032 * thick_s;

  // Basal 6-fold arms
  let q_xy = fold_d6_2d(p.xy);
  var d = sd_hex_prism_z(p, 0.16 * core_s, 0.08 * thick_s);
  let arm0 = sd_box_3d(vec3<f32>(q_xy.x - 0.42, q_xy.y, abs(p.z)), vec3<f32>(0.40 * spread_s * 0.85, 0.028, h));
  let tip0 = sd_hex_prism_z(vec3<f32>(q_xy.x - 0.68, q_xy.y, abs(p.z)), 0.11 * core_s, h * 0.9);
  d = min(d, min(arm0, tip0));

  // Tilted 3D cross-plane arms (rotated 30 deg in XY and 42 deg around Y)
  let p_rot = rot_y(0.7330) * (rot_z(0.5236) * p);
  let qr = fold_d6_2d(p_rot.xy);
  let arm1 = sd_box_3d(vec3<f32>(qr.x - 0.36, qr.y, abs(p_rot.z)), vec3<f32>(0.34 * spread_s * 0.85, 0.024, h * 0.85));
  let tip1 = sd_hex_prism_z(vec3<f32>(qr.x - 0.58, qr.y, abs(p_rot.z)), 0.095 * core_s, h * 0.8);
  d = min(d, min(arm1, tip1));

  let fm = smoothstep(0.06, 0.0, abs(length(p.xy) - 0.42)) * 0.4;
  return vec2<f32>(d, fm);
}

// #10 Plate-Tipped Rimed Star (R1): multi-stage arms -> broad hex tips + frozen rime pearls.
fn sd_rimed_plate_star(p: vec3<f32>) -> vec2<f32> {
  let q_xy = fold_d6_2d(p.xy);
  let q = vec3<f32>(q_xy.x, q_xy.y, abs(p.z));
  let core_s = u.dna0.x;
  let thick_s = u.dna0.y;
  let dens_s = u.dna0.w;
  let h = 0.036 * thick_s;

  // Stage 1: slender stellar core & arms
  var d = sd_hex_prism_z(p, 0.19 * core_s, h * 1.15);
  let arm = sd_box_3d(vec3<f32>(q.x - 0.38, q.y, q.z), vec3<f32>(0.30, 0.022 * core_s, h));
  d = min(d, arm);

  // Stage 2: broad hexagonal plate tips grown in a colder/wetter cloud layer
  var tip = sd_hex_prism_z(vec3<f32>(q.x - 0.68, q.y, q.z), 0.175 * core_s, h * 1.1);
  let tip_cav = sd_hex_prism_z(vec3<f32>(q.x - 0.68, q.y, q.z), 0.085 * u.dna0.z, h * 0.42);
  let fm = smoothstep(0.035, 0.0, abs(tip_cav));
  tip = max(tip, -tip_cav);
  d = min(d, tip);

  // Stage 3: tiny frozen supercooled cloud droplets (rime pearls) clinging along arms & tips
  let r_rime = 0.030 * mix(0.75, 1.35, clamp(dens_s - 0.5, 0.0, 1.0));
  let r1 = length(vec3<f32>(q.x - 0.34, q.y - 0.048, q.z - h * 0.55)) - r_rime;
  let r2 = length(vec3<f32>(q.x - 0.50, q.y - 0.038, q.z - h * 0.60)) - r_rime * 0.85;
  let r3 = length(vec3<f32>(q.x - 0.78, q.y - 0.092, q.z - h * 0.50)) - r_rime * 1.05;
  d = min(d, min(r1, min(r2, r3)));

  return vec2<f32>(d, fm);
}

fn map_crystal(p: vec3<f32>) -> vec2<f32> {
  if (u.crystal_kind == 1u) {
    return sd_hollow_column(p);
  }
  if (u.crystal_kind == 2u) {
    return sd_capped_column(p);
  }
  if (u.crystal_kind == 3u) {
    return sd_bullet_rosette(p);
  }
  if (u.crystal_kind == 4u) {
    return sd_feathery_dendrite(p);
  }
  if (u.crystal_kind == 5u) {
    return sd_broad_sector_star(p);
  }
  if (u.crystal_kind == 6u) {
    return sd_twelve_branch_twin(p);
  }
  if (u.crystal_kind == 7u) {
    return sd_double_plate(p);
  }
  if (u.crystal_kind == 8u) {
    return sd_triangular_plate(p);
  }
  if (u.crystal_kind == 9u) {
    return sd_spatial_dendrite(p);
  }
  if (u.crystal_kind == 10u) {
    return sd_rimed_plate_star(p);
  }
  return sd_stepped_cavity_plate(p);
}

fn calc_normal(p: vec3<f32>) -> vec3<f32> {
  // Slightly wider tetrahedron epsilon matches sub-pixel micro-bevel width for stable normals
  let e = 0.0020;
  let k = vec2<f32>(1.0, -1.0);
  return normalize(
    k.xyy * map_crystal(p + k.xyy * e).x +
    k.yyx * map_crystal(p + k.yyx * e).x +
    k.yxy * map_crystal(p + k.yxy * e).x +
    k.xxx * map_crystal(p + k.xxx * e).x
  );
}

// 2-tap SDF ambient occlusion for crisp sculptural relief inside cavities & branch junctions
fn calc_ao_3d(p: vec3<f32>, n: vec3<f32>) -> f32 {
  let d1 = map_crystal(p + n * 0.022).x;
  let d2 = map_crystal(p + n * 0.075).x;
  let occ = max(0.0, 0.022 - d1) * 14.0
          + max(0.0, 0.075 - d2) * 5.0;
  return clamp(1.0 - occ * 0.62, 0.30, 1.0);
}

// 3-tap directional soft self-shadow toward the primary key light for GI & matte snow depth.
fn calc_soft_shadow_3d(p: vec3<f32>, l_dir: vec3<f32>) -> f32 {
  var sh = 1.0;
  let d1 = map_crystal(p + l_dir * 0.032).x;
  let d2 = map_crystal(p + l_dir * 0.090).x;
  let d3 = map_crystal(p + l_dir * 0.190).x;
  sh = min(sh, clamp(d1 / (0.032 * 0.45), 0.30, 1.0));
  sh = min(sh, clamp(d2 / (0.090 * 0.45), 0.30, 1.0));
  sh = min(sh, clamp(d3 / (0.190 * 0.45), 0.30, 1.0));
  return sh;
}

// Deterministic object-space micro-facet glint ("diamond dust" sparkle anchored to crystal p).
fn snow_sparkle_3d(p: vec3<f32>, n: vec3<f32>, view_dir: vec3<f32>, light_dir: vec3<f32>, density: f32) -> f32 {
  let cell = floor(p * density);
  let h1 = fract(sin(dot(cell, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453);
  let h2 = fract(sin(dot(cell, vec3<f32>(269.5, 183.3, 246.1))) * 43758.5453);
  let h3 = fract(sin(dot(cell, vec3<f32>(113.5, 271.9, 124.6))) * 43758.5453);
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

// Analytic sinc-damped 2-beam thin-film reflectance for an air gap in ice.
// Uses pixel phase footprint (delta_phi) to multiply cos(phi) by sin(x)/x:
// wide fringes keep delicate pastel color; sub-pixel fringes damp smoothly to
// their exact physical average (0.5) — zero candystriping or temporal shimmer!
fn sinc(x: f32) -> f32 {
  let ax = abs(x);
  if (ax < 0.001) {
    return 1.0 - x * x / 6.0;
  }
  return sin(x) / x;
}

fn thin_film_rgb_aa(d_nm: f32, cos_theta: f32, d_grad_nm: f32) -> vec3<f32> {
  let ct = max(cos_theta, 0.18);
  let opd = 2.0 * d_nm * ct;
  let d_opd = 2.0 * d_grad_nm * ct;

  let inv_r = 6.2831853 / 650.0;
  let inv_g = 6.2831853 / 550.0;
  let inv_b = 6.2831853 / 450.0;

  let r = 0.5 - 0.5 * cos(opd * inv_r) * sinc(d_opd * inv_r * 0.5);
  let g = 0.5 - 0.5 * cos(opd * inv_g) * sinc(d_opd * inv_g * 0.5);
  let b = 0.5 - 0.5 * cos(opd * inv_b) * sinc(d_opd * inv_b * 0.5);
  return 0.070 * vec3<f32>(r, g, b);
}

// Reflection-only specular AA lobe (Kaplanyan/Toksvig variance softening):
// widens sub-pixel highlights smoothly without corrupting refraction normals.
fn spec_lobe_aa(d: vec3<f32>, l: vec3<f32>, k: f32, edge_var: f32) -> f32 {
  let k_eff = k / (1.0 + k * edge_var);
  return pow(max(dot(d, l), 0.0), k_eff) * (k_eff + 2.0) / (k + 2.0);
}

fn eval_environment(dir: vec3<f32>, studio: u32, edge_var: f32) -> vec3<f32> {
  let d = normalize(dir);
  let l_key = u.light_dir;
  let l_rim = vec3<f32>(-0.7529, 0.5220, -0.4016);
  let l_back = vec3<f32>(0.2516, -0.4528, -0.8553);

  if (studio == 1u) {
    // PBR Libbrecht Dark-Field: dual opposing high-intensity oblique condenser LEDs
    let sapphire = vec3<f32>(0.55, 1.95, 5.80) * spec_lobe_aa(d, l_rim, 4.5, edge_var);
    let rose_gold = vec3<f32>(6.20, 2.25, 1.15) * spec_lobe_aa(d, l_key, 4.5, edge_var);
    let crisp_edge = vec3<f32>(7.50, 7.90, 8.60) * spec_lobe_aa(d, vec3<f32>(0.0, 0.9439, -0.3304), 20.0, edge_var) * 1.45;
    let ring = smoothstep(0.15, 0.55, abs(d.z)) * smoothstep(0.95, 0.4, abs(d.z)) * vec3<f32>(0.28, 0.52, 0.95);
    return sapphire + rose_gold + crisp_edge + ring;
  }

  if (studio == 2u) {
    // Bentley Silver Plate: crisp bright-field archival illumination
    let forward = smoothstep(0.35, 0.98, -d.z);
    let oblique = smoothstep(0.0, 0.7, abs(d.z)) * 0.25;
    let glint = spec_lobe_aa(d, l_key, 30.0, edge_var) * 3.5;
    return vec3<f32>(0.92, 0.95, 1.00) * (forward * 1.15 + oblique) + vec3<f32>(glint);
  }

  if (studio == 3u) {
    // Dramatic full-spectrum key light + cool icy rim over deep pine shadows (matches crystal_hires_raytrace.wgsl).
    let crisp_key = vec3<f32>(12.5, 11.8, 10.8) * spec_lobe_aa(d, l_key, 32.0, edge_var);
    let key_halo = vec3<f32>(2.2, 2.0, 1.85) * spec_lobe_aa(d, l_key, 6.5, edge_var) * 0.28;
    let cool_rim = vec3<f32>(2.4, 4.4, 7.6) * spec_lobe_aa(d, l_rim, 18.0, edge_var) * 0.95;
    let back_glint = vec3<f32>(1.6, 2.2, 3.4) * spec_lobe_aa(d, l_back, 10.0, edge_var) * 0.42;
    let ruby_rim = vec3<f32>(3.0, 0.42, 0.34) * spec_lobe_aa(d, vec3<f32>(0.73276, -0.38673, -0.55975), 14.0, edge_var) * 0.58;
    let emerald_rim = vec3<f32>(0.45, 2.8, 1.05) * spec_lobe_aa(d, vec3<f32>(-0.52, -0.68, -0.517), 12.0, edge_var) * 0.42;
    let pine_amb = vec3<f32>(0.012, 0.022, 0.018);
    return pine_amb + crisp_key + key_halo + cool_rim + back_glint + ruby_rim + emerald_rim;
  }

  if (studio == 4u) {
    // Gemini Neon: crisp white key + glowing red ("Merry") top rim & emerald green ("Christmas") lower rim.
    let crisp_key = vec3<f32>(12.0, 11.6, 11.2) * spec_lobe_aa(d, l_key, 32.0, edge_var);
    let neon_red = vec3<f32>(6.5, 0.45, 0.55) * spec_lobe_aa(d, vec3<f32>(-0.37198, 0.85024, -0.37198), 7.5, edge_var);
    let neon_green = vec3<f32>(0.42, 6.2, 1.85) * spec_lobe_aa(d, vec3<f32>(0.37878, -0.84414, -0.37878), 7.5, edge_var);
    let cool_edge = vec3<f32>(1.8, 2.8, 4.8) * spec_lobe_aa(d, l_rim, 16.0, edge_var) * 0.65;
    let amb = vec3<f32>(0.012, 0.016, 0.022);
    return amb + crisp_key + neon_red + neon_green + cool_edge;
  }

  // PBR Midnight Mitten (linear scene-referred HDR): bright >1.0 glints over cool twilight sky
  let sky_t = smoothstep(-0.25, 0.85, d.y);
  let sky = mix(vec3<f32>(0.05, 0.09, 0.20), vec3<f32>(0.58, 0.98, 1.85), sky_t);
  let key_spec = vec3<f32>(14.0, 10.2, 6.4) * spec_lobe_aa(d, l_key, 26.0, edge_var);
  let key_halo = vec3<f32>(2.4, 1.55, 0.88) * spec_lobe_aa(d, l_key, 4.2, edge_var) * 0.50;
  let rim_spec = vec3<f32>(2.8, 4.0, 6.4) * spec_lobe_aa(d, l_rim, 14.0, edge_var) * 1.15;
  let back_glint = vec3<f32>(1.8, 2.5, 3.8) * spec_lobe_aa(d, l_back, 6.0, edge_var) * 0.55;
  return sky * 0.85 + key_spec + key_halo + rim_spec + back_glint;
}

fn trace_crystal_ray(ro: vec3<f32>, rd: vec3<f32>) -> vec4<f32> {
  // Ray-sphere early out + advance ray start to bounding sphere entry (r = 1.15)
  let b_sph = dot(ro, rd);
  let c_sph = dot(ro, ro) - 1.15 * 1.15;
  let disc = b_sph * b_sph - c_sph;
  if (disc < 0.0) {
    return vec4<f32>(0.0);
  }
  let sqrt_disc = sqrt(disc);
  var t_enter = max(0.0, -b_sph - sqrt_disc - 0.02);
  var t_exit = -b_sph + sqrt_disc + 0.08;
  if (t_exit < 0.0) {
    return vec4<f32>(0.0);
  }

  // Exact thin-slab clip for flat feathery dendrite (|z| <= 0.085 * thick_s):
  // skips empty space above/below the crystal plane in O(1) instead of marching 64 steps.
  if (u.crystal_kind == 4u) {
    let hz = max(0.085 * u.dna0.y, 0.06);
    if (abs(rd.z) > 1e-4) {
      let inv_z = 1.0 / rd.z;
      let tz0 = (-hz - ro.z) * inv_z;
      let tz1 = (hz - ro.z) * inv_z;
      t_enter = max(t_enter, min(tz0, tz1) - 0.005);
      t_exit = min(t_exit, max(tz0, tz1) + 0.005);
    } else if (abs(ro.z) > hz) {
      return vec4<f32>(0.0);
    }
    if (t_enter > t_exit) {
      return vec4<f32>(0.0);
    }
  }

  var p = ro + rd * t_enter;
  var dir = rd;
  var inside = false;
  var throughput = vec3<f32>(1.0);
  var accum = vec3<f32>(0.0);
  var hit_any = false;
  var tir_hits = 0.0;
  var max_slope = 0.0;

  var bounces = 0;
  let slab_span = max(0.05, t_exit - t_enter);
  let is_hero = u.depth_fade <= 0.001 || u.depth_fade >= 0.99;
  let max_bounces = select(2, 3, is_hero);

  for (var bounce: i32 = 0; bounce < max_bounces; bounce = bounce + 1) {
    var t = 0.0;
    var hit = false;
    var film_mask = 0.0;
    let step_limit = select(36, 18, bounce > 0);

    for (var i: i32 = 0; i < step_limit; i = i + 1) {
      let cur = p + dir * t;
      let res = map_crystal(cur);
      let sdist = select(res.x, -res.x, inside);
      if (abs(sdist) < 0.0024) {
        p = cur;
        film_mask = res.y;
        hit = true;
        break;
      }
      t = t + max(sdist * 0.95, 0.0042);
      if ((bounce == 0 && t > slab_span) || t > 2.4 || (i > 3 && dot(cur, cur) > 1.69)) {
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
    bounces = bounces + 1;
    var n = calc_normal(p);
    if (inside) {
      n = -n;
    }

    let cos_i = clamp(dot(-dir, n), 0.0, 1.0);
    max_slope = max(max_slope, 1.0 - cos_i);

    // Analytic grazing/curvature variance estimate for reflection-only specular AA
    let edge_var = 0.065 + 0.22 * pow(1.0 - cos_i, 2.0) + f32(bounce) * 0.05;
    let r_dir = reflect(dir, n);

    // Material Mode 1: Opaque Silvery Metal (bright cloudless blue sky ambient + warm yellow sunlight highlights)
    if (u.material_mode == 1u) {
      var ao = 1.0;
      var sh = 1.0;
      if (is_hero) {
        ao = calc_ao_3d(p, n);
        sh = calc_soft_shadow_3d(p + n * 0.008, u.light_dir);
      } else {
        ao = clamp(1.0 - max(0.0, 0.032 - map_crystal(p + n * 0.032).x) * 12.0, 0.42, 1.0);
      }
      let env_sharp = eval_environment(r_dir, u.studio_mode, edge_var * 0.65);
      let sky_blue = mix(vec3<f32>(0.24, 0.54, 1.18), vec3<f32>(0.58, 0.88, 1.55), r_dir.y * 0.5 + 0.5);
      let sun_sharp = vec3<f32>(7.2, 5.8, 1.8) * spec_lobe_aa(r_dir, u.light_dir, 42.0, edge_var * 0.55);
      let sun_satin = vec3<f32>(2.4, 1.9, 0.55) * spec_lobe_aa(r_dir, u.light_dir, 7.5, edge_var + 0.14);
      let f0 = vec3<f32>(0.90, 0.94, 0.99);
      let x = clamp(1.0 - cos_i, 0.0, 1.0);
      let x5 = x * x * x * x * x;
      let fresnel = f0 + (vec3<f32>(1.0) - f0) * x5;
      let rim = pow(1.0 - cos_i, 2.8) * vec3<f32>(0.75, 1.15, 1.85) * ao;
      let spk = snow_sparkle_3d(p, n, -dir, u.light_dir, 46.0) * vec3<f32>(7.5, 6.2, 2.2) * sh;
      let col = (fresnel * (sky_blue * 0.95 + env_sharp * 0.25 + (sun_sharp + sun_satin) * mix(0.32, 1.0, sh))) * mix(0.42, 1.0, ao) + rim * 0.45 + spk;
      return vec4<f32>(col, 1.0);
    }

    // Material Mode 2: Opaque Matte White Powdered Snow in Bright Cloudless Sunlight (crisp sunlit ridges + deep blue sky shadows)
    if (u.material_mode == 2u) {
      var ao = 1.0;
      var sh = 1.0;
      if (is_hero) {
        ao = calc_ao_3d(p, n);
        sh = calc_soft_shadow_3d(p + n * 0.008, u.light_dir);
      } else {
        ao = clamp(1.0 - max(0.0, 0.032 - map_crystal(p + n * 0.032).x) * 12.0, 0.35, 1.0);
      }
      let ndl_raw = dot(n, u.light_dir);
      let key_diff = clamp((ndl_raw + 0.06) / 1.06, 0.0, 1.0);
      let ao_c = pow(clamp(ao, 0.0, 1.0), 1.45);
      let sun_col = vec3<f32>(0.76, 0.72, 0.62);
      let sky_gi = mix(vec3<f32>(0.06, 0.17, 0.44), vec3<f32>(0.14, 0.30, 0.62), n.y * 0.5 + 0.5);
      let sss_rim = pow(1.0 - cos_i, 2.8) * (0.25 + 0.55 * max(0.0, dot(-dir, -u.light_dir) * 0.5 + 0.5)) * vec3<f32>(0.42, 0.52, 0.72);
      let spk = snow_sparkle_3d(p, n, -dir, u.light_dir, 60.0) * vec3<f32>(3.4, 3.2, 2.8) * (0.15 + 0.85 * sh);
      let albedo = vec3<f32>(0.96, 0.98, 1.00);
      let direct = albedo * sun_col * key_diff * mix(0.06, 1.0, sh) * mix(0.24, 1.0, ao_c);
      let indirect = albedo * sky_gi * mix(0.32, 1.0, ao_c);
      return vec4<f32>(direct + indirect + sss_rim * 0.22 + spk, 1.0);
    }

    let n1 = select(1.0, N_GREEN, inside);
    let n2 = select(N_GREEN, 1.0, inside);
    let eta = n1 / n2;

    let f_refl = fresnel_schlick(cos_i, n1, n2);

    // Sinc-damped thin-film interference inside pinched air cavities (zero candystriping!)
    if (film_mask > 0.05 && u.studio_mode != 2u) {
      let gap_nm = 230.0 + film_mask * 520.0;
      let d_grad_nm = 90.0 + (1.0 - cos_i) * 420.0;
      let tf_col = thin_film_rgb_aa(gap_nm, cos_i, d_grad_nm) * film_mask * 1.9;
      accum = accum + throughput * tf_col;
    }

    // Add Fresnel reflection contribution (with specular AA + subtle crevice AO)
    let refl_env = eval_environment(r_dir, u.studio_mode, edge_var);
    var shade_mul = vec3<f32>(1.0);
    if (bounce == 0 && !inside && u.studio_mode != 2u) {
      let ao = calc_ao_3d(p, n);
      shade_mul = mix(vec3<f32>(0.42, 0.55, 0.82), vec3<f32>(1.0), ao);
      throughput = throughput * mix(vec3<f32>(0.64, 0.77, 0.95), vec3<f32>(1.0), ao);
      let ice_spk = snow_sparkle_3d(p, n, -dir, u.light_dir, 42.0) * vec3<f32>(3.8, 4.2, 5.0) * ao * (1.0 + u.bell_pulse * 0.55);
      accum = accum + throughput * ice_spk;
    }
    accum = accum + throughput * f_refl * refl_env * select(1.18, 0.82, inside) * shade_mul;

    // Smooth critical-angle TIR feathering (prevents single-pixel critical-angle popping)
    let sin2_t = eta * eta * max(0.0, 1.0 - cos_i * cos_i);
    let tir_blend = smoothstep(0.955, 1.005, sin2_t);
    let t_dir = refract(dir, n, eta);
    if (tir_blend > 0.99 || dot(t_dir, t_dir) < 0.0001) {
      tir_hits = tir_hits + 1.0;
      dir = normalize(r_dir);
      p = p + n * 0.0032;
      throughput = throughput * 0.96;
    } else {
      if (bounce == 0 && (1.0 - cos_i) > 0.35 && u.studio_mode != 2u) {
        let t_r = refract(dir, n, 1.0 / N_RED);
        let t_b = refract(dir, n, 1.0 / N_BLUE);
        let env_r = eval_environment(normalize(t_r), u.studio_mode, edge_var + 0.04).r;
        let env_b = eval_environment(normalize(t_b), u.studio_mode, edge_var + 0.04).b;
        accum = accum + throughput * (1.0 - f_refl) * vec3<f32>(env_r * 0.20, 0.0, env_b * 0.25);
      }
      if (tir_blend > 0.02) {
        // Blend partial internal reflection near critical angle
        accum = accum + throughput * tir_blend * refl_env * 0.55;
        tir_hits = tir_hits + tir_blend;
      }
      dir = normalize(t_dir);
      inside = !inside;
      p = p - n * 0.0032;
      throughput = throughput * (1.0 - f_refl) * (1.0 - tir_blend * 0.45) * 0.985;
    }
  }

  if (!hit_any) {
    return vec4<f32>(0.0);
  }

  // Bentley Silver Plate: crisp bright-field contrast where steep/TIR edges stay ink-bright white on dark
  if (u.studio_mode == 2u) {
    let edge = clamp(tir_hits * 0.55 + pow(max_slope, 1.6) * 0.9, 0.0, 1.0);
    let lum = dot(accum, vec3<f32>(0.33, 0.34, 0.33));
    let out_val = mix(lum * 0.45, 1.15, edge * 0.85);
    return vec4<f32>(vec3<f32>(out_val), clamp(0.18 + edge * 0.82, 0.0, 1.0));
  }

  // Natural alpha: pure ice with stronger jewel-like presence on edges & sunlit glints
  let lum = max(accum.r, max(accum.g, accum.b));
  let alpha = clamp(0.18 + tir_hits * 0.34 + pow(max_slope, 1.9) * 0.58 + lum * 0.30, 0.0, 1.0);
  return vec4<f32>(accum, alpha);
}

// Rotate vector v by unit quaternion q = (x, y, z, w)
fn rotate_by_quat(v: vec3<f32>, q: vec4<f32>) -> vec3<f32> {
  let u = q.xyz;
  let t = 2.0 * cross(u, v);
  return v + q.w * t + cross(u, t);
}

fn shade_sample(uv: vec2<f32>, aspect: f32, ro: vec3<f32>, q: vec4<f32>) -> vec4<f32> {
  let ndc = vec2<f32>((uv.x * 2.0 - 1.0) * aspect, (uv.y * 2.0 - 1.0)) - u.offset_ndc;
  let ray_dir = normalize(vec3<f32>(ndc * 0.62, -1.0));
  let rd = rotate_by_quat(ray_dir, q);

  let res = trace_crystal_ray(ro, rd);
  let df = select(clamp(u.depth_fade, 0.0, 1.0), 1.0, u.depth_fade <= 0.001);
  let fade_gate = select(1.0, smoothstep(0.0, 0.14, df), u.depth_fade > 0.001);
  let focus_dim = smoothstep(0.0, 0.48, df);
  let out_a = select(res.a * df, select(0.0, mix(0.22, 1.0, focus_dim) * fade_gate, res.a > 0.01), u.material_mode != 0u);
  let rgb_mul = select(mix(0.25, 1.0, df), mix(0.28, mix(0.78, 1.0, df), focus_dim), u.material_mode != 0u);
  return vec4<f32>(max(apply_flake_tint(res.rgb * rgb_mul, u.tint), vec3<f32>(0.0)), out_a);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let px = vec2<f32>(1.0) / max(u.resolution, vec2<f32>(1.0));
  // Hoist per-flake invariant camera origin & quaternion out of SSAA samples.
  let q = normalize(u.rot_quat);
  let ro = rotate_by_quat(vec3<f32>(0.0, 0.0, 2.35 / max(u.crystal_scale, 0.12)), q);

  var sum = vec4<f32>(0.0);
  if (u.ssaa_samples >= 8u) {
    // 8x low-discrepancy rotated-grid / Halton pattern — eliminates sharp specular & edge aliasing
    let offsets = array<vec2<f32>, 8>(
      vec2<f32>(-0.375, -0.125), vec2<f32>( 0.125, -0.375),
      vec2<f32>( 0.375,  0.125), vec2<f32>(-0.125,  0.375),
      vec2<f32>(-0.250,  0.250), vec2<f32>( 0.250,  0.250),
      vec2<f32>( 0.250, -0.250), vec2<f32>(-0.250, -0.250),
    );
    for (var i: i32 = 0; i < 8; i = i + 1) {
      sum = sum + shade_sample(in.uv + offsets[i] * px, aspect, ro, q);
    }
    sum = sum * 0.125;
  } else if (u.ssaa_samples >= 4u) {
    // 4x Rotated-Grid Supersampling (RGSS) — zero TAA ghosting on fine facets!
    let o0 = vec2<f32>( 0.125,  0.375) * px;
    let o1 = vec2<f32>( 0.375, -0.125) * px;
    let o2 = vec2<f32>(-0.125, -0.375) * px;
    let o3 = vec2<f32>(-0.375,  0.125) * px;
    let s0 = shade_sample(in.uv + o0, aspect, ro, q);
    if (s0.a <= 0.001 && u.crystal_kind == 4u) {
      sum = s0;
    } else {
      sum = s0
          + shade_sample(in.uv + o1, aspect, ro, q)
          + shade_sample(in.uv + o2, aspect, ro, q)
          + shade_sample(in.uv + o3, aspect, ro, q);
      sum = sum * 0.25;
    }
  } else if (u.ssaa_samples >= 2u) {
    let s0 = shade_sample(in.uv + vec2<f32>(-0.25,  0.25) * px, aspect, ro, q);
    let s1 = shade_sample(in.uv + vec2<f32>( 0.25, -0.25) * px, aspect, ro, q);
    sum = (s0 + s1) * 0.5;
  } else {
    sum = shade_sample(in.uv, aspect, ro, q);
  }

  // Output linear scene-referred HDR (tone mapped + glint-bloomed by shaders/post_hdr.wgsl)
  return vec4<f32>(max(sum.rgb, vec3<f32>(0.0)), sum.a);
}
