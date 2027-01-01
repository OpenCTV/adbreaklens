// The checks for HLS. Each follows one clause, named in rules.js.
//
// The length of a break is only ever the difference between two dates written
// in the playlist. It is never added up from segment durations.

import { CUE_PROBLEMS, secs } from './check.js';
import { member, number, parseAttributes, parseDate, substitute } from './hls.js';
import { checkStructure, compareStructure, compareVariantStructure } from './hls-structure.js';
import { SEGMENTATION_TYPES, decodeBase64, parseScte35 } from './scte35.js';
import { redactUrl, short, shown } from './text.js';

const CARRIERS = ['SCTE35-OUT', 'SCTE35-IN', 'SCTE35-CMD'];
const DURATION_TOLERANCE = 0.001;
const PLANNED_TOLERANCE = 0.1;
const ALIGNMENT_TOLERANCE = 0.1;
const ELAPSED_TOLERANCE = 0.05;
const MID_SEGMENT = 0.5;
// Pairs in Table 23 of SCTE 35 that leave the program: breaks, ads, placement
// opportunities, promotions and ad blocks. Overlays and chapters do not.
const BREAK_STARTS = [0x22, 0x30, 0x32, 0x34, 0x36, 0x3c, 0x3e, 0x44, 0x46];

const named = (range) => (range.id === undefined ? 'An EXT-X-DATERANGE without an ID' : `EXT-X-DATERANGE "${shown(range.id)}"`);
const isAddress = (a) => a.name.startsWith('X-ASSET-') || a.value.includes('://');
// The address of an asset may be a relative one, so its query always goes.
const value = (a) => {
  if (!isAddress(a)) return short(a.raw, 60);
  const text = a.name.startsWith('X-ASSET-') ? redactUrl(a.value.trim()) : a.value;
  return shown(a.quoted ? `"${text}"` : text, 60);
};
// Absurd segment durations can add up to a time that no date can hold.
const isoTime = (s) => {
  const date = new Date(Math.round(s * 1000));
  return Number.isNaN(date.getTime()) ? 'a time out of range' : date.toISOString();
};

/** The new and the old value, when the difference is in a part that value() leaves out. */
const changed = (was, now) => (value(was) === value(now) ? `${value(was)} in the earlier playlist and now has another value in a part that is not shown here` : `${value(was)} in the earlier playlist and now has ${now.name}=${value(now)}`);

function sameValue(name, a, b) {
  if (a.raw === b.raw) return true;
  if (name !== 'START-DATE' || !a.quoted || !b.quoted) return false;
  const [x, y] = [parseDate(a.value), parseDate(b.value)];
  return x !== undefined && x === y;
}

// EXT-X-DATERANGE

function checkTags(pl, add) {
  const tags = pl.all('EXT-X-DATERANGE');
  const dated = new Set();
  for (const tag of tags) {
    const id = tag.attr('ID');
    if (!id) add('daterange-id-missing', 'broken', tag.line, 'This EXT-X-DATERANGE has no ID.', 'Give every EXT-X-DATERANGE an ID that no other range uses.');
    else if (!id.quoted || !id.value) add('daterange-id-missing', 'broken', tag.line, id.quoted ? 'The ID of this EXT-X-DATERANGE is empty.' : `The ID ${value(id)} is not in quotes.`, 'Write the ID as a quoted string, for example ID="break-1".');

    if (tag.attr('START-DATE')) dated.add(id?.value);
    // In a delta update, the tag with the date may be in the part that was left out.
    else if (!pl.isDelta && !(id?.value && dated.has(id.value))) add('daterange-start-missing', 'broken', tag.line, `${id?.value ? `EXT-X-DATERANGE "${shown(id.value)}"` : 'This EXT-X-DATERANGE'} has no START-DATE, here or on an earlier tag with the same ID.`, 'Add START-DATE to the first tag of each ID.');

    for (const a of tag.attributes) {
      if ((a.name === 'DURATION' || a.name === 'PLANNED-DURATION') && (a.quoted || number(a.raw) === undefined)) add('daterange-duration-format', 'broken', tag.line, `${a.name}=${value(a)} is not a plain number of seconds.`, `Write ${a.name} as a number that is not negative, without quotes, for example ${a.name}=30.0.`);
      if (a.name === 'CUE') {
        const items = a.value.split(',').map((s) => s.trim());
        if (items.includes('PRE') && items.includes('POST')) add('daterange-pre-and-post', 'broken', tag.line, `CUE=${value(a)} asks for both the start and the end of the stream.`, 'Use PRE or POST, not both. Write two ranges if you need both.');
      }
    }
  }
  if (tags.length && !pl.isMultivariant && !pl.isDelta && !pl.all('EXT-X-PROGRAM-DATE-TIME').length) add('daterange-without-clock', 'broken', tags[0].line, 'The playlist has EXT-X-DATERANGE, but no EXT-X-PROGRAM-DATE-TIME.', 'Add EXT-X-PROGRAM-DATE-TIME to at least the first segment, and after every discontinuity.');
}

/** A changed SCTE-35 value, or a changed start between SCTE35-OUT tags: two events with one ID. */
function checkSplitEvents(range, add) {
  if (range.id === undefined) return new Set();
  const found = new Set();
  const fix = 'Give each break its own ID. The tags for its start and end share that ID.';
  for (const name of ['SCTE35-OUT', 'SCTE35-IN']) {
    const all = range.tags.flatMap((t) => t.attributes.filter((a) => a.name === name));
    const other = all.find((a) => hexDigits(a.value) !== hexDigits(all[0].value));
    if (all.length) found.add(name);
    if (other) add('daterange-id-shared', 'broken', other.line, `${named(range)} has one ${name} cue on line ${all[0].line} and a different one here.`, fix);
  }
  const starts = range.tags.filter((t) => t.attr('SCTE35-OUT')).map((t) => t.attr('START-DATE')).filter(Boolean);
  const other = starts.find((a) => !sameValue('START-DATE', starts[0], a));
  if (other) {
    found.add('START-DATE');
    add('daterange-id-shared', 'broken', other.line, `${named(range)} has an SCTE35-OUT cue that starts at ${shown(starts[0].value, 40)} (line ${starts[0].line}) and one that starts at ${shown(other.value, 40)}.`, fix);
  }
  return found;
}

function checkRange(pl, range, add) {
  const { start, end } = range;
  const duration = range.seconds('DURATION');
  const written = (name) => shown(range.get(name).value, 40);

  if (start !== undefined && end !== undefined) {
    if (end < start) add('daterange-ends-before-start', 'broken', range.get('END-DATE').line, `${named(range)} ends at ${written('END-DATE')}, before it starts at ${written('START-DATE')}.`, 'Set END-DATE to the time when the break really ends.');
    if (duration !== undefined && Math.abs(end - start - duration) > DURATION_TOLERANCE) add('daterange-length-conflict', 'broken', range.get('END-DATE').line, `${named(range)} is ${secs(end - start)} long by its dates, but its DURATION is ${secs(duration)}.`, 'Work out both from the same source, or write only one of them.');
  }
  const next = range.get('END-ON-NEXT');
  const clash = ['DURATION', 'END-DATE'].filter((n) => range.get(n));
  if (next?.raw === 'YES' && clash.length) add('daterange-end-on-next', 'broken', next.line, `${named(range)} has END-ON-NEXT=YES together with ${clash.join(' and ')}.`, `Remove ${clash.join(' and ')}, or remove END-ON-NEXT.`);

  if (next && next.raw !== 'YES') add('daterange-end-on-next', 'broken', next.line, `${named(range)} has END-ON-NEXT=${value(next)}. YES is the only value that HLS defines.`, 'Remove END-ON-NEXT if no other range ends this one.');
  if (next?.raw === 'YES' && !range.get('CLASS') && !pl.isDelta) add('daterange-end-on-next', 'broken', next.line, `${named(range)} has END-ON-NEXT=YES but no CLASS, so no other range can end it.`, 'Give this range and the ones that follow it the same CLASS.');

  const reported = checkSplitEvents(range, add);
  for (const [name, other] of range.conflicts) {
    if (range.id === undefined || reported.has(name)) continue;
    const first = range.get(name);
    // Some packagers in wide use write the cue of the end over the cue of the start.
    add('daterange-conflict', name === 'SCTE35-CMD' ? 'risky' : 'broken', other.line, `${named(range)} has ${name}=${value(first)} on line ${first.line} and ${name}=${value(other)} here.`, 'Keep repeated values the same. A later tag may only add attributes.');
  }

  const hasCue = range.get('SCTE35-OUT') || range.get('SCTE35-IN');
  if (!pl.isDelta && range.id !== undefined && hasCue && range.tags.length > 1 && !range.get('DURATION') && !range.get('END-DATE')) add('daterange-length-missing', 'broken', range.tags[1].line, `${named(range)} has ${range.tags.length} tags, but none of them has DURATION or END-DATE.`, 'Add DURATION or END-DATE to the tag that ends the break.');
}

const INTERSTITIAL = 'com.apple.hls.interstitial';
const STANDARD = ['ID', 'CLASS', 'START-DATE', 'CUE', 'END-DATE', 'DURATION', 'PLANNED-DURATION', 'END-ON-NEXT', ...CARRIERS];

/** Names and values that players skip without a word. */
function checkIgnored(range, add) {
  const written = range.get('CLASS');
  const asset = range.get('X-ASSET-URI') ?? range.get('X-ASSET-LIST');
  const near = written && written.value !== INTERSTITIAL && written.value.toLowerCase().startsWith(INTERSTITIAL);
  // A CLASS of its own may be meant for the vendor's own player.
  if (!range.isInterstitial && (near || asset)) add('interstitial-class', near || !written ? 'broken' : 'note', (written ?? asset).line, `${named(range)} ${near ? '' : `has ${asset.name}, but `}${written ? `has the CLASS ${value(written)}` : 'has no CLASS'}. Players play an interstitial only with CLASS="${INTERSTITIAL}".`, `Write CLASS="${INTERSTITIAL}".`);
  for (const a of range.attributes.values()) {
    const plain = a.name.toUpperCase().replace(/^X-/, '');
    if (a.name !== plain && STANDARD.includes(plain) && !range.get(plain)) add('daterange-attribute-name', 'risky', a.line, `${named(range)} has ${shown(a.name, 40)}, which is not an HLS attribute. The attribute is called ${plain}.`, `Write ${plain}.`);
  }
  const cue = range.get('CUE');
  const unknown = (cue?.value ?? '').split(',').map((s) => s.trim()).filter((s) => s && !['PRE', 'POST', 'ONCE'].includes(s));
  if (unknown.length) add('daterange-attribute-name', 'risky', cue.line, `${named(range)} has CUE=${value(cue)}. HLS defines only PRE, POST and ONCE there.`, 'Use PRE, POST or ONCE, in uppercase.');
}

/** What checkPlace needs to know about the playlist, worked out once. */
const placesOf = (pl) => ({ ids: new Set(pl.ranges.map((r) => r.id)), span: spanOf(pl), find: segmentFinder(pl), cueOuts: new Set(pl.all('EXT-X-CUE-OUT').map((t) => t.segment)) });

// Calendar dates and the basic form (20260101T000000Z) are dates too, although few players read them.
const OTHER_DATE = /^\d{4}-?\d\d-?\d\d(T\d\d(:?\d\d)?(:?\d\d)?([.,]\d+)?(Z|[+-]\d\d(:?\d\d)?)?)?$/i;

function checkDateFormat(pl, range, add) {
  for (const name of ['START-DATE', 'END-DATE']) {
    const a = range.get(name);
    if (!a || (a.quoted && (parseDate(a.value) !== undefined || OTHER_DATE.test(a.value)))) continue;
    if (a.quoted && a.value.includes('{$')) continue;
    add('daterange-date-format', 'broken', a.line, `The ${name} of ${range.id === undefined ? 'an EXT-X-DATERANGE without an ID' : named(range)} is ${value(a)}, which is not a date${a.quoted ? '' : ' in quotes'}.`, `Write an ISO 8601 date in quotes, for example ${name}="2026-01-01T12:00:00.000Z".`);
  }
}

// Reported with their own checks.
const OWN_FORMAT = ['X-RESUME-OFFSET', 'X-PLAYOUT-LIMIT', 'X-ASSET-URI', 'X-ASSET-LIST'];

function checkExtensions(range, add) {
  for (const a of range.attributes.values()) {
    if (!a.name.startsWith('X-') || a.quoted || OWN_FORMAT.includes(a.name)) continue;
    if (!/^(0x[0-9a-f]+|-?(\d+(\.\d*)?|\.\d+))$/i.test(a.raw.trim())) add('daterange-value-format', 'risky', a.line, `${named(range)} has ${shown(a.name, 60)}=${value(a)} without quotes. Only numbers and hexadecimal values may be written like that.`, `Write ${shown(a.name, 60)}="...".`);
  }
}

const PRELOAD = 'com.apple.hls.preload';

function checkPreload(pl, range, add) {
  if (range.get('CLASS')?.value !== PRELOAD || pl.isDelta) return;
  const missing = ['X-URI', 'X-TARGET-ID', 'X-TARGET-CLASS'].filter((n) => !range.get(n));
  if (!range.get('DURATION') && !range.get('END-DATE')) missing.push('DURATION or END-DATE');
  const extra = ['CUE', 'END-ON-NEXT'].filter((n) => range.get(n));
  if (missing.length) add('preload-range', 'broken', range.line, `${named(range)} is a preload range without ${missing.join(', ')}.`, `Add ${missing.join(', ')}.`);
  if (extra.length) add('preload-range', 'broken', range.get(extra[0]).line, `${named(range)} is a preload range with ${extra.join(' and ')}, which is not allowed there.`, `Remove ${extra.join(' and ')}.`);
}

/** The ID that an ad request carries, when it is the ID of another break. */
function checkRequestId(places, range, add) {
  for (const name of ['X-ASSET-URI', 'X-ASSET-LIST']) {
    const a = range.get(name);
    const written = a && /[?&]_HLS_interstitial_id=([^&#]*)/.exec(a.value)?.[1];
    if (!written || written.includes('{$')) continue;
    let id = written;
    try {
      id = decodeURIComponent(written);
    } catch {
      // Not encoded as an address, so compared as it is.
    }
    // An ID that no range has may be a choice of the ad server.
    if (id !== range.id && written !== range.id && places.ids.has(id)) add('interstitial-id-parameter', 'risky', a.line, `The ${name} of ${named(range)} has another ID in _HLS_interstitial_id. The ad server takes this request for another break.`, 'Set _HLS_interstitial_id to the ID of the same EXT-X-DATERANGE.');
  }
}

/** The start and the end of one SCTE-35 event, written as two ranges. */
function checkSplitIds(pl, add) {
  const eventOf = (range, name) => {
    const a = range.get(name);
    const bytes = a && !a.quoted ? bytesFromHex(a.raw) : undefined;
    const cue = bytes && parseScte35(bytes);
    if (!cue || cue.error || cue.cancel) return undefined;
    const id = cue.command === 'splice_insert' ? cue.eventId : single(cue)?.eventId;
    return id === undefined ? undefined : `${cue.command} ${id}`;
  };
  const open = new Map();
  for (const range of pl.ranges) {
    if (range.id === undefined) continue;
    const [out, back] = [range.get('SCTE35-OUT'), range.get('SCTE35-IN')];
    if (out && !back && !range.get('DURATION') && !range.get('END-DATE')) {
      const event = eventOf(range, 'SCTE35-OUT');
      if (event) open.set(event, range);
    } else if (back && !out) {
      const event = eventOf(range, 'SCTE35-IN');
      const start = event && open.get(event);
      if (!start) continue;
      open.delete(event);
      add('daterange-end-under-other-id', 'broken', back.line, `${named(range)} has the SCTE35-IN cue of the break that ${named(start)} opened on line ${start.line}, but another ID. That break never closes.`, `Write the tag that ends the break with ID="${shown(start.id)}", and with DURATION or END-DATE.`);
    }
  }
}

/** A break whose date is not a time that this playlist covers. */
function checkPlace(pl, places, range, add) {
  const { start } = range;
  if (start === undefined || pl.isDelta || pl.isMultivariant) return;
  const cue = range.get('CUE')?.value.split(',') ?? [];
  const line = range.get('START-DATE').line;
  const slack = Math.max(10, 2 * (pl.targetDuration ?? 0));
  const { span, find, cueOuts } = places;
  if (span && pl.isComplete && !cue.includes('PRE') && !cue.includes('POST')) {
    const length = range.seconds('DURATION') ?? range.seconds('PLANNED-DURATION') ?? 0;
    const end = range.end ?? start + length;
    const before = end < span.from - slack;
    if (before || start > span.to + slack) return add('daterange-away-from-media', range.isInterstitial ? 'broken' : 'risky', line, `${named(range)} starts at ${isoTime(start)}, but the playlist ${before ? `begins at ${isoTime(span.from)}` : `ends at ${isoTime(span.to)}`}, going by its EXT-X-PROGRAM-DATE-TIME.`, 'Take START-DATE and EXT-X-PROGRAM-DATE-TIME from the same clock.');
  }
  // Both tags announce a break that starts at the next segment.
  const tag = range.tags.find((t) => t.attr('SCTE35-OUT'));
  const at = tag && pl.segments[tag.segment]?.date;
  if (at !== undefined && Math.abs(at - start) > slack && cueOuts.has(tag.segment)) return add('daterange-away-from-media', 'risky', line, `${named(range)} starts at ${isoTime(start)}, but the EXT-X-CUE-OUT next to it is at ${isoTime(at)}.`, 'Take START-DATE and EXT-X-PROGRAM-DATE-TIME from the same clock.');

  if (!tag) return;
  const s = find(start);
  const inside = s?.date !== undefined ? start - s.date : 0;
  if (inside > MID_SEGMENT && s.duration - inside > MID_SEGMENT) add('break-inside-segment', 'risky', line, `${named(range)} starts ${secs(inside)} into the segment on line ${s.line}, which is ${secs(s.duration)} long.`, 'Cut a segment at the start of the break. Otherwise ads start early or late.');
}

/** DURATION against the dates written at the start and the end of the break. */
function checkRangeLength(pl, range, add) {
  const duration = range.seconds('DURATION');
  if (duration === undefined || pl.targetDuration === undefined) return;
  const out = range.tags.find((t) => t.attr('SCTE35-OUT'));
  const back = out && range.tags.find((t) => t.index > out.index && t.attr('SCTE35-IN'));
  if (!back) return;
  let from = pl.segments[out.segment]?.date;
  const to = pl.segments[back.segment]?.date;
  // The first segments of this break may have left the playlist already.
  if (out.segment === 0 && range.start < from) from = range.start;
  if (from === undefined || to === undefined || Math.abs(to - from - duration) <= pl.targetDuration) return;
  add('daterange-break-length', 'broken', back.line, `${named(range)} has a DURATION of ${secs(duration)}, but the dates written at its start (line ${out.line}) and end are ${secs(to - from)} apart.`, 'Set DURATION to the real length of the break, or correct the dates.');
}

function checkClock(pl, add) {
  if (!pl.all('EXT-X-PROGRAM-DATE-TIME').length) return;
  for (const s of pl.segments) if (s.discontinuity && !s.hasDate) add('discontinuity-without-clock', 'risky', s.discontinuity.line, 'The segment after this EXT-X-DISCONTINUITY has no EXT-X-PROGRAM-DATE-TIME, although the playlist uses it elsewhere.', 'Add EXT-X-PROGRAM-DATE-TIME to the first segment after every discontinuity.');
}

// SCTE-35

function hexDigits(text) {
  const t = text.trim();
  return (/^0x/i.test(t) ? t.slice(2) : t).toUpperCase();
}

function bytesFromHex(text) {
  const digits = hexDigits(text).replace(/\s+/g, '');
  if (!digits || digits.length % 2 || !/^[0-9A-F]+$/.test(digits)) return undefined;
  return Uint8Array.from({ length: digits.length / 2 }, (_, i) => parseInt(digits.slice(i * 2, i * 2 + 2), 16));
}

/** The only segmentation descriptor of a time_signal. With several, the cue has several meanings. */
const single = (cue) => (cue.command === 'time_signal' && cue.descriptors.length === 1 ? cue.descriptors[0] : undefined);
const cueLength = (cue) => (cue.command === 'splice_insert' ? cue.breakDuration : single(cue)?.duration);

/** Where this cue belongs, and what it is, when it clearly starts or ends a break. */
function placeOf(cue) {
  if (cue.command === 'splice_insert' && cue.outOfNetwork !== undefined) return cue.outOfNetwork ? ['SCTE35-OUT', 'starts a break (splice_insert, out of network)'] : ['SCTE35-IN', 'ends a break (splice_insert, back to the network)'];
  const type = single(cue)?.type;
  const label = `time_signal, ${SEGMENTATION_TYPES[type]}`;
  if (BREAK_STARTS.includes(type)) return ['SCTE35-OUT', `starts a break (${label})`];
  if (BREAK_STARTS.includes(type - 1)) return ['SCTE35-IN', `ends a break (${label})`];
  return [];
}

function checkCues(pl, add) {
  const seen = new Set();
  const planned = new Map(pl.ranges.filter((r) => r.id !== undefined && r.seconds('PLANNED-DURATION') !== undefined).map((r) => [r.id, r]));
  for (const tag of pl.all('EXT-X-DATERANGE')) {
    const id = tag.attr('ID')?.value;
    for (const a of tag.attributes) {
      if (!CARRIERS.includes(a.name)) continue;
      const name = `The ${a.name} cue${id ? ` of "${shown(id)}"` : ''}`;
      if (a.quoted || !/^0x[0-9A-F]+$/i.test(a.raw) || /[a-f]/.test(a.raw.slice(2))) {
        const why = a.quoted ? 'is in quotes' : /^0x/i.test(a.raw) ? 'has characters other than 0 to 9 and A to F' : 'does not start with 0x';
        add('cue-not-hex', 'broken', a.line, `${name} ${why}.`, 'Write the cue as 0x and uppercase hexadecimal digits, without quotes. It is not base64.');
      }
      const key = `${id ?? ''}|${a.name}|${hexDigits(a.value)}`;
      const bytes = seen.has(key) ? undefined : bytesFromHex(a.value);
      seen.add(key);
      if (!bytes) continue;
      const cue = parseScte35(bytes);
      if (cue.error) {
        add('scte35-unreadable', 'broken', a.line, `${name} cannot be decoded: ${cue.error}.`, 'Copy the cue unchanged from the encoder, or fix the step that rewrites it.');
        continue;
      }
      for (const { kind, message } of cue.problems) {
        const [rule, level, fix] = CUE_PROBLEMS[kind];
        add(rule, level, a.line, `${name} can be read, but ${message}.`, fix);
      }
      if (a.name !== 'SCTE35-CMD' && (cue.cancel || (cue.descriptors.length && cue.descriptors.every((d) => d.cancel)))) {
        add('cue-cancelled', 'risky', a.line, `${name} cancels an earlier event. It does not start or end a break.`, 'Do not write a range for a cancelled event. If the break was already listed, end its range.');
        continue;
      }
      const [place, what] = placeOf(cue);
      if (place && place !== a.name) add('cue-in-wrong-attribute', 'broken', a.line, `${name} ${what}, so it belongs in ${place}.`, `Move the cue to ${place}.`);

      const range = a.name === 'SCTE35-OUT' ? planned.get(id) : undefined;
      const length = cueLength(cue);
      if (range && length !== undefined && Math.abs(range.seconds('PLANNED-DURATION') - length) > PLANNED_TOLERANCE) add('planned-duration-mismatch', 'broken', range.get('PLANNED-DURATION').line, `${named(range)} has a PLANNED-DURATION of ${secs(range.seconds('PLANNED-DURATION'))}, but its SCTE35-OUT cue says ${secs(length)}.`, `Set PLANNED-DURATION to ${Number(length.toFixed(3))}.`);
    }
  }
}

// EXT-X-CUE-OUT, EXT-X-CUE-OUT-CONT and EXT-X-CUE-IN

const [OUT, CONT, IN] = ['EXT-X-CUE-OUT', 'EXT-X-CUE-OUT-CONT', 'EXT-X-CUE-IN'];
const seconds = (text) => number(text?.trim());

/** Vendors write bare seconds, DURATION=, or a list of attributes. */
function readOut(tag) {
  const text = (tag.value ?? '').trim();
  const comma = text.indexOf(',');
  let duration = seconds(comma < 0 ? text : text.slice(0, comma));
  const attributes = parseAttributes(duration === undefined ? text : comma < 0 ? '' : text.slice(comma + 1), tag.line);
  const find = (name) => attributes.find((a) => a.name.toUpperCase() === name)?.value;
  const written = find('DURATION') ?? (text && !text.includes('=') ? text : undefined);
  duration ??= seconds(written);
  return { tag, duration, id: find('ID'), unreadable: duration === undefined ? written : undefined };
}

function readCont(tag) {
  const text = (tag.value ?? '').trim();
  if (text.includes('=')) {
    const attributes = parseAttributes(text, tag.line);
    const find = (name) => attributes.find((a) => a.name.toLowerCase() === name)?.value;
    const [elapsed, duration] = [find('elapsedtime'), find('duration')];
    return { form: 'attribute', elapsed: seconds(elapsed), duration: seconds(duration), complete: elapsed !== undefined && duration !== undefined };
  }
  const slash = text.indexOf('/');
  if (slash < 0) return { complete: false };
  const [elapsed, duration] = [text.slice(0, slash).trim(), text.slice(slash + 1).trim()];
  return { form: 'slash', elapsed: seconds(elapsed), duration: seconds(duration), complete: Boolean(elapsed && duration) };
}

const bytesOfTag = (text) => (/^0x/i.test(text) ? bytesFromHex(text) : (bytesFromHex(text) ?? decodeBase64(text)));

function checkCueCarriers(pl, add) {
  for (const tag of pl.all('EXT-OATCLS-SCTE35')) {
    const text = (tag.value ?? '').trim();
    if (!text) continue;
    const bytes = bytesOfTag(text);
    const cue = bytes && parseScte35(bytes);
    if (!cue || cue.error) add('cue-tag-unreadable', 'risky', tag.line, `The cue in this EXT-OATCLS-SCTE35 cannot be read: ${cue ? cue.error : 'it is not plain base64'}.`, 'Write the unchanged SCTE-35 section in base64, with nothing before it.');
  }
}

/** Break lengths from the cues in EXT-OATCLS-SCTE35, by the segment that they stand before. */
function cueLengths(pl) {
  const out = new Map();
  for (const tag of pl.all('EXT-OATCLS-SCTE35')) {
    const bytes = bytesOfTag((tag.value ?? '').trim());
    const cue = bytes && parseScte35(bytes);
    if (cue && !cue.error && cueLength(cue) !== undefined) out.set(tag.segment, { length: cueLength(cue), line: tag.line });
  }
  return out;
}

/** EXT-X-CUE-OUT against the cue next to it, and against the ranges of the same break. */
function checkCuePosition(pl, cue, starts, lengths, add) {
  const { tag, duration } = cue;
  const beside = lengths.get(tag.segment);
  if (beside && duration !== undefined && Math.abs(duration - beside.length) >= 1) add('cue-out-other-length', 'risky', tag.line, `This EXT-X-CUE-OUT says the break is ${secs(duration)} long, but the cue in the EXT-OATCLS-SCTE35 on line ${beside.line} says ${secs(beside.length)}.`, 'Take both from the same cue.');
  const s = pl.segments[tag.segment];
  if (s?.date === undefined || !starts.length) return;
  let [low, high] = [0, starts.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle] < s.date) low = middle + 1;
    else high = middle;
  }
  const off = [starts[low - 1], starts[low]].filter((x) => x !== undefined).map((x) => x - s.date).sort((x, y) => Math.abs(x) - Math.abs(y))[0];
  // About one segment apart, or two: the same break, but at another cut.
  const step = off > 0 ? s.duration : pl.segments[tag.segment - 1]?.duration;
  if (Math.abs(off) > 0.9 * step && Math.abs(off) < 2.1 * (pl.targetDuration ?? 0)) add('cue-out-position', 'risky', tag.line, `This EXT-X-CUE-OUT is at ${isoTime(s.date)}, but the EXT-X-DATERANGE of the break starts ${secs(Math.abs(off))} ${off > 0 ? 'later' : 'earlier'}.`, 'Write EXT-X-CUE-OUT directly before the first segment of the break.');
}

/** Some encoders write whole seconds in one of the two tags. */
const sameLength = (a, b) => Math.abs(a - b) <= DURATION_TOLERANCE || (Number.isInteger(a) !== Number.isInteger(b) && Math.abs(a - b) < 1);

function checkContinuation(pl, tag, open, state, add) {
  const cont = readCont(tag);
  const sample = 'EXT-X-CUE-OUT-CONT:12.0/30';
  if (!cont.complete) add('cue-cont-form', 'risky', tag.line, 'This EXT-X-CUE-OUT-CONT does not have both an elapsed time and a duration.', `Write both, for example ${sample}.`);
  else if (cont.elapsed === undefined || cont.duration === undefined) add('cue-cont-form', 'risky', tag.line, 'The elapsed time or the duration of this EXT-X-CUE-OUT-CONT is not a number.', `Write both in seconds, for example ${sample}.`);
  else if (state.form && cont.form !== state.form) add('cue-cont-form', 'risky', tag.line, `This EXT-X-CUE-OUT-CONT uses the ${cont.form} form, but the ones before it in this break use the ${state.form} form.`, 'Use one form in the whole stream.');
  state.form ??= cont.form;

  if (!open) return;
  const { elapsed, duration } = cont;
  if (duration !== undefined && open.duration !== undefined && !sameLength(duration, open.duration)) add('cue-cont-duration', 'risky', tag.line, `This EXT-X-CUE-OUT-CONT says the break is ${secs(duration)} long, but the EXT-X-CUE-OUT on line ${open.tag.line} says ${secs(open.duration)}.`, 'Copy the duration of the EXT-X-CUE-OUT to every EXT-X-CUE-OUT-CONT of the break.');
  if (elapsed === undefined) return;
  const fix = 'Set the elapsed time to the time since the segment with the EXT-X-CUE-OUT.';
  const [from, now] = [pl.segments[open.tag.segment]?.date, pl.segments[tag.segment]?.date];
  if (state.elapsed !== undefined && elapsed <= state.elapsed) add('cue-cont-elapsed', 'risky', tag.line, `The elapsed time of this EXT-X-CUE-OUT-CONT is ${secs(elapsed)}, but the one before it already said ${secs(state.elapsed)}.`, fix);
  else if (duration !== undefined && elapsed >= duration) add('cue-cont-elapsed', 'risky', tag.line, `The elapsed time of this EXT-X-CUE-OUT-CONT is ${secs(elapsed)}, which reaches the duration of ${secs(duration)}, but the break is still open.`, 'Write EXT-X-CUE-IN when the break ends, or correct the duration.');
  else if (from !== undefined && now !== undefined && tag.segment > open.tag.segment && Math.abs(elapsed - (now - from)) > Math.max(ELAPSED_TOLERANCE, 0.01 * (pl.segments[tag.segment].duration ?? 0))) add('cue-cont-elapsed', 'risky', tag.line, `The elapsed time of this EXT-X-CUE-OUT-CONT is ${secs(elapsed)}, but the EXT-X-PROGRAM-DATE-TIME values at the EXT-X-CUE-OUT (line ${open.tag.line}) and here are ${secs(now - from)} apart.`, fix);
  state.elapsed = elapsed;
}

function checkCueTags(pl, add) {
  const tags = pl.tags.filter((t) => t.name === OUT || t.name === CONT || t.name === IN);
  if (!tags.length) return;
  if (pl.isMultivariant) return add('cue-tag-in-multivariant', 'risky', tags[0].line, `This multivariant playlist has ${tags[0].name}. Ad services look for it in the media playlists.`, 'Write the break tags next to the segments, in every media playlist.');
  const closed = pl.all(IN).length > 0;
  const lengths = cueLengths(pl);
  const starts = pl.ranges.filter((r) => r.get('SCTE35-OUT') && r.start !== undefined).map((r) => r.start).sort((a, b) => a - b);
  // Otherwise the EXT-X-CUE-OUT may have scrolled out of the playlist.
  const fromStart = !pl.isDelta && pl.mediaSequence === 0;
  let open;
  let state = {};
  for (const tag of tags) {
    if (!open && tag.name !== OUT && fromStart) add('cue-in-without-out', 'risky', tag.line, `This ${tag.name} has no EXT-X-CUE-OUT before it.`, `Restore the missing EXT-X-CUE-OUT, or remove this ${tag.name}.`);
    if (tag.name === CONT) {
      checkContinuation(pl, tag, open, state, add);
      continue;
    }
    if (tag.name === OUT) {
      const cue = readOut(tag);
      // The same break may be announced more than once.
      if (open && !(open.id !== undefined && open.id === cue.id)) add('cue-out-nested', 'risky', tag.line, `This EXT-X-CUE-OUT comes before the one on line ${open.tag.line} was closed.`, 'Write EXT-X-CUE-IN at the end of each break, before the next one starts.');
      if (cue.unreadable !== undefined) add('cue-out-duration-format', 'risky', tag.line, `The duration of this EXT-X-CUE-OUT is "${shown(cue.unreadable, 40)}", which is not a number of seconds.`, 'Write plain seconds, for example EXT-X-CUE-OUT:DURATION=30.');
      else if (!closed && cue.duration === undefined && !lengths.has(tag.segment)) add('cue-out-without-duration', 'risky', tag.line, 'This EXT-X-CUE-OUT has no duration, and nothing else says how long the break is.', 'Write the duration, for example EXT-X-CUE-OUT:DURATION=30.');
      open ??= cue;
      checkCuePosition(pl, cue, starts, lengths, add);
    } else {
      if (open && open.duration !== 0 && open.tag.segment === tag.segment) add('cue-out-empty', 'risky', tag.line, `This EXT-X-CUE-IN comes before the same segment as the EXT-X-CUE-OUT on line ${open.tag.line}, so the break holds no segment.`, 'Cut the segments at the start and the end of the break.');
      const [from, to] = [pl.segments[open?.tag.segment]?.date, pl.segments[tag.segment]?.date];
      if (open?.duration !== undefined && pl.targetDuration !== undefined && from !== undefined && to !== undefined && to - from > open.duration + pl.targetDuration) add('cue-out-length', 'risky', tag.line, `The EXT-X-CUE-OUT on line ${open.tag.line} says the break is ${secs(open.duration)} long, but the EXT-X-PROGRAM-DATE-TIME values there and at this EXT-X-CUE-IN are ${secs(to - from)} apart.`, 'Correct the duration, or place the EXT-X-CUE-IN where the break ends.');
      open = undefined;
    }
    state = {};
  }
  // In a live playlist the end may not be published yet.
  if (open && pl.isComplete) add('cue-out-not-closed', 'risky', open.tag.line, 'This EXT-X-CUE-OUT is never closed: the playlist ends without an EXT-X-CUE-IN.', 'Write EXT-X-CUE-IN before the first content segment after the break.');
}

// Interstitials

const LISTS = { 'X-SNAP': ['OUT', 'IN'], 'X-RESTRICT': ['SKIP', 'JUMP'] };

function uriProblem(uri) {
  if (!uri.trim()) return 'is empty';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(uri)) return 'is a relative address';
  return /^https?:/i.test(uri) && !/^https?:\/\/[^/?#]/i.test(uri) ? 'has no host name' : undefined;
}

function checkInterstitial(pl, range, add) {
  const name = `Interstitial${range.id === undefined ? '' : ` "${shown(range.id)}"`}`;
  const [uri, list] = [range.get('X-ASSET-URI'), range.get('X-ASSET-LIST')];
  if (!uri && !list) add('interstitial-without-asset', 'broken', range.line, `${name} has neither X-ASSET-URI nor X-ASSET-LIST.`, 'Add X-ASSET-URI for one ad, or X-ASSET-LIST for a list of ads.');
  if (uri && list) add('interstitial-two-sources', 'broken', list.line, `${name} has both X-ASSET-URI and X-ASSET-LIST.`, 'Keep one of the two.');
  if (uri) {
    const full = uri.quoted ? substitute(pl, uri.value) : undefined;
    const problem = !uri.quoted ? 'is not in quotes' : full === undefined ? undefined : uriProblem(full);
    if (problem) add('interstitial-asset-uri', 'broken', uri.line, `The X-ASSET-URI of ${name.toLowerCase().slice(0, 12)}${name.slice(12)} ${problem}.`, 'Write the full https address in quotes.');
  }
  for (const [key, signed] of [['X-RESUME-OFFSET', true], ['X-PLAYOUT-LIMIT', false]]) {
    const a = range.get(key);
    if (a && (a.quoted || number(signed ? a.raw.replace(/^-/, '') : a.raw) === undefined)) add('interstitial-number-format', 'broken', a.line, `${name} has ${key}=${value(a)}, which is not a plain number${signed ? '' : ' of zero or more'}.`, `Write it without quotes, for example ${key}=${signed ? '0' : '30.0'}.`);
  }
  const resume = range.get('X-RESUME-OFFSET');
  if (resume && !resume.quoted && number(resume.raw) === 0 && !pl.isComplete && pl.mediaSequence > 0) add('interstitial-live-offset', 'note', resume.line, `${name} has X-RESUME-OFFSET=0 on a live stream, so each viewer falls behind live by the length of the ads.`, 'Leave X-RESUME-OFFSET out if viewers should return at the live position.');
  for (const [key, allowed] of Object.entries(LISTS)) {
    const a = range.get(key);
    const unknown = (a?.value ? a.value.split(',') : []).filter((s) => !allowed.includes(s));
    if (unknown.length) add('interstitial-unknown-value', 'risky', a.line, `${name} has ${key}=${value(a)}. HLS defines only ${allowed.join(' and ')} there.`, `Use ${allowed.join(' or ')}, in uppercase.`);
  }
}

/** One playlist. `add(rule, level, line, message, fix)`. */
export function checkPlaylist(pl, add) {
  checkTags(pl, add);
  const places = placesOf(pl);
  for (const range of pl.ranges) {
    checkRange(pl, range, add);
    checkRangeLength(pl, range, add);
    checkIgnored(range, add);
    checkDateFormat(pl, range, add);
    checkExtensions(range, add);
    checkPreload(pl, range, add);
    checkRequestId(places, range, add);
    checkSkipControl((name) => range.get(`X-SKIP-CONTROL-${name}`), named(range), 'X-SKIP-CONTROL-', add);
    checkPlace(pl, places, range, add);
    if (range.isInterstitial) checkInterstitial(pl, range, add);
  }
  checkSplitIds(pl, add);
  checkCues(pl, add);
  checkClock(pl, add);
  checkCueTags(pl, add);
  checkCueCarriers(pl, add);
  checkStructure(pl, add);
}

/** The skip button, in a range or in an asset list. `get(name)` gives { line, value, isText }. */
function checkSkipControl(get, where, prefix, add) {
  const label = get('LABEL-ID');
  if (label && !/^[A-Za-z_-]+$/.test(String(label.value))) add('skip-control', 'risky', label.line, `${where} has ${prefix}LABEL-ID="${shown(String(label.value), 40)}". Only letters, - and _ are allowed there.`, 'Write the key of a label that the app translates, for example "Skip-ad", and not the text itself.');
  for (const name of ['OFFSET', 'DURATION']) {
    const a = get(name);
    if (a && !/^\d+$/.test(String(a.raw ?? a.value))) add('skip-control', 'risky', a.line, `${where} has a ${prefix}${name} that is not a whole number of seconds.`, `Write ${prefix}${name} in whole seconds.`);
  }
}

// The asset list of an interstitial

export function checkAssetList(root, add) {
  const fix = 'Return {"ASSETS": [{"URI": "https://...", "DURATION": 15.0}]}.';
  if (root.kind !== 'object') return add('asset-list-form', 'broken', root.line, 'The top level is not a JSON object.', fix);
  const assets = member(root, 'ASSETS');
  const skip = root.keys.some((k) => k.name.toUpperCase() === 'SKIP-CONTROL') && member(root, 'SKIP-CONTROL');
  if (skip?.kind === 'object') checkSkipControl((name) => member(skip, name), 'SKIP-CONTROL', '', add);
  if (!assets) {
    const near = root.keys.find((k) => k.name.toUpperCase() === 'ASSETS');
    return add('asset-list-form', 'broken', near.line, `The key is written "${near.name}", but it has to be "ASSETS".`, fix);
  }
  if (assets.kind !== 'array') return add('asset-list-form', 'broken', assets.line, 'ASSETS is not an array.', fix);
  assets.items.forEach((asset, i) => {
    const name = `Asset ${i + 1}`;
    if (asset.kind !== 'object') return add('asset-list-form', 'broken', asset.line, `${name} is not a JSON object.`, fix);
    const uri = member(asset, 'URI');
    const problem = !uri ? 'is missing' : uri.kind !== 'string' ? 'is not a string' : uriProblem(uri.value);
    if (problem) add('interstitial-asset-uri', 'broken', (uri ?? asset).line, `The URI of asset ${i + 1} ${problem}.`, 'Write the full https address as a string.');
    const duration = member(asset, 'DURATION');
    if (!duration) add('asset-duration', 'broken', asset.line, `${name} has no DURATION.`, 'Add its length in seconds, for example "DURATION": 15.0.');
    else if (duration.kind !== 'number' || !/^\d+(\.\d+)?$/.test(duration.value)) add('asset-duration', 'broken', duration.line, `The DURATION of asset ${i + 1} is not a plain number of zero or more.`, 'Write it in seconds without quotes or an exponent, for example "DURATION": 15.0.');
  });
}

// Two versions of one live playlist

// A change to one of these means another break, not an edited one.
const IDENTITY = ['START-DATE', 'SCTE35-OUT', 'SCTE35-IN'];

/** A range that left while the playlist still lists segments of its time. */
function checkRemovedRanges(older, newer, add) {
  const span = spanOf(newer);
  if (!span || newer.isDelta) return;
  const have = new Set(newer.ranges.map((r) => r.id));
  for (const r of older.ranges) {
    if (r.id === undefined || have.has(r.id) || r.start === undefined) continue;
    const end = r.end ?? r.start + (r.seconds('DURATION') ?? r.seconds('PLANNED-DURATION') ?? 0);
    if (r.start < span.to && end - span.from > 0.5) add('update-removed-daterange', 'broken', 1, `${named(r)} was in the earlier playlist (line ${r.line} there) and is gone, although segments of its time are still listed.`, 'Keep a range until every segment of its time has left the playlist.');
  }
}

export function comparePlaylists(older, newer, add) {
  compareStructure(older, newer, add);
  checkRemovedRanges(older, newer, add);
  const before = new Map(older.ranges.filter((r) => r.id !== undefined).map((r) => [r.id, r]));
  const from = spanOf(newer)?.from;
  // Once the last segment of a break is gone, its tags may go one by one.
  const isOver = (old, now) => {
    const start = old.start ?? now.start;
    const end = now.end ?? old.end ?? start + (now.seconds('DURATION') ?? old.seconds('DURATION') ?? NaN);
    return from !== undefined && end - from < 0.5;
  };
  for (const range of newer.ranges) {
    const old = before.get(range.id);
    if (!old) continue;
    for (const [name, was] of old.attributes) {
      const now = range.get(name);
      if (now && sameValue(name, was, now)) continue;
      if (!now) {
        if (!newer.isDelta && !isOver(old, range)) add('update-changed-daterange', 'risky', range.line, `${named(range)} had ${name} in the earlier playlist and no longer has it.`, 'Keep every attribute of a range for as long as the range is listed.');
      } else if (IDENTITY.includes(name)) add('update-reused-daterange-id', 'broken', now.line, `${named(range)} had ${name}=${changed(was, now)}.`, 'Use a new ID for every new break, for example one that contains its start time.');
      else add('update-changed-daterange', 'risky', now.line, `${named(range)} had ${name}=${changed(was, now)}.`, 'Only add attributes to a range that is already published. Do not change them.');
    }
  }
}

// The Media Playlists of one Multivariant Playlist

function spanOf(pl) {
  const timed = pl.segments.filter((s) => s.start !== undefined);
  const last = timed.at(-1);
  return last && { from: timed[0].start, to: last.start + (last.duration ?? 0) };
}

function isOutside(range, span) {
  if (!span || range.start === undefined) return false;
  const end = range.end ?? range.start + (range.seconds('DURATION') ?? 0);
  return end < span.from || range.start > span.to;
}

/** Finds the segment that holds a date. */
function segmentFinder(pl) {
  const timed = pl.segments.filter((s) => s.start !== undefined && s.duration !== undefined).sort((a, b) => a.start - b.start);
  return (at) => {
    let [low, high] = [0, timed.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (timed[middle].start <= at) low = middle + 1;
      else high = middle;
    }
    const s = timed[low - 1];
    return s && at < s.start + s.duration ? s : undefined;
  };
}

function compareRanges(first, second, range, ref, add) {
  for (const name of new Set([...ref.attributes.keys(), ...range.attributes.keys()])) {
    const [a, b] = [ref.get(name), range.get(name)];
    if (a?.raw === b?.raw) continue;
    const what = !a ? `has ${name} here, but not in ${first.name}` : !b ? `has ${name} in ${first.name}, but not here` : `has ${name}=${value(a)} in ${first.name} and ${name}=${value(b)} here`;
    add(second, 'variant-daterange-differs', 'broken', b?.line ?? range.line, `${named(range)} ${what}.`, 'Write the tags of all playlists from the same data.');
  }
}

function triggerOf(range) {
  const cue = range.get('CUE')?.value.split(',') ?? [];
  const special = ['PRE', 'POST'].find((n) => cue.includes(n));
  return special ?? `at ${range.start ?? range.get('START-DATE')?.value}`;
}

function checkOrder(members, spans, add) {
  const seen = new Map();
  members.forEach((m, i) => {
    const byTrigger = new Map();
    for (const r of m.pl.ranges) {
      if (!r.isInterstitial || r.id === undefined) continue;
      const key = triggerOf(r);
      if (!byTrigger.has(key)) byTrigger.set(key, []);
      byTrigger.get(key).push(r);
    }
    for (const [key, ranges] of byTrigger) {
      if (ranges.length < 2 || isOutside(ranges[0], spans[i])) continue;
      if (!seen.has(key)) {
        seen.set(key, { member: m, ids: ranges.map((r) => r.id) });
        continue;
      }
      const first = seen.get(key);
      const [here, there] = [new Set(ranges.map((r) => r.id)), new Set(first.ids)];
      const mine = [...here].filter((id) => there.has(id));
      const theirs = first.ids.filter((id) => here.has(id));
      if (mine.some((id, n) => id !== theirs[n])) add(m, 'variant-interstitial-order', 'broken', ranges[0].line, `The interstitials ${short(mine.map((id) => `"${shown(id, 30)}"`).join(', '), 200)} start at the same time, but ${first.member.name} lists them in another order.`, 'Write interstitials in the same order in every playlist.');
    }
  });
}

/** `members`: [{ name, isRendition, pl }]. `add(member, rule, level, line, message, fix)`. */
export function compareVariants(members, add) {
  const full = members.filter((m) => !m.pl.isDelta);
  const spans = full.map((m) => spanOf(m.pl));
  checkOrder(full, spans, add);
  compareVariantStructure(full, add);

  const withRanges = full.map((m, i) => ({ m, span: spans[i] })).filter(({ m }) => m.pl.ranges.length);
  const first = new Map();
  for (const { m } of withRanges) {
    for (const r of m.pl.ranges) {
      if (r.id === undefined) continue;
      if (first.has(r.id)) compareRanges(first.get(r.id).m, m, r, first.get(r.id).r, add);
      else first.set(r.id, { m, r });
    }
  }
  for (const { m, span } of withRanges) {
    const have = new Set(m.pl.ranges.map((r) => r.id));
    for (const [id, { m: owner, r }] of first) {
      if (!have.has(id) && !isOutside(r, span)) add(m, 'variant-missing-daterange', 'broken', m.pl.ranges[0].line, `${named(r)} is in ${owner.name} (line ${r.line}), but not in this playlist.`, 'Write the same ranges in every playlist that has them.');
    }
  }

  const positions = new Map();
  for (const { m } of withRanges) {
    const find = segmentFinder(m.pl);
    for (const r of m.pl.ranges) {
      if (r.id === undefined || !r.get('SCTE35-OUT') || r.start === undefined) continue;
      const segment = find(r.start);
      if (!segment) continue;
      const here = { m, from: segment.start, offset: r.start - segment.start };
      const ref = positions.get(r.id);
      if (!ref) positions.set(r.id, here);
      else if (Math.abs(here.from - ref.from) > ALIGNMENT_TOLERANCE || Math.abs(here.offset - ref.offset) > ALIGNMENT_TOLERANCE) add(m, 'variant-break-start-differs', 'risky', r.get('START-DATE').line, `${named(r)} starts ${secs(here.offset)} into the segment of ${isoTime(here.from)}. In ${ref.m.name} it starts ${secs(ref.offset)} into the segment of ${isoTime(ref.from)}.`, 'Cut the segments of every variant at the start of the break.');
    }
  }
}
