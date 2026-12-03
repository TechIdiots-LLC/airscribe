import test from 'node:test';
import assert from 'node:assert/strict';
import { distinctPoints, grounded } from '../src/digest.js';

const crash = '#41 4:21 PM [PD F2 West] A crash with injuries at 1350 Main Street: a black Honda and another Honda, airbags out; fire on scene.';

test('the day so far: a sentence with a time or a death its lines don’t give is left out', () => {
  // What the model wrote for that crash, filling in how it ended
  const wrote = 'At 4:21 PM a crash with injuries was reported at 1350 Main Street, two Hondas with airbag deployment. '
    + 'Police and fire crews responded, and the crash was declared a fatality. The case was closed at 4:45 PM.';
  assert.equal(grounded(wrote, crash), 'At 4:21 PM a crash with injuries was reported at 1350 Main Street, two Hondas with airbag deployment.');
  assert.equal(grounded('At 12:59 AM a crash at 1350 Main Street. Fire was on scene.', crash), '',
    'a first sentence with the wrong time: the point goes');
  assert.equal(grounded('At 4:21pm a crash on Main Street.', crash), 'At 4:21pm a crash on Main Street.', 'written either way');
  assert.equal(grounded('Engine 3 found a dead end on Elm Street.', crash), 'Engine 3 found a dead end on Elm Street.', 'a dead end is a road');

  const deceased = '#58 5:53 PM [Regional] 206 Delta reports a deceased male at 71 Wayne Street.';
  assert.equal(grounded('At 5:53 PM 206 Delta found a man dead at 71 Wayne Street.', deceased),
    'At 5:53 PM 206 Delta found a man dead at 71 Wayne Street.', 'a death the lines give stays');
  assert.equal(grounded('Nothing else.', ''), 'Nothing else.', 'no times, no deaths: as written');
});

test('the day so far: a point repeating one before it is left out', () => {
  const fall = { text: 'A 63‑year‑old female who fell at 2 High Street was treated at 9:19 AM.', findings: [7] };
  const kept = distinctPoints([
    { text: 'A 99-year-old female with abdominal pain at 383 Mill Street.', findings: [5] },
    fall, { ...fall }, { ...fall }, { text: fall.text.toUpperCase(), findings: [8] },
    { text: 'Another call, the same transmissions.', findings: [7] },
    { text: 'Routine traffic: units ran 14 plates.', findings: [9, 10, 11] },
  ]);
  assert.deepEqual(kept.map((p) => p.findings), [[5], [7], [9, 10, 11]], 'the same words, or the same transmissions: once');
});
