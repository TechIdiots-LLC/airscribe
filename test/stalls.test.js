import test from 'node:test';
import assert from 'node:assert/strict';
import { watchStalls } from '../src/stalls.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a server held up longer than the limit says so', async () => {
  const lines = [];
  const stop = watchStalls({ everyMs: 20, stalledMs: 150, log: (l) => lines.push(l) });
  await sleep(60);
  assert.deepEqual(lines, [], 'nothing while it keeps answering');
  const until = performance.now() + 300;
  while (performance.now() < until);   // what a slow synchronous query does
  await sleep(60);
  stop();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[server\] stalled for 0\.[2-9] s/);
});
