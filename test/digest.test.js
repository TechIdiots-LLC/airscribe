import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chunks, dayOf, distinct, halving, hourOf, sizes } from '../src/digest.js';

const sqlite = await import('node:sqlite').then(() => true, () => false);
const HOUR = 3_600_000;

test('the day so far: an item that repeats one before it in its hour is left out', () => {
  const it = (hour, findings, text) => ({ hour, findings, text });
  const plate = it(9, [7], 'PD F2 West ran plate 7MZKA7.');
  const call = it(9, [5, 6, 7], 'A car stopped on Main Street; plate 7MZKA7 came back clean.');
  const kept = distinct([call, plate, it(9, [7], 'PD F1 East ran plate 7MZKA7.'), it(9, [8], 'Engine 2 cleared.'), it(10, [7], 'Again, next hour.')]);
  assert.deepEqual(kept.map((k) => k.text), ['A car stopped on Main Street; plate 7MZKA7 came back clean.', 'Engine 2 cleared.', 'Again, next hour.']);
});

test('the day so far: each hour summed up once it’s read, then the day’s overview, every radio’s and each one’s', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  let now = new Date(2026, 10, 25, 15, 20).getTime();
  const asked = [];
  const answers = [];
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    asked.push(body);
    const system = body.messages[0].content;
    let content;
    if (system.startsWith('You sum up an hour')) content = answers.shift() ?? { items: [] };
    else if (system.startsWith('You write one part')) {
      // A point citing every line it was given, one citing nothing it was given, and one with no words
      const ids = [...body.messages[1].content.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
      content = { points: [{ text: `${system.match(/so far: the (.+?) traffic/)[1]}: ${ids.length} items, at ${body.messages[1].content.match(/^#\d+ (\d+:\d+ [AP]M)/m)[1]}.`, items: [...ids, 9999] },
        { text: 'Made up.', items: [9999] }, { text: '', items: ids }] };
    } else if (system.startsWith('You write the opening')) content = { headline: `Headline from ${body.messages[1].content.split('\n- ').length - 1} points.` };
    else {
      const said = body.messages[1].content.match(/New transmission:\n(.*)/)?.[1] ?? '';
      content = { summary: said, service: /engine/.test(said) ? 'fire' : 'police' };
    }
    return Response.json({ message: { content: JSON.stringify(content) } });
  };
  const manager = new EventEmitter();
  const findings = new Findings({ store, manager, primary: 'base', fetch, now: () => now });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0, findingsCount: 0 });
  const say = async (mac, channel, text, at) => {
    const id = store.addTransmission({ mac, startedAt: at, durationMs: 4000, audioFile: `${mac}${at}.wav`, channelName: channel });
    store.saveTranscript(id, 'base', { status: 'done', text });
    await findings.read(id);
    return id;
  };
  const h13 = new Date(2026, 10, 25, 13, 0).getTime();
  const a = await say('AA', 'Fire Dispatch', 'engine 3 respond to 12 elm street for smoke', h13 + 5 * 60_000);
  const b = await say('AA', 'Fire Dispatch', 'engine 3 on scene, light smoke showing', h13 + 15 * 60_000);
  const c = await say('BB', 'Holden PD', 'car 12 clear of the motor vehicle stop', h13 + 40 * 60_000);
  await say('AA', 'Fire Dispatch', 'engine 3 back in quarters', now - 10 * 60_000);   // this hour: not over yet

  // 13:00 is over and read; 15:00 isn't
  assert.deepEqual(findings.digest.due(), [h13]);
  answers.push({ items: [
    { text: 'Engine 3 went to 12 Elm Street for smoke and found light smoke.', findings: [a, b] },
    { text: 'Car 12 cleared a motor vehicle stop.', findings: [c, 9999] },
    { text: 'Made up.', findings: [9999] },
    { text: '', findings: [a] },
  ] });
  const before = asked.length;
  const r = await findings.digest.run();
  assert.deepEqual(r, { hours: 1, items: 2, days: ['2026-11-25'] });
  assert.match(asked[before].messages[1].content, new RegExp(`#${a} \\[Fire Dispatch, 1:05 PM\\] engine 3 respond to 12 elm street for smoke`));
  assert.equal(asked[before].format.required.join(), 'items', 'its own schema');
  assert.equal(asked.length - before, 8, 'the hour; for every radio a part each for fire and police and a headline; for each radio its part and a headline');
  assert.match(asked[before + 1].messages[0].content, /the police traffic/, 'the parts in their order, police before fire');
  assert.match(asked[before + 2].messages[0].content, /the fire traffic/);
  assert.match(asked[before + 2].messages[1].content, /^#\d+ 1:05 PM \[Fire Dispatch\] Engine 3 went to 12 Elm Street/m, 'items numbered for the points to cite');
  assert.equal(asked[before + 1].format.required.join(), 'points');
  assert.equal(asked[before + 3].format.required.join(), 'headline');

  const day = findings.digest.day({ day: '2026-11-25' });
  assert.equal(day.overview.headline, 'Headline from 2 points.');
  assert.deepEqual(day.overview.sections, [
    { service: 'police', points: [{ text: 'police: 1 items, at 1:40 PM.', findings: [c] }] },
    { service: 'fire', points: [{ text: 'fire: 1 items, at 1:05 PM.', findings: [a, b] }] },
  ], 'each point opens the transmissions of the items it cites; made-up and empty points dropped');
  assert.equal(day.overview.text, 'Headline from 2 points.\n\npolice: police: 1 items, at 1:40 PM.\n\nfire: fire: 1 items, at 1:05 PM.');
  assert.equal(day.overview.items, 2);
  assert.equal(day.throughHour, h13);
  assert.deepEqual(day.hours[0].items.map((i) => [i.channel, i.radio, i.findings]),
    [['Fire Dispatch', 'AA', [a, b]], ['Holden PD', 'BB', [c]]], 'from the findings it names; one not among them dropped');
  assert.deepEqual(findings.digest.day({ day: '2026-11-25', radio: 'BB' }).overview.sections.map((x) => x.service), ['police'], 'one radio’s own');
  assert.equal(findings.digest.day({ day: '2026-11-25', channel: 'Holden PD' }).hours[0].items.length, 1);
  assert.equal(findings.digest.day({ day: '2026-11-25', channel: 'Holden PD' }).overview, null, 'a channel has its items, no overview');
  assert.deepEqual(findings.digest.due(), [], 'done');

  // A finding of that hour read late: the hour is summed up again
  await say('AA', 'Fire Dispatch', 'engine 3 knocked it down', h13 + 50 * 60_000);
  assert.deepEqual(findings.digest.due(), [h13]);

  // The findings an item came from, for the tab
  assert.deepEqual(findings.results({ ids: `${a},${b}` }).map((x) => x.id).sort(), [a, b].sort());
  assert.throws(() => findings.digest.day({ day: 'tuesday' }), /2026-11-25/);

  // Turned off, the hours wait; kept as long as findings are
  findings.save({ digest: false });
  assert.equal(findings.digest.on(), false);
  assert.equal(findings.settings().digest, false);
  now += 60 * 86_400_000;
  findings.sweep();
  assert.equal(findings.digest.day({ day: '2026-11-25' }).hours.length, 0);
  assert.equal(dayOf(hourOf(h13 + 1234)), '2026-11-25');
});

test('the day so far: the latest hours first, and one that fails waits rather than holding up the rest', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  let now = new Date(2026, 10, 25, 16, 20).getTime();
  let broken = null;   // the hour whose question the model fails
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages[0].content;
    if (system.startsWith('You sum up an hour')) {
      if (broken && body.messages[1].content.startsWith(`The hour from ${broken}`)) return Response.json({ error: 'out of memory' }, { status: 500 });
      return Response.json({ message: { content: JSON.stringify({ items: [] }) } });
    }
    if (system.startsWith('You write one part')) return Response.json({ message: { content: '{"points":[]}' } });
    if (system.startsWith('You write the opening')) return Response.json({ message: { content: '{"headline":"x"}' } });
    return Response.json({ message: { content: JSON.stringify({ summary: body.messages[1].content.match(/New transmission:\n(.*)/)?.[1] ?? '' }) } });
  };
  const findings = new Findings({ store, manager: new EventEmitter(), primary: 'base', fetch, now: () => now });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0, findingsCount: 0 });
  const hours = [13, 14, 15].map((h) => new Date(2026, 10, 25, h, 0).getTime());
  for (const h of hours) {
    const id = store.addTransmission({ mac: 'AA', startedAt: h + 600_000, durationMs: 4000, audioFile: `${h}.wav`, channelName: 'Fire' });
    store.saveTranscript(id, 'base', { status: 'done', text: 'engine 3 respond to elm street' });
    await findings.read(id);
  }
  assert.deepEqual(findings.digest.due(), [...hours].reverse(), 'the latest first');

  broken = '3:00 PM';
  await assert.rejects(findings.digest.run(), /out of memory/);
  assert.match(findings.digest.day().lastError.error, /out of memory/);
  const r = await findings.digest.run();
  assert.equal(r.hours, 2, 'the others, while it waits');
  assert.deepEqual(findings.digest.due(), [hours[2]]);
  assert.match(findings.digest.day().lastError.error, /out of memory/, 'still shown while 3:00 PM waits');
  assert.equal((await findings.digest.run()).hours, 0, 'not tried again at once');

  broken = null;
  now += 31 * 60_000;
  assert.equal((await findings.digest.run()).hours, 1, 'tried again a while later');
  assert.deepEqual(findings.digest.due(), []);
  assert.equal(findings.digest.day().lastError, null, 'cleared once it’s done');
});

test('the day so far: an overview that fails is written again by a later run, and its error stays shown till then', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  let now = new Date(2026, 10, 25, 16, 20).getTime();
  let down = false;   // the model fails the overview's questions
  let parts = 0;
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages[0].content;
    const ids = [...body.messages[1].content.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
    if (system.startsWith('You sum up an hour')) return Response.json({ message: { content: JSON.stringify({ items: [{ text: 'Engine 3 went to Elm Street.', findings: ids }] }) } });
    if (system.startsWith('You write one part')) {
      if (down) return Response.json({ error: 'model runner crashed' }, { status: 500 });
      parts++;
      return Response.json({ message: { content: JSON.stringify({ points: [{ text: 'Engine 3 went to Elm Street.', items: ids }] }) } });
    }
    if (system.startsWith('You write the opening')) return Response.json({ message: { content: '{"headline":"A fire call."}' } });
    return Response.json({ message: { content: JSON.stringify({ summary: body.messages[1].content.match(/New transmission:\n(.*)/)?.[1] ?? '', service: 'fire' }) } });
  };
  const findings = new Findings({ store, manager: new EventEmitter(), primary: 'base', fetch, now: () => now });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0, findingsCount: 0 });
  const say = async (h) => {
    const id = store.addTransmission({ mac: 'AA', startedAt: h + 600_000, durationMs: 4000, audioFile: `${h}.wav`, channelName: 'Fire' });
    store.saveTranscript(id, 'base', { status: 'done', text: 'engine 3 respond to elm street' });
    await findings.read(id);
  };
  await say(new Date(2026, 10, 25, 14, 0).getTime());
  await findings.digest.run();
  assert.equal(findings.digest.day().overview.headline, 'A fire call.');
  const first = findings.digest.day().overview.madeAt;

  // The next hour sums up, but its overview fails: the old one stays, the error shows, and nothing is due
  await say(new Date(2026, 10, 25, 15, 0).getTime());
  now += 60 * 60_000;
  down = true;
  await assert.rejects(findings.digest.run(), /model runner crashed/);
  assert.deepEqual(findings.digest.due(), [], 'the hour itself is done');
  assert.deepEqual(findings.digest.staleDays(), ['2026-11-25']);
  assert.equal(findings.digest.day().overview.madeAt, first);
  now += 5 * 60_000;
  await findings.digest.run();
  assert.match(findings.digest.day().lastError.error, /model runner crashed/, 'a run with nothing to do doesn’t hide it');

  // A while later the overview is written again, though no hour was summed in that run
  down = false;
  now += 31 * 60_000;
  const before = parts;
  assert.equal((await findings.digest.run()).hours, 0);
  assert.equal(parts - before, 2, 'every radio’s and the radio’s own');
  assert.ok(findings.digest.day().overview.madeAt > first);
  assert.equal(findings.digest.day().lastError, null);
  assert.deepEqual(findings.digest.staleDays(), []);
  await findings.digest.run();
  assert.equal(parts - before, 2, 'not written again with nothing new');
});

test('the day so far: lines cut into chunks by size and count, in order', () => {
  const line = (r) => r.repeat(4);   // 4 characters and a newline each
  assert.deepEqual(chunks(['a', 'b', 'c', 'd', 'e'], line, 10, 60), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(chunks(['a', 'b', 'c'], line, 100, 2), [['a', 'b'], ['c']]);
  assert.deepEqual(chunks(['a'], (r) => r.repeat(50), 10, 60), [['a']], 'one longer than a chunk still goes');
  assert.deepEqual(chunks([], line, 10, 60), []);
});

test('the day so far: an answer that runs out of room is asked again a half at a time', async () => {
  const asked = [];
  const tooLong = () => Object.assign(new Error('ran out'), { tooLong: true });
  const got = await halving([1, 2, 3, 4, 5, 6, 7, 8], async (rows) => {
    asked.push(rows.length);
    if (rows.length > 3) throw tooLong();
    return rows.map((r) => r * 10);
  });
  assert.deepEqual(got, [10, 20, 30, 40, 50, 60, 70, 80], 'everything, in order');
  assert.deepEqual(asked, [8, 4, 2, 2, 4, 2, 2]);
  await assert.rejects(halving([1, 2, 3], async () => { throw tooLong(); }), /ran out/, 'too few to split');
  await assert.rejects(halving([1, 2, 3, 4, 5], async () => { throw new Error('down'); }), /down/, 'another failure is not split');
});

test('the day so far: an hour whose answer runs out of room is summed up in halves', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const now = new Date(2026, 10, 25, 16, 20).getTime();
  let most = 4;   // findings the model can answer about at once
  const sizes = [];
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages[0].content;
    const ids = [...body.messages[1].content.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
    if (system.startsWith('You sum up an hour')) {
      sizes.push(ids.length);
      if (ids.length > most) return Response.json({ message: { content: '{"items":[{"text":"Engi' }, done_reason: 'length', prompt_eval_count: 5100 });
      return Response.json({ message: { content: JSON.stringify({ items: ids.map((id) => ({ text: `Call ${id}.`, findings: [id] })) }) } });
    }
    if (system.startsWith('You write one part')) return Response.json({ message: { content: '{"points":[]}' } });
    if (system.startsWith('You write the opening')) return Response.json({ message: { content: '{"headline":"x"}' } });
    return Response.json({ message: { content: JSON.stringify({ summary: body.messages[1].content.match(/New transmission:\n(.*)/)?.[1] ?? '', service: 'fire' }) } });
  };
  const findings = new Findings({ store, manager: new EventEmitter(), primary: 'base', fetch, now: () => now });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0, findingsCount: 0 });
  const h14 = new Date(2026, 10, 25, 14, 0).getTime();
  for (let i = 0; i < 8; i++) {
    const id = store.addTransmission({ mac: 'AA', startedAt: h14 + i * 60_000, durationMs: 4000, audioFile: `${i}.wav`, channelName: 'Fire' });
    store.saveTranscript(id, 'base', { status: 'done', text: `engine ${i} respond to elm street` });
    await findings.read(id);
  }
  assert.equal((await findings.digest.run()).items, 8, 'every call, from the two halves');
  assert.deepEqual(sizes, [8, 4, 4]);

  most = 1;
  sizes.length = 0;
  await assert.rejects(findings.digest.sumHour(h14), /wrote 4096 tokens without finishing its answer \(a question of 5100 tokens; 23 characters of answer, the rest thinking\)/,
    'too few left to split: the error says how big the question was, and where the tokens went');
  assert.deepEqual(sizes, [8, 4, 2], 'halved down to SPLIT_MIN');
});

test('the day so far: questions and answers sized to the model’s context', () => {
  assert.deepEqual(sizes(8192), { most: 4096, chars: 10062 }, 'the default: about 3k tokens of lines and a 4096-token answer');
  assert.deepEqual(sizes(4096), { most: 4096, chars: 4000 }, 'never less than these');
  assert.deepEqual(sizes(32768), { most: 8192, chars: 60000 });
  assert.deepEqual(sizes(65536), { most: 16384, chars: 60000 }, 'a big context: a 16k answer, and about 18k tokens of lines at most');
});
