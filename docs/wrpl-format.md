# War Thunder replay format (.wrpl, .wdb)

What JS SPEC // CONVERT's replay reader (`public/convert/wrpl.js`, parser 0.1.1) knows about
War Thunder's replay files, how each part was checked, and what is still unknown. The same
module is meant to be reused by JS SPEC // TELEMETRY (IDM #180).

The rule: a field is only decoded when it checked out the same way across many replays.
Everything else is reported as `unknown`, with its offset, size and raw hex, never guessed.

## How it was checked

The source was one player's own replay folder: 101 replays (0.2 to 15 MB, recorded October to
December 2026, game versions 101404, 101421 and 101428) and the folder's `replays.wdb`. The
files were copied and read; nothing in the game's folder was changed. Every replay was read end
to end. No replay content (names, clan tags, ids, chat) is in this repository: the tests build
their own fake replays with made-up values.

"Verified on N" below means the check held on N of the 101 replays.

## .wrpl layout

Four parts, back to back (verified on 101):

| Part | Where | What |
|---|---|---|
| Header | 0x0000, 1234 (0x4D2) bytes | Fixed fields, little-endian; text is NUL-padded UTF-8 |
| Settings | 0x04D2, size from header 0x2EC | Binary BLK: the mission's settings |
| Event stream | right after the settings, up to the results | One zstd frame. **Not decoded** |
| Results | offset from header 0x2AC, to the end of the file | Binary BLK: players and scores |

### Header

| Offset | Type | Field (`meta.`) | How it was checked |
|---|---|---|---|
| 0x000 | 4 bytes | `format.magic` = `e5ac0010` | Same in 101 |
| 0x004 | u32 | `format.version` | Equals the index's `ver` for 100 of 100 indexed replays |
| 0x008 | text 128 | `level` | Equals the settings' `level` in 101 |
| 0x088 | text 260 | `missionFile` | A `gamedata/missions/....blk` path in 101 |
| 0x18C | text 128 | `missionName` | Present in 101 (ends with the settings' `postfix` in 89) |
| 0x20C | text 128 | `environment` | A key such as `day`, `noon`, `Night`, `22`; seen in 101 |
| 0x28C | text 32 | `weather` | A key such as `clear`, `cloudy_windy`, `hazy`; seen in 101 |
| 0x2AC | u32 | (results offset) | Results block decodes from here to exactly the end of the file in 101 |
| 0x2EC | u32 | (settings size) | Settings block ends exactly here and the zstd frame starts, in 101 |
| 0x30C | text 128 | `locName` | Equals the settings' `locName` in 101 |
| 0x38C | u32 | `startTime` (Unix seconds), `startTimeIso` | Equals the index's `startTime` for 100 of 100 |
| 0x390 | u32 | `timeLimit` (minutes) | Equals the settings' `timeLimit` in 92; the other 9 say 60 where the settings say 25, one of them ran 31 minutes; `timePlayed` never exceeded it in 101 |
| 0x394 | u32 | `scoreLimit` | Equals the settings' `realistic` mission override where there is one (75), else the root `scoreLimit` (26) |
| 0x3C8 | text 128 | `battleClass` | A key such as `air_ground_Dom`, `ground_strike`; seen in 101 (the name is ours) |

Unknown header ranges (all reported under `unknown` with their hex):

| Offset | Size | What was seen in 101 replays |
|---|---|---|
| 0x2B0 | 16 | Five different byte patterns |
| 0x2C0 | 24 | Always zero |
| 0x2D8 | 4 | 32 or 64 |
| 0x2DC | 8 | Different in every replay; the last 4 bytes took only 6 values |
| 0x2E4 | 4 | Always zero |
| 0x2E8 | 4 | Different in every replay |
| 0x2F0 | 28 | Zeros, then `FF FF FF FF` or `FE FF FF FF`, then `00` |
| 0x398 | 12 | Two patterns |
| 0x3A4 | 4 | A small number, 0 to 31 |
| 0x3A8 | 28 | Mostly `FF`/`00`; three patterns |
| 0x3C4 | 4 | 11 or 12 |
| 0x448 | 128 | A text field, always empty |
| 0x4C8 | 10 | Bytes 3 and 7 vary; the rest never changed |

Not decoded, on purpose: **difficulty** and **session id**. Some of the unknown bytes above
probably hold them, but nothing else in the files confirms which, so they stay unknown. (The
score limit matching the `realistic` override in 75 replays is a hint about difficulty, not a
decoded field.)

### Binary BLK (settings, results, and the whole .wdb)

The "FAT" layout, first byte `0x01`. Verified because every block decoded ends exactly where
the file says it ends (101 settings blocks, 101 results blocks, 1 index):

```
u8   0x01
uleb names_count, uleb names_size, names_size bytes of NUL-terminated names
uleb blocks_count, uleb params_count, uleb data_size, data_size bytes of value data
params_count x { u32: name index (low 24 bits) | type (top 8 bits); u32: value }
blocks_count x { uleb name (0 = none, else names[n-1]); uleb param count;
                 uleb child count; uleb first child index (only if child count > 0) }
```

Block 0 is the root; params are handed out to blocks in block order; a block's children are
consecutive blocks. Value types seen: 1 string (offset into the data; if the top bit is set it
is an index into the name list instead, seen in 4 settings blocks), 2 int32, 3 float32, 9 bool.
Any other type is kept as `{ type: 'unknown', code, raw }` with a warning. Other first bytes
(other BLK layouts) are refused as "a block layout this reader doesn't know yet".

### Results block

Verified on 101:

- Root: `status` (`success` 47, `fail` 16, missing 38; its meaning isn't confirmed),
  `timePlayed` (seconds), `authorUserId`, `author`.
- One `player` block per player: `name`, `clanTag`, 16 int counters (`kills`, `groundKills`,
  `humanKills`, `navalKills`, `teamKills`, `aiKills`, `aiGroundKills`, `aiNavalKills`,
  `assists`, `deaths`, `captureZone`, `damageZone`, `score`, `awardDamage`, `missileEvades`,
  `shellIntgerceptions`, the game's own spelling), `userId` (text), `squadId`, `autoSquad`,
  `team`. The same 16 counters in every replay. Summed kills over summed deaths per battle was
  0.73 to 1.59 (median 1.03) across 97 replays, so the counters mean what their names say.
- `authorUserId` matched exactly one `player`, with the same name as `author`, in 101.
- `uiScriptsData/playersInfo/__int_<id>`: `country`, `platform`, `rank`, `mrank`, `tier`,
  `clanId`, `squad`, `team`, `slot`, `wait_time`, `elo`, `scores`, sometimes `fakeName`, plus
  `crafts` (slot -> vehicle id) and `crafts_info` (`array0..n` with `slot`, `name`, `type`,
  `rank`, `mrank`, `rankUnused`). Its `team` and `squad` agreed with the `player` block in 101.
  It can have fewer entries than `player` (35 replays) or ids with no `player` block (3
  replays). Its `name` differed from the `player` name for 36 players, 34 of them flagged
  `fakeName`. Whether `crafts` is the line-up or only the vehicles used isn't confirmed.

### Event stream

One zstd frame (no content size, no checksum) filling the gap between settings and results, in
101. The reader walks the frame's block headers to check its length but never decompresses it:
browsers can't decompress zstd natively, and the decompressed bytes are an undocumented binary
stream. So `events` is not produced. Decoding it would need a zstd decoder in plain JavaScript
and a lot more reverse-engineering; it's the obvious next step if TELEMETRY needs kill-by-kill
detail.

## .wdb (replay index)

One FAT BLK whose root has a `file` block per replay: `fileName`, `fileSize`, `ver`,
`startTime`, `dt_year`, `dt_month`, `dt_day`, `dt_hour`, `dt_min`, `dt_sec`. Checked against the
replays: `fileSize` equals the file's size, `ver` and `startTime` equal the header, and the
`dt_*` fields are `startTime` as local wall-clock time, in 100 of 100 (the 101st entry's replay
was no longer in the folder, so the index can list deleted replays). The replay file name is
not the start time: in the 13 replays compared it was 29 seconds to 34 minutes later.

## The interface (for TELEMETRY)

Import `public/convert/wrpl.js` on its own: it has no dependencies (not even `core.js`) and runs
in browsers and Node 18+. Its refusals are `ReplayError` with a stable `code` (`not-a-replay`,
`truncated`, `damaged`, `unsupported`, `no-results`, `not-an-index`, `empty`, `not-bytes`) and a
plain-words `message`. It never decompresses anything and checks every count and offset
against the file, so a damaged file fails fast instead of hanging. Memory stays a small
multiple of the file: each text value is decoded once (cached by offset), and the text one BLK
hands out, repeats included, is capped at 16 times its data and names plus 64 KB (real files
used at most 2.8 times), so many values pointing at one long text are refused rather than
multiplied. Keys are set as own properties, so names such as `__proto__`, `constructor` or
`toString` come through as ordinary fields.

Changes: 0.1.1 added the text cache and cap, and safe handling of those key names. Output
shape is unchanged from 0.1.0.

| Export | What |
|---|---|
| `PARSER_VERSION` | Semver of the reader. Store it with anything you derive from a replay |
| `parseReplay(bytes)` | Promise of `{ parserVersion, format, meta, settings, players, layout, blocks, unknown, warnings }` |
| `parseReplayHeader(bytes)` | Header and settings only; works on the first 64 KB of a file, for fast indexing |
| `parseReplayIndex(bytes)` | Promise of `{ parserVersion, entries, unknown, warnings }` |
| `replayToRows`, `playersToRows`, `indexToRows`, `toCsv` | Flat rows with stable columns, and CSV text |
| `readBlk`, `blkToObject` | The BLK reader, if you need another BLK file |
| `PLAYER_STAT_KEYS`, `HEADER_SIZE`, `WRPL_MAGIC`, `ReplayError` | Constants |

`players[]` is `{ userId, name, clanTag, team, squadId, autoSquad, isAuthor, stats, info,
crafts }`: `stats` holds the `player` block's int counters by their game names, `info` the
matching playersInfo params (or `null`), `crafts` the `crafts_info` list (or `null`). The
recording player is the one with `isAuthor: true`.

Versioning promise:

- **Patch** (0.1.x): fixes; nothing in the output changes shape.
- **Minor** (0.x.0): only additions, such as a newly decoded field moving out of `unknown`
  into `meta`, or `events` appearing. Existing fields keep their names and meaning.
- **Major**: a field is renamed, removed or changes meaning. TELEMETRY should check the major
  version and re-parse its stored replays after an upgrade instead of mixing parser versions.

TELEMETRY should key on `meta.startTime` plus `meta.authorUserId` (one replay per battle per
player), read the player's own numbers from the `isAuthor` entry, and treat `meta.status`
as optional. If a game update adds `player` fields they appear in `stats` automatically; if
the header layout changes, `format.version` will be new, and the reader's checks (settings size,
results offset, zstd frame) should refuse the file or warn rather than return wrong numbers.
Running the reader's tests with `CONVERT_REAL_REPLAYS` pointing at the replay folder after a
game update is the quick way to find out.
