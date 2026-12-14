// JS SPEC // CONVERT - every converter, from the three families (War Thunder replays count as data), checked once when this loads.
// The page asks it "what can this file become?"; the server only counts them for the hub.

import { KINDS, checkConverter, takesKind } from './core.js';
import { converters as image } from './image.js';
import { converters as data } from './data.js';
import { converters as text } from './text.js';
import { converters as games } from './games.js';

function collect(...lists) {
  const all = lists.flat();
  const problems = all.flatMap(checkConverter);
  const ids = all.map((c) => c.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) problems.push(`duplicate converter ids: ${[...new Set(dupes)].join(', ')}`);
  if (problems.length) throw new Error(`Broken converters:\n  ${problems.join('\n  ')}`);
  return Object.freeze(all);
}

export const CONVERTERS = collect(image, data, text, games);

/** Converters that take this kind of file, in their families' order (see takesKind in core.js). */
export function convertersFor(kind) {
  if (!(kind in KINDS)) return [];
  return CONVERTERS.filter((c) => takesKind(c, kind));
}

/** The kinds a person may pick under "Read it as": every kind something can read, by group. */
export function readableKinds() {
  const kinds = new Set(CONVERTERS.flatMap((c) => c.from));
  return Object.keys(KINDS).filter((k) => kinds.has(k));
}

export function converterById(id) {
  return CONVERTERS.find((c) => c.id === id) ?? null;
}
