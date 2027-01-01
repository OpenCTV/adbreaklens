// Checks how an HLS media playlist lists its segments where ads and content
// meet: discontinuities, numbering, init sections, keys, dates and lengths,
// in one playlist and between two versions of it.
//
// Segment durations are never added up. Lengths come from dates written in
// the playlist, or from the number of segments.

import { secs } from './check.js';
import { parseAttributes } from './hls.js';
import { shown } from './text.js';

const CLOCK_TOLERANCE = 1; // The specification allows overlaps below one second.
const DURATION_TOLERANCE = 0.01;
const FMP4 = new Set(['mp4', 'm4s', 'm4v', 'm4a', 'cmfv', 'cmfa', 'cmfc', 'fmp4']);
// These never hold an init section of their own.
const MEDIA_ONLY = new Set(['m4s', 'cmfv', 'cmfa']);
// The same empty subtitle file may stand in for many segments.
const TEXT = new Set(['vtt', 'webvtt', 'ttml', 'dfxp', 'xml']);

const pathOf = (uri) => uri.replace(/[?#].*$/s, '');
const extensionOf = (uri) => /\.([a-z0-9]{1,6})$/i.exec(pathOf(uri))?.[1].toLowerCase();
const folderOf = (uri) => pathOf(uri).slice(0, pathOf(uri).lastIndexOf('/') + 1);
const isSpecial = (pl) => pl.isMultivariant || pl.all('EXT-X-I-FRAMES-ONLY').length > 0 || pl.all('EXT-X-IMAGES-ONLY').length > 0;
const isEvent = (pl) => pl.all('EXT-X-PLAYLIST-TYPE')[0]?.value?.trim() === 'EVENT';
const more = (n) => (n > 1 ? ` The same is true of ${n - 1} more segment${n > 2 ? 's' : ''}.` : '');

function checkSequenceTags(pl, add) {
  const firstBreak = pl.all('EXT-X-DISCONTINUITY')[0];
  for (const name of ['EXT-X-MEDIA-SEQUENCE', 'EXT-X-DISCONTINUITY-SEQUENCE']) {
    for (const tag of pl.all(name)) {
      if (!/^\s*\d+\s*$/.test(tag.value ?? '')) add('sequence-tag', 'broken', tag.line, `The value of ${name} is "${shown(tag.value ?? '', 40)}", which is not a whole number of zero or more.`, `Write a whole number, for example ${name}:0.`);
      else if (tag.segment > 0) add('sequence-tag', 'broken', tag.line, `${name} comes after the first segment, so players may ignore it.`, `Move ${name} above the first segment.`);
      else if (name === 'EXT-X-DISCONTINUITY-SEQUENCE' && firstBreak && firstBreak.index < tag.index) add('sequence-tag', 'risky', tag.line, `${name} comes after the EXT-X-DISCONTINUITY on line ${firstBreak.line}.`, `Move ${name} above every EXT-X-DISCONTINUITY.`);
    }
  }
  // The number alone does not prove that segments were removed, so this is not "broken".
  if (!pl.isComplete && !isEvent(pl) && pl.mediaSequence > 0 && firstBreak && !pl.all('EXT-X-DISCONTINUITY-SEQUENCE').length) add('discontinuity-sequence-missing', 'risky', firstBreak.line, `This live playlist starts at segment ${pl.mediaSequence} and has EXT-X-DISCONTINUITY, but no EXT-X-DISCONTINUITY-SEQUENCE.`, 'Add EXT-X-DISCONTINUITY-SEQUENCE, and raise it by one each time an EXT-X-DISCONTINUITY leaves the playlist.');
}

function checkTarget(pl, add) {
  const tag = pl.all('EXT-X-TARGETDURATION')[0];
  if (!tag) add('target-duration-format', 'broken', 1, 'This media playlist has no EXT-X-TARGETDURATION.', 'Add EXT-X-TARGETDURATION with the length of the longest segment, rounded to whole seconds.');
  else if (!/^\s*0*[1-9]\d*\s*$/.test(tag.value ?? '')) add('target-duration-format', 'broken', tag.line, `EXT-X-TARGETDURATION is "${shown(tag.value ?? '', 40)}", which is not a whole number of at least 1.`, 'Write the length of the longest segment, rounded to whole seconds, for example EXT-X-TARGETDURATION:6.');
}

/** An end tag between segments usually came along with the playlist of an ad. */
function checkEnd(pl, add) {
  const end = pl.all('EXT-X-ENDLIST')[0];
  if (end && end.segment > 0 && end.segment < pl.segments.length) add('end-before-the-end', 'risky', end.line, `EXT-X-ENDLIST comes before ${pl.segments.length - end.segment} more segment${pl.segments.length - end.segment > 1 ? 's' : ''}. It ends the whole playlist, wherever it is, so players stop asking for updates.`, 'Remove the EXT-X-ENDLIST of an ad when you copy its segments. Write one only when the stream is over.');
}

function checkByteRanges(pl, add) {
  pl.segments.forEach((s, i) => {
    if (s.byteRange && !s.byteRange.includes('@') && !(pl.segments[i - 1]?.byteRange && pl.segments[i - 1].uri === s.uri)) add('byterange-without-offset', 'broken', s.line, 'The EXT-X-BYTERANGE of this segment has no offset, and the segment before it is not a part of the same file.', 'Write the offset of the first part of each file, for example EXT-X-BYTERANGE:498000@0.');
  });
}

/** A new init section, or the same file again, without EXT-X-DISCONTINUITY. */
function checkMissingDiscontinuity(pl, add) {
  const fix = 'Write EXT-X-DISCONTINUITY before the first segment of each ad, and before the content that follows.';
  let since = new Map();
  let prev;
  for (const s of pl.segments) {
    if (s.discontinuity) since = new Map();
    else if (prev?.map && s.map && prev.map.state !== s.map.state) add('discontinuity-missing', 'risky', s.map.line, 'The init section (EXT-X-MAP) changes here without an EXT-X-DISCONTINUITY.', fix);
    // Without an offset, a byte range continues the one before it.
    const known = !s.gap && !TEXT.has(extensionOf(s.uri)) && (!s.byteRange || s.byteRange.includes('@'));
    if (known) {
      const key = `${s.uri}|${s.byteRange ?? ''}`;
      const first = since.get(key);
      if (first) {
        add('discontinuity-missing', 'broken', s.line, `This segment is the same file as the one on line ${first.line}, with no EXT-X-DISCONTINUITY between them, so its timestamps start again.`, fix);
        since = new Map();
      }
      since.set(key, s);
    }
    prev = s;
  }
}

/** Content that returns after an ad while the ad's key or init section still applies. */
function checkReturn(pl, add) {
  const seen = new Map();
  const setAt = new Map();
  for (const s of pl.segments) {
    const folder = folderOf(s.uri);
    for (const tag of [s.key, s.map]) if (tag && !setAt.has(tag)) setAt.set(tag, folder);
    const before = s.discontinuity && seen.get(folder);
    if (before) {
      for (const [name, state, rule] of [['EXT-X-KEY', 'key', 'return-without-key'], ['EXT-X-MAP', 'map', 'return-without-map']]) {
        const [was, now] = [before[state], s[state]];
        if (was && now && was.state !== now.state && setAt.get(now) !== folder) add(rule, 'broken', s.line, `The content returns here, but the ${name} written for the ad on line ${now.line} still applies. Earlier segments from the same folder used the one on line ${was.line}.`, `Repeat the ${name} of the content after the ad.`);
      }
    }
    seen.set(folder, s);
  }
}

/** An fMP4 init section over MPEG-TS files. Some servers name fMP4 files .ts, so both kinds have to be there. */
function checkFormats(pl, add) {
  const fragmented = new Set();
  for (const s of pl.segments) if (s.map && FMP4.has(extensionOf(s.uri))) fragmented.add(s.map);
  const bare = pl.segments.filter((s) => !s.map && MEDIA_ONLY.has(extensionOf(s.uri)));
  if (bare.length) add('map-missing', 'broken', bare[0].line, `No EXT-X-MAP applies to this MP4 segment, so players have no init section for it.${more(bare.length)}`, 'Write the EXT-X-MAP before the first listed segment that needs it, also after earlier segments have left the playlist.');
  const wrong = pl.segments.filter((s) => fragmented.has(s.map) && extensionOf(s.uri) === 'ts');
  if (wrong.length) add('map-on-other-format', 'risky', wrong[0].line, `This is an MPEG-TS file, but the init section on line ${wrong[0].map.line} still applies to it, and that one belongs to MP4 segments.${more(wrong.length)}`, 'Package the ads in the same format as the content. HLS has no tag that ends an EXT-X-MAP.');
}

function checkDates(pl, add) {
  let latest;
  let prev;
  for (const s of pl.segments) {
    if (s.date !== undefined) {
      const line = s.dateLine;
      if (latest && s.date < latest.date) add('clock-runs-back', 'broken', line, `EXT-X-PROGRAM-DATE-TIME goes back by ${secs(latest.date - s.date)} here, compared with line ${latest.dateLine}. The same time then belongs to two segments.`, 'Write dates that only move forward, also through the ads.');
      else if (prev?.date !== undefined && prev.duration !== undefined && prev.date + prev.duration - s.date > CLOCK_TOLERANCE) add('clock-runs-back', 'risky', line, `This segment starts ${secs(prev.date + prev.duration - s.date)} before the one before it ends, going by their EXT-X-PROGRAM-DATE-TIME and EXTINF.`, 'Correct the dates, or the EXTINF of the segment before.');
      latest = s;
    }
    prev = s;
  }
}

function checkLengths(pl, add) {
  const target = pl.targetDuration;
  if (!target) return;
  const long = pl.segments.filter((s) => Math.round(s.duration) > target);
  if (long.length) add('segment-over-target', 'broken', long[0].line, `This segment is ${secs(long[0].duration)} long, but EXT-X-TARGETDURATION is ${target}.${more(long.length)}`, `Cut the ads into segments of at most ${target} s, or set EXT-X-TARGETDURATION to the longest segment from the start of the stream.`);

  if (pl.isComplete || pl.isDelta || isEvent(pl) || pl.mediaSequence === 0 || !pl.segments.length) return;
  const [first, last] = [pl.segments[0], pl.segments.at(-1)];
  const span = last.date + last.duration - first.date;
  // Segments are often a little shorter than the target, so three of them are accepted.
  if (pl.segments.length < 3 || (span >= 0 && span < 2.5 * target)) add('live-window-short', 'risky', first.line, `This live playlist lists only ${span >= 0 ? secs(span) : `${pl.segments.length} segment${pl.segments.length > 1 ? 's' : ''}`}. With an EXT-X-TARGETDURATION of ${target}, it should hold at least ${3 * target} s.`, 'Keep at least three target durations in the playlist, also while ads are listed.');
}

export function checkStructure(pl, add) {
  if (pl.isMultivariant) return;
  checkTarget(pl, add);
  checkEnd(pl, add);
  checkByteRanges(pl, add);
  if (isSpecial(pl)) return;
  checkSequenceTags(pl, add);
  checkMissingDiscontinuity(pl, add);
  checkReturn(pl, add);
  checkFormats(pl, add);
  checkDates(pl, add);
  checkLengths(pl, add);
}

// Two versions of one live playlist

const idOf = (s) => `${pathOf(s.uri)}|${s.byteRange ?? ''}`;

/** Files listed once, with their position. */
function positions(pl) {
  const out = new Map();
  pl.segments.forEach((s, i) => out.set(idOf(s), out.has(idOf(s)) ? undefined : i));
  return out;
}

/** How many segments left the start of the playlist, going by the files. */
function shiftOf(older, newer) {
  const [before, now] = [positions(older), positions(newer)];
  const votes = new Map();
  for (const [id, i] of now) {
    const j = before.get(id);
    if (i !== undefined && j !== undefined) votes.set(j - i, (votes.get(j - i) ?? 0) + 1);
  }
  const [best] = [...votes].sort((a, b) => b[1] - a[1]);
  return best && best[1] > 1 ? best[0] : undefined;
}

function compareNumbers(older, newer, shift, add) {
  const tag = newer.all('EXT-X-MEDIA-SEQUENCE')[0];
  const line = tag?.line ?? 1;
  const [was, now] = [older.mediaSequence, newer.mediaSequence];
  const fix = 'Raise EXT-X-MEDIA-SEQUENCE by one for every segment that leaves the playlist, and never lower it.';
  if (now < was) add('update-media-sequence', 'broken', line, `EXT-X-MEDIA-SEQUENCE ${tag ? 'fell' : 'is missing, so it fell'} from ${was} to ${now}. Players then drop or repeat segments.`, fix);
  else if (shift !== undefined && shift >= 0 && shift !== now - was) add('update-media-sequence', 'broken', line, `${shift} segment${shift === 1 ? '' : 's'} left the playlist, but ${tag ? `EXT-X-MEDIA-SEQUENCE went from ${was} to ${now}` : 'it has no EXT-X-MEDIA-SEQUENCE'}.`, fix);
}

/** The number that players give each segment: every listed EXT-X-DISCONTINUITY adds one, also the first, and also two in a row. */
function discontinuityNumbers(pl) {
  let n = pl.discontinuitySequence;
  return pl.segments.map((s) => (n += s.discontinuities));
}

function compareDiscontinuities(older, newer, shift, add) {
  if (older.discontinuitySequence === undefined || newer.discontinuitySequence === undefined) return;
  const [before, now] = [discontinuityNumbers(older), discontinuityNumbers(newer)];
  const tag = newer.all('EXT-X-DISCONTINUITY-SEQUENCE')[0];
  for (let i = 0; i < now.length && i + shift < before.length; i++) {
    const [a, b] = [before[i + shift], now[i]];
    if (a === b) continue;
    add('update-discontinuity-sequence', 'broken', tag?.line ?? newer.segments[i].line, `The segment on line ${newer.segments[i].line} had discontinuity number ${a} in the earlier playlist and now has ${b}.${tag ? '' : ' The playlist has no EXT-X-DISCONTINUITY-SEQUENCE.'}`, 'Raise EXT-X-DISCONTINUITY-SEQUENCE by one when an EXT-X-DISCONTINUITY leaves the playlist, and only then.');
    return;
  }
}

function compareSegments(older, newer, shift, add) {
  const pairs = newer.segments.map((now, i) => ({ now, was: older.segments[i + shift] })).filter((p) => p.was);
  const fix = 'Leave published segments as they are. Only add at the end and remove from the start.';
  const other = pairs.filter(({ was, now }) => idOf(was) !== idOf(now));
  // When most addresses change, they carry a token or name another server.
  if (other.length && other.length < pairs.length / 2) add('update-changed-segment', 'broken', other[0].now.line, `This segment names another file than in the earlier playlist, under the same media sequence number.${more(other.length)}`, fix);
  const same = pairs.filter(({ was, now }) => idOf(was) === idOf(now));
  const length = same.filter(({ was, now }) => Math.abs(was.duration - now.duration) > DURATION_TOLERANCE);
  if (length.length) add('update-changed-segment', 'broken', length[0].now.line, `The EXTINF of this segment was ${secs(length[0].was.duration)} in the earlier playlist and is now ${secs(length[0].now.duration)}.${more(length.length)}`, fix);
  const dated = same.filter(({ was, now }) => Math.abs(was.date - now.date) > CLOCK_TOLERANCE);
  if (dated.length) add('update-changed-clock', 'broken', dated[0].now.dateLine, `The EXT-X-PROGRAM-DATE-TIME of this segment moved by ${secs(Math.abs(dated[0].now.date - dated[0].was.date))} since the earlier playlist.${more(dated.length)}`, 'Keep the date of a segment the same for as long as it is listed.');
}

/** A key or init section that went away together with the segment it was written for. */
function compareState(older, newer, shift, add) {
  // One tag applies to many segments, so its attributes are read once.
  const open = new Set([older, newer].flatMap((pl) => pl.all('EXT-X-KEY')).filter((t) => t.attr('METHOD')?.value === 'NONE'));
  const encrypted = (s) => Boolean(s.key) && !open.has(s.key);
  for (const [name, has] of [['EXT-X-KEY', encrypted], ['EXT-X-MAP', (s) => Boolean(s.map)]]) {
    const i = newer.segments.findIndex((s, n) => older.segments[n + shift] && idOf(s) === idOf(older.segments[n + shift]) && has(older.segments[n + shift]) && !has(s));
    if (i >= 0) add('update-lost-key-or-map', 'broken', newer.segments[i].line, `In the earlier playlist an ${name} applied to this segment. Now none does.`, `Keep the ${name} that still applies at the top of the playlist when its segment leaves.`);
  }
}

/** A playlist that said it was complete, and then went on. */
function compareEnd(older, newer, shift, add) {
  if (!older.isComplete || !newer.segments.length || (shift === 0 && newer.segments.length === older.segments.length)) return;
  const end = older.all('EXT-X-ENDLIST')[0];
  const now = newer.all(end ? 'EXT-X-ENDLIST' : 'EXT-X-PLAYLIST-TYPE')[0];
  add('update-after-end', 'broken', now?.line ?? 1, `The earlier playlist had ${end ? 'EXT-X-ENDLIST' : 'EXT-X-PLAYLIST-TYPE:VOD'}, which says that it is complete, but the playlist has changed since. Players that read that version do not ask again.`, end ? 'Write EXT-X-ENDLIST only when the stream is over. Remove the one of an ad when you copy its segments.' : 'Remove EXT-X-PLAYLIST-TYPE:VOD from a live playlist.');
}

const CUE_OUT = 'EXT-X-CUE-OUT';
const CUE_CONT = 'EXT-X-CUE-OUT-CONT';
const elapsedOf = (tag) => {
  const text = tag.value ?? '';
  return Number(text.includes('=') ? parseAttributes(text.trim(), tag.line).find((a) => a.name.toLowerCase() === 'elapsedtime')?.value : text.includes('/') ? text.split('/', 1)[0] : undefined);
};

/** The older break tags of segments that both versions list. */
function compareCueTags(older, newer, shift, add) {
  const published = (tag) => {
    const [was, now] = [older.segments[tag.segment + shift], newer.segments[tag.segment]];
    return was && now && idOf(was) === idOf(now);
  };
  const outs = new Set(older.all(CUE_OUT).map((t) => t.segment - shift));
  const late = newer.all(CUE_OUT).find((t) => published(t) && !outs.has(t.segment));
  if (late) add('update-changed-cue-tag', 'risky', late.line, 'This EXT-X-CUE-OUT was added to a segment that the earlier playlist already listed without it.', 'Publish the break tag together with its segment. Signal the break earlier if it comes too late for that.');
  const before = new Map(older.all(CUE_CONT).map((t) => [t.segment - shift, elapsedOf(t)]));
  const moved = newer.all(CUE_CONT).find((t) => published(t) && Math.abs(before.get(t.segment) - elapsedOf(t)) > 0.1);
  if (moved) add('update-changed-cue-tag', 'risky', moved.line, `The elapsed time at this segment was ${secs(before.get(moved.segment))} in the earlier playlist and is now ${secs(elapsedOf(moved))}.`, 'Count the elapsed time from the start of the break, also after its EXT-X-CUE-OUT has left the playlist.');
}

/** A delta update may not count the discontinuities that it leaves out. */
function compareDelta(older, newer, add) {
  const left = newer.mediaSequence - older.mediaSequence;
  if (older.isDelta || left < 0 || left >= older.segments.length || older.discontinuitySequence === undefined || newer.discontinuitySequence === undefined) return;
  const gone = older.segments.slice(0, left).reduce((n, s) => n + s.discontinuities, 0);
  const expected = older.discontinuitySequence + gone;
  const now = newer.discontinuitySequence;
  // The first segment is hidden, so its own tags may or may not have been removed.
  if (now >= expected && now <= expected + older.segments[left].discontinuities) return;
  add('update-discontinuity-sequence', 'broken', newer.all('EXT-X-DISCONTINUITY-SEQUENCE')[0]?.line ?? 1, `This delta update has the discontinuity sequence ${now}, but ${expected} follows from the earlier playlist. Segments behind EXT-X-SKIP still count as listed.`, 'Give a delta update the same EXT-X-DISCONTINUITY-SEQUENCE as the full playlist.');
}

export function compareStructure(older, newer, add) {
  if (isSpecial(older) || isSpecial(newer)) return;
  const [was, now] = [older.targetDuration, newer.targetDuration];
  if (was !== undefined && now !== undefined && was !== now) add('update-changed-target', 'broken', newer.all('EXT-X-TARGETDURATION')[0].line, `EXT-X-TARGETDURATION was ${was} in the earlier playlist and is now ${now}.`, 'Set it from the start to the longest segment that the content or any ad will have.');
  if (newer.isDelta) compareDelta(older, newer, add);
  // A delta update leaves out segments without saying which files they were.
  if (older.isDelta || newer.isDelta) return;
  const byFile = shiftOf(older, newer);
  compareNumbers(older, newer, byFile, add);
  const shift = byFile ?? newer.mediaSequence - older.mediaSequence;
  if (shift < 0) return;
  if (isEvent(newer) && shift > 0) add('update-event-removed', 'broken', newer.all('EXT-X-PLAYLIST-TYPE')[0].line, `The playlist is of type EVENT, but ${shift} segment${shift === 1 ? '' : 's'} left it since the earlier version.`, 'Remove EXT-X-PLAYLIST-TYPE from a playlist that drops old segments, or keep every segment.');
  compareEnd(older, newer, shift, add);
  compareDiscontinuities(older, newer, shift, add);
  if (byFile === undefined) return;
  compareSegments(older, newer, shift, add);
  compareState(older, newer, shift, add);
  compareCueTags(older, newer, shift, add);
}

// The media playlists of one multivariant playlist

const NEAR = 1;

function datesAt(pl, tags) {
  return tags.map((t) => ({ tag: t, date: pl.segments[t.segment]?.date })).filter((d) => d.date !== undefined);
}

/** The first item that lies well inside the time of the other playlist and has no partner there. */
function unmatched(items, others, pl) {
  const dated = pl.segments.filter((s) => s.date !== undefined);
  if (!dated.length) return undefined;
  const [from, to] = [dated[0].date, dated.at(-1).date];
  const dates = others.map((o) => o.date).sort((a, b) => a - b);
  return items.find(({ date }) => {
    if (date < from + NEAR || date > to - NEAR) return false;
    let [low, high] = [0, dates.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (dates[middle] < date - NEAR) low = middle + 1;
      else high = middle;
    }
    return !(dates[low] <= date + NEAR);
  });
}

function discontinuitiesByNumber(pl) {
  const numbers = discontinuityNumbers(pl);
  return new Map(pl.segments.flatMap((s, i) => (s.discontinuity && s.date !== undefined ? [[numbers[i], s]] : [])));
}

/** A finished playlist that lists everything from the start. */
const isWhole = (pl) => pl.isComplete && pl.mediaSequence === 0;

/** Tags that one of two playlists has at a time that the other one covers without them. */
function onlyInOne(a, b, name) {
  const [ofA, ofB] = [a.all(name), b.all(name)];
  const [datedA, datedB] = [datesAt(a, ofA), datesAt(b, ofB)];
  // A tag without a date may be the partner of any other.
  return {
    missing: datedB.length === ofB.length ? unmatched(datedA, datedB, b) : undefined,
    extra: datedA.length === ofA.length ? unmatched(datedB, datedA, a) : undefined,
  };
}

/** `minor` playlists are subtitles and I-frame playlists. Some players ignore their discontinuities. */
function compareDiscontinuityTags(first, m, minor, add) {
  const [a, b] = [first.pl, m.pl];
  const level = minor ? 'risky' : 'broken';
  const { missing, extra } = onlyInOne(a, b, 'EXT-X-DISCONTINUITY');
  const stitch = 'Stitch the same ads into every variant, audio, subtitle and I-frame playlist, and take their dates from the same clock.';
  const count = (pl) => pl.segments.reduce((n, s) => n + s.discontinuities, 0);
  if (missing || extra) {
    const at = new Date((missing ?? extra).date * 1000);
    add(m, 'variant-discontinuity-differs', level, extra?.tag.line ?? 1, `${missing ? first.name : 'This playlist'} has an EXT-X-DISCONTINUITY at ${at.toISOString()}, and ${missing ? 'this playlist' : first.name} has none there.`, stitch);
  } else if (isWhole(a) && isWhole(b)) {
    // Some packagers write one at a key change, which subtitles do not need, so the count alone proves little there.
    if (count(a) !== count(b)) add(m, 'variant-discontinuity-differs', minor ? 'note' : level, 1, `Both playlists are complete, but ${first.name} has ${count(a)} EXT-X-DISCONTINUITY and this one has ${count(b)}.`, stitch);
  } else if (!minor && a.discontinuitySequence !== undefined && b.discontinuitySequence !== undefined) {
    const there = discontinuitiesByNumber(a);
    const wrong = [...discontinuitiesByNumber(b)].find(([n, s]) => there.has(n) && Math.abs(there.get(n).date - s.date) > NEAR);
    if (wrong) add(m, 'variant-discontinuity-differs', 'broken', wrong[1].discontinuity.line, `Discontinuity number ${wrong[0]} is at ${new Date(wrong[1].date * 1000).toISOString()} here, but at ${new Date(there.get(wrong[0]).date * 1000).toISOString()} in ${first.name}.`, 'Write the same EXT-X-DISCONTINUITY tags and the same EXT-X-DISCONTINUITY-SEQUENCE count in every variant and audio playlist.');
  }
}

function compareCueOuts(first, m, add) {
  const { missing, extra } = onlyInOne(first.pl, m.pl, CUE_OUT);
  const at = (missing ?? extra) && new Date((missing ?? extra).date * 1000).toISOString();
  if (at) add(m, 'variant-cue-out-differs', 'risky', extra?.tag.line ?? 1, `${missing ? first.name : 'This playlist'} has an EXT-X-CUE-OUT at ${at}. ${missing ? 'This playlist' : first.name} has none there.`, 'Write the break tags at the same time in every playlist.');
}

const isSubtitle = (pl) => TEXT.has(extensionOf(pl.segments[0].uri));

/** `members`: [{ name, isRendition, pl }]. Subtitles may be cut in another way. */
export function compareVariantStructure(members, add) {
  const all = members.filter((m) => !m.pl.isMultivariant && !m.pl.isDelta && m.pl.segments.length && !m.pl.all('EXT-X-IMAGES-ONLY').length);
  const media = all.filter((m) => !isSpecial(m.pl) && !isSubtitle(m.pl));
  const [first, ...rest] = media;
  if (!first) return;
  const over = all.find((m) => m.pl.isComplete);
  if (over) for (const m of all) if (!m.pl.isComplete) add(m, 'variant-end-missing', 'broken', 1, `${over.name} is complete, but this playlist has no EXT-X-ENDLIST.`, 'Write EXT-X-ENDLIST in every playlist when the stream is over.');
  // Subtitles in a single file cannot have the breaks.
  for (const m of all) if (!media.includes(m) && m.pl.segments.length > 1) compareDiscontinuityTags(first, m, true, add);
  for (const m of rest) {
    const [a, b] = [first.pl.targetDuration, m.pl.targetDuration];
    // One second apart is common in streams that play, because each playlist is rounded on its own.
    if (Math.abs(a - b) > 1) add(m, 'variant-target-duration', m.pl.isComplete ? 'note' : 'risky', m.pl.all('EXT-X-TARGETDURATION')[0].line, `EXT-X-TARGETDURATION is ${b} here and ${a} in ${first.name}.`, 'Use one target duration in every variant and audio playlist.');
    compareDiscontinuityTags(first, m, false, add);
  }
  // Some ad services read the break tags from the video only, so an audio playlist may have none.
  const tagged = media.filter((m) => !m.isRendition || m.pl.all(CUE_OUT).length);
  const main = tagged.find((m) => !m.isRendition);
  if (main) for (const m of tagged) if (m !== main) compareCueOuts(main, m, add);
  const has = (m) => m.pl.all('EXT-X-PROGRAM-DATE-TIME').length > 0;
  const dated = media.find(has);
  if (dated) for (const m of media) if (!has(m)) add(m, 'variant-clock-missing', 'risky', 1, `This playlist has no EXT-X-PROGRAM-DATE-TIME, but ${dated.name} has it.`, 'Write EXT-X-PROGRAM-DATE-TIME in every playlist, from the same clock.');
}
