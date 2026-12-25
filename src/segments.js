// Opens a few media files per Period and compares them with the manifest.
// `load(url, range)` returns { status, bytes } or throws when the server
// cannot be reached (in a browser, that includes missing CORS headers).

import { MAX_FILE, parseRange } from './body.js';
import { MediaError, isCutOff, parseInit, parseSegment, parseSidx } from './bmff.js';
import { FRAME, LARGE, secs, clock } from './check.js';
import { isAbsolute } from './mpd.js';
import { redactUrl } from './text.js';

const PARALLEL = 6;
// Encoders that reorder frames without an edit list shift every timestamp by a
// frame or two, in ads and content alike. That is not an ad-break fault.
const TIME_TOLERANCE = 0.1;
const INDEX_GUESS = '0-99999';
// Most that one check may download, and the largest file worth keeping in case
// another Period uses it again.
const MAX_TOTAL = 16 * MAX_FILE;
const KEEP = 1e6;

/** Damaged media is a finding, not a crash. Returns undefined for it. */
function attempt(parse, ...args) {
  try {
    return parse(...args);
  } catch (e) {
    if (e instanceof MediaError) return undefined;
    throw e;
  }
}

async function eachLimited(items, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

/** One track per type and Period, at its lowest bitrate. */
function samples(mpd) {
  const out = [];
  for (const period of mpd.periods) {
    if (period.start === undefined) continue;
    for (const type of ['video', 'audio']) {
      const track = period.tracks.find((t) => t.type === type && t.reps.length);
      if (!track) continue;
      const rep = track.reps.reduce((a, b) => ((b.bandwidth ?? Infinity) < (a.bandwidth ?? Infinity) ? b : a));
      out.push({ period, track, rep, seg: rep.segments });
    }
  }
  return out;
}

export class Loader {
  constructor(load, budget) {
    this.load = load;
    this.budget = budget;
    this.cache = new Map();
    this.opened = 0;
    this.bytes = 0;
    this.found = 0;
    this.skipped = 0;
    this.unreachable = [];
  }
  /** undefined when the file could not be tried or reached. */
  get(url, range) {
    const key = `${url}|${range ?? ''}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const result = this.#fetch(url, range).then((res) => {
      if (res?.bytes.length > KEEP) this.cache.delete(key);
      return res;
    });
    this.cache.set(key, result);
    return result;
  }
  async #fetch(url, range) {
    if (!url || /\$\w+(%0\d+d)?\$/.test(url)) return undefined;
    if (this.budget <= 0 || this.bytes > MAX_TOTAL) {
      this.skipped++;
      return undefined;
    }
    this.budget--;
    try {
      if (range) parseRange(range);
      const res = await this.load(url, range);
      this.bytes += res.bytes.length;
      this.opened++;
      if (res.status < 400) this.found++;
      return res;
    } catch (e) {
      this.bytes += e.cause?.bytesRead ?? 0;
      this.unreachable.push({ url, message: e.message });
      return undefined;
    }
  }
}

/** Single-file media keeps its timing in a sidx box. Read it first. */
export async function loadIndexes(mpd, loader) {
  const targets = mpd.periods.flatMap((p) => p.tracks.filter((t) => t.type === 'video' || t.type === 'audio').flatMap((t) => t.reps.slice(0, 1)))
    .map((r) => r.segments)
    .filter((s) => (s.kind === 'base' || s.kind === 'file') && !s.runs.length);
  await eachLimited(targets, async (seg) => {
    const res = await loader.get(seg.url, seg.indexRange ?? INDEX_GUESS);
    const index = res?.status < 400 && attempt(parseSidx, res.bytes);
    if (!index) return;
    seg.pto = (seg.pto / seg.timescale) * index.timescale;
    seg.timescale = index.timescale;
    seg.runs = index.runs;
    seg.count = index.runs.length;
    seg.indexed = true;
  });
}

/** Segment indexes worth opening: first and last that should be available. */
function pickIndexes(mpd, period, seg, now) {
  if (!seg.at || !seg.count) return [];
  let first = 0;
  let last = seg.count - 1;
  if (mpd.dynamic) {
    if (now === undefined || mpd.availabilityStart === undefined) return [];
    const live = now - mpd.availabilityStart;
    const oldest = mpd.window === undefined ? -Infinity : live - mpd.window;
    const d = seg.runs[0].d / seg.timescale;
    // Stay two segments away from both edges, where timing is a race.
    const guess = Math.floor((live - period.start) / d) - 2;
    if (last === Infinity || seg.nominal) last = Math.min(last, guess);
    if (last < 0) return [];
    if (seg.nominal) first = Math.max(0, Math.ceil((oldest - period.start) / d) + 2);
    else {
      const from = (oldest + 2 * d - period.start) * seg.timescale + seg.pto;
      const run = seg.runs.find((r) => r.t + (r.count - 1) * r.d >= from);
      if (!run) return [];
      first = run.index + Math.max(0, Math.ceil((from - run.t) / run.d));
    }
    if (first > last) return [];
  }
  return first === last || last === Infinity ? [first] : [first, last];
}

/** Why a file that loaded cannot be the media it should be, if so. */
function notMedia(bytes, mime, encrypted) {
  if (!bytes.length) return 'is empty';
  const start = String.fromCharCode(...bytes.subarray(0, 64)).trimStart();
  if (/^<(!doctype|html|\?xml|error)/i.test(start)) return 'is a web page or XML, not media';
  if (/^\{\s*"/.test(start)) return 'is JSON, not media';
  // Every MP4 file starts with a box: four bytes of size, four letters. Some
  // encryption covers the whole file and hides that.
  if (!encrypted && /\/mp4$/i.test(mime ?? '') && !/^[ -~\u00a9]{4}$/.test(String.fromCharCode(...bytes.subarray(4, 8)))) return 'is not an MP4 file';
  return isCutOff(bytes) ? 'is cut off' : undefined;
}

// Ad Periods are short, and one lost segment is a large part of an ad.
const SHORT_PERIOD = 60;

/** Opens the segments between the first and last of every short Period. */
async function checkMiddles(opened, loader, report) {
  // A few bytes of manifest can list billions of segments, so count them first.
  const short = opened.filter(({ period, indexes }) => period.duration <= SHORT_PERIOD && indexes.length === 2);
  loader.allOfShort = short.reduce((n, { indexes }) => n + indexes[1] - indexes[0] - 1, 0) <= loader.budget;
  const rest = [];
  for (const s of short) for (let index = s.indexes[0] + 1; index < s.indexes[1] && rest.length < loader.budget; index++) rest.push({ ...s, index });
  await eachLimited(rest, async (s) => {
    const at = s.seg.at(s.index);
    const res = at?.url && await loader.get(at.url, at.range);
    if (res) report(s, res, `segment ${s.index + 1}`, at.url, 'media');
  });
}

export async function checkSegments(mpd, loader, add, now, misplaced) {
  const opened = [];
  /** Reports a file that is missing or not media. True when it did. */
  const report = ({ period, track, rep, seg }, res, name, address, attribute) => {
    const url = redactUrl(address);
    const at = { period: period.index, track: track.type, line: seg.lineOf(attribute), url };
    const what = `the ${name} of the ${track.type} in ${period.label}`;
    if (res.status >= 400) {
      add('segment-missing', 'broken', at, `${url.startsWith('file:') ? 'There is no file' : `The server answers ${res.status}`} for ${what}: ${url}`, 'Check that the file exists and that the template, startNumber and session parameters are right.');
      return true;
    }
    const wrong = notMedia(res.bytes, rep.mime, track.encrypted);
    if (wrong) unreadable(at, what, wrong);
    return Boolean(wrong);
  };
  const unreadable = (at, what, wrong) => add('segment-unreadable', 'broken', at, `The file for ${what} ${wrong}: ${at.url}`, /cut off|damaged/.test(wrong)
    ? 'Compare the file with the one your packager wrote. An upload or a cache may have stopped halfway.'
    : 'Check what the server or CDN returns for this address. Error pages should not have status 200.');
  /** Parses media that loaded. Reports it when its boxes make no sense. */
  const parse = (parser, { period, track, seg }, bytes, name, address, attribute, init) => {
    try {
      return parser(bytes, init);
    } catch (e) {
      if (!(e instanceof MediaError)) throw e;
      unreadable({ period: period.index, track: track.type, line: seg.lineOf(attribute), url: redactUrl(address) }, `the ${name} of the ${track.type} in ${period.label}`, 'is damaged');
      return undefined;
    }
  };
  await eachLimited(samples(mpd), async (sample) => {
    const { period, track, seg } = sample;
    const here = { period: period.index, track: track.type, line: seg.line };
    const what = `${track.type} in ${period.label}`;

    const initRes = seg.initUrl ? await loader.get(seg.initUrl, seg.initRange) : undefined;
    let init;
    if (initRes && !report(sample, initRes, 'init segment', seg.initUrl, 'initialization')) init = parse(parseInit, sample, initRes.bytes, 'init segment', seg.initUrl, 'initialization');
    if (init) {
      if (init.kid && /^0+$/.test(init.kid)) add('zero-key-id', 'risky', { ...here, line: seg.lineOf('initialization'), url: redactUrl(seg.initUrl) }, `The init segment for the ${what} has a key id of all zeros.`, 'Leave the encryption boxes out of init segments for clear media.');
      else if (init.encrypted && init.isProtected !== false && !track.encrypted) add('encryption-not-signaled', 'risky', { ...here, line: track.line, url: redactUrl(seg.initUrl) }, `The init segment for the ${what} says the media is encrypted, but the manifest has no ContentProtection for it.`, 'Add ContentProtection to this AdaptationSet.');
    }

    const indexes = pickIndexes(mpd, period, seg, now);
    opened.push({ ...sample, indexes });
    for (const index of indexes) {
      const s = seg.at(index);
      if (!s?.url) continue;
      const res = await loader.get(s.url, s.range);
      if (!res) continue;
      const name = index === 0 ? 'first segment' : index === seg.count - 1 ? 'last segment' : `segment ${index + 1}`;
      if (report(sample, res, name, s.url, 'media')) continue;
      const media = init?.timescale && parse(parseSegment, sample, res.bytes, name, s.url, 'media', init);
      if (!media) continue;
      const at = { ...here, url: redactUrl(s.url) };
      if (index === 0 && track.type === 'video' && media.startsWithSync === false) {
        add('no-keyframe-at-start', 'risky', at, `The first video segment of ${period.label} does not start with a keyframe.`, 'Force a keyframe at the splice point in the encoder.');
      }
      const actual = media.start / init.timescale;
      const expected = s.time / seg.timescale;
      const length = s.duration / seg.timescale;
      const off = Math.abs(actual - expected);
      // With @duration addressing, a segment may be up to half a segment off.
      const allowed = seg.nominal ? Math.max(length / 2, TIME_TOLERANCE) : TIME_TOLERANCE;
      if (off > allowed) {
        const offset = index === 0 || seg.nominal;
        const line = offset ? seg.lineOf('presentationTimeOffset') : seg.line;
        const fix = offset
          ? `If the media is right, set presentationTimeOffset="${Math.round((actual - (index * length)) * seg.timescale)}" on the ${track.type} ${seg.element}.`
          : 'Rebuild the SegmentTimeline from the times inside the segments.';
        if (!misplaced.has(period.index)) add('segment-time-mismatch', off > LARGE ? 'broken' : 'risky', { ...at, line }, `The manifest puts the ${name} of the ${what} at media time ${secs(expected)}, but the file says ${secs(actual)}.`, fix);
        break;
      }
      const real = media.duration / init.timescale;
      if (!real) continue;
      if (seg.nominal && index === seg.count - 1 && period.end !== undefined && !(mpd.dynamic && period.isLast)) {
        const end = period.start + actual + real - seg.pto / seg.timescale;
        const short = period.end - end;
        if (short > (period.isLast ? LARGE : FRAME)) add('media-ends-early', short > LARGE && !period.isLast ? 'broken' : 'risky', at, `The ${what} ends at ${clock(end)}, but the Period runs to ${clock(period.end)}. That leaves ${secs(short)} with nothing to play.`, `Add ${track.type} up to ${clock(period.end)}, or end the Period at ${clock(end)}.`);
      } else if (!seg.nominal && length - real > TIME_TOLERANCE) {
        add('segment-time-mismatch', length - real > LARGE ? 'broken' : 'risky', at, `The manifest says the ${name} of the ${what} is ${secs(length)} long, but the file holds ${secs(real)}.`, 'Rebuild the SegmentTimeline from the times inside the segments.');
      }
    }
  });
  await checkMiddles(opened, loader, report);
}

export const canOpenSegments = (mpd) => mpd.periods.some((p) => p.tracks.some((t) => t.reps.some((r) => isAbsolute(r.segments.initUrl ?? r.segments.url))));
