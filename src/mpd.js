// Turns an MPD into Periods, tracks and segment runs on one presentation
// timeline. All times in the result are seconds from the start of the MPD.

import { parseXml } from './xml.js';
import { short } from './text.js';

export class InputError extends Error {}

// The largest manifests in use are a few MB.
const MAX_MANIFEST = 16e6;
// Longer addresses do not work in practice, and they are repeated for every track.
const MAX_URL = 4096;
const MAX_WIDTH = 99;
// Room for dozens of codecs. The text can be inherited by every rendition.
const MAX_CODECS = 1000;

const DURATION = /^(-)?P(?:([\d.]+)Y)?(?:([\d.]+)M)?(?:([\d.]+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?$/;

export function parseDuration(text) {
  if (text === undefined || text.length > 100) return undefined;
  const m = DURATION.exec(text.trim());
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(2).map((x) => (x ? Number(x) : 0));
  const total = (((y * 365 + mo * 30 + d) * 24 + h) * 60 + mi) * 60 + s;
  if (!Number.isFinite(total)) return undefined;
  return m[1] ? -total : total;
}

const num = (s) => (s === undefined || s.trim() === '' || !Number.isFinite(Number(s)) ? undefined : Number(s));

/**
 * Media times can pass 2^53, where a Number skips values: 100 ns units since
 * 1970 do. Segment addresses need every digit. Seconds do not.
 */
const exact = (s) => (/^\s*-?\d{1,20}\s*$/.test(s ?? '') ? BigInt(s) : undefined);

/** Start of the nth segment of a run, with every digit when it is known. */
export const startOf = (run, n) => (run.exactT === undefined ? run.t + n * run.d : run.exactT + BigInt(n) * run.exactD);

const date = (s) => {
  if (!s) return undefined;
  // An xs:dateTime without a zone is read as UTC, as players do.
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s.trim()) ? s.trim() : `${s.trim()}Z`);
  return Number.isNaN(ms) ? undefined : ms / 1000;
};

export function resolveUrl(ref, base) {
  if (ref === undefined) return base;
  ref = ref.slice(0, MAX_URL);
  try {
    return new URL(ref, base).href;
  } catch {
    // Without a manifest URL there is nothing to resolve against. Keep the
    // relative path, so that it still says which source a Period comes from.
    return ref.startsWith('/') || !base ? ref : base.slice(0, base.lastIndexOf('/') + 1) + ref;
  }
}

export const isAbsolute = (url) => /^[a-z][a-z0-9+.-]*:\/\//i.test(url ?? '');

const baseOf = (node, base) => resolveUrl(node.first('BaseURL')?.text.trim(), base);

/** The nearest definition wins, attribute by attribute. */
function segmentInfo(levels) {
  for (const kind of ['SegmentTemplate', 'SegmentList', 'SegmentBase']) {
    const nodes = levels.map((l) => l.first(kind)).filter(Boolean);
    if (!nodes.length) continue;
    const attrs = Object.assign({}, ...nodes.map((n) => n.attrs));
    const child = (name) => [...nodes].reverse().map((n) => n.first(name)).find(Boolean);
    const last = nodes[nodes.length - 1];
    const deepest = (test) => [...nodes].reverse().find(test);
    // Where the timing is defined: the place to add a missing timing attribute.
    const timing = deepest((n) => n.first('SegmentTimeline') || n.attr('duration') !== undefined) ?? last;
    const lineOf = (name) => (deepest((n) => n.attr(name) !== undefined) ?? timing).line;
    return { kind, attrs, child, line: last.line, lineOf, nodes };
  }
  return undefined;
}

/** Expands SegmentTimeline into runs of equal-length segments. */
function timelineRuns(timeline, periodEndMedia) {
  const runs = [];
  let next = 0;
  let exactNext = 0n;
  let index = 0;
  const entries = timeline.all('S');
  entries.forEach((s, i) => {
    const d = num(s.attr('d'));
    if (!d || d <= 0) return;
    const given = num(s.attr('t'));
    const t = given ?? next;
    const exactD = exact(s.attr('d'));
    const exactT = exactD === undefined ? undefined : given === undefined ? exactNext : exact(s.attr('t'));
    let repeat = num(s.attr('r')) ?? 0;
    if (repeat < 0) {
      const stop = num(entries[i + 1]?.attr('t')) ?? periodEndMedia;
      repeat = stop === undefined ? 0 : Math.max(0, Math.ceil((stop - t) / d - 1e-6) - 1);
    }
    const count = Math.min(Math.trunc(repeat), Number.MAX_SAFE_INTEGER) + 1;
    const run = { t, d, count, index, line: s.line, explicit: given !== undefined, ...(exactT === undefined ? {} : { exactT, exactD }) };
    runs.push(run);
    index += count;
    next = t + d * count;
    exactNext = exactT === undefined ? undefined : startOf(run, count);
  });
  return runs;
}

const known = new WeakMap();

/** Tracks can inherit one timeline from their Period. It is expanded once for all of them. */
function sharedTimeline(timeline, periodEndMedia) {
  let entry = known.get(timeline);
  if (!entry) {
    const entries = timeline.all('S');
    entry = {
      // Only a repeat up to the end of the Period depends on that end.
      openEnded: entries.some((s, i) => num(s.attr('r')) < 0 && num(entries[i + 1]?.attr('t')) === undefined),
      badEntry: entries.find((s) => !(num(s.attr('d')) > 0) && s.attr('p') === undefined && s.attr('ssp') === undefined),
      unsupported: entries.some((s) => s.attr('p') !== undefined || s.attr('ssp') !== undefined),
      byEnd: new Map(),
    };
    known.set(timeline, entry);
  }
  const key = entry.openEnded ? periodEndMedia : undefined;
  let result = entry.byEnd.get(key);
  if (!result) {
    const runs = timelineRuns(timeline, periodEndMedia);
    result = { runs, count: runs.reduce((n, r) => n + r.count, 0), longest: runs.reduce((n, r) => Math.max(n, r.d), 0), unsupported: entry.unsupported, badEntry: entry.badEntry };
    entry.byEnd.set(key, result);
  }
  return result;
}

/**
 * Fills in a segment address. Many tracks can share one long template, and an
 * id can be long too, so both the template and the values are cut on the way.
 */
export function fillTemplate(template, rep, { number, time } = {}) {
  let left = MAX_URL;
  return template.slice(0, MAX_URL).replace(/\$(\$|RepresentationID|Bandwidth|Number|Time)?(?:%0(\d+)d)?\$/g, (all, id, width) => {
    if (id === undefined) return all === '$$' ? '$' : all;
    const value = { RepresentationID: rep.id, Bandwidth: rep.bandwidth, Number: number, Time: time }[id];
    if (value === undefined || width > MAX_WIDTH) return all;
    const text = String(value).slice(0, left).padStart(Number(width ?? 0), '0');
    left = Math.max(0, left - text.length);
    return text;
  }).slice(0, MAX_URL);
}

/** The template, unless it is too long to say anything about the addresses it gives. */
const usable = (template) => (template?.length < MAX_URL ? template : undefined);

function buildSegments(info, rep, period, base) {
  if (!info) {
    // A lone BaseURL is a single file.
    return { kind: rep.node.first('BaseURL') ? 'file' : 'none', timescale: 1, pto: 0, runs: [], count: 0, url: base, line: rep.line, lineOf: () => rep.line };
  }
  const { attrs } = info;
  const timescale = num(attrs.timescale) || 1;
  const pto = num(attrs.presentationTimeOffset) ?? 0;
  const startNumber = num(attrs.startNumber) ?? 1;
  const duration = num(attrs.duration);
  const out = {
    kind: { SegmentTemplate: 'template', SegmentList: 'list', SegmentBase: 'base' }[info.kind],
    timescale,
    pto,
    ptoText: attrs.presentationTimeOffset?.trim() ?? '0',
    hasPto: attrs.presentationTimeOffset !== undefined,
    startNumber,
    hasTimescale: attrs.timescale !== undefined,
    line: info.line,
    element: info.kind,
    lineOf: info.lineOf,
    runs: [],
    count: 0,
    url: base,
  };
  const timeline = info.child('SegmentTimeline');
  const periodEndMedia = period.duration === undefined ? undefined : pto + period.duration * timescale;
  if (timeline) {
    out.timeline = true;
    out.twoTimings = duration > 0;
    out.line = timeline.line;
    Object.assign(out, sharedTimeline(timeline, periodEndMedia));
  } else if (duration > 0) {
    // Nominal timing: the segments count from the Period start, whatever the
    // media itself says. Only the segments can show if that is true.
    out.nominal = true;
    let count;
    if (info.kind === 'SegmentList') count = info.nodes.at(-1).all('SegmentURL').length;
    else if (attrs.endNumber !== undefined) count = Math.max(0, Math.trunc((num(attrs.endNumber) ?? 0) - startNumber + 1));
    else if (period.duration !== undefined) count = Math.ceil((period.duration * timescale) / duration - 1e-6);
    const exactT = exact(attrs.presentationTimeOffset ?? '0');
    const exactD = exact(attrs.duration);
    out.runs = [{ t: pto, d: duration, count: count ?? Infinity, index: 0, line: info.line, explicit: true, ...(exactT === undefined || exactD === undefined ? {} : { exactT, exactD }) }];
    out.exactCount = info.kind === 'SegmentList' || attrs.endNumber !== undefined;
    out.count = out.runs[0].count;
    out.longest = duration;
  }

  const init = attrs.initialization;
  if (info.kind === 'SegmentTemplate') {
    out.initUrl = init && resolveUrl(fillTemplate(init, rep), base);
    out.sourceKey = resolveUrl(init ?? attrs.media ?? '', base);
    out.hasMedia = attrs.media !== undefined;
    out.media = usable(attrs.media);
    out.init = usable(init);
    out.hasInit = init !== undefined || attrs.bitstreamSwitching !== undefined || info.child('Initialization') !== undefined;
    // Segments with the same number and this address are the same file.
    const address = out.media && usable(fillTemplate(out.media, rep));
    out.address = address && resolveUrl(address, base);
    out.subNumber = /\$SubNumber/.test(out.media ?? '');
    out.at = (index) => {
      const run = out.runs.find((r) => index >= r.index && index < r.index + r.count);
      if (!run) return undefined;
      const time = run.t + (index - run.index) * run.d;
      const url = attrs.media && resolveUrl(fillTemplate(attrs.media, rep, { number: startNumber + index, time: startOf(run, index - run.index) }), base);
      return { index, time, duration: run.d, url };
    };
  } else {
    const initNode = info.child('Initialization');
    out.initUrl = initNode && resolveUrl(initNode.attr('sourceURL'), base);
    out.initRange = initNode?.attr('range');
    out.indexRange = attrs.indexRange;
    out.sourceKey = base;
    if (info.kind === 'SegmentList') {
      const urls = info.nodes.at(-1).all('SegmentURL');
      out.urls = urls.length;
      out.at = (index) => {
        const run = out.runs.find((r) => index >= r.index && index < r.index + r.count);
        const u = urls[index];
        if (!run || !u) return undefined;
        const time = run.t + (index - run.index) * run.d;
        return { index, time, duration: run.d, url: resolveUrl(u.attr('media'), base), range: u.attr('mediaRange') };
      };
    }
  }
  return out;
}

const TRICK = /trickmode|thumbnail_tile/i;

function contentType(as, reps) {
  const nodes = [as, ...reps];
  const get = (name) => nodes.map((n) => n.attr(name)).find(Boolean) ?? '';
  if (nodes.some((n) => [...n.all('EssentialProperty'), ...n.all('SupplementalProperty')].some((p) => TRICK.test(p.attr('schemeIdUri') ?? '')))) return 'image';
  const codecs = get('codecs').toLowerCase();
  if (/^(stpp|wvtt)/.test(codecs)) return 'text';
  const explicit = as.attr('contentType') || as.first('ContentComponent')?.attr('contentType');
  if (explicit) return explicit === 'application' ? 'text' : explicit;
  const mime = get('mimeType');
  if (/^(video|audio|image|text)\//.test(mime)) return mime.split('/')[0];
  if (/ttml|vtt/.test(mime)) return 'text';
  if (/^(avc|hvc|hev|dvh|vp0?9|av01|mp4v|vvc)/.test(codecs)) return 'video';
  if (/^(mp4a|ac-|ec-|opus|flac|dts)/.test(codecs)) return 'audio';
  return 'other';
}

const uuid = (scheme) => /^urn:uuid:([0-9a-f-]{36})/i.exec(scheme ?? '')?.[1].toLowerCase();

function protection(nodes) {
  const cps = nodes.flatMap((n) => n.all('ContentProtection'));
  const kids = cps.flatMap((c) => (c.attr('default_KID') ?? '').split(/\s+/)).filter(Boolean).map((k) => k.toLowerCase());
  return { encrypted: cps.length > 0, kids: [...new Set(kids)], systems: [...new Set(cps.map((c) => uuid(c.attr('schemeIdUri'))).filter(Boolean))], scheme: cps.find((c) => /^urn:mpeg:dash:mp4protection:2011$/i.test(c.attr('schemeIdUri') ?? ''))?.attr('value')?.trim().toLowerCase() };
}

function buildPeriod(node, index, ctx) {
  const period = {
    index,
    node,
    line: node.line,
    id: node.attr('id'),
    explicitStart: parseDuration(node.attr('start')),
    explicitDuration: parseDuration(node.attr('duration')),
    remote: node.attr('href'),
    base: baseOf(node, ctx.base),
    assetId: node.first('AssetIdentifier') && `${node.first('AssetIdentifier').attr('schemeIdUri')}|${node.first('AssetIdentifier').attr('value')}`,
  };
  // The Periods of a List MPD take their content and length from another manifest.
  const imported = node.first('ImportedMPD');
  if (imported) {
    period.imported = true;
    period.remote = imported.text.trim() || imported.attr('uri') || 'another manifest';
  }
  period.label = period.id !== undefined ? `Period "${short(period.id)}"` : `Period ${index + 1} (no id)`;
  return period;
}

function buildTracks(period) {
  const tracks = [];
  period.node.all('AdaptationSet').forEach((as, asIndex) => {
    const reps = as.all('Representation');
    const type = contentType(as, reps);
    const asBase = baseOf(as, period.base);
    const track = {
      asIndex,
      node: as,
      id: as.attr('id'),
      type,
      line: as.line,
      lang: as.attr('lang'),
      roles: as.all('Role').map((r) => r.attr('value')).filter(Boolean),
      reps: [],
    };
    for (const node of reps) {
      const pick = (name) => node.attr(name) ?? as.attr(name);
      const lineOf = (name) => (node.attr(name) === undefined && as.attr(name) !== undefined ? as : node).line;
      const channels = node.first('AudioChannelConfiguration') ?? as.first('AudioChannelConfiguration');
      const base = baseOf(node, asBase);
      const rep = {
        node,
        id: node.attr('id'),
        line: node.line,
        bandwidth: num(node.attr('bandwidth')),
        codecs: pick('codecs')?.slice(0, MAX_CODECS),
        mime: pick('mimeType'),
        rate: num(pick('audioSamplingRate')?.split(/\s+/)[0]),
        channels: channels?.attr('value'),
        codecsLine: lineOf('codecs'),
        rateLine: lineOf('audioSamplingRate'),
        channelsLine: channels?.line,
        ...protection([as, node]),
      };
      rep.segments = buildSegments(segmentInfo([period.node, as, node]), rep, period, base);
      track.reps.push(rep);
    }
    track.encrypted = track.reps.some((r) => r.encrypted) || protection([as]).encrypted;
    track.kids = [...new Set(track.reps.flatMap((r) => r.kids))];
    tracks.push(track);
  });
  return tracks;
}

function buildEvents(period) {
  return period.node.all('EventStream').map((es) => {
    const timescale = num(es.attr('timescale')) || 1;
    const pto = num(es.attr('presentationTimeOffset')) ?? 0;
    return {
      scheme: es.attr('schemeIdUri') ?? '',
      value: es.attr('value'),
      timescale,
      hasTimescale: es.attr('timescale') !== undefined,
      pto,
      line: es.line,
      node: es,
      events: es.all('Event').map((e) => ({
        id: e.attr('id'),
        line: e.line,
        raw: num(e.attr('presentationTime')) ?? 0,
        // Relative to the Period start.
        time: ((num(e.attr('presentationTime')) ?? 0) - pto) / timescale,
        duration: num(e.attr('duration')) === undefined ? undefined : num(e.attr('duration')) / timescale,
        binary: e.deep('Binary')[0]?.text.replace(/\s+/g, ''),
        binaryLine: e.deep('Binary')[0]?.line,
        payload: `${e.attr('messageData') ?? ''}${e.text.trim()}${e.deep('Binary')[0]?.text.trim() ?? ''}`,
        spliceXml: e.deep('SpliceInfoSection')[0],
        node: e,
      })),
    };
  });
}

function rejectOtherFormats(text) {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 300);
  if (!head) throw new InputError('There is nothing to check. Paste the full text of a DASH manifest (.mpd) or an HLS playlist (.m3u8).');
  if (head.startsWith('#EXTM3U')) throw new InputError('This is an HLS playlist, not a DASH manifest.');
  if (/^<!doctype html|^<html/i.test(head)) throw new InputError('This is a web page, not a manifest. The URL may need a login or a session token.');
  if (!head.startsWith('<')) throw new InputError('This does not look like a DASH manifest or an HLS playlist. The first is XML with an <MPD> element, the second starts with #EXTM3U.');
}

/** Where a live manifest says to ask for its next version, if it does. */
export function updateUrl(mpd) {
  const given = mpd.root.first('Location')?.text.trim();
  return given ? resolveUrl(given, mpd.url) : undefined;
}

export function parseMpd(text, url) {
  if (text.length > MAX_MANIFEST) throw new InputError(`This is larger than ${MAX_MANIFEST / 1e6} MB, too large for a manifest.`);
  rejectOtherFormats(text);
  let root;
  try {
    root = parseXml(text);
  } catch (e) {
    throw new InputError(`The manifest is not valid XML: ${e.message}`);
  }
  if (root.name !== 'MPD') throw new InputError(`This is XML, but its first element is <${root.name}>, not <MPD>.`);

  const mpd = {
    url,
    dynamic: root.attr('type') === 'dynamic',
    availabilityStart: date(root.attr('availabilityStartTime')),
    publishTime: date(root.attr('publishTime')),
    updatePeriod: parseDuration(root.attr('minimumUpdatePeriod')),
    window: parseDuration(root.attr('timeShiftBufferDepth')),
    delay: parseDuration(root.attr('suggestedPresentationDelay')),
    maxSegment: parseDuration(root.attr('maxSegmentDuration')),
    duration: parseDuration(root.attr('mediaPresentationDuration')),
    steering: root.first('ContentSteering') !== undefined,
    profiles: root.attr('profiles') ?? '',
    root,
  };
  const base = baseOf(root, url);
  // A Period that resolves to zero is an ad slot nobody filled. Players take it
  // out of the manifest (DASH-IF IOP v4.3, 5.1.3.2), so it has no place here either.
  const listed = root.all('Period').map((node, i) => buildPeriod(node, i, { base })).filter((p) => !/^\s*urn:mpeg:dash:resolve-to-zero:/.test(p.remote ?? ''));
  const periods = listed.map((p, index) => ({ ...p, index }));
  if (!periods.length) throw new InputError('The manifest has no Period, so there is no media to check.');

  periods.forEach((p, i) => {
    const prev = periods[i - 1];
    p.start = p.explicitStart;
    if (p.start === undefined && prev?.start !== undefined && prev.explicitDuration !== undefined) p.start = prev.start + prev.explicitDuration;
    if (p.start === undefined && i === 0 && !mpd.dynamic) p.start = 0;
  });
  periods.forEach((p, i) => {
    const next = periods[i + 1];
    const declared = p.explicitDuration;
    // Periods out of order say nothing about where this one ends.
    const toNext = next?.start >= p.start ? next.start - p.start : undefined;
    // A next Period that starts sooner ends this one early (ISO/IEC 23009-1, 5.3.2.1).
    p.duration = declared !== undefined && toNext !== undefined ? Math.min(declared, toNext) : declared ?? toNext;
    if (p.duration === undefined && !next && mpd.duration !== undefined && p.start !== undefined) p.duration = mpd.duration - p.start;
    if (p.duration !== undefined && p.duration < 0) p.duration = 0;
    p.end = p.start !== undefined && p.duration !== undefined ? p.start + p.duration : undefined;
    p.isLast = !next;
  });
  for (const p of periods) {
    p.tracks = buildTracks(p);
    p.events = buildEvents(p);
  }
  mpd.periods = periods;
  labelSources(mpd);
  return mpd;
}

/**
 * Gives Periods from the same source the same letter. In "A B A" the B is
 * most likely the ad. MPDs have no standard "this is an ad" flag, so this is
 * a description of the structure and not a verdict.
 */
function labelSources(mpd) {
  const names = new Map();
  for (const p of mpd.periods) {
    const main = p.tracks.find((t) => t.type === 'video') ?? p.tracks[0];
    const key = p.assetId ?? main?.reps[0]?.segments.sourceKey ?? p.remote;
    if (key === undefined) continue;
    p.sourceKey = key;
    if (!names.has(key)) names.set(key, names.size);
    const n = names.get(key);
    p.source = n < 26 ? String.fromCharCode(65 + n) : `S${n + 1}`;
  }
}
