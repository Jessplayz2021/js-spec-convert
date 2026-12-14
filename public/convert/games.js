// JS SPEC // CONVERT - game files. War Thunder replays (.wrpl) and the replay index (.wdb), read
// by wrpl.js (shared with TELEMETRY). Everything happens on the device; nothing is uploaded.
import { ConvertError, baseName, encodeText } from './core.js';
import { PARSER_VERSION, ReplayError, parseReplay, parseReplayIndex, replayToRows, playersToRows, indexToRows, toCsv } from './wrpl.js';

// The reader's refusals are already plain words: pass them on as ConvertErrors.
async function read(fn, bytes) {
  try {
    return await fn(bytes);
  } catch (err) {
    if (err instanceof ReplayError) throw new ConvertError(err.message);
    throw err;
  }
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function replayNotes(parsed, unknownWhere) {
  const n = parsed.unknown.length;
  const notes = [`Parser ${PARSER_VERSION}. ${plural(n, 'part')} of this file ${n === 1 ? "isn't" : "aren't"} understood yet and ${unknownWhere}.`];
  notes.push("The replay's event stream is compressed with zstd and isn't decoded yet, so the scores come from the replay's results section.");
  notes.push(...parsed.warnings);
  return notes;
}

const json = (value) => encodeText(`${JSON.stringify(value, null, 2)}\n`);

export const converters = [
  {
    id: 'game-wrpl-to-json',
    group: 'data',
    from: ['wrpl'],
    to: 'json',
    label: 'JSON',
    hint: 'Everything the replay reader understands: map, mode, start time, players and their scores.',
    options: [
      { id: 'raw', label: 'Include the settings and results sections in full', type: 'checkbox', default: true },
    ],
    async run(input, options) {
      const parsed = await read(parseReplay, input.bytes);
      const out = options.raw ? parsed : { ...parsed, blocks: undefined };
      return { bytes: json(out), notes: replayNotes(parsed, 'were kept as raw hex under "unknown"') };
    },
  },
  {
    id: 'game-wrpl-to-csv',
    group: 'data',
    from: ['wrpl'],
    to: 'csv',
    label: 'CSV',
    hint: 'One row per replay with your scores, or one row per player.',
    options: [
      {
        id: 'rows',
        label: 'Rows',
        type: 'select',
        default: 'replay',
        choices: [
          { value: 'replay', label: 'One row for the replay (your scores)' },
          { value: 'players', label: 'One row per player' },
        ],
      },
    ],
    async run(input, options) {
      const parsed = await read(parseReplay, input.bytes);
      const players = options.rows === 'players';
      const table = players ? playersToRows(parsed, { fileName: input.name }) : replayToRows(parsed, { fileName: input.name });
      const notes = replayNotes(parsed, 'were left out');
      if (!players && !parsed.players.some((p) => p.isAuthor)) notes.push("Your own scores aren't in this replay, so those columns are empty.");
      return { bytes: encodeText(toCsv(table)), name: players ? `${baseName(input.name)}.players.csv` : undefined, notes };
    },
  },
  {
    id: 'game-wdb-to-json',
    group: 'data',
    from: ['wdb'],
    to: 'json',
    label: 'JSON',
    hint: 'Every replay the index lists, with its size and start time.',
    async run(input) {
      const index = await read(parseReplayIndex, input.bytes);
      return { bytes: json(index), notes: indexNotes(index, 'were kept under "unknown"') };
    },
  },
  {
    id: 'game-wdb-to-csv',
    group: 'data',
    from: ['wdb'],
    to: 'csv',
    label: 'CSV',
    hint: 'One row per replay the index lists.',
    async run(input) {
      const index = await read(parseReplayIndex, input.bytes);
      return { bytes: encodeText(toCsv(indexToRows(index))), notes: indexNotes(index, 'were left out') };
    },
  },
];

function indexNotes(index, unknownWhere) {
  const notes = [`Parser ${PARSER_VERSION}. ${plural(index.entries.length, 'replay')} listed.`];
  const n = index.unknown.length;
  if (n) notes.push(`${plural(n, 'part')} of this file ${n === 1 ? "isn't" : "aren't"} understood yet and ${unknownWhere}.`);
  notes.push(...index.warnings);
  return notes;
}
