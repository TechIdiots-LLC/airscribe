import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { compact, matchTerm, parseReply, tidy, words } from '../src/findings.js';

// node:sqlite arrived in Node 22.5; on older Node the Store-backed tests report as skipped.
const sqlite = await import('node:sqlite').then(() => true, () => false);

test('terms match however the radio and the model wrote them', () => {
  assert.equal(words('412 Elm St.'), '412 elm street');
  assert.equal(compact('ABC-123'), 'abc123');
  const found = tidy({ addresses: ['412 Elm Street'], roads: ['Elm Street'], plates: ['abc 123'], units: ['Car 12'] });
  assert.deepEqual(found.plates, ['ABC123'], 'a plate is letters and digits');
  assert.deepEqual(matchTerm('Elm St', '', found), { field: 'addresses', value: '412 Elm Street' });
  assert.deepEqual(matchTerm('abc-123', '', found), { field: 'plates', value: 'ABC123' });
  // A plate spelled out letter by letter in the transcript itself
  assert.equal(matchTerm('XYZ789', 'plate x y z 7 8 9 on a gray sedan', null).field, 'transcript');
  assert.equal(matchTerm('Elm', 'helm of the boat', null), null, 'whole words only');
  assert.equal(matchTerm('main street', 'units to Main St and Route 9', null).field, 'transcript');
  assert.equal(matchTerm('   ', 'anything', null), null);
});

test('a reply is held to the shape, whatever the model sent', () => {
  assert.deepEqual(parseReply('<think>hmm</think>```json\n{"summary":"x"}\n```'), { summary: 'x' });
  assert.throws(() => parseReply('I cannot help with that.'), /didn’t answer with JSON/);
  const t = tidy({ summary: 5, plates: ['A', 'abc123', 'ABC 123', 'x'.repeat(20)], people: 'Bob', roads: ['Elm St', 'elm st'] });
  assert.equal(t.summary, '');
  assert.deepEqual(t.plates, ['ABC123'], 'too short, a repeat and too long are dropped');
  assert.deepEqual(t.people, []);
  assert.deepEqual(t.roads, ['Elm St'], 'one of each');
  assert.equal(t.service, 'other', 'no service said: other');
  assert.deepEqual(['Police', 'Law Dispatch', 'public works', 'Ham', 'EMS', 'fire'].map((s) => tidy({ service: s }).service),
    ['police', 'police', 'works', 'amateur', 'ems', 'fire']);
  for (const k of ['addresses', 'vehicles', 'units']) assert.deepEqual(t[k], []);
});

/** A Store with transmissions on one channel, and Findings over it with a fake model and webhook. */
async function setUp({ answer, fail } = {}) {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const manager = new EventEmitter();
  const calls = [];
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body, headers: opts.headers });
    if (url.startsWith('https://hook.invalid')) return new Response('{}');
    if (fail) throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') });
    return Response.json({ message: { role: 'assistant', content: JSON.stringify(answer ?? {}) } });
  };
  let clock = 1_800_000_000_000;
  const findings = new Findings({ store, manager, primary: 'base', fetch, now: () => clock });
  const say = (text, at, channel = 'Holden PD') => {
    const id = store.addTransmission({ mac: 'AA:BB', startedAt: at, durationMs: 4000, audioFile: `${at}.wav`, channelName: channel });
    store.saveTranscript(id, 'base', { status: 'done', text });
    return id;
  };
  return { store, manager, findings, calls, say, tick: (ms) => (clock += ms), clock: () => clock };
}

test('a transcript is read with its channel’s last minutes, and watches catch what was found', { skip: !sqlite }, async () => {
  const answer = {
    summary: 'Two-car crash at 412 Elm Street', incident: 'motor vehicle crash',
    addresses: ['412 Elm Street'], roads: ['Elm Street'], plates: ['ABC123'], vehicles: ['Honda'], people: [], units: ['Car 12'],
  };
  const { store, manager, findings, calls, say, clock } = await setUp({ answer });
  findings.start();
  try {
    const earlier = say('Car 12 go ahead', clock() - 60_000);
    say('Unrelated traffic on another channel', clock() - 30_000, 'Paxton FD');
    const id = say('Car 12 respond to four twelve elm for a two car MVA plate Adam Boy Charlie one two three', clock());

    // Off: nothing is sent anywhere
    manager.emit('transcribed', { id, engine: 'base', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 0);

    assert.throws(() => findings.save({ enabled: true }), /address before turning it on/);
    findings.save({ enabled: true, url: 'http://llm.invalid:11434/', webhook: 'https://hook.invalid/x', apiKey: 'k' });
    assert.equal(findings.settings().url, 'http://llm.invalid:11434', 'the trailing slash is dropped');
    assert.equal(findings.settings().apiKey, true, 'the key is never sent back');
    findings.addWatch({ term: 'abc 123', note: 'the stolen Honda' });
    findings.addWatch({ term: 'Elm St' });
    findings.addWatch({ term: 'Paxton' });

    manager.emit('transcribed', { id: earlier, engine: 'other', status: 'done' });   // not the default engine
    manager.emit('transcribed', { id, engine: 'base', status: 'done' });
    await findings.drain();

    const model = calls.filter((c) => c.url.startsWith('http://llm.invalid'));
    assert.equal(model.length, 1);
    assert.equal(model[0].url, 'http://llm.invalid:11434/api/chat');
    assert.equal(model[0].body.think, false);
    assert.equal(model[0].body.format.type, 'object', 'the schema goes with it');
    assert.equal(model[0].headers.Authorization, 'Bearer k');
    const user = model[0].body.messages[1].content;
    assert.match(user, /Earlier on this channel:\n- Car 12 go ahead/);
    assert.match(user, /Meanwhile on other channels:\n- \[Paxton FD, under a minute before\] Unrelated traffic on another channel/);
    assert.doesNotMatch(user.split('Earlier on this channel')[1], /another channel/, 'kept apart from this channel’s');
    assert.doesNotMatch(user, /static/, 'a clear signal isn’t called static');

    const [r] = findings.results({});
    assert.equal(r.id, id);
    assert.equal(r.sent, user, 'what was sent is kept');
    assert.equal(r.static, false);
    assert.deepEqual(r.found.plates, ['ABC123']);
    assert.deepEqual(r.hits.map((h) => [h.term, h.field]).sort(), [['Elm St', 'addresses'], ['abc 123', 'plates']]);
    assert.equal(findings.results({ q: 'abc 123' }).length, 1, 'a plate is found however it’s spaced');
    assert.equal(findings.results({ q: 'nothing like it' }).length, 0);
    assert.equal(findings.results({ hits: true }).length, 1);

    const hooks = calls.filter((c) => c.url.startsWith('https://hook.invalid'));
    assert.equal(hooks.length, 2, 'one post for each watch that matched');
    assert.equal(hooks.find((h) => h.body.term === 'abc 123').body.note, 'the stolen Honda');
    assert.equal(hooks[0].body.transmission.summary, 'Two-car crash at 412 Elm Street');

    // Read again: the same match isn't posted twice
    await findings.read(id);
    assert.equal(calls.filter((c) => c.url.startsWith('https://hook.invalid')).length, 2);

    // A deleted transmission's findings go at the next sweep
    store.db.prepare('DELETE FROM transmissions WHERE id = ?').run(id);
    findings.sweep();
    assert.equal(findings.settings().counts.findings, 0);
    assert.equal(findings.settings().counts.hits, 0);
  } finally {
    findings.stop();
  }
});

test('read once every engine is done, with the other engines and radios as other readings', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const manager = new EventEmitter();
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return Response.json({ message: { content: '{"summary":"x"}' } });
  };
  const findings = new Findings({ store, manager, primary: 'base', engines: ['ov'], fetch });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  findings.start();
  try {
    const at = Date.now();
    const tx = (mac, channelName, s, offset = 0) => store.addTransmission({ mac, startedAt: at + offset, durationMs: 4000,
      audioFile: `${mac}${offset}.wav`, channelName, channelHz: 453875000 });
    const id = tx('AA', 'Regional Police Operations');
    const copy = tx('BB', 'Rutld Reg2', '', 1500);
    store.saveTranscript(copy, 'base', { status: 'done', text: 'mileage 3 4 7 9 5' });
    // The default engine heard nothing; it waits for the other
    store.saveTranscript(id, 'base', { status: 'done', text: '[BLANK_AUDIO]' });
    manager.emit('transcribed', { id, engine: 'base', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 0, 'not before every engine is done');
    store.saveTranscript(id, 'ov', { status: 'done', text: 'Marry mileage, 3-4-7-9-5, 2-1-31.' });
    manager.emit('transcribed', { id, engine: 'ov', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 1);
    const user = calls[0].messages[1].content;
    assert.match(user, /New transmission:\nMarry mileage, 3-4-7-9-5, 2-1-31\./, 'the engine that heard something');
    assert.match(user, /Other readings of the new transmission:\n- another radio on the same frequency \(Rutld Reg2\): mileage 3 4 7 9 5/);
    assert.doesNotMatch(user, /Meanwhile on other channels/, 'the copy isn’t other traffic');

    // The default engine heard nothing and only one other did, with no other radio: noise made words, not read
    const lone = tx('AA', 'West Dispatch', '', 60_000);
    store.saveTranscript(lone, 'base', { status: 'done', text: '' });
    store.saveTranscript(lone, 'ov', { status: 'done', text: 'May Street in him' });
    manager.emit('transcribed', { id: lone, engine: 'ov', status: 'done' });
    manager.emit('transcribed', { id: lone, engine: 'base', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 1);
  } finally {
    findings.stop();
  }
});

test('a call heard by two radios is read once, the other attached', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return Response.json({ message: { content: '{"summary":"Car 12 out at Walmart","plates":["ABC123"]}' } });
  };
  const findings = new Findings({ store, primary: 'base', fetch });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  findings.addWatch({ term: 'Rutland' });
  const at = Date.now();
  const tx = (mac, channelName, text, offset = 0, hz = 453875000) => {
    const id = store.addTransmission({ mac, startedAt: at + offset, durationMs: 4000, audioFile: `${mac}${offset}.wav`,
      channelName, channelHz: hz });
    if (text) store.saveTranscript(id, 'base', { status: 'done', text });
    return id;
  };
  // Both heard before either is read: the first read has the other's words, the second is only attached
  const a = tx('AA', 'Regional Police Operations', 'car twelve out at walmart plate adam boy charlie one two three');
  const b = tx('BB', 'Rutld Reg2', 'car twelve out at walmart in rutland', 1500);
  await findings.read(a);
  await findings.read(b);
  await findings.drain();
  assert.equal(calls.length, 1, 'read once');
  assert.match(calls[0].messages[1].content, /another radio on the same frequency \(Rutld Reg2\): car twelve out at walmart in rutland/);
  let [r, ...rest] = findings.results({});
  assert.equal(rest.length, 0, 'one finding for the call');
  assert.equal(r.id, a);
  assert.deepEqual(r.copies.map((c) => [c.id, c.channel, c.text]), [[b, 'Rutld Reg2', 'car twelve out at walmart in rutland']]);
  assert.deepEqual(r.hits.map((h) => h.term), ['Rutland'], 'the watches see the copy’s words');
  assert.equal(findings.results({ q: 'rutland' })[0]?.id, a, 'found by what the copy heard');
  assert.equal(findings.settings().counts.findings, 1);
  assert.equal(findings.backfill(1).queued, 0, 'the copy isn’t read later either');

  // The copy's words came after the first was read: the first is read again, with them
  const c = tx('AA', 'Regional Police Operations', 'engine four on scene at the walmart', 60_000);
  const d = tx('BB', 'Rutld Reg2', null, 61_000);
  await findings.read(c);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].messages[1].content, /another radio/);
  store.saveTranscript(d, 'base', { status: 'done', text: 'engine four on scene walmart lot two' });
  await findings.read(d);
  await findings.drain();
  assert.equal(calls.length, 3, 'the first again, not the copy');
  assert.match(calls[2].messages[1].content, /New transmission:\nengine four on scene at the walmart/);
  assert.match(calls[2].messages[1].content, /another radio on the same frequency \(Rutld Reg2\): engine four on scene walmart lot two/);
  [r] = findings.results({});
  assert.equal(r.id, c);
  assert.deepEqual(r.copies.map((x) => x.id), [d]);

  // Another frequency is another call
  const e = tx('BB', 'Rutld Reg2', 'engine four clear', 62_000, 460000000);
  await findings.read(e);
  assert.equal(calls.length, 4);

  // Within the seconds set, but after this one ended: the next call on the frequency, not a copy
  findings.save({ sameCallSeconds: 30 });
  const f = tx('AA', 'Regional Police Operations', 'thanks a lot', 120_000);
  tx('BB', 'Rutld Reg2', 'contact kimberly about the dog', 129_000);
  await findings.read(f);
  assert.equal(calls.length, 5);
  assert.doesNotMatch(calls[4].messages[1].content, /kimberly/);

  // A short one just before a call: the other radio's copy is the call's, the one nearest it
  findings.save({ sameCallSeconds: 5 });
  const at2 = at + 200_000;
  const thanks = store.addTransmission({ mac: 'AA', startedAt: at2, durationMs: 800, audioFile: 'g.wav',
    channelName: 'Regional Police Operations', channelHz: 453875000 });
  store.saveTranscript(thanks, 'base', { status: 'done', text: 'thank you' });
  const plate = tx('AA', 'Regional Police Operations', 'mass reg seven kilo juliet bravo three seven', 200_900);
  const copy = tx('BB', 'Rutld Reg2', 'reg seven kilo juliet bravo thirty seven', 201_700);
  await findings.read(thanks);
  assert.doesNotMatch(calls[5].messages[1].content, /another radio/, 'not the call after it');
  await findings.read(plate);
  await findings.read(copy);
  await findings.drain();
  assert.equal(calls.length, 7, 'the call read, its copy attached to it, not to the thank you');
  assert.match(calls[6].messages[1].content, /New transmission:\nmass reg seven kilo juliet bravo three seven/);
  assert.match(calls[6].messages[1].content, /another radio on the same frequency \(Rutld Reg2\): reg seven kilo/);
  assert.deepEqual(findings.results({}).find((x) => x.id === plate)?.copies.map((x) => x.id), [copy]);
});

test('what goes with each transmission is set on the Admin page', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const manager = new EventEmitter();
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return Response.json({ message: { content: '{"summary":"x"}' } });
  };
  const findings = new Findings({ store, manager, primary: 'base', engines: ['ov'], fetch });
  const s = findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  assert.deepEqual([s.contextMinutes, s.contextCount, s.othersCount, s.sameCallSeconds, s.waitMinutes], [5, 5, 5, 5, 3]);
  assert.throws(() => findings.save({ contextCount: 21 }), /0 to 20/);
  assert.throws(() => findings.save({ contextMinutes: 0 }), /1 to 30 minutes/);
  assert.throws(() => findings.save({ waitMinutes: 1.5 }), /0 to 30 minutes/);
  findings.save({ contextMinutes: 2, contextCount: 1, othersCount: 0, sameCallSeconds: 0, waitMinutes: 0 });
  findings.start();
  try {
    const at = Date.now();
    const tx = (mac, channelName, text, offset) => {
      const id = store.addTransmission({ mac, startedAt: at + offset, durationMs: 4000, audioFile: `${mac}${offset}.wav`,
        channelName, channelHz: 453875000 });
      store.saveTranscript(id, 'base', { status: 'done', text });
      return id;
    };
    tx('AA', 'Fire', 'too long ago to give', -3 * 60_000);
    tx('AA', 'Fire', 'engine two respond', -90_000);
    tx('AA', 'Fire', 'engine two en route', -60_000);
    tx('AA', 'Police', 'car twelve on scene', -30_000);
    tx('BB', 'Other radio', 'engine two on scene now', 1000);
    const id = tx('AA', 'Fire', 'engine two on scene', 0);
    // Not waiting for the other engine
    manager.emit('transcribed', { id, engine: 'base', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 1);
    manager.emit('transcribed', { id, engine: 'ov', status: 'done' });
    await findings.drain();
    assert.equal(calls.length, 1, 'read once');
    const user = calls[0].messages[1].content;
    assert.match(user, /Earlier on this channel:\n- engine two en route\n\n/, 'the last one, in two minutes');
    assert.doesNotMatch(user, /respond|too long ago/);
    assert.doesNotMatch(user, /Meanwhile on other channels/);
    assert.doesNotMatch(user, /another radio/);
  } finally {
    findings.stop();
  }
});

test('earlier findings go with each transmission, and a later one can correct them', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const store = new Store(':memory:', 'base');
  const answers = [];
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return Response.json({ message: { content: JSON.stringify(answers.shift() ?? {}) }, prompt_eval_count: 812, eval_count: 64 });
  };
  let clock = 1_800_000_000_000;
  const findings = new Findings({ store, primary: 'base', fetch, now: () => clock });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const say = (text, at, channel) => {
    const id = store.addTransmission({ mac: 'AA', startedAt: at, durationMs: 4000, audioFile: `${at}.wav`, channelName: channel });
    store.saveTranscript(id, 'base', { status: 'done', text });
    return id;
  };
  findings.addWatch({ term: 'ABC 123' });
  const old = say('car nine, too long ago to matter', clock - 20 * 60_000, 'Holden PD');
  answers.push({ summary: 'Old call', units: ['Car 9'] });
  await findings.read(old);
  const first = say('car twelve stop on twelve main plate adam boy charlie one two eight', clock - 3 * 60_000, 'Holden PD');
  answers.push({ summary: 'Car 12 traffic stop on Main St', addresses: ['12 Main St'], plates: ['ABC128'], units: ['Car 12'] });
  await findings.read(first);
  const quiet = say('copy that', clock - 2 * 60_000, 'Holden FD');
  answers.push({ summary: '' });
  await findings.read(quiet);

  const next = say('correction one twelve main and the plate is adam boy charlie one two three', clock - 60_000, 'Holden PD');
  answers.push({
    summary: 'Car 12 corrects the address and plate', addresses: ['112 Main St'], plates: ['ABC123'],
    corrections: [
      { finding: first, field: 'addresses', was: '12 Main Street', now: '112 Main St' },
      { finding: first, field: 'plates', was: 'ABC 128', now: 'ABC 123' },
      { finding: old, field: 'units', was: 'Car 9', now: 'Car 19' },          // not shown to the model: ignored
      { finding: first, field: 'vehicles', was: 'blue Ford', now: 'red Ford' }, // not in that finding: ignored
    ],
  });
  await findings.read(next);
  const user = calls[3].messages[1].content;
  assert.match(user, new RegExp(`Earlier findings:\\n- finding ${first} \\[Holden PD, 2 min before\\] Car 12 traffic stop on Main St; ` +
    'addresses: 12 Main St; plates: ABC128; units: Car 12\\n'));
  assert.doesNotMatch(user, /Old call|finding \d+ \[Holden FD/, 'too old, or nothing found');

  const rows = Object.fromEntries(findings.results({}).map((r) => [r.id, r]));
  assert.deepEqual(rows[first].found.addresses, ['112 Main St']);
  assert.deepEqual(rows[first].found.plates, ['ABC123']);
  assert.deepEqual(rows[first].correctedBy.map((c) => [c.id, c.field, c.was, c.now]),
    [[next, 'addresses', '12 Main St', '112 Main St'], [next, 'plates', 'ABC128', 'ABC123']]);
  assert.deepEqual(rows[next].corrects.map((c) => c.id), [first, first]);
  assert.deepEqual(rows[old].found.units, ['Car 9']);
  assert.deepEqual(rows[first].hits.map((h) => h.term), ['ABC 123'], 'the corrected plate is one watched for');
  assert.deepEqual(rows[next].usage, { prompt: 812, answer: 64, ms: 0 });
  assert.equal(findings.settings().biggestPrompt, 812);
  const original = JSON.parse(store.db.prepare('SELECT original FROM findings WHERE transmission_id = ?').get(first).original);
  assert.deepEqual(original.plates, ['ABC128'], 'what was first found is kept');

  // None: no earlier findings in the prompt
  findings.save({ findingsCount: 0 });
  answers.push({ summary: 'x' });
  await findings.read(say('car twelve clear', clock, 'Holden PD'));
  assert.doesNotMatch(calls[4].messages[1].content, /Earlier findings/);

  // Those made from a moment on, in the order made: what Speak new findings reads out
  assert.equal(findings.status().latestAt, clock);
  clock += 1000;
  answers.push({ summary: 'y' });
  const later = say('engine two clear', clock - 5 * 60_000, 'Holden FD');
  await findings.read(later);
  const made = findings.results({ after: findings.status().latestAt });
  assert.deepEqual(made.map((r) => [r.id, r.madeAt]), [[later, clock]], 'by when it was made, not when it was heard');
});

test('another channel’s finding goes with a transmission only when it names a unit, road or address said', { skip: !sqlite }, async () => {
  const { store, findings, calls, say, clock } = await setUp();
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const done = (id, found) => store.db.prepare(`INSERT INTO findings (transmission_id, status, result, created_at)
    VALUES (?, 'done', ?, ?)`).run(id, JSON.stringify({ summary: 's', ...found }), clock());
  const ham = say('thanksgiving plans', clock() - 120_000, 'Marlboro W');
  done(ham, { summary: 'A ham talks about stuffing', people: ['Verma'] });
  const domestic = say('domestic', clock() - 100_000, 'PD F1 East');
  done(domestic, { summary: 'A domestic dispute', addresses: ['520 South Ridge Street'] });
  const dispatch = say('engine two respond', clock() - 90_000, 'Fire Dispatch');
  done(dispatch, { summary: 'Engine 2 sent to a fire alarm', units: ['Engine 2'] });
  const before = say('engine two go ahead', clock() - 60_000);
  done(before, { summary: 'Engine 2 checks in', units: ['Engine 2'] });
  await findings.read(say('Engine 2 on scene, nothing showing', clock(), 'Fireground'));
  const user = calls[0].body.messages[1].content;
  assert.match(user, new RegExp(`finding ${dispatch} \\[Fire Dispatch`), 'the same unit, sent on dispatch');
  assert.match(user, new RegExp(`finding ${before} \\[Holden PD`));
  assert.doesNotMatch(user, /stuffing|domestic dispute/, 'calls that share nothing with it');
});

test('a channel’s service is the model’s to go by, and holds over a guess of ham or other', { skip: !sqlite }, async () => {
  const { serviceByName } = await import('../src/findings.js');
  assert.deepEqual(['Holden PD', 'Holden Fir', 'W1EMC Sout', 'EMS Citywide - EMS Dispatch', 'C8 Fire/EMS Dispatch', 'Rutld Reg2']
    .map(serviceByName), ['police', 'fire', 'amateur', 'ems', null, null], 'a name that says two says nothing');
  // "Sierra Alpha" on a fire channel read as a ham, as it was
  const { store, findings, calls, say, clock, tick } = await setUp({ answer: { summary: 'x', service: 'amateur' } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  await findings.read(say('Sierra Alpha 762-1400, copy one', clock(), 'Holden Fir'));
  assert.match(calls[0].body.messages[1].content, /^Channel: Holden Fir \(a fire channel\)\n/);
  assert.equal(findings.results({})[0].found.service, 'fire');
  // A channel its name says nothing about: what its findings mostly said, once there are enough
  const done = (n, s) => {
    for (let i = 0; i < n; i++) {
      const id = say(`traffic ${s} ${i}`, clock() - 1000 * (i + 10), 'Rutld Reg2');
      store.db.prepare("INSERT INTO findings (transmission_id, status, result, created_at) VALUES (?, 'done', ?, ?)")
        .run(id, JSON.stringify({ summary: 's', service: s }), clock());
    }
  };
  done(4, 'fire');
  assert.equal(findings.channelService('Rutld Reg2'), null, 'four is too few');
  done(1, 'amateur');
  done(2, 'fire');
  tick(10 * 60_000);
  assert.deepEqual(findings.channelService('Rutld Reg2'), { service: 'fire', from: 'usual' });
  // Uniden's database over the name
  store.db.exec(`CREATE TABLE IF NOT EXISTS uniden_entries (key TEXT, func INTEGER)`);
  store.db.prepare('INSERT INTO uniden_entries (key, func) VALUES (?, 13)').run('holden pd');
  tick(10 * 60_000);
  assert.deepEqual(findings.channelService('Holden PD'), { service: 'amateur', from: 'uniden' });
});

test('findings can be had for one channel, or one radio', { skip: !sqlite }, async () => {
  const { store, findings, say, clock } = await setUp({ answer: { summary: 'x' } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  await findings.read(say('one here', clock() - 2000, 'Holden PD'));
  await findings.read(say('two here', clock() - 1000, 'Paxton FD'));
  const other = store.addTransmission({ mac: 'CC:DD', startedAt: clock(), durationMs: 1, audioFile: 'c.wav', channelName: 'Paxton FD' });
  store.saveTranscript(other, 'base', { status: 'done', text: 'three here' });
  await findings.read(other);
  assert.deepEqual(findings.results({ channel: 'Paxton FD' }).map((r) => r.text), ['three here', 'two here']);
  assert.deepEqual(findings.results({ radio: 'CC:DD' }).map((r) => r.text), ['three here']);
  assert.deepEqual(findings.results({ radio: 'AA:BB', channel: 'Paxton FD' }).map((r) => r.text), ['two here']);
});

test('a clip heard through static is still read, and the model is told so', { skip: !sqlite }, async () => {
  const { store, findings, calls, say, clock } = await setUp({ answer: { summary: 'Engine 2 to Main' } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const earlier = say('copy that engine two', clock() - 60_000);
  store.setQuality(earlier, 2);
  const id = say('engine 2 to main st for smoke showing', clock());
  store.setQuality(id, 3);
  await findings.read(id);
  const user = calls[0].body.messages[1].content;
  assert.match(user, /- \(heard through static\) copy that engine two/);
  assert.match(user, /New transmission, heard through static/);
  assert.match(calls[0].body.messages[0].content, /heard through static came in weak/);
  assert.equal(findings.results({})[0].static, true);
});

test('a time said is given to the model as one, and not kept as a road', { skip: !sqlite }, async () => {
  // What qwen3:14b made of "I'll see you in route fourteen forty seven" at 2:47 PM
  const answer = { summary: 'A unit in Route 1447' };
  const { findings, calls, say, clock } = await setUp({ answer });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const at = clock();
  const d = new Date(at);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  answer.addresses = [`Route ${hhmm}`];
  answer.roads = [`Route ${hhmm}`];
  const id = say(`I'll see you in route ${hhmm}.`, at);
  await findings.read(id);
  assert.match(calls[0].body.messages[1].content, new RegExp(`Times said in it: ${hhmm} \\(\\d+:\\d\\d [AP]M\\)$`));
  assert.match(calls[0].body.messages[0].content, /never a road, route, address or\nunit/);
  const [r] = findings.results({});
  assert.deepEqual([r.found.addresses, r.found.roads], [[], []]);
  assert.deepEqual(r.found.unheard.map((u) => u.why), ['time', 'time']);
});

test('a plate spelled out is given to the model, and kept when it leaves it out', { skip: !sqlite }, async () => {
  // What qwen3:8b made of it: the letters as a road, the plate dropped
  const { findings, calls, say, clock } = await setUp({ answer: { summary: 'An Audi A3', vehicles: ['Audi A3'], roads: ['Sierra Street'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  findings.addWatch({ term: '4SSR33' });
  const id = say("It's going to be an Audi A3, Mass Reg 4, Sierra, Sierra, Romeo 33.", clock());
  await findings.read(id);
  assert.match(calls[0].body.messages[1].content, /Plates spelled out in it: 4SSR33$/);
  assert.match(calls[0].body.messages[0].content, /are letters, not roads or people/);
  const [r] = findings.results({});
  assert.deepEqual(r.found.plates, ['4SSR33']);
  assert.equal(r.hits[0]?.field, 'plates', 'a watch for it matches');
});

test('a plate the model says is misheard is heard again, told the alphabet, and read again once', { skip: !sqlite }, async () => {
  const { store, manager, findings, calls, say, clock } = await setUp({ answer: { summary: 'Car 12 runs a plate', again: 'plate' } });
  const asked = [];
  manager.engines = new Map([['base', { prompts: true }], ['sherpa', {}]]);
  manager.hearAgain = (o) => (asked.push(o), true);
  findings.start();
  try {
    findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
    assert.throws(() => findings.save({ againEngine: 'sherpa' }), /takes a prompt/);
    assert.deepEqual(findings.settings().againEngines, ['base']);
    const id = say('car twelve running plate adam boy charlie one', clock());
    await findings.read(id);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].as, 'base+again1');
    assert.match(asked[0].prompt, /^Alpha Bravo .* Zulu\.$/, 'the alphabet only: whisper writes a prompt’s words into a mumble');
    assert.equal(findings.results({})[0].heardAgain, 'plate');

    // Heard again: read again with it, and not sent a second time
    store.saveTranscript(id, 'base+again1', { status: 'done', text: 'car twelve running plate adam boy charlie one two three' });
    manager.emit('transcribed', { id, engine: 'base+again1', status: 'done' });
    await findings.drain();
    assert.match(calls[1].body.messages[1].content, /- heard again, told which words to expect \(so it may lean to them\): car twelve/);
    assert.match(calls[1].body.messages[1].content, /Plates spelled out in it: ABC1, ABC123/);
    assert.equal(asked.length, 1, 'once, as set');

    // A road with no roads near to tell it: hearing it again would hear the same
    findings.save({ againTimes: 2 });
    // Asked for where nothing like a plate was said: not heard again
    await findings.read(say('thank you very much', clock()));
    assert.equal(asked.length, 1, 'not for "thank you"');
    assert.equal(findings.hearAgain(id, { again: 'road' }, ['x'], []), null);
    findings.save({ againTimes: 0 });
    assert.equal(findings.hearAgain(id, { again: 'plate' }, ['x'], []), null);
  } finally {
    findings.stop();
  }
});

test('what only the clip heard again says isn’t kept: it was most often the words it was told', { skip: !sqlite }, async () => {
  const { store, findings, say, clock } = await setUp({ answer: { summary: 'Stand by', roads: ['Boulevard'], units: ['Car 3'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const id = say('all units stand by for the following, car 3', clock());
  store.saveTranscript(id, 'base+again1', { status: 'done', text: 'all units stand by for the following. Boulevard, Whitaker. Car 3' });
  await findings.read(id);
  const [r] = findings.results({});
  assert.deepEqual(r.found.roads, []);
  assert.deepEqual(r.found.units, ['Car 3']);
  assert.deepEqual(r.found.unheard.map((u) => u.value), ['Boulevard']);
});

test('the export holds what was sent, every engine’s transcript and what came of it, never where it was sent', { skip: !sqlite }, async () => {
  const { store, findings, say, clock } = await setUp({ answer: { summary: 'Engine 2 en route', units: ['Engine 2'], addresses: ['20 Elm Street'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', apiKey: 'secret', webhook: 'https://hook.invalid/x' });
  const id = say('Engine 2 en route', clock());
  store.saveTranscript(id, 'tiny', { status: 'done', text: 'engine to en route' });
  await findings.read(id);
  findings.read(say('other channel traffic here', clock(), 'Paxton FD'));
  await findings.drain();
  const out = findings.exported({ hours: 1, channel: 'Holden PD' });
  assert.equal(out.findings.length, 1);
  const [f] = out.findings;
  assert.deepEqual(f.transcripts.map((t) => t.engine), ['base', 'tiny']);
  assert.match(f.sent, /New transmission:\nEngine 2 en route/);
  assert.deepEqual(f.found.units, ['Engine 2']);
  assert.deepEqual(f.found.unheard, [{ field: 'addresses', value: '20 Elm Street' }]);
  assert.equal(out.instructions.length > 100, true);
  assert.doesNotMatch(JSON.stringify(out), /llm\.invalid|secret|hook\.invalid/);
  assert.throws(() => findings.exported({ hours: 0 }), /1 to 744 hours/);
});

test('an admin rewrites a prompt, with its variables filled in, and Reset puts the default back', { skip: !sqlite }, async () => {
  const { store, findings, calls, say, clock } = await setUp({ answer: { summary: 'Engine 2 en route' } });
  const { PROMPTS, PROMPT_VARS } = await import('../src/findings.js');
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0 });
  for (const [name, p] of Object.entries(PROMPTS)) {
    const named = [...p.text.matchAll(/\{([a-z]+)\}/g)].map((m) => m[1]).filter((k) => !(k in PROMPT_VARS[name]));
    assert.deepEqual(named, [], `${name}'s default names no variable it doesn't have`);
  }
  assert.ok(findings.prompts().every((p) => !p.edited && p.text === p.default));

  const list = findings.savePrompt('findings', 'You read radio on {channel} ({frequency} MHz, {service}), heard by {radio} at {time} on {date}.');
  const p = list.find((x) => x.name === 'findings');
  assert.equal(p.edited, true);
  assert.equal(p.defaultChanged, false);
  assert.ok(p.vars.find((v) => v.name === 'channel').each, 'a variable that changes with each transmission says so');
  const id = say('Engine 2 en route', clock());
  store.db.prepare('UPDATE transmissions SET channel_hz = 460387500 WHERE id = ?').run(id);
  store.saveRadio({ mac: 'AA:BB', name: 'Kitchen UV-Pro', model: null });
  await findings.read(id);
  const system = calls.at(-1).body.messages[0].content;
  assert.match(system, /^You read radio on Holden PD \(460\.3875 MHz, police\), heard by Kitchen UV-Pro at \d{1,2}:\d\d [AP]M on \w+day, \w+ \d{1,2}, \d{4}\.$/);
  assert.match(findings.status().instructions, /\{channel\}/, 'the Findings tab shows it as written, braces and all');
  assert.equal(findings.exported({ hours: 1 }).prompts.findings.edited, true);

  assert.throws(() => findings.savePrompt('findings', 'On {chanel}.'), /\{chanel\} isn’t a variable this prompt has: it has \{date\}/);
  assert.throws(() => findings.savePrompt('day', 'On {channel}.'), /\{channel\} isn’t a variable/, 'one job’s variable isn’t another’s');
  assert.throws(() => findings.savePrompt('findings', '  '), /can’t be empty/);
  assert.throws(() => findings.savePrompt('nope', 'x'), /no such prompt/);
  assert.throws(() => findings.savePrompt('__proto__', 'x'), /no such prompt/);
  assert.throws(() => findings.savePrompt('findings', 'x'.repeat(30_001)), /up to 30,000 characters/);

  // AirScribe's default changed since it was edited
  store.setSetting('findings.promptBase.findings', 'an older default');
  assert.equal(findings.prompts().find((x) => x.name === 'findings').defaultChanged, true);
  const reset = findings.resetPrompt('findings').find((x) => x.name === 'findings');
  assert.equal(reset.edited, false);
  assert.equal(reset.text, PROMPTS.findings.text);
  assert.equal(findings.savePrompt('day', `  ${PROMPTS.day.text}\r\n`).find((x) => x.name === 'day').edited, false,
    'saving the default as it is leaves it the default');
});

test('a license read out is kept as a license, written as one, and a watch finds it', { skip: !sqlite }, async () => {
  assert.deepEqual(tidy({ licenses: ['s 590-864-13', 'S59086413', '12'] }).licenses, ['S59086413'], 'letters and digits, once; too short dropped');
  const { findings, say, clock } = await setUp({ answer: { summary: 'Dispatch gives the operator’s license.', licenses: ['S59086413', 'S11111111'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0 });
  findings.addWatch({ term: 's59086413' });
  const id = say('Operator is going to be Mass OLN Sierra 590-864-13.', clock());
  await findings.read(id);
  const [r] = findings.results({});
  assert.deepEqual(r.found.licenses, ['S59086413'], 'one not said is left out');
  assert.deepEqual(r.found.unheard, [{ field: 'licenses', value: 'S11111111' }]);
  assert.deepEqual(r.hits.map((h) => [h.term, h.field]), [['s59086413', 'licenses']]);
});

test('plates, licenses and names are kept track of, each once, with their calls', { skip: !sqlite }, async () => {
  const { nameLike } = await import('../src/findings.js');
  assert.deepEqual(['John Smith', 'Ray', 'Tavis del Livera', '89-year-old female', 'the caller', 'male in his 50s', 'Unit 12', 'jim']
    .map(nameLike), [true, true, true, false, false, false, false, false]);
  const { findings, say, tick, clock } = await setUp({
    answer: { summary: 'A stop.', plates: ['ABC123'], licenses: ['S59086413'], people: ['John Smith'] },
  });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0 });
  const said = 'Plate Alpha Bravo Charlie 1 2 3, operator John Smith, Mass OLN Sierra 590-864-13.';
  const first = say(said, clock(), 'PD F1 East');
  await findings.read(first);
  tick(60_000);
  const second = say(said, clock(), 'PD F2 West');
  await findings.read(second);
  findings.addWatch({ term: 'abc-123' });

  const plates = findings.records({ kind: 'plates' });
  assert.equal(plates.records.length, 1);
  const [p] = plates.records;
  assert.deepEqual([p.value, p.count, p.ids, p.watched], ['ABC123', 2, [second, first], true], 'newest call first');
  assert.deepEqual(p.channels.sort(), ['PD F1 East', 'PD F2 West']);
  assert.ok(p.last > p.first);
  assert.deepEqual(findings.records({ kind: 'licenses' }).records.map((r) => [r.value, r.watched]), [['S59086413', false]]);
  assert.deepEqual(findings.records({ kind: 'people' }).records.map((r) => r.value), ['John Smith']);
  assert.equal(findings.records({ kind: 'plates', q: 'xyz' }).records.length, 0);
  assert.equal(findings.records({ kind: 'plates', q: 'b-c 1' }).records.length, 1, 'looked for by letters and digits');
  assert.throws(() => findings.records({ kind: 'roads' }), /plates, licenses or people/);
});

test('a BOLO is listed, its plate watched for a day, and a later call with the plate found', { skip: !sqlite }, async () => {
  assert.equal(tidy({ bolo: '  white Ford F-150  ' }).bolo, 'white Ford F-150');
  assert.equal(tidy({}).bolo, '', 'none said');
  const answer = { summary: 'BOLO for a stolen F-150.', bolo: 'white Ford F-150, plate 4SSR33, stolen', plates: ['4SSR33'], vehicles: ['white Ford F-150'] };
  const { findings, calls, say, tick, clock } = await setUp({ answer });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0, webhook: 'https://hook.invalid/x' });
  const bolo = say('All units BOLO a white Ford F-150, Mass Reg 4, Sierra, Sierra, Romeo 33, stolen.', clock());
  await findings.read(bolo);
  assert.match(calls[0].body.messages[0].content, /- bolo: when the new transmission asks units to be on the lookout/);
  assert.ok(calls[0].body.format.required.includes('bolo'));
  const hook = () => calls.filter((c) => c.url.startsWith('https://hook.invalid')).map((c) => c.body);
  assert.deepEqual(hook().map((b) => [b.event, b.bolo, b.plates]), [['airscribe.findings.bolo', answer.bolo, ['4SSR33']]],
    'posted once, and its own call isn’t a match of its watch');
  const [w] = findings.watches();
  assert.deepEqual([w.term, w.bolo_id, w.expires_at], ['4SSR33', bolo, clock() + 24 * 3600_000]);
  await findings.read(bolo);
  assert.equal(hook().length, 1, 'read again: not posted again');
  assert.equal(findings.watches().length, 1, 'nor watched twice');

  // A car runs the plate an hour later, on another channel
  tick(3600_000);
  Object.assign(answer, { summary: 'Car 12 runs 4SSR33.', bolo: '', vehicles: [] });
  const seen = say('Car 12 running Mass Reg 4, Sierra, Sierra, Romeo 33.', clock(), 'PD F2 West');
  await findings.read(seen);
  assert.deepEqual(hook().map((b) => [b.event, b.term, b.note]), [['airscribe.findings.bolo', undefined, undefined],
    ['airscribe.findings.watch', '4SSR33', 'BOLO: white Ford F-150, plate 4SSR33, stolen']]);
  const { bolos } = findings.bolos();
  assert.deepEqual(bolos.map((b) => [b.id, b.bolo, b.plates, b.later, b.watches.map((x) => x.term)]),
    [[bolo, 'white Ford F-150, plate 4SSR33, stolen', ['4SSR33'], [seen], ['4SSR33']]]);
  assert.equal(findings.bolos({ q: 'F-150' }).bolos.length, 1);
  assert.equal(findings.bolos({ q: '4ssr' }).bolos.length, 1, 'by some of its plate');
  assert.equal(findings.bolos({ q: 'Honda' }).bolos.length, 0);

  // Watched for good when an admin asks; otherwise gone after a day
  tick(24 * 3600_000);
  assert.equal(findings.watches().length, 0, 'ended');
  findings.sweep();
  assert.equal(findings.db.prepare('SELECT count(*) AS n FROM finding_watches').get().n, 0, 'swept');
  assert.equal(findings.results({ hits: true }).length, 1, 'the match stays with its finding');
});

test('an admin watching a BOLO’s plate keeps it watched for good', { skip: !sqlite }, async () => {
  const answer = { summary: 'BOLO.', bolo: 'grey Audi, plate 4SSR33', plates: ['4SSR33'] };
  const { findings, say, tick, clock } = await setUp({ answer });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', waitMinutes: 0 });
  await findings.read(say('BOLO grey Audi, Mass Reg 4, Sierra, Sierra, Romeo 33.', clock()));
  findings.addWatch({ term: '4SSR33' });
  assert.deepEqual(findings.watches().map((w) => [w.term, w.expires_at]), [['4SSR33', null]]);
  tick(48 * 3600_000);
  findings.sweep();
  assert.equal(findings.watches().length, 1);
});

test('with the model down, the error is kept and watches still see the transcript', { skip: !sqlite }, async () => {
  const { findings, say, clock, tick } = await setUp({ fail: true });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434', keepDays: 2 });
  findings.addWatch({ term: 'Main Street' });
  const id = say('engine 2 to main st for smoke showing', clock());
  // Too little said to be worth asking about
  const beep = say('(beeping)', clock());
  assert.equal(findings.backfill(1).queued, 2);
  await findings.drain();
  const row = findings.db.prepare('SELECT status, error FROM findings WHERE transmission_id = ?').get(id);
  assert.equal(row.status, 'error');
  assert.match(row.error, /can’t reach http:\/\/llm\.invalid:11434: ECONNREFUSED/);
  assert.equal(findings.db.prepare('SELECT count(*) AS n FROM findings WHERE transmission_id = ?').get(beep).n, 0);
  assert.deepEqual(findings.db.prepare('SELECT term, field FROM finding_hits').all().map((h) => ({ ...h })),
    [{ term: 'Main Street', field: 'transcript' }]);
  assert.match(findings.settings().lastError.error, /ECONNREFUSED/);
  // Past keepDays they go
  tick(3 * 86_400_000);
  findings.sweep();
  assert.equal(findings.settings().counts.findings, 0);
  assert.equal(findings.settings().counts.hits, 0);
  assert.equal(findings.watches().length, 1, 'the watch list stays');
});

test('an OpenAI-style server is asked the OpenAI way', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  const seen = [];
  const fetch = async (url, opts) => {
    seen.push({ url, body: JSON.parse(opts.body) });
    return Response.json({ choices: [{ message: { content: '{"summary":"ok","plates":["xyz 9"]}' } }] });
  };
  const findings = new Findings({ store: new Store(':memory:', 'base'), fetch });
  findings.save({ api: 'openai', url: 'http://server.invalid', model: 'gpt-x' });
  const t = await findings.test('plate x ray yankee zulu nine');
  assert.equal(seen[0].url, 'http://server.invalid/v1/chat/completions');
  assert.equal(seen[0].body.response_format.type, 'json_schema');
  assert.deepEqual([t.model, t.found.summary, t.found.plates], ['gpt-x', 'ok', ['XYZ9']]);
  assert.equal(seen[0].body.reasoning_effort, undefined);
  findings.save({ model: 'gpt-oss:20b' });
  await findings.test();
  assert.equal(seen[1].body.reasoning_effort, 'low', 'gpt-oss always thinks: as little as it can');
  findings.save({ api: 'ollama' });
  await findings.test().catch(() => {});
  assert.equal(seen[2].body.think, 'low', 'Ollama’s way of saying it');
  assert.equal(seen[1].body.max_tokens, 2048, 'an answer is only so long');
  assert.equal(seen[2].body.options.num_predict, 2048);
  // A model going round in circles is given twice the room once, then stopped there, and said to be
  const most = [];
  const looping = new Findings({ store: new Store(':memory:', 'base'), fetch: async (url, o) => {
    most.push(JSON.parse(o.body).options.num_predict);
    return Response.json({ message: { content: '{"summary":"x x x' }, done_reason: 'length' });
  } });
  looping.save({ api: 'ollama', url: 'http://server.invalid', model: 'm' });
  await assert.rejects(looping.test(), /wrote 4096 tokens without finishing/);
  assert.deepEqual(most, [2048, 4096]);
  let tries = 0;
  const second = new Findings({ store: new Store(':memory:', 'base'), fetch: async () => (++tries === 1
    ? Response.json({ message: { content: '{"summary":"x' }, done_reason: 'length' })
    : Response.json({ message: { content: '{"summary":"finished"}' }, done_reason: 'stop' })) });
  second.save({ api: 'ollama', url: 'http://server.invalid', model: 'm' });
  assert.equal((await second.test()).found.summary, 'finished', 'the second try answered');
  const silent = new Findings({ store: new Store(':memory:', 'base'),
    fetch: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); } });
  silent.save({ api: 'ollama', url: 'http://server.invalid', model: 'm' });
  await assert.rejects(silent.test(), /server.invalid didn’t answer within 2 minutes/);
  // The wait is a setting: the fetch is given it as its signal's timeout
  let signal = null;
  const patient = new Findings({ store: new Store(':memory:', 'base'),
    fetch: async (url, opts) => { signal = opts.signal; throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); } });
  patient.save({ api: 'ollama', url: 'http://server.invalid', model: 'm', timeoutSeconds: 450, contextTokens: 65536 });
  await assert.rejects(patient.test(), /didn’t answer within 450 seconds/);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(patient.settings().contextTokens, 65536);
  assert.throws(() => patient.save({ timeoutSeconds: 5 }), /30 to 1800 seconds/);
  assert.throws(() => patient.save({ contextTokens: 1000 }), /4096 to 262144 tokens/);
  assert.throws(() => findings.save({ api: 'other' }), /ollama or openai/);
  assert.throws(() => findings.save({ url: 'ftp://x' }), /http:\/\/ or https:\/\//);
});

test('a backup server answers when the main one can’t, and goes first for a while after', { skip: !sqlite }, async () => {
  const { Store } = await import('../src/store.js');
  const { Findings } = await import('../src/findings.js');
  let clock = 1_800_000_000_000;
  const asked = [];
  let mainUp = false;
  let mainStatus = 200;
  const fetch = async (url, opts) => {
    asked.push(url);
    if (url.startsWith('http://main.invalid')) {
      if (!mainUp) throw Object.assign(new TypeError('fetch failed'), { cause: new Error('EHOSTUNREACH') });
      if (mainStatus !== 200) return Response.json({ error: 'model failed to load' }, { status: mainStatus });
    }
    return Response.json({ message: { content: '{"summary":"ok"}' }, prompt_eval_count: 10, eval_count: 2 });
  };
  const findings = new Findings({ store: new Store(':memory:', 'base'), fetch, now: () => clock });
  findings.save({ api: 'ollama', url: 'http://main.invalid:11435', backupUrl: 'http://backup.invalid:11435/', model: 'fast' });
  assert.equal(findings.settings().backupUrl, 'http://backup.invalid:11435', 'kept without its trailing slash');

  // Main down: the backup answers, and the answer says so
  const t = await findings.test();
  assert.deepEqual(asked, ['http://main.invalid:11435/api/chat', 'http://backup.invalid:11435/api/chat']);
  assert.equal(t.found.summary, 'ok');
  const { usage } = await findings.ask('x');
  assert.equal(usage.backup, true);
  // Within two minutes the backup goes first: no waiting on the main server each time
  assert.equal(asked.at(-1), 'http://backup.invalid:11435/api/chat');
  assert.equal(asked.length, 3);

  // Two minutes on, the main server is tried first again, and once it answers it stays first
  clock += 2 * 60 * 1000 + 1;
  mainUp = true;
  const back = await findings.ask('x');
  assert.equal(asked.at(-1), 'http://main.invalid:11435/api/chat');
  assert.equal(back.usage.backup, undefined);

  // A 5xx from the main server goes to the backup too; a 4xx is the request's fault, and isn't retried
  mainStatus = 500;
  clock += 3 * 60 * 1000;
  await findings.ask('x');
  assert.deepEqual(asked.slice(-2), ['http://main.invalid:11435/api/chat', 'http://backup.invalid:11435/api/chat']);
  clock += 3 * 60 * 1000;
  mainStatus = 400;
  const before = asked.length;
  await assert.rejects(findings.ask('x'), /main.invalid:11435 answered 400: model failed to load/);
  assert.equal(asked.length, before + 1, 'not sent to the backup');

  // Both down: the error names both
  mainUp = false;
  const down = new Findings({ store: new Store(':memory:', 'base'), now: () => clock,
    fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') }); } });
  down.save({ api: 'ollama', url: 'http://main.invalid', backupUrl: 'http://backup.invalid', model: 'fast' });
  await assert.rejects(down.test(), /can’t reach http:\/\/main.invalid: ECONNREFUSED; can’t reach http:\/\/backup.invalid: ECONNREFUSED/);
  assert.throws(() => down.save({ backupUrl: 'ftp://x' }), /the backup address is an http/);
  // Left empty: no backup
  down.save({ backupUrl: '' });
  assert.equal(down.settings().backupUrl, '');
});

test('local terms: known ones and guesses go with a transmission that says them; codes are collected and worked out', { skip: !sqlite }, async () => {
  const { store, findings, calls, say, clock } = await setUp({ answer: { summary: 'Car 3 is code 4', terms: ['Q5', 'Rumpus'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const g = findings.glossary;
  g.add({ term: 'Code 4', meaning: 'all is well', channels: 'Holden*' });
  g.add({ term: 'Signal 23', meaning: 'no fire showing', channels: 'Fire*' });
  const user = () => calls.at(-1).body.messages[1].content;

  await findings.read(say('car three code four, cue five statements', clock()));
  assert.match(user(), /Local terms said in it:\n- Code 4: all is well/, 'said as words, it matches');
  assert.doesNotMatch(user(), /Signal 23/, 'not said, and another channel’s');
  assert.doesNotMatch(user(), /Possibly/);
  assert.match(calls.at(-1).body.messages[0].content, /A number is a code only where it's said\s+as one/);

  // Collected: the code said, and the term the model didn't know that was said; not one it made up
  const listed = () => Object.fromEntries(g.list().map((e) => [e.term, e]));
  assert.equal(listed()['Code 4'].uses, 1, 'a known term is counted too');
  assert.equal(listed().Q5.status, 'candidate');
  assert.equal(listed().Rumpus, undefined, 'not said in it');

  // Said often enough: the model works it out from where it was said, as a guess
  for (let i = 0; i < 2; i++) await findings.read(say(`unit ${i + 4}, he's making Q5 statements again`, clock() + i + 1));
  assert.equal(listed().Q5.uses, 3);
  const before = calls.length;
  store.setSetting('findings.model', 'qwen3:8b');
  const answers = { Q5: { meaning: 'suicidal statements', confidence: 'medium' } };
  findings.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    const term = body.messages[1].content.match(/^Term: (.+)$/m)?.[1];
    return Response.json({ message: { content: JSON.stringify(answers[term] ?? { meaning: '', confidence: 'low' }) } });
  };
  const learned = await findings.learn();
  assert.deepEqual(learned, { asked: 1, guessed: 1 });
  assert.match(calls[before].body.messages[1].content, /Term: Q5\n\nSaid in:\n- \[Holden PD\] unit 5, he's making Q5 statements again/);
  assert.equal(calls[before].body.format.required.join(), 'meaning,confidence', 'its own schema');
  assert.deepEqual([listed().Q5.status, listed().Q5.meaning, listed().Q5.confidence], ['guess', 'suicidal statements', 'medium']);
  assert.deepEqual(await findings.learn(), { asked: 0, guessed: 0 }, 'not asked again until said more');

  // A guess goes with the next transmission that says it, marked as one; rejected, it doesn't
  findings.fetch = async (url, opts) => (calls.push({ url, body: JSON.parse(opts.body) }), Response.json({ message: { content: '{"summary":"x"}' } }));
  await findings.read(say('Q 5 statements at the house', clock() + 10));
  assert.match(user(), /Possibly \(worked out from earlier traffic, not confirmed\):\n- Q5: suicidal statements/);
  g.update(listed().Q5.id, { status: 'rejected' });
  await findings.read(say('more Q5 statements', clock() + 11));
  assert.doesNotMatch(user(), /Q5: suicidal/);
  assert.ok(findings.exported({ hours: 1 }).terms.some((t) => t.term === 'Code 4'), 'the export has them');
});

test('a person’s note on a finding goes to the model with it, and when it’s read again', { skip: !sqlite }, async () => {
  const { findings, calls, say, clock, tick } = await setUp({ answer: { summary: 'Car 12 stops a great Honda Civic', vehicles: ['great Honda Civic'] } });
  findings.save({ enabled: true, url: 'http://llm.invalid:11434' });
  const first = say('car twelve stopping a great honda civic on main', clock());
  await findings.read(first);
  assert.throws(() => findings.setNote(9999, 'x'), /no such finding/);
  assert.deepEqual(findings.setNote(first, '  the car is grey, not great  ', 'alice').note, 'the car is grey, not great');
  assert.equal(findings.results({})[0].note.by, 'alice');

  tick(60_000);
  await findings.read(say('car twelve the great honda is clear', clock()));
  const user = calls.at(-1).body.messages[1].content;
  assert.match(user, /- finding \d+ .*vehicles: great Honda Civic; a person's note on it: the car is grey, not great/);
  assert.match(calls.at(-1).body.messages[0].content, /A person's note on an earlier finding/);

  // Read again: its own note goes with it
  await findings.read(first);
  assert.match(calls.at(-1).body.messages[1].content, /A person's note on this transmission, from reading it before: the car is grey, not great/);
  assert.equal(findings.setNote(first, '').note, null, 'empty takes it off');
  assert.equal(findings.results({}).find((r) => r.id === first).note, null);
});

test('signed-in users read Findings, only an admin changes it, the public neither', { skip: !sqlite }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/store.js');
  const { Accounts } = await import('../src/accounts.js');
  const { Findings } = await import('../src/findings.js');
  const { createApp } = await import('../src/api.js');
  const store = new Store(':memory:', 'base');
  const accounts = new Accounts(new DatabaseSync(':memory:'));
  accounts.create({ username: 'alice', password: 'correct horse', role: 'admin' });
  accounts.create({ username: 'bob', password: 'battery staple', role: 'viewer' });
  const manager = Object.assign(new EventEmitter(), { radios: () => [] });
  const { Roads } = await import('../src/roads.js');
  const findings = new Findings({ store, manager, roads: new Roads({ store }) });
  const app = createApp({ manager, store, sidecar: {}, config: { host: '127.0.0.1', twoStep: { required: false }, auth: {} }, dataDir: '.', accounts, findings });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const as = async (username, password) => {
    const res = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return (method, path, body) => fetch(`${base}${path}`, {
      method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json', cookie },
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  };
  try {
    for (const path of ['/admin/findings', '/findings', '/findings/results', '/findings/watches', '/findings/map']) {
      assert.equal((await fetch(`${base}${path}`)).status, 401, `${path}: not without signing in`);
    }
    const bob = await as('bob', 'battery staple');
    const seen = await bob('GET', '/findings');
    assert.equal(seen.status, 200, 'a viewer reads it');
    assert.ok(!('url' in seen.body) && !('lastError' in seen.body), 'but not where it sends');
    assert.match(seen.body.instructions, /radio traffic/);
    assert.equal((await bob('GET', '/findings/results')).status, 200);
    assert.equal((await bob('GET', '/findings/watches')).status, 200);
    assert.equal((await bob('GET', '/findings/map')).status, 200, 'and the roads it mentioned');
    assert.equal((await bob('GET', '/admin/findings')).status, 403, 'not its settings');
    assert.equal((await bob('POST', '/admin/findings/watches', { term: 'x' })).status, 403, 'nor the watch list');
    assert.equal((await bob('DELETE', '/admin/findings/roads')).status, 403);
    assert.equal((await bob('GET', '/admin/findings/export')).status, 403, 'nor the export, which holds what was sent');
    assert.equal((await bob('GET', '/admin/findings/terms')).status, 403, 'nor the local terms');
    assert.equal((await bob('PUT', '/admin/findings/1/note', { note: 'x' })).status, 403, 'nor notes');
    assert.equal((await bob('GET', '/admin/findings/prompts')).status, 403, 'nor the prompts');
    assert.equal((await bob('GET', '/admin/findings/records?kind=people')).status, 403, 'nor the plates, licenses and names');
    assert.equal((await bob('PUT', '/admin/findings/prompts/day', { text: 'x' })).status, 403);
    assert.equal((await bob('DELETE', '/admin/findings/prompts/day')).status, 403);
    assert.equal((await bob('GET', '/findings/digest')).status, 200, 'a viewer reads the day so far');
    assert.equal((await bob('POST', '/admin/findings/digest/run')).status, 403, 'but doesn’t run it');
    assert.equal((await bob('POST', '/admin/findings/terms', { term: 'Code 4', meaning: 'ok' })).status, 403);
    const alice = await as('alice', 'correct horse');
    const s = await alice('PUT', '/admin/findings', { url: 'http://llm.invalid:11434', model: 'qwen3:8b', apiKey: 'secret' });
    assert.equal(s.status, 200);
    assert.equal(s.body.apiKey, true);
    assert.ok(!JSON.stringify(s.body).includes('secret'), 'the key never comes back');
    const w = await alice('POST', '/admin/findings/watches', { term: 'Elm St' });
    assert.equal(w.body.term, 'Elm St');
    assert.equal((await alice('GET', '/admin/findings/watches')).body.length, 1);
    assert.equal((await alice('DELETE', `/admin/findings/watches/${w.body.id}`)).status, 200);
    assert.equal((await alice('DELETE', `/admin/findings/watches/${w.body.id}`)).status, 404);
    assert.equal((await alice('POST', '/admin/findings/backfill', { hours: 1 })).status, 400, 'not while it’s off');
    const ex = await alice('GET', '/admin/findings/export?hours=2');
    assert.equal(ex.status, 200);
    assert.match(ex.body.instructions, /radio traffic/);
    assert.equal(ex.body.settings.apiKey, undefined, 'never the key');
    assert.equal((await alice('GET', '/admin/findings/export?hours=9999')).status, 400);
    assert.deepEqual((await alice('GET', '/admin/findings/records?kind=people')).body, { kind: 'people', records: [], more: false });
    assert.equal((await alice('GET', '/admin/findings/records?kind=roads')).status, 400);
    const day = await alice('PUT', '/admin/findings/prompts/day', { text: 'Sum up {date}.' });
    assert.equal(day.body.find((p) => p.name === 'day').text, 'Sum up {date}.');
    assert.equal((await alice('PUT', '/admin/findings/prompts/day', { text: 'On {channel}.' })).status, 400);
    assert.equal((await alice('PUT', '/admin/findings/prompts/nope', { text: 'x' })).status, 404);
    assert.equal((await alice('DELETE', '/admin/findings/prompts/day')).body.find((p) => p.name === 'day').edited, false);

    // Local terms: added, changed, imported, exported
    const term = await alice('POST', '/admin/findings/terms', { term: 'Code 4', meaning: 'all is well', channels: 'PD F*' });
    assert.equal(term.body.status, 'known');
    assert.equal((await alice('POST', '/admin/findings/terms', { term: 'Code 5' })).status, 400, 'a meaning is needed');
    const changed = await alice('PUT', `/admin/findings/terms/${term.body.id}`, { meaning: 'no more help needed' });
    assert.equal(changed.body.meaning, 'no more help needed');
    const imported = await alice('POST', '/admin/findings/terms/import', { text: 'Q5 = suicidal statements\nnot a line' });
    assert.deepEqual(imported.body, { added: 1, skipped: 1 });
    const listed = (await alice('GET', '/admin/findings/terms')).body;
    assert.deepEqual(listed.terms.map((t) => t.term), ['Code 4', 'Q5']);
    assert.equal(listed.counts.known, 2);
    const adminCookie = (await fetch(`${base}/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'correct horse' }),
    })).headers.get('set-cookie').split(';')[0];
    const text = await fetch(`${base}/admin/findings/terms/export`, { headers: { cookie: adminCookie } }).then((r) => r.text());
    assert.equal(text, 'Code 4 = no more help needed | PD F*\nQ5 = suicidal statements\n');
    assert.equal((await alice('DELETE', `/admin/findings/terms/${term.body.id}`)).body.removed, true);

    // Roads: a file as the body, read as it arrives
    const cookie = (await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'correct horse' }) })).headers.get('set-cookie').split(';')[0];
    const feature = { type: 'Feature', properties: { highway: 'residential', name: 'Elm Street' }, geometry: { type: 'LineString', coordinates: [[-71.86, 42.35], [-71.85, 42.351]] } };
    const up = await fetch(`${base}/admin/findings/roads?name=town.geojsonseq`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', cookie }, body: `${JSON.stringify(feature)}\n` });
    assert.equal(up.status, 200);
    assert.equal((await up.json()).ways, 1);
    assert.equal((await alice('GET', '/admin/findings/roads')).body.source.name, 'town.geojsonseq');
    assert.equal((await alice('GET', '/admin/findings/map?hours=24')).body.ways, 1);
    assert.equal((await alice('PUT', '/admin/findings/roads', { not: 'a file' })).status, 415);
    assert.equal((await alice('DELETE', '/admin/findings/roads')).body.ways, 0);
  } finally {
    server.close();
  }
});

test('Admin → Findings counts them from an index, not by reading every finding', { skip: !sqlite }, async () => {
  const { store, findings } = await setUp();
  const plan = (sql) => store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
  assert.match(plan("SELECT count(*) AS n FROM findings WHERE status != 'copy'"), /COVERING INDEX findings_status/);
  assert.match(plan('SELECT count(*) AS n FROM finding_hits'), /COVERING INDEX/);
  assert.deepEqual(findings.settings().counts, { findings: 0, hits: 0 });
});
