# JS SPEC // CONVERT

A local file converter and archive manager for Windows and the web. Browse ZIPs and RARs, make ZIPs, resize video, and convert images, spreadsheets, text and War Thunder replays. **Files stay on your device.**

- **Windows users** can start with the [portable EXE](#portable-windows-app). The [quick guide](desktop/Start-here.txt) covers Explorer shortcuts, archives and video.
- **Video quality** lets you turn a 4K clip into a 1080p copy, for example. [See video settings](#video-quality).
- **Drop, choose or paste** files (a copied picture or some text works too), up to 100 MB per standard input and 512 MB to open an archive. Video has its own limits.
- **Pick what to convert to.** CONVERT works out what each file is from its first bytes and its name, and only offers what makes sense. If it guessed wrong (a CSV saved as `.txt`), pick the right kind next to the file's name.
- **Options** where they matter: size and quality for pictures, delimiters and headers for tables, indentation, line endings and so on. Your choices are remembered on this device.
- **Download** each result, **Share** it (on a phone), or **Download all** as one `.zip`.
- **Open zips and RARs**: drop one and see every file inside, with its folder and size. Pick some (or all) and download them, one file as it is or several as a zip. **Make a zip** of any files you drop. See [Zips and RARs](#zips-and-rars).
- Every result says **what changed**, in plain words: "Resized from 4032x3024 to 1600x1200.", "1 cell started with = and is marked as text so Excel won't run it.", "Left out 1 link that wasn't safe."
- **Works offline** once opened, and installs as an app on the PC or the iPhone's Home Screen.

The web app runs from source with Node.js alone. Only developers building the optional EXE need Go.

JS SPEC // CONVERT is part of **JS Spec**, a family of small local apps by [Jessplayz2021](https://github.com/Jessplayz2021). It's [js-spec-idm#179](https://github.com/Jessplayz2021/js-spec-idm/issues/179), and its War Thunder replay reader is the shared parser for JS SPEC // TELEMETRY ([js-spec-idm#180](https://github.com/Jessplayz2021/js-spec-idm/issues/180)).

## Portable Windows app

On Windows 10 or 11 (Intel or AMD x64), double-click **JS-SPEC-Convert.exe**. It opens a dedicated Edge window with a fallback to your default browser. There is no installer, registry change or separate runtime to set up. Local builds are unsigned, so Windows may warn about an unknown publisher.

- **Open from Explorer** by dropping one local ZIP or RAR on the EXE or using **Open with**. For a right-click shortcut, open `shell:sendto` with Win+R and put a shortcut to the EXE there. Removing that shortcut undoes the menu change.
- **Close the last window** to stop the launcher after a short delay. Run the EXE each time. Bookmarking its temporary address won't work. Download results before closing. Browser preferences can reset between launches.
- **Privacy**. Each launch binds a fresh port on `127.0.0.1`. The browser reads the embedded app and holds a local connection open for the lifetime of the window. No service worker or Tailscale settings are used. If you open an archive from Explorer, the launcher checks its type and size, then hands that file to the page over loopback with a one-time key. No HTTP request can supply a disk path. Files picked in the app stay in the browser.

## Run the web app

You need [Node.js](https://nodejs.org/) **22 or newer**. Double-click **`START-CONVERT.bat`**, or:

```text
node server.mjs          # http://127.0.0.1:4194
node server.mjs --demo   # the same page on http://127.0.0.1:4204
```

CONVERT keeps nothing, so the demo only differs in its port and its banner.

## What it converts

The format map covers 58 conversions in three groups. Video and archives have dedicated controls.

### Video quality

Choose **Video quality**, or drop up to 20 videos together into Convert. Choose **Original**, **4K (2160p)**, **1440p**, **1080p**, **720p**, **480p** or **360p**, then **Smaller file**, **Balanced** or **High**. The defaults are 1080p and Balanced when the source is large enough. The short edge sets the size for both landscape and portrait. For one clip, presets that would enlarge it are disabled. In a batch each source is capped at its original size.

**File size** aims to keep each clip under 5 to 250 MB. CONVERT works out the bitrate from the clip's length, and your quality setting is the most it uses. The browser does the compressing, so the result can't be exact. If the first export is over, it goes again once at a lower bitrate, and tells you if that one is over too.

**Keep sound** is on by default. Export to MP4 or WebM, depending on which codecs the browser supports. Choose **Export video**, keep the window visible, then **Download** the new copy. The standard export plays and records each clip in real time, up to 30 fps. Timing and frame rate can vary under load. The size shown is an estimate. Video input streams from your file without the normal 100 MB cap. Output is held in memory and limited to 512 MB. Extra audio tracks, subtitles, HDR and metadata may be lost. Use **Stop** to discard an export in progress.

**Batch** processes one clip at a time. The settings apply to every clip, and the preview and estimate refer to the first playable one. Each success has a numbered download. Failed files show an error and the next clip runs. The 512 MB output limit covers the whole batch. Stop keeps finished downloads. Save them before replacing the selection or exporting again.

**Fast export** is optional on browsers with WebCodecs. Select WebM, turn off **Keep sound**, then choose **Fast export**. This plays the video at twice the normal speed and encodes silent VP8 using the original timeline, so the result still plays at normal speed. Actual speed and smoothness depend on the machine. It can drop frames, especially on large clips or under load. Use standard export for MP4, audio, unsupported fast codecs or smoother motion. Neither mode sends video to a server.

### Images

From PNG, JPEG, WebP, GIF, BMP, ICO, SVG and AVIF to:

| To | Options | Good for |
|---|---|---|
| PNG | file size, resolution, max width/height, allow enlarging | Sharp and lossless, keeps transparency |
| JPEG | file size, quality, background colour, resolution, max width/height | Small photos |
| WebP | file size, quality, resolution, max width/height | Smaller than JPEG, keeps transparency |
| BMP | background colour, resolution, max width/height | Older programs |
| Icon (ICO) | sizes: favicon (16, 32, 48) or all (16 to 256) | Favicons and Windows icons |

**File size** keeps a picture under a limit, from 100 KB to 10 MB. JPEG and WebP lower the quality first, no further than 50, then shrink the picture. PNG is lossless, so it only shrinks. **Resolution** sets the longest side, and the smaller of that and the maximum width or height wins.

- The browser does the drawing (a canvas), so what can be **read** depends on the browser: AVIF needs a recent one. Saving WebP needs Chrome, Edge or Firefox: if a browser would quietly save something else (Safari makes PNG), CONVERT says so instead of mislabelling the file.
- Big shrinks are done in halving steps, so they don't look jagged. Nothing is ever enlarged unless you tick **Allow enlarging**.
- Only the first frame of an animated GIF, APNG or WebP is kept, and the note says so. Photo metadata (EXIF, including location) is never copied.
- An SVG with no size of its own is drawn at 512 pixels on its longer side.
- Pictures over 100 megapixels, or wider or taller than 16384 pixels, are refused with a clear message.

### Data

| From | To |
|---|---|
| CSV, TSV | CSV, TSV, JSON, JSON Lines, YAML, XML, Excel, Markdown table, HTML table, SQL |
| Excel (`.xlsx`) | CSV, TSV, JSON, JSON Lines, YAML, XML, Markdown table, HTML table, SQL |
| JSON, JSON Lines, YAML | each other, and CSV, TSV, XML, Excel, Markdown table, HTML table, SQL |
| XML | JSON, JSON Lines, YAML, CSV, TSV, Excel, Markdown table, HTML table, SQL |
| JSON | **Tidy JSON**: indented (2, 4 or tabs) or minified |
| War Thunder replay (`.wrpl`), replay index (`.wdb`) | JSON, CSV (see [War Thunder replays](#war-thunder-replays)) |

- **CSV** follows RFC 4180: quoted fields, doubled quotes, line breaks inside quotes, CRLF or LF, a byte-order mark. The delimiter (comma, semicolon, tab or pipe) is spotted automatically, or pick it.
- **Numbers.** "Turn numbers into numbers" (on) only changes a cell if the number turns back into exactly the same text, so `007`, `+44 7700 900123`, `1.50`, `1e5` and anything over 15 digits stay as text.
- **Excel formulas are stopped.** A cell starting with `=`, `+`, `-` or `@` could run as a formula when a CSV is opened in Excel. With **Stop formulas running when opened in Excel** (on), CSV and TSV cells like that get a leading apostrophe and Excel cells are marked as text, and the note says how many changed.
- **Nested JSON** flattens to `a.b` columns for tables (an option); lists inside a cell become JSON text. JSON that isn't table-shaped gets a plain refusal for table outputs.
- **XML**: attributes become `@name`, repeated elements become lists. `DOCTYPE` and `ENTITY` declarations are refused rather than expanded (no XXE, no "billion laughs").
- **SQL** comes in two dialects (**SQL for**): PostgreSQL or SQLite (the default: `"names"`, `'` doubled), or MySQL or MariaDB (`` `names` ``, and backslashes doubled too, since MySQL reads `\` as an escape). Text can't break out of its quotes in either; if a value has a backslash and you picked the default, a note says the SQL isn't for MySQL.
- **Excel files** are read and written by CONVERT itself (a workbook is a zip of XML). Shared and inline strings, rich text, numbers and true/false are read, and cells formatted as dates or times come out as `2026-12-14` / `09:30:00` (1904-based workbooks too).
- **Speed**: a 21 MB CSV converts to JSON in about 0.4 s and to Excel in about 1 s.

### Text and documents

| From | To | Options |
|---|---|---|
| Markdown | HTML (a full page with a built-in light/dark style, or just the fragment), plain text | page or fragment, keep pictures from the web |
| HTML | plain text, Markdown | show link addresses |
| Plain text | HTML | as written (`<pre>`) or paragraphs |
| Any file | **Base64** (plain or a `data:` URL, optionally wrapped at 76) | |
| Base64 or a `data:` URL | **Decode Base64**: the file it came from, named by what it turns out to be | |
| Any file | **Hex dump** (like `xxd`), up to 10 MB | dump or plain |
| Any text file | **Tidy text**: line endings (LF or CRLF), trailing spaces, tabs to spaces, a final newline, the byte-order mark | |
| Any text file, or one nothing recognised | **Fix encoding (UTF-8)**: rescues text saved as Windows-1252, ISO-8859-1, UTF-16 or Mac Roman, where `£` shows as `Â£` or `�` | encoding (auto), add a BOM |

**Markdown is made safe.** Raw HTML in the Markdown is shown as text, never run. Links and images keep only `http:`, `https:`, `mailto:` and relative addresses (checked after decoding entities and `%`-escapes, and with invisible characters removed), so `javascript:` in any disguise is left out, with a note. Every attribute is quoted and escaped. A full page gets its own Content-Security-Policy that allows no scripts.

**Pictures from the web are left out** of a Markdown page by default (their description stays, and a note says how many): a picture from another site would tell that site whenever the page is opened. Tick **Keep pictures from the web** to keep them. Links to other sites stay as links.

## Zips and RARs

Zips and RARs (RAR 5, and the older RAR 4) open right in the page, all on this device:

- **Drop, choose or paste one** and it opens: the archive view lists every file with its folder and size, and how many are picked and how big they are together. Every file that can be unpacked starts picked; untick some or use **Select entire archive**. Search and folder navigation preserve selections. **Select only visible files** limits extraction to the current results.
- **Extract to folder** in Edge or Chrome writes selected files into a new, uniquely named subfolder in the directory you approve. Interrupted or blocked extraction can leave partial results there. Use Download if direct folder access is unavailable.
- **ZIP files** packs just the files you choose. **ZIP a folder** preserves paths under the selected folder when your browser supports folder selection. Empty folders are omitted. Choose up to 10,000 files, 100 MB each and 1 GB in total. The browser and Windows launcher open ZIP and RAR inputs up to 512 MB. Larger archives created here require a separate reader. Archives above 100 MB are for browsing and extraction only. Their bytes stay out of ordinary conversions. The archive worker reads the input in memory, so larger archives require sufficient RAM. The limits on unpacked size, path checks and checksums are unchanged.
- **Download selected** gives one file as it is, or several as one zip that keeps their folders (so a RAR comes out as a zip). Each file also has its own download button. Big archives show their progress, and **Stop** stops them; the unpacking runs in a worker (`public/archive-worker.js`), so the page never freezes.
- **Notes in plain words**: files locked with a password, links (shortcuts) and empty folders left out, names changed to be safe, a file with no checksum to check against.
- **Refusals** say why: password-protected archives, archives in parts (`.part1.rar`, `.z01`), the kinds that can't be read yet, damaged files and zip bombs (see [How it's kept safe](#how-its-kept-safe)).
- **Make a zip** of any files you drop or choose (one file works too), next to the conversions: `photo.zip` for one file, `files.zip` for several. Repeated names get " (2)".
- Excel workbooks are zips inside, but they keep converting as data, and other Office files (`.docx`, `.pptx`, OpenDocument) stay plain files. An archive is known by its first bytes, never by its name.

**RARs are opened, never made.** RAR's licence forbids writing a RAR-compatible archiver, so the only archives CONVERT writes are zips.

## War Thunder replays

CONVERT reads War Thunder's replay files (`.wrpl`, in `%LOCALAPPDATA%\WarThunder\Replays`) and the folder's index (`replays.wdb`), and turns them into JSON or CSV:

- **Replay → JSON**: the map, mission, start time, time and score limits, the game version, how long you played, and **every player**: name, clan tag, team, squad, country, rank, vehicles and 16 score counters (kills, deaths, score, assists, captures and so on).
- **Replay → CSV**: one row per replay with your scores (drop a whole folder's worth and **Download all**: the columns line up, so they stack into one sheet), or one row per player.
- **Index → JSON / CSV**: every replay the index lists, with its size, version and start time.

**Only what's verified.** Each field was checked across 101 real replays and their index before it was decoded. Anything not understood yet is reported as unknown (with where it is in the file), never guessed. The battle's event stream itself (the moment-by-moment record) isn't decoded yet. The details, and what's still unknown, are in [`docs/wrpl-format.md`](docs/wrpl-format.md).

**One parser for two apps.** `public/convert/wrpl.js` depends on nothing and runs in a browser or in Node. It has a version number (`PARSER_VERSION`, now `0.1.1`) and its own error type with stable codes, so JS SPEC // TELEMETRY can import the same file rather than have a second parser.

**Privacy.** Replays hold other players' names and chat. They're read on your device and never sent anywhere. This repository holds none: the tests build fake replays with made-up names, and `.gitignore` refuses `.wrpl` and `.wdb` files.

## Phone (Tailscale)

CONVERT only listens on `127.0.0.1`. Your phone reaches it through your own [Tailscale](https://tailscale.com/) tailnet, like the rest of the family, with the same shared settings file (`%USERPROFILE%\.jsspec\remote.json`):

```text
tailscale serve --bg --https=4194 http://127.0.0.1:4194
```

Then open `https://your-pc.your-tailnet.ts.net:4194/` on the phone and **Share → Add to Home Screen**. Use `serve`, never `funnel`. To turn it off: `tailscale serve --https=4194 off`.

Because conversions happen in the phone's own browser, a photo converted on the phone never travels to the PC either. Once the app has opened once, it keeps working even when the PC is off: the page is saved on the phone (below), and it needs nothing else.

## Install as an app

`manifest.webmanifest`, an `apple-touch-icon` and the `apple-mobile-web-app-*` tags make it installable; on iPhone Safari a one-time tip says how. A small service worker (`public/sw.js`, after QUOTES's and COUNCIL's) keeps a copy of the page itself (HTML, CSS, scripts, icons) and nothing else. The page goes to the network first, so an update shows straight away; the server stamps `sw.js` with a hash of the page's files, so a new version replaces the saved copy by itself. The icons are drawn by `node tools/make-icons.mjs` (`npm run icons`); a test checks the PNGs still match.

## How it's kept safe

These checks cover the Node web app. The [portable launcher](#portable-windows-app) uses its own loopback server and desktop session module.

1. **Your files stay in the browser.** The server has no route that takes a file: anything but `GET` or `HEAD` gets 405 "CONVERT takes no uploads" without its body being read. The page's scripts make one request, to `/health`, for the version number; a test checks that no script uses `fetch` for anything else, `XMLHttpRequest`, `WebSocket`, `sendBeacon` or `EventSource`.
2. **This PC, or your own login.** Every request needs `Host: 127.0.0.1:4194` or `localhost:4194` on a loopback connection with no proxy headers, or the tailnet name from `remote.json` through Tailscale Serve with an allowed `Tailscale-User-Login` (others get 403 "This app is private."); anything else gets 421. Request targets that aren't a plain `/path` get 421 too. These are the family's rules, in `lib/remote.mjs`, copied unchanged from QUOTES.
3. **Only the page's own files are served**, from a fixed list (`STATIC` in `server.mjs`); a test checks it matches `public/` exactly.
4. **A strict Content-Security-Policy** on every answer: `default-src 'self'`, no inline script or style, `connect-src 'self'`, `frame-ancestors 'none'`, `form-action 'none'`, `object-src 'none'`. `img-src` also allows `blob:`, for previews of converted pictures and for drawing SVGs. `media-src` permits local video blobs.
5. **No `innerHTML`.** The page builds everything with `textContent`, so a file's name or contents (an archive's file names too) can never become markup; a test scans every page script for it.
6. **Hostile files fail safely.** Excel reading caps the total unpacked size (200 MB) and the number of entries, checks every checksum, and refuses `..` paths; the archive engine (zip and RAR, `public/convert/archive.js`) checks what every archive claims before unpacking (1 GB in all, 10,000 entries, a size-to-claim ratio that catches bombs), never grows output past a claimed size, turns every name into a safe relative path, and refuses passwords and archives in parts with a plain message; XML refuses entity declarations; Markdown and HTML nesting is capped; the replay reader refuses impossible sizes, loops and repeated text past a budget without allocating them; tables and workbooks refuse sizes that would run a browser out of memory (over 20 million cells, or 100 million characters in one sheet). An independent review threw attack files at every reader; each fix has a regression test. The tests throw truncated, oversized and randomly damaged files at each of them.
7. **127.0.0.1 only**, no shell, no child processes.

## JS SPEC hub

Add this to the hub's `apps.json`:

```json
{
  "id": "convert",
  "name": "JS SPEC // CONVERT",
  "tag": "File converter",
  "description": "Images, data, text and War Thunder replays, converted in your browser.",
  "about": "Drop files, pick what they should become, download. 58 conversions, all done on this device: nothing is uploaded, not even to the PC.",
  "icon": "app",
  "accent": "#fcd34d",
  "folder": "../js-spec-convert",
  "start": "node server.mjs",
  "requires": "server.mjs",
  "launcher": "START-CONVERT.bat",
  "url": "http://127.0.0.1:4194/",
  "health": "/health",
  "summary": { "path": "/api/summary", "kind": "generic" },
  "widget": { "path": "/api/summary", "kind": "generic" }
}
```

`GET /api/summary` counts the conversions, never anything about a file:

```json
{ "app": "JS SPEC // CONVERT", "headline": "58 conversions, all done in your browser", "conversions": 58,
  "items": [{ "label": "Images", "value": "5" }, { "label": "Data", "value": "43" }, { "label": "Text", "value": "10" }] }
```

## Settings

| Setting | Default | |
|---|---|---|
| `PORT` | 4194 (demo 4204) | |
| `HOST` | `127.0.0.1` | anything else is refused |
| `JSSPEC_REMOTE` | `~/.jsspec/remote.json` | the shared Tailscale settings |
| `CONVERT_DEMO=1` | | the same as `--demo` |

## Development

### Build and test the optional Windows app

Use Node.js 22+ and a supported Go toolchain (minimum Go 1.24). The first build downloads the icon compiler pinned in `desktop/go.mod`. The executable uses the Go standard library and embeds the same asset list, security headers and JS SPEC icon as the site. The build works on Windows and cross-compiles from Linux.

```text
npm run build:windows
cd desktop
go test ./...
go vet ./...
```

The build generates the embedded assets used by the Go tests. Repeat it after editing web files. Find the GUI executable, SHA-256 checksum and licences in `dist/`. Distribute the notices with the EXE and include `desktop/Start-here.txt` for the quick guide. Generated files stay out of Git.

For a Windows smoke test, launch the EXE from a path with spaces, open a ZIP and a RAR from Explorer, search and extract a subset into a temporary directory. ZIP a folder with two identically named files under different subfolders and check both paths. Export a short 4K clip to 1080p, then check picture and sound. Refresh the window, close it and verify that the process exits after eight seconds.

### Web app and shared modules

```text
npm test              # node:test: the server, the core, every converter, the page's helpers, the PWA
npm run icons         # redraw public/icons after changing tools/make-icons.mjs
```

The converters live in `public/convert/`, one module per family (`image.js`, `data.js`, `text.js`, `games.js`), each exporting a `converters` list. `core.js` defines what a converter is (`id`, `group`, `from`, `to`, `label`, `hint`, `options`, `run()`), detects file kinds and checks every converter when `index.js` loads them: a broken one stops the page loading, with the reason. To add a format, add a converter to a family (or a new family to `index.js`), add any new file to `STATIC` in `server.mjs` and `SHELL` in `public/sw.js` (tests check both), and test it in `tests/`. Archives aren't converters: the page opens them with `public/convert/archive.js` directly, through `public/archive-view.js` (the archive view's logic and jobs, tested in Node) and `public/archive-worker.js` (which runs those jobs off the page's thread).

The archive tests use small synthetic archives in `tests/fixtures/archives/` (RAR 4 samples from libarchive; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)). To remake them on Windows with WinRAR installed: `node tools/make-archive-fixtures.mjs --libarchive <a libarchive checkout>` (it checks every RAR with UnRAR.exe and rewrites `manifest.json`, the SHA-256 of what each must unpack to).

`CONVERT_REAL_REPLAYS=<folder>` runs one extra test against real replays on this PC (read-only, prints nothing personal); without it, that test is skipped.

## Licence

MIT. See [LICENSE](LICENSE). The RAR reader is ported from libarchive (BSD 2-Clause): see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). CONVERT reads RAR archives but never writes them.
