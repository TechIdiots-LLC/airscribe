import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMorse } from '../src/morse.js';

const sqlite = await import('node:sqlite').then(() => true, () => false);

const RATE = 32000;
const CODE = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', I: '..', K: '-.-', M: '--', N: '-.', O: '---', R: '.-.', S: '...',
  P: '.--.', T: '-', U: '..-', W: '.--', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 7: '--...', 9: '----.', '/': '-..-.',
};

// A fixed generator, so a failure repeats
function noise(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
}

/** Text keyed as Morse: a tone at `hz`, `wpm` fast, with hiss and some speed wobble, as samples. */
function keyed(text, { wpm = 20, hz = 700, hiss = 0.05, wobble = 0.1, lead = 0.3, seed = 1 } = {}) {
  const dot = 1.2 / wpm;
  const rnd = noise(seed);
  const parts = [];   // [on, seconds]
  const add = (on, units) => parts.push([on, units * dot * (1 + wobble * rnd() * 0.5)]);
  parts.push([false, lead]);
  for (const [w, word] of text.split(' ').entries()) {
    if (w) add(false, 7);
    for (const [l, ch] of [...word].entries()) {
      if (l) add(false, 3);
      for (const [m, mark] of [...CODE[ch]].entries()) {
        if (m) add(false, 1);
        add(true, mark === '.' ? 1 : 3);
      }
    }
  }
  parts.push([false, lead]);
  const out = [];
  let n = 0;
  for (const [on, s] of parts) {
    for (let k = 0; k < Math.round(s * RATE); k++, n++) {
      out.push((on ? 0.5 * Math.sin((2 * Math.PI * hz * n) / RATE) : 0) + hiss * rnd());
    }
  }
  return out;
}

const pcm = (xs) => {
  const b = Buffer.alloc(xs.length * 2);
  xs.forEach((v, i) => b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2));
  return b;
};

test('a repeater ID keyed as Morse is read', () => {
  const r = decodeMorse(pcm(keyed('W1ABC/R')), RATE);
  assert.equal(r?.text, 'W1ABC/R');
  assert.ok(Math.abs(r.wpm - 20) <= 2, `${r.wpm} WPM`);
  assert.ok(Math.abs(r.hz - 700) <= 10, `${r.hz} Hz`);
});

test('at other speeds and pitches, and through hiss', () => {
  assert.equal(decodeMorse(pcm(keyed('N1MNO RPT', { wpm: 12, hz: 1000 })), RATE)?.text, 'N1MNO RPT');
  assert.equal(decodeMorse(pcm(keyed('KC1DEW', { wpm: 30, hz: 450, seed: 3 })), RATE)?.text, 'KC1DEW');
  assert.equal(decodeMorse(pcm(keyed('W1ABC', { hiss: 0.3, seed: 5 })), RATE)?.text, 'W1ABC', 'hiss as loud as half the tone');
});

test('Morse after someone talking: the ID at the end of a transmission', () => {
  const rnd = noise(9);
  // A voice: a pitch that wanders, with its harmonics, in syllables
  const voice = [];
  let phase = 0;
  for (let n = 0; n < RATE * 2; n++) {
    const f0 = 120 + 40 * Math.sin(n / 3000);
    phase += (2 * Math.PI * f0) / RATE;
    const syllable = Math.sin((Math.PI * n) / 2400) ** 2;
    voice.push(syllable * [1, 2, 3, 4, 5, 6].reduce((s, h) => s + Math.sin(h * phase) / h, 0) * 0.3 + 0.03 * rnd());
  }
  assert.equal(decodeMorse(pcm([...voice, ...keyed('W1ABC/R', { seed: 2 })]), RATE)?.text, 'W1ABC/R');
  assert.equal(decodeMorse(pcm(voice), RATE), null, 'the voice alone is no Morse');
});

test('hiss, or one steady tone, is no Morse', () => {
  const rnd = noise(4);
  assert.equal(decodeMorse(pcm(Array.from({ length: RATE * 3 }, () => 0.4 * rnd())), RATE), null);
  const tone = Array.from({ length: RATE * 3 }, (_, n) => 0.5 * Math.sin((2 * Math.PI * 1000 * n) / RATE));
  assert.equal(decodeMorse(pcm(tone), RATE), null);
  assert.equal(decodeMorse(Buffer.alloc(0), RATE), null);
});

test('a clip with Morse in it keeps what it spelled', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Manager } = await import('../src/manager.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { EventEmitter } = await import('node:events');
  const store = new Store(':memory:', 'mock');
  const manager = new Manager({
    sidecar: Object.assign(new EventEmitter(), { call: async () => {} }), store, dataDir: mkdtempSync(join(tmpdir(), 'morse-')),
    audio: { sampleRate: RATE, preRollMs: 0, holdMs: 500, minMs: 200, maxMs: 60000, overlapMs: 0, energyThreshold: 0.05 },
    engine: { name: 'mock', transcribe: async () => ({ text: '' }) },
  });
  const clip = (xs) => ({ startMs: 0, durationMs: (xs.length / RATE) * 1000, pcm: pcm(xs), transmit: false });
  manager.onClip('AA:BB', clip(keyed('W1ABC/R')));
  const rnd = noise(4);
  manager.onClip('AA:BB', clip(Array.from({ length: RATE * 2 }, () => 0.4 * rnd())));
  const [id, hiss] = store.transmissions({ limit: 2 }).sort((a, b) => a.id - b.id);
  assert.deepEqual(id.details?.morse, { text: 'W1ABC/R', wpm: 20, hz: 700 });
  assert.equal(hiss.details, null, 'hiss has none');
  assert.deepEqual(store.transmissions({ q: 'w1abc' }).map((t) => t.id), [id.id], 'found by searching for the callsign');
});

test('a short ID, and one under hiss louder than it, strongest low down as a radio passes it', () => {
  assert.equal(decodeMorse(pcm(keyed('NR', { lead: 0.05 })), RATE)?.text, 'NR', 'two letters, the clip cut close');
  // Hiss low-passed, then cut below 300 Hz: most of its power just above the cut-off, as loud as the tone
  const rnd = noise(11);
  let lo = 0;
  let hp = 0;
  let prev = 0;
  const hiss = () => {
    lo += 0.12 * (rnd() - lo);
    hp = 0.94 * (hp + lo - prev);
    prev = lo;
    return hp;
  };
  const xs = keyed('W1ABC', { hz: 1060, hiss: 0, wpm: 23, lead: 1.5 }).map((v) => v * 0.35 + hiss());
  const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  const quiet = Array.from({ length: RATE }, hiss);
  assert.ok(rms(quiet) > 0.08, `hiss at ${rms(quiet).toFixed(2)}, about the tone's level`);
  assert.equal(decodeMorse(pcm(xs), RATE)?.text, 'W1ABC');
});
