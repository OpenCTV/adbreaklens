// What has to agree between Periods where content and ads join: the links
// between them, the clock of a live stream, and what comes back after a break.
// Each check follows one public clause or bug report, named in rules.js.

import { short } from './text.js';
import { FRAME, clock, coverage, liveEdge, runWith, secs } from './check.js';
import { startOf } from './mpd.js';

const isPlayable = (t) => t.type === 'video' || t.type === 'audio';
const firstSegments = (track) => track.reps[0]?.segments;

const CONTINUITY = 'urn:mpeg:dash:period-continuity:2015';
const CONNECTIVITY = 'urn:mpeg:dash:period-connectivity:2015';

/** Media time in seconds at the start and end of a Period. */
function span(p, seg) {
  if (!seg?.runs.length || seg.unsupported || p.duration === undefined) return undefined;
  const from = seg.pto / seg.timescale;
  return { from, to: from + p.duration };
}

const known = new WeakMap();

/** The ids and keys of a track, worked out once: many Periods can point at one. */
function factsOf(track) {
  if (!known.has(track)) known.set(track, { reps: [...new Set(track.reps.map((r) => r.id ?? ''))].sort().join('\n'), kids: new Set(track.kids) });
  return known.get(track);
}

function trackWithId(p, id) {
  if (!known.has(p)) known.set(p, new Map([...p.tracks].reverse().map((t) => [t.id, t])));
  return known.get(p).get(id);
}

/** Whether two sets have something in common, in steps of the smaller one. */
function overlap(a, b) {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) return true;
  return false;
}

/** What is wrong with a promise that this track goes on from another Period. */
function linkProblem(mpd, p, track, { kind, to }, target, ctx) {
  // Old Periods leave a live manifest, and links to them stay.
  // Some test streams name several Periods in one value.
  if (!target) return mpd.dynamic || to.includes(',') ? undefined : ['no such Period is listed', 'Put the id of the earlier Period in value.'];
  if (target.index >= p.index) return ['that Period does not come before it', 'Put the id of the earlier Period in value.'];
  if (target.remote || !track.reps.length) return undefined;
  const other = track.id === undefined ? undefined : trackWithId(target, track.id);
  if (!other) return [track.id === undefined ? 'the AdaptationSet has no id to match with' : `${target.label} has no AdaptationSet with the id "${short(track.id)}"`, 'Give the AdaptationSets that belong together the same id, or remove the link.', 'note'];
  const [was, is] = [factsOf(other), factsOf(track)];
  if (was.reps !== is.reps) return [`its renditions are not the same as in ${target.label}`, 'List the same Representation ids in both Periods, or remove the link.'];
  if (was.kids.size && is.kids.size && !overlap(was.kids, is.kids)) return [`it uses another key than ${target.label}`, 'Remove the link where the key changes.'];
  if (kind !== CONTINUITY || ctx.misplaced.has(p.index) || ctx.misplaced.has(target.index)) return undefined;
  const [a, b] = [span(target, firstSegments(other)), firstSegments(track)];
  // Numbers without an offset say nothing about media time.
  if (!a || !b.runs.length || b.unsupported || [firstSegments(other), b].some((s) => s.nominal && !s.hasPto && s.startNumber > 1)) return undefined;
  const jump = b.pto / b.timescale - a.to;
  return Math.abs(jump) > FRAME ? [`its media time is ${secs(Math.abs(jump))} ${jump > 0 ? 'later' : 'earlier'} than where ${target.label} stopped`, `Use ${CONNECTIVITY} when the media time jumps, and ${CONTINUITY} only when it does not.`] : undefined;
}

/** Players skip the decoder reset where a manifest promises that tracks fit. */
function checkLinks(mpd, ctx) {
  const byId = new Map(mpd.periods.filter((p) => p.id !== undefined).map((p) => [p.id, p]));
  // One finding per level: a stream makes these mistakes everywhere or nowhere.
  const first = new Map();
  for (const p of mpd.periods) {
    for (const track of p.tracks.filter(isPlayable)) {
      const links = track.node.all('SupplementalProperty').map((n) => ({ kind: n.attr('schemeIdUri'), to: n.attr('value') ?? '', line: n.line })).filter((l) => l.kind === CONTINUITY || l.kind === CONNECTIVITY);
      let problem;
      let line;
      const seen = new Set();
      const continuous = new Set(links.filter((l) => l.kind === CONTINUITY).map((l) => l.to));
      const both = links.find((l) => l.kind === CONNECTIVITY && continuous.has(l.to));
      if (both) {
        line = both.line;
        problem = [`both continuous and connected with Period "${short(both.to)}"`, 'Signal continuity where the media time goes on without a jump, and connectivity where it jumps. Never both.'];
      }
      for (const l of both ? [] : links) {
        // Repeated links to one Period have one answer.
        if (seen.has(`${l.kind}|${l.to}`)) continue;
        seen.add(`${l.kind}|${l.to}`);
        const found = linkProblem(mpd, p, track, l, byId.get(l.to), ctx);
        if (!found) continue;
        line = l.line;
        problem = [`${l.kind === CONTINUITY ? 'continuous' : 'connected'} with Period "${short(l.to)}", but ${found[0]}`, found[1], found[2]];
        break;
      }
      if (!problem) continue;
      const [text, fix, level = 'risky'] = problem;
      const same = first.get(level);
      if (same) same.more++;
      else first.set(level, { more: 0, where: { period: p.index, track: track.type, line }, message: `The ${track.type} in ${p.label} is marked as ${text}.`, fix });
    }
  }
  for (const [level, { more, where, message, fix }] of first) ctx.add('period-link', level, where, `${message}${more ? ` ${more} more ${more === 1 ? 'track has' : 'tracks have'} a link like this.` : ''}`, fix);
}

// Clocks, caches and segment lengths make a healthy stream differ by less.
const CLOCK_OFF = 60;
const STALE = 600;
const BEHIND = 10;

/** The clock of a live stream against its segments and its last Period. */
function checkClock(mpd, ctx) {
  // The time at which someone opens a saved manifest says nothing about it.
  const edge = liveEdge(mpd);
  if (!mpd.dynamic || !Number.isFinite(edge)) return;
  let oldest = Infinity;
  let newest = -Infinity;
  let longest = 0;
  for (const p of mpd.periods) {
    for (const t of p.tracks.filter(isPlayable)) {
      const seg = firstSegments(t);
      const cov = seg && !seg.nominal && !seg.indexed && coverage(p, seg);
      if (!cov) continue;
      oldest = Math.min(oldest, cov.start);
      newest = Math.max(newest, cov.end);
      longest = Math.max(longest, seg.longest / seg.timescale);
    }
  }
  const line = mpd.root.line;
  // A prepared stream may list everything ahead, but then it starts at its beginning.
  if (Number.isFinite(oldest) && oldest - edge > CLOCK_OFF && oldest > CLOCK_OFF) {
    const ahead = `By availabilityStartTime, the oldest segment starts ${secs(oldest - edge)} after this manifest was published.`;
    const today = ctx.now === undefined ? undefined : ctx.now - mpd.availabilityStart;
    // Some packagers never update publishTime. The stream itself is then on time.
    if (today >= oldest - CLOCK_OFF && today - newest <= STALE) ctx.add('live-clock-off', 'note', { line }, `publishTime is ${secs(today - edge)} old, but the segments fit the clock. It was not updated with the manifest.`, 'Set publishTime to the time of each new version.');
    else if (edge < -CLOCK_OFF) ctx.add('live-clock-off', 'broken', { line }, `${ahead} availabilityStartTime is even later than publishTime. Players wait for segments that already exist.`, 'Correct availabilityStartTime. Check that it is in UTC, and that every Period start counts from it.');
    else ctx.add('live-clock-off', 'risky', { line }, `${ahead} Either availabilityStartTime is wrong, and players wait for segments that already exist, or publishTime was not updated.`, 'Check that availabilityStartTime is in UTC and that every Period start counts from it. Set publishTime to the time of each new version.');
    return;
  }
  const last = mpd.periods.at(-1);
  if (mpd.updatePeriod === undefined || last.remote) return;
  if (last.duration === undefined) {
    if (edge - newest > STALE && Number.isFinite(newest)) ctx.add('live-clock-off', 'risky', { line }, `By availabilityStartTime, the newest segment ended ${secs(edge - newest)} before this manifest was published.`, 'Correct availabilityStartTime, or restart the packager if the stream has stopped.');
    return;
  }
  const late = edge - last.end;
  if (mpd.periods.length > 1 && mpd.duration === undefined && late > Math.max(BEHIND, 2 * longest)) ctx.add('nothing-after-break', 'broken', { period: last.index, line: last.line }, `${last.label} is the last one, and it ended ${secs(late)} before this manifest was published. The stream is still live, but nothing follows.`, 'Add the Period with the content before the last ad ends.');
}

/** At the live edge, audio and video have to stop at about the same time. */
function checkEdges(mpd, ctx) {
  const p = mpd.periods.at(-1);
  if (!mpd.dynamic || p.start === undefined || ctx.misplaced.has(p.index)) return;
  const ends = [];
  for (const t of p.tracks.filter(isPlayable)) {
    const seg = firstSegments(t);
    const cov = seg?.timeline && coverage(p, seg);
    // What a list holds past the end of the Period is never played.
    if (cov) ends.push({ t, end: Math.min(cov.end, p.end ?? Infinity), length: seg.longest / seg.timescale });
  }
  const newest = ends.filter((e) => e.t.type === 'video').sort((a, b) => b.end - a.end)[0];
  const other = newest && ends.filter((e) => e.t.type === 'audio').sort((a, b) => b.end - a.end)[0];
  if (!other) return;
  const apart = newest.end - other.end;
  if (Math.abs(apart) <= Math.max(BEHIND, 3 * Math.max(newest.length, other.length))) return;
  const [behind, ahead] = apart > 0 ? [other, newest] : [newest, other];
  ctx.add('tracks-out-of-step', 'broken', { period: p.index, track: behind.t.type, line: behind.t.line }, `The ${behind.t.type} in ${p.label} is listed up to ${clock(behind.end)}, and the ${ahead.t.type} up to ${clock(ahead.end)}. The ${behind.t.type} is ${secs(Math.abs(apart))} behind.`, `Find out why the ${behind.t.type} packager falls behind after the break. Players stop where the shorter track ends.`);
}

/** The time units that have no fixed length. */
function checkDurations(mpd, ctx) {
  const nodes = [[mpd.root, ['mediaPresentationDuration', 'timeShiftBufferDepth', 'minimumUpdatePeriod', 'suggestedPresentationDelay', 'maxSegmentDuration']], ...mpd.periods.map((p) => [p.node, ['start', 'duration'], p])];
  for (const [node, names, p] of nodes) {
    for (const name of names) {
      const text = node.attr(name)?.trim();
      // Many tools write years and months of zero, which is harmless.
      if (!text || text.length > 100 || !/^-?P(?:([\d.]+)Y)?(?:([\d.]+)M)?/.exec(text)?.slice(1).some((n) => Number(n) > 0)) continue;
      ctx.add('duration-in-months', 'risky', { ...(p ? { period: p.index } : {}), line: node.line }, `${name}="${short(text)}"${p ? ` on ${p.label}` : ''} uses years or months.`, 'Write it in seconds, for example PT3542400S.');
      return;
    }
  }
}

function checkRemote(mpd, ctx) {
  const p = mpd.dynamic && mpd.periods.find((q) => q.remote && !q.imported && q.node.attr('actuate') === 'onRequest');
  if (p) ctx.add('remote-period-in-live', 'risky', { period: p.index, line: p.line }, `${p.label} in this live manifest is to be fetched only when playback gets there (xlink:actuate="onRequest").`, 'Resolve the ad on the server, or use xlink:actuate="onLoad".');
}

/** The same init segment cannot be encrypted before a break and clear after it. */
function checkLostKeys(mpd, ctx) {
  const locked = new Map();
  const files = (rep) => (rep.segments.kind === 'template' && rep.segments.initUrl ? `${rep.segments.initUrl}\n${rep.segments.address ?? ''}` : undefined);
  const each = function* () {
    for (const p of mpd.periods) for (const track of p.tracks.filter(isPlayable)) for (const rep of track.reps) yield { p, track, rep, key: files(rep) };
  };
  for (const { p, rep, key } of each()) if (key && rep.encrypted && !locked.has(key)) locked.set(key, p);
  const reported = new Set();
  for (const { p, track, rep, key } of each()) {
    const other = !rep.encrypted && key && locked.get(key);
    const name = `${p.index}|${track.type}`;
    if (!other || other === p || reported.has(name)) continue;
    reported.add(name);
    ctx.add('encryption-not-signaled', 'broken', { period: p.index, track: track.type, line: track.line }, `The ${track.type} in ${p.label} has the same init segment as in ${other.label}, where it is encrypted. ${p.label} has no ContentProtection for it.`, `Copy the ContentProtection elements from ${other.label}.`);
  }
}

/** A plain text file has no media timeline, so an offset does nothing. */
function checkTextOffset(mpd, ctx) {
  for (const p of mpd.periods) {
    for (const t of p.tracks) {
      const rep = t.reps[0];
      if (t.type !== 'text' || rep?.segments.kind !== 'base' || !rep.segments.pto || !/^(text\/|application\/ttml)/i.test(rep.mime ?? '')) continue;
      ctx.add('text-offset-ignored', 'risky', { period: p.index, track: 'text', line: rep.segments.line }, `The subtitles in ${p.label} are one plain file with presentationTimeOffset="${short(rep.segments.ptoText)}". Players ignore the offset for such files.`, 'Shift the times in the file, so that they count from the start of the Period, or use subtitles in mp4 segments.');
      return;
    }
  }
}

/** Where the video of a Period comes from. An asset id describes these files. */
const videoAddress = (p) => {
  const seg = p.tracks.find((t) => t.type === 'video')?.reps[0]?.segments;
  return seg?.address ?? seg?.url;
};

/** One id for the content and the ad, where the content had an id of its own. */
function checkAssets(mpd, ctx) {
  const idsOf = new Map();
  const addressOf = new Map();
  for (const p of mpd.periods) {
    const address = videoAddress(p);
    if (p.assetId === undefined || !address) continue;
    const before = idsOf.get(address);
    const other = addressOf.get(p.assetId);
    if (before && before.id !== p.assetId && other && other.address !== address) {
      ctx.add('asset-id-mixed-up', 'risky', { period: p.index, line: p.line }, `${p.label} has the AssetIdentifier of ${other.p.label}, but its segments come from the same place as ${before.p.label}, which has another one.`, `Give ${p.label} the AssetIdentifier of ${before.p.label}.`);
      return;
    }
    if (!before) idsOf.set(address, { id: p.assetId, p });
    if (!other) addressOf.set(p.assetId, { address, p });
  }
}

/** Time and length of the last segment, if its length is written down. */
function lastSegment(seg) {
  const run = seg.runs.at(-1);
  return { number: seg.startNumber + run.index + run.count - 1, time: startOf(run, run.count - 1), length: run.d };
}

/** Time and length of the segment with this number, if it is listed. */
function segmentWith(seg, number) {
  const found = runWith(seg, number);
  return found && { time: startOf(found.run, found.n), length: found.run.d };
}

/** Two ads that lost their own folder have the same addresses for different files. */
function checkSameFiles(mpd, ctx) {
  const seen = new Map();
  for (const p of mpd.periods) {
    const seg = p.tracks.find((t) => t.type === 'video')?.reps[0]?.segments;
    if (!seg?.timeline || seg.unsupported || !seg.runs.length || seg.address === undefined || p.isLast && mpd.dynamic) continue;
    const old = seen.get(seg.address);
    if (!old) {
      seen.set(seg.address, { p, seg });
      continue;
    }
    if (old.seg.timescale !== seg.timescale || old.seg.pto !== seg.pto || old.seg.startNumber !== seg.startNumber || startOf(old.seg.runs[0], 0) !== startOf(seg.runs[0], 0)) continue;
    const [a, b] = [old.seg, seg].map(lastSegment);
    const [shorter, longer] = a.number <= b.number ? [a, seg] : [b, old.seg];
    const same = segmentWith(longer, shorter.number);
    if (!same || same.time === shorter.time && Math.abs(same.length - shorter.length) / seg.timescale <= FRAME) continue;
    ctx.add('ads-share-address', 'broken', { period: p.index, track: 'video', line: seg.lineOf('media') }, `The video in ${old.p.label} and in ${p.label} has the same segment addresses, but the segments have different lengths. Two different ads cannot be in the same files.`, 'Give each ad its own BaseURL or folder. Check the step that copies the ads into the manifest.');
    return;
  }
}

const CONTAINERS = [[/mp2t/i, 'MPEG-TS'], [/webm/i, 'WebM'], [/mp4|iso\.segment/i, 'MP4']];
const containerOf = (track) => CONTAINERS.find(([test]) => test.test(track.reps[0]?.mime ?? ''))?.[1];

function checkContainers(mpd, ctx) {
  for (const type of ['video', 'audio']) {
    let last;
    for (const p of mpd.periods) {
      const track = p.tracks.find((t) => t.type === type && t.reps.length);
      const now = track && containerOf(track);
      if (!now) continue;
      // MP4 next to WebM is a change of codec, which has its own check.
      if (last && last.now !== now && [last.now, now].includes('MPEG-TS')) {
        ctx.add('container-change', 'risky', { period: p.index, track: type, line: track.line }, `The ${type} is ${last.now} in ${last.p.label} and ${now} in ${p.label}.`, 'Package the ads in the same container as the content.');
        break;
      }
      last = { now, p };
    }
  }
}

export function checkJoins(mpd, ctx) {
  checkLinks(mpd, ctx);
  checkClock(mpd, ctx);
  checkEdges(mpd, ctx);
  checkDurations(mpd, ctx);
  checkRemote(mpd, ctx);
  checkLostKeys(mpd, ctx);
  checkTextOffset(mpd, ctx);
  checkAssets(mpd, ctx);
  checkSameFiles(mpd, ctx);
  checkContainers(mpd, ctx);
}
