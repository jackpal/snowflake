// Procedural nocturnal dark knitted-wool & bokeh backdrop (Midnight Mitten).
// Shared by all lighting studios; keeps mean luminance low for OLED & ice contrast.

struct BackdropUniforms {
  resolution: vec2<f32>,
  time_phase: f32,
  studio_mode: u32, // 0 = Midnight Mitten, 1 = Libbrecht Dark-Field, 2 = Bentley Silver Plate, 3 = Christmas Tree Bokeh
  light_dir: vec3<f32>,
  bell_pulse: f32, // 0..1 soft pulse synced to synthesized bell strikes
  bg_zoom: f32,    // dolly zoom factor (default 1.0)
  bg_pan_x: f32,   // horizontal pan offset (default 0.0)
  pad0: f32,
  pad1: f32,
};

@group(0) @binding(0) var<uniform> u: BackdropUniforms;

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

fn hash21(p: vec2<f32>) -> f32 {
  var q = fract(p * vec2<f32>(123.34, 456.21));
  q = q + dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn soft_bokeh(uv: vec2<f32>, aspect: f32, seed: f32, time: f32) -> f32 {
  var acc = 0.0;
  for (var i: i32 = 0; i < 14; i = i + 1) {
    let fi = f32(i);
    let h1 = hash21(vec2<f32>(fi * 1.13 + seed, 7.1));
    let h2 = hash21(vec2<f32>(fi * 2.71 + seed, 19.3));
    let h3 = hash21(vec2<f32>(fi * 3.91 + seed, 31.7));
    let speed = 0.012 + h3 * 0.024;
    let cx = fract(h1 + sin(time * 0.25 + fi) * 0.03);
    let cy = fract(h2 - time * speed);
    let dvec = vec2<f32>((uv.x - cx) * aspect, uv.y - cy);
    let rad = 0.025 + h3 * 0.075;
    let d = length(dvec) / rad;
    let disc = smoothstep(1.0, 0.62, d) * (0.35 + 0.65 * smoothstep(0.0, 0.9, d));
    acc = acc + disc * (0.04 + 0.09 * (1.0 - h3));
  }
  return acc;
}

fn christmas_tree_bokeh(uv: vec2<f32>, aspect: f32, time: f32) -> vec3<f32> {
  let p = vec2<f32>((uv.x - 0.5) * aspect, uv.y - 0.5);

  // Rich velvety midnight pine wash — bright enough for cozy depth, dark enough for bright ice glints
  let top_wash = vec3<f32>(0.006, 0.013, 0.022);
  let bot_wash = vec3<f32>(0.010, 0.028, 0.016);
  var col = mix(bot_wash, top_wash, smoothstep(-0.55, 0.55, p.y));

  // Subtle out-of-focus evergreen bough mottling
  let bough_a = sin(p.x * 2.6 + p.y * 1.9 + 0.5) * cos(p.y * 3.1 - p.x * 1.4);
  let bough_b = sin(p.x * 4.3 - p.y * 2.7 + 1.8);
  let boughs = clamp(0.5 + 0.35 * bough_a + 0.15 * bough_b, 0.0, 1.0);
  col = col + vec3<f32>(0.007, 0.026, 0.012) * boughs;

  // Warm vintage C9 glass Christmas bulb palette (no white — white belongs to the snowflakes)
  let palette = array<vec3<f32>, 5>(
    vec3<f32>(1.55, 0.14, 0.08), // Warm Crimson Red
    vec3<f32>(1.60, 0.58, 0.06), // Warm Amber Orange
    vec3<f32>(1.52, 0.92, 0.10), // Vintage Honey Gold
    vec3<f32>(0.14, 1.05, 0.24), // Deep Emerald Green
    vec3<f32>(0.16, 0.34, 1.25), // Classic Cobalt Blue
  );

  // Five sparse, out-of-focus classic glass ornaments scattered at varied depths (no fake specular highlight)
  let orn_pos = array<vec2<f32>, 5>(
    vec2<f32>(-0.62,  0.22),
    vec2<f32>(-0.22, -0.26),
    vec2<f32>( 0.08,  0.24),
    vec2<f32>( 0.56, -0.10),
    vec2<f32>( 0.34, -0.34),
  );
  let orn_rad = array<f32, 5>(0.185, 0.130, 0.100, 0.165, 0.115);
  let orn_col = array<vec3<f32>, 5>(
    vec3<f32>(0.34, 0.032, 0.038), // Classic Christmas Red
    vec3<f32>(0.032, 0.22, 0.075), // Classic Christmas Green
    vec3<f32>(0.36, 0.25,  0.045), // Warm Gold
    vec3<f32>(0.035, 0.075, 0.28), // Dark Blue
    vec3<f32>(0.24, 0.26,  0.30),  // Silver
  );
  for (var k: i32 = 0; k < 5; k = k + 1) {
    let op = vec2<f32>(orn_pos[k].x * aspect * 0.90, orn_pos[k].y);
    let orad = orn_rad[k];
    let rel = (p - op) / orad;
    let od = length(rel);
    if (od < 1.15) {
      let edge = smoothstep(1.08, 0.72, od);
      // Pure soft out-of-focus glass sphere falloff (subtle depth shading, no specular hotspot)
      let z_sph = sqrt(max(0.0, 1.0 - min(od * od, 1.0)));
      let shade = 0.58 + 0.42 * z_sph;
      let glass = orn_col[k] * shade;
      col = mix(col, glass, edge * 0.68);
    }
  }

  // Two U-shaped garlands crossing near center to form a classic W-shape
  let half_w = aspect * 0.52;
  for (var s: i32 = 0; s < 2; s = s + 1) {
    let fs = f32(s);
    let u_center = select(-0.46, 0.46, s == 1) * half_w;
    let u_span = half_w * 0.60; // slight overlap across x=0 creates the crossing W center peak
    let bottom_y = select(-0.26, -0.24, s == 1);
    let arch = select(0.56, 0.54, s == 1);
    let n_bulbs = 12;

    for (var i: i32 = 0; i < n_bulbs; i = i + 1) {
      let fi = f32(i);
      let seed = fs * 31.7 + fi;
      let h1 = hash21(vec2<f32>(seed * 1.37 + 2.1, 13.7));
      let h2 = hash21(vec2<f32>(seed * 2.53 + 5.9, 29.3));
      let h3 = hash21(vec2<f32>(seed * 3.89 + 8.3, 41.1));
      let h4 = hash21(vec2<f32>(seed * 5.17 + 1.7, 59.9));

      // Evenly spaced along each U-shaped parabola: y = bottom_y + arch * gu^2
      let t = (fi + 0.35 + h1 * 0.30) / f32(n_bulbs);
      let gu = t * 2.0 - 1.0; // [-1, +1] (renamed from u so global uniform u stays visible)
      let px = u_center + gu * u_span;
      let curve_y = bottom_y + arch * (gu * gu);
      let py = curve_y + (h2 * 2.0 - 1.0) * 0.016;

      let rate = 0.48 + h4 * 1.10;
      let wave = 0.5 + 0.5 * sin(time * rate + seed * 2.39996);
      let blink = smoothstep(0.28, 0.54, wave);
      if (blink < 0.002) { continue; }
      let rad = 0.062 + (h3 - 0.5) * 0.012;
      let diff = p - vec2<f32>(px, py);
      let d2 = dot(diff, diff) / (rad * rad);
      if (d2 > 14.0) { continue; }
      let d = sqrt(d2);
      let disc = smoothstep(1.0, 0.66, d) * (0.42 + 0.58 * smoothstep(0.0, 0.88, d));
      let halo = exp(-d * 1.75) * 0.20;

      let c_idx = (s * 2 + i) % 5;
      let bulb_col = palette[c_idx];
      let pulse_boost = 1.0 + u.bell_pulse * 0.55;
      let bright = (0.135 + 0.030 * h3) * blink * pulse_boost;
      col = col + bulb_col * (disc * bright + halo * bright * 0.58);
    }
  }

  // Gentle vignette so edges stay calm behind UI chrome
  let vign = smoothstep(1.48, 0.22, length(p));
  return col * (0.58 + 0.42 * vign);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let aspect = u.resolution.x / max(u.resolution.y, 1.0);
  let bg_zoom = select(1.0, u.bg_zoom, u.bg_zoom > 0.01);
  let uv = (in.uv - vec2<f32>(0.5)) / bg_zoom + vec2<f32>(0.5) + vec2<f32>(u.bg_pan_x, 0.0);
  let p = vec2<f32>((uv.x - 0.5) * aspect, uv.y - 0.5);

  if (u.studio_mode == 3u) {
    return vec4<f32>(christmas_tree_bokeh(uv, aspect, u.time_phase), 1.0);
  }

  if (u.studio_mode == 1u) {
    // Libbrecht Dark-Field: deep condenser stop with vivid opposing sapphire & rose-gold pools
    let r = length(p);
    let glow_blue = vec3<f32>(0.08, 0.30, 0.85) * exp(-1.8 * length(p - vec2<f32>(-0.36, 0.22)));
    let glow_rose = vec3<f32>(0.72, 0.18, 0.34) * exp(-2.0 * length(p - vec2<f32>(0.38, -0.18)));
    let col = vec3<f32>(0.020, 0.028, 0.058) + (glow_blue + glow_rose) * 0.85 * smoothstep(1.45, 0.12, r);
    return vec4<f32>(col, 1.0);
  }

  if (u.studio_mode == 2u) {
    // Bentley Silver Plate: crisp archival slate-silver mount with radial plate illumination
    let r = length(p);
    let vign = smoothstep(1.30, 0.05, r);
    let col = vec3<f32>(0.055, 0.062, 0.074) + vec3<f32>(0.20, 0.22, 0.25) * vign;
    return vec4<f32>(col, 1.0);
  }

  // Midnight Mitten: rich velvety indigo-charcoal + visible defocused wool knit + warm/cool bokeh
  let knit_u = p.x * 16.0;
  let knit_v = p.y * 12.0 + sin(knit_u * 3.14159) * 0.18;
  let strand_a = 0.5 + 0.5 * sin(knit_u * 2.0 + sin(knit_v * 1.5));
  let strand_b = 0.5 + 0.5 * cos(knit_v * 2.4 - sin(knit_u * 1.2));
  let wool = (strand_a * 0.55 + strand_b * 0.45);
  let wool_env = smoothstep(0.28, -0.55, p.y) * smoothstep(1.30, 0.18, length(p));

  let base = mix(
    vec3<f32>(0.022, 0.036, 0.078),
    vec3<f32>(0.052, 0.084, 0.165),
    smoothstep(-0.6, 0.65, uv.y - 0.5)
  );
  let wool_col = vec3<f32>(0.058, 0.072, 0.118) * (0.45 + 0.55 * wool) * wool_env;
  let warm_wash = vec3<f32>(0.48, 0.27, 0.11) * exp(-2.2 * length(p - vec2<f32>(0.44, 0.36))) * 0.65;
  let cool_wash = vec3<f32>(0.14, 0.30, 0.60) * exp(-2.0 * length(p - vec2<f32>(-0.42, 0.28))) * 0.75;
  let bokeh = soft_bokeh(uv, aspect, 1.3, u.time_phase) * vec3<f32>(0.95, 1.35, 2.15)
            + soft_bokeh(uv, aspect, 9.7, u.time_phase * 0.7) * vec3<f32>(2.05, 1.42, 0.80) * 0.65;

  let col = base + wool_col + warm_wash + cool_wash + bokeh;
  return vec4<f32>(col, 1.0);
}
