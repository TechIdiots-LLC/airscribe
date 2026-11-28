#!/usr/bin/env node
// Looks for Morse code in saved clips, as AirScribe does with each new one
// (src/morse.js): for trying the decoder on recordings already made.
//
//   node tools/morse.mjs FILE.wav|FOLDER ...
//
// A folder is searched for .wav files, and only those with Morse in them are
// listed: node tools/morse.mjs /var/lib/airscribe/clips
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { decodeMorse } from '../src/morse.js';
import { decodeWav } from '../src/wav.js';

function* wavs(path) {
  if (!statSync(path).isDirectory()) return yield path;
  for (const e of readdirSync(path, { withFileTypes: true })) {
    if (e.isDirectory()) yield* wavs(join(path, e.name));
    else if (e.name.endsWith('.wav')) yield join(path, e.name);
  }
}

const paths = process.argv.slice(2);
if (!paths.length) {
  console.error('usage: node tools/morse.mjs FILE.wav|FOLDER ...');
  process.exit(2);
}
let looked = 0;
let found = 0;
for (const p of paths) {
  const one = !statSync(p).isDirectory();
  for (const file of wavs(p)) {
    const wav = decodeWav(readFileSync(file));
    if (!wav) {
      if (one) console.log(`${file}: not a 16-bit mono WAV`);
      continue;
    }
    looked++;
    const m = decodeMorse(wav.pcm, wav.rate);
    if (m) found++;
    if (m || one) console.log(m ? `${file}: ${m.text}  (${m.wpm} WPM, ${m.hz} Hz)` : `${file}: no Morse`);
  }
}
if (looked > 1) console.log(`${found} of ${looked} clips had Morse in them`);
