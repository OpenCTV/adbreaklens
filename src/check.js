// Checks that need only the manifest text.

import { startOf } from './mpd.js';
import { checkSignaling, compareIds } from './signaling.js';
import { checkCues, compareFormats, compareLimits, compareTrackFormat } from './cues.js';
import { checkJoins } from './joins.js';
import { checkStructure } from './structure.js';
import { redactUrl, short } from './text.js';
import { parseScte35, parseScte35Xml, decodeBase64, announcedBreak, openEnded, closes, timedStarts, endsEvent, onlyEnds } from './scte35.js';

// Audio frames are 21 to 32 ms and video frames up to 42 ms, so differences
// up to one frame cannot be avoided. DP-0073 documents a stall at 48 ms.
export const FRAME = 0.045;
// One AAC frame at 48 kHz. A segment that adds less than this adds nothing.
const AUDIO_FRAME = 0.0214;
// Above this, common gap-jumping defaults no longer hide the hole.
export const LARGE = 0.5;

export const secs = (s) => (Number.isFinite(s) ? `${Number(s.toFixed(3))} s` : 'an unlimited time');
export const clock = (s) => {
  if (Math.abs(s) >= 86400) return secs(s);
  const sign = s < 0 ? '-' : '';
  const ms = Math.round(Math.abs(s) * 1000);
  const part = (n, w = 2) => String(n).padStart(w, '0');
  const h = Math.floor(ms / 3600000);
  const tail = ms % 1000 ? `.${part(ms % 1000, 3)}` : '';
  return `${sign}${h ? `${h}:` : ''}${part(Math.floor(ms / 60000) % 60)}:${part(Math.floor(ms / 1000) % 60)}${tail}`;
};

const known = new WeakMap();

/** Where a representation's media sits on the MPD timeline. Tracks with the same timeline share the answer. */
export function coverage(period, seg) {
  if (!seg.runs.length || period.start === undefined || seg.unsupported) return undefined;
  if (!known.has(seg.runs)) known.set(seg.runs, new Map());
  const answers = known.get(seg.runs);
  const key = `${period.start}|${seg.pto}|${seg.timescale}`;
  if (!answers.has(key)) answers.set(key, measure(period, seg));
  return answers.get(key);
}

function measure(period, seg) {
  const at = (t) => period.start + (t - seg.pto) / seg.timescale;
  const last = seg.runs[seg.runs.length - 1];
  const holes = [];
  const overlaps = [];
  for (let i = 1; i < seg.runs.length; i++) {
    const before = seg.runs[i - 1];
    const from = at(before.t + before.d * before.count);
    const to = at(seg.runs[i].t);
    if (to - from > FRAME) holes.push({ from, to, line: seg.runs[i].line });
    if (from - to > FRAME) overlaps.push({ from: to, to: from, line: seg.runs[i].line });
  }
  const cov = { start: at(seg.runs[0].t), end: last.count === Infinity ? Infinity : at(last.t + last.d * last.count), holes: longestOnly(holes), overlaps: longestOnly(overlaps) };
  cov.isPartial = cov.holes !== holes || cov.overlaps !== overlaps;
  cov.key = `${cov.start}|${cov.end}|${cov.holes.map((h) => h.from)}|${cov.overlaps.map((o) => o.from)}`;
  return cov;
}

// Gaps, and overlaps, that are listed for one timeline.
export const MAX_SPANS = 500;

function longestOnly(spans) {
  if (spans.length <= MAX_SPANS) return spans;
  return [...spans].sort((a, b) => b.to - b.from - (a.to - a.from)).slice(0, MAX_SPANS).sort((a, b) => a.from - b.from);
}

/** Newest media time the manifest can describe, for live streams. */
export function liveEdge(mpd, now) {
  if (!mpd.dynamic) return Infinity;
  const at = mpd.publishTime ?? now;
  return at === undefined || mpd.availabilityStart === undefined ? Infinity : at - mpd.availabilityStart;
}

const isPlayable = (t) => t.type === 'video' || t.type === 'audio';

/**
 * The media time to put at the start of the Period. Audio segments rarely
 * start exactly where the video does, so audio takes the time of the video.
 * With the time of its own first segment it would play out of sync.
 */
function offsetFor(seg, type, period) {
  const own = startOf(seg.runs[0], 0);
  const video = type === 'audio' ? period.tracks.find((t) => t.type === 'video')?.reps[0]?.segments : undefined;
  if (!video?.runs.length || video.indexed || seg.indexed) return own;
  const at = coverage(period, video);
  const inPlace = at && at.start - period.start <= FRAME && at.end > period.start;
  const time = inPlace ? video.pto : startOf(video.runs[0], 0);
  const apart = Number(own) / seg.timescale - Number(time) / video.timescale;
  if (!(apart <= FRAME && apart > -seg.runs[0].d / seg.timescale)) return own;
  if (![time, seg.timescale, video.timescale].every((n) => typeof n === 'bigint' || Number.isSafeInteger(n))) return Math.round((Number(time) / video.timescale) * seg.timescale);
  const [ticks, from, to] = [time, video.timescale, seg.timescale].map(BigInt);
  return (2n * ticks * to + from) / (2n * from);
}

/** The fix for a wrong offset, and the line to make it on. */
function offsetFix(seg, type, period) {
  const first = seg.runs[0];
  const target = offsetFor(seg, type, period);
  const line = seg.lineOf('presentationTimeOffset');
  if (!first.explicit && seg.pto) {
    return { line: first.line ?? line, fix: `The first <S> has no @t, which means 0. Set t="${seg.ptoText}" on it, to match presentationTimeOffset="${seg.ptoText}".` };
  }
  const inSeconds = seg.hasPto && seg.pto > 0 && Math.abs(seg.pto * seg.timescale - first.t) <= seg.timescale / 2;
  if (inSeconds) return { line, fix: `presentationTimeOffset="${seg.ptoText}" looks like seconds, but it counts in units of 1/${seg.timescale} s. Set it to "${target}".` };
  return { line, fix: `Set presentationTimeOffset="${target}" on the ${type} ${seg.element}${seg.hasPto ? ` (it is "${seg.ptoText}" now)` : ' (it is missing now, which means 0)'}, if the segment times are right.` };
}

/** Renditions often have a SegmentTimeline of their own, and one can be wrong. */
function checkCoverage(mpd, period, track, ctx) {
  const reported = new Set();
  const seen = new Set();
  for (const rep of track.reps) {
    const cov = coverage(period, rep.segments);
    if (seen.has(cov?.key)) continue;
    seen.add(cov?.key);
    const here = new Set();
    const add = (rule, level, where, message, fix) => {
      here.add(rule);
      // The first rendition speaks for the others with the same fault.
      if (reported.has(rule)) return;
      const which = rep === track.reps[0] || rep.id === undefined ? '' : ` This is rendition "${short(rep.id)}".`;
      ctx.add(rule, level, where, message + which, fix);
    };
    checkRendition(mpd, period, track, rep.segments, { ...ctx, add });
    for (const rule of here) reported.add(rule);
  }
}

function checkRendition(mpd, period, track, seg, ctx) {
  const here = { period: period.index, track: track.type, line: seg.line };
  const playable = isPlayable(track);

  if (seg.timeline && !seg.runs.length) {
    if (!(mpd.dynamic && period.isLast)) ctx.add('empty-track', 'risky', here, `The ${track.type} track in ${period.label} has an empty SegmentTimeline.`, 'Leave the Period out until every track has segments, or add the missing segments.');
    return;
  }
  const cov = coverage(period, seg);
  if (!cov) return;
  const { edge } = ctx;
  // Old segments leave a live manifest, so its oldest Period may start late.
  const trimmed = mpd.dynamic && (period.index === 0 || (mpd.window !== undefined && period.start < edge - mpd.window));

  // An on-demand file is listed as one piece, whatever part the Period uses.
  const wholeFile = seg.indexed === true;

  // Without a timescale, 90000 ticks are read as 25 hours.
  const longest = seg.hasTimescale || wholeFile ? 0 : seg.longest ?? 0;
  if (longest >= 1000 && longest > 2 * (period.duration ?? 1800)) {
    ctx.add('timescale-missing', playable ? 'broken' : 'risky', here, `The ${track.type} in ${period.label} has no timescale, so its times count in whole seconds, and a segment lasts ${secs(longest)}.`, `Add the timescale of the media to the ${seg.element}, for example timescale="90000".`);
    ctx.misplaced.add(period.index);
    return;
  }

  // The media is in the wrong place when it starts too early and runs out too.
  const shifted = !seg.nominal && !wholeFile && !trimmed && !(mpd.dynamic && period.isLast) && period.end !== undefined && period.start - cov.start > LARGE && period.end - cov.end > LARGE;

  // Nominal segments always start at the Period start.
  if (!seg.nominal) {
    const late = cov.start - period.start;
    const first = seg.runs[0];
    const firstEnd = cov.start + first.d / seg.timescale;
    const nothingInside = period.end !== undefined && (cov.start >= period.end - 0.001 || cov.end <= period.start + 0.001);
    const wrongPlace = nothingInside || (late > FRAME && !trimmed);
    if (wrongPlace) {
      const large = Math.abs(late) > LARGE || nothingInside;
      const where = nothingInside ? `None of the ${track.type} in ${period.label} falls inside the Period.` : `The first ${track.type} segment in ${period.label} starts ${secs(late)} after the Period does.`;
      // The very start of an on-demand stream is not an ad boundary.
      const serious = large && (nothingInside || period.index > 0);
      const { line, fix } = offsetFix(seg, track.type, period);
      ctx.add('offset-mismatch', !playable ? 'note' : serious ? 'broken' : 'risky', { ...here, line }, `${where} The Period starts at ${clock(period.start)}, but its first segment lands at ${clock(cov.start)}.`, fix);
      ctx.misplaced.add(period.index);
      return;
    }
    if (wholeFile) {
      // Its first subsegments may lie before the part in use.
    } else if (firstEnd <= period.start + 0.001) {
      const { line, fix } = offsetFix(seg, track.type, period);
      if (!mpd.dynamic || !trimmed) ctx.add('segments-outside-period', shifted && playable ? 'broken' : 'risky', { ...here, line }, `${period.label} lists ${track.type} segments that end before the Period starts. The first one lands at ${clock(cov.start)}, and the Period starts at ${clock(period.start)}.`, fix);
    } else if (late < -FRAME && track.type === 'video') {
      ctx.add('mid-segment-boundary', 'note', { ...here, line: first.line ?? seg.line }, `${period.label} starts ${secs(-late)} into its first ${track.type} segment.`, 'If you control the packager, start a new segment at the ad boundary.');
    }
  }

  // Tracks of one type that inherit the same timeline have the same gaps.
  const told = ctx.told.get(cov) ?? new Set();
  const isNew = !told.has(track.type);
  ctx.told.set(cov, told.add(track.type));
  for (const hole of isNew ? cov.holes : []) {
    const size = hole.to - hole.from;
    ctx.add('timeline-hole', !playable ? 'note' : size > LARGE ? 'broken' : 'risky', { ...here, line: hole.line ?? seg.line }, `The ${track.type} in ${period.label} has nothing between ${clock(hole.from)} and ${clock(hole.to)} (${secs(size)}).`, 'Add the missing segments, or fix @t and @d on the <S> entries around the hole.');
  }

  for (const { from, to, line } of isNew ? cov.overlaps : []) {
    ctx.add('timeline-overlap', !playable ? 'note' : to - from > LARGE ? 'broken' : 'risky', { ...here, line: line ?? seg.line }, `The ${track.type} in ${period.label} goes back in time: a segment starts at ${clock(from)}, but the one before it ends at ${clock(to)}. Two segments claim the same ${secs(to - from)}.`, 'Fix @t on this <S>, or @d and @r on the one before it.');
  }

  if (period.end === undefined || cov.end === Infinity) return;
  // Live: the rest of the Period may simply not be made yet.
  const unfinished = mpd.dynamic && (period.isLast || cov.end > edge - 60 && period.end > edge);
  const short = period.end - cov.end;
  const last = seg.runs[seg.runs.length - 1];
  const atLast = { ...here, line: last.line ?? seg.line };
  // At the very end there is no boundary to cross, so only a long hole counts.
  if (short > (period.isLast ? LARGE : FRAME) && !unfinished) {
    const level = !playable ? 'note' : short > LARGE && (!period.isLast || shifted) ? 'broken' : 'risky';
    const next = period.isLast ? 'the presentation ends' : 'the next Period starts';
    ctx.add('media-ends-early', level, atLast, `The ${track.type} in ${period.label} ends at ${clock(cov.end)}, but ${next} at ${clock(period.end)}. That leaves ${secs(short)} with nothing to play.`, `Add ${track.type} up to ${clock(period.end)}, or end the Period at ${clock(cov.end)}.`);
  }
  const over = -short;
  const lastLength = last.d / seg.timescale;
  if (over <= FRAME || wholeFile || seg.nominal && !seg.exactCount) return;
  const inside = lastLength - over;
  if (inside <= Math.min(AUDIO_FRAME, lastLength / 2)) {
    ctx.add('segments-outside-period', period.isLast ? 'note' : 'risky', atLast, `${period.label} lists ${track.type} segments that start ${inside > 0.001 ? `only ${secs(inside)} before the Period ends` : 'after the Period has ended'}. The Period ends at ${clock(period.end)}, and its ${track.type} runs to ${clock(cov.end)}.`, inside > 0.001 ? 'Remove the last segment. It adds less than one audio frame to this Period.' : 'Remove the segments that start at or after the Period end.');
  } else if (track.type === 'video' && !period.isLast) {
    ctx.add('mid-segment-boundary', 'note', atLast, `${period.label} ends ${secs(lastLength - over)} into its last ${track.type} segment.`, 'If you control the packager, start a new segment at the ad boundary.');
  }
}

function checkNumbering(period, track, ctx) {
  const seg = track.reps[0]?.segments;
  if (!seg?.nominal || seg.kind !== 'template' || !isPlayable(track)) return;
  if (period.index === 0 || seg.startNumber <= 1 || seg.pto) return;
  const guess = (seg.startNumber - 1) * seg.runs[0].d;
  ctx.add('number-restart-without-offset', 'risky', { period: period.index, track: track.type, line: seg.lineOf('startNumber') }, `The ${track.type} in ${period.label} starts at segment number ${seg.startNumber} and has no presentationTimeOffset.`, `Set presentationTimeOffset to the media time of segment ${seg.startNumber}. If all segments have the same length, that is "${guess}".`);
}

/** The run that lists the segment with this number, and its place in that run. */
export function runWith(seg, number) {
  const index = number - seg.startNumber;
  let [low, high] = [0, seg.runs.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (seg.runs[middle].index <= index) low = middle + 1;
    else high = middle;
  }
  const run = seg.runs[low - 1];
  return run && index < run.index + run.count ? { run, n: index - run.index } : undefined;
}

/** Media time in seconds of the segment with this number, if it is listed. */
function timeOfNumber(seg, number) {
  const found = runWith(seg, number);
  return found && (found.run.t + found.n * found.run.d) / seg.timescale;
}

const isNumbered = (seg) => seg.address !== undefined && !seg.unsupported && seg.runs.length > 0 && /\$Number/.test(seg.address) && !/\$(Time|SubNumber)/.test(seg.address);

/**
 * One number, one address, two media times: one of the lists is wrong. Returns
 * the first number that both list, if its times are over half a segment apart.
 * A fixed duration is only an average, so between two Periods it may drift.
 */
function clash(a, b, drift = 0) {
  if (!isNumbered(a) || !isNumbered(b) || a.address !== b.address) return undefined;
  const number = Math.max(a.startNumber, b.startNumber);
  const [x, y] = [timeOfNumber(a, number), timeOfNumber(b, number)];
  if (x === undefined || y === undefined) return undefined;
  const length = Math.min(a.runs[0].d / a.timescale, b.runs[0].d / b.timescale);
  const allowed = a.nominal || b.nominal ? drift * Math.max(x, y) + (drift ? 2 : 0.5) * length : length / 2;
  return Math.abs(x - y) > Math.max(LARGE, allowed) ? { number, before: x, after: y } : undefined;
}

/** Content that comes back after an ad has to go on counting its segments. */
function checkRepeatedNumbers(mpd, ctx) {
  const last = new Map();
  for (const p of mpd.periods) {
    for (const track of p.tracks.filter(isPlayable)) {
      const seg = track.reps[0]?.segments;
      if (!seg || !isNumbered(seg)) continue;
      const old = last.get(seg.address);
      last.set(seg.address, { seg, period: p });
      const found = old && old.period !== p && clash(old.seg, seg, 0.05);
      if (found) ctx.add('segment-number-reused', 'broken', { period: p.index, track: track.type, line: seg.lineOf('startNumber') }, `The ${track.type} in ${p.label} lists segment number ${found.number} at media time ${secs(found.after)}. The same file was at media time ${secs(found.before)} in ${old.period.label}, so it plays again.`, `Set startNumber to the number of the segment at presentationTimeOffset="${seg.ptoText}". It has to go on from ${old.period.label}.`);
    }
  }
}

const IDENTIFIER = /\$(RepresentationID|Bandwidth|Number|Time|SubNumber)?(%0\d+d)?\$/g;
const needsInit = (rep) => /mp4|webm|iso\.segment/i.test(rep.mime ?? '');

/** Whether a template gives every segment an address of its own. */
function checkAddresses(period, track, ctx) {
  if (!isPlayable(track)) return;
  const users = new Map();
  // Renditions share their template or repeat its mistakes: one finding is enough.
  const reported = new Set();
  const add = (rule, ...finding) => {
    if (!reported.has(rule)) ctx.add(rule, ...finding);
    reported.add(rule);
  };
  for (const rep of track.reps) {
    const seg = rep.segments;
    if (seg.kind !== 'template') continue;
    const here = { period: period.index, track: track.type };
    const mediaLine = seg.lineOf('media');
    const unknown = [['media', seg.media], ['initialization', seg.init]].flatMap(([name, text]) => (/\$[A-Za-z]+(%0\d+d)?\$/.exec((text ?? '').replace(IDENTIFIER, '')) ?? []).slice(0, 1).map((id) => [name, id]))[0];
    if (unknown) add('template-address', 'broken', { ...here, line: seg.lineOf(unknown[0]) }, `The ${unknown[0]} address of the ${track.type} in ${period.label} contains ${short(unknown[1])}, which DASH does not define.`, 'Use $RepresentationID$, $Bandwidth$, $Number$ or $Time$. The names are case-sensitive.');
    else if (seg.media !== undefined && seg.count > 1 && !/\$(Number|Time)(%0\d+d)?\$/.test(seg.media)) add('template-address', 'broken', { ...here, line: mediaLine }, `The media address of the ${track.type} in ${period.label} has neither $Number$ nor $Time$, so all its segments have the same address.`, 'Put $Number$ or $Time$ in the media attribute.');
    else if (seg.address !== undefined) {
      const other = users.get(seg.address);
      if (other !== undefined && other !== rep.id) add('renditions-share-address', 'broken', { ...here, line: mediaLine }, `The ${track.type} renditions "${short(other)}" and "${short(rep.id ?? '')}" in ${period.label} have the same segment addresses.`, 'Put $RepresentationID$ in the media and initialization attributes, or give each Representation its own BaseURL.');
      else users.set(seg.address, rep.id ?? '');
    }
    if (seg.media !== undefined && !seg.hasInit && needsInit(rep)) add('init-missing', 'broken', { ...here, line: seg.line }, `The ${track.type} in ${period.label} has no initialization segment.`, 'Add the initialization attribute to the SegmentTemplate.');
    if (seg.twoTimings) add('two-timings', 'risky', { ...here, line: seg.lineOf('duration') }, `The ${track.type} in ${period.label} has both a segment duration and a SegmentTimeline.`, 'Remove the duration attribute. The SegmentTimeline already gives the time of every segment.');
  }
}

/** The length of the whole stream, and where it begins. */
function checkTotal(mpd, ctx) {
  if (mpd.dynamic) return;
  const [first, last] = [mpd.periods[0], mpd.periods.at(-1)];
  if (first.start > LARGE) ctx.add('late-start', 'risky', { period: 0, line: first.line }, `${first.label} is the first one, but it starts at ${clock(first.start)}. Nothing plays before that.`, 'Start the first Period of an on-demand manifest at 0, and move the later ones with it.');
  if (last.start === undefined || last.remote || mpd.periods.some((p) => p.start > last.start)) return;
  const end = last.explicitDuration === undefined ? undefined : last.start + last.explicitDuration;
  if (mpd.duration === undefined) {
    if (end === undefined) ctx.add('duration-unknown', 'broken', { period: last.index, line: last.line }, `Nothing says when ${last.label} ends: it has no duration, and the MPD has no mediaPresentationDuration.`, `Add a duration to ${last.label}.`);
    return;
  }
  const from = end ?? last.start;
  const over = from - mpd.duration;
  if (over > LARGE || end === undefined && over >= 0) ctx.add('duration-mismatch', 'broken', { line: mpd.root.line }, `mediaPresentationDuration is ${secs(mpd.duration)}, but the Periods run ${end === undefined ? 'past' : 'to'} ${secs(from)}. A player that trusts it stops ${over > 0 ? `${secs(over)} early` : 'too early'}.`, 'Update mediaPresentationDuration when ads are added. It is where the last Period ends.');
  else if (over < -LARGE && end !== undefined) ctx.add('duration-mismatch', 'risky', { line: mpd.root.line }, `mediaPresentationDuration is ${secs(mpd.duration)}, but the last Period ends at ${secs(end)}.`, 'Set mediaPresentationDuration to where the last Period ends.');
}

/** What a live manifest promises about time, against what it lists. */
function checkLive(mpd, ctx) {
  const line = mpd.root.line;
  if (mpd.maxSegment !== undefined) {
    let worst;
    for (const p of mpd.periods) {
      for (const track of p.tracks.filter(isPlayable)) {
        const seg = track.reps[0]?.segments;
        if (!seg || seg.indexed || !seg.hasTimescale) continue;
        const length = (seg.longest ?? 0) / seg.timescale;
        const over = length - mpd.maxSegment;
        if (over > Math.max(LARGE, worst?.over ?? 0)) worst = { over, length, period: p, track };
      }
    }
    if (worst) ctx.add('max-segment-duration', 'risky', { line }, `maxSegmentDuration is ${secs(mpd.maxSegment)}, but ${worst.period.label} has a ${worst.track.type} segment of ${secs(worst.length)}.`, 'Set maxSegmentDuration to the longest segment in content and ads.');
  }
  if (!mpd.dynamic) return;
  if (mpd.availabilityStart === undefined) ctx.add('availability-start-missing', 'broken', { line }, 'This live manifest has no availabilityStartTime, so nobody can tell which segments exist now.', 'Add availabilityStartTime to the MPD, and never change it while the stream runs.');
  if (!mpd.root.first('UTCTiming')) ctx.add('no-clock-source', 'note', { line }, 'This live manifest has no UTCTiming element, so each player trusts its own clock.', 'Add a UTCTiming element, for example with the scheme urn:mpeg:dash:utc:http-iso:2014.');
  if (mpd.window === undefined) return;
  if (mpd.delay !== undefined && mpd.window > 0 && mpd.delay >= mpd.window) ctx.add('delay-exceeds-window', 'broken', { line }, `suggestedPresentationDelay is ${secs(mpd.delay)}, but timeShiftBufferDepth is only ${secs(mpd.window)}. The place where players should start is no longer available.`, 'Make suggestedPresentationDelay shorter than timeShiftBufferDepth.');

  const first = mpd.periods.find((p) => p.start !== undefined && p.tracks.some((t) => isPlayable(t) && t.reps.length));
  const track = first?.tracks.find((t) => isPlayable(t) && t.reps.length);
  const seg = track?.reps[0].segments;
  const cov = seg && !seg.nominal && coverage(first, seg);
  if (!cov || !Number.isFinite(ctx.edge)) return;
  const promised = Math.max(first.start, ctx.edge - mpd.window);
  const missing = cov.start - promised;
  if (missing > Math.max(30, mpd.window / 4) && cov.start < ctx.edge) ctx.add('window-not-filled', 'risky', { period: first.index, line: seg.line }, `timeShiftBufferDepth promises ${secs(mpd.window)}, but the ${track.type} starts ${secs(missing)} later than that. Seeking back that far fails.`, 'List the segments of the whole window, or make timeShiftBufferDepth shorter.');
}

function checkPeriods(mpd, ctx) {
  const seen = new Map();
  // For each Period, the next one after it with a known start.
  const nextPlaced = [];
  for (let i = mpd.periods.length - 2; i >= 0; i--) nextPlaced[i] = mpd.periods[i + 1].start === undefined ? nextPlaced[i + 1] : mpd.periods[i + 1];
  const early = mpd.periods.filter((p) => p.start < mpd.periods[p.index - 1]?.start);
  for (const p of early) {
    const prev = mpd.periods[p.index - 1];
    ctx.add('period-order', 'broken', { period: p.index, line: p.line }, `${p.label} starts at ${clock(p.start)}, but it is listed after ${prev.label}, which starts at ${clock(prev.start)}.`, 'List the Periods in the order they play.');
  }
  for (const p of mpd.periods) {
    const here = { period: p.index, line: p.line };
    if (p.id === undefined) {
      if (mpd.dynamic) ctx.add('period-id', mpd.periods.length > 1 ? 'broken' : 'note', here, `${p.label} has no id. Live manifests need one on every Period.`, 'Give every Period a unique id, and keep it for as long as the Period is listed.');
    } else if (seen.has(p.id)) {
      ctx.add('period-id', 'broken', here, `Period ${seen.get(p.id) + 1} and Period ${p.index + 1} both use the id "${short(p.id)}".`, 'Give every Period its own id. Do not number ads from 1 again in each break.');
    } else seen.set(p.id, p.index);

    if (p.remote && !p.imported) ctx.add('remote-period', 'note', here, `${p.label} points at ${redactUrl(p.remote)}.`, 'If your players do not support XLink, resolve the ad on the server.');

    const prev = mpd.periods[p.index - 1];
    if (!mpd.dynamic && p.start === undefined && prev?.start !== undefined && !prev.imported) {
      ctx.add('period-start-unknown', prev.remote ? 'risky' : 'broken', here, prev.remote
        ? `${p.label} has no start, and the remote Period before it (${prev.label}) has no duration. Nobody can tell when it starts until the remote Period is fetched.`
        : `${p.label} has no start, and the Period before it (${prev.label}) has no duration. Nothing says when it starts.`, `Add a start to ${p.label}, or a duration to ${prev.label}.`);
    }
    // A live manifest may announce a Period before its start is known. The
    // first one speaks for those that count on from it.
    if (mpd.dynamic && p.start === undefined && !prev) {
      ctx.add('period-start-unknown', 'risky', here, `${p.label} is the first one of a live manifest, and it has no start. Some players take that as 0, and others leave the Period out.`, 'Add a start to the first Period, PT0S if it begins at availabilityStartTime.');
    } else if (mpd.dynamic && p.start === undefined && prev.start !== undefined && !prev.remote) {
      const late = nextPlaced[p.index];
      ctx.add('period-start-unknown', late ? 'broken' : 'risky', here, `${p.label} has no start, and the Period before it (${prev.label}) has no duration. ${late ? `Nothing says when it starts, although ${late.label} after it does have a start.` : 'Players cannot play it until an update says when it starts.'}`, `Add a start to ${p.label} as soon as it is known, or a duration to ${prev.label}.`);
    }

    const next = mpd.periods[p.index + 1];
    if (!early.length && next && p.start !== undefined && p.explicitDuration !== undefined && next.start !== undefined) {
      const hole = next.start - (p.start + p.explicitDuration);
      if (hole > FRAME) ctx.add('period-gap', hole > LARGE ? 'broken' : 'risky', { period: next.index, line: next.line }, `${p.label} ends at ${clock(p.start + p.explicitDuration)}, but ${next.label} starts at ${clock(next.start)}. No Period covers the ${secs(hole)} between them.`, `Set the start of ${next.label} to ${secs(p.start + p.explicitDuration)}, or fix the duration of ${p.label}.`);
    }
    const empty = p.explicitDuration === 0 || p.explicitStart !== undefined && next?.explicitStart === p.explicitStart;
    if (empty && !p.remote) ctx.add('short-period', p.tracks.some((t) => t.reps.length) ? 'broken' : 'risky', here, `${p.label} has a duration of zero.`, 'Leave out the Period of an ad slot that was not filled.');
    if (!p.isLast && p.duration > 0 && p.duration < 1 && p.tracks.length) ctx.add('short-period', 'risky', here, `${p.label} lasts only ${secs(p.duration)}.`, 'Merge it into a neighbor if it is an unfilled ad slot.');
    if (!mpd.dynamic && p.isLast && p.explicitDuration === undefined && !p.remote && mpd.duration !== undefined) ctx.add('no-period-duration', 'note', here, `${p.label} has no duration attribute.`, `Add duration="PT${Number((p.duration ?? 0).toFixed(3))}S" if the manifest is the input of an ad insertion service.`);
  }
}

/** A live timeline only grows when the player asks for the manifest again. */
function checkUpdates(mpd, ctx) {
  const last = mpd.periods.at(-1);
  if (!mpd.dynamic || mpd.updatePeriod !== undefined || last.duration !== undefined) return;
  const listed = last.tracks.some((t) => isPlayable(t) && t.reps.some((r) => r.segments.timeline));
  const toldInMedia = mpd.root.deep('InbandEventStream').some((n) => n.attr('schemeIdUri') === 'urn:mpeg:dash:event:2012');
  if (listed && !toldInMedia) ctx.add('no-update', 'risky', { line: mpd.root.line }, 'This live manifest has no minimumUpdatePeriod, and its last Period is still open. Players are never told to load it again, so they miss later segments and ad breaks.', 'Add minimumUpdatePeriod to the MPD, for example minimumUpdatePeriod="PT2S".');
}

/** Same codec family, whatever the profile: avc1.64001f and avc3.4d401f differ. */
const codecFamily = (codecs) => (codecs ?? '').split(',')[0].trim().split('.')[0].toLowerCase();

function families(track) {
  return [...new Set(track.reps.map((r) => codecFamily(r.codecs)).filter(Boolean))].sort();
}

/** Audio and video in one file are listed as one track with both codecs. */
const holdsAudio = (rep) => (rep.codecs ?? '').includes(',') && /(^|,)\s*(mp4a|ac-|ec-|opus|flac|dts)/i.test(rep.codecs);

const pickTracks = (period, type) => period.tracks.filter((t) => t.type === type && t.reps.length);

/** Compares every Period with the one before it. */
function checkBoundaries(mpd, ctx) {
  const full = mpd.periods.filter((p) => p.tracks.length && !p.remote);
  const having = {};
  for (const type of ['video', 'audio', 'text']) having[type] = full.filter((p) => pickTracks(p, type).length).length;

  for (const p of full) {
    for (const type of ['video', 'audio', 'text']) {
      const others = having[type];
      if (!others || pickTracks(p, type).length) continue;
      const what = type === 'text' ? 'subtitle' : type;
      if (type === 'text') ctx.add('missing-text', 'note', { period: p.index, track: type, line: p.line }, `${p.label} has no ${what} track. ${others} of ${full.length} Periods have one.`, 'Add an empty subtitle track to the ad Period, or test captions across the break on your players.');
      else if (type === 'audio' && pickTracks(p, 'video').some((t) => t.reps.some(holdsAudio))) ctx.add('missing-audio-or-video', 'risky', { period: p.index, track: type, line: pickTracks(p, 'video')[0].line }, `${p.label} has its audio in the same files as its video. ${others} of ${full.length} Periods have a separate audio track.`, 'Package the ad like the content, with audio and video in separate files.');
      else ctx.add('missing-audio-or-video', 'risky', { period: p.index, track: type, line: p.line }, `${p.label} has no ${what} track. ${others} of ${full.length} Periods have one.`, type === 'audio' ? 'Add a silent audio track to this Period.' : 'Add a video track, for example a still slate, to this Period.');
    }
  }

  full.forEach((p, i) => {
    const prev = full[i - 1];
    if (!prev) return;
    const earlier = full.slice(0, i - 1);
    // Going back to something played before means the Period in between is
    // the odd one out, so that is the one to change.
    const odd = (type, a, b, same) => (earlier.some((q) => pickTracks(q, type).some(same)) ? a : b);
    for (const type of ['video', 'audio', 'text']) {
      const [a, b] = [pickTracks(prev, type), pickTracks(p, type)];
      if (!a.length || !b.length) continue;
      const kinds = [a[0].reps[0].segments.kind, b[0].reps[0].segments.kind];
      if (kinds[0] !== kinds[1] && !kinds.includes('none')) ctx.add('addressing-change', 'note', { period: p.index, track: type, line: b[0].line }, `The ${type} uses ${kindName[kinds[0]]} in ${prev.label} and ${kindName[kinds[1]]} in ${p.label}.`, 'Package ads and content with the same addressing if a service in your chain rejects this.');
      if (type === 'text') continue;
      const [fa, fb] = [a, b].map((ts) => new Set(ts.flatMap(families)));
      const here = { period: p.index, track: type, line: b[0].line };
      if (fa.size && fb.size && ![...fa].some((f) => fb.has(f))) {
        ctx.add('codec-change', 'risky', { ...here, line: odd(type, a, b, (t) => families(t).some((f) => fb.has(f)))[0].reps[0].codecsLine }, `The ${type} codec changes from ${[...fa].join(', ')} in ${prev.label} to ${[...fb].join(', ')} in ${p.label}.`, 'Encode the ad with the same codec and sample entry as the content.');
      } else if (type === 'audio') {
        const [ra, rb] = [a[0].reps[0], b[0].reps[0]];
        const from = odd(type, a, b, (t) => t.reps[0].rate === rb.rate && t.reps[0].channels === rb.channels)[0].reps[0];
        const changes = [];
        let line;
        if (ra.rate && rb.rate && ra.rate !== rb.rate) {
          changes.push(`sample rate from ${ra.rate} to ${rb.rate} Hz`);
          line = from.rateLine;
        }
        if (ra.channels && rb.channels && ra.channels !== rb.channels) {
          changes.push(`channel layout from ${ra.channels} to ${rb.channels}`);
          line ??= from.channelsLine ?? from.line;
        }
        if (changes.length) ctx.add('audio-format-change', 'risky', { ...here, line }, `Between ${prev.label} and ${p.label} the audio changes its ${changes.join(' and its ')}.`, 'Encode the ad audio with the same sample rate and channel layout as the content.');
      }
    }
  });
}

const kindName = { template: 'SegmentTemplate', list: 'SegmentList', base: 'SegmentBase', file: 'a single file' };

function checkEncryption(mpd, ctx) {
  const full = mpd.periods.filter((p) => p.tracks.some(isPlayable));
  const locked = (p) => p.tracks.some((t) => isPlayable(t) && t.encrypted);
  const firstLocked = full.findIndex(locked);
  if (firstLocked < 0) return;
  if (firstLocked > 0) {
    const p = full[firstLocked];
    ctx.add('starts-clear-then-encrypted', 'risky', { period: p.index, line: p.line }, `${full[0].label} is not encrypted. The first encrypted Period is ${p.label}.`, 'Test a cold start on every device you support. If one fails, start with an encrypted Period or make the player set up DRM before the first ad.');
  }
  full.forEach((p, i) => {
    if (i <= firstLocked || locked(p) === locked(full[i - 1])) return;
    const [from, to] = locked(p) ? ['clear', 'encrypted'] : ['encrypted', 'clear'];
    ctx.add('encryption-switch', 'note', { period: p.index, line: p.line }, `Playback goes from ${from} to ${to} at the start of ${p.label}.`, 'Test this switch on the devices you support.');
  });
  for (const type of ['video', 'audio']) {
    let last;
    for (const p of full) {
      const kids = [...new Set(pickTracks(p, type).flatMap((t) => t.kids))].sort();
      if (!kids.length) continue;
      if (last && !kids.some((k) => last.kids.includes(k))) ctx.add('key-change', 'note', { period: p.index, track: type, line: p.line }, `The ${type} key in ${p.label} is not one of the keys used in ${last.label}.`, 'Make sure the license covers both keys, or that the player can ask for a second license in time.');
      last = { kids, label: p.label };
    }
  }
}

const isScte35 = (scheme) => /scte35|scte:35/i.test(scheme);

/** Events have to start before this many seconds into the Period. */
function eventLimit(mpd, period, edge) {
  if (!(mpd.dynamic && period.isLast)) return period.duration;
  if (period.explicitDuration !== undefined) return period.explicitDuration;
  // An open Period may announce events ahead, but not by an hour.
  return Number.isFinite(edge) && period.start !== undefined ? Math.max(0, edge - period.start) + 3600 : undefined;
}

/** The clock that puts a misplaced event inside its Period, if there is one. */
function wrongClock(period, stream, event, length) {
  if (stream.pto || event.time <= length) return undefined;
  const seg = period.tracks.find(isPlayable)?.reps[0]?.segments;
  const clocks = [{ name: 'the start of the media timeline', offset: seg?.pto ? seg.pto / seg.timescale : 0 }, { name: 'the start of the stream', offset: period.start ?? 0 }];
  return clocks.find(({ offset }) => offset > 0 && event.time - offset >= -LARGE && event.time - offset <= length);
}

function checkEvents(mpd, ctx) {
  const seen = new Map();
  // Some ad services restart their ids in every Period, so report that once.
  const reused = new Map();
  for (const p of mpd.periods) {
    for (const stream of p.events) {
      for (const event of stream.events) {
        const here = { period: p.index, line: event.line };
        const name = `${isScte35(stream.scheme) ? 'SCTE-35 cue' : 'Event'}${event.id === undefined ? '' : ` "${short(event.id)}"`} in ${p.label}`;
        const length = eventLimit(mpd, p, ctx.edge);
        if (length !== undefined) {
          const noTimescale = !stream.hasTimescale && Math.max(event.raw, event.duration ?? 0) > length && Math.max(event.raw, event.duration ?? 0) >= 1000;
          const clockUsed = noTimescale ? undefined : wrongClock(p, stream, event, length);
          const line = noTimescale ? stream.line : event.line;
          const hint = noTimescale
            ? 'The EventStream has no timescale, so its times count in whole seconds. Add the right timescale, for example timescale="90000".'
            : clockUsed ? `Its time counts from ${clockUsed.name}. Set presentationTimeOffset="${Math.round(clockUsed.offset * stream.timescale)}" on the EventStream.`
            : 'Put the event in the Period where it happens, or fix presentationTime, presentationTimeOffset or timescale on the EventStream.';
          const level = noTimescale || clockUsed ? 'broken' : 'risky';
          if (event.time > length + 0.001) ctx.add('event-outside-period', level, { ...here, line }, `${name} is timed ${secs(event.time)} after the Period starts, but the Period ${p.duration === undefined ? 'has run for' : 'lasts'} only ${secs(length)}.`, hint);
          else if (noTimescale && event.duration > 100 * Math.max(length, 60)) {
            ctx.add('event-outside-period', 'broken', { ...here, line }, `${name} lasts ${secs(event.duration)}, but the Period ${p.duration === undefined ? 'has run for' : 'lasts'} only ${secs(length)}.`, hint);
            ctx.lengthReported.push(event);
          }
          else if (event.time + (event.duration ?? 0) < -0.001) ctx.add('event-outside-period', 'risky', { ...here, line }, `${name} is over ${secs(-event.time - (event.duration ?? 0))} before its Period starts.`, hint);
        }
        if (isScte35(stream.scheme)) checkCue(mpd, p, event, name, here, ctx);
        if (event.id !== undefined && event.payload) {
          const key = `${stream.scheme}|${stream.value ?? ''}|${event.id}`;
          const other = seen.get(key);
          // Within one Period, a repeat at the same time only updates the event.
          if (other && other.payload !== event.payload && (other.period !== p.index || other.time !== event.raw)) {
            // The cue that ends a break often repeats the id of the one that opened it.
            const isPair = onlyEnds(event.cue) && !onlyEnds(other.cue);
            const level = other.period === p.index || isScte35(stream.scheme) && !isPair ? 'risky' : 'note';
            const first = reused.get(stream.scheme);
            const message = `Event id "${short(event.id)}" is used ${other.period === p.index ? `twice in ${p.label}` : `in Period ${other.period + 1} and in Period ${p.index + 1}`}, with different content (${stream.scheme}).`;
            if (first) {
              first.more++;
              // The worst case is the one to show.
              if (level === 'risky' && first.level !== level) Object.assign(first, { here, level, message });
            }
            // Ad services count the events of each ad from 1, and most players follow.
            else reused.set(stream.scheme, { here, more: 0, level, message });
          } else if (!other) seen.set(key, { payload: event.payload, period: p.index, time: event.raw, cue: event.cue });
        }
      }
    }
  }
  for (const { here, more, level, message } of reused.values()) {
    ctx.add('event-id-reused', level, here, `${message}${more ? ` ${more} more ${more === 1 ? 'event repeats' : 'events repeat'} an id like this.` : ''}`, 'Give each event its own id across the whole manifest.');
  }
}

// How many cues later the end of a break is looked for.
const MAX_AHEAD = 1000;

/** All cues that could be read, in order, with their place on the timeline. */
const readCues = (mpd) => mpd.periods.flatMap((period) => period.events.flatMap((stream) => stream.events.filter((e) => e.cue && !e.cue.error).map((event) => ({ period, event, time: period.start + event.time }))));

function readBinary(text) {
  const bytes = decodeBase64(text);
  return bytes ? parseScte35(bytes) : { error: text ? 'it is not valid base64' : 'it is empty' };
}

export const CUE_PROBLEMS = {
  length: ['cue-length-fields', 'broken', 'Copy the cue unchanged from the encoder, or fix the step that builds it. Recompute its CRC-32 afterwards.'],
  reserved: ['cue-reserved-value', 'risky', 'Use a value that SCTE 35 defines, such as splice_insert, or time_signal with segmentation type 0x34 or 0x35.'],
  'return-duration': ['cue-return-duration', 'note', 'Leave the break duration out of cues that return to the network.'],
};

function checkCue(mpd, period, event, name, here, ctx) {
  if (event.binary === undefined) {
    if (!event.spliceXml && !event.payload) ctx.add('scte35-unreadable', 'broken', here, `${name} has no SCTE-35 content.`, 'Put the base64 splice_info_section in <Signal><Binary>.');
    if (!event.spliceXml) return;
  }
  const cue = event.binary === undefined ? parseScte35Xml(event.spliceXml) : readBinary(event.binary);
  event.cue = cue;
  if (cue.error) {
    ctx.add('scte35-unreadable', 'broken', { ...here, line: event.binaryLine ?? event.line }, `${name} cannot be decoded: ${cue.error}.`, 'Copy the cue unchanged from the encoder, or fix the step that rewrites it.');
    return;
  }
  for (const { kind, message } of cue.problems) {
    const [rule, level, fix] = CUE_PROBLEMS[kind];
    ctx.add(rule, level, { ...here, line: event.binaryLine ?? event.line }, `${name} can be read, but ${message}.`, fix);
  }
  const announced = announcedBreak(cue);
  if (announced === undefined || announced === 0) return;
  if (!ctx.lengthReported.includes(event) && event.duration !== undefined && event.duration > 0 && Math.abs(event.duration - announced) > LARGE) {
    // A splice_insert states the length of the break. A segmentation descriptor may only estimate it.
    ctx.add('break-length-mismatch', cue.breakDuration > 0 ? 'broken' : 'risky', here, `${name} says the break is ${secs(announced)} long, but its Event duration is ${secs(event.duration)}.`, 'Make Event@duration match the cue, in units of the EventStream timescale.');
    ctx.lengthReported.push(event);
  }
}

const mainVideos = new WeakMap();

/** Segments of the first video track. Looked up once, because many cues can ask. */
export function mainVideo(p) {
  if (!mainVideos.has(p)) mainVideos.set(p, p.tracks.find((t) => t.type === 'video' && t.reps.length)?.reps[0].segments);
  return mainVideos.get(p);
}

/** Whether content went on behind the ads, so that its media time still fits the clock. */
function staysOnClock(before, back) {
  const [a, b] = [mainVideo(before), mainVideo(back)];
  if (!a || !b || a.nominal && !a.hasPto || b.nominal && !b.hasPto || before.start === undefined || before.start === back.start) return false;
  return Math.abs(back.start - before.start - (b.pto / b.timescale - a.pto / a.timescale)) <= LARGE;
}

/**
 * Compares the length a cue gives with where the break ends. An end cue has
 * the last word: it may end a break early, but not late. Without one, content
 * has to be back when the announced length is over.
 */
/**
 * How long a break lasts is measured only between times that the manifest
 * writes down. Nothing here adds up durations: a Period without a written start
 * leaves the check out.
 */
function checkBreakLengths(mpd, ctx) {
  const cues = readCues(mpd);
  const reported = new Set(ctx.lengthReported);
  cues.forEach(({ period, event, time }, i) => {
    if (reported.has(event)) return;
    const report = (message, fix) => ctx.add('break-length-mismatch', 'risky', { period: period.index, line: event.line }, `SCTE-35 cue${event.id === undefined ? '' : ` "${short(event.id)}"`} in ${period.label} says ${message}`, fix);
    let ended = false;
    for (const start of timedStarts(event.cue)) {
      const end = cues.slice(i + 1, i + MAX_AHEAD).find((c) => endsEvent(c.event.cue, start));
      if (!end) continue;
      ended = true;
      if (end.period !== period && (period.explicitStart === undefined || end.period.explicitStart === undefined)) continue;
      const actual = end.time - time;
      if (actual - start.duration <= LARGE) continue;
      report(`the break is ${secs(start.duration)} long, but the cue that ends it comes after ${secs(actual)}.`, 'Trim the ads to the length in the cue, or send a cue with the real length.');
      return;
    }
    const announced = announcedBreak(event.cue);
    if (ended || !announced || period.explicitStart === undefined || Math.abs(event.time) > LARGE) return;
    const before = mpd.periods[period.index - 1];
    if (!before?.sourceKey || before.sourceKey === period.sourceKey) return;
    const back = mpd.periods.slice(period.index).find((q) => q.sourceKey === before.sourceKey);
    const fix = 'Fill the rest of the break with a slate, or trim the ads to the break length.';
    if (back) {
      if (back.explicitStart === undefined) return;
      const actual = back.explicitStart - period.explicitStart;
      // The channel's own spots can fill the rest of a break that was replaced in part.
      if (actual < announced && staysOnClock(before, back)) return;
      if (Math.abs(actual - announced) > LARGE) report(`the break is ${secs(announced)} long, but content returns after ${secs(actual)}.`, fix);
      return;
    }
    // Content may return from another address. Its Period still has to start
    // when the break is over.
    const last = mpd.periods.at(-1);
    const until = mpd.dynamic ? last.explicitStart : mpd.duration;
    if (until === undefined || mpd.periods.some((p) => p.explicitStart === undefined)) return;
    const over = period.start + announced;
    if (mpd.dynamic && over > until - LARGE) return;
    if ([...mpd.periods.map((p) => p.start), until].some((t) => Math.abs(t - over) <= LARGE)) return;
    report(over > until ? `the break is ${secs(announced)} long, but the stream ends ${secs(until - period.start)} after the cue.` : `the break is ${secs(announced)} long, but no Period starts or ends at ${clock(over)}, when it should be over.`, fix);
  });
}

/** Where a Period comes from. Some streams use one template for everything. */
const origin = (p) => `${p.sourceKey}|${pickTracks(p, 'video').flatMap((t) => t.reps.map((r) => r.id)).sort().join(' ')}`;

/**
 * A cue that opens a break with no length needs a second cue to end it. Only
 * reported once content is back, because until then a live break may be running.
 */
function checkOpenBreaks(mpd, ctx) {
  const cues = readCues(mpd);
  cues.forEach(({ period, event }, i) => {
    if (event.duration > 0) return;
    const left = openEnded(event.cue).filter((start) => !cues.slice(i, i + MAX_AHEAD).some((c) => closes(c.event.cue, start)));
    if (!left.length) return;
    const atEnd = period.duration !== undefined && Math.abs(event.time - period.duration) <= LARGE;
    const first = period.index + (atEnd ? 1 : 0);
    const [before, inside] = [mpd.periods[first - 1], mpd.periods[first]];
    if (!inside || inside.isLast) return;
    const replaced = before && origin(before) !== origin(inside);
    const back = replaced && mpd.periods.slice(first + 1).find((p) => origin(p) === origin(before));
    // An on-demand manifest is complete, so no end cue can still come.
    if (!back && mpd.dynamic) return;
    ctx.add('break-never-closes', 'risky', { period: period.index, line: event.line }, `SCTE-35 cue${event.id === undefined ? '' : ` "${short(event.id)}"`} in ${period.label} opens a break (${left.map((s) => s.name).join(', ')}) with no length. ${back ? `Content returns in ${back.label}, but no cue ends the break.` : 'No later cue in this on-demand manifest ends it.'}`, 'Send the matching end cue when content returns, or put the break length in the opening cue.');
  });
}

/** After a break, content should go on where it stopped, or skip the break. */
function checkResume(mpd, ctx) {
  const lastBySource = new Map();
  for (const p of mpd.periods) {
    const track = pickTracks(p, 'video')[0] ?? pickTracks(p, 'audio')[0];
    const seg = track?.reps[0].segments;
    if (!p.sourceKey || p.start === undefined || !seg?.runs.length) continue;
    const from = seg.pto / seg.timescale;
    const before = lastBySource.get(p.sourceKey);
    lastBySource.set(p.sourceKey, { period: p, end: p.duration === undefined ? undefined : from + p.duration });
    if (!before || before.end === undefined || before.period.index === p.index - 1) continue;
    if (ctx.misplaced.has(p.index) || ctx.misplaced.has(before.period.index)) continue;
    const numbered = seg.nominal && !seg.pto && seg.startNumber > 1;
    // An ad that plays twice starts again from its beginning.
    if (numbered || from <= 0.001) continue;
    const breakLength = p.start - before.period.end;
    const skipped = from - before.end;
    if (Math.abs(skipped) <= LARGE || Math.abs(skipped - breakLength) <= LARGE) continue;
    const what = skipped < 0 ? `repeats ${secs(-skipped)} of content` : `skips ${secs(skipped)} of content`;
    ctx.add('content-jump', 'risky', { period: p.index, track: track.type, line: seg.lineOf('presentationTimeOffset') }, `${p.label} ${what}. ${before.period.label} stopped at media time ${secs(before.end)}, and this Period resumes at ${secs(from)}, after a break of ${secs(breakLength)}.`, 'Resume at the media time where the content stopped. For live replacement, resume at that time plus the break length.');
  }
}

function checkSteering(mpd, ctx) {
  if (!mpd.steering) return;
  const users = new Map();
  for (const p of mpd.periods) {
    for (const b of p.node.deep('BaseURL')) {
      const loc = b.attr('serviceLocation');
      if (!loc || !p.sourceKey) continue;
      let host;
      try {
        host = new URL(b.text.trim()).host;
      } catch {
        continue;
      }
      const first = users.get(loc);
      if (!first) users.set(loc, { host, period: p });
      else if (first.host !== host && first.period.sourceKey !== p.sourceKey) {
        ctx.add('shared-service-location', 'risky', { period: p.index, line: b.line }, `serviceLocation "${loc}" is ${first.host} in ${first.period.label} and ${host} in ${p.label}.`, 'Give ad hosts their own serviceLocation names.');
      }
    }
  }
}

export function checkManifest(mpd, add, now) {
  const ctx = { add, now, edge: liveEdge(mpd, now), misplaced: new Set(), told: new Map(), lengthReported: [] };
  checkPeriods(mpd, ctx);
  checkUpdates(mpd, ctx);
  checkTotal(mpd, ctx);
  checkLive(mpd, ctx);
  checkRepeatedNumbers(mpd, ctx);
  for (const p of mpd.periods) {
    if (p.start === undefined) continue;
    for (const track of p.tracks) {
      if (track.type === 'image' || track.type === 'other') continue;
      // A Period of zero length plays nothing, and is reported as that.
      if (p.duration !== 0) checkCoverage(mpd, p, track, ctx);
      checkAddresses(p, track, ctx);
      checkNumbering(p, track, ctx);
    }
  }
  checkStructure(mpd, ctx);
  checkBoundaries(mpd, ctx);
  checkEncryption(mpd, ctx);
  checkEvents(mpd, ctx);
  checkBreakLengths(mpd, ctx);
  checkOpenBreaks(mpd, ctx);
  checkResume(mpd, ctx);
  checkSteering(mpd, ctx);
  checkSignaling(mpd, ctx);
  checkJoins(mpd, ctx);
  checkCues(mpd, ctx);
}

/** End of the newest listed segment. */
function lastListed(mpd) {
  let newest = -Infinity;
  for (const p of mpd.periods) {
    for (const t of p.tracks.filter(isPlayable)) {
      const seg = t.reps[0]?.segments;
      const end = seg && !seg.nominal ? coverage(p, seg)?.end : undefined;
      if (end > newest) newest = end;
    }
  }
  return newest;
}

/** Tracks and events of one Period that an update has changed. */
function compareTracks(old, p, add) {
  const here = { period: p.index, line: p.line };
  const name = (t) => t.id ?? `${t.type}/${t.lang ?? ''}`;
  const [was, is] = [old.tracks.map(name), p.tracks.map(name)];
  if (was.length === is.length && was.every((n, i) => n === is[i])) return true;
  const [before, now] = [new Set(was), new Set(is)];
  const gone = old.tracks.filter((t) => isPlayable(t) && !now.has(name(t)));
  const moved = !gone.length && was.filter((n) => now.has(n)).join() !== is.filter((n) => before.has(n)).join() && p.tracks.some((t) => t.id === undefined);
  add('update-changed-tracks', gone.length || moved ? 'broken' : 'risky', here, `The tracks of ${p.label} were [${was.join(', ')}] and are now [${is.join(', ')}].`, moved ? 'Keep the order of the AdaptationSets, and give each one an id.' : 'List all tracks when the Period first appears, and keep their order and ids.');
  return false;
}

function compareRenditions(a, b, here, label, add) {
  const [was, is] = [a, b].map((t) => new Set(t.reps.map((r) => r.id)));
  const gone = [...was].filter((id) => !is.has(id));
  if (!gone.length) return true;
  const list = (ids) => [...ids].map((id) => short(id ?? 'no id')).join(', ');
  add('update-changed-renditions', gone.length === was.size ? 'broken' : 'risky', { ...here, line: b.line }, `The ${b.type} renditions of ${label} were [${list(was)}] and are now [${list(is)}].`, 'Keep the id of every Representation for as long as its Period is listed.');
  return false;
}

function compareEvents(old, p, add) {
  const read = (period) => {
    const found = new Map();
    for (const s of period.events) {
      for (const e of s.events) {
        if (e.id === undefined) continue;
        const key = `${s.scheme}|${s.value ?? ''}|${e.id}`;
        // An id that is used twice cannot be followed.
        found.set(key, found.has(key) ? undefined : e);
      }
    }
    return found;
  };
  const before = read(old);
  for (const [key, event] of read(p)) {
    const was = before.get(key);
    if (!was || !event || Math.abs(was.time - event.time) <= LARGE) continue;
    add('update-moved-event', 'broken', { period: p.index, line: event.line }, `Event "${short(event.id)}" in ${p.label} was ${secs(was.time)} after the start of the Period and is now at ${secs(event.time)}.`, 'Give an event at another time a new id. Never move one that was already published.');
  }
}

/** Compares two versions of the same live manifest, older one first. */
export function compareManifests(older, newer, add) {
  if (newer.publishTime < older.publishTime) {
    const [was, is] = [older, newer].map((m) => new Date(m.publishTime * 1000).toISOString());
    const edges = [older, newer].map(lastListed);
    const lost = edges[1] === -Infinity ? 'all' : `the newest ${secs(edges[0] - edges[1])}`;
    add('update-went-back', edges[1] < edges[0] - LARGE ? 'broken' : 'risky', { line: newer.root.line }, `publishTime went back from ${was} to ${is}${edges[1] < edges[0] - LARGE ? `, and ${lost} of the media is gone` : ''}.`, 'Make every server and cache return the newest manifest. If you compare two saved files, check that the older one is given as the older one.');
    // Every other difference would be reported the wrong way around.
    return;
  }
  const ids = new Set(older.periods.map((p) => p.id));
  const grown = newer.periods.some((p) => p.id !== undefined && !ids.has(p.id));
  if (newer.publishTime !== undefined && newer.publishTime === older.publishTime && newer.dynamic) add('update-same-publish-time', grown ? 'risky' : 'note', { line: newer.root.line }, `The two manifests differ, but both have publishTime ${new Date(newer.publishTime * 1000).toISOString()}.`, 'Set publishTime to the time of each new version, also when an ad service changes the manifest.');
  checkRemoved(older, newer, add);
  checkTakenOver(older, newer, add);
  compareIds(older, newer, add);
  compareLimits(older, newer, add);
  const budget = { left: MAX_COMPARED };
  const before = new Map(older.periods.filter((p) => p.id !== undefined).map((p) => [p.id, p]));
  for (const p of newer.periods) {
    const old = before.get(p.id);
    if (!old || p.id === undefined) continue;
    const here = { period: p.index, line: p.line };
    if (old.start !== undefined && p.start !== undefined && Math.abs(old.start - p.start) > 0.001) {
      add('update-moved-period', 'broken', here, `${p.label} started at ${clock(old.start)} in the earlier manifest and starts at ${clock(p.start)} in the later one.`, 'Use a new id for a new Period, and never move a Period that was already published.');
      continue;
    }
    // The tracks of a remote Period are in another file.
    if (old.remote || p.remote) continue;
    compareEvents(old, p, add);
    compareFormats(old, p, here, add);
    if (!compareTracks(old, p, add)) continue;
    p.tracks.forEach((track, i) => {
      const [a, b] = [old.tracks[i].reps[0]?.segments, track.reps[0]?.segments];
      if (!a || !b) return;
      const at = { ...here, track: track.type, line: b.line };
      if (!compareRenditions(old.tracks[i], track, at, p.label, add)) return;
      compareTrackFormat(old.tracks[i], track, at, p.label, add);
      if (a.pto / a.timescale !== b.pto / b.timescale) {
        // By more than this, the picture jumps to another place in the stream.
        const shift = Math.abs(b.pto / b.timescale - a.pto / a.timescale);
        add('update-changed-offset', shift > LARGE ? 'broken' : 'risky', { ...at, line: b.lineOf('presentationTimeOffset') }, `The ${track.type} presentationTimeOffset in ${p.label} changed from ${a.ptoText} to ${b.ptoText}.`, 'Keep presentationTimeOffset fixed for the life of the Period. To drop old segments, change @t on the first <S>.');
        return;
      }
      const renumbered = clash(a, b);
      if (renumbered) {
        add('update-renumbered', 'broken', { ...at, line: b.lineOf('startNumber') }, `Segment number ${renumbered.number} of the ${track.type} in ${p.label} was at media time ${secs(renumbered.before)} and is now at ${secs(renumbered.after)}.`, 'Raise startNumber by one for every segment that you remove from the start.');
        return;
      }
      const [endBefore, endNow] = [coverage(old, a)?.end, coverage(p, b)?.end];
      if (!a.nominal && !old.isLast && !p.isLast && old.end !== undefined && endBefore >= old.end - LARGE && endNow > endBefore + LARGE) {
        add('update-extended-ended-period', 'broken', { ...at, line: b.runs.at(-1).line ?? b.line }, `${p.label} ended at ${clock(old.end)}, but this update adds ${track.type} to it, up to ${clock(endNow)}.`, 'Stop adding segments to a Period once the next one has started.');
        return;
      }
      const changed = rewritten(a, b, budget);
      const run = changed && (b.runs.findLast((r) => r.t <= changed) ?? b.runs[0]);
      if (changed) add('update-rewrote-media', 'broken', { ...at, line: run.line ?? b.line }, `The ${track.type} segments of ${p.label} changed around media time ${secs(changed / b.timescale)}, which was already published.`, 'Only add segments at the end and remove them at the start.');
    });
  }
}

/** A Period has to stay listed for as long as players may seek back into it. */
function checkRemoved(older, newer, add) {
  // Without a list of segments, publishTime can be long ago and says little about now.
  const edge = Math.max(liveEdge(newer), lastListed(newer));
  if (!newer.dynamic || !Number.isFinite(lastListed(newer)) || !Number.isFinite(edge)) return;
  const ms = (p) => Math.round(p.start * 1000);
  const [ids, starts] = [new Set(newer.periods.map((p) => p.id)), new Set(newer.periods.map(ms))];
  const oldest = edge - (newer.window ?? Infinity);
  const gone = older.periods.filter((q) => q.id !== undefined && !ids.has(q.id) && q.tracks.length && q.start < edge && q.end > oldest + REMOVAL_MARGIN
    // One with the same start was renamed, which is its own check.
    && ![-1, 0, 1].some((d) => starts.has(ms(q) + d)));
  if (!gone.length) return;
  const [q] = gone;
  const more = gone.length - 1;
  add('update-removed-period', 'risky', { line: newer.root.line }, `${q.label}, from ${clock(q.start)} to ${clock(q.end)}, is gone from the later manifest${more ? `, and so ${more === 1 ? 'is one more Period' : `are ${more} more Periods`}` : ''}. ${newer.window === undefined ? 'The manifest has no timeShiftBufferDepth, so everything since the start has to stay available.' : `timeShiftBufferDepth still promises everything from ${clock(Math.max(0, oldest))} on.`}`, 'Keep a Period until it has left the time shift buffer.');
}

// Clocks and caches may differ by this many seconds.
const REMOVAL_MARGIN = 10;

/** A new Period may not take over time that already had media in it. */
function checkTakenOver(older, newer, add) {
  const known = new Set(older.periods.map((p) => p.id));
  const sorted = older.periods.filter((q) => q.start !== undefined).sort((a, b) => a.start - b.start);
  for (const p of newer.periods) {
    if (p.id === undefined || known.has(p.id) || p.start === undefined) continue;
    // The last one that starts before this Period.
    let [low, high] = [0, sorted.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle].start < p.start) low = middle + 1;
      else high = middle;
    }
    const old = sorted[low - 1];
    if (!old || old.end <= p.start) continue;
    for (const track of old.tracks.filter(isPlayable)) {
      const seg = track.reps[0]?.segments;
      const cov = seg && !seg.nominal && coverage(old, seg);
      // The segment that is playing when a break starts may be cut short.
      if (!cov || cov.end - p.start <= Math.max(LARGE, seg.runs.at(-1).d / seg.timescale - 0.001)) continue;
      add('update-rewrote-media', 'risky', { period: p.index, line: p.line }, `${p.label} is new and starts at ${clock(p.start)}, but ${old.label} already listed ${track.type} up to ${clock(cov.end)}.`, 'Start a new Period after the last segment that was already published.');
      break;
    }
  }
}

// Segment times to compare, for all Periods together.
const MAX_COMPARED = 1e6;

/** First media time where both versions list segments but disagree. */
function rewritten(a, b, budget) {
  if (a.nominal || b.nominal || a.timescale !== b.timescale || !a.runs.length || !b.runs.length) return undefined;
  const isExact = [a, b].every((seg) => seg.runs.every((r) => r.exactT !== undefined));
  const at = (r, n) => (isExact ? startOf(r, n) : r.t + n * r.d);
  const end = (seg) => at(seg.runs.at(-1), seg.runs.at(-1).count);
  const [a0, b0, a1, b1] = [at(a.runs[0], 0), at(b.runs[0], 0), end(a), end(b)];
  const from = a0 > b0 ? a0 : b0;
  const to = a1 < b1 ? a1 : b1;
  /** Segment starts in the part that both versions list, one by one. */
  function* starts(seg) {
    for (const r of seg.runs) {
      for (let n = Math.max(0, Math.floor(Number(from - at(r, 0)) / r.d) - 1); n < r.count; n++) {
        const t = at(r, n);
        if (t >= to) break;
        if (t >= from) yield t;
      }
    }
  }
  const [x, y] = [starts(a), starts(b)];
  while (budget.left-- > 0) {
    const [p, q] = [x.next(), y.next()];
    if (p.done && q.done) return undefined;
    if (p.value !== q.value) return Number(p.done ? q.value : p.value);
  }
  return undefined;
}
