/**
 * Morse code in a transmission: a repeater's or a club station's ID, one steady tone keyed on and off. Speech
 * models can't read it, so it's decoded here from the clip (docs/transcription.md#morse-code).
 *
 * The audio is brought down to 8 kHz and the strongest pure tone between 300 and 1500 Hz found. That tone is
 * mixed down and low-passed, and a millisecond is "on" while the tone is loud and most of the sound there is:
 * speech and hiss spread over many frequencies, a keyed tone doesn't. The dot length is the one the on and off
 * times fit best (a dash is 3 dots, a gap between letters 3, between words 7), and the marks are read from it.
 */

const RATE = 8000;
const FRAME = 256;            // samples a frame, for finding the tone
const MS = RATE / 1000;       // samples a millisecond
const GLITCH_MS = 8;          // shorter than this, an on or off is noise
const SIDE_HZ = 250;          // the hiss beside the tone, measured this far either side
const SMOOTH_MS = [3, 6, 10, 15];  // the keying low-passes tried
// Dot lengths tried: 60 WPM to 5 WPM
const DOT_MS = [20, 240];

const CODE = {
  '.-': 'A', '-...': 'B', '-.-.': 'C', '-..': 'D', '.': 'E', '..-.': 'F', '--.': 'G', '....': 'H', '..': 'I',
  '.---': 'J', '-.-': 'K', '.-..': 'L', '--': 'M', '-.': 'N', '---': 'O', '.--.': 'P', '--.-': 'Q', '.-.': 'R',
  '...': 'S', '-': 'T', '..-': 'U', '...-': 'V', '.--': 'W', '-..-': 'X', '-.--': 'Y', '--..': 'Z',
  '-----': '0', '.----': '1', '..---': '2', '...--': '3', '....-': '4', '.....': '5', '-....': '6', '--...': '7',
  '---..': '8', '----.': '9', '-..-.': '/', '..--..': '?', '.-.-.-': '.', '--..--': ',', '-...-': '=', '-....-': '-',
  '.-.-.': '+', '...-.-': '#',
};

/** 16-bit little-endian mono samples at `rate`, as floats at 8 kHz (a box filter first, to keep hiss down). */
function resample(pcm, rate) {
  const n = Math.floor(pcm.length / 2);
  const step = rate / RATE;
  const out = new Float32Array(Math.floor(n / step));
  const box = Math.max(1, Math.round(step));
  for (let i = 0; i < out.length; i++) {
    const at = Math.floor(i * step);
    let s = 0;
    for (let k = 0; k < box && at + k < n; k++) s += pcm.readInt16LE((at + k) * 2);
    out[i] = s / box / 32768;
  }
  return out;
}

/** How much of a frame's sound is at one frequency: about 1 for a pure tone there. */
function share(x, from, hz, energy) {
  const w = (2 * Math.PI * hz) / RATE;
  const c = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < from + FRAME; i++) {
    const s0 = x[i] + c * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - c * s1 * s2;
  return (2 * power) / (FRAME * energy);
}

/** The tone keyed in the audio: the sharpest peak in the clip's spectrum, averaged over its frames. */
function findTone(x) {
  const frames = [];
  for (let f = 0; f + FRAME <= x.length; f += FRAME) {
    let e = 0;
    for (let i = f; i < f + FRAME; i++) e += x[i] * x[i];
    if (e > 1e-6 * FRAME) frames.push({ f, e });
  }
  if (frames.length < 4) return null;
  const level = new Map();
  const at = (hz) => {
    if (!level.has(hz)) level.set(hz, frames.reduce((s, { f, e }) => s + share(x, f, hz, e), 0) / frames.length);
    return level.get(hz);
  };
  // Hiss rises and falls slowly across the spectrum (and drops at the radio's 300 Hz cut-off); a tone is narrow
  const peak = (hz) => at(hz) - Math.max(at(hz - 40), at(hz + 40));
  let best = { hz: 0, s: 0 };
  for (let hz = 300; hz <= 1500; hz += 10) {
    const s = peak(hz);
    if (s > best.s) best = { hz, s };
  }
  for (let hz = best.hz - 4; hz <= best.hz + 4; hz += 2) {
    const s = peak(hz);
    if (s > best.s) best = { hz, s };
  }
  return best.s > 0.02 && at(best.hz) > 2 * Math.max(at(best.hz - 40), at(best.hz + 40)) ? best.hz : null;
}


/** Each millisecond on or off: the tone loud, and well above the sound either side of it. */
function keying(x, hz, ms) {
  const a = 1 - Math.exp(-1 / (ms / 1000 * RATE));
  const mix = [hz, hz - SIDE_HZ, hz + SIDE_HZ].map((f) => ({ w: (2 * Math.PI * f) / RATE, i: 0, q: 0 }));
  const amp = [];
  const side = [];
  for (let n = 0; n < x.length; n++) {
    for (const m of mix) {
      m.i += a * (x[n] * Math.cos(m.w * n) - m.i);
      m.q += a * (x[n] * Math.sin(m.w * n) - m.q);
    }
    if (n % MS === MS - 1) {
      const [t, l, r] = mix.map((m) => Math.hypot(m.i, m.q));
      amp.push(t);
      side.push((l + r) / 2);
    }
  }
  const loud = [...amp].sort((u, v) => u - v)[Math.floor(amp.length * 0.95)] ?? 0;
  return amp.map((v, k) => v > loud * 0.3 && v > side[k] * 2.5);
}


/** Runs of on and off, in ms, with any shorter than `glitch` folded into what's around them. */
function runs(on, glitch) {
  const out = [];
  for (const v of on) {
    const last = out.at(-1);
    if (last && last.on === v) last.ms++;
    else out.push({ on: v, ms: 1 });
  }
  // The shortest first: a dot broken by a dropout ("+20 -10 +22") is mended, not dropped
  for (;;) {
    let k = -1;
    for (let j = 1; j < out.length - 1; j++) if (out[j].ms < glitch && (k < 0 || out[j].ms < out[k].ms)) k = j;
    if (k < 0) break;
    out[k - 1].ms += out[k].ms + out[k + 1].ms;
    out.splice(k, 2);
  }
  while (out.length && !out[0].on) out.shift();
  while (out.length && !out.at(-1).on) out.pop();
  return out;
}

/** How far a run is from the nearest length it could be, in dots. */
function miss(r, dot) {
  const units = r.on ? [1, 3] : [1, 3, 7];
  const d = r.ms / dot;
  // A long gap is a long gap: past 7 dots it's between words, however long
  if (!r.on && d > 7) return 0;
  return Math.min(...units.map((u) => Math.abs(d - u) / u));
}

/** The dot length the runs fit best. */
function dotLength(rs) {
  let best = { dot: 0, cost: Infinity };
  for (let dot = DOT_MS[0]; dot <= DOT_MS[1]; dot++) {
    const cost = rs.reduce((s, r) => s + miss(r, dot) * (r.on ? 1.5 : 1), 0) / rs.length;
    if (cost < best.cost) best = { dot, cost };
  }
  return best;
}

/** The runs read as letters, or null when they don't read as Morse. */
function spell(rs, dot) {
  const marks = rs.filter((r) => r.on).length;
  let text = '';
  let letter = '';
  let unknown = 0;
  let dots = 0;
  const end = () => {
    if (!letter) return;
    if (CODE[letter]) text += CODE[letter];
    else (text += '*', unknown++);
    letter = '';
  };
  for (const r of rs) {
    if (r.on) {
      const dit = r.ms < 2 * dot;
      letter += dit ? '.' : '-';
      dots += dit;
    } else if (r.ms >= 5 * dot) (end(), text += ' ');
    else if (r.ms >= 2 * dot) end();
  }
  end();
  text = text.trim().replace(/\s+/g, ' ');
  const letters = [...text.replace(/\s/g, '')];
  if (letters.length < 2 || unknown > letters.length * 0.2) return null;
  // Beeps (a courtesy tone, a pager) are all one length, and one letter over and over: Morse mixes them
  if (dots < marks * 0.15 || dots > marks * 0.85) return null;
  const most = Math.max(...Object.values(Object.groupBy(letters, (c) => c)).map((v) => v.length));
  if (new Set(letters).size < 2 || most > letters.length * 0.5) return null;
  // Noise read as Morse is mostly one-letter words of E and T, the shortest marks; an ID isn't
  const words = text.split(' ').length;
  if ((words > 1 && letters.length / words < 2.5) || letters.filter((c) => c === 'E' || c === 'T').length > letters.length * 0.4) return null;
  return text;
}

/**
 * The Morse code in a clip, if it has any.
 * @param {Buffer} pcm - 16-bit little-endian mono samples.
 * @param {number} rate - Samples per second.
 * @returns {{text: string, wpm: number, hz: number}|null} What it spelled, how fast and the tone's pitch; null
 *   when there's no keyed tone or what it spells doesn't read as Morse.
 */
export function decodeMorse(pcm, rate) {
  const x = resample(pcm, rate);
  const hz = findTone(x);
  if (!hz) return null;
  let best = null;
  // Smoothed more, the keying reads through more hiss but blurs fast code: each is tried, the best fit kept
  for (const ms of SMOOTH_MS) {
    const on = keying(x, hz, ms);
    let rs = runs(on, GLITCH_MS);
    if (rs.filter((r) => r.on).length < 4) continue;
    let { dot } = dotLength(rs);
    // Then a glitch is anything well short of a dot
    rs = runs(on, Math.max(GLITCH_MS, dot * 0.5));
    if (rs.filter((r) => r.on).length < 4) continue;
    const fit = dotLength(rs);
    dot = fit.dot;
    // Speech or noise that got past keying() is ragged: its runs fit no dot length well
    if (fit.cost > 0.3 || (best && fit.cost >= best.cost)) continue;
    const text = spell(rs, dot);
    if (text) best = { text, wpm: Math.round(1200 / dot), hz, cost: fit.cost };
  }
  return best && { text: best.text, wpm: best.wpm, hz: best.hz };
}
