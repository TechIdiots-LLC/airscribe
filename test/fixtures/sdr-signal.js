// Made-up dongle samples for the SDR tests: FM or AM stations at offsets, in hiss, as unsigned bytes
import { SAMPLE_RATE } from '../../src/sdr/dsp.js';

/** A seeded random number, so a test hears the same hiss each run. */
export function random(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {object} o - What's on the air.
 * @param {number} o.ms - How long.
 * @param {{offsetHz: number, from?: number, to?: number, level?: number, mod?: string, devHz?: number,
 *   audio?: (t: number) => number, toneHz?: number}[]} o.stations - Each between `from` and `to` ms.
 * @param {number} [o.noise] - The hiss's level.
 * @param {number} [o.seed] - For the hiss.
 * @returns {Uint8Array} Interleaved I and Q bytes.
 */
export function iq({ ms, stations, noise = 0.02, seed = 1 }) {
  const n = Math.round((SAMPLE_RATE * ms) / 1000);
  const out = new Uint8Array(n * 2);
  const rnd = random(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const phase = stations.map(() => 0);
  for (let k = 0; k < n; k++) {
    const t = k / SAMPLE_RATE;
    let re = noise * gauss();
    let im = noise * gauss();
    stations.forEach((s, j) => {
      const at = t * 1000;
      if (at < (s.from ?? 0) || at >= (s.to ?? Infinity)) return;
      const a = (s.audio ?? ((x) => Math.sin(2 * Math.PI * 1000 * x)))(t);
      const level = s.level ?? 0.3;
      if (s.mod === 'AM') {
        const amp = level * (1 + 0.6 * a);
        const w = 2 * Math.PI * s.offsetHz * t;
        re += amp * Math.cos(w);
        im += amp * Math.sin(w);
      } else {
        const tone = s.toneHz ? 0.15 * Math.sin(2 * Math.PI * s.toneHz * t) : 0;
        phase[j] += (2 * Math.PI * (s.offsetHz + (s.devHz ?? 2500) * (0.85 * a + tone))) / SAMPLE_RATE;
        re += level * Math.cos(phase[j]);
        im += level * Math.sin(phase[j]);
      }
    });
    out[2 * k] = Math.max(0, Math.min(255, Math.round(127.4 + re * 128)));
    out[2 * k + 1] = Math.max(0, Math.min(255, Math.round(127.4 + im * 128)));
  }
  return out;
}

/** Speech-like audio: a few tones that wander, with gaps between words. */
export const talk = (t) => {
  const word = Math.floor(t * 3) % 4 !== 3;
  return word ? 0.5 * Math.sin(2 * Math.PI * (500 + 300 * Math.sin(t * 7)) * t) + 0.3 * Math.sin(2 * Math.PI * 1400 * t) : 0;
};
