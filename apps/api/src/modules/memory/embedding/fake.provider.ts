import { createHash } from 'node:crypto';
import type { EmbeddingProvider } from './provider.js';

/**
 * A deterministic, network-free embedding. The SAME text always yields the SAME
 * unit vector, so tests/CI are reproducible and dev works offline. NOT semantic
 * — it only hashes text into a seeded pseudo-random direction; recall quality is
 * the real provider's job. Used whenever no API key is set (or EMBEDDING_PROVIDER=fake).
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions: number;
  /** In-process, network-free — safe for private memories (#112). */
  readonly isThirdParty = false;

  constructor(dimensions: number) {
    this.dimensions = dimensions;
  }

  private vector(text: string): number[] {
    // Seed a small xorshift PRNG from a stable hash of the text, then draw
    // `dimensions` values and L2-normalize so every vector is a unit vector
    // (cosine distance behaves well).
    const seed = createHash('sha256').update(text).digest();
    let s0 = seed.readUInt32LE(0) || 1;
    let s1 = seed.readUInt32LE(4) || 1;
    const next = (): number => {
      // xorshift128-ish; returns a float in [-1, 1).
      let x = s0;
      const y = s1;
      s0 = y;
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= y ^ (y >>> 26);
      s1 = x >>> 0;
      return ((s1 >>> 0) / 0xffffffff) * 2 - 1;
    };

    const out = new Array<number>(this.dimensions);
    let norm = 0;
    for (let i = 0; i < this.dimensions; i++) {
      const v = next();
      out[i] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < this.dimensions; i++) out[i]! /= norm;
    return out;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.vector(t));
  }
}
