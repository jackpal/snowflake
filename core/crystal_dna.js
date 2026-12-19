/**
 * Deterministic 64-bit seed -> 3D Snowflake DNA parameters (Approach A: Parametric 3D SDF).
 * 11 categorically distinct 3D crystal morphologies covering the Nakaya & Bentley/Libbrecht taxonomy.
 * Zero compute cost, zero extra VRAM, infinite unique 3D crystals ("no two alike").
 */

import { SeededRng } from './prng.js';

export const HABITS = [
  { kind: 0, code: 'P1b', name: 'Stepped Cavity Plate', desc: 'Hexagonal prism terraces with pinched air cavities & thin-film interference.' },
  { kind: 1, code: 'C1f', name: 'Hollow Hexagonal Column', desc: 'Elongated prism with stepped conical hollow cavities from both ends.' },
  { kind: 2, code: 'CP1a', name: 'Capped Hollow Column', desc: 'Two-stage crystal: hollow column capped by wide hexagonal end plates.' },
  { kind: 3, code: 'C2a', name: 'Bullet Rosette', desc: 'Radiating hollow hexagonal bullets grown from a single frozen embryo.' },
  { kind: 4, code: 'P1f', name: 'Feathery Fernlike Dendrite', desc: 'Slender ridged spines, 60° secondary plumes & tertiary barbules.' },
  { kind: 5, code: 'P1e', name: 'Broad-Branched Sector Star', desc: 'Wide overlapping leaf-like blades, crisp faceted ribs & gem-like internal pockets.' },
  { kind: 6, code: 'P6', name: '12-Branched Twin Star', desc: 'Two 6-fold stellar crystals fused 30° offset on the same basal plane.' },
  { kind: 7, code: 'CP1b', name: 'Double Plate', desc: 'Two parallel hexagonal plates linked by a slender central column.' },
  { kind: 8, code: 'P1a', name: 'Triangular Crystal', desc: 'Classic asymmetric habit: 3 long sides and 3 short sides with terraced bands.' },
  { kind: 9, code: 'P7b', name: 'Spatial Radiating Dendrite', desc: 'True 3D multi-plane crystal with basal arms and tilted out-of-plane branches.' },
  { kind: 10, code: 'R1', name: 'Plate-Tipped Rimed Star', desc: 'Multi-stage history: stellar arms capped with hex plates & frozen rime droplets.' },
];

export const STAR_HABIT_KINDS = [4, 5, 6, 9, 10];
export const SCULPTURAL_HABIT_KINDS = [0, 1, 2, 3, 7, 8];
export const SCULPTURAL_KIND_SET = new Set(SCULPTURAL_HABIT_KINDS);

function pickFrom(arr, rng = null) {
  if (!arr.length) return 4;
  const idx = rng ? rng.nextInt(0, arr.length - 1) :
                    Math.floor(Math.random() * arr.length);
  return arr[idx];
}

/**
 * Compile a seed (integer or string) + optional forced habit kind into a
 * GPU-ready DNA struct matching RenderUniforms.dna0 / dna1 (2 x vec4<f32>).
 * When forcedKind is omitted, weights ~78% toward lacy star habits.
 */
export function generateCrystalDna(seed, forcedKind = null) {
  const seedBig = typeof seed === 'bigint' ? seed : BigInt(seed);
  const rng = new SeededRng(seedBig);
  let habit;
  if (forcedKind !== null) {
    habit = HABITS.find((h) => h.kind === forcedKind) || HABITS[0];
  } else {
    const pool =
        rng.nextFloat() < 0.78 ? STAR_HABIT_KINDS : SCULPTURAL_HABIT_KINDS;
    const pickedKind = pickFrom(pool, rng);
    habit = HABITS.find((h) => h.kind === pickedKind) || HABITS[4];
  }

  const r = (lo, hi) => lo + rng.nextFloat() * (hi - lo);

  // dna0 = (core_radius, arm_thickness, cavity_scale, branch_density)
  // dna1 = (branch_spread, taper_power, seed_phase, asym_strength)
  const dna0 = [
    r(0.72, 1.28),  // core / shaft radius multiplier
    r(0.70, 1.35),  // basal plate / wall thickness multiplier
    r(0.58, 1.38),  // cavity / hollow depth multiplier
    r(0.55, 1.45),  // branch count / density factor
  ];
  const dna1 = [
    r(0.65, 1.40),  // secondary branch spread / length factor
    r(0.48, 1.45),  // fern envelope taper power
    r(0.0, 100.0),  // deterministic per-branch variation phase
    r(0.0, 1.0),    // subtle micro-variation parameter
  ];

  const seedHex = (seedBig & 0xffffffffn).toString(16).toUpperCase().padStart(8, '0');
  return {
    seed: seedBig,
    seedHex,
    habit,
    dna0,
    dna1,
  };
}

/**
 * Generate a random lacy star crystal DNA, avoiding any habit kinds in
 * `excluding`.
 */
export function generateRandomStarDna(excluding = null) {
  const avail = excluding ? STAR_HABIT_KINDS.filter((k) => !excluding.has(k)) :
                            STAR_HABIT_KINDS;
  const pick = pickFrom(avail.length > 0 ? avail : STAR_HABIT_KINDS);
  return generateCrystalDna(randomCrystalSeed(), pick);
}

/**
 * Mood-aware crystal casting for Stage choreography: weighted ~82% toward lacy
 * star habits and deduplicated against currently active habit kinds.
 */
export function generateCrystalDnaForMood(
    mood = '',
    slotRank = 0,
    allowSculptural = true,
    excluding = null,
) {
  if (typeof mood === 'string' && mood.startsWith('wtk_')) {
    // We Three Kings: blazing 12-branched twin star (6) + 3 distinct
    // sculptural/3D gifts (Capped Hollow Column 2, Double Plate 7, Spatial
    // Radiating Dendrite 9) + lacy stars.
    const cast = [6, 2, 7, 9, 10, 4, 5];
    return generateCrystalDna(
        randomCrystalSeed(), cast[Math.abs(slotRank) % cast.length]);
  }

  let preferredStars;
  switch (mood) {
    case 'stillness':
    case 'lullaby':
      preferredStars = [4, 5, 10, 6];
      break;
    case 'clockwork':
      preferredStars = [6, 4, 9, 5];
      break;
    case 'cathedral':
      preferredStars = [5, 6, 9, 10, 4];
      break;
    default:
      preferredStars = STAR_HABIT_KINDS;
      break;
  }

  const useSculptural = allowSculptural && Math.random() < 0.18;
  const pool = useSculptural ? SCULPTURAL_HABIT_KINDS : preferredStars;
  const avail = excluding ? pool.filter((k) => !excluding.has(k)) : pool;
  const pick = pickFrom(avail.length > 0 ? avail : STAR_HABIT_KINDS);
  return generateCrystalDna(randomCrystalSeed(), pick);
}

/** Generate a fresh random 32-bit crystal seed as BigInt. */
export function randomCrystalSeed() {
  return BigInt((Math.random() * 0xffffffff) >>> 0);
}
