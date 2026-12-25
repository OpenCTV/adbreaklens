// Whether a Period lists media that a player can find at all: tracks, an
// address for every segment, times, and hosts that a browser may open.
// Each check follows one public clause, named in rules.js.

import { short, redactUrl } from './text.js';
import { LARGE, clock, coverage, secs } from './check.js';

// Longer addresses do not work in practice.
const MAX_URL = 4096;

const isPlayable = (t) => t.type === 'video' || t.type === 'audio';
const isMedia = (t) => isPlayable(t) || t.type === 'text';

function checkEmpty(p, ctx) {
  // The tracks of these are in another file.
  if (p.remote || p.node.first('EmptyAdaptationSet')) return;
  const here = { period: p.index, line: p.line };
  if (!p.tracks.length) {
    // Without a length it can still be an announcement, and one of zero is reported as that.
    if (p.duration > LARGE) ctx.add('empty-period', 'broken', here, `${p.label} lasts ${secs(p.duration)}, but it lists no tracks at all. There is nothing to play${p.start === undefined ? '' : ` from ${clock(p.start)} to ${clock(p.end)}`}.`, 'Put the ad or a slate in this Period, or leave the Period out.');
    return;
  }
  for (const t of p.tracks) {
    if (!t.reps.length) ctx.add('empty-period', 'broken', { ...here, track: t.type, line: t.line }, `An AdaptationSet in ${p.label} has no Representation, so it has no media.`, 'Add its Representations, or leave the AdaptationSet out.');
  }
}

/** A BaseURL names a file only when it does not end like a folder. */
function namesFile(node) {
  const url = node.first('BaseURL')?.text.slice(0, MAX_URL).trim();
  if (!url) return false;
  const [path] = url.split(/[?#]/, 1);
  return !path.endsWith('/');
}

function checkFindable(p, track, onPeriod, ctx) {
  const level = isPlayable(track) ? 'broken' : 'risky';
  const reported = new Set();
  let shared;
  const isShared = () => (shared ??= namesFile(track.node) || onPeriod());
  const add = (rule, line, message, fix) => {
    if (!reported.has(rule)) ctx.add(rule, level, { period: p.index, track: track.type, line }, message, fix);
    reported.add(rule);
  };
  for (const rep of track.reps) {
    const seg = rep.segments;
    const which = rep.id === undefined ? `A ${track.type} rendition` : `The ${track.type} rendition "${short(rep.id)}"`;
    if (seg.kind === 'none' ? !isShared() : seg.kind === 'template' && !seg.hasMedia) {
      add('no-segment-address', seg.kind === 'none' ? rep.line : seg.line, `${which} in ${p.label} does not say where its media is: it has no ${seg.kind === 'none' ? 'SegmentTemplate, SegmentList, SegmentBase or BaseURL' : 'media attribute on its SegmentTemplate'}.`, 'Add the segment addresses of this rendition. Check the step that copies the ad into the manifest.');
      continue;
    }
    if (rep.id === undefined && /\$RepresentationID\$/.test(`${seg.media ?? ''}${seg.init ?? ''}`)) add('no-segment-address', rep.line, `A ${track.type} Representation in ${p.label} has no id, but its segment addresses contain $RepresentationID$.`, 'Give every Representation an id.');
    if (seg.badEntry) add('no-segment-times', seg.badEntry.line, `The SegmentTimeline of the ${track.type} in ${p.label} has an <S> without a usable duration. Nobody can tell how long that segment is, or when the ones after it start.`, 'Give every <S> a d attribute above 0.');
    else if (!seg.timeline && !seg.nominal && (seg.kind === 'template' ? /\$(Number|Time)/.test(seg.media ?? '') : seg.kind === 'list' && seg.urls > 1)) add('no-segment-times', seg.line, `The ${track.type} in ${p.label} has segment addresses but no times: its ${seg.element} has neither a SegmentTimeline nor a duration.`, 'Add a SegmentTimeline, or the duration attribute if all segments have the same length.');
  }
}

/** Indexed files, templates with times, templates without, and lists. */
const modeOf = (seg) => (seg.kind === 'template' ? `SegmentTemplate with ${seg.timeline ? 'a SegmentTimeline' : 'a fixed duration'}` : seg.kind === 'list' ? 'SegmentList' : 'one file');

function checkModes(p, track, ctx) {
  const usable = track.reps.filter((r) => r.segments.kind !== 'none' && (r.segments.kind !== 'template' || r.segments.timeline || r.segments.nominal));
  const [first] = usable;
  const other = first && usable.find((r) => modeOf(r.segments) !== modeOf(first.segments));
  if (other) ctx.add('mixed-addressing', 'risky', { period: p.index, track: track.type, line: other.line }, `The ${track.type} renditions of ${p.label} are addressed in two ways: ${modeOf(first.segments)}, and ${modeOf(other.segments)} from "${short(other.id ?? '')}" on.`, 'Package all renditions of one AdaptationSet in the same way.');
}

/** Tracks of two types can never share their files, unless one file holds both. */
function checkShared(p, ctx) {
  const users = new Map();
  for (const track of p.tracks.filter(isPlayable)) {
    for (const rep of track.reps) {
      const { address } = rep.segments;
      if (address === undefined || (rep.codecs ?? '').includes(',')) continue;
      const other = users.get(address);
      if (other === undefined) users.set(address, track.type);
      else if (other !== track.type) {
        ctx.add('renditions-share-address', 'broken', { period: p.index, track: track.type, line: rep.segments.lineOf('media') }, `The ${track.type} and the ${other} in ${p.label} have the same segment addresses.`, 'Put $RepresentationID$ in the media and initialization attributes, and give each Representation its own id.');
        return;
      }
    }
  }
}

const schemeOf = (url) => /^(https?):\/\//i.exec(url ?? '')?.[1].toLowerCase();

/** A page on https may not fetch media over http, and the other way around is fine. */
function checkHosts(mpd, ctx) {
  const plain = [];
  let secureMedia = false;
  for (const p of mpd.periods) {
    let found;
    for (const t of p.tracks.filter(isPlayable)) {
      for (const { segments: s } of t.reps) {
        const url = s.address ?? s.initUrl ?? s.url;
        const scheme = schemeOf(url);
        if (scheme === 'https') secureMedia = true;
        else if (scheme === 'http') found ??= { url, track: t };
      }
    }
    if (found) plain.push({ p, ...found });
  }
  if (!plain.length || !secureMedia && schemeOf(mpd.url) !== 'https') return;
  const [{ p, url, track }] = plain;
  const more = plain.length - 1;
  ctx.add('insecure-media', 'risky', { period: p.index, track: track.type, line: track.line }, `The ${track.type} in ${p.label} is on http (${short(redactUrl(url))}), but ${secureMedia ? 'other media in this manifest uses' : 'the manifest is on'} https.${more ? ` The same is true for ${more} more ${more === 1 ? 'Period' : 'Periods'}.` : ''} Browsers block it on a secure page.`, 'Use https addresses for the ad media.');
}

/** Media position at the start of a Period, in seconds, for its first video. */
function position(p) {
  const seg = p.tracks.find((t) => t.type === 'video')?.reps[0]?.segments;
  return seg?.runs.length && coverage(p, seg) ? { key: seg.sourceKey, at: seg.pto / seg.timescale } : undefined;
}

/** Times in a plain text file count from the start of the Period it is in. */
function checkTextFiles(mpd, ctx) {
  const seen = new Map();
  for (const p of mpd.periods) {
    for (const t of p.tracks) {
      const rep = t.reps[0];
      if (t.type !== 'text' || rep?.segments.kind !== 'file' || /mp4/i.test(rep.mime ?? '')) continue;
      const now = position(p);
      const old = seen.get(rep.segments.url);
      if (!old) seen.set(rep.segments.url, { p, now });
      else if (old.p !== p && now && old.now?.key === now.key && Math.abs(now.at - old.now.at) > LARGE) {
        ctx.add('text-file-repeated', 'risky', { period: p.index, track: 'text', line: rep.line }, `${p.label} uses the same subtitle file as ${old.p.label}, but its video goes on ${secs(now.at - old.now.at)} later. The times in the file count from the start of each Period, so the subtitles start over.`, 'Split the subtitle file at the ad break and shift the times of the second part, or use segmented subtitles.');
        return;
      }
    }
  }
}

/** Leaving it out everywhere works for players that read it from the media. */
function checkKeys(p, track, given, ctx) {
  const rep = track.reps.find((r) => r.encrypted && !r.kids.length);
  if (rep) ctx.add('key-id-missing', given ? 'risky' : 'note', { period: p.index, track: track.type, line: track.line }, `The ${track.type} in ${p.label} is encrypted, but the manifest does not give its default_KID.`, 'Add cenc:default_KID to the ContentProtection element with the scheme urn:mpeg:dash:mp4protection:2011.');
}

const SYSTEMS = {
  'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  '9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
};

/** An encrypted ad has to work on the devices that play the content. */
function checkSystems(mpd, ctx) {
  let first;
  for (const p of mpd.periods) {
    const reps = p.tracks.filter(isPlayable).flatMap((t) => t.reps.filter((r) => r.encrypted));
    if (!reps.length) continue;
    const now = { p, systems: new Set(), schemes: new Set(reps.map((r) => r.scheme).filter(Boolean)) };
    for (const r of reps) for (const s of r.systems) now.systems.add(s);
    first ??= now;
    const here = { period: p.index, line: p.line };
    const missing = first.systems.size && now.systems.size ? [...first.systems].filter((s) => !now.systems.has(s)) : [];
    const extra = first.systems.size && now.systems.size ? [...now.systems].filter((s) => !first.systems.has(s)) : [];
    const names = (list) => list.map((s) => SYSTEMS[s] ?? s).join(', ');
    if (missing.length || extra.length) {
      ctx.add('drm-system-change', 'risky', here, `${first.p.label} can be unlocked with ${names([...first.systems])}, and ${p.label} with ${names([...now.systems])}. A device that only has ${names(missing.length ? missing : extra)} cannot play both.`, 'Offer the same DRM systems in every encrypted Period.');
      return;
    }
    if (first.schemes.size && now.schemes.size && ![...now.schemes].some((s) => first.schemes.has(s))) {
      ctx.add('encryption-scheme-change', 'risky', here, `${first.p.label} is encrypted with ${short([...first.schemes].join(', '))}, and ${p.label} with ${short([...now.schemes].join(', '))}.`, 'Encrypt ads and content with the same scheme, or leave the ads unencrypted.');
      return;
    }
  }
}

/** Players ask the device about the codecs before they load anything. */
function checkCodecs(p, track, ctx) {
  const rep = track.reps.find((r) => !r.codecs?.trim());
  if (rep) ctx.add('codecs-missing', 'risky', { period: p.index, track: track.type, line: rep.line }, `The ${track.type} in ${p.label} does not say which codec it uses.`, 'Add the codecs attribute to the Representation or the AdaptationSet.');
}

export function checkStructure(mpd, ctx) {
  const given = mpd.periods.some((p) => p.tracks.some((t) => t.kids.length));
  for (const p of mpd.periods) {
    checkEmpty(p, ctx);
    checkShared(p, ctx);
    let named;
    const onPeriod = () => (named ??= namesFile(p.node));
    for (const track of p.tracks.filter(isMedia)) {
      checkFindable(p, track, onPeriod, ctx);
      checkModes(p, track, ctx);
      if (!isPlayable(track)) continue;
      checkKeys(p, track, given, ctx);
      checkCodecs(p, track, ctx);
    }
  }
  checkHosts(mpd, ctx);
  checkTextFiles(mpd, ctx);
  checkSystems(mpd, ctx);
}
