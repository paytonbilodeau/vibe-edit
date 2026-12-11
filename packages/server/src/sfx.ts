import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

/**
 * Procedural, copyright-free sound effects. Deterministic (seeded noise), so the same bytes
 * are produced on every machine. Gentle by design: no bells, no dings, peaks at or below -12 dBFS.
 */

const SR = 48000;

export interface SfxInfo {
  id: string;
  name: string;
  category: string;
  durationSec: number;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Chamberlin state-variable filter; cutoff may change per sample. */
function svf(input: Float32Array, cutoff: (i: number) => number, q: number, mode: "lp" | "bp" | "hp"): Float32Array {
  const out = new Float32Array(input.length);
  let low = 0;
  let band = 0;
  for (let i = 0; i < input.length; i++) {
    const f = 2 * Math.sin((Math.PI * Math.min(cutoff(i), SR / 6)) / SR);
    low += f * band;
    const high = input[i] - low - q * band;
    band += f * high;
    out[i] = mode === "lp" ? low : mode === "bp" ? band : high;
  }
  return out;
}

function noise(n: number, seed: number): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = r() * 2 - 1;
  return out;
}

function normalize(x: Float32Array, peakDb: number): Float32Array {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const g = peak > 0 ? 10 ** (peakDb / 20) / peak : 0;
  return x.map((v) => v * g);
}

const SOUNDS: Record<string, SfxInfo & { make: () => Float32Array }> = {
  "subtle-click": {
    id: "subtle-click", name: "Subtle click", category: "ui", durationSec: 0.03,
    make: () => {
      const n = Math.round(0.03 * SR);
      const x = svf(noise(n, 11), () => 3500, 0.7, "bp");
      return normalize(x.map((v, i) => v * Math.exp(-i / (0.0025 * SR))), -14);
    },
  },
  "soft-whoosh": {
    id: "soft-whoosh", name: "Soft whoosh", category: "transition", durationSec: 0.6,
    make: () => {
      const n = Math.round(0.6 * SR);
      const x = svf(noise(n, 22), (i) => 300 + 2200 * Math.sin((Math.PI * i) / n), 0.9, "bp");
      return normalize(x.map((v, i) => v * Math.sin((Math.PI * i) / n) ** 2), -15);
    },
  },
  "paper-slide": {
    id: "paper-slide", name: "Paper slide", category: "foley", durationSec: 0.35,
    make: () => {
      const n = Math.round(0.35 * SR);
      const x = svf(noise(n, 33), () => 2400, 1.2, "bp");
      return normalize(
        x.map((v, i) => {
          const t = i / SR;
          const env = Math.min(1, t / 0.03) * Math.exp(-Math.max(0, t - 0.05) / 0.12);
          return v * env * (0.75 + 0.25 * Math.sin(2 * Math.PI * 38 * t));
        }),
        -16,
      );
    },
  },
  pop: {
    id: "pop", name: "Pop", category: "emphasis", durationSec: 0.09,
    make: () => {
      const n = Math.round(0.09 * SR);
      const x = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        phase += (2 * Math.PI * (180 + 420 * Math.exp(-t / 0.012))) / SR;
        x[i] = Math.sin(phase) * Math.exp(-t / 0.022) * Math.min(1, i / 48);
      }
      return normalize(x, -13);
    },
  },
  "subtle-tick": {
    id: "subtle-tick", name: "Subtle tick", category: "ui", durationSec: 0.02,
    make: () => {
      const n = Math.round(0.02 * SR);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = Math.sin((2 * Math.PI * 2200 * i) / SR) * Math.exp(-i / (0.003 * SR)) * Math.min(1, i / 24);
      return normalize(x, -18);
    },
  },
};

export function sfxCatalog(): SfxInfo[] {
  return Object.values(SOUNDS).map(({ id, name, category, durationSec }) => ({ id, name, category, durationSec }));
}

export function encodeWav(samples: Float32Array, sampleRate = SR): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Write any missing WAVs into dir and return the catalog with file paths. */
export async function ensureSfx(dir: string): Promise<Array<SfxInfo & { filePath: string }>> {
  await fs.mkdir(dir, { recursive: true });
  const out = [];
  for (const s of Object.values(SOUNDS)) {
    const filePath = path.join(dir, `${s.id}.wav`);
    if (!existsSync(filePath)) await fs.writeFile(filePath, encodeWav(s.make()));
    out.push({ id: s.id, name: s.name, category: s.category, durationSec: s.durationSec, filePath });
  }
  return out;
}
