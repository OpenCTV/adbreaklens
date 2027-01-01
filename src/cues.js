// Whether readers can find a cue, and whether it sits where the ads start.
// Each check follows one public clause or bug report, named in rules.js.

import { short } from './text.js';
import { LARGE, clock, mainVideo, secs } from './check.js';

const KNOWN = ['urn:scte:scte35:2013:xml', 'urn:scte:scte35:2014:xml+bin', 'urn:scte:scte35:2013:xml+bin', 'urn:scte:scte35:2013:bin'];
const LOOKS_LIKE = /scte[:_-]?35/i;

/** A real SCTE-35 section, whatever the scheme around it says. */
const holdsCue = (event) => event.spliceXml !== undefined || /^\/D[A-Za-z0-9+/]{20,}={0,2}$/.test(event.binary ?? '');

/** Readers compare the whole scheme, so one wrong character hides every cue. */
function checkScheme(period, stream, ctx) {
  const scheme = stream.scheme;
  if (KNOWN.includes(scheme) || !scheme.trim()) return;
  const cue = stream.events.find(holdsCue);
  if (!cue && !/^\s*urn:scte:scte35:/i.test(scheme)) return;
  const near = LOOKS_LIKE.test(scheme);
  const wanted = cue?.spliceXml ? KNOWN[0] : KNOWN[1];
  ctx.add('cue-scheme-unknown', near ? 'broken' : 'note', { period: period.index, line: stream.line }, `The SCTE-35 cues in ${period.label} have the scheme "${short(scheme)}", which no public specification defines.`, `Write it exactly as ${wanted}. Readers compare the whole text, including capital letters.`);
}

/** Without its own namespace, Signal is read as an unknown DASH element. */
function checkNamespace(mpd, period, stream, ctx) {
  const dash = mpd.root.namespace;
  if (!dash || !LOOKS_LIKE.test(stream.scheme)) return;
  const event = stream.events.find((e) => e.node.all('Signal').some((s) => s.namespace === dash));
  if (event) ctx.add('cue-namespace-missing', 'risky', { period: period.index, line: event.line }, `The Signal element of the SCTE-35 cue${event.id === undefined ? '' : ` "${short(event.id)}"`} in ${period.label} is in the DASH namespace.`, 'Declare xmlns="http://www.scte.org/schemas/35/2016" on the Signal element.');
}

const opensBreak = (cue) => cue && !cue.error && !cue.cancel && (cue.command === 'splice_insert' ? cue.outOfNetwork : cue.descriptors.some((d) => [0x22, 0x34, 0x36].includes(d.type)));

// Shorter than any usual spot. A break that is replaced only in part starts
// with a spot of the channel, so its cue is further away.
const NEAR = 10;

/** Some packagers move the cut to the next segment, so that much is normal. */
function slack(p) {
  const seg = mainVideo(p);
  return Math.max(1, seg?.longest ? seg.longest / seg.timescale : 0);
}

/** The cue that opens a break has to be where the ads start. */
function checkPlace(mpd, ctx) {
  // Where a source shows up for the first time. A return to content is not a break.
  const starts = mpd.periods.filter((p, i) => i && p.explicitStart !== undefined && p.sourceKey && mpd.periods[i - 1].sourceKey && p.sourceKey !== mpd.periods[i - 1].sourceKey && !returns(mpd, p));
  if (!starts.length) return;
  const cues = mpd.periods.flatMap((p) => (p.start === undefined ? [] : p.events.flatMap((s) => s.events.filter((e) => e.cue && !e.cue.error).map((event) => ({ period: p, event, at: p.start + event.time })))));
  // Breaks that have a cue in the right place, and the nearest Period to any time.
  const sorted = starts.map((p) => p.start).sort((a, b) => a - b);
  const nearest = (t) => {
    let [low, high] = [0, sorted.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < t) low = middle + 1;
      else high = middle;
    }
    const [a, b] = [sorted[low - 1] ?? -Infinity, sorted[low] ?? Infinity];
    return t - a < b - t ? a : b;
  };
  const byStart = new Map(starts.map((p) => [p.start, p]));
  const openers = cues.filter((c) => opensBreak(c.event.cue));
  const marked = new Set(cues.filter((c) => Math.abs(nearest(c.at) - c.at) <= LARGE).map((c) => nearest(c.at)));
  const first = new Map();
  const report = (kind, where, message, fix) => {
    const seen = first.get(kind);
    if (seen) seen.more++;
    else first.set(kind, { more: 0, where, message, fix });
  };
  for (const { period, event, at } of openers) {
    const boundary = nearest(at);
    const ads = byStart.get(boundary);
    const off = boundary - at;
    const name = `SCTE-35 cue${event.id === undefined ? '' : ` "${short(event.id)}"`} in ${period.label}`;
    const where = { period: period.index, line: event.line };
    if (Math.abs(off) <= LARGE) {
      if (period.index !== ads.index - 1 || copied(ads, event)) continue;
      report('end', where, `${name} opens the break at the very end of the Period, and ${ads.label} does not repeat it. Players that join in the ads, or drop events with their Period, never get it.`, `Put the cue at the start of ${ads.label}, or repeat it there.`);
    } else if (Math.abs(off) > slack(mpd.periods[ads.index - 1]) + 0.001 && Math.abs(off) < NEAR && !marked.has(boundary)) {
      const adjusted = event.cue.ptsAdjustment && Math.abs(event.cue.ptsAdjustment - off) <= LARGE;
      report('off', where, `${name} opens a break at ${clock(at)}, but the ads start ${secs(Math.abs(off))} ${off > 0 ? 'later' : 'earlier'}, in ${ads.label}.${adjusted ? ' That is the pts_adjustment of the cue, which was not added to its time.' : ''}`, adjusted ? 'Add pts_adjustment to pts_time before you turn the splice time into presentationTime.' : 'Start the ads at the splice time of the cue, or correct presentationTime.');
    }
  }
  for (const { more, where, message, fix } of first.values()) ctx.add('cue-away-from-ads', 'risky', where, `${message}${more ? ` ${more} more ${more === 1 ? 'cue is' : 'cues are'} like this.` : ''}`, fix);
}

const repeated = new WeakMap();

/** Whether the ads have the event again, or any cue that opens a break. */
function copied(ads, event) {
  if (!repeated.has(ads)) {
    const events = ads.events.flatMap((s) => s.events);
    repeated.set(ads, { ids: new Set(events.map((e) => e.id)), payloads: new Set(events.map((e) => e.payload)), opens: events.some((e) => opensBreak(e.cue)) });
  }
  const { ids, payloads, opens } = repeated.get(ads);
  return opens || (event.id !== undefined && ids.has(event.id)) || Boolean(event.payload && payloads.has(event.payload));
}

const returning = new WeakMap();

/** Whether this Period goes on with a source that was already seen. */
function returns(mpd, p) {
  if (!returning.has(mpd)) {
    const seen = new Set();
    const back = new Set();
    for (const q of mpd.periods) {
      if (seen.has(q.sourceKey)) back.add(q);
      seen.add(q.sourceKey);
    }
    returning.set(mpd, back);
  }
  return returning.get(mpd).has(p);
}

// Viewers notice sound that is a tenth of a second off.
const NOTICED = 0.1;

/** Audio and video of one source keep the same distance in every Period. */
function checkDrift(mpd, ctx) {
  const bySource = new Map();
  for (const p of mpd.periods) {
    if (!p.sourceKey || p.start === undefined || ctx.misplaced.has(p.index)) continue;
    const video = p.tracks.find((t) => t.type === 'video')?.reps[0]?.segments;
    if (!video?.hasPto || !video.runs.length) continue;
    for (const track of p.tracks.filter((t) => t.type === 'audio')) {
      const audio = track.reps[0]?.segments;
      if (!audio?.hasPto || !audio.runs.length) continue;
      const key = `${p.sourceKey}|${track.id ?? ''}|${track.lang ?? ''}|${audio.sourceKey ?? ''}`;
      const gap = audio.pto / audio.timescale - video.pto / video.timescale;
      const known = bySource.get(key);
      if (!known) {
        bySource.set(key, { p, gap });
        continue;
      }
      const off = gap - known.gap;
      if (known.told || Math.abs(off) <= NOTICED) continue;
      known.told = true;
      ctx.add('audio-video-drift', Math.abs(off) > LARGE ? 'broken' : 'risky', { period: p.index, track: 'audio', line: audio.lineOf('presentationTimeOffset') }, `The audio in ${p.label} plays ${secs(Math.abs(off))} ${off < 0 ? 'later' : 'earlier'} against the video than in ${known.p.label}.`, 'Take the presentationTimeOffset of audio and video from the same moment of the source.');
    }
  }
}

/** Needs the cues that checkManifest has decoded. */
export function checkCues(mpd, ctx) {
  for (const [check, args] of [[checkScheme, []], [checkNamespace, [mpd]]]) {
    // A stream makes these mistakes everywhere or nowhere.
    let told = false;
    const once = { ...ctx, add: (...finding) => {
      if (!told) ctx.add(...finding);
      told = true;
    } };
    for (const p of mpd.periods) for (const s of p.events) if (!told) check(...args, p, s, once);
  }
  checkPlace(mpd, ctx);
  checkDrift(mpd, ctx);
}

const text = (v) => (v === undefined ? 'nothing' : `"${short(v)}"`);

/** What an update may not change, for the manifest and for each Period (ETSI TS 103 285, 4.8.3). */
export function compareLimits(older, newer, add) {
  const line = newer.root.line;
  if (older.window !== undefined && newer.window !== undefined && Math.abs(older.window - newer.window) > 0.001) add('update-changed-limits', newer.window < older.window ? 'risky' : 'note', { line }, `timeShiftBufferDepth was ${secs(older.window)} in the earlier manifest and is now ${secs(newer.window)}.`, 'Keep timeShiftBufferDepth the same for the whole stream, also during ads.');
  if (older.maxSegment !== undefined && newer.maxSegment > older.maxSegment + 0.001) add('update-changed-limits', 'risky', { line }, `maxSegmentDuration grew from ${secs(older.maxSegment)} to ${secs(newer.maxSegment)}. Players plan their requests with the first value.`, 'From the start, set maxSegmentDuration to the longest segment that content or ads can have.');
}

export function compareFormats(old, p, here, add) {
  if (old.assetId !== undefined && p.assetId !== undefined && old.assetId !== p.assetId) add('update-changed-asset', 'risky', { ...here }, `The AssetIdentifier of ${p.label} was ${text(old.assetId.split('|').pop())} in the earlier manifest and is now ${text(p.assetId.split('|').pop())}.`, 'Keep the AssetIdentifier of a Period. Give another ad its own Period with a new id.');
}

export function compareTrackFormat(before, track, here, label, add) {
  const known = new Map(before.reps.map((r) => [r.id, r]));
  const fix = 'Keep the description of a rendition for as long as its Period is listed. Start a new Period when the format changes.';
  for (const rep of track.reps) {
    const was = known.get(rep.id);
    if (!was) continue;
    const name = `rendition ${text(rep.id)} in ${label}`;
    if (was.codecs !== undefined && rep.codecs !== undefined && was.codecs !== rep.codecs) return add('update-changed-format', 'broken', { ...here, line: rep.codecsLine }, `The codecs of ${track.type} ${name} were ${text(was.codecs)} in the earlier manifest and are now ${text(rep.codecs)}.`, fix);
    if (was.channels !== undefined && rep.channels !== undefined && was.channels !== rep.channels) return add('update-changed-format', 'risky', { ...here, line: rep.channelsLine ?? rep.line }, `The channels of ${track.type} ${name} were ${text(was.channels)} in the earlier manifest and are now ${text(rep.channels)}.`, fix);
    const [a, b] = [was.segments, rep.segments];
    if (a?.runs.length && b?.runs.length && a.timescale !== b.timescale) return add('update-changed-format', 'risky', { ...here, line: b.lineOf('timescale') }, `The timescale of ${track.type} ${name} was ${a.timescale} in the earlier manifest and is now ${b.timescale}. Players that keep segment times as numbers look for the wrong segments.`, fix);
  }
  if (before.lang !== undefined && track.lang !== undefined && before.lang !== track.lang) return add('update-changed-format', 'risky', { ...here, line: track.line }, `The language of the ${track.type} in ${label} was ${text(before.lang)} in the earlier manifest and is now ${text(track.lang)}.`, fix);
  const roles = [before, track].map((t) => [...t.roles].sort().join(', '));
  if (roles[0] !== roles[1]) add('update-changed-format', 'note', { ...here, line: track.line }, `The role of the ${track.type} in ${label} was ${text(roles[0] || undefined)} in the earlier manifest and is now ${text(roles[1] || undefined)}.`, fix);
}
