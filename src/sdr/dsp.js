/**
 * An SDR's channels, each taken out of the dongle's samples: tuned, filtered down to 32 kHz, demodulated (FM or AM),
 * squelched as a radio does, with its CTCSS tone checked when it has one. See docs/sdr.md#how-it-hears.
 */

export const AUDIO_RATE = 32000;
const CIC_R = 16;          // the dongle's rate down to a sixteenth, in whole numbers
const LEVEL_BLOCKS = 50;   // how often the signal reading is sent: every half second of audio
const BLOCK = 320;         // 10 ms at 32 kHz: squelch is decided this often
const TONE_WINDOW = 8000;  // 250 ms: long enough to tell CTCSS tones apart
const HANG_MS = 800;       // squelch closed this long ends the transmission
const TONE_WAIT_MS = 1200; // a carrier without its tone this long is someone else's

/** Squelch 0 (always open) to 9 (strong signals only): FM discriminator noise allowed, AM dB over the floor. */
const FM_NOISE = [Infinity, 0.45, 0.35, 0.25, 0.18, 0.12, 0.08, 0.05, 0.03, 0.015];
const AM_DB = [-Infinity, 3, 4, 5, 6, 8, 10, 13, 16, 20];

const bessel0 = (x) => {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 30; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
};

/**
 * A lowpass filter's taps: a Kaiser-windowed sinc, unity gain at DC.
 * @param {number} n - Taps (odd).
 * @param {number} cutoff - Hz.
 * @param {number} fs - Sample rate.
 * @param {number} [beta] - Kaiser beta: 5.65 is about 60 dB down.
 * @returns {Float32Array} The taps.
 */
export function lowpass(n, cutoff, fs, beta = 5.65) {
  const taps = new Float32Array(n);
  const m = (n - 1) / 2;
  const fc = cutoff / fs;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - m;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = bessel0(beta * Math.sqrt(1 - (x / m) ** 2)) / bessel0(beta);
    taps[i] = sinc * w;
    sum += taps[i];
  }
  for (let i = 0; i < n; i++) taps[i] /= sum;
  return taps;
}

/** A second-order filter section (RBJ's cookbook), run on one sample at a time. */
export class Biquad {
  /**
   * @param {'lowpass'|'highpass'} kind - Which.
   * @param {number} f - Corner, Hz.
   * @param {number} fs - Sample rate.
   * @param {number} [q] - Q: 0.7071 is Butterworth.
   */
  constructor(kind, f, fs, q = Math.SQRT1_2) {
    const w = (2 * Math.PI * f) / fs;
    const a = Math.sin(w) / (2 * q);
    const c = Math.cos(w);
    const b0 = kind === 'lowpass' ? (1 - c) / 2 : (1 + c) / 2;
    const b1 = kind === 'lowpass' ? 1 - c : -(1 + c);
    const a0 = 1 + a;
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b0 / a0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - a) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  /** @param {number} x - In. @returns {number} Out. */
  step(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/** A complex FIR filter keeping every `factor`th output, carried across calls. */
class Decimator {
  constructor(taps, factor) {
    this.taps = taps;
    this.factor = factor;
    this.hi = new Float32Array(taps.length - 1);
    this.hq = new Float32Array(taps.length - 1);
    this.phase = 0;
  }

  /** @returns {[Float32Array, Float32Array]} I and Q out. */
  run(i, q, n) {
    const t = this.taps;
    const k = t.length;
    const h = k - 1;
    const bi = new Float32Array(h + n);
    const bq = new Float32Array(h + n);
    bi.set(this.hi);
    bq.set(this.hq);
    bi.set(i.subarray(0, n), h);
    bq.set(q.subarray(0, n), h);
    const outs = Math.ceil((n - this.phase) / this.factor);
    const oi = new Float32Array(Math.max(0, outs));
    const oq = new Float32Array(Math.max(0, outs));
    let o = 0;
    for (let p = this.phase; p < n; p += this.factor) {
      let si = 0;
      let sq = 0;
      for (let j = 0; j < k; j++) {
        si += t[j] * bi[p + j];
        sq += t[j] * bq[p + j];
      }
      oi[o] = si;
      oq[o++] = sq;
    }
    this.phase = (this.phase + o * this.factor) - n;
    this.hi = bi.slice(n);
    this.hq = bq.slice(n);
    return [oi.subarray(0, o), oq.subarray(0, o)];
  }
}

/** The CTCSS tones in hertz, as AirScribe writes them ("127.3"). */
export const CTCSS = [67, 69.3, 71.9, 74.4, 77, 79.7, 82.5, 85.4, 88.5, 91.5, 94.8, 97.4, 100, 103.5, 107.2, 110.9,
  114.8, 118.8, 123, 127.3, 131.8, 136.5, 141.3, 146.2, 151.4, 156.7, 159.8, 162.2, 165.5, 167.9, 171.3, 173.8,
  177.3, 179.9, 183.5, 186.2, 189.9, 192.8, 196.6, 199.5, 203.5, 206.5, 210.7, 218.1, 225.7, 229.1, 233.6, 241.8,
  250.3, 254.1];

/** @returns {number} A quarter of the square amplitude of `x`'s part at `f` (Goertzel). */
function goertzel(x, n, f, fs) {
  const w = (2 * Math.PI * f) / fs;
  const c = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const s = x[i] + c * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (s1 * s1 + s2 * s2 - c * s1 * s2) / (n * n);
}

/**
 * Whether a CTCSS tone is the one in the low audio: stronger than every other tone, and most of what's there.
 * @param {Float32Array} x - Discriminator output, below 300 Hz.
 * @param {number} n - Samples.
 * @param {number} tone - Hz.
 * @param {number} fs - Sample rate.
 * @returns {boolean} It's there.
 */
export function hasTone(x, n, tone, fs) {
  // The carrier's offset is a constant in it: taken out first
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i];
  mean /= n;
  const y = new Float32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    y[i] = x[i] - mean;
    total += y[i] * y[i];
  }
  total /= n;
  if (!total) return false;
  const mine = goertzel(y, n, tone, fs);
  // Goertzel's |X|²/n² is a quarter of a sine's square amplitude; its power is half that
  if ((2 * mine) / total < 0.35) return false;
  return CTCSS.every((t) => t === tone || goertzel(y, n, t, fs) < mine * 0.5);
}

/**
 * One channel of the window the dongle is tuned to.
 * Emits through `on`: ('open'), ('audio', Int16Array), ('close', {ms, offsetHz, snrDb}), ('level', {snrDb, open}).
 */
export class ChannelRx {
  /**
   * @param {object} o - Options.
   * @param {number} o.fs - The dongle's sample rate.
   * @param {number} o.offsetHz - The channel's frequency less the window's centre.
   * @param {'FM'|'AM'} [o.mod] - Modulation.
   * @param {'wide'|'narrow'} [o.bandwidth] - 25 or 12.5 kHz channel.
   * @param {string} [o.tone] - CTCSS tone to open on ("127.3"); none, or DCS, opens on any carrier.
   * @param {number} [o.squelch] - 0 to 9.
   * @param {(what: string, data?: object) => void} o.on - Called with what's heard.
   */
  constructor({ fs, offsetHz, mod = 'FM', bandwidth = 'narrow', tone = '', squelch = 3, on }) {
    if (fs !== SAMPLE_RATE) throw new Error(`the sample rate must be ${SAMPLE_RATE}`);
    Object.assign(this, { fs, mod, on });
    this.setSquelch(squelch);
    const w = (-2 * Math.PI * offsetHz) / fs;
    this.cw = Math.cos(w);
    this.sw = Math.sin(w);
    this.c = 1;
    this.s = 0;
    this.ii = new Int32Array(4);
    this.qi = new Int32Array(4);
    this.ic = new Int32Array(4);
    this.qc = new Int32Array(4);
    this.count = 0;
    const r1 = fs / CIC_R;
    this.half = new Decimator(lowpass(31, 16000, r1), 2);
    const pass = mod === 'AM' ? 5000 : bandwidth === 'wide' ? 8000 : 6000;
    const stop = mod === 'AM' ? 8000 : bandwidth === 'wide' ? 12500 : 8500;
    const r2 = r1 / 2;
    const n = Math.ceil(3.6 / ((stop - pass) / r2)) | 1;
    this.chan = new Decimator(lowpass(n, (pass + stop) / 2, r2), 2);
    this.dev = mod === 'AM' ? 1 : bandwidth === 'wide' ? 5000 : 2500;
    this.pi = 1;
    this.pq = 0;
    this.tone = Number(tone) && CTCSS.includes(Number(tone)) ? Number(tone) : null;
    // Audio: de-emphasis (TIA-603's 300 Hz corner), then everything below 300 Hz out, as a radio does
    const tau = 1 / (2 * Math.PI * 300);
    this.de = Math.exp(-1 / (AUDIO_RATE * tau));
    this.deY = 0;
    this.hp = [new Biquad('highpass', 300, AUDIO_RATE, 0.5412), new Biquad('highpass', 300, AUDIO_RATE, 1.3066)];
    this.noiseHp = [new Biquad('highpass', 4500, AUDIO_RATE, 0.5412), new Biquad('highpass', 4500, AUDIO_RATE, 1.3066)];
    this.toneLp = [new Biquad('lowpass', 280, AUDIO_RATE, 0.5412), new Biquad('lowpass', 280, AUDIO_RATE, 1.3066)];
    this.amDc = 0;
    this.amLevel = 0;
    this.block = { n: 0, power: 0, noise: 0, audio: new Float32Array(BLOCK), d: 0 };
    this.toneBuf = new Float32Array(TONE_WINDOW);
    this.toneN = 0;
    this.toneSeen = 0;      // windows in a row with the tone
    this.toneMissed = 0;    // and without it
    this.floor = null;      // the channel's power with nothing on it, dB
    this.carrier = 0;       // blocks in a row the carrier's been there (+) or not (-)
    this.state = 'closed';  // closed, waiting (carrier, tone still to be heard), open, hang
    this.notOurs = false;   // a carrier without our tone: someone else's, not worth holding a scan for
    this.held = [];         // audio waiting on the tone, or through a hang
    this.heldMs = 0;
    this.openMs = 0;
    this.offset = { sum: 0, n: 0 };
    this.snr = { max: -Infinity };
    this.blocks = 0;
  }

  /** @returns {boolean} Whether something of ours is on it, or may be: a scan stays for it. */
  get busy() {
    return this.state === 'open' || this.state === 'hang' || (this.state === 'waiting' && !this.notOurs);
  }

  /** @param {number} level - 0 to 9. @returns {void} */
  setSquelch(level) {
    const l = Math.max(0, Math.min(9, Math.round(Number(level) || 0)));
    this.squelch = l;
  }

  /**
   * Feed the window's samples.
   * @param {Float32Array} x - Interleaved I and Q, each -1 to 1.
   * @returns {void}
   */
  push(x) {
    const n = x.length >> 1;
    const out = Math.floor((this.count + n) / CIC_R);
    const oi = new Float32Array(out + 1);
    const oq = new Float32Array(out + 1);
    let o = 0;
    let { c, s, count } = this;
    const { cw, sw, ii, qi, ic, qc } = this;
    let i1 = ii[0], i2 = ii[1], i3 = ii[2], i4 = ii[3];
    let q1 = qi[0], q2 = qi[1], q3 = qi[2], q4 = qi[3];
    for (let k = 0; k < n; k++) {
      const xr = x[2 * k];
      const xi = x[2 * k + 1];
      i1 = (i1 + ((xr * c - xi * s) * 256) | 0) | 0;
      q1 = (q1 + ((xr * s + xi * c) * 256) | 0) | 0;
      i2 = (i2 + i1) | 0;
      i3 = (i3 + i2) | 0;
      i4 = (i4 + i3) | 0;
      q2 = (q2 + q1) | 0;
      q3 = (q3 + q2) | 0;
      q4 = (q4 + q3) | 0;
      const nc = c * cw - s * sw;
      s = c * sw + s * cw;
      c = nc;
      if (++count === CIC_R) {
        count = 0;
        // Combs at the lower rate
        let a = i4;
        let b = q4;
        for (let j = 0; j < 4; j++) {
          const ta = (a - ic[j]) | 0;
          ic[j] = a;
          a = ta;
          const tb = (b - qc[j]) | 0;
          qc[j] = b;
          b = tb;
        }
        oi[o] = a / (65536 * 256);
        oq[o++] = b / (65536 * 256);
      }
    }
    // Kept on the unit circle
    const m = Math.hypot(c, s);
    this.c = c / m;
    this.s = s / m;
    this.count = count;
    ii[0] = i1; ii[1] = i2; ii[2] = i3; ii[3] = i4;
    qi[0] = q1; qi[1] = q2; qi[2] = q3; qi[3] = q4;
    const [hi, hq] = this.half.run(oi, oq, o);
    const [ci, cq] = this.chan.run(hi, hq, hi.length);
    this.baseband(ci, cq);
  }

  /** The channel at 32 kHz: demodulated, measured, squelched. */
  baseband(ci, cq) {
    const b = this.block;
    for (let k = 0; k < ci.length; k++) {
      const re = ci[k];
      const im = cq[k];
      const p = re * re + im * im;
      b.power += p;
      let a;
      if (this.mod === 'AM') {
        const mag = Math.sqrt(p);
        this.amDc += (mag - this.amDc) * 0.002;
        this.amLevel += (mag - this.amLevel) * 0.0005;
        a = this.amLevel > 0 ? (mag - this.amDc) / (this.amLevel * 2) : 0;
      } else {
        const d = Math.atan2(im * this.pi - re * this.pq, re * this.pi + im * this.pq);
        this.pi = re;
        this.pq = im;
        b.d += d;
        let nz = d;
        for (const f of this.noiseHp) nz = f.step(nz);
        b.noise += nz * nz;
        if (this.tone) {
          let t = d;
          for (const f of this.toneLp) t = f.step(t);
          this.toneBuf[this.toneN++] = t;
          if (this.toneN === TONE_WINDOW) this.checkTone();
        }
        this.deY = d + this.de * (this.deY - d);
        a = (this.deY * AUDIO_RATE) / (2 * Math.PI * this.dev) * 2.5;
      }
      for (const f of this.hp) a = f.step(a);
      b.audio[b.n++] = a;
      if (b.n === BLOCK) this.decide();
    }
  }

  checkTone() {
    const yes = hasTone(this.toneBuf, TONE_WINDOW, this.tone, AUDIO_RATE);
    this.toneN = 0;
    this.toneSeen = yes ? this.toneSeen + 1 : 0;
    this.toneMissed = yes ? 0 : this.toneMissed + 1;
  }

  /** Every 10 ms: is something there, and what's done with the audio. */
  decide() {
    const b = this.block;
    const power = 10 * Math.log10(b.power / BLOCK + 1e-12);
    const noise = b.noise / BLOCK;
    const pcm = new Int16Array(BLOCK);
    for (let k = 0; k < BLOCK; k++) pcm[k] = Math.max(-32767, Math.min(32767, Math.round(b.audio[k] * 0.5 * 32767)));
    const dMean = b.d / BLOCK;
    b.n = 0;
    b.power = 0;
    b.noise = 0;
    b.d = 0;
    // The floor follows quiet quickly and a carrier slowly, so a long one isn't taken for the floor
    if (this.floor === null) this.floor = power;
    else this.floor += power < this.floor ? (power - this.floor) * 0.1 : 0.0005;
    const snrDb = power - this.floor;
    const there = this.mod === 'AM' ? snrDb > AM_DB[this.squelch]
      : this.squelch === 0 || noise < FM_NOISE[this.squelch] * (this.state === 'open' || this.state === 'hang' ? 1.3 : 1);
    this.carrier = there ? Math.max(1, this.carrier + 1) : Math.min(-1, this.carrier - 1);
    if (++this.blocks % LEVEL_BLOCKS === 0) {
      this.on('level', { snrDb: Math.round(snrDb), open: this.state === 'open' });
    }
    const ms = (BLOCK / AUDIO_RATE) * 1000;
    switch (this.state) {
      case 'closed':
        if (this.carrier >= 2) {
          this.state = this.tone ? 'waiting' : 'open';
          this.notOurs = false;
          this.toneSeen = 0;
          this.toneMissed = 0;
          this.offset = { sum: 0, n: 0 };
          this.snr.max = -Infinity;
          this.openMs = 0;
          if (this.state === 'open') this.on('open');
          else this.hold(pcm, ms);
          if (this.state === 'open') this.send(pcm, ms, dMean, snrDb);
        }
        break;
      case 'waiting':
        if (this.carrier < -2) {
          this.drop('closed');
        } else if (this.toneSeen) {
          this.state = 'open';
          this.on('open');
          for (const h of this.held) this.on('audio', h);
          this.openMs = this.heldMs;
          this.held = [];
          this.heldMs = 0;
          this.send(pcm, ms, dMean, snrDb);
        } else if (this.heldMs > TONE_WAIT_MS) {
          // Not ours: kept out until the carrier goes, and listened for again after
          this.notOurs = true;
          this.held = [];
          this.heldMs = 0;
        } else {
          this.hold(pcm, ms);
        }
        break;
      case 'open':
        if (this.carrier <= -3 || (this.tone && this.toneMissed >= 2)) {
          this.state = 'hang';
          this.held = [];
          this.heldMs = 0;
          this.hold(new Int16Array(BLOCK), ms);
        } else {
          this.send(pcm, ms, dMean, snrDb);
        }
        break;
      case 'hang':
        if (this.carrier >= 2 && !(this.tone && this.toneMissed >= 2)) {
          // Back within the hang: the gap is kept as silence
          this.state = 'open';
          for (const h of this.held) this.on('audio', h);
          this.openMs += this.heldMs;
          this.held = [];
          this.heldMs = 0;
          this.send(pcm, ms, dMean, snrDb);
        } else if (this.heldMs >= HANG_MS) {
          this.state = 'closed';
          this.held = [];
          this.heldMs = 0;
          const off = this.offset.n ? (this.offset.sum / this.offset.n) * AUDIO_RATE / (2 * Math.PI) : null;
          this.on('close', { ms: Math.round(this.openMs), offsetHz: off === null ? null : Math.round(off),
            snrDb: Number.isFinite(this.snr.max) ? Math.round(this.snr.max) : null });
        } else {
          this.hold(new Int16Array(BLOCK), ms);
        }
        break;
      default:
        break;
    }
  }

  hold(pcm, ms) {
    this.held.push(pcm);
    this.heldMs += ms;
  }

  drop(state) {
    this.state = state;
    this.held = [];
    this.heldMs = 0;
  }

  send(pcm, ms, dMean, snrDb) {
    this.on('audio', pcm);
    this.openMs += ms;
    if (this.mod === 'FM') {
      this.offset.sum += dMean;
      this.offset.n++;
    }
    this.snr.max = Math.max(this.snr.max, snrDb);
  }
}

/** The dongle's bytes (unsigned I/Q) as floats, -1 to 1. */
const U8 = new Float32Array(256).map((_, i) => (i - 127.4) / 128);

/**
 * @param {Uint8Array} bytes - As rtl_tcp sends them.
 * @returns {Float32Array} Interleaved I and Q.
 */
export function toFloat(bytes) {
  const out = new Float32Array(bytes.length & ~1);
  for (let k = 0; k < out.length; k++) out[k] = U8[bytes[k]];
  return out;
}

/** The sample rate AirScribe runs the dongle at: 64 × 32 kHz. */
export const SAMPLE_RATE = CIC_R * 4 * AUDIO_RATE;
