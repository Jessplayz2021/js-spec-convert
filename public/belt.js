// The baggage scanner's drawing and the departure board's flaps. Every file on the belt is a
// suitcase: painted on the outside, X-rayed on the inside, and app.css sweeps one over the other.
// Built as DOM nodes with attributes only, so a file's name can't become markup.

const NS = 'http://www.w3.org/2000/svg';
const GREEN = '#3ddc84';
const BLUE = '#3f8bff';
const ORANGE = '#ff9a2e';
const FLOOR = 511; // the top of the belt, in a 1050 x 600 picture
const SIZES = [[280, 222], [336, 232], [256, 210]];
const PAINT = {
  image: ['#d8432f', '#8e2416', '#c03724'],
  data: ['#e0a526', '#8f6510', '#8a4f1d'],
  text: ['#4d7a3a', '#2c4a20', '#3d642d'],
  replay: ['#7a4fa3', '#472b63', '#643d88'],
  archive: ['#2c6f73', '#17474a', '#174f53'],
};
/** What rides the belt before any file is dropped. */
export const SAMPLE = Object.freeze([{ family: 'image', label: 'PNG' }, { family: 'archive', label: 'ZIP' }, { family: 'data', label: 'XLSX' }]);

function s(tag, attrs = {}, ...kids) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...kids);
  return node;
}
const box = (x, y, width, height, colour, fill = 0.3) => s('rect', { x, y, width, height, rx: 4, fill: colour, 'fill-opacity': fill, stroke: colour, 'stroke-width': 3.5 });
const line = (d, colour, width = 3.5, more = {}) => s('path', { d, stroke: colour, 'stroke-width': width, fill: 'none', ...more });

/** A small picture (hills) or page (lines) for inside a case. */
function item(x, y, w, h, colour, page) {
  const g = s('g', {}, box(x, y, w, h, colour));
  if (page) for (let at = y + 15; at < y + h - 8; at += 13) g.append(line(`M${x + 9} ${at}h${w - 18}`, colour, 3));
  else g.append(s('path', { d: `M${x + 5} ${y + h - 5}l${w * 0.35} ${-h * 0.5}l${w * 0.2} ${h * 0.25}l${w * 0.33} ${h * 0.25}z`, fill: colour }));
  return g;
}

const INSIDE = {
  image: (w, h) => [
    box(36, 36, w - 72, h - 72, GREEN, 0.14),
    s('path', { d: `M38 ${h - 38}l${w * 0.21} -80 ${w * 0.14} 46 ${w * 0.1} -30 ${w * 0.27} 64z`, fill: GREEN, 'fill-opacity': 0.5, stroke: GREEN, 'stroke-width': 3.5 }),
    s('circle', { cx: w - 82, cy: 74, r: 16, fill: GREEN, 'fill-opacity': 0.5, stroke: GREEN, 'stroke-width': 3.5 }),
  ],
  data: (w, h) => Array.from({ length: 20 }, (_, i) => box(26 + (i % 4) * ((w - 52) / 4), 25 + Math.floor(i / 4) * ((h - 50) / 5), (w - 52) / 4, (h - 50) / 5, BLUE, i < 4 ? 0.6 : 0.2)),
  text: (w, h) => [item(30, 28, (w - 80) / 2, h - 56, ORANGE, true), item(50 + (w - 80) / 2, 28, (w - 80) / 2, h - 56, ORANGE, true)],
  replay: (w, h) => [
    box(30, 32, w - 60, h - 64, BLUE, 0.14),
    ...Array.from({ length: 7 }, (_, i) => box(42 + i * ((w - 84) / 7), 42, 14, 12, BLUE, 0.7)),
    s('path', { d: `M${w / 2 - 24} ${h / 2 - 26}l54 34-54 34z`, fill: GREEN, 'fill-opacity': 0.6, stroke: GREEN, 'stroke-width': 3.5, 'stroke-linejoin': 'round' }),
  ],
  archive: (w, h) => {
    const u = (w - 80) / 3;
    const top = (h - 66) * 0.45;
    const low = h - 66 - top;
    return [
      item(26, 28, u, top, GREEN), item(36 + u, 28, u, low, BLUE, true), item(46 + u * 2, 28, u, top, GREEN),
      item(26, 38 + top, u, low, ORANGE, true), item(36 + u, 38 + low, u, top, GREEN), item(46 + u * 2, 38 + top, u, low, ORANGE, true),
      line(`M${w - 24} 26v${h - 52}`, BLUE, 7, { 'stroke-dasharray': '7 6' }),
    ];
  },
};
const OUTSIDE = {
  image: (w, h, c) => Array.from({ length: Math.floor((w - 38) / 32) }, (_, i) => line(`M${28 + i * 32} 6v${h - 12}`, c, 7)),
  data: (w, h, c) => [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => s('path', { d: `M${x} ${y ? h - 46 : 46}v${y ? 24 : -24}Q${x} ${y} ${x ? w - 22 : 22} ${y}h${x ? -24 : 24}Q${x ? w - 40 : 40} ${y ? h - 40 : 40} ${x} ${y ? h - 46 : 46}z`, fill: c })),
  text: (w, h, c) => [line(`M3 ${h * 0.3}H${w - 3}M3 ${h * 0.7}H${w - 3}`, c, 18)],
  replay: (w, h, c) => [line(`M3 ${h * 0.24}H${w - 3}`, c, 26), line(`M3 ${h * 0.42}H${w - 3}`, c, 8)],
  archive: (w, h, c) => [line(`M${w * 0.22} 3v${h - 6}M${w * 0.78} 3v${h - 6}`, c, 20), line(`M3 ${h * 0.8}H${w - 3}`, c, 5)],
};

function suitcase({ family, label }, [w, h], x, xray) {
  const [paint, edge, trim] = PAINT[family] ?? PAINT.text;
  const dark = xray ? BLUE : '#1a2026';
  const g = s('g', { transform: `translate(${x} ${FLOOR - h - 20})` },
    s('path', { d: `M${w * 0.36} 0v-28q0-12 12-12h${w * 0.28 - 24}q12 0 12 12V0`, fill: 'none', stroke: dark, 'stroke-width': 10 }));
  const shell = (more) => s('rect', { width: w, height: h, rx: 22, ...more });
  if (xray) {
    g.append(shell({ fill: ORANGE, 'fill-opacity': 0.2, stroke: ORANGE, 'stroke-width': 6 }),
      s('rect', { x: 12, y: 12, width: w - 24, height: h - 24, rx: 13, fill: 'none', stroke: ORANGE, 'stroke-opacity': 0.55, 'stroke-width': 3 }),
      ...(INSIDE[family] ?? INSIDE.text)(w, h));
  } else {
    const wide = Math.max(92, label.length * 28 + 30);
    const text = s('text', { x: w / 2, y: h / 2 + 15, 'text-anchor': 'middle', 'font-size': 42, 'font-weight': 800, fill: '#0f1a22' });
    text.textContent = label;
    g.append(shell({ fill: paint }), ...(OUTSIDE[family] ?? OUTSIDE.text)(w, h, trim), shell({ fill: 'none', stroke: edge, 'stroke-width': 4 }),
      s('g', { transform: `rotate(-7 ${w / 2} ${h / 2})` }, s('rect', { x: (w - wide) / 2, y: h / 2 - 31, width: wide, height: 62, rx: 8, fill: '#fff4d2', stroke: '#0f1a22', 'stroke-width': 4 }), text));
  }
  g.append(s('rect', { x: w / 2 - 21, y: -7, width: 42, height: 16, rx: 3, ...(xray ? { fill: 'none', stroke: BLUE, 'stroke-width': 4 } : { fill: '#c9d1d6' }) }));
  for (const cx of [26, w - 26]) g.append(s('circle', { cx, cy: h + 9, r: 11, fill: dark }));
  return g;
}

/** Fills the two pictures (the painted one and the X-ray) with up to three { family, label } cases. */
export function drawBelt(paintedSvg, xraySvg, bags) {
  const sizes = bags.length === 1 ? [SIZES[1]] : SIZES;
  const used = bags.reduce((n, _, i) => n + sizes[i][0], 0);
  const gap = (1050 - used) / (bags.length + 1);
  for (const svg of [paintedSvg, xraySvg]) {
    const xray = svg === xraySvg;
    const riding = s('g', { class: 'bags' });
    let x = gap;
    bags.forEach((bag, i) => { riding.append(suitcase(bag, sizes[i], x, xray)); x += sizes[i][0] + gap; });
    // The belt runs well past both edges, so a wide window never shows its ends.
    const belt = [s('rect', { x: -900, y: FLOOR, width: 2850, height: 20, fill: xray ? '#2c5fa8' : '#39444d', 'fill-opacity': xray ? 0.35 : 1 })];
    const roll = s('g', { class: 'roll' });
    for (let at = -900; at < 1950; at += 35) roll.append(line(`M${at} ${FLOOR}l-12 20`, xray ? '#2c5fa8' : '#1c242a', 5));
    belt.push(roll);
    if (!xray) {
      belt.push(s('rect', { x: -900, y: FLOOR + 20, width: 2850, height: 200, fill: '#161c21' }));
      for (let cx = -890; cx < 1950; cx += 71) belt.push(s('circle', { cx, cy: FLOOR + 44, r: 11, fill: '#4b5963' }), s('circle', { cx, cy: FLOOR + 44, r: 4, fill: '#161c21' }));
    }
    svg.replaceChildren(riding, ...belt);
  }
}

/** "a-very-long-holiday-photo.jpeg" -> "a-very-lo….jpeg": the ending stays readable. */
export function fitName(name, max) {
  const chars = [...name];
  if (chars.length <= max) return name;
  const dot = chars.lastIndexOf('.');
  const tail = dot > 0 && chars.length - dot <= max / 2 ? chars.slice(dot) : [];
  return [...chars.slice(0, max - tail.length - 1), '…', ...tail].join('');
}

/** Writes text on a row of flaps, flipping only the ones that change. Screen readers get plain text. */
export function setFlaps(node, text, count, shown = fitName(text, count)) {
  const chars = [...shown.toUpperCase()].slice(0, count);
  if (!node.firstChild) {
    const tiles = document.createElement('span');
    tiles.className = 'tiles';
    tiles.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < count; i++) tiles.append(document.createElement('i'));
    const plain = document.createElement('span');
    plain.className = 'sr-only';
    node.append(tiles, plain);
  }
  if (node.lastChild.textContent !== text) node.lastChild.textContent = text;
  [...node.firstChild.children].forEach((tile, i) => {
    const next = chars[i] ?? ' ';
    if (tile.textContent === next) return;
    const flip = tile.textContent !== '';
    tile.textContent = next;
    if (!flip) return;
    tile.classList.remove('flip');
    void tile.offsetWidth; // restarts the flip
    tile.classList.add('flip');
  });
}
