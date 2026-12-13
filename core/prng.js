/**
 * Deterministic 64-bit SplitMix64 PRNG using BigInt (bit-exact across all JS engines).
 */

const MASK64 = 0xffffffffffffffffn;

export class SeededRng {
  /** @param {bigint | number | string} seed */
  constructor(seed) {
    this.state = BigInt(seed) & MASK64;
  }

  /** Returns next u64 as BigInt. */
  nextU64() {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }

  /** Returns next u32. */
  nextU32() {
    return Number((this.nextU64() >> 32n) & 0xffffffffn) >>> 0;
  }

  /** Returns uniform float in [0, 1). */
  nextFloat() {
    return this.nextU32() / 0x100000000;
  }

  /** Returns uniform integer in [min, max] inclusive. */
  nextInt(min, max) {
    const span = max - min + 1;
    return min + (this.nextU32() % span);
  }
}
