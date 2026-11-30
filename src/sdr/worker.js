// One SDR's samples, read and listened to off the main thread: rtl_tcp in, what's heard out (src/sdr/index.js)
import { parentPort, workerData } from 'node:worker_threads';
import { RtlTcp } from './rtltcp.js';
import { Receiver } from './receiver.js';
import { SAMPLE_RATE } from './dsp.js';

const { host, port, settings, channels } = workerData;
const post = (m) => parentPort.postMessage(m);
const link = new RtlTcp({ host, port });
let rx = null;
let covered = [];

const make = (list) => {
  const r = new Receiver({
    channels: list,
    squelch: settings.squelch ?? 3,
    tune: (hz) => link.setFrequency(hz),
    on: (type, d) => post({ type, ...d }),
  });
  r.cover(covered);
  return r;
};

parentPort.on('message', (m) => {
  if (m.type === 'stop') {
    link.close();
    process.exit(0);
  }
  if (m.type === 'covered') covered = m.ids;
  if (!rx) return;
  if (m.type === 'squelch') rx.setSquelch(m.level);
  else if (m.type === 'hold') rx.hold(m.id, m.on);
  else if (m.type === 'lockout') rx.lockOut(m.id, m.on);
  else if (m.type === 'covered') rx.cover(m.ids);
  else if (m.type === 'gain') link.setGain(m.gain);
  else if (m.type === 'ppm') link.setPpm(m.ppm);
  else if (m.type === 'channels') rx = make(m.channels);
});

try {
  const head = await link.open();
  link.setSampleRate(SAMPLE_RATE);
  link.setPpm(settings.ppm ?? 0);
  link.setGain(settings.gain ?? 'auto');
  link.setAgc(false);
  if (settings.biasTee) link.setBiasTee(true);
  rx = make(channels);
  post({ type: 'ready', ...head });
  link.on('data', (b) => rx.push(b));
  link.on('close', () => {
    post({ type: 'closed', error: 'rtl_tcp closed the connection' });
    process.exit(0);
  });
  link.on('error', (e) => post({ type: 'closed', error: e.message }));
} catch (e) {
  post({ type: 'closed', error: e.message });
  process.exit(0);
}
