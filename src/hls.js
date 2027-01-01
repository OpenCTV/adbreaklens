// Reads HLS playlists (draft-pantos-hls-rfc8216bis-22) and the asset lists of
// HLS interstitials. Every tag and value keeps its line. Nothing is judged
// here: a malformed tag is kept as it was written, for the checks to report.

import { InputError } from './mpd.js';

const MAX_PLAYLIST = 16e6;
const MAX_DEPTH = 100;
const INTERSTITIAL = 'com.apple.hls.interstitial';

const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const DATE = /^(\d{4})-(\d\d)-(\d\d)[Tt ](\d\d):(\d\d):(\d\d)(?:[.,](\d+))?(?:[Zz]|([+-])(\d\d)(?::?(\d\d))?)?$/;

const start = (text) => text.replace(/^\uFEFF/, '').slice(0, 1000).trimStart();
export const isPlaylist = (text) => start(text).startsWith('#EXTM3U');
export const isJson = (text) => /^[{[]/.test(start(text));

/** An unsigned decimal number as HLS writes it, or undefined. */
export const number = (text) => (text !== undefined && text.length < 100 && NUMBER.test(text) ? Number(text) : undefined);

/** Seconds since 1970, or undefined. A date without a zone is UTC. */
export function parseDate(text) {
  const m = text === undefined || text.length > 60 ? null : DATE.exec(text);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const [zoneHours, zoneMinutes] = [Number(m[9] ?? 0), Number(m[10] ?? 0)];
  const at = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d || h > 23 || mi > 59 || s > 59 || zoneHours > 23 || zoneMinutes > 59) return undefined;
  const zone = (zoneHours * 60 + zoneMinutes) * 60 * (m[8] === '-' ? -1 : 1);
  return at.getTime() / 1000 - zone + Number(`0.${(m[7] ?? '0').slice(0, 6)}`);
}

/** Splits NAME=value,NAME="quoted, value" into [{ name, raw, quoted, value, line }]. */
export function parseAttributes(text, line) {
  const out = [];
  let pos = 0;
  while (pos < text.length) {
    let eq = pos;
    while (eq < text.length && text[eq] !== '=' && text[eq] !== ',') eq++;
    if (text[eq] !== '=') {
      pos = eq + 1;
      continue;
    }
    const name = text.slice(pos, eq);
    const quoted = text[eq + 1] === '"';
    const close = quoted ? text.indexOf('"', eq + 2) : -1;
    const comma = quoted && close < 0 ? -1 : text.indexOf(',', quoted ? close : eq + 1);
    const end = comma < 0 ? text.length : comma;
    const raw = text.slice(eq + 1, quoted && close >= 0 ? close + 1 : end);
    out.push({ name, raw, quoted, value: quoted ? raw.slice(1, close >= 0 ? -1 : undefined) : raw, line });
    pos = end + 1;
  }
  return out;
}

class Tag {
  constructor(name, value, line, index, segment) {
    Object.assign(this, { name, value, line, index, segment });
  }
  get attributes() {
    this.parsed ??= parseAttributes(this.value ?? '', this.line);
    return this.parsed;
  }
  attr(name) {
    return this.attributes.find((a) => a.name === name);
  }
}

/** All EXT-X-DATERANGE tags with one ID. The first value of each attribute counts. */
class DateRange {
  constructor(id) {
    this.id = id;
    this.tags = [];
    this.attributes = new Map();
    this.conflicts = new Map();
  }
  add(tag) {
    this.tags.push(tag);
    for (const a of tag.attributes) {
      const first = this.attributes.get(a.name);
      if (!first) this.attributes.set(a.name, a);
      else if (first.raw !== a.raw && !this.conflicts.has(a.name)) this.conflicts.set(a.name, a);
    }
  }
  get(name) {
    return this.attributes.get(name);
  }
  date(name) {
    const a = this.get(name);
    return a?.quoted ? parseDate(a.value) : undefined;
  }
  seconds(name) {
    const a = this.get(name);
    return a && !a.quoted ? number(a.raw) : undefined;
  }
  get line() {
    return this.tags[0].line;
  }
  get start() {
    return this.date('START-DATE');
  }
  get end() {
    return this.date('END-DATE');
  }
  get isInterstitial() {
    return this.get('CLASS')?.value === INTERSTITIAL;
  }
}

/** Dates come from EXT-X-PROGRAM-DATE-TIME. The segments next to a dated one follow from EXTINF. */
function placeSegments(segments) {
  segments.forEach((s, i) => {
    const prev = segments[i - 1];
    s.start = s.date ?? (!s.discontinuity && prev?.start !== undefined && prev.duration !== undefined ? prev.start + prev.duration : undefined);
  });
  for (let i = segments.length - 2; i >= 0; i--) {
    const [s, next] = [segments[i], segments[i + 1]];
    if (s.start === undefined && next.start !== undefined && !next.discontinuity && s.duration !== undefined) s.start = next.start - s.duration;
  }
}

/**
 * `current` holds the EXT-X-KEY and EXT-X-MAP that apply until another one is
 * written. Tags with the same value get the same `state`, a number, so that
 * long values are not compared again for every segment.
 */
function makeSegment(uri, line, tags, current) {
  const find = (name) => tags.find((t) => t.name === name);
  for (const t of tags) {
    if (t.name !== 'EXT-X-KEY' && t.name !== 'EXT-X-MAP') continue;
    const value = t.value?.trim();
    if (!current.states.has(value)) current.states.set(value, current.states.size);
    t.state = current.states.get(value);
    current[t.name === 'EXT-X-KEY' ? 'key' : 'map'] = t;
  }
  const written = find('EXT-X-PROGRAM-DATE-TIME');
  return {
    uri,
    line,
    duration: number(find('EXTINF')?.value?.split(',', 1)[0].trim()),
    discontinuity: find('EXT-X-DISCONTINUITY'),
    discontinuities: tags.filter((t) => t.name === 'EXT-X-DISCONTINUITY').length,
    hasDate: Boolean(written),
    date: parseDate(written?.value?.trim()),
    dateLine: written?.line,
    byteRange: find('EXT-X-BYTERANGE')?.value?.trim(),
    gap: Boolean(find('EXT-X-GAP')),
    key: current.key,
    map: current.map,
  };
}

function rangesOf(tags) {
  const byId = new Map();
  const out = [];
  for (const tag of tags) {
    const id = tag.attr('ID')?.value || undefined;
    let range = id === undefined ? undefined : byId.get(id);
    if (!range) {
      range = new DateRange(id);
      out.push(range);
      if (id !== undefined) byId.set(id, range);
    }
    range.add(tag);
  }
  return out;
}

const integer = (tag) => (/^\s*\d{1,15}\s*$/.test(tag?.value ?? '') ? Number(tag.value) : undefined);

export function parsePlaylist(text, url) {
  if (text.length > MAX_PLAYLIST) throw new InputError(`This is larger than ${MAX_PLAYLIST / 1e6} MB, too large for a playlist.`);
  if (!isPlaylist(text)) throw new InputError('This is not an HLS playlist. It should start with #EXTM3U.');
  const pl = { url, tags: [], segments: [], references: [], named: new Map() };
  let pending = [];
  const current = { states: new Map() };
  text.replace(/^\uFEFF/, '').split('\n').forEach((full, i) => {
    const line = full.endsWith('\r') ? full.slice(0, -1) : full;
    if (line.startsWith('#EXT')) {
      const colon = line.indexOf(':');
      const tag = new Tag(colon < 0 ? line.slice(1) : line.slice(1, colon), colon < 0 ? undefined : line.slice(colon + 1), i + 1, pl.tags.length, pl.segments.length);
      pl.tags.push(tag);
      pending.push(tag);
      if (!pl.named.has(tag.name)) pl.named.set(tag.name, []);
      pl.named.get(tag.name).push(tag);
    } else if (!line.startsWith('#') && line.trim()) {
      const uri = line.trim();
      if (pending.some((t) => t.name === 'EXT-X-STREAM-INF')) pl.references.push({ uri, line: i + 1 });
      else pl.segments.push(makeSegment(uri, i + 1, pending, current));
      pending = [];
    }
  });

  const all = (name) => pl.named.get(name) ?? [];
  pl.all = all;
  pl.isMultivariant = pl.references.length > 0 || all('EXT-X-I-FRAME-STREAM-INF').length > 0;
  for (const tag of [...all('EXT-X-MEDIA'), ...all('EXT-X-I-FRAME-STREAM-INF')]) {
    const uri = tag.attr('URI')?.value;
    if (uri) pl.references.push({ uri, line: tag.line, isRendition: tag.name === 'EXT-X-MEDIA' });
  }
  pl.references.sort((a, b) => a.line - b.line);
  pl.isDelta = all('EXT-X-SKIP').length > 0;
  pl.isComplete = all('EXT-X-ENDLIST').length > 0 || all('EXT-X-PLAYLIST-TYPE')[0]?.value?.trim() === 'VOD';
  pl.targetDuration = integer(all('EXT-X-TARGETDURATION')[0]);
  pl.mediaSequence = integer(all('EXT-X-MEDIA-SEQUENCE')[0]) ?? 0;
  const discontinuities = all('EXT-X-DISCONTINUITY-SEQUENCE')[0];
  pl.discontinuitySequence = discontinuities ? integer(discontinuities) : 0;
  pl.ranges = rangesOf(all('EXT-X-DATERANGE'));
  pl.variables = new Map();
  for (const tag of all('EXT-X-DEFINE')) {
    const [name, value] = [tag.attr('NAME'), tag.attr('VALUE')];
    if (name && value && !pl.variables.has(name.value)) pl.variables.set(name.value, value.value);
  }
  placeSegments(pl.segments);
  return pl;
}

const MAX_URI = 4096;

/** The URI with its variables filled in, or undefined when one of them is not defined here. */
export function substitute(pl, uri) {
  if (uri.length > MAX_URI) return undefined;
  let out = '';
  let from = 0;
  for (const m of uri.matchAll(/\{\$([\w-]+)\}/g)) {
    const value = pl.variables.get(m[1]);
    if (value === undefined) return undefined;
    out += uri.slice(from, m.index) + value;
    // One long value used many times would otherwise fill the memory.
    if (out.length > MAX_URI) return undefined;
    from = m.index + m[0].length;
  }
  out += uri.slice(from);
  return out.length > MAX_URI ? undefined : out;
}

/**
 * JSON that keeps the line of every value and how each number was written:
 * { kind, line, value, items, keys }. JSON.parse has already accepted the text.
 */
class JsonReader {
  constructor(text) {
    this.text = text;
    this.pos = 0;
    this.line = 1;
  }
  skip() {
    for (; ' \t\r\n'.includes(this.text[this.pos] ?? 'x'); this.pos++) if (this.text[this.pos] === '\n') this.line++;
  }
  string() {
    const from = this.pos++;
    while (this.text[this.pos] !== '"') this.pos += this.text[this.pos] === '\\' ? 2 : 1;
    return JSON.parse(this.text.slice(from, ++this.pos));
  }
  read(depth = 0) {
    if (depth > MAX_DEPTH) throw new InputError('This JSON is nested too deeply for an asset list.');
    this.skip();
    const { line } = this;
    const first = this.text[this.pos];
    if (first === '"') return { kind: 'string', line, value: this.string() };
    if (first !== '{' && first !== '[') {
      const from = this.pos;
      while (this.pos < this.text.length && !',]} \t\r\n'.includes(this.text[this.pos])) this.pos++;
      const word = this.text.slice(from, this.pos);
      return { kind: /^[tfn]/.test(word) ? 'word' : 'number', line, value: word };
    }
    const node = { kind: first === '{' ? 'object' : 'array', line, items: [], keys: [] };
    const close = first === '{' ? '}' : ']';
    this.pos++;
    this.skip();
    while (this.text[this.pos] !== close) {
      if (first === '{') {
        node.keys.push({ line: this.line, name: this.string() });
        this.skip();
        this.pos++;
      }
      node.items.push(this.read(depth + 1));
      this.skip();
      if (this.text[this.pos] === ',') this.pos++;
      this.skip();
    }
    this.pos++;
    return node;
  }
}

export const member = (node, name) => node.items[node.keys.findIndex((k) => k.name === name)];

export function parseAssetList(text) {
  if (text.length > MAX_PLAYLIST) throw new InputError(`This is larger than ${MAX_PLAYLIST / 1e6} MB, too large for an asset list.`);
  const json = text.replace(/^\uFEFF/, '');
  try {
    JSON.parse(json);
  } catch (e) {
    throw new InputError(`This is not valid JSON: ${e.message}`);
  }
  const root = new JsonReader(json).read();
  if (root.kind === 'object' && !root.keys.some((k) => k.name.toUpperCase() === 'ASSETS')) throw new InputError('This is JSON, but not an HLS asset list. An asset list has an ASSETS array.');
  return root;
}
