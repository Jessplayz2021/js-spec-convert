// JS SPEC // CONVERT - War Thunder replay reader (.wrpl) and replay index reader (.wdb).
// Plain ES module, no dependencies, no DOM: runs in the browser and in Node 18+. Shared with
// JS SPEC // TELEMETRY (IDM #180), so the exports below are a versioned interface (see
// docs/wrpl-format.md). It never decompresses anything, decodes each text value once, and caps
// the text it hands out at a fixed multiple of the file's text, so a hostile file can't make it
// allocate more than a small multiple of the file itself.
//
// WHAT WE KNOW (reverse-engineered from the owner's replays; nothing here is guessed)
// "verified on N" = the field decoded to the same meaning in N replays. All 101 replays in the
// owner's folder were read end to end, plus the one replay index (101 entries).
//
// A .wrpl file is four parts, back to back (verified on 101):
//
//   0x0000  header, 0x4D2 (1234) bytes, little-endian, text fields NUL-padded UTF-8
//   0x04D2  settings block: a binary "BLK" (see below), its size is in the header
//   ...     event stream: ONE zstd frame running up to the results block   - NOT decoded
//   rez     results block: a binary BLK running exactly to the end of the file
//
// Header fields:
//   0x000  4  magic E5 AC 00 10                                   verified on 101
//   0x004  u32 version number: equals the index's `ver`           verified on 101 (100 vs index)
//   0x008  128 level, e.g. "levels/avg_fulda.bin"; equals settings `level`         verified on 101
//   0x088  260 mission file, "gamedata/missions/....blk"                           verified on 101
//   0x18C  128 mission name, e.g. "fulda_Dom"                                      verified on 101
//   0x20C  128 environment key: "day", "noon", "Night", "22", ...                  seen on 101
//   0x28C  32  weather key: "clear", "cloudy_windy", "hazy", ...                   seen on 101
//   0x2AC  u32 offset of the results block                                        verified on 101
//   0x2EC  u32 size of the settings block (the zstd frame starts right after)     verified on 101
//   0x30C  128 location name key; equals settings `locName`                       verified on 101
//   0x38C  u32 start time, Unix seconds; equals the index's `startTime`           verified on 101 (100 vs index)
//   0x390  u32 time limit in minutes; equals settings `timeLimit` on 92 of 101; the other 9
//              say 60 where the settings say 25, and one of those ran 31 minutes, so the
//              header is the limit that applied; timePlayed never exceeded it     verified on 101
//   0x394  u32 score limit; equals the settings' `realistic` mission override when the
//              settings have one (75), else the settings' root `scoreLimit` (26)  verified on 101
//   0x3C8  128 battle class key, e.g. "air_ground_Dom", "ground_strike"           seen on 101
//   Everything else in the header is `unknown` (listed in UNKNOWN_HEADER below with what was seen).
//   Difficulty and the session id are NOT decoded: no second source in the files confirms them.
//
// Binary BLK ("FAT" layout, first byte 0x01) - the settings block, the results block and the
// whole .wdb file (verified: every block decoded ends exactly where the file says it ends, on
// 101 settings blocks, 101 results blocks and 1 index):
//   u8 0x01 | uleb names_count | uleb names_size | names (NUL-terminated, names_size bytes)
//   uleb blocks_count | uleb params_count | uleb data_size | data (data_size bytes)
//   params_count x 8 bytes: u32 (name index in the low 24 bits, type in the top 8) + u32 value
//   blocks_count x: uleb name (0 = none, else names[n-1]) | uleb param count | uleb child count
//                   | uleb first child index (only when child count > 0)
//   Block 0 is the root; params belong to blocks in block order. Value types seen:
//   1 string (value = offset into data; with the top bit set it is instead an index into the
//   name list - seen in 4 settings blocks, each giving the same text other replays store in the
//   data), 2 int32, 3 float32, 9 bool. Any other type is kept as `unknown` with its raw value.
//
// Results block (verified on 101): root params status ("success" 47, "fail" 16, missing 38),
// timePlayed (seconds), authorUserId, author; one `player` block per player (name, clanTag,
// 16 int stats from kills to shellIntgerceptions, userId, squadId, autoSquad, team); and
// uiScriptsData/playersInfo with `__int_<id>` blocks (country, platform, rank, crafts_info, ...).
// authorUserId matched exactly one `player` with the same name as `author` in 101 of 101.
// playersInfo team and squad agreed with the matching `player` in 101 of 101. playersInfo
// can hold fewer entries than `player` (35 replays) or extra ids with no `player` block (3
// replays); those extras stay in the raw results block only. Its name differed from the
// `player` name for 36 players, 34 of them flagged fakeName. Summed kills (all six kill
// counters) over summed deaths was 0.73 to 1.59, median 1.03, over 97 replays: the counters
// mean what their names say. Field names are the game's own, passed through unchanged
// (including its typo "shellIntgerceptions").
//
// Event stream: one zstd frame (no content size, no checksum) from the end of the settings to
// the results offset (verified on 101). Not decoded: browsers can't decompress zstd, and what's
// inside is an undocumented binary stream, so `events` is not produced yet.
//
// .wdb (replay index) is one FAT BLK: a `file` block per replay with fileName, fileSize, ver,
// startTime and dt_year/dt_month/dt_day/dt_hour/dt_min/dt_sec (the start time as local wall
// clock, verified on 100). fileSize matched the replay's size, and ver and startTime matched
// the replay header, on 100 of 100 (the 101st indexed replay was no longer in the folder).

export const PARSER_VERSION = '0.1.1';

/** The replay signature, as hex. */
export const WRPL_MAGIC = 'e5ac0010';
/** Bytes in a replay header. */
export const HEADER_SIZE = 0x4d2;

/** A refusal: `message` is plain words, safe to show. `code` is stable for programs. */
export class ReplayError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReplayError';
    this.code = code;
  }
}

const MAX_DEPTH = 64;
// Text handed out by one BLK may total at most this many times its data and names, plus slack.
const TEXT_BUDGET_FACTOR = 16;
const TEXT_BUDGET_SLACK = 64 * 1024;
const MAX_ZSTD_BLOCK = 128 * 1024;
const MAX_ZSTD_FRAMES = 4096;
const td = new TextDecoder('utf-8', { fatal: false });

// Header ranges nobody has decoded. `seen` is what 101 real replays showed (no personal data).
const UNKNOWN_HEADER = Object.freeze([
  [0x2b0, 16, 'Five different byte patterns seen across 101 replays.'],
  [0x2c0, 24, 'Zero in all 101 replays.'],
  [0x2d8, 4, 'Either 32 or 64 in 101 replays (as a little-endian number).'],
  [0x2dc, 8, 'Different in every replay; the last 4 bytes took only 6 values across 101 replays.'],
  [0x2e4, 4, 'Zero in all 101 replays.'],
  [0x2e8, 4, 'Different in every replay.'],
  [0x2f0, 28, 'Zero, then FF FF FF FF or FE FF FF FF, then 00, in all 101 replays.'],
  [0x398, 12, 'Two different patterns seen across 101 replays.'],
  [0x3a4, 4, 'A small number (0 to 31 seen) that differs between replays.'],
  [0x3a8, 28, 'Mostly FF and 00 bytes; three different patterns seen across 101 replays.'],
  [0x3c4, 4, 'Either 11 or 12 in 101 replays.'],
  [0x448, 128, 'A text field, empty in all 101 replays.'],
  [0x4c8, 10, 'Bytes 3 and 7 vary between replays; the other eight were the same in all 101.'],
]);

/** The stat fields every `player` block had, in the game's order (101 of 101 replays). */
export const PLAYER_STAT_KEYS = Object.freeze([
  'kills', 'groundKills', 'humanKills', 'navalKills', 'teamKills', 'aiKills', 'aiGroundKills', 'aiNavalKills',
  'assists', 'deaths', 'captureZone', 'damageZone', 'score', 'awardDamage', 'missileEvades', 'shellIntgerceptions',
]);

// ---------------------------------------------------------------------------------------------
// Small readers

function asBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new ReplayError('not-bytes', 'Expected the file as bytes.');
}

/** Sets an own, enumerable key, even one named __proto__ (plain assignment would swap the prototype). */
function setKey(o, k, v) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
}

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const hex = (b, from, to) => Array.from(b.subarray(from, to), (x) => x.toString(16).padStart(2, '0')).join('');

/** A NUL-terminated string inside a fixed field. */
function fixedText(b, at, size) {
  let end = at;
  while (end < at + size && b[end] !== 0) end++;
  return td.decode(b.subarray(at, end));
}

function f32(bits) {
  const v = new DataView(new ArrayBuffer(4));
  v.setUint32(0, bits, true);
  return v.getFloat32(0, true);
}

// ---------------------------------------------------------------------------------------------
// Binary BLK (FAT layout)

const TYPE_NAMES = { 1: 'string', 2: 'int', 3: 'float', 9: 'bool' };

/**
 * Reads a FAT binary BLK from bytes[start..limit). -> { root, end, unknownValues }
 * root is { name, params: [{ name, type, value }], blocks: [node] }. Throws ReplayError
 * (code 'damaged') with `what` in the message when the block doesn't hold together.
 */
export function readBlk(bytes, start = 0, limit = bytes.length, what = 'This block') {
  const b = asBytes(bytes);
  const bad = (why) => new ReplayError('damaged', `${what} is damaged or cut short (${why}).`);
  if (!(start >= 0 && limit <= b.length && start < limit)) throw bad('it is empty');
  let p = start;
  const uleb = () => {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      if (p >= limit) throw bad('it ends in the middle of a number');
      const x = b[p++];
      v += (x & 0x7f) * 2 ** (7 * i);
      if (!(x & 0x80)) return v;
    }
    throw bad('a number is too long');
  };
  const room = () => limit - p;

  const kind = b[p++];
  if (kind !== 1) throw new ReplayError('unsupported', `${what} uses a block layout this reader doesn't know yet (type ${kind}).`);

  const namesCount = uleb();
  const namesSize = uleb();
  if (namesSize > room()) throw bad('its name list runs past the end');
  const names = namesSize ? td.decode(b.subarray(p, p + namesSize)).split('\0') : [''];
  if (names.pop() !== '' || names.length !== namesCount) throw bad('its name list doesn\'t add up');
  p += namesSize;

  const blocksCount = uleb();
  const paramsCount = uleb();
  const dataSize = uleb();
  if (dataSize > room()) throw bad('its values run past the end');
  const data = p;
  p += dataSize;
  if (paramsCount * 8 > room()) throw bad('it says it has more values than fit');
  const paramsAt = p;
  p += paramsCount * 8;
  if (blocksCount * 3 > room()) throw bad('it says it has more blocks than fit');

  const blocks = [];
  let paramSum = 0;
  for (let i = 0; i < blocksCount; i++) {
    const nameId = uleb();
    const np = uleb();
    const nb = uleb();
    const first = nb > 0 ? uleb() : 0;
    if (nameId > namesCount) throw bad('a block has a name that isn\'t in the list');
    if (nb > 0 && (first <= i || first + nb > blocksCount)) throw bad('a block points at children that aren\'t there');
    blocks.push({ name: nameId ? names[nameId - 1] : '', np, nb, first, paramStart: paramSum });
    paramSum += np;
  }
  if (paramSum !== paramsCount) throw bad('its values don\'t add up');

  // Text values: each offset is decoded once, and every value handed out (repeats included)
  // spends from a budget tied to the block's size, so a file whose values all point at one long
  // text can't multiply into a huge output. Real blocks used at most 2.8x (101 replays, 1 index).
  const textCache = new Map();
  let textBudget = TEXT_BUDGET_FACTOR * (dataSize + namesSize) + TEXT_BUDGET_SLACK;
  const spend = (text) => {
    textBudget -= text.length + 1;
    if (textBudget < 0) throw bad('its text values repeat far more than a real file\'s do');
    return text;
  };

  let unknownValues = 0;
  const readParam = (k) => {
    const at = paramsAt + k * 8;
    const head = u32(b, at);
    const raw = u32(b, at + 4);
    const nameId = head & 0xffffff;
    const type = head >>> 24;
    if (nameId >= namesCount) throw bad('a value has a name that isn\'t in the list');
    const name = names[nameId];
    switch (type) {
      case 1: {
        if (raw & 0x80000000) {
          const i = raw & 0x7fffffff;
          if (i >= namesCount) throw bad('a text value points outside the name list');
          return { name, type: 'string', value: spend(names[i]) };
        }
        if (raw >= dataSize) throw bad('a text value points outside the block');
        let text = textCache.get(raw);
        if (text === undefined) {
          let end = data + raw;
          while (end < data + dataSize && b[end] !== 0) end++;
          if (end >= data + dataSize) throw bad('a text value isn\'t terminated');
          text = td.decode(b.subarray(data + raw, end));
          textCache.set(raw, text);
        }
        return { name, type: 'string', value: spend(text) };
      }
      case 2: return { name, type: 'int', value: raw | 0 };
      case 3: return { name, type: 'float', value: f32(raw) };
      case 9: return { name, type: 'bool', value: raw !== 0 };
      default:
        unknownValues++;
        return { name, type: 'unknown', value: null, code: type, raw: raw.toString(16).padStart(8, '0') };
    }
  };

  const used = new Uint8Array(blocksCount);
  const build = (i, depth) => {
    if (depth > MAX_DEPTH) throw bad('its blocks nest too deeply');
    if (used[i]) throw bad('a block is listed twice');
    used[i] = 1;
    const blk = blocks[i];
    const node = { name: blk.name, params: [], blocks: [] };
    for (let k = 0; k < blk.np; k++) node.params.push(readParam(blk.paramStart + k));
    for (let k = 0; k < blk.nb; k++) node.blocks.push(build(blk.first + k, depth + 1));
    return node;
  };
  const root = blocksCount ? build(0, 0) : { name: '', params: [], blocks: [] };
  return { root, end: p, unknownValues };
}

/**
 * A BLK node as a plain object: params and child blocks by name; a name that appears more
 * than once becomes an array. Unknown-type values come out as { unknownType, raw }.
 */
export function blkToObject(node) {
  const out = {};
  const many = new Set();
  const put = (k, v) => {
    if (!Object.hasOwn(out, k)) setKey(out, k, v);
    else if (many.has(k)) out[k].push(v);
    else {
      setKey(out, k, [out[k], v]);
      many.add(k);
    }
  };
  for (const p of node.params) put(p.name, p.type === 'unknown' ? { unknownType: p.code, raw: p.raw } : p.value);
  for (const c of node.blocks) put(c.name, blkToObject(c));
  return out;
}

const paramsOf = (node) => {
  const o = {};
  for (const p of node?.params ?? []) if (!Object.hasOwn(o, p.name)) setKey(o, p.name, p.type === 'unknown' ? null : p.value);
  return o;
};
const child = (node, name) => node?.blocks.find((c) => c.name === name) ?? null;

// ---------------------------------------------------------------------------------------------
// zstd frames: walked by their block headers only (RFC 8878), never decompressed.

function walkZstd(b, start, end) {
  const info = { frames: 0, blocks: 0, end: start, problem: null };
  let p = start;
  while (p < end) {
    if (info.frames >= MAX_ZSTD_FRAMES) { info.problem = 'too many frames'; break; }
    if (end - p < 6 || u32(b, p) !== 0xfd2fb528) { info.problem = 'something other than a zstd frame'; break; }
    const fhd = b[p + 4];
    if (fhd & 0x08) { info.problem = 'a reserved bit is set'; break; }
    const single = (fhd >> 5) & 1;
    let q = p + 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + [single ? 1 : 0, 2, 4, 8][fhd >> 6];
    let last = 0;
    while (!last) {
      if (q + 3 > end) { info.problem = 'it is cut short'; break; }
      const h = b[q] | (b[q + 1] << 8) | (b[q + 2] << 16);
      last = h & 1;
      const type = (h >> 1) & 3;
      const size = h >>> 3;
      if (type === 3 || (type !== 1 && size > MAX_ZSTD_BLOCK)) { info.problem = 'a block header is invalid'; break; }
      q += 3 + (type === 1 ? 1 : size);
      info.blocks++;
    }
    if (info.problem) break;
    if (fhd & 0x04) q += 4;
    if (q > end) { info.problem = 'it is cut short'; break; }
    info.frames++;
    p = q;
  }
  info.end = Math.min(p, end);
  return info;
}

// ---------------------------------------------------------------------------------------------
// Replays

function readHeader(b) {
  if (b.length < 4 || hex(b, 0, 4) !== WRPL_MAGIC) {
    throw new ReplayError('not-a-replay', 'This isn\'t a War Thunder replay: it doesn\'t start with the replay signature.');
  }
  if (b.length < HEADER_SIZE) throw new ReplayError('truncated', 'This replay is cut short: the header is incomplete.');
  const startTime = u32(b, 0x38c);
  return {
    format: { magic: WRPL_MAGIC, version: u32(b, 4) },
    meta: {
      level: fixedText(b, 0x008, 128),
      missionFile: fixedText(b, 0x088, 260),
      missionName: fixedText(b, 0x18c, 128),
      environment: fixedText(b, 0x20c, 128),
      weather: fixedText(b, 0x28c, 32),
      locName: fixedText(b, 0x30c, 128),
      battleClass: fixedText(b, 0x3c8, 128),
      startTime,
      startTimeIso: new Date(startTime * 1000).toISOString(),
      timeLimit: u32(b, 0x390),
      scoreLimit: u32(b, 0x394),
    },
    resultsOffset: u32(b, 0x2ac),
    settingsSize: u32(b, 0x2ec),
    unknown: UNKNOWN_HEADER.map(([offset, size, seen]) => ({ part: 'header', offset, size, hex: hex(b, offset, offset + size), seen })),
  };
}

function readSettings(b, head) {
  const settingsEnd = HEADER_SIZE + head.settingsSize;
  if (settingsEnd > b.length) throw new ReplayError('truncated', 'This replay is cut short: its settings section is incomplete.');
  const blk = readBlk(b, HEADER_SIZE, settingsEnd, 'This replay\'s settings section');
  if (blk.end !== settingsEnd) throw new ReplayError('damaged', 'This replay\'s settings section is damaged: it isn\'t the size the header says.');
  return { blk, settingsEnd };
}

function unknownValueWarning(n, where) {
  return n ? [`${n} value${n === 1 ? '' : 's'} in the ${where} ${n === 1 ? 'is' : 'are'} of a kind this reader doesn't know yet; kept as raw hex.`] : [];
}

/**
 * The header and settings only (fast: give it the first 64 KB of a replay). Same shape as
 * parseReplay without results, players or stream details.
 */
export async function parseReplayHeader(bytes) {
  const b = asBytes(bytes);
  const head = readHeader(b);
  const { blk, settingsEnd } = readSettings(b, head);
  return {
    parserVersion: PARSER_VERSION,
    format: head.format,
    meta: head.meta,
    settings: blkToObject(blk.root),
    layout: { header: { offset: 0, size: HEADER_SIZE }, settings: { offset: HEADER_SIZE, size: head.settingsSize }, streamOffset: settingsEnd, resultsOffset: head.resultsOffset },
    unknown: head.unknown,
    warnings: unknownValueWarning(blk.unknownValues, 'settings'),
  };
}

/** One player: the `player` block's fields, plus playersInfo (when the game wrote it) and crafts. */
function buildPlayers(resultsRoot, authorUserId) {
  const infoById = new Map();
  for (const n of child(child(resultsRoot, 'uiScriptsData'), 'playersInfo')?.blocks ?? []) {
    const p = paramsOf(n);
    if (p.id !== undefined) infoById.set(String(p.id), n);
  }
  const players = [];
  for (const n of resultsRoot.blocks) {
    if (n.name !== 'player') continue;
    const p = paramsOf(n);
    const userId = p.userId === undefined ? null : String(p.userId);
    const stats = {};
    for (const prm of n.params) if (prm.type === 'int' && !['team', 'squadId'].includes(prm.name) && !Object.hasOwn(stats, prm.name)) setKey(stats, prm.name, prm.value);
    const infoNode = userId === null ? null : infoById.get(userId) ?? null;
    let info = null;
    let crafts = null;
    if (infoNode) {
      info = paramsOf(infoNode);
      const list = child(infoNode, 'crafts_info');
      if (list) crafts = list.blocks.map((c) => paramsOf(c));
      else if (child(infoNode, 'crafts')) crafts = child(infoNode, 'crafts').params.map((c) => ({ slot: Number(c.name), name: c.value }));
    }
    players.push({
      userId,
      name: p.name ?? null,
      clanTag: p.clanTag ?? null,
      team: p.team ?? null,
      squadId: p.squadId ?? null,
      autoSquad: p.autoSquad ?? null,
      isAuthor: userId !== null && userId === authorUserId,
      stats,
      info,
      crafts,
    });
  }
  return players;
}

/**
 * A whole replay -> { parserVersion, format, meta, settings, players, layout, blocks, unknown,
 * warnings }. Rejects with ReplayError for anything that isn't a complete, readable replay.
 */
export async function parseReplay(bytes) {
  const b = asBytes(bytes);
  const head = readHeader(b);
  const { blk: settingsBlk, settingsEnd } = readSettings(b, head);
  const warnings = unknownValueWarning(settingsBlk.unknownValues, 'settings');
  const rez = head.resultsOffset;
  if (rez === 0) throw new ReplayError('no-results', 'This replay has no results section, so it may not have finished recording.');
  if (rez > b.length - 1) throw new ReplayError('truncated', 'This replay is cut short: its results section is missing.');
  if (rez < settingsEnd) throw new ReplayError('damaged', 'This replay is damaged: its sections overlap.');

  const stream = walkZstd(b, settingsEnd, rez);
  if (stream.problem || stream.end !== rez) warnings.push(`The event stream doesn't look as expected (${stream.problem ?? 'its length doesn\'t add up'}); it was skipped.`);

  const results = readBlk(b, rez, b.length, 'This replay\'s results section');
  warnings.push(...unknownValueWarning(results.unknownValues, 'results'));
  const unknown = [...head.unknown];
  unknown.push({ part: 'events', offset: settingsEnd, size: rez - settingsEnd, hex: null, seen: `Event stream, zstd-compressed (${stream.frames} frame${stream.frames === 1 ? '' : 's'}). Not decoded yet.` });
  if (results.end < b.length) {
    unknown.push({ part: 'trailer', offset: results.end, size: b.length - results.end, hex: hex(b, results.end, Math.min(b.length, results.end + 64)), seen: 'Bytes after the results section (none in 13 complete replays).' });
    warnings.push(`${b.length - results.end} bytes after the results section weren't expected.`);
  }

  const r = paramsOf(results.root);
  const authorUserId = r.authorUserId === undefined ? null : String(r.authorUserId);
  const players = buildPlayers(results.root, authorUserId);
  if (authorUserId !== null && !players.some((p) => p.isAuthor)) warnings.push('The player who recorded this replay isn\'t in its player list.');

  return {
    parserVersion: PARSER_VERSION,
    format: head.format,
    meta: {
      ...head.meta,
      authorUserId,
      author: r.author ?? null,
      status: r.status ?? null,
      timePlayed: typeof r.timePlayed === 'number' ? r.timePlayed : null,
      playerCount: players.length,
    },
    settings: blkToObject(settingsBlk.root),
    players,
    layout: {
      header: { offset: 0, size: HEADER_SIZE },
      settings: { offset: HEADER_SIZE, size: head.settingsSize },
      stream: { offset: settingsEnd, size: rez - settingsEnd, codec: 'zstd', frames: stream.frames, blocks: stream.blocks, decoded: false },
      results: { offset: rez, size: results.end - rez },
    },
    blocks: { settings: settingsBlk.root, results: results.root },
    unknown,
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// Replay index (.wdb)

/** replays.wdb -> { parserVersion, entries: [{ fileName, fileSize, ver, startTime, startTimeIso, dt_* }], unknown, warnings } */
export async function parseReplayIndex(bytes) {
  const b = asBytes(bytes);
  if (b.length === 0) throw new ReplayError('empty', 'This replay index is empty.');
  if (b[0] !== 1) throw new ReplayError('not-an-index', 'This isn\'t a War Thunder replay index: it doesn\'t start the way one does.');
  const blk = readBlk(b, 0, b.length, 'This replay index');
  const warnings = unknownValueWarning(blk.unknownValues, 'index');
  const unknown = [];
  if (blk.end !== b.length) {
    unknown.push({ part: 'trailer', offset: blk.end, size: b.length - blk.end, hex: hex(b, blk.end, Math.min(b.length, blk.end + 64)), seen: 'Bytes after the index (none in the one index read).' });
    warnings.push(`${b.length - blk.end} bytes after the index weren't expected.`);
  }
  for (const p of blk.root.params) unknown.push({ part: 'index', name: p.name, value: p.value, seen: 'A value at the top of the index (none in the one index read).' });
  const entries = [];
  for (const n of blk.root.blocks) {
    if (n.name !== 'file') {
      unknown.push({ part: 'index', name: n.name, value: blkToObject(n), seen: 'A block other than `file` (none in the one index read).' });
      continue;
    }
    const e = paramsOf(n);
    if (Number.isInteger(e.startTime)) e.startTimeIso = new Date((e.startTime >>> 0) * 1000).toISOString();
    entries.push(e);
  }
  return { parserVersion: PARSER_VERSION, entries, unknown, warnings };
}

// ---------------------------------------------------------------------------------------------
// Rows for CSV (stable column order so many files can be stacked)

const REPLAY_COLUMNS = Object.freeze([
  'file', 'parserVersion', 'version', 'startTimeIso', 'startTime', 'level', 'missionName', 'missionFile', 'locName',
  'battleClass', 'environment', 'weather', 'timeLimit', 'scoreLimit', 'timePlayed', 'status', 'playerCount',
  'authorUserId', 'author', 'authorTeam', 'authorSquadId', ...PLAYER_STAT_KEYS.map((k) => `author_${k}`),
]);

/** One row for a parsed replay: its meta and the recording player's stats. -> { columns, rows } */
export function replayToRows(parsed, { fileName = '' } = {}) {
  const m = parsed.meta;
  const me = parsed.players?.find((p) => p.isAuthor) ?? null;
  const extra = me ? Object.keys(me.stats).filter((k) => !PLAYER_STAT_KEYS.includes(k)) : [];
  const columns = [...REPLAY_COLUMNS, ...extra.map((k) => `author_${k}`)];
  const row = {
    file: fileName, parserVersion: parsed.parserVersion, version: parsed.format.version,
    ...Object.fromEntries(['startTimeIso', 'startTime', 'level', 'missionName', 'missionFile', 'locName', 'battleClass', 'environment', 'weather', 'timeLimit', 'scoreLimit', 'timePlayed', 'status', 'playerCount', 'authorUserId', 'author'].map((k) => [k, m[k] ?? null])),
    authorTeam: me?.team ?? null,
    authorSquadId: me?.squadId ?? null,
  };
  for (const k of [...PLAYER_STAT_KEYS, ...extra]) setKey(row, `author_${k}`, (me && Object.hasOwn(me.stats, k) ? me.stats[k] : null) ?? null);
  return { columns, rows: [row] };
}

const PLAYER_INFO_KEYS = Object.freeze(['country', 'platform', 'rank', 'mrank', 'tier', 'clanId', 'fakeName']);

/** One row per player. -> { columns, rows } */
export function playersToRows(parsed, { fileName = '' } = {}) {
  const extra = [...new Set((parsed.players ?? []).flatMap((p) => Object.keys(p.stats)).filter((k) => !PLAYER_STAT_KEYS.includes(k)))];
  const columns = ['file', 'startTimeIso', 'missionName', 'userId', 'name', 'clanTag', 'isAuthor', 'team', 'squadId', 'autoSquad', ...PLAYER_STAT_KEYS, ...extra, ...PLAYER_INFO_KEYS, 'crafts'];
  const rows = (parsed.players ?? []).map((p) => {
    const row = { file: fileName, startTimeIso: parsed.meta.startTimeIso, missionName: parsed.meta.missionName, userId: p.userId, name: p.name, clanTag: p.clanTag, isAuthor: p.isAuthor, team: p.team, squadId: p.squadId, autoSquad: p.autoSquad };
    for (const k of [...PLAYER_STAT_KEYS, ...extra]) setKey(row, k, (Object.hasOwn(p.stats, k) ? p.stats[k] : null) ?? null);
    for (const k of PLAYER_INFO_KEYS) row[k] = (p.info && Object.hasOwn(p.info, k) ? p.info[k] : null) ?? null;
    row.crafts = p.crafts ? p.crafts.map((c) => c.name).filter((x) => typeof x === 'string').join(';') : null;
    return row;
  });
  return { columns, rows };
}

const INDEX_COLUMNS = Object.freeze(['fileName', 'fileSize', 'ver', 'startTime', 'startTimeIso', 'dt_year', 'dt_month', 'dt_day', 'dt_hour', 'dt_min', 'dt_sec']);

/** One row per indexed replay. -> { columns, rows } */
export function indexToRows(index) {
  const extra = [...new Set(index.entries.flatMap((e) => Object.keys(e)).filter((k) => !INDEX_COLUMNS.includes(k)))];
  const columns = [...INDEX_COLUMNS, ...extra];
  return { columns, rows: index.entries.map((e) => Object.fromEntries(columns.map((k) => [k, (Object.hasOwn(e, k) ? e[k] : null) ?? null]))) };
}

/**
 * { columns, rows } -> CSV text (RFC 4180, CRLF). Text that a spreadsheet would run as a
 * formula (starting = + - @ or a tab) gets a leading apostrophe; numbers are left alone.
 */
export function toCsv({ columns, rows }) {
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(cell).join(','), ...rows.map((r) => columns.map((c) => cell(Object.hasOwn(r, c) ? r[c] : null)).join(','))].join('\r\n') + '\r\n';
}
