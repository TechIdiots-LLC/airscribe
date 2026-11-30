import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelRx, SAMPLE_RATE, hasTone, toFloat } from '../src/sdr/dsp.js';
import { Receiver, planWindows } from '../src/sdr/receiver.js';
import { RtlTcp, explain, listDongles, startRtlTcp } from '../src/sdr/rtltcp.js';
import { checkSettings, remoteOf } from '../src/sdr/index.js';
import { checkChannel, limitsOf } from '../src/channels.js';
import { iq, talk } from './fixtures/sdr-signal.js';

const CHUNK = 262144;

/** @returns {{events: string[], audioMs: number, closes: object[]}} What one channel heard. */
function listen(bytes, opts) {
  const events = [];
  const closes = [];
  let samples = 0;
  const rx = new ChannelRx({ fs: SAMPLE_RATE, ...opts,
    on: (what, d) => {
      if (what === 'audio') samples += d.length;
      else if (what !== 'level') events.push(what);
      if (what === 'close') closes.push(d);
    } });
  for (let i = 0; i < bytes.length; i += CHUNK) rx.push(toFloat(bytes.subarray(i, i + CHUNK)));
  return { events, audioMs: samples / 32, closes };
}

test('an FM station on its channel opens the squelch, is heard, and closes after it', () => {
  const b = iq({ ms: 2500, stations: [{ offsetHz: 300000, from: 300, to: 1300, audio: talk, level: 0.05 }], noise: 0.05 });
  const r = listen(b, { offsetHz: 300000 });
  assert.deepEqual(r.events, ['open', 'close']);
  assert.ok(Math.abs(r.closes[0].ms - 1000) < 60, `heard for ${r.closes[0].ms} ms`);
  assert.ok(r.closes[0].snrDb > 10);
});

test('hiss alone, or a strong station on the next channel, keeps it closed', () => {
  const hiss = iq({ ms: 5000, stations: [], noise: 0.05, seed: 9 });
  for (const squelch of [1, 3, 5]) assert.deepEqual(listen(hiss, { offsetHz: 123000, squelch }).events, [], `squelch ${squelch}`);
  const next = iq({ ms: 1500, stations: [{ offsetHz: 62500, from: 200, to: 1200, audio: talk, level: 0.3 }], noise: 0.05, seed: 2 });
  assert.deepEqual(listen(next, { offsetHz: 50000 }).events, []);
});

test('squelch 0 is open on hiss; a high squelch needs a strong signal', () => {
  const hiss = iq({ ms: 600, stations: [], noise: 0.05, seed: 4 });
  assert.deepEqual(listen(hiss, { offsetHz: 0, squelch: 0 }).events, ['open']);
  const weak = iq({ ms: 800, stations: [{ offsetHz: 0, audio: talk, level: 0.008 }], noise: 0.05, seed: 4 });
  assert.deepEqual(listen(weak, { offsetHz: 0, squelch: 1 }).events, ['open']);
  assert.deepEqual(listen(weak, { offsetHz: 0, squelch: 9 }).events, []);
});

test('a channel with a CTCSS tone opens on its tone only, its first words kept', () => {
  const b = iq({ ms: 2500, stations: [{ offsetHz: 50000, from: 300, to: 1300, audio: talk, toneHz: 127.3, level: 0.05 }], noise: 0.05, seed: 2 });
  const mine = listen(b, { offsetHz: 50000, tone: '127.3' });
  assert.deepEqual(mine.events, ['open', 'close']);
  assert.ok(mine.closes[0].ms > 950, `the words before the tone was heard are kept: ${mine.closes[0].ms} ms`);
  assert.deepEqual(listen(b, { offsetHz: 50000, tone: '131.8' }).events, []);
  // DCS isn't checked: it opens on the carrier
  assert.deepEqual(listen(b, { offsetHz: 50000, tone: 'D023' }).events, ['open', 'close']);
});

test('the tone check tells neighbouring tones apart, whatever the tuning error', () => {
  const n = 8000;
  const x = new Float32Array(n).map((_, i) => 0.4 + 0.05 * Math.sin((2 * Math.PI * 100 * i) / 32000));
  assert.ok(hasTone(x, n, 100, 32000));
  assert.ok(!hasTone(x, n, 103.5, 32000));
  assert.ok(!hasTone(x, n, 97.4, 32000));
});

test('how far off the dongle is tuned is measured from what it hears', () => {
  const b = iq({ ms: 2500, stations: [{ offsetHz: 51500, from: 300, to: 1300, audio: talk, level: 0.05 }], noise: 0.05, seed: 2 });
  const r = listen(b, { offsetHz: 50000 });
  assert.ok(Math.abs(r.closes[0].offsetHz - 1500) < 60, `${r.closes[0].offsetHz} Hz`);
});

test('AM, for the airband', () => {
  const b = iq({ ms: 2500, stations: [{ offsetHz: -400000, mod: 'AM', from: 300, to: 1300, audio: talk, level: 0.05 }], noise: 0.05, seed: 2 });
  assert.deepEqual(listen(b, { offsetHz: -400000, mod: 'AM' }).events, ['open', 'close']);
  assert.deepEqual(listen(iq({ ms: 3000, stations: [], noise: 0.05, seed: 7 }), { offsetHz: -400000, mod: 'AM' }).events, []);
});

test('the channels are covered by as few windows as will do, none on a channel or near an edge', () => {
  const close = [154.31e6, 154.1e6, 155.07e6, 154.43e6].map((rx_hz, id) => ({ id, rx_hz }));
  const one = planWindows(close);
  assert.equal(one.length, 1);
  assert.deepEqual(one[0].ids.sort(), [0, 1, 2, 3]);
  for (const c of close) {
    const off = Math.abs(c.rx_hz - one[0].center);
    assert.ok(off >= 20000 && off <= 800000, `${c.rx_hz} is ${off} Hz from the centre`);
  }
  const spread = planWindows([{ id: 0, rx_hz: 154.1e6 }, { id: 1, rx_hz: 460.3e6 }, { id: 2, rx_hz: 155e6 }, { id: 3, rx_hz: 158.9e6 }]);
  assert.deepEqual(spread.map((w) => w.ids.sort()), [[0, 2], [3], [1]]);
  assert.equal(planWindows([]).length, 0);
});

test('the scan moves through the windows and stays on one while something is heard there', () => {
  const tuned = [];
  const heard = [];
  const rx = new Receiver({
    channels: [{ id: 0, rx_hz: 154.1e6 }, { id: 1, rx_hz: 460.3e6 }],
    tune: (hz) => tuned.push(hz),
    on: (what, d) => what !== 'level' && what !== 'audio' && heard.push(`${what}${d.id ?? ''}`),
  });
  assert.ok(rx.scanning);
  const quiet = iq({ ms: 500, stations: [], noise: 0.05, seed: 5 });
  for (let i = 0; i < quiet.length; i += CHUNK) rx.push(quiet.subarray(i, i + CHUNK));
  assert.ok(tuned.length >= 2, 'it moved on from a quiet window');
  // Wait for it to come round to the 460 MHz window, then put a station there
  while (rx.at !== 1) rx.push(quiet.subarray(0, CHUNK));
  const offset = 460.3e6 - rx.windows[1].center;
  const busy = iq({ ms: 2500, stations: [{ offsetHz: offset, from: 200, to: 1200, audio: talk, level: 0.05 }], noise: 0.05, seed: 6 });
  const before = tuned.length;
  for (let i = 0; i < busy.length; i += CHUNK) {
    rx.push(busy.subarray(i, i + CHUNK));
    if (i < 1_000_000 * 2) assert.equal(tuned.length, before, 'it stays while the station is on');
  }
  assert.ok(heard.includes('open1') && heard.includes('close1'), heard.join(' '));
  assert.ok(tuned.length > before, 'and moves on once it has gone');
});

test('a channel another radio is hearing doesn\'t keep the scan there', () => {
  const tuned = [];
  const rx = new Receiver({ channels: [{ id: 0, rx_hz: 154.1e6 }, { id: 1, rx_hz: 460.3e6 }], tune: (hz) => tuned.push(hz), on: () => {} });
  rx.cover([1]);
  const quiet = iq({ ms: 100, stations: [], noise: 0.05, seed: 5 });
  while (rx.at !== 1) rx.push(quiet.subarray(0, CHUNK));
  const offset = 460.3e6 - rx.windows[1].center;
  const busy = iq({ ms: 2500, stations: [{ offsetHz: offset, from: 0, to: 2500, audio: talk, level: 0.05 }], noise: 0.05, seed: 6 });
  const before = tuned.length;
  // 1 s of a station on the air: covered, it's left after the usual dwell
  for (let i = 0; i < SAMPLE_RATE * 2 && rx.at === 1; i += CHUNK) rx.push(busy.subarray(i, i + CHUNK));
  assert.ok(tuned.length > before, 'it moved on');
  // Not covered any more: it stays
  rx.cover([]);
  while (rx.at !== 1) rx.push(quiet.subarray(0, CHUNK));
  const n = tuned.length;
  for (let i = 0; i < busy.length; i += CHUNK) rx.push(busy.subarray(i, i + CHUNK));
  assert.equal(tuned.length, n, 'it stays while the station is on');
});

test('a channel held keeps the scan on its window; one locked out is left out', () => {
  const tuned = [];
  const rx = new Receiver({ channels: [{ id: 0, rx_hz: 154.1e6 }, { id: 1, rx_hz: 460.3e6 }], tune: (hz) => tuned.push(hz), on: () => {} });
  rx.hold(1, true);
  assert.equal(rx.at, 1);
  assert.ok(!rx.scanning);
  const quiet = iq({ ms: 1000, stations: [], noise: 0.05, seed: 5 });
  const n = tuned.length;
  for (let i = 0; i < quiet.length; i += CHUNK) rx.push(quiet.subarray(i, i + CHUNK));
  assert.equal(tuned.length, n);
  rx.lockOut(1, true);
  assert.equal(rx.windows.length, 1);
  assert.ok(!rx.windows[0].ids.includes(1));
});

test('an odd byte at the end of a chunk is kept for the next, so I and Q stay paired', () => {
  const rx = new Receiver({ channels: [{ id: 0, rx_hz: 154.1e6 }], tune: () => {}, on: () => {} });
  rx.settle = 0;
  const got = [];
  rx.rx.get(0).push = (x) => got.push(...x.slice(0, 4));
  rx.push(Uint8Array.from([255, 0, 255]));
  rx.push(Uint8Array.from([0]));
  assert.ok(got[0] > 0.9 && got[1] < -0.9 && got[2] > 0.9 && got[3] < -0.9, got.join(' '));
});

test('rtl_tcp: its header read, its samples passed on, and commands as it takes them', async () => {
  const wire = new PassThrough();
  const sent = [];
  const socket = Object.assign(new EventEmitter(), {
    write: (b) => sent.push(Buffer.from(b).toString('hex')), destroy() {}, setNoDelay() {},
  });
  wire.on('data', (d) => socket.emit('data', d));
  const link = new RtlTcp({ host: 'dongle', port: 1234, connect: () => socket });
  const got = [];
  link.on('data', (d) => got.push(...d));
  const opened = link.open();
  const head = Buffer.alloc(12);
  head.write('RTL0', 0, 'latin1');
  head.writeUInt32BE(5, 4);
  head.writeUInt32BE(29, 8);
  wire.write(Buffer.concat([head.subarray(0, 7)]));
  wire.write(Buffer.concat([head.subarray(7), Buffer.from([1, 2, 3])]));
  assert.deepEqual(await opened, { tuner: 'R820T', gains: 29 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [1, 2, 3]);
  link.setFrequency(154_100_000);
  link.setGain(32.8);
  link.setGain('auto');
  link.setPpm(-12);
  assert.deepEqual(sent, ['01092f6120', '0300000001', '0400000148', '0300000000', '05fffffff4']);
});

test('rtl_tcp that isn\'t is said so', async () => {
  const socket = Object.assign(new EventEmitter(), { write() {}, destroy() {}, setNoDelay() {} });
  const opened = new RtlTcp({ host: 'x', port: 1, connect: () => socket }).open();
  socket.emit('data', Buffer.from('HTTP/1.1 400 Bad'));
  await assert.rejects(opened, /isn't rtl_tcp/);
});

test('rtl_tcp not listening yet is tried again', async () => {
  const header = Buffer.concat([Buffer.from('RTL0', 'latin1'), Buffer.from([0, 0, 0, 5, 0, 0, 0, 29])]);
  let tries = 0;
  const connect = () => {
    const socket = Object.assign(new EventEmitter(), { write() {}, destroy() {}, setNoDelay() {} });
    tries += 1;
    const n = tries;
    setImmediate(() => (n < 3
      ? socket.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      : socket.emit('data', header)));
    return socket;
  };
  assert.deepEqual(await new RtlTcp({ host: 'x', port: 1, connect }).open({ waitMs: 0 }), { tuner: 'R820T', gains: 29 });
  assert.equal(tries, 3);
});

test('rtl_tcp started here is ready once it has tuned: its "listening" is held back in the pipe', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const spawn = (cmd, args) => {
    assert.equal(cmd, 'rtl_tcp');
    assert.deepEqual(args.slice(0, 6), ['-a', '127.0.0.1', '-p', '4321', '-d', '0']);
    setImmediate(() => child.stderr.write('Found Rafael Micro R820T tuner\n[R82XX] PLL not locked!\nTuned to 100000000 Hz.\n'));
    return child;
  };
  const started = await startRtlTcp({ spawn, port: 4321 });
  assert.equal(started.port, 4321);
});

test('the dongles plugged in are read from sysfs, in librtlsdr\'s order', () => {
  const files = {
    '1-2/idVendor': '0bda', '1-2/idProduct': '2838', '1-2/serial': '00000001', '1-2/product': 'RTL2838UHIDIR', '1-2/manufacturer': 'Realtek',
    '1-2/busnum': '1', '1-2/devnum': '6',
    '1-1/idVendor': '0bda', '1-1/idProduct': '2832', '1-1/serial': 'SCANNER', '1-1/busnum': '1', '1-1/devnum': '3',
    '1-3/idVendor': '8087', '1-3/idProduct': '0aaa',
  };
  const list = listDongles({ readdir: () => ['1-2', '1-1', '1-3', 'usb1'], read: (p) => {
    const k = p.replaceAll('\\', '/').split('/').slice(-2).join('/');
    if (!(k in files)) throw new Error('none');
    return files[k];
  } });
  assert.deepEqual(list, [
    { index: 0, serial: 'SCANNER', name: 'RTL-SDR', id: '0bda:2832' },
    { index: 1, serial: '00000001', name: 'Realtek RTL2838UHIDIR', id: '0bda:2838' },
  ]);
  assert.deepEqual(listDongles({ readdir: () => { throw new Error('no sysfs'); } }), []);
});

test('what rtl_tcp says when it can\'t open the dongle is said as what to do', () => {
  assert.match(explain('Found 1 device(s)\nusb_claim_interface error -6\nFailed to open rtlsdr device #0.'), /dvb_usb_rtl28xxu/);
  assert.match(explain('No supported devices found.'), /plugged in/);
  assert.match(explain('usb_open error -3'), /access/);
  assert.equal(explain('listening...'), null);
});

test('an SDR\'s settings are checked, and rtl_tcp elsewhere is host:port', () => {
  assert.deepEqual(checkSettings({ gain: '32.8', ppm: -12, squelch: 4, device: 'SCANNER' }), { gain: 32.8, ppm: -12, squelch: 4, device: 'SCANNER' });
  assert.deepEqual(checkSettings({ gain: 'auto' }), { gain: 'auto' });
  assert.throws(() => checkSettings({ gain: 99 }), /gain/);
  assert.throws(() => checkSettings({ ppm: 1.5 }), /ppm/);
  assert.throws(() => checkSettings({ squelch: 10 }), /squelch/);
  assert.throws(() => checkSettings({ device: 'a b' }), /device/);
  assert.deepEqual(remoteOf('192.0.2.10:1234'), { host: '192.0.2.10', port: 1234 });
  assert.deepEqual(remoteOf('sdr-box:1234'), { host: 'sdr-box', port: 1234 });
  assert.equal(remoteOf('0'), null);
  assert.equal(remoteOf('00000001'), null);
});

test('an SDR takes channels a handheld can\'t: 800 MHz, and longer names; never transmit', () => {
  const sdr = limitsOf('sdr');
  const c = checkChannel({ id: 0, name: 'County Fire Dispatch', rx_hz: 851_012_500, scan: true }, sdr);
  assert.equal(c.name, 'County Fire Dispatch');
  assert.ok(c.tx_disable);
  assert.throws(() => checkChannel({ id: 0, name: 'x', rx_hz: 851_012_500 }), /can’t receive/);
  assert.throws(() => checkChannel({ id: 0, name: 'x', rx_hz: 2_000_000_000 }, sdr), /can’t receive/);
  assert.throws(() => checkChannel({ id: 0, name: 'x', rx_hz: 121_500_000, mod: 'FM' }, sdr), /AM only/);
  assert.equal(checkChannel({ id: 0, name: 'County Fire Dispatch', rx_hz: 154_100_000 }).name, 'County Fir');
});
