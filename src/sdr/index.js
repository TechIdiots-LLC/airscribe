/**
 * RTL-SDR dongles as AirScribe's radios: each with its own channel list and settings kept here, its samples read and
 * listened to in a worker (worker.js), and what it hears sent on as a Bluetooth radio's is, one stream per channel,
 * so the Manager files each transmission under its channel. Answers the sidecar's calls for these radios, so the
 * Channels dialog, backups and controls work on them too. See docs/sdr.md.
 */
import { EventEmitter } from 'node:events';
import { Worker as NodeWorker } from 'node:worker_threads';
import { checkChannel, limitsOf } from '../channels.js';
import { listDongles as sysDongles, startRtlTcp } from './rtltcp.js';
import { AUDIO_RATE } from './dsp.js';
import { resample } from '../wav.js';

const LIMITS = limitsOf('sdr');
const MAX_SLOTS = 256;
const STATUS_MS = 1000;   // the signal reading sent on this often while connected
const OFFSETS_KEPT = 20;  // transmissions whose tuning error is averaged for the correction suggested
const SAME_HZ = 3000;     // another radio this near a channel is on it

export const DEFAULTS = { device: '0', gain: 'auto', ppm: 0, squelch: 3, biasTee: false, leaveToOthers: false };

/** @param {unknown} d - A device: a dongle's index or serial, or host:port for rtl_tcp elsewhere. @returns {{host: string, port: number}|null} */
export function remoteOf(d) {
  const m = /^\[?([\w.-]+|[0-9a-f:]+)\]?:(\d{1,5})$/i.exec(String(d ?? '').trim());
  return m && /[.a-z]/i.test(m[1]) ? { host: m[1], port: Number(m[2]) } : null;
}

/** A channel's record as kept: the fields the Channels dialog shows, and its raw form for backups. */
const slotOf = (id, c) => (c
  ? { ...c, id, tx_hz: c.rx_hz, tx_tone: '', power: 'low', tx_disable: true, empty: false,
    raw: Buffer.from(JSON.stringify({ ...c, id })).toString('hex') }
  : { id, name: '', rx_hz: 0, tx_hz: 0, mod: 'FM', bandwidth: 'narrow', rx_tone: '', tx_tone: '', scan: false,
    power: 'low', tx_disable: true, empty: true, raw: '' });

/** The settings an admin may change, checked. */
export function checkSettings(s) {
  const out = {};
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if ('device' in s) {
    const d = String(s.device ?? '').trim();
    if (!d || d.length > 64 || /\s/.test(d)) throw bad('the device is a dongle\'s number or serial, or host:port for rtl_tcp elsewhere');
    out.device = d;
  }
  if ('gain' in s) {
    if (s.gain === 'auto') out.gain = 'auto';
    else if (Number.isFinite(Number(s.gain)) && Number(s.gain) >= 0 && Number(s.gain) <= 60) out.gain = Math.round(Number(s.gain) * 10) / 10;
    else throw bad('gain is auto, or 0 to 60 dB');
  }
  if ('ppm' in s) {
    if (!Number.isInteger(Number(s.ppm)) || Math.abs(Number(s.ppm)) > 200) throw bad('the correction is a whole number of ppm, -200 to 200');
    out.ppm = Number(s.ppm);
  }
  if ('squelch' in s) {
    if (!Number.isInteger(Number(s.squelch)) || Number(s.squelch) < 0 || Number(s.squelch) > 9) throw bad('squelch is 0 to 9');
    out.squelch = Number(s.squelch);
  }
  if ('biasTee' in s) out.biasTee = Boolean(s.biasTee);
  if ('leaveToOthers' in s) out.leaveToOthers = Boolean(s.leaveToOthers);
  return out;
}

export class Sdr extends EventEmitter {
  /**
   * @param {object} o - Options.
   * @param {import('../store.js').Store} o.store - Where each SDR's settings and channels are kept.
   * @param {Function} [o.start] - Starts rtl_tcp for a local dongle (startRtlTcp).
   * @param {Function} [o.Worker] - The worker class.
   * @param {Function} [o.list] - Lists the dongles plugged in.
   * @param {number} [o.sampleRate] - The rate the rest of AirScribe takes audio at (config's audio.sampleRate).
   */
  constructor({ store, start = startRtlTcp, Worker = NodeWorker, list = sysDongles, sampleRate = AUDIO_RATE }) {
    super();
    Object.assign(this, { store, start, Worker, listDongles: list, sampleRate: Math.min(sampleRate, AUDIO_RATE) });
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS sdr_radios (
      mac TEXT PRIMARY KEY, settings TEXT NOT NULL DEFAULT '{}', channels TEXT NOT NULL DEFAULT '{}')`);
    this.live = new Map(); // mac -> {worker, rtl, tuner, window, open: Map(id -> snr), level: Map(id -> snr), timer}
    this.offsets = new Map(); // mac -> [{hz, ppm}] measured from transmissions heard
    this.others = [];         // the frequencies the other radios are hearing now
  }

  /**
   * What the radios that aren't SDRs are hearing now; each SDR set to leave those channels to them is told which.
   * @param {{mac: string, hz: number}[]} list - Each radio receiving, and on what (Manager.hearing).
   * @returns {void}
   */
  othersHearing(list) {
    const sdrs = new Set(this.db.prepare('SELECT mac FROM sdr_radios').all().map((r) => r.mac));
    this.others = list.filter((h) => !sdrs.has(h.mac)).map((h) => h.hz);
    for (const mac of this.live.keys()) this.cover(mac);
  }

  /** Tells an SDR's worker which of its channels the other radios have, when that's changed. */
  cover(mac, force = false) {
    const live = this.live.get(mac);
    if (!live) return;
    const ids = !this.settings(mac).leaveToOthers ? []
      : [...this.channelMap(mac)].filter(([, c]) => c.rx_hz && this.others.some((hz) => Math.abs(hz - c.rx_hz) <= SAME_HZ))
        .map(([id]) => id);
    const key = ids.join(',');
    if (!force && key === (live.covered ?? '')) return;
    live.covered = key;
    live.worker.postMessage({ type: 'covered', ids });
  }

  /** @returns {object} An SDR's settings, with the defaults filled in. */
  settings(mac) {
    const row = this.db.prepare('SELECT settings FROM sdr_radios WHERE mac = ?').get(mac);
    return { ...DEFAULTS, ...(row ? JSON.parse(row.settings) : {}) };
  }

  /** @returns {Map<number, object>} An SDR's channels by slot. */
  channelMap(mac) {
    const row = this.db.prepare('SELECT channels FROM sdr_radios WHERE mac = ?').get(mac);
    return new Map(Object.entries(row ? JSON.parse(row.channels) : {}).map(([k, v]) => [Number(k), v]));
  }

  save(mac, { settings, channels }) {
    this.db.prepare(`INSERT INTO sdr_radios (mac) VALUES (?) ON CONFLICT(mac) DO NOTHING`).run(mac);
    if (settings) this.db.prepare('UPDATE sdr_radios SET settings = ? WHERE mac = ?').run(JSON.stringify(settings), mac);
    if (channels) this.db.prepare('UPDATE sdr_radios SET channels = ? WHERE mac = ?').run(JSON.stringify(Object.fromEntries(channels)), mac);
  }

  /** @param {string} mac - An SDR removed: its settings and channels go too. @returns {void} */
  forget(mac) {
    this.db.prepare('DELETE FROM sdr_radios WHERE mac = ?').run(mac);
    this.offsets.delete(mac);
  }

  /** @returns {object[]} The dongles plugged in here. */
  dongles() {
    return this.listDongles();
  }

  event(e) {
    this.emit('event', e);
  }

  /** The sidecar's calls, for an SDR. */
  async call(method, args = {}) {
    const { mac } = args;
    switch (method) {
      case 'connect': return this.connect(mac);
      case 'disconnect': return this.disconnect(mac);
      case 'radio': return this.controls(mac);
      case 'control': return this.control(mac, args.action, args.value);
      case 'channels': return this.readChannels(mac);
      case 'write_channels': return this.writeChannels(mac, args.channels ?? []);
      default:
        throw Object.assign(new Error('an SDR only listens: it has no beacon, keys or screen'), { status: 400 });
    }
  }

  /** The channels it listens to: those with a frequency and Scan on. */
  listening(mac) {
    return [...this.channelMap(mac)].filter(([, c]) => c.rx_hz && c.scan !== false)
      .map(([id, c]) => ({ id, rx_hz: c.rx_hz, mod: c.mod, bandwidth: c.bandwidth, rx_tone: c.rx_tone }));
  }

  sendChannels(mac) {
    this.event({ event: 'channels', mac, channels: [...this.channelMap(mac)].map(([id, c]) => ({ id, name: c.name, rx_hz: c.rx_hz })) });
  }

  async connect(mac) {
    if (this.live.has(mac)) return { ok: true };
    const s = this.settings(mac);
    this.event({ event: 'status', mac, state: 'connecting', detail: 'starting the dongle' });
    const remote = remoteOf(s.device);
    let rtl = null;
    try {
      rtl = remote ? { ...remote, stop: () => {} } : await this.start({ device: s.device });
    } catch (e) {
      this.event({ event: 'status', mac, state: 'disconnected', detail: e.message });
      throw e;
    }
    const worker = new this.Worker(new URL('./worker.js', import.meta.url),
      { workerData: { host: rtl.host, port: rtl.port, settings: s, channels: this.listening(mac) } });
    const live = { worker, rtl, tuner: null, window: null, open: new Map(), level: new Map(), timer: null };
    this.live.set(mac, live);
    return new Promise((resolve, reject) => {
      let ready = false;
      worker.on('message', (m) => {
        if (m.type === 'ready') {
          ready = true;
          live.tuner = m.tuner;
          live.timer = setInterval(() => this.sendStatus(mac), STATUS_MS);
          live.timer.unref?.();
          this.save(mac, { settings: { ...this.settings(mac), on: true } });
          this.event({ event: 'status', mac, state: 'connected', detail: `RTL-SDR, ${m.tuner} tuner` });
          this.sendChannels(mac);
          this.cover(mac, true);
          resolve({ ok: true });
        } else if (m.type === 'closed') {
          this.stop(mac, m.error);
          if (!ready) reject(new Error(m.error));
        } else {
          this.heard(mac, m);
        }
      });
      worker.on('error', (e) => {
        this.stop(mac, e.message);
        if (!ready) reject(e);
      });
    });
  }

  /** What the worker heard, sent on as a radio's events. */
  heard(mac, m) {
    const live = this.live.get(mac);
    if (!live) return;
    switch (m.type) {
      case 'window':
        live.window = { center: m.center, ids: m.ids, scanning: m.scanning };
        break;
      case 'open':
        live.open.set(m.id, live.level.get(m.id) ?? 0);
        this.event({ event: 'audio-start', mac, stream: m.id });
        this.sendStatus(mac, m.id);
        break;
      case 'audio': {
        const pcm = Buffer.from(m.pcm.buffer, m.pcm.byteOffset, m.pcm.byteLength);
        this.event({ event: 'audio', mac, stream: m.id, rx: true, pcm: resample(pcm, AUDIO_RATE, this.sampleRate) });
        break;
      }
      case 'close': {
        live.open.delete(m.id);
        const hz = this.channelMap(mac).get(m.id)?.rx_hz;
        if (hz && Number.isFinite(m.offsetHz) && m.ms >= 1000) {
          const list = [...(this.offsets.get(mac) ?? []), { hz: m.offsetHz, ppm: (m.offsetHz / hz) * 1e6 }].slice(-OFFSETS_KEPT);
          this.offsets.set(mac, list);
        }
        this.event({ event: 'audio-end', mac, stream: m.id, ...(Number.isFinite(m.snrDb) ? { rssi: rssiOf(m.snrDb) } : {}) });
        this.sendStatus(mac);
        break;
      }
      case 'level':
        live.level.set(m.id, m.snrDb);
        if (live.open.has(m.id)) live.open.set(m.id, Math.max(live.open.get(m.id), m.snrDb));
        break;
      default:
        break;
    }
  }

  /** The radio's status line: hearing anything, how strongly, on what, and whether it's scanning. */
  sendStatus(mac, channel) {
    const live = this.live.get(mac);
    if (!live) return;
    const open = [...live.open.keys()];
    const on = channel ?? open.at(-1) ?? null;
    if (on !== null) live.last = on;
    const snr = on === null ? Math.max(0, ...[...live.level.values()]) : live.level.get(on) ?? 0;
    // Quiet, it shows the channel last heard, as a scanner does
    this.event({ event: 'radio-status', mac, in_rx: open.length > 0, in_tx: false, rssi: rssiOf(snr),
      ...(live.last === undefined ? {} : { channel: live.last }), scanning: Boolean(live.window?.scanning) });
  }

  stop(mac, why) {
    const live = this.live.get(mac);
    if (!live) return;
    this.live.delete(mac);
    clearInterval(live.timer);
    live.worker.postMessage?.({ type: 'stop' });
    setTimeout(() => live.worker.terminate?.(), 500).unref?.();
    live.rtl.stop?.();
    for (const id of live.open.keys()) this.event({ event: 'audio-end', mac, stream: id });
    this.event({ event: 'status', mac, state: 'disconnected', ...(why ? { detail: why } : {}) });
  }

  async disconnect(mac) {
    // Asked to: it isn't started again when AirScribe is
    if (this.db.prepare('SELECT 1 FROM sdr_radios WHERE mac = ?').get(mac)) this.save(mac, { settings: { ...this.settings(mac), on: false } });
    this.stop(mac);
    return { ok: true };
  }

  /** What the Controls dialog shows of an SDR. */
  controls(mac) {
    const live = this.live.get(mac);
    const channels = this.channelMap(mac);
    const offsets = this.offsets.get(mac) ?? [];
    const settings = this.settings(mac);
    // The dongle's error now: its correction plus what's still measured off
    const suggest = offsets.length >= 3
      ? Math.round(settings.ppm + offsets.map((o) => o.ppm).sort((a, b) => a - b)[offsets.length >> 1]) : null;
    return {
      sdr: true, settings, tuner: live?.tuner ?? null, connected: Boolean(live),
      window: live?.window ? { ...live.window, names: live.window.ids.map((id) => channels.get(id)?.name ?? `ch ${id + 1}`) } : null,
      heard: offsets.length, suggestPpm: suggest,
      regions: ['Channels'], region: 0,
      channels: [...channels].map(([id, c]) => slotOf(id, c)),
      dongles: this.listDongles(),
    };
  }

  /** Change one of an SDR's settings; the dongle is told at once when it's on. */
  control(mac, action, value) {
    const live = this.live.get(mac);
    if (action === 'region') return this.controls(mac);
    if (action === 'hold' || action === 'lockout') {
      if (!live) throw Object.assign(new Error('connect it first'), { status: 400 });
      live.worker.postMessage({ type: action, id: Number(value?.id), on: Boolean(value?.on) });
      return this.controls(mac);
    }
    if (!(action in DEFAULTS)) throw Object.assign(new Error(`an SDR has no ${action}`), { status: 400 });
    const s = { ...this.settings(mac), ...checkSettings({ [action]: value }) };
    this.save(mac, { settings: s });
    if (live) {
      if (action === 'gain') live.worker.postMessage({ type: 'gain', gain: s.gain });
      if (action === 'ppm') {
        live.worker.postMessage({ type: 'ppm', ppm: s.ppm });
        this.offsets.delete(mac);
      }
      if (action === 'squelch') live.worker.postMessage({ type: 'squelch', level: s.squelch });
      if (action === 'leaveToOthers') this.cover(mac);
    }
    return this.controls(mac);
  }

  /** Every slot, as the Channels dialog reads a radio's region. */
  readChannels(mac) {
    const channels = this.channelMap(mac);
    const top = Math.max(-1, ...channels.keys());
    const count = Math.min(MAX_SLOTS, Math.max(32, Math.ceil((top + 17) / 16) * 16));
    return {
      region: 0, name: 'Channels', count,
      limits: LIMITS,
      channels: Array.from({ length: count }, (_, id) => slotOf(id, channels.get(id))),
    };
  }

  /**
   * Write channels as a radio's are written: new ones, emptied slots, changes to some fields, or records put back.
   * @returns {{region: number, name: string, results: object[]}} Each slot's outcome.
   */
  writeChannels(mac, list) {
    const channels = this.channelMap(mac);
    const results = [];
    for (const item of list) {
      const id = item.id;
      try {
        let c = item;
        if (item.raw && !item.set) c = JSON.parse(Buffer.from(String(item.raw), 'hex').toString('utf8'));
        else if (item.set) c = { ...channels.get(id), ...item.set };
        if (!c.rx_hz) {
          channels.delete(id);
          results.push({ id, ok: true, channel: slotOf(id, null) });
          continue;
        }
        const k = checkChannel({ ...c, id, tx_hz: c.rx_hz, tx_disable: true }, LIMITS);
        const kept = { name: k.name, rx_hz: k.rx_hz, mod: k.mod, bandwidth: k.bandwidth, rx_tone: k.rx_tone, scan: k.scan };
        channels.set(id, kept);
        results.push({ id, ok: true, channel: slotOf(id, kept) });
      } catch (e) {
        results.push({ id, ok: false, error: e.message });
      }
    }
    this.save(mac, { channels });
    this.sendChannels(mac);
    this.live.get(mac)?.worker.postMessage({ type: 'channels', channels: this.listening(mac) });
    this.cover(mac);
    return { region: 0, name: 'Channels', results };
  }

  /** @returns {void} Every SDR stopped, for shutdown. */
  stopAll() {
    for (const mac of [...this.live.keys()]) this.stop(mac);
  }
}

/**
 * Keeps the SDRs told what the other radios are hearing, as it changes (docs/sdr.md#leaving-channels-to-other-radios).
 * @param {import('../manager.js').Manager} manager - The radios.
 * @param {Sdr} sdr - The SDRs.
 * @returns {void}
 */
export function followOthers(manager, sdr) {
  manager.on('update', (u) => {
    if (u.type === 'activity' || u.type === 'status') sdr.othersHearing(manager.hearing());
  });
}

/** A signal's dB over the channel's floor on the radios' 0 to 15. */
export const rssiOf = (snrDb) => Math.max(0, Math.min(15, Math.round((Number(snrDb) || 0) / 2.5)));
