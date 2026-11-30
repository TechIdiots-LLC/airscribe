import test from 'node:test';
import assert from 'node:assert/strict';
import { boxesIn, withoutBoxes } from '../src/boxes.js';

test('a fire alarm box is read however speech recognition wrote "box"', () => {
  assert.deepEqual(boxesIn([
    'A cardiac disorder, 125 Amory Street. Nearest box 2449 Amory and Addison Street, 1001.',
    'Brighton, nearest Fox 5331 Commonwealth, then Wallingford Road.',
    'Near Xbox 1369 Cambridge and Grove St. 409.',
    'U.S. Fox 1881 Hancock and Pearl Street, 954',
    'Near S-Box 2445 Washington Street at Eggleston Square.',
  ]), ['2449', '5331', '1369', '1881', '2445']);
  assert.deepEqual(boxesIn(['Engine 2 to 20 Fox Street', 'Box truck on Route 9', 'Fox 12, go ahead']), [], 'not a street, a truck, or a short number');
  assert.deepEqual(boxesIn(['nearest box 2449', 'Nearest Fox 2449.']), ['2449'], 'each once');
});

test("an address made of a box's number is left out, and the real one kept", () => {
  const found = { addresses: ['125 Amory Street', '2449 Amory Street', 'Amory and Addison Street'], roads: ['Amory Street'] };
  const out = withoutBoxes(found, ['2449']);
  assert.deepEqual(out.addresses, ['125 Amory Street', 'Amory and Addison Street']);
  assert.deepEqual(out.roads, ['Amory Street']);
  assert.deepEqual(out.unheard, [{ field: 'addresses', value: '2449 Amory Street', why: 'box' }]);
  assert.equal(withoutBoxes(found, []), found, 'with none said, untouched');
});
