/**
 * Findings: what a language model reads in the transcripts. Off until an admin
 * turns it on; signed-in users see it, the public never does (docs/findings.md).
 *
 * Each finished transcript from the default engine is sent, with the last few
 * minutes of its channel as context, to a model on an Ollama or OpenAI-style
 * server (llm-lxc's, say), which answers with a fixed shape: addresses, roads,
 * plates, vehicles, people, units, the kind of call and a one-line summary.
 * Those, and the transcript itself, are checked against the admins' watch list;
 * a match is kept, and can be posted to a webhook (Home Assistant, ntfy).
 *
 * What it keeps is about third parties heard on the radio, so it stays out of
 * the event stream, exports and the public view, and is deleted after
 * `keepDays`. Only admins change it or its watch list.
 */

import { createHash } from 'node:crypto';
import { boxesIn, withoutBoxes } from './boxes.js';
import { isStatic } from './quality.js';
import { heardValue, onlyHeard, said as heardIn } from './heard.js';
import { cuedIn, numerals, phonetic, platesIn, plausible, readPlates, variant } from './plates.js';
import { DAY_SYSTEM, Digest, HEADLINE_SYSTEM, HOUR_SYSTEM } from './digest.js';
import { Glossary } from './glossary.js';
import { TYPES, addressRoads, words } from './roads.js';
import { nameKey } from './uniden.js';
import { clockAt, timesIn, twelveHour, withoutTimes } from './times.js';

const KEYS = {
  enabled: 'findings.enabled', api: 'findings.api', url: 'findings.url', backupUrl: 'findings.backupUrl', model: 'findings.model',
  apiKey: 'findings.apiKey', webhook: 'findings.webhook', keepDays: 'findings.keepDays', againEngine: 'findings.againEngine',
  digest: 'findings.digest',
};
/** What a clip heard again is saved as: "turbo+again1" beside "turbo". */
export const AGAIN = /\+again(\d+)$/;
/** Why the model can ask for a clip to be heard again. */
const AGAIN_WHY = ['plate', 'number', 'road'];
const DEFAULTS = { api: 'ollama', model: 'qwen3:8b', keepDays: 30 };
/** What the model is given with each transmission, and the server's limits, set on the Admin page: whole numbers, capped. */
export const CONTEXT = {
  contextMinutes: { def: 5, min: 1, max: 30, what: 'look back 1 to 30 minutes' },
  contextCount: { def: 5, min: 0, max: 20, what: 'give 0 to 20 of the channel’s earlier transmissions' },
  othersCount: { def: 5, min: 0, max: 20, what: 'give 0 to 20 of the other channels’ transmissions' },
  sameCallSeconds: { def: 5, min: 0, max: 30, what: 'count another radio as the same call within 0 to 30 seconds' },
  waitMinutes: { def: 3, min: 0, max: 30, what: 'wait 0 to 30 minutes for the other speech engines' },
  findingsMinutes: { def: 15, min: 1, max: 60, what: 'give earlier findings from the last 1 to 60 minutes' },
  findingsCount: { def: 5, min: 0, max: 20, what: 'give 0 to 20 earlier findings' },
  againTimes: { def: 1, min: 0, max: 2, what: 'hear a clip again 0 to 2 times' },
  // The model server's: the day so far sizes its questions and answers to fit
  contextTokens: { def: 8192, min: 4096, max: 262144, what: 'give the model’s context as 4096 to 262144 tokens' },
  timeoutSeconds: { def: 120, min: 30, max: 1800, what: 'wait 30 to 1800 seconds for an answer' },
};
const OVERLAP_MS = 1000;             // two radios' clips of one call: one can start or end a second off
const ANSWER_MAX = 2048;           // tokens a model may write, thinking included: an answer is a few hundred
const MAIN_DOWN_MS = 2 * 60 * 1000;  // after the main server fails, the backup is asked first for this long
const QUEUE_MAX = 5000;
const SWEEP_MS = 60 * 60 * 1000;
const LEARN_MS = 15 * 60 * 1000;     // working out local terms, when nothing is waiting to be read
const LISTS = ['addresses', 'roads', 'plates', 'licenses', 'vehicles', 'people', 'units'];
/** Lists of letters and digits only, written without spaces or dashes. */
const CODED = new Set(['plates', 'licenses']);
/** What Admin → Findings → Plates, licenses and names keeps track of. */
const RECORDS = ['plates', 'licenses', 'people'];
const RECORDS_MAX = 500;
const BOLO_HOURS = 24;              // a BOLO's plate is watched this long
// A person described, not named: "89-year-old female", "the caller", "male in his 50s"
const DESCRIBED = /\d|\b(males?|females?|man|woman|men|women|boys?|girls?|child|children|kids?|juveniles?|patients?|subjects?|suspects?|callers?|drivers?|operators?|party|parties|residents?|persons?|people|individuals?|victims?|officers?|pedestrians?|occupants?|owners?|elderly|year|years|old|teens?|teenagers?|adults?|infants?|baby|unknown|someone|gentleman|lady|guy|mother|father|son|daughter|wife|husband|neighbou?rs?|friends?|staff|employees?|crew|units?|dispatch|dispatcher|control|net|station)\b/i;
/** Whether one of the model's people is a name. */
export const nameLike = (v) => /\b[A-Z][a-z'’-]+/.test(v) && !DESCRIBED.test(v);
/** Who is talking, as the model tells it: the Map colours roads by it. */
export const SERVICES = ['police', 'fire', 'ems', 'works', 'amateur', 'other'];

const TOWN_APART_KM = 3;            // a town said this far from the channel has its own roads looked at too

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** A place for the model's list: "Family Dollar (variety store, High Street)", "Brimfield (town)". */
export function placeSaid(p) {
  const what = p.kind === 'town' ? (['suburb', 'neighbourhood', 'quarter'].includes(p.class) ? 'part of town' : p.class)
    : String(p.class ?? 'place').replace(/_/g, ' ');
  return `${p.name} (${what}${p.street ? `, ${p.street}` : ''})`;
}

/** What the model is asked to answer with: a JSON schema, for the servers that can hold it to one. */
export const SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    incident: { type: 'string' },
    service: { type: 'string', enum: SERVICES },
    again: { type: 'string', enum: ['', ...AGAIN_WHY] },
    bolo: { type: 'string' },
    terms: { type: 'array', items: { type: 'string' } },
    ...Object.fromEntries(LISTS.map((k) => [k, { type: 'array', items: { type: 'string' } }])),
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          finding: { type: 'integer' }, field: { type: 'string', enum: LISTS }, was: { type: 'string' }, now: { type: 'string' },
        },
        required: ['finding', 'field', 'was', 'now'],
      },
    },
  },
  required: ['summary', 'incident', 'service', 'again', 'bolo', 'terms', ...LISTS, 'corrections'],
};

const SYSTEM = `You read transcripts of radio traffic (police, fire, EMS, public works, amateur radio), made by speech
recognition, which mishears words. Report only what the NEW transmission says; earlier transmissions on the same
channel, and on other channels in the same minutes, are given only so you can follow what's going on (a unit sent on
one channel and talking on another, a call that moves from dispatch to a fireground). Never report what only those
say. Other readings of the new transmission may follow it: another speech engine's, or another radio's that heard the
same frequency at the same moment. Those are the same words heard differently: use them together to work out what was
said. Answer with JSON:
- summary: one short sentence on what the new transmission says, or "" if it says nothing of substance. Be
  specific: say what was said, with its names and numbers (the unit, the place, the radio or antenna and its make
  and model, the band, the net), never only "a person discusses plans". Amateur traffic has no call to sum up:
  say what they're talking about, in up to two sentences. Say what happened, don't quote the words back ("The
  speaker says 'Receive one.'"): an acknowledgment, a greeting or a bare unit number is "". Dispatch naming units,
  a kind of call and an address is sending them: "Engine 16 and Ladder 11 are sent to a cardiac disorder at 35
  Second Street", not "Engine 16 reports"
- incident: the kind of call in a few words ("motor vehicle crash", "structure fire"), or "". When dispatch names
  one, keep its words: "a cardiac disorder" stays that, never "cardiac arrest"
- service: who is talking: "police", "fire", "ems", "works" (public works, highway, utilities, transit), "amateur"
  (ham radio), or "other". When the channel's service is given with its name, that's who talks on it: answer it
  unless the transmission is plainly another service (police heard on a fire channel). Letters read out ("Sierra
  Alpha") are said by every service, not only hams. Otherwise the channel's name helps: "Holden PD" is police,
  "Paxton FD" fire, and a channel named by a callsign ("W1BIM", "N1LHP") is an amateur repeater
- addresses: street addresses, intersections and named places, written as an address is ("412 Elm St",
  "Main St and Route 9", "Walmart on Route 20")
- roads: the names of the roads those mention, each once ("Elm Street", "Route 9")
- plates: vehicle registration plates, letters and digits only; a spelled-out phonetic alphabet becomes letters
  ("Adam Boy Charlie 1 2 3" is "ABC123"). When plates spelled out in the transmission are listed after it, report
  them as listed; the words they were spelled with ("Sierra", "Lima") are letters, not roads or people
- licenses: driver's licenses read out, letters and digits only ("Mass OLN Sierra 590-864-13" is "S59086413"). One
  comes after "OLN", "operator" or "license", often with its state. A Massachusetts one is S and eight digits, or SA
  and seven, or an older nine-digit number. A license is never a plate
- vehicles: vehicles described ("red Honda Civic")
- people: people named or described; not unit or badge numbers
- units: unit, car or apparatus names ("Engine 2", "Medic 4", "Car 12")
- corrections: when the new transmission clearly corrects a detail of an earlier finding listed, or repeats it more
  clearly (another house number, plate or street for the same thing), one entry per detail: finding (its number),
  field (addresses, roads, plates, licenses, vehicles, people or units), was (the earlier value, exactly as listed) and now
  (the right value). Never for a detail of another call
- again: when a detail that matters seems misheard, so hearing the clip again could get it: "plate" (a plate only
  partly heard), "number" (a house or unit number unclear), "road" (a road's or place's name that doesn't sound
  right); otherwise ""
- bolo: when the new transmission asks units to be on the lookout for someone or something (a BOLO, "be on the
  lookout", "attempt to locate", a broadcast for a stolen or wanted vehicle or a missing or wanted person), who or
  what to look for and why, in one short line ("white Ford F-150, plate 4SSR33, stolen from Elm Street"); put its
  plate, vehicle and people in their fields too. Otherwise ""
- terms: codes and local words in the new transmission whose meaning here you don't know, as said ("Q5",
  "Section 12", "Code 7"), and none that local terms listed with it explain; usually []
Use [] or "" for anything not said. Never guess: leave out what the text doesn't say.
Earlier findings, when listed, are what was worked out from earlier transmissions on any channel, each with its
number. They're context too: report their details again only when the new transmission says them.
A person's note on an earlier finding, or on the new transmission, was written by someone who checked it: trust it
over what was found or heard. Where it says how something was misheard ("grey, not great"), read the new
transmission the same way.
When roads near the channel are listed and the transmission means one of them (speech recognition often mishears a
road's name), write it as listed. Don't report a listed road the transmission doesn't mention.
When places near the channel are listed (towns and parts of town, businesses, schools) and the transmission means
one of them, write it as listed: a business or school is a named place in addresses ("Family Dollar on High
Street"), never a road; a town said goes after the street it's on ("26 East Hill Road, Brimfield").
Addresses checked, when listed after the transmission, say whether a house number said is on that street here. One
that isn't was misheard, or isn't a house number (a time, a unit): where two were said for one place, report the
one that's there.
A transmission marked as heard through static came in weak: its transcript is more likely to be wrong, or words made
up from noise. Report from it only what reads clearly, and nothing that seems invented.
Local terms, when listed after the transmission, say what a code or word means on this server's channels: use
them to understand it and to sum it up ("Code 4" might be "all is well"). Those marked "possibly" were worked out
from earlier traffic and may be wrong: trust the transmission over them. A number is a code only where it's said
as one, never a house, apartment or unit number.
Dispatch logs the time on the 24-hour clock ("en route 1447" is en route at 2:47 PM, "back in quarters 0555"). Write
a time on the 12-hour clock, with AM or PM: "at 2:47 PM", never "at 14:47" or "at 1447".
Times listed after the transmission are numbers said that are the time it was said: never a road, route, address or
unit. Speech recognition writes "en route" as "in route", "on scene" as "on seen", "Ladder" as "Letter" or
"Lateral", and "box" as "Fox" or "Xbox".
Fire alarm boxes listed after the transmission are the street box nearest the call, said by its number and the
corner it's on ("nearest box 2449, Amory and Addison Street"). The number is the box's, never a house number: don't
make an address of it.
Radio talk is short and plain. Keep to its words: don't fill in what a short transmission leaves out.

Examples (fields not shown are [] or ""):
1. Earlier on this channel: "Engine 2 respond to 20 Elm Street for the fall, 89-year-old female."
   New transmission: "Engine 2 en route."
   {"summary": "Engine 2 is en route.", "service": "fire", "units": ["Engine 2"]}
   (The address and patient were in the earlier one, not this one.)
2. New transmission: "Car 12, Mass reg 4 Sierra Sierra Romeo 33 on a gray Audi."
   Plates spelled out in it: 4SSR33
   {"summary": "Car 12 runs plate 4SSR33 on a gray Audi.", "service": "police", "plates": ["4SSR33"],
    "vehicles": ["gray Audi"], "units": ["Car 12"]}
3. New transmission: "This is N1VZ. I put up a new dipole for 40 meters and the IC-7300 is hearing Europe tonight."
   {"summary": "N1VZ put up a new 40-meter dipole and is hearing Europe on an Icom IC-7300.", "service": "amateur"}
4. New transmission: "Received, thank you."
   {"summary": ""}
5. New transmission: "No, you can put me in the area."
   {"summary": "A unit asks to be put in the area."}
6. New transmission: "Engine 3, I show you in route 1447."
   Times said in it: 1447 (2:47 PM)
   {"summary": "Dispatch shows Engine 3 en route at 2:47 PM.", "service": "fire", "units": ["Engine 3"]}
7. New transmission: "Operator is going to be Mass OLN Sierra 590-864-13."
   {"summary": "Dispatch gives the operator's Mass license, S59086413.", "service": "police", "licenses": ["S59086413"]}
8. New transmission: "All units BOLO a white Ford F-150, Mass 4 Sierra Sierra Romeo 33, stolen out of Elm Street."
   {"summary": "Dispatch asks all units to look out for a white Ford F-150, plate 4SSR33, stolen from Elm Street.",
    "service": "police", "bolo": "white Ford F-150, plate 4SSR33, stolen from Elm Street", "plates": ["4SSR33"],
    "vehicles": ["white Ford F-150"]}`;

// ---- Matching -------------------------------------------------------------

export { words };

/** Letters and digits only: "ABC-123", "abc 123" and "A B C 1 2 3" are all abc123. */
export const compact = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Whether a term looks like a plate: 2 to 10 letters and digits, both, maybe spaced ("ABC 123", "ABC-123"). */
const plateLike = (term) => /^[a-z0-9]+([ -][a-z0-9]+){0,2}$/i.test(term.trim()) &&
  /^[a-z0-9]{2,10}$/.test(compact(term)) && /\d/.test(term) && /[a-z]/i.test(term);

/**
 * Where a watched term turns up: in the transcript, or in what was found.
 * @param {string} term - The watch's term.
 * @param {string} text - The transcript.
 * @param {object|null} found - The model's answer.
 * @returns {{field: string, value: string} | null} The first place it was found, or null.
 */
export function matchTerm(term, text, found) {
  const t = words(term);
  if (!t) return null;
  const has = (s) => ` ${words(s)} `.includes(` ${t} `);
  if (plateLike(term)) {
    const c = compact(term);
    for (const field of CODED) for (const p of found?.[field] ?? []) if (compact(p) === c) return { field, value: p };
    if (compact(text).includes(c)) return { field: 'transcript', value: text };
  }
  for (const field of LISTS) for (const v of found?.[field] ?? []) if (has(v)) return { field, value: v };
  for (const field of ['summary', 'incident']) if (found?.[field] && has(found[field])) return { field, value: found[field] };
  if (has(text)) return { field: 'transcript', value: text };
  return null;
}

/**
 * The model's answer, held to the shape whatever it sent: lists of short strings, plates as letters and digits.
 * @param {unknown} raw - What it sent, parsed.
 * @returns {object} The answer.
 */
/** A service as the model wrote it, held to SERVICES: "Law" is police, "public works" works, "ham" amateur. */
export function serviceOf(v) {
  const s = String(v ?? '').toLowerCase();
  if (SERVICES.includes(s)) return s;
  if (/police|law|sheriff|\bpd\b|trooper/.test(s)) return 'police';
  if (/fire|\bfd\b/.test(s)) return 'fire';
  if (/ems|medic|ambulance|rescue/.test(s)) return 'ems';
  if (/works|highway|dpw|utilit|transit|water|road/.test(s)) return 'works';
  if (/amateur|\bham\b|repeater/.test(s)) return 'amateur';
  return 'other';
}

/** A channel's service, as the model is told it. */
const SERVICE_SAID = {
  police: 'a police channel', fire: 'a fire channel', ems: 'an EMS channel', works: 'a public works channel',
  amateur: 'an amateur radio repeater or simplex channel',
};

// Uniden's FuncTagId for a frequency: the service its database gives it (dispatch, tactical, talk)
const FUNC = { 2: 'police', 7: 'police', 23: 'police', 3: 'fire', 8: 'fire', 24: 'fire', 4: 'ems', 9: 'ems', 25: 'ems',
  13: 'amateur', 14: 'works', 26: 'works', 34: 'works' };

/**
 * A channel's service from its name, when the name says only one: "Holden PD" police, "Holden Fir" fire, a callsign
 * ("W1EMC Sout") amateur; "C8 Fire/EMS Dispatch", which says two, nothing.
 * @param {string} name - The channel.
 * @returns {string|null} The service.
 */
export function serviceByName(name) {
  const s = String(name ?? '');
  const said = [
    [/\b[aknw][a-z]?\d[a-z]{1,3}\b/i, 'amateur'],
    [/\b(pd|police|sheriff|law|trooper)\b/i, 'police'],
    [/\b(fd|fire|fir)\b/i, 'fire'],
    [/\b(ems|ambulance|medic)\b/i, 'ems'],
    [/\b(dpw|highway|works)\b/i, 'works'],
  ].filter(([re]) => re.test(s)).map(([, v]) => v);
  return said.length === 1 ? said[0] : null;
}

export function tidy(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const out = {
    summary: twelveHour(str(o.summary)), incident: str(o.incident, 80), service: serviceOf(o.service),
    again: AGAIN_WHY.includes(o.again) ? o.again : '',
    bolo: str(o.bolo, 200),
    terms: [...new Set((Array.isArray(o.terms) ? o.terms : []).map((v) => str(v, 40)).filter(Boolean))].slice(0, 5),
  };
  for (const k of LISTS) {
    const seen = new Set();
    out[k] = (Array.isArray(o[k]) ? o[k] : [])
      .map((v) => (CODED.has(k) ? compact(v).toUpperCase() : str(v, 120)))
      .filter((v) => v && (k !== 'plates' || (v.length >= 2 && v.length <= 10)) && (k !== 'licenses' || (v.length >= 5 && v.length <= 12)))
      .filter((v) => !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase()))
      .slice(0, 20);
  }
  const value = (field, v) => (CODED.has(field) ? compact(v).toUpperCase() : str(v, 120));
  out.corrections = (Array.isArray(o.corrections) ? o.corrections : [])
    .filter((c) => c && Number.isInteger(Number(c.finding)) && LISTS.includes(c.field))
    .map((c) => ({ finding: Number(c.finding), field: c.field, was: value(c.field, c.was), now: value(c.field, c.now) }))
    // A change, not the same words written another way
    .filter((c) => c.was && c.now && words(c.was) !== words(c.now))
    .slice(0, 5);
  return out;
}

/**
 * The JSON in a model's reply: its own thinking and code fences taken off.
 * @param {string} content - The reply.
 * @returns {unknown} Parsed.
 */
export function parseReply(content) {
  const s = String(content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('the model didn’t answer with JSON');
  return JSON.parse(s.slice(a, b + 1));
}

const PHONETIC = 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet Kilo Lima Mike November Oscar Papa ' +
  'Quebec Romeo Sierra Tango Uniform Victor Whiskey X-ray Yankee Zulu';

/**
 * What whisper is told before a clip it hears again. It takes a prompt as what was said just before, and writes
 * those words into noise or a word it can't make out ("Receive 11" became "Received", a mumble "Boulevard,
 * Whitaker"): so only the words that might be misheard, the alphabet for a plate, the roads near that sound like
 * something said for a road or a number.
 * @param {string} why - 'plate', 'number' or 'road'.
 * @param {string[]} roads - Roads near the channel that sound like something said.
 * @returns {string} The prompt.
 */
export function againPrompt(why, roads = []) {
  if (why === 'plate') return `${PHONETIC}.`;
  return `${roads.slice(0, 12).join(', ')}.`;
}

/**
 * Whether a transmission has what the model wants heard again: something read out like a plate, a number, a road.
 * The model asked for a plate on "Thank you" three times in four; heard again, the clip came back with the words
 * it was told.
 * @param {string} why - 'plate', 'number' or 'road'.
 * @param {string[]} texts - Its readings.
 * @param {string[]} near - Roads near its channel that sound like something said.
 * @returns {boolean}
 */
export function worthHearing(why, texts, near) {
  if (why === 'plate') {
    return texts.some((s) => cuedIn(s) || readPlates(s).plates.length || phonetic(s) >= 2);
  }
  // Heard again with the roads near: with none, it would hear the same
  if (!near.length) return false;
  const said = texts.map((s) => numerals(s));
  // A house number: digits with a road's kind a few words on ("42 Cutler Street")
  if (why === 'number') return said.some((t) => t.some((w, i) => /\d/.test(w) && t.slice(i + 1, i + 5).some((x) => TYPES.has(x))));
  return why === 'road' && said.some((t) => t.some((w) => TYPES.has(w)));
}

/**
 * An answer with the plates spelled out in the transmission, whether or not the model wrote them. One the model
 * wrote that's a variant of those (H6PTP38 for 6PTP38), or doesn't look like a plate (a unit, an apartment, a
 * callsign on a ham channel), is taken out, as `unheard` with why: 'plate'.
 * @param {object} found - onlyHeard() of the answer.
 * @param {string[]} plates - platesIn() of its readings.
 * @param {{cued: boolean, amateur?: boolean}} o - Whether "reg" or "plate" was said; whether it's a ham channel.
 * @returns {object} The answer.
 */
function withPlates(found, plates, { cued, amateur = false }) {
  const out = [];
  const not = [];
  for (const p of found.plates) {
    const ok = plates.includes(p) || (!plates.some((q) => variant(p, q)) && plausible(p, cued) && (cued || !amateur));
    (ok ? out : not).push(p);
  }
  return {
    ...found,
    plates: [...out, ...plates.filter((p) => !out.includes(p))].slice(0, 20),
    // A plate read out isn't "not said", though the first hearings, checked against, didn't finish it
    unheard: [...(found.unheard ?? []).filter((u) => u.field !== 'plates' || !plates.includes(u.value)),
      ...not.map((value) => ({ field: 'plates', value, why: 'plate' }))],
  };
}

/** The local terms a transmission says, for its prompt: known ones, then guesses, marked as such. */
function termLines(terms) {
  const known = terms.filter((t) => t.status === 'known');
  const guess = terms.filter((t) => t.status !== 'known');
  const line = (t) => `- ${t.term}: ${t.meaning}`;
  return [
    known.length ? `\nLocal terms said in it:\n${known.map(line).join('\n')}` : '',
    guess.length ? `\nPossibly (worked out from earlier traffic, not confirmed):\n${guess.map(line).join('\n')}` : '',
  ];
}

/** Working out what a local term means, from transmissions it was said in. */
const LEARN_SYSTEM = `You work out what a radio code or local word means where it was heard, from how it's used. You
get a term heard on police, fire, EMS or amateur radio in one area, and transmissions it was said in, each with its
channel, as speech recognition wrote them (it mishears words). Answer with JSON:
- meaning: what it most likely means there, in a few plain words ("all is well, no more help needed",
  "suicidal statements"), or "" when the transmissions don't show it. What it commonly means elsewhere may help,
  when the transmissions fit it. A unit's name ("Unit 26") means who or what that unit is, if they show it.
  Speech recognition mishears, so a term can be an ordinary word misheard: "nearest Fox 1546" is "nearest box", a
  fire alarm box; "Lateral 18" is "Ladder 18". Say that when it's so ("box, misheard: the fire alarm box nearest
  the call"). Never fall back on a meaning that would fit any code, such as "all clear"
- confidence: "high" only when the transmissions make it plain, "medium" when they point to it, "low" for a guess.
  A meaning from what it commonly means elsewhere, that the transmissions don't show, is at most "low"`;
const LEARN_SCHEMA = {
  type: 'object',
  properties: { meaning: { type: 'string' }, confidence: { type: 'string', enum: ['low', 'medium', 'high'] } },
  required: ['meaning', 'confidence'],
};

/** The instructions an admin can rewrite in Admin → Findings → Prompts; Reset puts these back (docs/findings.md#prompts). */
export const PROMPTS = {
  findings: { label: 'Reading each transmission', text: SYSTEM },
  hour: { label: 'Summing up each hour', text: HOUR_SYSTEM },
  day: { label: 'The day’s overview: each service’s part', text: DAY_SYSTEM },
  headline: { label: 'The day’s overview: its headline', text: HEADLINE_SYSTEM },
  terms: { label: 'Working out local terms', text: LEARN_SYSTEM },
};
/** What a prompt may name in braces, "{channel}"; `each` ones change with every transmission. */
export const PROMPT_VARS = {
  findings: {
    date: { what: 'the day it was said ("Sunday, November 30, 2026")' },
    time: { what: 'when it began ("2:47 PM")', each: true },
    channel: { what: 'its channel’s name', each: true },
    frequency: { what: 'its frequency in MHz ("460.3875")', each: true },
    service: { what: 'its channel’s service, when set (police, fire, ems, works, amateur)', each: true },
    radio: { what: 'the radio that heard it', each: true },
  },
  hour: { date: { what: 'the hour’s day' }, hour: { what: 'the hour ("8:00 AM to 9:00 AM")' } },
  day: { date: { what: 'the day summed up' }, service: { what: 'the part being written (police, fire, EMS, public works, amateur radio, other)' } },
  headline: { date: { what: 'the day summed up' } },
  terms: { date: { what: 'today' }, term: { what: 'the term being worked out ("Code 4")' } },
};
const PROMPT_MAX = 30_000;
const VAR = /\{([a-z]+)\}/g;
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const dateSaid = (ms) => new Date(ms).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

/** Words said: runs of letters or digits, so "24-7-9-5" is four. */
const count = (text) => (String(text ?? '').match(/[\p{L}\p{N}]+/gu) ?? []).length;
/** A transcript with the model's annotations ("(static)", "[BLANK_AUDIO]") taken out. */
const spoken = (text) => String(text ?? '').replace(/\([^)]*\)|\[[^\]]*\]|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();

export class Findings {
  /**
   * @param {object} o - Dependencies.
   * @param {import('./store.js').Store} o.store - Transmissions, transcripts and settings.
   * @param {import('node:events').EventEmitter} [o.manager] - Says when a transcript is done ('transcribed').
   * @param {string} [o.primary] - The default engine, whose transcripts are read.
   * @param {typeof fetch} [o.fetch] - For tests.
   * @param {() => number} [o.now] - The clock, for tests.
   */
  constructor({ store, manager, primary, engines = [], roads = null, fetch = globalThis.fetch, now = () => Date.now() }) {
    this.store = store;
    // Every engine that transcribes each clip: a transmission is read once they all have
    this.engines = [...new Set([primary, ...engines].filter(Boolean))];
    this.late = new Map();   // id → the timer that reads it should the other engines lag
    this.db = store.db;
    this.manager = manager;
    this.roads = roads;
    this.glossary = new Glossary(this.db, { now });
    this.primary = primary ?? null;
    this.fetch = fetch;
    this.now = now;
    this.queue = [];
    this.running = null;
    this.lastError = null;
    this.mainDownUntil = 0;
    this.db.exec(`
      -- What the model found in one transmission (docs/findings.md)
      CREATE TABLE IF NOT EXISTS findings (
        transmission_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL, model TEXT, result TEXT, error TEXT,
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS findings_time ON findings(created_at);
      -- Admin → Findings counts them by status: without it, reading every row's prompt and answer
      CREATE INDEX IF NOT EXISTS findings_status ON findings(status);
      -- What the admins watch for, and where it turned up
      CREATE TABLE IF NOT EXISTS finding_watches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        term TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS finding_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        watch_id INTEGER NOT NULL, transmission_id INTEGER NOT NULL,
        term TEXT NOT NULL, field TEXT NOT NULL, value TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(watch_id, transmission_id));
      CREATE INDEX IF NOT EXISTS finding_hits_tx ON finding_hits(transmission_id);`);
    // What was sent to the model with each
    const cols = new Set(this.db.prepare('PRAGMA table_info(findings)').all().map((c) => c.name));
    if (!cols.has('sent')) this.db.exec('ALTER TABLE findings ADD COLUMN sent TEXT');
    // The tokens and time it took; and what was found before a later transmission corrected it
    if (!cols.has('usage')) this.db.exec('ALTER TABLE findings ADD COLUMN usage TEXT');
    if (!cols.has('original')) this.db.exec('ALTER TABLE findings ADD COLUMN original TEXT');
    // Another radio's copy of a transmission read once: status 'copy', and the one read
    if (!cols.has('copy_of')) this.db.exec('ALTER TABLE findings ADD COLUMN copy_of INTEGER');
    // Why the clip was last sent to be heard again
    if (!cols.has('again')) this.db.exec('ALTER TABLE findings ADD COLUMN again TEXT');
    // A BOLO's plate, watched for a while: when it ends, and the BOLO's transmission
    const wcols = new Set(this.db.prepare('PRAGMA table_info(finding_watches)').all().map((c) => c.name));
    if (!wcols.has('expires_at')) this.db.exec('ALTER TABLE finding_watches ADD COLUMN expires_at INTEGER');
    if (!wcols.has('bolo_id')) this.db.exec('ALTER TABLE finding_watches ADD COLUMN bolo_id INTEGER');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS finding_corrections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transmission_id INTEGER NOT NULL, by_id INTEGER NOT NULL,
        field TEXT NOT NULL, was TEXT NOT NULL, now TEXT NOT NULL,
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS finding_corrections_tx ON finding_corrections(transmission_id);
      CREATE INDEX IF NOT EXISTS finding_corrections_by ON finding_corrections(by_id);
      -- A person's note on a finding ("grey, not great"): shown with it, and given to the model with it
      CREATE TABLE IF NOT EXISTS finding_notes (
        transmission_id INTEGER PRIMARY KEY,
        note TEXT NOT NULL, by TEXT, created_at INTEGER NOT NULL);`);
    this.digest = new Digest(this);
    this.onTranscribed = ({ id, engine }) => {
      // Heard again: read again, with it
      if (AGAIN.test(engine ?? '')) return this.add(id);
      if (!this.engines.length) return this.add(id);
      if (!this.engines.includes(engine)) return;
      const wait = this.number('waitMinutes') * 60_000;
      // Not waiting: the default engine's transcript alone
      if (!wait) return engine === this.primary ? this.add(id) : undefined;
      const marks = this.engines.map(() => '?').join(',');
      const { n } = this.db.prepare(`SELECT count(DISTINCT engine) AS n FROM transcripts
                                       WHERE transmission_id = ? AND engine IN (${marks}) AND status IN ('done', 'error')`)
        .get(id, ...this.engines);
      if (n >= this.engines.length) {
        clearTimeout(this.late.get(id));
        this.late.delete(id);
        this.add(id);
      } else if (engine === this.primary && !this.late.has(id)) {
        // The others are queued behind live transcription: don't wait on them for ever
        const t = setTimeout(() => {
          this.late.delete(id);
          if (!this.db.prepare('SELECT 1 FROM findings WHERE transmission_id = ?').get(id)) this.add(id);
        }, wait);
        t.unref?.();
        this.late.set(id, t);
      }
    };
  }

  /** Listen for transcripts, and delete what's past keeping now and then. */
  start() {
    this.manager?.on('transcribed', this.onTranscribed);
    this.sweep();
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref?.();
    this.learning = setInterval(() => {
      if (this.enabled() && !this.queue.length && !this.running) this.learn().catch((e) => console.error(`[findings] local terms: ${e.message}`));
    }, LEARN_MS);
    this.learning.unref?.();
    this.digest.start();
  }

  stop() {
    this.manager?.off('transcribed', this.onTranscribed);
    clearInterval(this.timer);
    clearInterval(this.learning);
    this.digest.stop();
    for (const t of this.late.values()) clearTimeout(t);
    this.late.clear();
    this.queue = [];
  }

  // ---- Settings -------------------------------------------------------------

  get(name) {
    return this.store.setting(KEYS[name]) ?? DEFAULTS[name] ?? '';
  }

  /** One of CONTEXT's numbers, as saved or its default. */
  number(name) {
    const v = this.store.setting(`findings.${name}`);
    return v == null || !Number.isFinite(Number(v)) ? CONTEXT[name].def : Number(v);
  }

  /** @returns {boolean} Whether it's on and has somewhere to send. */
  enabled() {
    return this.get('enabled') === '1' && Boolean(this.get('url') && this.get('model'));
  }

  /** What the Admin page shows: never the API key itself. */
  settings() {
    return {
      enabled: this.get('enabled') === '1',
      api: this.get('api'),
      url: this.get('url'),
      backupUrl: this.get('backupUrl'),
      model: this.get('model'),
      apiKey: Boolean(this.store.setting(KEYS.apiKey)),
      webhook: this.get('webhook'),
      keepDays: Number(this.get('keepDays')),
      ...Object.fromEntries(Object.keys(CONTEXT).map((k) => [k, this.number(k)])),
      // What a clip can be heard again with: the engines that take a prompt
      againEngine: this.get('againEngine') || this.primary,
      againEngines: [...(this.manager?.engines?.entries?.() ?? [])].filter(([, e]) => e.prompts).map(([n]) => n),
      ready: this.enabled(),
      queued: this.queue.length,
      lastError: this.lastError,
      roads: this.roads?.stats() ?? null,
      counts: {
        findings: this.db.prepare("SELECT count(*) AS n FROM findings WHERE status != 'copy'").get().n,
        hits: this.db.prepare('SELECT count(*) AS n FROM finding_hits').get().n,
      },
      terms: this.glossary.counts(),
      // The day so far, summed up each hour (docs/findings.md#the-day-so-far)
      digest: this.store.setting(KEYS.digest) !== '0',
      // The biggest prompt of the last day, as the server counted it: how near the model's context window it comes
      biggestPrompt: this.db.prepare(`SELECT max(json_extract(usage, '$.prompt')) AS n FROM findings
                                        WHERE usage IS NOT NULL AND created_at >= ?`).get(this.now() - 86_400_000).n ?? null,
    };
  }

  /**
   * What any signed-in user sees of it: whether it's on and how much is kept; not where it sends, or its errors,
   * which name the server.
   * @returns {object} The status, and the instructions the model is given.
   */
  status() {
    return {
      enabled: this.get('enabled') === '1',
      ready: this.enabled(),
      queued: this.queue.length,
      roads: Boolean(this.roads?.stats().ways),
      counts: {
        findings: this.db.prepare("SELECT count(*) AS n FROM findings WHERE status != 'copy'").get().n,
        hits: this.db.prepare('SELECT count(*) AS n FROM finding_hits').get().n,
      },
      // When the last was made: where speaking new ones starts from
      latestAt: this.db.prepare("SELECT max(created_at) AS n FROM findings WHERE status = 'done'").get().n ?? 0,
      instructions: this.prompt('findings'),
    };
  }

  // ---- Prompts --------------------------------------------------------------

  /** One of PROMPTS as an admin rewrote it, else its default; its braces left in. */
  prompt(name) {
    return this.store.setting(`findings.prompt.${name}`) ?? PROMPTS[name].text;
  }

  /**
   * A prompt ready to send: its variables filled in, one with no value as "unknown".
   * @param {string} name - One of PROMPTS.
   * @param {object} [vars] - Its values, by PROMPT_VARS' names.
   * @param {number} [at] - The time {date} is the day of.
   * @returns {string}
   */
  system(name, vars = {}, at = this.now()) {
    const all = { date: dateSaid(at), ...vars };
    return this.prompt(name).replace(VAR, (m, k) => (Object.hasOwn(PROMPT_VARS[name], k) ? String(all[k] ?? 'unknown') : m));
  }

  /** What Admin → Findings → Prompts shows: each as used, its default, its variables, and whether it was edited. */
  prompts() {
    return Object.entries(PROMPTS).map(([name, p]) => {
      const saved = this.store.setting(`findings.prompt.${name}`);
      return {
        name, label: p.label, text: saved ?? p.text, default: p.text, edited: saved != null,
        // AirScribe's own changed since it was edited: Reset takes the new one
        defaultChanged: saved != null && this.store.setting(`findings.promptBase.${name}`) !== hash(p.text),
        vars: Object.entries(PROMPT_VARS[name]).map(([k, v]) => ({ name: k, what: v.what, each: Boolean(v.each) })),
      };
    });
  }

  /**
   * Rewrite a prompt. The same as the default is the default, so it follows AirScribe's changes again.
   * @param {string} name - One of PROMPTS.
   * @param {string} text - The new instructions.
   * @returns {object[]} prompts().
   */
  savePrompt(name, text) {
    if (!Object.hasOwn(PROMPTS, name)) throw fail('there’s no such prompt', 404);
    const t = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!t) throw fail('a prompt can’t be empty: Reset to default puts AirScribe’s back');
    if (t.length > PROMPT_MAX) throw fail(`a prompt can be up to ${PROMPT_MAX.toLocaleString('en-US')} characters`);
    const unknown = [...new Set([...t.matchAll(VAR)].map((m) => m[1]))].filter((k) => !Object.hasOwn(PROMPT_VARS[name], k));
    if (unknown.length) {
      const list = (ks) => ks.map((k) => `{${k}}`).join(', ');
      throw fail(`${list(unknown)} isn’t a variable this prompt has: it has ${list(Object.keys(PROMPT_VARS[name]))}`);
    }
    if (t === PROMPTS[name].text.trim()) return this.resetPrompt(name);
    this.store.setSetting(`findings.prompt.${name}`, t);
    this.store.setSetting(`findings.promptBase.${name}`, hash(PROMPTS[name].text));
    return this.prompts();
  }

  /** Put a prompt's default back. @returns {object[]} prompts(). */
  resetPrompt(name) {
    if (!Object.hasOwn(PROMPTS, name)) throw fail('there’s no such prompt', 404);
    this.store.setSetting(`findings.prompt.${name}`, null);
    this.store.setSetting(`findings.promptBase.${name}`, null);
    return this.prompts();
  }

  /**
   * Save the Admin page's form. An API key left blank keeps the saved one.
   * @param {object} body - enabled, api, url, backupUrl, model, apiKey, webhook, keepDays, CONTEXT's numbers; or forgetKey.
   * @returns {object} settings().
   */
  save({ enabled, api, url, backupUrl, model, apiKey, webhook, keepDays, forgetKey, againEngine, digest, ...rest } = {}) {
    if (againEngine !== undefined && againEngine !== '') {
      if (!this.manager?.engines?.get?.(String(againEngine))?.prompts) throw fail('hear clips again with an engine that takes a prompt (whisper-server)');
    }
    const numbers = {};
    for (const [k, c] of Object.entries(CONTEXT)) {
      if (rest[k] === undefined || rest[k] === '') continue;
      const n = Number(rest[k]);
      if (!Number.isInteger(n) || n < c.min || n > c.max) throw fail(c.what);
      numbers[k] = n;
    }
    const http = (v, what) => {
      const s = String(v ?? '').trim();
      if (s && !/^https?:\/\/[^\s]+$/i.test(s)) throw fail(`the ${what} is an http:// or https:// address`);
      if (s.length > 500) throw fail(`that ${what} is too long`);
      return s.replace(/\/+$/, '');
    };
    if (api !== undefined && !['ollama', 'openai'].includes(api)) throw fail('the server is ollama or openai');
    const u = url === undefined ? undefined : http(url, 'server address');
    const b = backupUrl === undefined ? undefined : http(backupUrl, 'backup address');
    const w = webhook === undefined ? undefined : http(webhook, 'webhook');
    const m = model === undefined ? undefined : String(model).trim();
    if (m !== undefined && (m.length > 200 || /\s/.test(m))) throw fail('that isn’t a model name');
    let days;
    if (keepDays !== undefined) {
      days = Number(keepDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw fail('keep findings for 1 to 3650 days');
    }
    const on = enabled === undefined ? undefined : Boolean(enabled);
    if (on && !(u ?? this.get('url'))) throw fail('give the server’s address before turning it on');
    if (api !== undefined) this.store.setSetting(KEYS.api, api);
    if (u !== undefined) this.store.setSetting(KEYS.url, u || null);
    if (b !== undefined) this.store.setSetting(KEYS.backupUrl, b || null);
    if (m !== undefined) this.store.setSetting(KEYS.model, m || null);
    if (w !== undefined) this.store.setSetting(KEYS.webhook, w || null);
    if (days !== undefined) this.store.setSetting(KEYS.keepDays, days);
    if (apiKey) this.store.setSetting(KEYS.apiKey, String(apiKey).slice(0, 500));
    if (forgetKey === true) this.store.setSetting(KEYS.apiKey, null);
    if (on !== undefined) this.store.setSetting(KEYS.enabled, on ? '1' : null);
    if (digest !== undefined) this.store.setSetting(KEYS.digest, digest ? null : '0');
    for (const [k, n] of Object.entries(numbers)) this.store.setSetting(`findings.${k}`, n);
    if (againEngine !== undefined) this.store.setSetting(KEYS.againEngine, String(againEngine) || null);
    if (!this.enabled()) this.queue = [];
    return this.settings();
  }

  // ---- The model ------------------------------------------------------------

  /**
   * Ask the model about one transmission.
   * @param {string} text - The new transmission's transcript.
   * @param {string[]} [context] - The channel's transcripts just before it, oldest first.
   * @param {{channel?: string|null, roads?: string[]}} [about] - The channel's name, and roads near it that sound
   *   like something said.
   * @returns {Promise<object>} tidy() of its answer.
   */
  async ask(text, context = [], about = {}) {
    return (await this.send(this.message(text, context, about))).found;
  }

  /**
   * What the model is told about one transmission, besides the instructions (SYSTEM).
   * @param {string} text - The new transmission's transcript.
   * @param {(string|{text: string, static?: boolean})[]} [context] - The channel's transcripts just before it.
   * @param {{channel?: string|null, roads?: string[], static?: boolean, others?: object[]}} [about] - The channel's
   *   name, roads near it that sound like something said, whether the new one came through static, and other
   *   channels' transmissions just before ({channel, ago, text, static}), and other readings of the new one: another
   *   engine's ({text}) or another radio's ({channel, text}); places near it said (Roads.placeHint) and the house
   *   numbers said, checked (Roads.checkAddresses).
   * @returns {string} The user message.
   */
  message(text, context = [], { channel = null, roads = [], static: noisy = false, others = [], readings = [], findings = [], plates = [], times = [], boxes = [], service = null, terms = [], note = null, places = [], addresses = [] } = {}) {
    const said = (c) => (typeof c === 'string' ? c : `${c.static ? '(heard through static) ' : ''}${c.text}`);
    const where = (c) => `[${c.channel ?? 'channel unknown'}, ${c.ago < 60_000 ? 'under a minute' : `${Math.round(c.ago / 60_000)} min`} before] `;
    const found = (f) => [f.found.summary, ...LISTS.filter((k) => f.found[k]?.length).map((k) => `${k}: ${f.found[k].join(', ')}`),
      f.note ? `a person's note on it: ${f.note}` : ''].filter(Boolean).join('; ');
    return [
      channel ? `Channel: ${channel}${service ? ` (${SERVICE_SAID[service]})` : ''}\n` : '',
      roads.length ? `Roads near this channel with names like words said:\n${roads.join('; ')}\n` : '',
      places.length ? `Places near this channel with names like words said:\n${places.map(placeSaid).join('; ')}\n` : '',
      findings.length ? `Earlier findings:\n${findings.map((f) => `- finding ${f.id} ${where(f)}${found(f)}`).join('\n')}\n` : '',
      others.length ? `Meanwhile on other channels:\n${others.map((c) => `- ${where(c)}${said(c)}`).join('\n')}\n` : '',
      context.length ? `Earlier on this channel:\n${context.map((c) => `- ${said(c)}`).join('\n')}\n` : '',
      `New transmission${noisy ? ', heard through static (weak signal: the transcript may be wrong)' : ''}:\n${text}`,
      readings.length ? `\nOther readings of the new transmission:\n${readings.map((r) => `- ${r.channel
        ? `another radio on the same frequency (${r.channel})`
        : r.again ? 'heard again, told which words to expect (so it may lean to them)' : 'another speech engine'}: ${r.text}`)
        .join('\n')}` : '',
      plates.length ? `\nPlates spelled out in it: ${plates.join(', ')}` : '',
      times.length ? `\nTimes said in it: ${times.map((x) => `${x.said} (${x.clock})`).join(', ')}` : '',
      boxes.length ? `\nFire alarm boxes said in it: ${boxes.join(', ')}` : '',
      addresses.length ? `\nAddresses said, checked against the map: ${addresses.map((a) => (a.there
        ? `${a.number} ${a.road} is there` : `${a.number} ${a.road} isn't (its numbers run ${a.low} to ${a.high})`)).join('; ')}` : '',
      ...termLines(terms),
      note ? `\nA person's note on this transmission, from reading it before: ${note}` : '',
    ].filter(Boolean).join('\n');
  }

  /**
   * Send one user message, with the instructions, and tidy the answer.
   * @param {string} user - message().
   * @param {{vars?: object, at?: number}} [o] - The prompt's variables (PROMPT_VARS.findings), and when it was said.
   * @returns {Promise<{found: object, usage: {prompt?: number, answer?: number, ms: number}}>} tidy() of its
   *   answer, and the tokens the server counted for the prompt and the answer.
   */
  async send(user, { vars, at } = {}) {
    const { reply, usage } = await this.ask(user, { system: this.system('findings', vars, at) });
    return { found: tidy(reply), usage };
  }

  /**
   * One question to the model, with its own instructions and the schema its answer must follow.
   * @param {string} user - The question.
   * @param {{system?: string, schema?: object, name?: string}} [o] - The instructions and schema; Findings' own by default.
   * @returns {Promise<{reply: unknown, usage: object}>} The parsed answer, and what it took.
   */
  async ask(user, { system = this.system('findings'), schema = SCHEMA, name = 'findings', most = ANSWER_MAX, since = this.now() } = {}) {
    const t0 = since;
    const url = this.get('url');
    const model = this.get('model');
    if (!url || !model) throw fail('Findings has no server or model: set them in Admin → Findings.');
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const key = this.store.setting(KEYS.apiKey);
    const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
    const ollama = this.get('api') === 'ollama';
    // Ollama's own API holds the answer to the schema and can turn a model's thinking off; an OpenAI-style
    // server is asked for the schema the way OpenAI's API asks. gpt-oss always thinks: as little as it can
    const always = /gpt-oss/i.test(model);
    const [path, body] = ollama
      ? ['/api/chat', { model, messages, stream: false, think: always ? 'low' : false, format: schema,
          options: { temperature: 0, num_predict: most } }]
      : ['/v1/chat/completions', {
          model, messages, temperature: 0, max_tokens: most, ...(always ? { reasoning_effort: 'low' } : {}),
          response_format: { type: 'json_schema', json_schema: { name, schema } },
        }];
    // A model loading onto the card for the first call takes a while; a long answer longer
    const wait = this.number('timeoutSeconds');
    // The backup, same model and key, is tried only when the main server can't be reached, times out or fails (5xx);
    // after that it goes first for a while, so each call doesn't wait on a server that's down
    const backup = this.get('backupUrl');
    const servers = backup && backup !== url ? [url, backup] : [url];
    if (servers.length > 1 && this.mainDownUntil > this.now()) servers.reverse();
    const failed = [];
    let res;
    let used;
    for (const [i, server] of servers.entries()) {
      const last = i === servers.length - 1;
      try {
        res = await this.fetch(`${server}${path}`, {
          method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(wait * 1000),
        });
      } catch (e) {
        failed.push(e.name === 'TimeoutError' ? `${server} didn’t answer within ${wait % 60 ? `${wait} seconds` : `${wait / 60} minutes`}`
          : `can’t reach ${server}: ${e.cause?.message ?? e.message}`);
        if (server === url && backup) this.mainDownUntil = this.now() + MAIN_DOWN_MS;
        if (last) throw new Error(failed.join('; '));
        continue;
      }
      if (res.status >= 500 && !last) {
        failed.push(`${server} answered ${res.status}`);
        if (server === url) this.mainDownUntil = this.now() + MAIN_DOWN_MS;
        continue;
      }
      if (server === url) this.mainDownUntil = 0;
      used = server;
      break;
    }
    const reply = await res.json().catch(() => null);
    if (!res.ok) throw new Error([...failed, `${used} answered ${res.status}: ${reply?.error?.message ?? reply?.error ?? res.statusText}`].join('; '));
    const content = ollama ? reply?.message?.content : reply?.choices?.[0]?.message?.content;
    // Stopped at the most it may write: a model going round in circles, not an answer
    if ((ollama ? reply?.done_reason : reply?.choices?.[0]?.finish_reason) === 'length') {
      // Once more with twice the room: gpt-oss now and then thinks past it
      if (most < ANSWER_MAX * 2) return this.ask(user, { system, schema, name, most: ANSWER_MAX * 2, since: t0 });
      const asked = ollama ? reply?.prompt_eval_count : reply?.usage?.prompt_tokens;
      // Where they went: no answer at all is thinking that ran away; a long one, an answer going round in circles
      const wrote = String(content ?? '').length;
      const why = [Number.isInteger(asked) ? `a question of ${asked} tokens` : '',
        wrote ? `${wrote} characters of answer, the rest thinking` : 'all of it thinking'].filter(Boolean).join('; ');
      // A caller with a smaller question to ask instead (the day so far) knows by `tooLong`
      throw Object.assign(new Error(`the model wrote ${most} tokens without finishing its answer (${why})`), { tooLong: true });
    }
    const n = (v) => (Number.isInteger(v) && v >= 0 ? v : undefined);
    const usage = ollama
      ? { prompt: n(reply?.prompt_eval_count), answer: n(reply?.eval_count) }
      : { prompt: n(reply?.usage?.prompt_tokens), answer: n(reply?.usage?.completion_tokens) };
    return { reply: parseReply(content), usage: { ...usage, ms: this.now() - t0, ...(used !== url ? { backup: true } : {}) } };
  }

  /**
   * Work out what collected local terms mean: each said often enough is sent with the transmissions it was said
   * in, and what the model makes of it is kept as a guess, for an admin to accept or reject. Its own earlier guess
   * isn't given, so one guess doesn't confirm itself.
   * @param {{max?: number}} [o] - How many terms at most.
   * @returns {Promise<{asked: number, guessed: number}>} How many were sent, and how many came back with a meaning.
   */
  async learn({ max = 5 } = {}) {
    if (this.learningNow) return { asked: 0, guessed: 0, busy: true };
    this.learningNow = true;
    let asked = 0;
    let guessed = 0;
    try {
      for (const e of this.glossary.toWorkOut(max)) {
        const seen = this.glossary.seen(e.id);
        const user = `Term: ${e.term}\n\nSaid in:\n${seen.map((s) => `- [${s.channel ?? 'channel unknown'}] ${s.text}`).join('\n')}`;
        const { reply } = await this.ask(user, { system: this.system('terms', { term: e.term }), schema: LEARN_SCHEMA, name: 'term' });
        asked++;
        if (this.glossary.workedOut(e.id, reply ?? {})?.status === 'guess') guessed++;
      }
    } finally {
      this.learningNow = false;
    }
    return { asked, guessed };
  }

  /**
   * The Admin page's Test: a made-up transmission through the model.
   * @param {string} [text] - What to send; a sample otherwise.
   * @returns {Promise<{model: string, ms: number, text: string, found: object}>} The answer and how long it took.
   */
  async test(text) {
    const sample = String(text ?? '').trim().slice(0, 2000) ||
      'Car 12 respond to 412 Elm Street for a two car MVA, plate on the Honda is Adam Boy Charlie 1 2 3.';
    const t0 = this.now();
    const plates = platesIn([sample]);
    const sent = this.message(sample, [], { plates });
    const reply = await this.send(sent);
    const { usage } = reply;
    const found = withPlates(onlyHeard(reply.found, heardIn([sample])), plates, { cued: cuedIn(sample) });
    return { model: this.get('model'), ms: this.now() - t0, text: sample, sent, found, usage };
  }

  // ---- The queue ------------------------------------------------------------

  /** Queue a transmission whose default transcript is done. */
  add(id) {
    if (!this.enabled() || this.queue.length >= QUEUE_MAX || this.queue.includes(id)) return;
    this.queue.push(id);
    this.drain();
  }

  /**
   * Queue the transmissions of the last `hours` that have a transcript and no findings yet.
   * @param {number} hours - How far back.
   * @returns {{queued: number}} How many.
   */
  backfill(hours) {
    if (!this.enabled()) throw fail('turn Findings on first');
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 365) throw fail('give a number of hours');
    const rows = this.db.prepare(`
      SELECT t.id FROM transmissions t
        JOIN transcripts x ON x.transmission_id = t.id AND x.status = 'done' AND (? IS NULL OR x.engine = ?)
       WHERE t.started_at >= ? AND NOT EXISTS (SELECT 1 FROM findings f WHERE f.transmission_id = t.id)
       ORDER BY t.started_at LIMIT ?`).all(this.primary, this.primary, this.now() - h * 3600_000, QUEUE_MAX);
    let queued = 0;
    for (const { id } of rows) {
      if (this.queue.length >= QUEUE_MAX) break;
      if (!this.queue.includes(id)) (this.queue.push(id), queued++);
    }
    this.drain();
    return { queued };
  }

  /** Work through the queue, one at a time, while it's on. */
  drain() {
    // Cleared once settled (a finally inside would run before the assignment when there's nothing to do), and
    // started again for anything queued in between
    this.running ??= this.work().finally(() => {
      this.running = null;
      if (this.queue.length && this.enabled()) this.drain();
    });
    return this.running;
  }

  async work() {
    while (this.queue.length && this.enabled()) await this.read(this.queue.shift());
  }

  /**
   * One transmission: its transcript and context to the model, then the watches.
   * @param {number} id - The transmission.
   * @returns {Promise<void>}
   */
  /**
   * A transmission's transcripts, the default engine's first, each with what was said.
   * @param {number} id - The transmission.
   * @returns {{engine: string, text: string}[]} Those with two words or more, the best first: the default engine's,
   *   else the one that heard most.
   */
  readings(id) {
    const all = this.db.prepare("SELECT engine, text FROM transcripts WHERE transmission_id = ? AND status = 'done'").all(id)
      .map((r) => ({ engine: r.engine, text: spoken(r.text) })).filter((r) => count(r.text) >= 2);
    // A clip heard again comes after the first hearings: it was told what to expect
    return all.sort((a, b) => (b.engine === this.primary) - (a.engine === this.primary) ||
      AGAIN.test(a.engine) - AGAIN.test(b.engine) || count(b.text) - count(a.text));
  }

  async read(id) {
    const t = this.db.prepare('SELECT id, mac, started_at, duration_ms, channel_name, channel_hz, snr_db FROM transmissions WHERE id = ?').get(id);
    const heard = t ? this.readings(id) : [];
    // Nothing said by any engine (a beep, static): nothing to read
    if (!heard.length) return;
    // The default engine heard no words at all: what one other engine makes of it is most often noise made words
    const own = this.primary && this.db.prepare(`SELECT text FROM transcripts
                                                  WHERE transmission_id = ? AND engine = ? AND status = 'done'`).get(id, this.primary);
    const unsaid = own && !count(spoken(own.text));
    const text = heard[0].text;
    const same = (a, b) => words(a) === words(b);
    // The same transmission from another radio on the frequency: another reading, not other traffic. On the air at
    // the same time too: on a busy frequency the next call starts within seconds of this one. And each the other's
    // nearest: a short "thank you" just before a call isn't that call on the other radio
    const sameCall = this.number('sameCallSeconds') * 1000;
    const copies = t.channel_hz && sameCall ? this.db.prepare(`
      SELECT c.id, c.channel_name FROM transmissions c
       WHERE c.channel_hz = ? AND c.mac IS NOT ? AND c.id != ? AND abs(c.started_at - ?) <= ?
         AND c.started_at < ? AND c.started_at + c.duration_ms > ?
         AND NOT EXISTS (SELECT 1 FROM transmissions o
                          WHERE o.started_at BETWEEN ? AND ? AND o.channel_hz = c.channel_hz AND o.id NOT IN (c.id, ?)
                            AND ((o.mac IS ? AND abs(o.started_at - c.started_at) < abs(? - c.started_at))
                              OR (o.mac IS c.mac AND abs(o.started_at - ?) < abs(c.started_at - ?))))`)
      .all(t.channel_hz, t.mac, id, t.started_at, sameCall,
        t.started_at + (t.duration_ms ?? 0) + OVERLAP_MS, t.started_at - OVERLAP_MS,
        t.started_at - 2 * sameCall, t.started_at + 2 * sameCall, id, t.mac, t.started_at, t.started_at, t.started_at) : [];
    // A copy already read is the finding for both: this one is attached to it
    const first = copies.map((c) => this.db.prepare(`SELECT transmission_id AS id, status, sent FROM findings
                                                      WHERE transmission_id = ? AND status IN ('done', 'error')`).get(c.id))
      .find(Boolean);
    if (first) return this.attach(t, text, first);
    const readings = [
      ...heard.slice(1).map((r) => ({ text: r.text, again: AGAIN.test(r.engine) })),
      ...copies.flatMap((c) => this.readings(c.id).slice(0, 1).map((r) => ({ channel: c.channel_name, text: r.text }))),
    ].filter((r, i, all) => !same(r.text, text) && all.findIndex((o) => same(o.text, r.text)) === i);
    // ...unless another radio heard words too, or a second engine did: then something was said
    if (unsaid && heard.length < 2 && !readings.some((r) => r.channel)) return;
    const before = (where, args, n) => this.db.prepare(`
      SELECT id, channel_name, started_at, snr_db FROM transmissions
       WHERE ${where} AND data = 0 AND started_at < ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?`)
      .all(...args, t.started_at, t.started_at - this.number('contextMinutes') * 60_000, n)
      .map((r) => ({ ...r, text: this.readings(r.id)[0]?.text ?? '' })).filter((r) => r.text);
    const othersCount = this.number('othersCount');
    const context = before('channel_name IS ?', [t.channel_name], this.number('contextCount'))
      .map((r) => ({ text: r.text, static: isStatic(r.snr_db) })).reverse();
    // Other channels in the same minutes, with something said, the copies of this one aside
    const skip = new Set(copies.map((c) => c.id));
    const others = before('channel_name IS NOT ?', [t.channel_name], othersCount * 3)
      .filter((r) => !skip.has(r.id)).slice(0, othersCount)
      .map((r) => ({ channel: r.channel_name, ago: t.started_at - r.started_at, text: r.text, static: isStatic(r.snr_db) }))
      .reverse();
    const texts = [text, ...readings.map((r) => r.text)];
    // What was found is checked against the first hearings: one told which words to expect can settle between
    // them, but what only it heard ("Boulevard" in a mumble, a road it was told) was most often the prompt's words
    const firsts = [text, ...readings.filter((r) => !r.again).map((r) => r.text)];
    const findings = this.earlier(t, skip, texts);
    let found = null;
    let error = null;
    let sent = null;
    let usage = null;
    let near = [];
    try {
      // Static is said, not skipped: the model is told to trust it less
      const ch = this.channelService(t.channel_name);
      // A ham spells a callsign the way dispatch spells a plate: there, only one after "reg" or "plate"
      const amateur = ch?.service === 'amateur';
      // Not to a ham channel: a chat about antennas sounds like a dozen roads ("My Way", "Guys Way"), and the model
      // reported them
      const at = amateur ? null : this.roads?.where(t.channel_name) ?? null;
      const spots = at ? this.roads.placeHint(firsts.join(' '), at) : [];
      // A town said a way off: its roads too, first (a county dispatch sending a unit to the next town)
      const town = spots.find((p) => p.kind === 'town' && p.rank <= 1 && p.km > TOWN_APART_KM);
      const hint = (s, o = {}) => {
        if (!at) return [];
        const here = this.roads.hint(s, at, o);
        return town ? [...new Set([...this.roads.hint(s, { lat: town.lat, lon: town.lon }, o), ...here])].slice(0, 25) : here;
      };
      const roads = hint(firsts.join(' '), { context: context.map((c) => c.text).join(' ') });
      const checked = at ? this.roads.checkAddresses(firsts, roads, town ? { lat: town.lat, lon: town.lon } : at) : [];
      // A plate heard again counts when it finishes one begun ("plate Adam Boy Charlie one" then ABC123)
      const begun = platesIn(firsts, { cuedOnly: amateur });
      const open = firsts.some((s) => readPlates(s).unclear);
      const plates = platesIn(texts, { cuedOnly: amateur })
        .filter((p) => begun.includes(p) || open || begun.some((q) => variant(p, q)));
      const terms = this.glossary.said(firsts, t.channel_name);
      const times = timesIn(firsts, t.started_at);
      const boxes = amateur ? [] : boxesIn(firsts);
      sent = this.message(text, context, {
        channel: t.channel_name, service: ch?.service, roads, static: isStatic(t.snr_db), others, readings, findings, plates, times, boxes, terms,
        places: spots, addresses: checked, note: this.noteOf(id)?.note ?? null,
      });
      ({ found, usage } = await this.send(sent, {
        at: t.started_at,
        vars: {
          time: clockAt(t.started_at), channel: t.channel_name, frequency: t.channel_hz ? (t.channel_hz / 1e6).toFixed(4) : null,
          service: ch?.service ?? null, radio: this.store.radio(t.mac)?.name ?? t.mac,
        },
      }));
      // Only what this transmission said: a road the model put right counts if it's one near that sounds like it
      near = hint(firsts.join(' '));
      const missing = new Set(checked.filter((c) => !c.there).map((c) => `${c.number} ${c.key}`));
      found = withoutBoxes(withoutTimes(withPlates(onlyHeard(found, heardIn(firsts, near)), plates, { cued: firsts.some(cuedIn), amateur }), times, missing), boxes);
      // The channel's service over a guess: phonetic letters read as a ham, or "other" on a dispatch channel. A
      // service the model names on a channel of another (police on a fire channel) can be right, so it stays
      if (ch && (ch.service === 'amateur' || ['amateur', 'other'].includes(found.service))) found.service = ch.service;
      // Codes said, and what the model didn't know, counted toward working out what they mean
      const towns = at ? this.roads.placesNear('town', at).map((p) => p.name) : [];
      this.glossary.collect(firsts, { id, channel: t.channel_name, unknown: found.terms, towns });
      this.lastError = null;
    } catch (e) {
      error = e.message;
      this.lastError = { at: this.now(), error };
      console.error(`[findings] transmission ${id}: ${error}`);
    }
    // Deleted while the model read it
    if (!this.store.hasTransmission(id)) return;
    const wasBolo = this.db.prepare("SELECT json_extract(result, '$.bolo') AS bolo FROM findings WHERE transmission_id = ?").get(id);
    // Read again: corrections made to what it found before don't apply to the new answer
    this.db.prepare('DELETE FROM finding_corrections WHERE transmission_id = ?').run(id);
    this.db.prepare(`INSERT INTO findings (transmission_id, status, model, result, error, sent, usage, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(transmission_id) DO UPDATE SET status = excluded.status, model = excluded.model,
                       result = excluded.result, error = excluded.error, sent = excluded.sent, usage = excluded.usage,
                       original = NULL, created_at = excluded.created_at`)
      .run(id, found ? 'done' : 'error', this.get('model'), found ? JSON.stringify(found) : null, error, sent,
        usage ? JSON.stringify(usage) : null, this.now());
    // Watches see the transcript even when the model failed
    await this.watch(t, text, found);
    if (found?.bolo) await this.lookOut(t, text, found, !wasBolo?.bolo);
    if (found?.corrections.length) await this.correct(id, found.corrections, new Set(findings.map((f) => f.id)));
    if (found) this.hearAgain(id, found, firsts, near);
  }

  /**
   * Who talks on a channel, as far as it's known without the model: Uniden's database for it, its name ("Holden
   * PD", "W1EMC"), or what most of its findings have said. Cached a few minutes: it changes slowly.
   * @param {string|null} name - The channel.
   * @returns {{service: string, from: 'uniden'|'name'|'usual'}|null} The service, and how it's known.
   */
  channelService(name) {
    if (!name) return null;
    this.services ??= new Map();
    const hit = this.services.get(name);
    if (hit && hit.at > this.now() - 5 * 60_000) return hit.v;
    let v = null;
    try {
      const funcs = this.db.prepare(`SELECT func, count(*) AS n FROM uniden_entries WHERE key = ? AND func IS NOT NULL
                                      GROUP BY func ORDER BY n DESC`).all(nameKey(name));
      const s = funcs.map((f) => FUNC[f.func]).find(Boolean);
      if (s) v = { service: s, from: 'uniden' };
    } catch {
      // Uniden's database never imported
    }
    if (!v) {
      const s = serviceByName(name);
      if (s) v = { service: s, from: 'name' };
    }
    if (!v) {
      // Seven in ten of the last fortnight's, of five or more that said: "Rutld Reg2" is fire if most of it was
      const rows = this.db.prepare(`SELECT json_extract(f.result, '$.service') AS s, count(*) AS n
                                      FROM findings f JOIN transmissions t ON t.id = f.transmission_id
                                     WHERE f.status = 'done' AND t.channel_name = ? AND f.created_at >= ?
                                     GROUP BY s ORDER BY n DESC`).all(name, this.now() - 14 * 86_400_000)
        .filter((r) => r.s && r.s !== 'other');
      const all = rows.reduce((n, r) => n + r.n, 0);
      // Amateur nine in ten: the model's own mistake was reading a dispatcher's phonetic letters as a ham
      if (all >= 5 && rows[0].n / all >= (rows[0].s === 'amateur' ? 0.9 : 0.7)) v = { service: rows[0].s, from: 'usual' };
    }
    this.services.set(name, { at: this.now(), v });
    return v;
  }

  /** The engine a clip is heard again with: the one set, else the default; only one that takes a prompt. */
  againWith() {
    const all = this.manager?.engines;
    if (!all?.get) return null;
    const name = this.get('againEngine') || this.primary;
    return all.get(name)?.prompts ? name : null;
  }

  /**
   * Hear a clip again, told which words to expect, when something that matters seems misheard: the model says
   * so, a plate was begun and not finished, or the readings spell different plates. At most againTimes times; it's
   * read again when the new transcript is in (onTranscribed).
   * @param {number} id - The transmission.
   * @param {object} found - What was found.
   * @param {string[]} texts - Its readings.
   * @param {string[]} near - Roads near its channel that sound like something said.
   * @returns {string|null} Why, when it was sent.
   */
  hearAgain(id, found, texts, near) {
    const engine = this.againWith();
    if (!engine || !this.manager?.hearAgain) return null;
    // "Plate" said with none after it, or two readings of one plate as often as each other (ABC1, ABC123)
    const plates = platesIn(texts);
    const unsure = texts.some((s) => readPlates(s).unclear) || plates.some((p) => plates.some((q) => variant(p, q)));
    const asked = found.again && worthHearing(found.again, texts, near) ? found.again : '';
    const why = asked || (unsure ? 'plate' : '');
    if (!why) return null;
    const done =this.db.prepare('SELECT engine FROM transcripts WHERE transmission_id = ?').all(id)
      .filter((r) => AGAIN.test(r.engine)).length;
    if (done >= this.number('againTimes')) return null;
    const as = `${engine}+again${done + 1}`;
    if (!this.manager.hearAgain({ id, engineName: engine, prompt: againPrompt(why, near), as })) return null;
    this.db.prepare('UPDATE findings SET again = ? WHERE transmission_id = ?').run(why, id);
    return why;
  }

  /**
   * Another radio's copy of a transmission already read: kept as a copy of that finding, not read again. Should it
   * have heard words the first was read without, the first is read again, with this as another radio's reading.
   * @param {{id: number, started_at: number, channel_name: string|null}} t - The copy.
   * @param {string} text - What it heard.
   * @param {{id: number, status: string, sent: string|null}} first - The finding it's a copy of.
   * @returns {Promise<void>}
   */
  async attach(t, text, first) {
    this.db.prepare(`INSERT INTO findings (transmission_id, status, copy_of, created_at) VALUES (?, 'copy', ?, ?)
                     ON CONFLICT(transmission_id) DO UPDATE SET status = 'copy', copy_of = excluded.copy_of, model = NULL,
                       result = NULL, error = NULL, sent = NULL, usage = NULL, original = NULL, created_at = excluded.created_at`)
      .run(t.id, first.id, this.now());
    this.db.prepare('DELETE FROM finding_corrections WHERE transmission_id = ? OR by_id = ?').run(t.id, t.id);
    if (first.status !== 'done' || !` ${words(first.sent ?? '')} `.includes(` ${words(text)} `)) return this.add(first.id);
    // Its words were in the first's prompt: the watches see them, against what was found there
    const f = this.db.prepare('SELECT result FROM findings WHERE transmission_id = ?').get(first.id);
    const ft = this.db.prepare('SELECT id, started_at, channel_name FROM transmissions WHERE id = ?').get(first.id);
    if (ft) await this.watch(ft, text, f?.result ? JSON.parse(f.result) : null);
  }

  /**
   * The findings just before a transmission that may be the same call, with something found: those on its channel,
   * and those on another that name a unit, road or address it says ("Engine 2" sent on dispatch, talking on a
   * fireground). The rest only gave the model details to copy into an unrelated answer.
   * @param {{id: number, started_at: number, channel_name?: string|null}} t - The transmission.
   * @param {Set<number>} skip - Its copies from other radios.
   * @param {string[]} [texts] - Its readings; without them, every channel's.
   * @returns {{id: number, channel: string|null, ago: number, found: object}[]} Oldest first.
   */
  earlier(t, skip = new Set(), texts = null) {
    const n = this.number('findingsCount');
    if (!n) return [];
    const heard = texts && heardIn(texts);
    return this.db.prepare(`
      SELECT t.id, t.channel_name, t.started_at, f.result, n.note FROM findings f JOIN transmissions t ON t.id = f.transmission_id
        LEFT JOIN finding_notes n ON n.transmission_id = t.id
       WHERE f.status = 'done' AND t.id != ? AND t.started_at < ? AND t.started_at >= ?
       ORDER BY t.started_at DESC LIMIT ?`)
      .all(t.id, t.started_at, t.started_at - this.number('findingsMinutes') * 60_000, Math.min(n * 10, 200))
      .map((r) => ({ id: r.id, channel: r.channel_name, ago: t.started_at - r.started_at, found: JSON.parse(r.result), note: r.note ?? null }))
      .filter((f) => !skip.has(f.id) && (f.found.summary || LISTS.some((k) => f.found[k]?.length)))
      .filter((f) => !heard || f.channel === t.channel_name ||
        ['units', 'roads', 'addresses', 'plates'].some((k) => (f.found[k] ?? []).some((v) => heardValue(heard, k, v))))
      .slice(0, n)
      .reverse();
  }

  /**
   * Put right what a later transmission corrects in earlier findings: only those the model was shown, and only a
   * value that finding has. What was first found is kept, and the watches look again.
   * @param {number} by - The transmission that corrects them.
   * @param {{finding: number, field: string, was: string, now: string}[]} corrections - From its answer.
   * @param {Set<number>} shown - The earlier findings it was given.
   * @returns {Promise<object[]>} Those made.
   */
  async correct(by, corrections, shown) {
    const made = [];
    for (const c of corrections) {
      if (!shown.has(c.finding)) continue;
      const row = this.db.prepare("SELECT result, original FROM findings WHERE transmission_id = ? AND status = 'done'").get(c.finding);
      if (!row) continue;
      const found = JSON.parse(row.result);
      const same = (v) => (CODED.has(c.field) ? compact(v) === compact(c.was) : words(v) === words(c.was));
      const list = found[c.field] ?? [];
      const at = list.findIndex(same);
      if (at < 0) continue;
      const was = list[at];
      list.splice(at, 1, c.now);
      found[c.field] = list.filter((v, i) => list.findIndex((o) => words(o) === words(v)) === i);
      this.db.prepare('UPDATE findings SET result = ?, original = coalesce(original, ?) WHERE transmission_id = ?')
        .run(JSON.stringify(found), row.result, c.finding);
      this.db.prepare(`INSERT INTO finding_corrections (transmission_id, by_id, field, was, now, created_at)
                         VALUES (?, ?, ?, ?, ?, ?)`).run(c.finding, by, c.field, was, c.now, this.now());
      made.push({ ...c, was });
      // A corrected plate may be one watched for
      const t = this.db.prepare('SELECT id, started_at, channel_name FROM transmissions WHERE id = ?').get(c.finding);
      if (t) await this.watch(t, this.readings(t.id)[0]?.text ?? '', found);
    }
    return made;
  }

  // ---- Watches --------------------------------------------------------------

  /**
   * Plates, licenses or names found, each once, with how often, when and where, and the calls it was heard in;
   * as long as the findings are kept. Most recently heard first.
   * @param {{kind?: string, q?: string}} o - plates, licenses or people; and some of its letters to look for.
   * @returns {{kind: string, records: object[], more: boolean}}
   */
  records({ kind = 'plates', q = '' } = {}) {
    if (!RECORDS.includes(kind)) throw fail('keep track of plates, licenses or people');
    const coded = CODED.has(kind);
    const key = (v) => (coded ? compact(v) : words(v));
    const want = key(String(q ?? '').slice(0, 100));
    const watched = new Set(this.watches().map((w) => key(w.term)));
    const rows = this.db.prepare(`
      SELECT t.id, t.started_at AS at, t.channel_name AS channel, j.value AS v
        FROM findings f JOIN transmissions t ON t.id = f.transmission_id, json_each(f.result, ?) j
       WHERE f.status = 'done' AND j.type = 'text' ORDER BY t.started_at DESC`).all(`$.${kind}`);
    const out = new Map();
    for (const r of rows) {
      const v = r.v.trim();
      const k = key(v);
      if (!k || (want && !k.includes(want)) || (kind === 'people' && !nameLike(v))) continue;
      let e = out.get(k);
      if (!e) out.set(k, (e = { value: v, count: 0, first: r.at, last: r.at, channels: new Set(), ids: [], watched: watched.has(k) }));
      e.count++;
      e.first = r.at;
      e.channels.add(r.channel ?? 'channel unknown');
      if (e.ids.length < 100) e.ids.push(r.id);
    }
    const records = [...out.values()].slice(0, RECORDS_MAX).map((e) => ({ ...e, channels: [...e.channels] }));
    return { kind, records, more: out.size > RECORDS_MAX };
  }

  /**
   * BOLOs heard, newest first: what to look for, its plates, vehicles and people, the plates' watches, and the
   * later calls that found one of its plates.
   * @param {{q?: string}} o - Some of its words or a plate, to look for.
   * @returns {{bolos: object[], more: boolean}}
   */
  bolos({ q = '' } = {}) {
    const want = String(q ?? '').trim().slice(0, 100);
    const rows = this.db.prepare(`
      SELECT t.id, t.started_at AS at, t.channel_name AS channel, f.result
        FROM findings f JOIN transmissions t ON t.id = f.transmission_id
       WHERE f.status = 'done' AND coalesce(json_extract(f.result, '$.bolo'), '') != ''
       ORDER BY t.started_at DESC`).all();
    const later = this.db.prepare(`
      SELECT DISTINCT t.id FROM findings f JOIN transmissions t ON t.id = f.transmission_id, json_each(f.result, '$.plates') j
       WHERE f.status = 'done' AND j.value = ? AND t.started_at > ? AND t.id != ? ORDER BY t.started_at LIMIT 100`);
    const watchesOf = this.db.prepare(`SELECT id, term, expires_at FROM finding_watches
                                        WHERE bolo_id = ? AND (expires_at IS NULL OR expires_at > ?)`);
    const out = [];
    for (const r of rows) {
      const found = JSON.parse(r.result);
      const said = [found.bolo, ...found.plates ?? [], ...found.vehicles ?? [], ...found.people ?? []].join(' ');
      if (want && !` ${words(said)} `.includes(` ${words(want)} `) && !(found.plates ?? []).some((p) => compact(p).includes(compact(want)))) continue;
      const seen = [...new Set((found.plates ?? []).flatMap((p) => later.all(p, r.at, r.id).map((x) => x.id)))];
      out.push({
        id: r.id, at: r.at, channel: r.channel, bolo: found.bolo, summary: found.summary ?? '',
        plates: found.plates ?? [], vehicles: found.vehicles ?? [], people: found.people ?? [],
        watches: watchesOf.all(r.id, this.now()).map((w) => ({ id: w.id, term: w.term, expiresAt: w.expires_at })),
        later: seen,
      });
      if (out.length > RECORDS_MAX) break;
    }
    return { bolos: out.slice(0, RECORDS_MAX), more: out.length > RECORDS_MAX };
  }

  /**
   * A BOLO heard: each of its plates watched for BOLO_HOURS (a plate already watched is left, or its BOLO watch
   * made longer), and, the first time it's read, posted to the webhook.
   * @param {{id: number, started_at: number, channel_name: string|null}} t - The transmission.
   * @param {string} text - Its transcript.
   * @param {object} found - What the model found, with its bolo.
   * @param {boolean} isNew - Not a BOLO when it was read before.
   */
  async lookOut(t, text, found, isNew) {
    const until = this.now() + BOLO_HOURS * 3600_000;
    const live = this.db.prepare(`SELECT id, term, expires_at FROM finding_watches
                                   WHERE expires_at IS NULL OR expires_at > ?`).all(this.now());
    for (const plate of found.plates ?? []) {
      const had = live.find((w) => compact(w.term) === compact(plate));
      if (had) {
        if (had.expires_at) this.db.prepare('UPDATE finding_watches SET expires_at = max(expires_at, ?) WHERE id = ?').run(until, had.id);
        continue;
      }
      this.db.prepare('INSERT INTO finding_watches (term, note, created_at, expires_at, bolo_id) VALUES (?, ?, ?, ?, ?)')
        .run(plate, `BOLO: ${found.bolo}`.slice(0, 200), this.now(), until, t.id);
    }
    const hook = this.get('webhook');
    if (!isNew || !hook) return;
    try {
      await this.fetch(hook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          event: 'airscribe.findings.bolo',
          bolo: found.bolo, plates: found.plates ?? [], vehicles: found.vehicles ?? [], people: found.people ?? [],
          transmission: {
            id: t.id, startedAt: new Date(t.started_at).toISOString(), channel: t.channel_name,
            text, summary: found.summary ?? '', incident: found.incident ?? '',
          },
        }),
      });
    } catch (e) {
      console.error(`[findings] webhook: ${e.message}`);
    }
  }

  watches() {
    return this.db.prepare(`SELECT w.id, w.term, w.note, w.created_at, w.expires_at, w.bolo_id,
                                   (SELECT count(*) FROM finding_hits h WHERE h.watch_id = w.id) AS hits
                              FROM finding_watches w WHERE w.expires_at IS NULL OR w.expires_at > ?
                             ORDER BY w.term COLLATE NOCASE`).all(this.now());
  }

  addWatch({ term, note } = {}) {
    const t = String(term ?? '').trim();
    if (!words(t)) throw fail('give something to watch for');
    if (t.length > 100) throw fail('that’s too long to watch for');
    // A BOLO's plate watched for a while: watched for good from now
    const temp = this.db.prepare('SELECT id FROM finding_watches WHERE expires_at > ? AND term = ? COLLATE NOCASE').get(this.now(), t);
    if (temp) {
      this.db.prepare('UPDATE finding_watches SET expires_at = NULL WHERE id = ?').run(temp.id);
      return this.watches().find((w) => w.id === temp.id);
    }
    const n = String(note ?? '').trim().slice(0, 200) || null;
    const { lastInsertRowid } = this.db.prepare('INSERT INTO finding_watches (term, note, created_at) VALUES (?, ?, ?)')
      .run(t, n, this.now());
    return this.db.prepare('SELECT id, term, note, created_at, 0 AS hits FROM finding_watches WHERE id = ?').get(lastInsertRowid);
  }

  removeWatch(id) {
    this.db.prepare('DELETE FROM finding_hits WHERE watch_id = ?').run(id);
    if (!this.db.prepare('DELETE FROM finding_watches WHERE id = ?').run(id).changes) throw fail('no such watch', 404);
    return { ok: true };
  }

  /**
   * Check one transmission against every watch; keep each match, and post it to the webhook.
   * @param {{id: number, started_at: number, channel_name: string|null}} t - The transmission.
   * @param {string} text - Its transcript.
   * @param {object|null} found - What the model found, if it answered.
   * @returns {Promise<object[]>} The new matches.
   */
  async watch(t, text, found) {
    const hits = [];
    const live = this.db.prepare(`SELECT id, term, note, bolo_id FROM finding_watches
                                   WHERE expires_at IS NULL OR expires_at > ?`).all(this.now());
    for (const w of live) {
      // A BOLO's own call isn't a sighting of it
      if (w.bolo_id === t.id) continue;
      const m = matchTerm(w.term, text, found);
      if (!m) continue;
      const r = this.db.prepare(`INSERT OR IGNORE INTO finding_hits (watch_id, transmission_id, term, field, value, created_at)
                                   VALUES (?, ?, ?, ?, ?, ?)`).run(w.id, t.id, w.term, m.field, m.value, this.now());
      if (r.changes) hits.push({ watch: w, ...m });
    }
    const hook = this.get('webhook');
    for (const h of hook ? hits : []) {
      try {
        await this.fetch(hook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            event: 'airscribe.findings.watch',
            term: h.watch.term, note: h.watch.note, field: h.field, value: h.value,
            transmission: {
              id: t.id, startedAt: new Date(t.started_at).toISOString(), channel: t.channel_name,
              text, summary: found?.summary ?? '', incident: found?.incident ?? '',
            },
          }),
        });
      } catch (e) {
        console.error(`[findings] webhook: ${e.message}`);
      }
    }
    return hits;
  }

  // ---- Reading them back ----------------------------------------------------

  /**
   * Recent findings, newest first, with their transmission and matches.
   * @param {{q?: string, hits?: boolean, before?: number, since?: number, after?: number, limit?: number}} o - A
   *   search, only matches, paging, how far back; or those made at or after `after` (ms), oldest made first.
   * @returns {object[]} Rows.
   */
  results({ q, hits, before, since, after, limit, channel, radio, ids } = {}) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const where = ['f.status = \'done\''];
    const args = [];
    const made = after !== undefined && after !== '' && Number.isFinite(Number(after));
    if (made) (where.push('f.created_at >= ?'), args.push(Number(after)));
    if (before) (where.push('t.started_at < ?'), args.push(Number(before)));
    if (since) (where.push('t.started_at >= ?'), args.push(Number(since)));
    if (hits) where.push('EXISTS (SELECT 1 FROM finding_hits h WHERE h.transmission_id = t.id)');
    // One channel, or one radio's: the Findings tab's and the Map's own choices
    if (channel) (where.push('t.channel_name = ?'), args.push(String(channel)));
    if (radio) (where.push('t.mac = ?'), args.push(String(radio)));
    // Those an item of the day so far came from
    const only = String(ids ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
    if (only.length) (where.push(`t.id IN (${only.map(() => '?').join(', ')})`), args.push(...only));
    const search = String(q ?? '').trim();
    if (search) {
      // In what was found or in the transcript, or another radio's copy of it; a plate however it was spaced
      where.push(`(f.result LIKE ? OR t.id IN (SELECT transmission_id FROM transcripts WHERE text LIKE ?) OR f.result LIKE ?
                   OR t.id IN (SELECT c.copy_of FROM findings c JOIN transcripts x ON x.transmission_id = c.transmission_id
                                WHERE c.status = 'copy' AND x.text LIKE ?))`);
      args.push(`%${search}%`, `%${search}%`, `%${compact(search).toUpperCase() || search}%`, `%${search}%`);
    }
    const rows = this.db.prepare(`
      SELECT t.id, t.started_at, t.channel_name, t.duration_ms, t.snr_db, f.model, f.result, f.sent, f.usage, f.created_at, f.again
        FROM findings f JOIN transmissions t ON t.id = f.transmission_id
       WHERE ${where.join(' AND ')} ORDER BY ${made ? 'f.created_at' : 't.started_at DESC'} LIMIT ?`).all(...args, n);
    const text = this.db.prepare(`SELECT text FROM transcripts WHERE transmission_id = ? AND status = 'done'
                                   ORDER BY (engine = ?) DESC LIMIT 1`);
    const hitsOf = this.db.prepare('SELECT term, field, value FROM finding_hits WHERE transmission_id = ?');
    // Corrected by later transmissions, and correcting earlier ones
    const by = this.db.prepare(`SELECT c.by_id AS id, c.field, c.was, c.now, t.channel_name AS channel, t.started_at AS startedAt
                                  FROM finding_corrections c LEFT JOIN transmissions t ON t.id = c.by_id
                                 WHERE c.transmission_id = ? ORDER BY c.id`);
    const of = this.db.prepare(`SELECT c.transmission_id AS id, c.field, c.was, c.now, t.channel_name AS channel, t.started_at AS startedAt
                                  FROM finding_corrections c LEFT JOIN transmissions t ON t.id = c.transmission_id
                                 WHERE c.by_id = ? ORDER BY c.id`);
    // Other radios' copies of the same transmission, read with it
    const copies = this.db.prepare(`SELECT t.id, t.channel_name AS channel, t.started_at AS startedAt
                                      FROM findings f JOIN transmissions t ON t.id = f.transmission_id
                                     WHERE f.copy_of = ? AND f.status = 'copy' ORDER BY t.started_at`);
    return rows.map((r) => ({
      id: r.id, startedAt: r.started_at, channel: r.channel_name, durationMs: r.duration_ms, model: r.model,
      text: text.get(r.id, this.primary ?? '')?.text ?? '',
      found: JSON.parse(r.result), hits: hitsOf.all(r.id), sent: r.sent ?? null, static: isStatic(r.snr_db),
      usage: r.usage ? JSON.parse(r.usage) : null, heardAgain: r.again ?? null, correctedBy: by.all(r.id), corrects: of.all(r.id), madeAt: r.created_at,
      copies: copies.all(r.id).map((c) => ({ ...c, text: text.get(c.id, this.primary ?? '')?.text ?? '' })),
      note: this.noteOf(r.id),
    }));
  }

  /**
   * The roads the findings of the last `hours` mention, for the Map: each road once, with the transmissions that
   * mention it, near their channel; and a corner where an address names two roads that meet.
   * @param {{hours?: number, also?: number}} o - How far back, and one transmission to include however old.
   * @returns {object} {ways, features (GeoJSON), places: {key: about}, transmissions: {id: about}}.
   */
  map({ hours = 24, also, channel, radio } = {}) {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 3650) throw fail('give a number of hours');
    const st = this.roads?.stats();
    const out = { ways: st?.ways ?? 0, features: { type: 'FeatureCollection', features: [] }, places: {}, transmissions: {} };
    if (!out.ways && !st?.places && !st?.addresses) return out;
    const rows = this.db.prepare(`
      SELECT t.id, t.started_at, t.channel_name, f.result FROM findings f JOIN transmissions t ON t.id = f.transmission_id
       WHERE f.status = 'done' AND (t.started_at >= ? OR t.id = ?) AND (? IS NULL OR t.channel_name = ?)
         AND (? IS NULL OR t.mac = ?) ORDER BY t.started_at DESC LIMIT 500`)
      .all(this.now() - h * 3600_000, Number(also) || -1, channel || null, channel || null, radio || null, radio || null);
    const text = this.db.prepare(`SELECT text FROM transcripts WHERE transmission_id = ? AND status = 'done'
                                   ORDER BY (engine = ?) DESC LIMIT 1`);
    const RANK = { exact: 0, base: 1, fuzzy: 2 };
    const places = new Map();
    const note = (key, about, r, said) => {
      const p = places.get(key) ?? { ...about, said: new Set(), ids: [], last: 0 };
      if (RANK[about.level] < RANK[p.level]) p.level = about.level;
      p.said.add(said);
      if (!p.ids.includes(r.id)) p.ids.push(r.id);
      p.last = Math.max(p.last, r.started_at);
      places.set(key, p);
    };
    for (const r of rows) {
      const found = JSON.parse(r.result);
      // Newest first, so a place takes the service of its latest mention; findings from before there was one: other
      const service = serviceOf(found.service);
      const at = this.roads.where(r.channel_name);
      const located = new Map();
      const find = (s, here = at) => {
        const k = `${words(s)}|${here ? `${here.lat},${here.lon}` : '-'}`;
        if (!located.has(k)) located.set(k, this.roads.locate(s, here));
        return located.get(k);
      };
      let any = false;
      const road = (m) => {
        if (!m) return;
        any = true;
        note(`road:${m.ids[0]}`, { kind: 'road', name: m.name, level: m.level, lines: m.lines, anywhere: Boolean(m.all), service }, r, m.said);
      };
      const point = (kind, name, level, at2, said) => {
        any = true;
        note(`${kind}:${at2.join(',')}`, { kind, name, level, point: at2, service }, r, said);
      };
      // A named place said where a road was looked for ("Family Dollar", "Center School")
      const placeFor = (s, here, said) => {
        const p = here && this.roads.findPlace(s, here, 'place');
        if (p) point('place', p.name, p.level, p.point, said);
      };
      for (const s of found.roads ?? []) {
        const m = find(s);
        if (m) road(m);
        else placeFor(s, at, s);
      }
      for (const a of found.addresses ?? []) {
        // "26 East Hill Road, Brimfield": the town said is where its road is looked for
        const segs = String(a).split(',').map((s) => s.trim()).filter(Boolean);
        let here = at;
        const town = segs.length > 1 && at ? this.roads.findPlace(segs.at(-1), at, 'town') : null;
        if (town) (here = { lon: town.point[0], lat: town.point[1] }, segs.pop());
        const rest = segs.join(', ');
        const names = addressRoads(rest);
        const parts = names.map((s) => find(s, here));
        parts.forEach(road);
        names.forEach((s, i) => parts[i] || placeFor(s, here, a));
        // A house: its number, on the one road it names
        const number = /^\s*(\d+[a-z]?)\b/i.exec(rest)?.[1];
        const house = number && parts.length === 1 && parts[0] ? this.roads.house(number, parts[0], here) : null;
        if (house) point('address', `${number} ${parts[0].name}`, 'exact', house, a);
        const [p, q] = parts;
        const corner = p && q && p.ids[0] !== q.ids[0] ? this.roads.corner(p, q) : null;
        if (corner) note(`corner:${corner.join(',')}`, { kind: 'corner', name: `${p.name} and ${q.name}`, level: 'exact', point: corner, service }, r, a);
      }
      if (!any) continue;
      out.transmissions[r.id] = {
        startedAt: r.started_at, channel: r.channel_name, summary: found.summary, incident: found.incident, service,
        text: text.get(r.id, this.primary ?? '')?.text ?? '',
      };
    }
    for (const [key, p] of places) {
      out.features.features.push({
        type: 'Feature',
        geometry: p.kind === 'road' ? { type: 'MultiLineString', coordinates: p.lines } : { type: 'Point', coordinates: p.point },
        properties: { key, kind: p.kind, level: p.level, count: p.ids.length, last: p.last, service: p.service },
      });
      out.places[key] = { kind: p.kind, name: p.name, level: p.level, said: [...p.said], ids: p.ids, last: p.last, anywhere: p.anywhere ?? false, service: p.service };
    }
    return out;
  }

  /**
   * What was sent to the model and what came of it, to share when looking into what it gets wrong: the
   * instructions, the settings that shape the prompt (not the server's address, its key or the webhook), and each
   * transmission read, with every engine's transcript, the prompt, the answer as kept and as first found, what was
   * left out, and its corrections. It holds what was heard on the radio: an admin's, like the settings.
   * @param {{hours?: number, channel?: string, radio?: string}} o - How far back, and one channel's or radio's.
   * @returns {object} The export.
   */
  exported({ hours = 24, channel, radio } = {}) {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 31) throw fail('export the last 1 to 744 hours');
    const rows = this.db.prepare(`
      SELECT t.id, t.started_at, t.channel_name, t.mac, t.snr_db, f.status, f.model, f.result, f.original, f.sent, f.usage,
             f.again, f.error, f.copy_of
        FROM findings f JOIN transmissions t ON t.id = f.transmission_id
       WHERE t.started_at >= ? AND (? IS NULL OR t.channel_name = ?) AND (? IS NULL OR t.mac = ?)
       ORDER BY t.started_at LIMIT 5000`)
      .all(this.now() - h * 3600_000, channel || null, channel || null, radio || null, radio || null);
    const scripts = this.db.prepare('SELECT engine, status, text, error FROM transcripts WHERE transmission_id = ? ORDER BY engine');
    const fixes = this.db.prepare('SELECT by_id AS byId, field, was, now FROM finding_corrections WHERE transmission_id = ? ORDER BY id');
    const json = (s) => (s ? JSON.parse(s) : null);
    return {
      exportedAt: new Date(this.now()).toISOString(), hours: h, channel: channel || null, radio: radio || null,
      settings: {
        api: this.get('api'), model: this.get('model'), defaultEngine: this.primary, engines: this.engines,
        againEngine: this.againWith(), ...Object.fromEntries(Object.keys(CONTEXT).map((k) => [k, this.number(k)])),
      },
      instructions: this.prompt('findings'),
      // Every prompt as used, with its variables still in braces
      prompts: Object.fromEntries(this.prompts().map((p) => [p.name, { edited: p.edited, text: p.text }])),
      // Local terms, with what the model made of those it guessed
      terms: this.glossary.list().filter((e) => e.status !== 'rejected')
        .map((e) => ({ term: e.term, meaning: e.meaning, channels: e.channels, status: e.status, confidence: e.confidence, uses: e.uses })),
      findings: rows.map((r) => ({
        id: r.id, startedAt: new Date(r.started_at).toISOString(), channel: r.channel_name, radio: r.mac,
        static: isStatic(r.snr_db), status: r.status, copyOf: r.copy_of, model: r.model, heardAgain: r.again,
        transcripts: scripts.all(r.id), sent: r.sent, found: json(r.result), firstFound: json(r.original), note: this.noteOf(r.id)?.note ?? null,
        usage: json(r.usage), error: r.error, correctedBy: fixes.all(r.id),
      })),
    };
  }

  /** Delete every finding and match (the watch list stays). */
  forget() {
    this.queue = [];
    this.db.exec('DELETE FROM finding_hits; DELETE FROM finding_corrections; DELETE FROM finding_notes; DELETE FROM findings;');
    this.digest.sweep();
    return this.settings();
  }

  /** Delete findings past keepDays, and those whose transmission is gone. */
  sweep() {
    const cutoff = this.now() - Number(this.get('keepDays')) * 86_400_000;
    this.db.prepare(`DELETE FROM finding_hits WHERE created_at < ?
                       OR transmission_id NOT IN (SELECT id FROM transmissions)`).run(cutoff);
    this.db.prepare(`DELETE FROM finding_corrections WHERE created_at < ?
                       OR transmission_id NOT IN (SELECT id FROM transmissions)
                       OR by_id NOT IN (SELECT id FROM transmissions)`).run(cutoff);
    this.db.prepare(`DELETE FROM findings WHERE created_at < ?
                       OR transmission_id NOT IN (SELECT id FROM transmissions)`).run(cutoff);
    this.db.prepare('DELETE FROM finding_notes WHERE transmission_id NOT IN (SELECT transmission_id FROM findings)').run();
    // A BOLO's watches once they've ended; their matches stay with the findings
    this.db.prepare('DELETE FROM finding_watches WHERE expires_at IS NOT NULL AND expires_at <= ?').run(this.now());
    this.digest.sweep(cutoff);
  }

  /**
   * A person's note on a finding: what the model got wrong, or what it should know ("the car is grey, not
   * great"). It's shown with the finding, and given to the model whenever the finding is listed with a later
   * transmission, or the transmission is read again. Empty takes it off.
   * @param {number} id - The finding's transmission.
   * @param {string} note - The note.
   * @param {string|null} [by] - Who wrote it.
   * @returns {{note: string|null, by: string|null, at: number|null}} The note now.
   */
  setNote(id, note, by = null) {
    if (!this.db.prepare("SELECT 1 FROM findings WHERE transmission_id = ? AND status IN ('done', 'error')").get(id)) {
      throw fail('no such finding', 404);
    }
    const text = String(note ?? '').trim().slice(0, 500);
    if (!text) {
      this.db.prepare('DELETE FROM finding_notes WHERE transmission_id = ?').run(id);
      return { note: null, by: null, at: null };
    }
    this.db.prepare(`INSERT INTO finding_notes (transmission_id, note, by, created_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT(transmission_id) DO UPDATE SET note = excluded.note, by = excluded.by, created_at = excluded.created_at`)
      .run(id, text, by, this.now());
    return { note: text, by, at: this.now() };
  }

  /** @returns {{note: string, by: string|null, at: number}|null} A finding's note. */
  noteOf(id) {
    const r = this.db.prepare('SELECT note, by, created_at AS at FROM finding_notes WHERE transmission_id = ?').get(id);
    return r ?? null;
  }
}
