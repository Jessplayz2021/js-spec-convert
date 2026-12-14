// War Thunder replay reader (public/convert/wrpl.js) and its converters (public/convert/games.js).
// Every fixture is synthetic, built here with made-up names and numbers. The optional real-file
// check runs only when CONVERT_REAL_REPLAYS points at a folder, reads it without changing
// anything, and prints nothing from the files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConvertError, checkConverter, convert, decodeText, makeInput, detectKind } from '../public/convert/core.js';
import {
  PARSER_VERSION, HEADER_SIZE, WRPL_MAGIC, PLAYER_STAT_KEYS, ReplayError, readBlk, blkToObject,
  parseReplay, parseReplayHeader, parseReplayIndex, replayToRows, playersToRows, indexToRows, toCsv,
} from '../public/convert/wrpl.js';
import { converters } from '../public/convert/games.js';

// ---------------------------------------------------------------------------------------------
// Fixture writers

const te = new TextEncoder();

function uleb(n) {
  const out = [];
  do {
    let x = n % 128;
    n = Math.floor(n / 128);
    if (n) x |= 0x80;
    out.push(x);
  } while (n);
  return out;
}

const s = (v) => ['s', v];
const i = (v) => ['i', v];
const f = (v) => ['f', v];
const b = (v) => ['b', v];

/**
 * A node { params: [[name, [kind, value]]], blocks: [[name, node]] } -> FAT BLK bytes.
 * kind: s string, i int, f float, b bool, n string by name index, x [typeCode, rawU32].
 */
function writeBlk(root) {
  const names = [];
  const nameId = (n) => {
    let k = names.indexOf(n);
    if (k < 0) k = names.push(n) - 1;
    return k;
  };
  const order = [{ name: null, node: root }];
  for (let k = 0; k < order.length; k++) for (const [name, node] of order[k].node.blocks ?? []) order.push({ name, node });
  const data = [];
  const params = [];
  for (const { node } of order) {
    for (const [name, [kind, v]] of node.params ?? []) {
      const id = nameId(name);
      let type;
      let raw;
      if (kind === 's') { type = 1; raw = data.length; data.push(...te.encode(v), 0); }
      else if (kind === 'n') { type = 1; raw = (nameId(v) | 0x80000000) >>> 0; }
      else if (kind === 'i') { type = 2; raw = v >>> 0; }
      else if (kind === 'f') { type = 3; const dv = new DataView(new ArrayBuffer(4)); dv.setFloat32(0, v, true); raw = dv.getUint32(0, true); }
      else if (kind === 'b') { type = 9; raw = v ? 1 : 0; }
      else { [type, raw] = v; }
      params.push((id | (type << 24)) >>> 0, raw >>> 0);
    }
  }
  const blockBytes = [];
  let next = 1;
  for (const { name, node } of order) {
    const nb = node.blocks?.length ?? 0;
    blockBytes.push(...uleb(name === null ? 0 : nameId(name) + 1), ...uleb(node.params?.length ?? 0), ...uleb(nb));
    if (nb) { blockBytes.push(...uleb(next)); next += nb; }
  }
  const nameBytes = names.flatMap((n) => [...te.encode(n), 0]);
  const paramBytes = new Uint8Array(params.length * 4);
  const dv = new DataView(paramBytes.buffer);
  params.forEach((v, k) => dv.setUint32(k * 4, v, true));
  return Uint8Array.from([1, ...uleb(names.length), ...uleb(nameBytes.length), ...nameBytes, ...uleb(order.length), ...uleb(params.length / 2), ...uleb(data.length), ...data, ...paramBytes, ...blockBytes]);
}

/** One zstd frame holding `payload` as a raw block (valid framing; never decompressed by the reader). */
function zstdFrame(payload) {
  const n = payload.length;
  const h = (n << 3) | 1; // raw block, last
  return Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x50, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff, ...payload]);
}

const AUTHOR_ID = '10000001';
const START = Date.UTC(2026, 11, 1, 18, 30, 0) / 1000;

function settingsNode() {
  return {
    params: [
      ['level', s('levels/test_valley.bin')], ['type', s('domination')], ['locName', s('missions/_Dom;test_valley/name')],
      ['scoreLimit', i(12000)], ['timeLimit', i(25)], ['deathPenaltyMul', f(1)], ['postfix', s('_Dom')],
      ['battleAreaColorPreset', ['n', 'battleArea']], ['remapTeams', b(true)],
    ],
    blocks: [
      ['mission', { params: [['difficulty', s('realistic')], ['scoreLimit', i(16000)]] }],
      ['mission', { params: [['difficulty', s('hardcore')], ['scoreLimit', i(18000)]] }],
    ],
  };
}

const PLAYERS = [
  { id: AUTHOR_ID, name: 'TestPilot', clan: 'TST', team: 1, squad: 1001, kills: [2, 3], deaths: 2, score: 1500, country: 'country_testland', crafts: ['test_tank_a', 'test_tank_b'] },
  { id: '10000002', name: 'Sample-Driver', clan: '', team: 2, squad: 2001, kills: [0, 1], deaths: 3, score: 700, country: 'country_otherland', crafts: ['test_tank_c'] },
  { id: '10000003', name: '=Formula', clan: 'A,B', team: 2, squad: 2002, kills: [1, 0], deaths: 1, score: 400, country: null, crafts: null },
];

function resultsNode({ withAuthor = true, infoFor = [AUTHOR_ID, '10000002'] } = {}) {
  const player = (p) => ['player', {
    params: [
      ['name', s(p.name)], ['clanTag', s(p.clan)],
      ...PLAYER_STAT_KEYS.map((k) => [k, i(k === 'kills' ? p.kills[0] : k === 'groundKills' ? p.kills[1] : k === 'deaths' ? p.deaths : k === 'score' ? p.score : 0)]),
      ['userId', s(p.id)], ['squadId', i(p.squad)], ['autoSquad', b(false)], ['team', i(p.team)],
    ],
  }];
  const info = (p) => [`__int_${p.id}`, {
    params: [['name', s(p.name)], ['team', i(p.team)], ['clanTag', s(p.clan)], ['id', i(Number(p.id))], ['country', s(p.country)], ['platform', s('win64')], ['rank', i(30)], ['mrank', i(31)], ['tier', i(7)], ['squad', i(p.squad)]],
    blocks: [
      ['crafts', { params: p.crafts.map((c, k) => [String(k), s(c)]) }],
      ['crafts_info', { params: [['__array', b(true)]], blocks: p.crafts.map((c, k) => [`array${k}`, { params: [['slot', i(k)], ['name', s(c)], ['type', s('tank')], ['rank', i(7)]] }]) }],
    ],
  }];
  return {
    params: [['status', s('success')], ['timePlayed', f(600.5)], ['authorUserId', s(withAuthor ? AUTHOR_ID : '99999999')], ['author', s('TestPilot')]],
    blocks: [
      ['matchingInfo', {}],
      ...PLAYERS.map(player),
      ['uiScriptsData', { blocks: [['playersInfo', { blocks: PLAYERS.filter((p) => infoFor.includes(p.id)).map(info) }]] }],
    ],
  };
}

function putText(out, at, size, text) {
  const t = te.encode(text);
  assert.ok(t.length < size);
  out.set(t, at);
}

/** A complete fake replay. -> Uint8Array */
function makeReplay({ settings = writeBlk(settingsNode()), results = writeBlk(resultsNode()), stream = zstdFrame(Uint8Array.from({ length: 40 }, (_, k) => k)), version = 101000 } = {}) {
  const head = new Uint8Array(HEADER_SIZE);
  const dv = new DataView(head.buffer);
  head.set([0xe5, 0xac, 0x00, 0x10], 0);
  dv.setUint32(4, version, true);
  putText(head, 0x008, 128, 'levels/test_valley.bin');
  putText(head, 0x088, 260, 'gamedata/missions/cta/tanks/test_valley/test_valley_dom.blk');
  putText(head, 0x18c, 128, 'test_valley_Dom');
  putText(head, 0x20c, 128, 'noon');
  putText(head, 0x28c, 32, 'cloudy');
  putText(head, 0x30c, 128, 'missions/_Dom;test_valley/name');
  putText(head, 0x3c8, 128, 'air_ground_Dom');
  dv.setUint32(0x2ac, HEADER_SIZE + settings.length + stream.length, true);
  dv.setUint32(0x2ec, settings.length, true);
  dv.setUint32(0x38c, START, true);
  dv.setUint32(0x390, 25, true);
  dv.setUint32(0x394, 16000, true);
  dv.setUint32(0x2dc, 0x11223344, true);
  const out = new Uint8Array(HEADER_SIZE + settings.length + stream.length + results.length);
  out.set(head, 0);
  out.set(settings, HEADER_SIZE);
  out.set(stream, HEADER_SIZE + settings.length);
  out.set(results, HEADER_SIZE + settings.length + stream.length);
  return out;
}

function makeIndex(entries) {
  return writeBlk({
    blocks: entries.map((e) => ['file', { params: [['fileName', s(e.fileName)], ['fileSize', i(e.fileSize)], ['ver', i(101000)], ['startTime', i(e.startTime)], ['dt_year', i(2026)], ['dt_month', i(12)], ['dt_day', i(1)], ['dt_hour', i(18)], ['dt_min', i(30)], ['dt_sec', i(0)]] }]),
  });
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ReplayError, `expected ReplayError, got ${err?.name}: ${err?.message}`);
    if (code) assert.equal(err.code, code);
    assert.ok(err.message.length > 10 && err.message.length < 200);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// Reading

test('a synthetic replay reads back: header, settings, results, players', async () => {
  const bytes = makeReplay();
  const r = await parseReplay(bytes);
  assert.equal(r.parserVersion, PARSER_VERSION);
  assert.equal(PARSER_VERSION, '0.1.1');
  assert.deepEqual(r.format, { magic: WRPL_MAGIC, version: 101000 });
  assert.equal(r.meta.level, 'levels/test_valley.bin');
  assert.equal(r.meta.missionFile, 'gamedata/missions/cta/tanks/test_valley/test_valley_dom.blk');
  assert.equal(r.meta.missionName, 'test_valley_Dom');
  assert.equal(r.meta.environment, 'noon');
  assert.equal(r.meta.weather, 'cloudy');
  assert.equal(r.meta.locName, 'missions/_Dom;test_valley/name');
  assert.equal(r.meta.battleClass, 'air_ground_Dom');
  assert.equal(r.meta.startTime, START);
  assert.equal(r.meta.startTimeIso, '2026-12-01T18:30:00.000Z');
  assert.equal(r.meta.timeLimit, 25);
  assert.equal(r.meta.scoreLimit, 16000);
  assert.equal(r.meta.authorUserId, AUTHOR_ID);
  assert.equal(r.meta.author, 'TestPilot');
  assert.equal(r.meta.status, 'success');
  assert.equal(r.meta.timePlayed, 600.5);
  assert.equal(r.meta.playerCount, 3);

  assert.equal(r.settings.level, 'levels/test_valley.bin');
  assert.equal(r.settings.battleAreaColorPreset, 'battleArea', 'a top-bit string reads from the name list');
  assert.equal(r.settings.deathPenaltyMul, 1);
  assert.equal(r.settings.remapTeams, true);
  assert.deepEqual(r.settings.mission.map((m) => m.difficulty), ['realistic', 'hardcore']);

  const me = r.players.find((p) => p.isAuthor);
  assert.equal(r.players.filter((p) => p.isAuthor).length, 1);
  assert.equal(me.name, 'TestPilot');
  assert.equal(me.team, 1);
  assert.equal(me.squadId, 1001);
  assert.equal(me.stats.kills, 2);
  assert.equal(me.stats.groundKills, 3);
  assert.equal(me.stats.deaths, 2);
  assert.equal(me.stats.score, 1500);
  assert.deepEqual(Object.keys(me.stats), PLAYER_STAT_KEYS);
  assert.equal(me.info.country, 'country_testland');
  assert.deepEqual(me.crafts.map((c) => c.name), ['test_tank_a', 'test_tank_b']);
  const noInfo = r.players.find((p) => p.userId === '10000003');
  assert.equal(noInfo.info, null);
  assert.equal(noInfo.crafts, null);

  assert.equal(r.layout.header.size, HEADER_SIZE);
  assert.equal(r.layout.stream.codec, 'zstd');
  assert.equal(r.layout.stream.frames, 1);
  assert.equal(r.layout.stream.decoded, false);
  assert.equal(r.layout.results.offset + r.layout.results.size, bytes.length);
  assert.equal(r.blocks.results.blocks.filter((n) => n.name === 'player').length, 3);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.unknown.filter((u) => u.part === 'header').length, 13);
  assert.equal(r.unknown.filter((u) => u.part === 'events').length, 1);
  assert.equal(r.unknown.find((u) => u.offset === 0x2dc).hex, '4433221100000000');
});

test('the header-only reader needs just the first part of the file', async () => {
  const bytes = makeReplay();
  const settingsEnd = HEADER_SIZE + new DataView(bytes.buffer).getUint32(0x2ec, true);
  const h = await parseReplayHeader(bytes.subarray(0, settingsEnd));
  assert.equal(h.meta.missionName, 'test_valley_Dom');
  assert.equal(h.settings.scoreLimit, 12000);
  assert.equal(h.layout.streamOffset, settingsEnd);
  assert.equal(h.players, undefined);
  // An ArrayBuffer works too.
  const again = await parseReplay(bytes.slice().buffer);
  assert.equal(again.meta.author, 'TestPilot');
});

test('values of an unknown type are kept raw and reported, not guessed', async () => {
  const settings = writeBlk({ params: [['level', s('levels/x.bin')], ['mystery', ['x', [0x0c, 0xdeadbeef]]]] });
  const r = await parseReplay(makeReplay({ settings }));
  const p = r.blocks.settings.params.find((q) => q.name === 'mystery');
  assert.deepEqual(p, { name: 'mystery', type: 'unknown', value: null, code: 12, raw: 'deadbeef' });
  assert.deepEqual(r.settings.mystery, { unknownType: 12, raw: 'deadbeef' });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /settings/);
});

test('a missing author and a missing playersInfo are handled', async () => {
  const r = await parseReplay(makeReplay({ results: writeBlk(resultsNode({ withAuthor: false, infoFor: [] })) }));
  assert.equal(r.players.some((p) => p.isAuthor), false);
  assert.ok(r.warnings.some((w) => /isn't in its player list/.test(w)));
  assert.ok(r.players.every((p) => p.info === null));
  const row = replayToRows(r).rows[0];
  assert.equal(row.author_kills, null);
});

test('an odd event stream is skipped with a warning, not a failure', async () => {
  const r = await parseReplay(makeReplay({ stream: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) }));
  assert.ok(r.warnings.some((w) => /event stream/.test(w)));
  assert.equal(r.meta.author, 'TestPilot');
});

test('blkToObject turns repeats into arrays and keeps single names single', () => {
  const { root } = readBlk(writeBlk({ params: [['a', i(1)], ['b', i(2)], ['a', i(3)], ['a', i(4)]], blocks: [['c', { params: [['d', b(false)]] }]] }));
  assert.deepEqual(blkToObject(root), { a: [1, 3, 4], b: 2, c: { d: false } });
});

test('the replay index reads, with ISO start times', async () => {
  const idx = await parseReplayIndex(makeIndex([
    { fileName: '#2026.12.01 18.40.00.wrpl', fileSize: 123456, startTime: START },
    { fileName: '#2026.12.01 19.00.00.wrpl', fileSize: 654321, startTime: START + 1200 },
  ]));
  assert.equal(idx.parserVersion, PARSER_VERSION);
  assert.equal(idx.entries.length, 2);
  assert.equal(idx.entries[0].fileSize, 123456);
  assert.equal(idx.entries[0].ver, 101000);
  assert.equal(idx.entries[1].startTimeIso, '2026-12-01T18:50:00.000Z');
  assert.deepEqual(idx.unknown, []);
  const t = indexToRows(idx);
  assert.equal(t.columns[0], 'fileName');
  assert.equal(t.rows.length, 2);
  const odd = await parseReplayIndex(writeBlk({ params: [['note', i(5)]], blocks: [['other', { params: [['x', i(1)]] }]] }));
  assert.equal(odd.entries.length, 0);
  assert.equal(odd.unknown.length, 2);
});

test('CSV rows: one per replay with the stable columns, one per player, safe cells', async () => {
  const r = await parseReplay(makeReplay());
  const one = replayToRows(r, { fileName: 'a.wrpl' });
  assert.equal(one.rows.length, 1);
  assert.equal(one.rows[0].author_kills, 2);
  assert.equal(one.rows[0].authorTeam, 1);
  assert.ok(one.columns.includes('author_shellIntgerceptions'));
  const csv = toCsv(one);
  const [head, line] = csv.trim().split('\r\n');
  assert.equal(head.split(',').length, one.columns.length);
  assert.ok(line.startsWith('a.wrpl,0.1.1,101000,2026-12-01T18:30:00.000Z,'));

  const many = playersToRows(r);
  assert.equal(many.rows.length, 3);
  const text = toCsv(many);
  assert.ok(text.includes("'=Formula"), 'formula-looking text is defused');
  assert.ok(text.includes("'-Driver") === false && text.includes('Sample-Driver'));
  assert.ok(text.includes('"A,B"'));
  assert.ok(text.includes('test_tank_a;test_tank_b'));
  assert.equal(toCsv({ columns: ['n', 'q'], rows: [{ n: -3, q: 'say "hi"' }] }), 'n,q\r\n-3,"say ""hi"""\r\n');
});

// ---------------------------------------------------------------------------------------------
// Refusals: bad files fail fast with a ReplayError, never hang or allocate wildly

test('not a replay, empty, and wrong index files are refused', async () => {
  await rejectsWith(parseReplay(new Uint8Array(0)), 'not-a-replay');
  await rejectsWith(parseReplay(te.encode('hello, this is a text file and not a replay at all')), 'not-a-replay');
  await rejectsWith(parseReplay(Uint8Array.from([0xe5, 0xac, 0x00, 0x10, 1, 2])), 'truncated');
  await rejectsWith(parseReplay('not bytes'), 'not-bytes');
  await rejectsWith(parseReplayIndex(new Uint8Array(0)), 'empty');
  await rejectsWith(parseReplayIndex(te.encode('{"json": true}')), 'not-an-index');
  await rejectsWith(parseReplayIndex(Uint8Array.from([2, 0, 0, 0, 0, 0])), 'not-an-index');
  assert.throws(() => readBlk(Uint8Array.from([3, 0, 0, 0, 0, 0])), (err) => err.code === 'unsupported');
});

test('a replay cut short anywhere is refused', async () => {
  const bytes = makeReplay();
  const dv = new DataView(bytes.buffer);
  const settingsEnd = HEADER_SIZE + dv.getUint32(0x2ec, true);
  const rez = dv.getUint32(0x2ac, true);
  for (const cut of [4, 100, HEADER_SIZE - 1, HEADER_SIZE + 3, settingsEnd - 1, settingsEnd + 5, rez, rez + 1, rez + 20, bytes.length - 1]) {
    await rejectsWith(parseReplay(bytes.subarray(0, cut)));
  }
});

test('huge sizes and counts are refused without allocating them', async () => {
  const base = makeReplay();
  const withU32 = (at, v) => { const c = base.slice(); new DataView(c.buffer).setUint32(at, v, true); return c; };
  await rejectsWith(parseReplay(withU32(0x2ec, 0xffffffff)), 'truncated');
  await rejectsWith(parseReplay(withU32(0x2ac, 0xffffffff)), 'truncated');
  await rejectsWith(parseReplay(withU32(0x2ac, 0)), 'no-results');
  await rejectsWith(parseReplay(withU32(0x2ac, 10)), 'damaged');

  const blk = (...body) => Uint8Array.from([1, ...body]);
  const huge = uleb(0xffffffff);
  await assert.rejects(async () => readBlk(blk(...huge, ...huge)), ReplayError); // names
  await assert.rejects(async () => readBlk(blk(0, 0, 1, ...huge, 0)), ReplayError); // params
  await assert.rejects(async () => readBlk(blk(0, 0, ...huge, 0, 0)), ReplayError); // blocks
  await assert.rejects(async () => readBlk(blk(0, 0, 1, 0, ...huge)), ReplayError); // data
  await assert.rejects(async () => readBlk(blk(0x80, 0x80, 0x80, 0x80, 0x80, 0x80)), /too long/);
  // A block whose child is itself (a loop) and a child list running off the end.
  await assert.rejects(async () => readBlk(blk(0, 0, 1, 0, 0, 0, 0, 1, 0)), /children/);
  await assert.rejects(async () => readBlk(blk(0, 0, 1, 0, 0, 0, 0, 5, 1)), /children/);
  // A string pointing past the data, and a name index past the name list.
  await assert.rejects(async () => readBlk(blk(1, 2, 0x61, 0, 1, 1, 0, 0, 0, 0, 0x01, 9, 0, 0, 0, 0, 1, 0)), /outside/);
  await assert.rejects(async () => readBlk(blk(1, 2, 0x61, 0, 1, 1, 0, 5, 0, 0, 0x02, 0, 0, 0, 0, 0, 1, 0)), /name/);
  // A replay whose settings block claims a giant name list.
  const settings = Uint8Array.from([1, ...uleb(0x7fffffff), ...uleb(0x7fffffff)]);
  await rejectsWith(parseReplay(makeReplay({ settings })), 'damaged');
});

test('deep nesting is refused', () => {
  let node = { params: [['x', i(1)]] };
  for (let k = 0; k < 80; k++) node = { blocks: [['b', node]] };
  assert.throws(() => readBlk(writeBlk(node)), /nest too deeply/);
});

test('random damage never escapes as anything but a ReplayError', async () => {
  const base = makeReplay();
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let n = 0; n < 400; n++) {
    const c = base.slice();
    const hits = 1 + Math.floor(rnd() * 6);
    for (let k = 0; k < hits; k++) {
      // Aim at the parts with structure: the header's numbers, the settings and the results.
      const at = rnd() < 0.2 ? 0x2a0 + Math.floor(rnd() * 0x100) : HEADER_SIZE + Math.floor(rnd() * (c.length - HEADER_SIZE));
      c[at] = Math.floor(rnd() * 256);
    }
    try {
      const r = await parseReplay(c.subarray(0, rnd() < 0.2 ? Math.floor(rnd() * c.length) : c.length));
      JSON.stringify(r);
    } catch (err) {
      assert.ok(err instanceof ReplayError, `damage ${n}: ${err?.stack}`);
    }
  }
});

// Regression (0.1.1): many values pointing at one long text used to decode a copy each.
/** A one-block BLK: `size` bytes of 'A' text data, and `count` string values at `offsetOf(k)`. */
function textBomb(size, count, offsetOf = () => 0) {
  const data = new Uint8Array(size).fill(0x41);
  data[size - 1] = 0;
  const params = new Uint8Array(count * 8);
  const dv = new DataView(params.buffer);
  for (let k = 0; k < count; k++) {
    dv.setUint32(k * 8, 0x01000000, true); // name 0, type 1 (string)
    dv.setUint32(k * 8 + 4, offsetOf(k), true);
  }
  return Uint8Array.from([1, ...uleb(1), ...uleb(2), 0x61, 0, ...uleb(1), ...uleb(count), ...uleb(size), ...data, ...params, ...uleb(0), ...uleb(count), ...uleb(0)]);
}

test('one long text referenced many times is refused, not multiplied (0.1.1)', async () => {
  const started = Date.now();
  const bomb = textBomb(65536, 20000);
  assert.throws(() => readBlk(bomb), (err) => err instanceof ReplayError && err.code === 'damaged' && /repeat/.test(err.message));
  await rejectsWith(parseReplayIndex(bomb), 'damaged');
  // Distinct overlapping offsets (each a long suffix) are caught the same way, without a quadratic scan.
  assert.throws(() => readBlk(textBomb(65536, 20000, (k) => k)), /repeat/);
  assert.ok(Date.now() - started < 5000, 'refused quickly');
  // Ordinary repetition is fine, and each offset is decoded once (the same string comes back).
  const { root } = readBlk(textBomb(16, 500));
  assert.equal(root.params.length, 500);
  assert.equal(root.params[0].value, 'A'.repeat(15));
  assert.ok(root.params.every((p) => p.value === root.params[0].value));
  // A name-list string repeated many times spends from the same budget.
  const longName = 'n'.repeat(60000);
  const many = writeBlk({ params: Array.from({ length: 400 }, () => ['x', ['n', longName]]) });
  assert.throws(() => readBlk(many), /repeat/);
});

// Regression (0.1.1): keys named like Object.prototype members used to vanish or swap the prototype.
test('__proto__, constructor and toString come through as ordinary keys (0.1.1)', async () => {
  const tricky = ['__proto__', 'constructor', 'toString'];
  const node = {
    params: tricky.map((n, k) => [n, i(k + 1)]),
    blocks: tricky.map((n) => [n, { params: [['inner', s(n)], ...tricky.map((m) => [m, b(true)])] }]),
  };
  const obj = blkToObject(readBlk(writeBlk(node)).root);
  assert.equal(Object.getPrototypeOf(obj), Object.prototype);
  assert.deepEqual(Object.keys(obj), tricky);
  for (const n of tricky) {
    assert.ok(Array.isArray(obj[n]), `${n} is a param and a block, so an array`);
    assert.equal(obj[n][1].inner, n);
    assert.equal(Object.getPrototypeOf(obj[n][1]), Object.prototype);
  }
  const json = JSON.parse(JSON.stringify(obj));
  assert.deepEqual(Object.keys(json), tricky);
  assert.equal(json.__proto__[0], 1);
  assert.equal(json.toString[1].toString, true);
  assert.equal(typeof {}.toString, 'function', 'Object.prototype untouched');

  // The index keeps them in its entries.
  const idx = await parseReplayIndex(writeBlk({ blocks: [['file', { params: [['fileName', s('#x.wrpl')], ...tricky.map((n, k) => [n, i(k + 10)])] }]] }));
  assert.deepEqual(Object.keys(idx.entries[0]), ['fileName', ...tricky]);
  assert.equal(idx.entries[0].constructor, 11);
  assert.ok(toCsv(indexToRows(idx)).split('\r\n')[1].endsWith(',10,11,12'));

  // A player block with such counters keeps them in stats and in the CSV.
  const results = resultsNode();
  const author = results.blocks.find(([n]) => n === 'player')[1];
  author.params.push(...tricky.map((n, k) => [n, i(k + 20)]));
  const r = await parseReplay(makeReplay({ results: writeBlk(results) }));
  const me = r.players.find((p) => p.isAuthor);
  for (const [k, n] of tricky.entries()) assert.equal(Object.getOwnPropertyDescriptor(me.stats, n)?.value, k + 20);
  const row = replayToRows(r).rows[0];
  assert.equal(Object.getOwnPropertyDescriptor(row, 'author___proto__')?.value, 20);
  const pt = playersToRows(r);
  assert.ok(tricky.every((n) => pt.columns.includes(n)));
  const csv = toCsv(pt).split('\r\n');
  const head = csv[0].split(',');
  const authorLine = csv.find((l) => l.includes(AUTHOR_ID)).split(',');
  assert.equal(authorLine[head.indexOf('toString')], '22');
  // Players without those counters get empty cells, not Object.prototype functions.
  const other = csv.find((l) => l.includes('10000002')).split(',');
  assert.equal(other[head.indexOf('constructor')], '');
});

// ---------------------------------------------------------------------------------------------
// Converters

test('every game converter passes checkConverter', () => {
  assert.equal(converters.length, 4);
  for (const c of converters) {
    assert.deepEqual(checkConverter(c), [], c.id);
    assert.ok(c.id.startsWith('game-'));
    assert.equal(c.group, 'data');
  }
  assert.deepEqual(converters.map((c) => `${c.id}:${c.from}->${c.to}`), ['game-wrpl-to-json:wrpl->json', 'game-wrpl-to-csv:wrpl->csv', 'game-wdb-to-json:wdb->json', 'game-wdb-to-csv:wdb->csv']);
});

const byId = (id) => converters.find((c) => c.id === id);

test('replay -> JSON and CSV through convert()', async () => {
  const input = makeInput('#2026.12.01 18.40.00.wrpl', '', makeReplay());
  assert.equal(detectKind(input.name, input.bytes), 'wrpl');

  const full = await convert(byId('game-wrpl-to-json'), input);
  assert.equal(full.name, '#2026.12.01 18.40.00.json');
  const parsed = JSON.parse(decodeText(full.bytes));
  assert.equal(parsed.meta.missionName, 'test_valley_Dom');
  assert.ok(parsed.blocks.results);
  assert.match(full.notes[0], /^Parser 0\.1\.1\. 14 parts of this file aren't understood yet and were kept as raw hex under "unknown"\.$/);

  const lean = JSON.parse(decodeText((await convert(byId('game-wrpl-to-json'), input, { raw: false })).bytes));
  assert.equal(lean.blocks, undefined);
  assert.equal(lean.players.length, 3);

  const csv = await convert(byId('game-wrpl-to-csv'), input);
  assert.equal(csv.name, '#2026.12.01 18.40.00.csv');
  assert.equal(decodeText(csv.bytes).trim().split('\r\n').length, 2);
  assert.match(csv.notes[0], /were left out\.$/);

  const players = await convert(byId('game-wrpl-to-csv'), input, { rows: 'players' });
  assert.equal(players.name, '#2026.12.01 18.40.00.players.csv');
  assert.equal(decodeText(players.bytes).trim().split('\r\n').length, 4);
});

test('index -> JSON and CSV through convert()', async () => {
  const input = makeInput('replays.wdb', '', makeIndex([{ fileName: '#2026.12.01 18.40.00.wrpl', fileSize: 1000, startTime: START }]));
  assert.equal(detectKind(input.name, input.bytes), 'wdb');
  const j = await convert(byId('game-wdb-to-json'), input);
  assert.equal(JSON.parse(decodeText(j.bytes)).entries[0].fileSize, 1000);
  assert.equal(j.notes[0], 'Parser 0.1.1. 1 replay listed.');
  const c = await convert(byId('game-wdb-to-csv'), input);
  assert.ok(decodeText(c.bytes).startsWith('fileName,fileSize,ver,startTime,startTimeIso,'));
});

test('converters refuse bad files with a ConvertError in plain words', async () => {
  for (const c of converters) {
    const input = makeInput(c.from[0] === 'wrpl' ? 'broken.wrpl' : 'broken.wdb', '', te.encode('definitely not a game file'));
    await assert.rejects(convert(c, input), (err) => err instanceof ConvertError && /War Thunder/.test(err.message));
  }
  const cut = makeInput('cut.wrpl', '', makeReplay().subarray(0, 900));
  await assert.rejects(convert(byId('game-wrpl-to-json'), cut), (err) => err instanceof ConvertError && /cut short/.test(err.message));
});

// ---------------------------------------------------------------------------------------------
// Optional: the real replay folder (read-only). Asserts structure only and prints nothing.

const REAL = process.env.CONVERT_REAL_REPLAYS;
test('real replays (CONVERT_REAL_REPLAYS)', { skip: REAL ? false : 'set CONVERT_REAL_REPLAYS to a replay folder to run this' }, async () => {
  const names = fs.readdirSync(REAL).filter((n) => n.toLowerCase().endsWith('.wrpl'));
  assert.ok(names.length > 0, 'no .wrpl files in the folder');
  for (const n of names) {
    const bytes = new Uint8Array(fs.readFileSync(path.join(REAL, n)));
    const r = await parseReplay(bytes);
    assert.equal(r.format.magic, WRPL_MAGIC);
    assert.ok(Number.isInteger(r.meta.startTime) && r.meta.startTime > 1.5e9);
    assert.ok(r.meta.level.startsWith('levels/'));
    assert.equal(r.layout.results.offset + r.layout.results.size, bytes.length);
    assert.equal(r.layout.stream.frames, 1);
    assert.equal(r.players.filter((p) => p.isAuthor).length, 1);
    assert.ok(r.players.every((p) => Object.keys(p.stats).length >= PLAYER_STAT_KEYS.length));
    assert.deepEqual(r.warnings, []);
  }
  const wdb = path.join(REAL, 'replays.wdb');
  if (fs.existsSync(wdb)) {
    const idx = await parseReplayIndex(new Uint8Array(fs.readFileSync(wdb)));
    assert.ok(idx.entries.length > 0);
    assert.ok(idx.entries.every((e) => typeof e.fileName === 'string' && Number.isInteger(e.fileSize)));
    assert.deepEqual(idx.unknown, []);
  }
});
