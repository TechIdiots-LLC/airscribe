/**
 * Fire alarm boxes: fire dispatch ends a call with the street box nearest it, "nearest box 2449, Amory and Addison
 * Street", and speech recognition writes "box" as "Fox", "Xbox", "U.S. Fox" or "S-Box". The number is the box's, and
 * models took it for a house number ("2449 Amory Street"). See docs/findings.md#fire-alarm-boxes.
 */

import { words } from './roads.js';

const BOX = /\b(?:box|fox|xbox|s-?box|s-?bog|urspot)\b[\s,.]*(\d{3,5})\b/gi;

/**
 * The box numbers said in a transmission's readings.
 * @param {string[]} texts - The readings.
 * @returns {string[]} Each number once, as said ("2449").
 */
export function boxesIn(texts) {
  const out = new Set();
  for (const s of texts) for (const m of String(s ?? '').matchAll(BOX)) out.add(String(Number(m[1])));
  return [...out];
}

/**
 * The answer without the addresses whose house number is a box's, each kept in unheard.
 * @param {object} found - The answer.
 * @param {string[]} boxes - boxesIn() of its readings.
 * @returns {object} The answer.
 */
export function withoutBoxes(found, boxes) {
  if (!boxes.length) return found;
  const numbers = new Set(boxes);
  const unheard = [...(found.unheard ?? [])];
  const addresses = (found.addresses ?? []).filter((v) => {
    const first = words(v).split(' ')[0];
    const box = /^\d+$/.test(first) && numbers.has(String(Number(first)));
    if (box) unheard.push({ field: 'addresses', value: v, why: 'box' });
    return !box;
  });
  return { ...found, addresses, unheard };
}
