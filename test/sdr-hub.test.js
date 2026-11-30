import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Manager } from '../src/manager.js';
import { Links } from '../src/links.js';
import { linkOf } from '../src/models.js';

const nodeSqlite = await import('node:sqlite').then(() => true, () => false);
const MAC = '02:00:00:00:00:01';

/** A worker that does nothing until told what it heard. */
class FakeWorker extends EventEmitter {
  static last = null;
  constructor(url, { workerData }) {
    super();
    this.data = workerData;
    this.posted = [];
    FakeWorker.last = this;
  }

  postMessage(m) { this.posted.push(m); }

  terminate() {}

  say(m) { this.emit('message', m); }
}

async function make() {
  const { Store } = await import('../src/store.js');
  const { Sdr } = await import('../src/sdr/index.js');
  const store = new Store(':memory:', 'mock');
  store.saveRadio({ mac: MAC, name: 'Scanner', model: 'rtl-sdr' });
  const started = [];
  const sdr = new Sdr({ store, Worker: FakeWorker, list: () => [], start: async (o) => {
    started.push(o);
    return { host: '127.0.0.1', port: 5555, stop: () => started.push('stopped') };
  } });
  const sidecar = Object.assign(new EventEmitter(), { call: async () => { throw new Error('not the sidecar'); } });
  const links = new Links({ sidecar, sdr, isSdr: (mac) => linkOf(store.radio(mac)?.model) === 'sdr' });
  const manager = new Manager({
    sidecar: links, store, dataDir: mkdtempSync(join(tmpdir(), 'sdr-')),
    audio: { sampleRate: 32000, preRollMs: 0, holdMs: 1200, minMs: 200, maxMs: 120000, overlapMs: 0, energyThreshold: 0.02 },
    engine: { name: 'mock', transcribe: async () => ({ text: 'ok' }) },
  });
  return { store, sdr, manager, started };
}

const speech = (ms) => {
  const n = ms * 32;
  return Int16Array.from({ length: n }, (_, i) => Math.round(8000 * Math.sin(i / 5)));
};

test('an SDR\'s channels are written and read as a radio\'s, and put back from a backup', { skip: !nodeSqlite }, async () => {
  const { sdr, manager } = await make();
  const wrote = await manager.writeChannels(MAC, 0, [
    { id: 0, name: 'Town Fire Dispatch', rx_hz: 154_100_000, mod: 'FM', bandwidth: 'narrow', rx_tone: '127.3', scan: true },
    { id: 3, name: 'County 800', rx_hz: 851_012_500, mod: 'FM', bandwidth: 'narrow', scan: false },
    { id: 4, name: 'Too high', rx_hz: 2_000_000_000 },
  ]);
  assert.deepEqual(wrote.results.map((r) => r.ok), [true, true, false]);
  const read = await manager.readChannels(MAC, null);
  assert.equal(read.count, 32);
  assert.equal(read.limits.transmit, false);
  assert.equal(read.channels[0].name, 'Town Fire Dispatch');
  assert.equal(read.channels[0].rx_tone, '127.3');
  assert.ok(read.channels[0].tx_disable);
  assert.ok(read.channels[1].empty);
  // Only those with Scan on are listened to
  assert.deepEqual(sdr.listening(MAC).map((c) => c.id), [0]);
  // A change to some fields, then the old record put back as a backup restore does
  const raw = read.channels[0].raw;
  await manager.writeChannels(MAC, 0, [{ id: 0, raw, set: { name: 'Renamed' } }]);
  assert.equal(sdr.channelMap(MAC).get(0).name, 'Renamed');
  await manager.writeChannels(MAC, 0, [{ id: 0, raw }]);
  assert.equal(sdr.channelMap(MAC).get(0).name, 'Town Fire Dispatch');
  await manager.writeChannels(MAC, 0, [{ id: 3, rx_hz: 0 }]);
  assert.ok(!sdr.channelMap(MAC).has(3));
});

test('two channels heard at once are two transmissions, each under its channel', { skip: !nodeSqlite }, async () => {
  const { store, sdr, manager, started } = await make();
  await manager.writeChannels(MAC, 0, [
    { id: 0, name: 'Town Fire', rx_hz: 154_100_000, scan: true },
    { id: 1, name: 'Town DPW', rx_hz: 154_250_000, scan: true },
  ]);
  const updates = [];
  manager.on('update', (u) => updates.push(u));
  const connecting = manager.connect(MAC);
  await new Promise((r) => setImmediate(r));
  const w = FakeWorker.last;
  assert.equal(started[0].device, '0');
  assert.deepEqual(w.data.channels.map((c) => c.rx_hz), [154_100_000, 154_250_000]);
  w.say({ type: 'ready', tuner: 'R820T', gains: 29 });
  await connecting;
  assert.equal(manager.radios()[0].state, 'connected');
  assert.ok(sdr.settings(MAC).on, 'started again when AirScribe is');

  w.say({ type: 'window', center: 154_175_000, ids: [0, 1], scanning: false });
  w.say({ type: 'open', id: 0 });
  w.say({ type: 'audio', id: 0, pcm: speech(600) });
  w.say({ type: 'open', id: 1 });
  w.say({ type: 'audio', id: 1, pcm: speech(400) });
  w.say({ type: 'audio', id: 0, pcm: speech(600) });
  w.say({ type: 'close', id: 0, ms: 1200, offsetHz: 154, snrDb: 30 });
  w.say({ type: 'audio', id: 1, pcm: speech(400) });
  w.say({ type: 'close', id: 1, ms: 800, offsetHz: null, snrDb: 12 });
  const txs = store.transmissions({ limit: 10 });
  assert.deepEqual(txs.map((t) => t.channel_name).sort(), ['Town DPW', 'Town Fire']);
  const fire = txs.find((t) => t.channel_name === 'Town Fire');
  assert.equal(fire.channel_hz, 154_100_000);
  assert.ok(Math.abs(fire.duration_ms - 1200) < 5, `${fire.duration_ms} ms`);
  assert.equal(fire.rssi, 12, 'its signal, 30 dB over the floor, on the radios\' 0 to 15');
  assert.ok(updates.some((u) => u.type === 'activity' && u.rx), 'shown as receiving');

  // The tuning error heard is the correction offered, once a few transmissions agree
  for (let i = 0; i < 3; i++) {
    w.say({ type: 'open', id: 0 });
    w.say({ type: 'close', id: 0, ms: 1500, offsetHz: 7705, snrDb: 30 });
  }
  const c = await manager.radioControls(MAC);
  assert.equal(c.sdr, true);
  assert.equal(c.tuner, 'R820T');
  assert.equal(c.suggestPpm, 50);

  // Settings reach the dongle; nonsense doesn't
  await manager.control(MAC, 'squelch', 5);
  assert.deepEqual(w.posted.at(-1), { type: 'squelch', level: 5 });
  await manager.control(MAC, 'ppm', 50);
  assert.deepEqual(w.posted.at(-1), { type: 'ppm', ppm: 50 });
  assert.equal((await manager.radioControls(MAC)).suggestPpm, null, 'measured again after a change');
  await assert.rejects(manager.control(MAC, 'gain', 99), /gain/);
  await assert.rejects(manager.control(MAC, 'volume', 3), /no volume/);
  // A channel written while it's on is listened to at once
  await manager.writeChannels(MAC, 0, [{ id: 2, name: 'Airport', rx_hz: 121_500_000, mod: 'AM', scan: true }]);
  assert.deepEqual(w.posted.at(-1).channels.map((x) => x.id), [0, 1, 2]);

  await manager.disconnect(MAC);
  assert.ok(started.includes('stopped'));
  assert.equal(manager.radios()[0].state, 'disconnected');
  assert.equal(sdr.settings(MAC).on, false);
});

test('a dongle that won\'t open says why, and is tried again', { skip: !nodeSqlite }, async () => {
  const { sdr, manager } = await make();
  sdr.start = async () => { throw new Error('the dongle is in use: the TV-tuner driver may have it'); };
  await assert.rejects(manager.connect(MAC), /TV-tuner/);
  assert.equal(manager.radios()[0].detail, 'the dongle is in use: the TV-tuner driver may have it');
  assert.ok(manager.retries.has(MAC), 'retried later');
  manager.stopRetrying();
});

test('an SDR set to leave channels to other radios is told which they are hearing', { skip: !nodeSqlite }, async () => {
  const { store, sdr, manager } = await make();
  const { followOthers } = await import('../src/sdr/index.js');
  followOthers(manager, sdr);
  const UV = '38:00:00:00:00:02';
  const SCANNER = '38:00:00:00:00:03';
  store.saveRadio({ mac: UV, name: 'Handheld', model: 'UV-Pro' });
  store.saveRadio({ mac: SCANNER, name: 'Scanner', model: 'SDS150' });
  await manager.writeChannels(MAC, 0, [
    { id: 0, name: 'Town Fire', rx_hz: 154_100_000, scan: true },
    { id: 1, name: 'Town DPW', rx_hz: 154_250_000, scan: true },
    { id: 2, name: 'Campus', rx_hz: 463_300_000, scan: true },
  ]);
  const connecting = manager.connect(MAC);
  await new Promise((r) => setImmediate(r));
  const w = FakeWorker.last;
  w.say({ type: 'ready', tuner: 'R820T', gains: 29 });
  await connecting;
  const covered = () => w.posted.filter((m) => m.type === 'covered').at(-1)?.ids;
  assert.deepEqual(covered(), [], 'off by default, and nothing heard');

  manager.onEvent({ event: 'channels', mac: UV, channels: [{ id: 4, name: 'Fire', rx_hz: 154_100_000 }] });
  manager.onEvent({ event: 'status', mac: UV, state: 'connected' });
  manager.onEvent({ event: 'radio-status', mac: UV, in_rx: true, in_tx: false, rssi: 5, channel: 4 });
  assert.deepEqual(covered(), [], 'not while the setting is off');

  await manager.control(MAC, 'leaveToOthers', true);
  assert.deepEqual(covered(), [0], 'the handheld\'s channel');
  // A scanner says the frequency it's on
  manager.onEvent({ event: 'status', mac: SCANNER, state: 'connected' });
  manager.onEvent({ event: 'scanner-channel', mac: SCANNER, channel: 'Campus Pol', frequency: '463.3000' });
  manager.onEvent({ event: 'audio-start', mac: SCANNER });
  assert.deepEqual(covered(), [0, 2]);
  manager.onEvent({ event: 'radio-status', mac: UV, in_rx: false, in_tx: false, rssi: 0, channel: 4 });
  manager.onEvent({ event: 'audio-end', mac: SCANNER });
  assert.deepEqual(covered(), [], 'and back once they\'re quiet');
  // Its own channels never count
  w.say({ type: 'open', id: 1 });
  assert.deepEqual(covered(), []);
});
