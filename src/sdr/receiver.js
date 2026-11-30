/**
 * What an SDR listens to: its channels grouped into windows the dongle covers at once, every channel in the window
 * heard together, and the windows scanned in turn when there's more than one. Time is the samples' own, so it runs
 * the same live and in tests. See docs/sdr.md#scanning.
 */
import { ChannelRx, SAMPLE_RATE, toFloat } from './dsp.js';

const HALF_SPAN = 800_000;   // a channel this far from the centre, at most: clear of the dongle's edges
const DC_GAP = 20_000;       // and at least this far, clear of its spike at the centre
const SETTLE_MS = 150;       // after tuning: the samples still coming from where it was
const DWELL_MS = 250;        // a window listened to this long before moving on, if nothing's there
const MAX_HOLD_MS = 180_000; // held on one this long at most, so a stuck carrier doesn't stop the scan
const PER_WINDOW = 24;       // channels in one window at most, for the CPU

/**
 * The windows that cover the channels: as few as will do, each centred on its channels and away from them.
 * @param {{id: number, rx_hz: number}[]} channels - The channels.
 * @returns {{center: number, ids: number[]}[]} The windows.
 */
export function planWindows(channels) {
  const sorted = [...channels].sort((a, b) => a.rx_hz - b.rx_hz);
  const out = [];
  let cur = null;
  for (const c of sorted) {
    if (cur && c.rx_hz - cur.lo <= 2 * HALF_SPAN - 2 * DC_GAP && cur.list.length < PER_WINDOW) {
      cur.list.push(c);
      cur.hi = c.rx_hz;
    } else {
      cur = { lo: c.rx_hz, hi: c.rx_hz, list: [c] };
      out.push(cur);
    }
  }
  return out.map(({ lo, hi, list }) => ({ center: centreFor(lo, hi, list.map((c) => c.rx_hz)), ids: list.map((c) => c.id) }));
}

/** A centre between lo and hi that no channel sits on, nor any too near the edges. */
function centreFor(lo, hi, freqs) {
  const mid = Math.round((lo + hi) / 2);
  const fits = (c) => freqs.every((f) => Math.abs(f - c) >= DC_GAP && Math.abs(f - c) <= HALF_SPAN);
  for (let step = 0; step <= HALF_SPAN; step += 5000) {
    if (fits(mid + step)) return mid + step;
    if (fits(mid - step)) return mid - step;
  }
  return mid + DC_GAP;
}

/** Listens to an SDR's channels, given its samples. */
export class Receiver {
  /**
   * @param {object} o - Options.
   * @param {object[]} o.channels - Those to listen to: id, rx_hz, mod, bandwidth, rx_tone.
   * @param {number} [o.squelch] - 0 to 9.
   * @param {(hz: number) => void} o.tune - Retunes the dongle.
   * @param {(what: string, data: object) => void} o.on - open, audio, close, level, window.
   */
  constructor({ channels, squelch = 3, tune, on }) {
    Object.assign(this, { tune, on, squelch });
    this.byId = new Map(channels.map((c) => [c.id, c]));
    this.held = new Set();      // channels held on: the scan stays on their window
    this.locked = new Set();    // channels left out of the scan for now
    this.covered = new Set();   // channels another radio is hearing now: busy there doesn't hold the scan
    this.plan();
  }

  /** @returns {void} The windows worked out again, from the channels not locked out. */
  plan() {
    const list = [...this.byId.values()].filter((c) => !this.locked.has(c.id));
    this.windows = planWindows(list);
    this.at = -1;
    this.rx = new Map();
    if (this.windows.length) this.go(0);
  }

  /** @returns {boolean} Whether it's moving between windows. */
  get scanning() {
    return this.windows.length > 1 && !this.held.size;
  }

  go(i) {
    // Anything still open where it was is ended, not left hanging
    for (const [id, rx] of this.rx) if (rx.state === 'open' || rx.state === 'hang') this.on('close', { id, ms: Math.round(rx.openMs), offsetHz: null, snrDb: null });
    this.at = i;
    const w = this.windows[i];
    this.tune(w.center);
    this.settle = (SETTLE_MS / 1000) * SAMPLE_RATE;
    this.dwell = 0;
    this.busy = 0;
    this.rx = new Map(w.ids.map((id) => {
      const c = this.byId.get(id);
      const rx = new ChannelRx({ fs: SAMPLE_RATE, offsetHz: c.rx_hz - w.center, mod: c.mod, bandwidth: c.bandwidth,
        tone: c.rx_tone, squelch: c.squelch ?? this.squelch, on: (what, d) => this.heard(id, what, d) });
      return [id, rx];
    }));
    this.on('window', { center: w.center, ids: w.ids, scanning: this.scanning });
  }

  heard(id, what, d) {
    if (what === 'audio') this.on('audio', { id, pcm: d });
    else this.on(what, { id, ...(d ?? {}) });
  }

  /** @param {number} level - Squelch, 0 to 9, for the channels without their own. @returns {void} */
  setSquelch(level) {
    this.squelch = level;
    for (const [id, rx] of this.rx) if (this.byId.get(id)?.squelch === undefined) rx.setSquelch(level);
  }

  /** @param {number} id - A channel. @param {boolean} on - Held on, or let go. @returns {void} */
  hold(id, on) {
    if (on) this.held.add(id);
    else this.held.delete(id);
    const w = this.windows.findIndex((x) => x.ids.includes(id));
    if (on && w >= 0 && w !== this.at) this.go(w);
  }

  /** @param {number[]} ids - The channels another radio is hearing now. @returns {void} */
  cover(ids) {
    this.covered = new Set(ids);
  }

  /** @param {number} id - A channel. @param {boolean} on - Left out of the scan, or back in. @returns {void} */
  lockOut(id, on) {
    if (on) this.locked.add(id);
    else this.locked.delete(id);
    this.held.delete(id);
    this.plan();
  }

  /**
   * The dongle's samples, as they come.
   * @param {Uint8Array} bytes - Interleaved I and Q.
   * @returns {void}
   */
  push(bytes) {
    if (this.at < 0) return;
    // An odd byte left over is the next chunk's first, or I and Q would swap
    let b = this.rest ? Buffer.concat([this.rest, bytes]) : bytes;
    this.rest = b.length & 1 ? Buffer.from(b.subarray(b.length - 1)) : null;
    if (this.rest) b = b.subarray(0, b.length - 1);
    if (this.settle > 0) {
      const skip = Math.min(this.settle * 2, b.length) & ~1;
      this.settle -= skip / 2;
      b = b.subarray(skip);
      if (!b.length) return;
    }
    const x = toFloat(b);
    for (const rx of this.rx.values()) rx.push(x);
    if (this.windows.length < 2) return;
    const ms = (x.length / 2 / SAMPLE_RATE) * 1000;
    const busy = [...this.rx].some(([id, rx]) => rx.busy && !this.covered.has(id));
    this.dwell += ms;
    this.busy = busy ? this.busy + ms : 0;
    const heldHere = [...this.held].some((id) => this.windows[this.at].ids.includes(id));
    if (heldHere) return;
    if ((!busy && this.dwell >= DWELL_MS) || this.busy >= MAX_HOLD_MS) this.go((this.at + 1) % this.windows.length);
  }
}
