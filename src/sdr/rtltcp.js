/**
 * An RTL-SDR dongle through rtl_tcp (the rtl-sdr package's server): started here for a dongle on this machine, or
 * one running elsewhere. Its protocol: a 12-byte header (RTL0, the tuner, its gain count), then the samples as
 * unsigned I/Q bytes; commands are a byte and a big-endian 32-bit number. See docs/sdr.md.
 */
import { EventEmitter } from 'node:events';
import { connect as netConnect, createServer } from 'node:net';
import { spawn as childSpawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const TUNERS = ['unknown', 'E4000', 'FC0012', 'FC0013', 'FC2580', 'R820T', 'R828D'];

const CMD = { freq: 0x01, rate: 0x02, gainMode: 0x03, gain: 0x04, ppm: 0x05, agc: 0x08, direct: 0x09, biasTee: 0x0e };

/** Talks to rtl_tcp. Emits 'data' (Uint8Array samples), 'close' and 'error'. */
export class RtlTcp extends EventEmitter {
  /**
   * @param {{host: string, port: number, connect?: Function}} o - Where rtl_tcp is.
   */
  constructor({ host, port, connect = netConnect }) {
    super();
    Object.assign(this, { host, port, connectTo: connect });
    this.socket = null;
  }

  /**
   * @param {{tries?: number, waitMs?: number}} [o] - Refused connections retried, as rtl_tcp may not be listening yet.
   * @returns {Promise<{tuner: string, gains: number}>} Once connected: the tuner it has.
   */
  async open({ tries = 20, waitMs = 100 } = {}) {
    for (let i = 1; ; i++) {
      try {
        return await this.attempt();
      } catch (e) {
        if (e.code !== 'ECONNREFUSED' || i >= tries) throw e;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  attempt() {
    return new Promise((resolve, reject) => {
      const socket = this.connectTo({ host: this.host, port: this.port });
      this.socket = socket;
      let head = Buffer.alloc(0);
      let ready = false;
      socket.setNoDelay?.(true);
      socket.on('data', (chunk) => {
        if (ready) {
          this.emit('data', chunk);
          return;
        }
        head = Buffer.concat([head, chunk]);
        if (head.length < 12) return;
        if (head.toString('latin1', 0, 4) !== 'RTL0') {
          reject(new Error(`${this.host}:${this.port} isn't rtl_tcp`));
          socket.destroy();
          return;
        }
        ready = true;
        resolve({ tuner: TUNERS[head.readUInt32BE(4)] ?? 'unknown', gains: head.readUInt32BE(8) });
        if (head.length > 12) this.emit('data', head.subarray(12));
      });
      socket.on('error', (e) => {
        if (!ready) reject(Object.assign(new Error(`couldn't reach rtl_tcp at ${this.host}:${this.port}: ${e.message}`), { code: e.code }));
        else this.emit('error', e);
      });
      socket.on('close', () => {
        if (!ready) reject(new Error(`rtl_tcp at ${this.host}:${this.port} closed the connection`));
        this.emit('close');
      });
    });
  }

  send(cmd, value) {
    const b = Buffer.alloc(5);
    b[0] = cmd;
    b.writeUInt32BE(value >>> 0, 1);
    this.socket?.write(b);
  }

  /** @param {number} hz - Centre frequency. */
  setFrequency(hz) { this.send(CMD.freq, Math.round(hz)); }

  /** @param {number} rate - Samples a second. */
  setSampleRate(rate) { this.send(CMD.rate, rate); }

  /** @param {'auto'|number} gain - The tuner's own gain control, or dB. */
  setGain(gain) {
    if (gain === 'auto') {
      this.send(CMD.gainMode, 0);
    } else {
      this.send(CMD.gainMode, 1);
      this.send(CMD.gain, Math.round(Number(gain) * 10));
    }
  }

  /** @param {number} ppm - The dongle's crystal error, parts per million. */
  setPpm(ppm) { this.send(CMD.ppm, Math.round(ppm) | 0); }

  /** @param {boolean} on - The RTL2832's own AGC. */
  setAgc(on) { this.send(CMD.agc, on ? 1 : 0); }

  /** @param {boolean} on - Power on the antenna socket, for an amplifier there (V3 and later). */
  setBiasTee(on) { this.send(CMD.biasTee, on ? 1 : 0); }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }
}

/** USB IDs librtlsdr takes as dongles: Realtek's own, and the TV sticks built on them. */
const IDS = new Set(['0bda:2832', '0bda:2838', '0413:6680', '0413:6f0f', '0458:707f', '0ccd:00a9', '0ccd:00b3',
  '0ccd:00d3', '0ccd:00e0', '1554:5020', '15f4:0131', '185b:0620', '185b:0650', '1b80:d393', '1b80:d394',
  '1b80:d395', '1b80:d39d', '1d19:1101', '1d19:1102', '1d19:1103', '1f4d:b803', '1f4d:c803', '1f4d:d803']);

/**
 * The dongles plugged in, from sysfs. A container may see the host's: one listed isn't always one it can open.
 * @param {{root?: string, readdir?: Function, read?: Function}} [o] - Where sysfs is, for tests.
 * @returns {{index: number, serial: string, name: string, id: string}[]} Each, in the order librtlsdr numbers them.
 */
export function listDongles({ root = '/sys/bus/usb/devices', readdir = readdirSync, read = (p) => readFileSync(p, 'utf8') } = {}) {
  let names;
  try {
    names = readdir(root);
  } catch {
    return [];
  }
  const out = [];
  for (const d of names.sort()) {
    const field = (f) => {
      try {
        return String(read(join(root, d, f))).trim();
      } catch {
        return '';
      }
    };
    const id = `${field('idVendor')}:${field('idProduct')}`.toLowerCase();
    if (!IDS.has(id)) continue;
    out.push({ serial: field('serial'), name: [field('manufacturer'), field('product')].filter(Boolean).join(' ') || 'RTL-SDR', id,
      bus: Number(field('busnum')) || 0, dev: Number(field('devnum')) || 0 });
  }
  // librtlsdr goes through libusb's list, which is by bus and address
  out.sort((a, b) => a.bus - b.bus || a.dev - b.dev);
  return out.map(({ serial, name, id }, index) => ({ index, serial, name, id }));
}

/** @returns {Promise<number>} A port nothing's listening on. */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** What rtl_tcp says when it can't open the dongle, said as what to do. */
export function explain(text) {
  const t = String(text);
  if (/No supported devices found/i.test(t)) return 'no RTL-SDR dongle found: is it plugged in, and passed through to this container?';
  if (/usb_claim_interface error -6|Kernel driver is active|LIBUSB_ERROR_BUSY/i.test(t)) {
    return 'the dongle is in use: the TV-tuner driver may have it (blacklist dvb_usb_rtl28xxu on the host), or another program does';
  }
  if (/LIBUSB_ERROR_ACCESS|usb_open error -3|Permission denied/i.test(t)) return 'not allowed to open the dongle: give the airscribe user access to it (docs/sdr.md)';
  if (/Failed to open rtlsdr device/i.test(t)) return 'rtl_tcp couldn\'t open the dongle';
  return null;
}

/**
 * Start rtl_tcp for a dongle here, on a free local port.
 * @param {{device?: string, spawn?: Function, port?: number, timeoutMs?: number}} o - Which dongle (index or serial).
 * @returns {Promise<{host: string, port: number, stop: () => void, child: object}>} Once it's listening.
 */
export async function startRtlTcp({ device = '0', spawn = childSpawn, port, timeoutMs = 10000 } = {}) {
  const p = port ?? await freePort();
  const child = spawn('rtl_tcp', ['-a', '127.0.0.1', '-p', String(p), '-d', String(device), '-s', '2048000'], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let said = '';
    let done = false;
    const finish = (err, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        child.kill?.();
        reject(err);
      } else {
        resolve(v);
      }
    };
    const timer = setTimeout(() => finish(new Error(explain(said) ?? `rtl_tcp didn't start: ${said.trim().split('\n').pop() || 'no answer'}`)), timeoutMs);
    timer.unref?.();
    const read = (b) => {
      if (done) return;
      said += String(b);
      // "listening" goes to stdout, held back in a pipe; "Tuned to" is on stderr just before it opens the port
      if (/listening|Tuned to /i.test(said)) finish(null, { host: '127.0.0.1', port: p, child, stop: () => child.kill?.() });
      else if (explain(said) && /Failed|error|No supported/i.test(said)) finish(new Error(explain(said)));
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.on('error', (e) => finish(new Error(e.code === 'ENOENT' ? 'rtl_tcp isn\'t installed: install the rtl-sdr package' : e.message)));
    child.on('exit', (code) => finish(new Error(explain(said) ?? `rtl_tcp stopped (${code}): ${said.trim().split('\n').pop() || 'no reason given'}`)));
  });
}
