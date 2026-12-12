/**
 * The day so far, summed up: each hour's findings, once the hour is over and read, are given to the model a chunk
 * at a time, and it picks out what happened, each item naming the findings it came from. After each hour, the
 * day's overview is written again from all of its items: once for every radio, and once for each. A day's numbers
 * are Insights'; this is what happened. See docs/findings.md#the-day-so-far.
 */

import { clockAt, twelveHour } from './times.js';

const HOUR = 3_600_000;
const CHUNK = 60;              // findings in one question at most
const SPLIT_MIN = 4;           // findings or items: fewer than this, an answer that runs out isn't split again
const LOOK_BACK_H = 36;        // hours looked at for ones still to sum up
const PER_RUN = 6;             // hours summed up in one go, the latest first
const RETRY_MS = 30 * 60_000;  // an hour that failed waits this long before it's tried again
const RUN_MS = 5 * 60_000;

export const HOUR_SYSTEM = `You sum up an hour of radio traffic (police, fire, EMS, public works, amateur radio), from what a
model found in each transmission. Each line is one finding: its number, channel, time, and what was found, with a
person's note on it when there is one (trust the note). Answer with JSON:
- items: what happened this hour, each {"text": one to three plain sentences on what was actually said: the place,
  who called and what they reported (descriptions, vehicles, names given), the units and what they did, and how it
  ended only if a finding says so; a time with AM or PM, "at 2:47 PM". "findings": [the numbers of the findings it comes from]}. One
  item for each call or conversation, however many transmissions it took. Say what was particular about it, never
  just its kind ("a disturbance call"). Leave out routine traffic (acknowledgments, radio checks, units clearing or
  going in and out of service) unless it's part of a call. For amateur radio, say what was talked about
  (equipment, antennas, bands, nets, events). Never add an outcome, injury, death, arrest, citation,
transport or time that no finding gives: when they don't say how it ended, don't say. [] if nothing happened.`;
const HOUR_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: { text: { type: 'string' }, findings: { type: 'array', items: { type: 'integer' } } },
        required: ['text', 'findings'],
      },
    },
  },
  required: ['items'],
};

export const DAY_SYSTEM = `You write one part of the overview of a day of radio traffic so far: the {service} traffic. Each
line is one thing that happened, from the hour summaries: its number, time, channel and what happened. Answer with
JSON:
- points: synthesize the day's calls into themes, not a list (fires, crashes, injuries, searches, arrests), each
  {"text": one to three plain sentences on what kept them busy, grouping alike calls together with what was
  particular about each: the place, who called and what they reported, what was found or done, and how it ended
  only if a line says so, with the time from its line (with AM or PM); "items": [the numbers of the lines it
  comes from]}. Group alike calls together: instead of listing each call separately, say "Three fires kept them
  busy: Engine 3 at 12 Elm Street for smoke, Engine 1 at Oak Avenue for a structure fire, and Engine 2 at Maple
  Street for a vehicle fire." Keep each point particular: never "units responded to various calls" or "routine
  traffic was handled". Last, if routine traffic is left over, one short point saying what it was ("Units ran
  14 plates and cleared 6 traffic stops"), with its numbers. For amateur radio, say what was talked about
  (equipment, antennas, bands, nets, events). Up to 12 points. Not a story: no "the day began with", "followed"
  or "later". Only what's listed: never add an outcome, injury, death, arrest, citation, transport, closing or
  time that no line gives, and when a line doesn't say how it ended, don't say.`;
const SECTION_SCHEMA = {
  type: 'object',
  properties: {
    points: {
      type: 'array',
      items: {
        type: 'object',
        properties: { text: { type: 'string' }, items: { type: 'array', items: { type: 'integer' } } },
        required: ['text', 'items'],
      },
    },
  },
  required: ['points'],
};

export const HEADLINE_SYSTEM = `You write the opening of a day's radio overview, from what each service's part of it says.
Answer with JSON:
- headline: one or two plain sentences naming the day's most serious events (fires, crashes, injuries, searches,
  arrests), with their times (with AM or PM) and places. If nothing serious happened, say what kept them busiest.
  Not a story: no "the day began with". Only what the parts say: never add an injury, a death, a time or a place
  they don't give. Name the day's most serious events without time-order narration.`;
const HEADLINE_SCHEMA = { type: 'object', properties: { headline: { type: 'string' } }, required: ['headline'] };

// The overview's parts, in this order, and what each is called in its question
const PARTS = { police: 'police', fire: 'fire', ems: 'EMS', works: 'public works', amateur: 'amateur radio', other: 'other' };
/**
 * What a question may hold and its answer may take, in a model context of so many tokens: a quarter of it for the
 * answer, thinking included (4096 to 16384), and the rest, less the instructions, for the question's lines.
 * @param {number} context - Tokens.
 * @returns {{chars: number, most: number}} Characters of lines; tokens of answer.
 */
export function sizes(context) {
  const most = Math.min(16_384, Math.max(4096, Math.floor(context / 4)));
  return { most, chars: Math.min(60_000, Math.max(4000, Math.floor((context - most - 1000) * 3.25))) };
}
const POINTS_MAX = 15;

/** The local hour a time is in, as the time it began. */
export function hourOf(ms) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/** The local day a time is in: "2026-11-25". */
export function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** A local day's first and last moments. */
function dayBounds(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  const from = new Date(y, m - 1, d).getTime();
  return [from, new Date(y, m - 1, d + 1).getTime()];
}

/**
 * Items that say something new: one whose findings an earlier item of its hour already covers is a repeat (a model
 * going round in circles wrote the same plate check a hundred times).
 * @param {{hour: number, findings: number[]}[]} items - Oldest first.
 * @returns {object[]} Those kept.
 */
export function distinct(items) {
  const kept = [];
  return items.filter((it) => {
    const again = kept.some((k) => k.hour === it.hour && it.findings.every((f) => k.findings.includes(f)));
    if (!again) kept.push(it);
    return !again;
  });
}

/**
 * Items that fit in a question: with more than fit, those drawn from the most transmissions, still oldest first.
 * @param {object[]} items - Oldest first.
 * @param {(it: object) => string} line - How each is written.
 * @param {number} most - Characters at most.
 */
export function fit(items, line, most) {
  if (items.reduce((n, it) => n + line(it).length + 1, 0) <= most) return items;
  const kept = new Set();
  let n = 0;
  for (const it of [...items].sort((a, b) => b.findings.length - a.findings.length)) {
    if (n + line(it).length + 1 > most) continue;
    kept.add(it);
    n += line(it).length + 1;
  }
  return items.filter((it) => kept.has(it));
}

/**
 * Lines cut into chunks, in order: each up to `most` characters and `count` lines.
 * @param {object[]} rows - In order.
 * @param {(r: object) => string} line - How each is written.
 */
export function chunks(rows, line, most, count) {
  const out = [];
  let n = 0;
  for (const r of rows) {
    const len = line(r).length + 1;
    if (!out.length || out.at(-1).length >= count || (n + len > most && out.at(-1).length)) {
      out.push([]);
      n = 0;
    }
    out.at(-1).push(r);
    n += len;
  }
  return out;
}

/**
 * Ask about some lines; when the answer runs out of room, ask about each half instead, down to SPLIT_MIN lines.
 * @param {object[]} rows - What to ask about.
 * @param {(rows: object[]) => Promise<object[]>} ask - Asks about some of them; what it picked out.
 * @returns {Promise<object[]>} All that was picked out, in order.
 */
export async function halving(rows, ask) {
  try {
    return await ask(rows);
  } catch (e) {
    if (!e.tooLong || rows.length < SPLIT_MIN) throw e;
    const half = Math.ceil(rows.length / 2);
    return [...await halving(rows.slice(0, half), ask), ...await halving(rows.slice(half), ask)];
  }
}

const TIME = /\b(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\b/gi;   // "2:47 PM"
const GRAVE = /\b(?:fatal\w*|died|dies|deaths?|killed|deceased|DOA|homicide)\b|\bdead\b(?!\s*end)/i;
const timeKey = (m) => `${Number(m[1])}:${m[2]}${m[3].toLowerCase()}`;

/**
 * A model's text, keeping only sentences whose times and deaths its sources give: a model filling in how a call
 * ended wrote "declared a fatality" and "closed at 1:15 PM" for a crash with injuries at 4:21 PM.
 * @param {string} text - What it wrote.
 * @param {string} sources - The lines it was given for it.
 * @returns {string} What's left; '' when its first sentence (the place and time, as a rule) isn't grounded.
 */
export function grounded(text, sources) {
  const times = new Set([...sources.matchAll(TIME)].map(timeKey));
  const grave = GRAVE.test(sources);
  const ok = (s) => [...s.matchAll(TIME)].every((m) => times.has(timeKey(m))) && (grave || !GRAVE.test(s));
  const sentences = text.split(/(?<=[.!?])\s+/);
  return ok(sentences[0]) ? sentences.filter(ok).join(' ') : '';
}

/**
 * Points that say something new: one with the same words, or citing the same transmissions, as one before it is a
 * repeat (a model going round in circles wrote one EMS call seven times).
 * @param {{text: string, findings: number[]}[]} points - In order.
 */
export function distinctPoints(points) {
  const seen = [];
  return points.filter((p) => {
    const words = p.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const ids = [...p.findings].sort((a, b) => a - b).join();
    if (seen.some((s) => s.words === words || s.ids === ids)) return false;
    seen.push({ words, ids });
    return true;
  });
}

const clock = clockAt;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export class Digest {
  /**
   * @param {import('./findings.js').Findings} findings - Its database, clock and model.
   */
  constructor(findings) {
    this.findings = findings;
    this.db = findings.db;
    this.running = null;
    this.lastError = null;
    this.failed = new Map();   // hour → when it last failed
    this.failedDays = new Map();   // day → when its overview last failed
    this.db.exec(`
      -- Each hour summed up: how many findings it had then, so one read late is summed up again
      CREATE TABLE IF NOT EXISTS digest_hours (
        hour INTEGER PRIMARY KEY, count INTEGER NOT NULL, made_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS digest_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hour INTEGER NOT NULL, at INTEGER NOT NULL,
        channel TEXT, mac TEXT, service TEXT,
        text TEXT NOT NULL, findings TEXT NOT NULL);   -- JSON: the findings' transmission ids
      CREATE INDEX IF NOT EXISTS digest_items_hour ON digest_items(hour);
      -- A day's overview: for every radio (scope ''), and for each (its address)
      CREATE TABLE IF NOT EXISTS digest_overviews (
        day TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL, items INTEGER NOT NULL, made_at INTEGER NOT NULL,
        PRIMARY KEY (day, scope));
    `);
    // JSON: the headline and each service's points, each with its transmission ids
    const cols = new Set(this.db.prepare('PRAGMA table_info(digest_overviews)').all().map((c) => c.name));
    if (!cols.has('parts')) this.db.exec('ALTER TABLE digest_overviews ADD COLUMN parts TEXT');
  }

  now() {
    return this.findings.now();
  }

  /** Whether it sums up hours by itself: on with Findings, unless turned off. */
  on() {
    return this.findings.enabled() && this.findings.store.setting('findings.digest') !== '0';
  }

  start() {
    this.timer = setInterval(() => {
      if (this.on() && !this.findings.queue.length && !this.findings.running) {
        this.run().catch((e) => console.error(`[findings] the day so far: ${e.message}`));
      }
    }, RUN_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Findings with something said, from one time to another, oldest first. */
  rows(from, to) {
    return this.db.prepare(`
      SELECT t.id, t.started_at, t.channel_name, t.mac, f.result, n.note
        FROM findings f JOIN transmissions t ON t.id = f.transmission_id
        LEFT JOIN finding_notes n ON n.transmission_id = t.id
       WHERE f.status = 'done' AND t.started_at >= ? AND t.started_at < ?
       ORDER BY t.started_at`).all(from, to)
      .map((r) => ({ ...r, found: JSON.parse(r.result) }))
      .filter((r) => r.found.summary);
  }

  /**
   * The hours to sum up: over, with what was heard in them read (Findings waits for the other engines), and not
   * summed up yet, or summed up before more of them was read.
   * @returns {number[]} Their starts, the latest first: today's fill in first after a while away.
   */
  due() {
    const now = this.now();
    const grace = (this.findings.number('waitMinutes') + 5) * 60_000;
    const until = hourOf(now - grace);
    const from = hourOf(now - LOOK_BACK_H * HOUR);
    const counts = new Map();
    for (const r of this.rows(from, until)) counts.set(hourOf(r.started_at), (counts.get(hourOf(r.started_at)) ?? 0) + 1);
    const done = new Map(this.db.prepare('SELECT hour, count FROM digest_hours WHERE hour >= ?').all(from).map((r) => [r.hour, r.count]));
    return [...counts].filter(([h, n]) => !done.has(h) || n > done.get(h)).map(([h]) => h).sort((a, b) => b - a);
  }

  /**
   * Sum up one hour: its findings, a chunk at a time, to the model; what it picked out kept, each item with the
   * channel and radio of the findings it names. An item naming none of its chunk's findings is dropped.
   * @param {number} hour - The hour's start.
   * @returns {Promise<number>} How many items.
   */
  async sumHour(hour) {
    const rows = this.rows(hour, hour + HOUR);
    // A channel's findings together, so a call is in one chunk
    rows.sort((a, b) => String(a.channel_name).localeCompare(String(b.channel_name)) || a.started_at - b.started_at);
    const line = (r) => {
      const f = r.found;
      const more = [f.incident, f.addresses?.length ? `at ${f.addresses.join('; ')}` : '', f.units?.length ? `units ${f.units.join(', ')}` : '',
        f.plates?.length ? `plates ${f.plates.join(', ')}` : '', f.vehicles?.length ? `vehicles ${f.vehicles.join(', ')}` : '',
        f.people?.length ? `people ${f.people.join(', ')}` : '', r.note ? `a person's note: ${r.note}` : ''].filter(Boolean).join('; ');
      return `#${r.id} [${r.channel_name ?? 'channel unknown'}, ${clock(r.started_at)}] ${f.summary}${more ? ` (${more})` : ''}`;
    };
    const ask = async (chunk) => {
      const byId = new Map(chunk.map((r) => [r.id, r]));
      const user = `The hour from ${clock(hour)} to ${clock(hour + HOUR)} on ${dayOf(hour)}.\n\nFindings:\n${chunk.map(line).join('\n')}`;
      const { reply } = await this.findings.ask(user, { system: this.findings.system('hour', { hour: `${clock(hour)} to ${clock(hour + HOUR)}` }, hour), schema: HOUR_SCHEMA, name: 'hour', most: size.most });
      const items = [];
      for (const it of Array.isArray(reply?.items) ? reply.items : []) {
        const ids = [...new Set((Array.isArray(it?.findings) ? it.findings : []).map(Number).filter((n) => byId.has(n)))];
        const cited = ids.map((n) => byId.get(n));
        const text = grounded(twelveHour(String(it?.text ?? '').trim().slice(0, 700)), cited.map(line).join('\n'));
        if (!text || !ids.length) continue;
        // Where it was: the channel most of its findings were on
        const most = (k) => [...cited.reduce((m, r) => m.set(r[k], (m.get(r[k]) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1])[0][0];
        const services = cited.map((r) => r.found.service).filter((s) => s && s !== 'other');
        items.push({
          hour, at: Math.min(...cited.map((r) => r.started_at)), channel: most('channel_name'), mac: most('mac'),
          service: services[0] ?? cited[0].found.service ?? 'other', text, findings: ids,
        });
      }
      return items;
    };
    const items = [];
    const size = sizes(this.findings.number('contextTokens'));
    for (const chunk of chunks(rows, line, size.chars, CHUNK)) items.push(...await halving(chunk, ask));
    const put = this.db.prepare(`INSERT INTO digest_items (hour, at, channel, mac, service, text, findings)
                                   VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM digest_items WHERE hour = ?').run(hour);
      for (const it of distinct(items)) put.run(hour, it.at, it.channel, it.mac, it.service, it.text, JSON.stringify(it.findings));
      this.db.prepare(`INSERT INTO digest_hours (hour, count, made_at) VALUES (?, ?, ?)
                       ON CONFLICT(hour) DO UPDATE SET count = excluded.count, made_at = excluded.made_at`)
        .run(hour, rows.length, this.now());
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return distinct(items).length;
  }

  /** A day's items, for one radio or every one, oldest first. */
  items(day, { radio, channel } = {}) {
    const [from, to] = dayBounds(day);
    // Repeats kept before they were left out, left out
    return distinct(this.db.prepare(`SELECT id, hour, at, channel, mac, service, text, findings FROM digest_items
                             WHERE at >= ? AND at < ? AND (? IS NULL OR mac = ?) AND (? IS NULL OR channel = ?)
                             ORDER BY at, id`)
      .all(from, to, radio || null, radio || null, channel || null, channel || null)
      .map((r) => ({ ...r, findings: JSON.parse(r.findings) })));
  }

  /**
   * Write a day's overview again from its items, for every radio or one: a part for each service heard, a question
   * each, every point citing its items; then a headline from those parts. With more items than fit in a part's
   * question, those from the most transmissions are kept.
   * @param {string} day - "2026-11-25".
   * @param {string} [scope] - A radio's address; '' for every radio.
   * @returns {Promise<string|null>} The overview, as plain text.
   */
  async overview(day, scope = '') {
    const all = this.items(day, { radio: scope || null });
    if (!all.length) {
      this.db.prepare('DELETE FROM digest_overviews WHERE day = ? AND scope = ?').run(day, scope);
      return null;
    }
    const from = dayBounds(day)[0];
    const line = (it) => `#${it.id} ${clock(it.at)} [${it.channel ?? 'channel unknown'}] ${it.text}`;
    const size = sizes(this.findings.number('contextTokens'));
    const sections = [];
    for (const [service, called] of Object.entries(PARTS)) {
      const items = fit(all.filter((it) => (Object.hasOwn(PARTS, it.service) ? it.service : 'other') === service), line, size.chars);
      if (!items.length) continue;
      // Too much for one answer: the earlier and later items each get their own
      const points = await halving(items, async (some) => {
        const byId = new Map(some.map((it) => [it.id, it]));
        const { reply } = await this.findings.ask(`${day}, the ${called} traffic so far:\n${some.map(line).join('\n')}`,
          { system: this.findings.system('day', { service: called }, from), schema: SECTION_SCHEMA, name: 'day', most: size.most });
        const got = [];
        for (const p of Array.isArray(reply?.points) ? reply.points : []) {
          // Grounded: a point names items it was given, and opens their transmissions; its times and deaths are theirs
          const cited = [...new Set((Array.isArray(p?.items) ? p.items : []).map(Number))].filter((n) => byId.has(n)).map((n) => byId.get(n));
          const text = grounded(twelveHour(String(p?.text ?? '').trim().slice(0, 800)), cited.map(line).join('\n'));
          if (text && cited.length) got.push({ text, findings: [...new Set(cited.flatMap((it) => it.findings))] });
        }
        return got;
      });
      const kept = distinctPoints(points);
      if (kept.length) sections.push({ service, points: kept.slice(0, POINTS_MAX) });
    }
    let headline = '';
    if (sections.length) {
      const said = sections.map((s) => `${PARTS[s.service]}:\n${s.points.map((p) => `- ${p.text}`).join('\n')}`).join('\n\n').slice(0, size.chars);
      const { reply } = await this.findings.ask(`${day}, so far:\n\n${said}`,
        { system: this.findings.system('headline', {}, from), schema: HEADLINE_SCHEMA, name: 'headline' });
      headline = grounded(twelveHour(String(reply?.headline ?? '').trim().slice(0, 600)), said);
    }
    const text = [headline, ...sections.map((s) => `${PARTS[s.service]}: ${s.points.map((p) => p.text).join(' ')}`)].filter(Boolean).join('\n\n');
    this.db.prepare(`INSERT INTO digest_overviews (day, scope, text, parts, items, made_at) VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(day, scope) DO UPDATE SET text = excluded.text, parts = excluded.parts, items = excluded.items,
                     made_at = excluded.made_at`)
      .run(day, scope, text, JSON.stringify({ headline, sections }), all.length, this.now());
    return text;
  }

  /** The radios heard on a day, by address. */
  radios(day) {
    return [...new Set(this.items(day).map((it) => it.mac).filter(Boolean))];
  }

  /**
   * Days whose overview is missing, or older than an hour of theirs summed up since, for every radio or any one:
   * one that failed is written again by a later run, not only by the run that summed its hour.
   * @returns {string[]} The latest first.
   */
  staleDays() {
    const latest = new Map();
    for (const r of this.db.prepare('SELECT hour, made_at FROM digest_hours WHERE hour >= ?').all(hourOf(this.now() - LOOK_BACK_H * HOUR))) {
      latest.set(dayOf(r.hour), Math.max(latest.get(dayOf(r.hour)) ?? 0, r.made_at));
    }
    const made = this.db.prepare('SELECT made_at FROM digest_overviews WHERE day = ? AND scope = ?');
    return [...latest].filter(([day, at]) => ['', ...this.radios(day)].some((scope) => !(made.get(day, scope)?.made_at >= at)))
      .map(([day]) => day).sort().reverse();
  }

  /**
   * Sum up the hours that are due, then write the overviews that are behind them again: for every radio, and each
   * that was heard that day. One at a time. An hour or a day that fails waits a while, so it can't hold up the rest,
   * and its error stays shown until it's done.
   * @returns {Promise<{hours: number, items: number, days: string[]}>}
   */
  run() {
    this.running ??= (async () => {
      const waiting = (failed, k) => failed.get(k) > this.now() - RETRY_MS;
      const hours = this.due().filter((h) => !waiting(this.failed, h)).slice(0, PER_RUN);
      let items = 0;
      let summed = 0;
      const days = new Set();
      let failure = null;
      try {
        for (const h of hours) {
          try {
            items += await this.sumHour(h);
          } catch (e) {
            this.failed.set(h, this.now());
            failure = e;
            break;
          }
          this.failed.delete(h);
          summed++;
          days.add(dayOf(h));
        }
        for (const day of this.staleDays().filter((d) => !waiting(this.failedDays, d))) {
          try {
            for (const scope of ['', ...this.radios(day)]) await this.overview(day, scope);
            this.failedDays.delete(day);
          } catch (e) {
            this.failedDays.set(day, this.now());
            failure ??= e;
          }
        }
        if (failure) throw failure;
        const pending = [...this.failed.keys()].some((h) => waiting(this.failed, h)) ||
          [...this.failedDays.keys()].some((d) => waiting(this.failedDays, d));
        if (!pending) this.lastError = null;
      } catch (e) {
        this.lastError = { at: this.now(), error: e.message };
        throw e;
      }
      return { hours: summed, items, days: [...days] };
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /**
   * What the Findings tab shows: a day's overview (every radio's, or one radio's) and its items by hour, with the
   * days there are.
   * @param {{day?: string, radio?: string, channel?: string}} [o] - The day (today by default), and one radio or channel.
   * @returns {object} The day.
   */
  day({ day, radio, channel } = {}) {
    const d = day || dayOf(this.now());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw fail('a day is written 2026-11-25');
    const ov = channel ? null : this.db.prepare('SELECT text, parts, items, made_at FROM digest_overviews WHERE day = ? AND scope = ?').get(d, radio || '');
    // One written before it came in parts is its text alone
    const parts = ov?.parts ? JSON.parse(ov.parts) : { headline: '', sections: [] };
    const items = this.items(d, { radio, channel });
    const hours = [];
    for (const it of items) {
      if (hours.at(-1)?.hour !== it.hour) hours.push({ hour: it.hour, items: [] });
      hours.at(-1).items.push({ id: it.id, at: it.at, channel: it.channel, radio: it.mac, service: it.service, text: it.text, findings: it.findings });
    }
    const [from, to] = dayBounds(d);
    const last = this.db.prepare('SELECT max(hour) AS h FROM digest_hours WHERE hour >= ? AND hour < ?').get(from, to).h;
    const days = this.db.prepare('SELECT DISTINCT day FROM digest_overviews ORDER BY day DESC').all().map((r) => r.day);
    return {
      day: d, today: dayOf(this.now()), days: [...new Set([dayOf(this.now()), d, ...days])].sort().reverse(),
      overview: ov ? { text: ov.text, headline: parts.headline, sections: parts.sections, items: ov.items, madeAt: ov.made_at } : null,
      throughHour: last ?? null, hours: hours.reverse(), on: this.on(), lastError: this.lastError,
    };
  }

  /** Delete what's older than Findings keeps, or everything. */
  sweep(cutoff = Infinity) {
    const day = cutoff === Infinity ? '9999-99-99' : dayOf(cutoff);
    this.db.prepare('DELETE FROM digest_items WHERE hour < ?').run(cutoff === Infinity ? Number.MAX_SAFE_INTEGER : cutoff);
    this.db.prepare('DELETE FROM digest_hours WHERE hour < ?').run(cutoff === Infinity ? Number.MAX_SAFE_INTEGER : cutoff);
    this.db.prepare('DELETE FROM digest_overviews WHERE day < ?').run(day);
  }
}
