// The checker. It does no I/O of its own: callers pass a `load` function, so
// the web page and the command line run exactly the same checks.

import { parseMpd, updateUrl, isAbsolute, InputError } from './mpd.js';
import { checkManifest, compareManifests, coverage, MAX_SPANS } from './check.js';
import { isJson, isPlaylist } from './hls.js';
import { checkAssets, checkHls } from './hls-run.js';
import { Loader, loadIndexes, checkSegments, canOpenSegments } from './segments.js';
import { RULES, LEVELS } from './rules.js';
import { CATALOG } from './catalog.js';
import { oneLine, redactUrl, short } from './text.js';

export { parseMpd, updateUrl, InputError, RULES, LEVELS, CATALOG, isPlaylist };

const DEFAULT_BUDGET = 200;
const MAX_MESSAGE = 1000;

function makeFinding(rule, level, where, message, fix) {
  if (!RULES[rule]) throw new Error(`Unknown rule ${rule}`);
  // Both quote the manifest, which may contain anything.
  return { rule, level, ...where, message: short(oneLine(message), MAX_MESSAGE), fix: short(oneLine(fix), MAX_MESSAGE) };
}

const countLevels = (findings) => Object.fromEntries(LEVELS.map((l) => [l, findings.filter((f) => f.level === l).length]));
const verdictOf = (counts) => (counts.broken ? 'broken' : counts.risky ? 'risky' : 'clean');

/** Worst first, in the order in which they were found. */
function finishHls({ findings, ...rest }, url) {
  findings.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
  const counts = countLevels(findings);
  return { url: redactUrl(url), verdict: verdictOf(counts), counts, findings, periods: [], ...rest };
}

/**
 * @param {object} input
 * @param {string} input.text      The DASH manifest, HLS playlist or HLS asset list.
 * @param {string} [input.url]     Where it came from, to resolve segment URLs.
 * @param {string} [input.older]   An earlier version of the same live manifest.
 * @param {Function} [input.load]  (url, range) => { status, bytes }. Leave out to check only the manifest.
 * @param {number} [input.now]     Current time in seconds since 1970, for live streams.
 * @param {number} [input.budget]  Most files to open.
 */
export async function check({ text, url, older, load, now = Date.now() / 1000, budget = DEFAULT_BUDGET }) {
  if (isPlaylist(text)) return finishHls(await checkHls({ text, url, older: older || undefined, load, add: makeFinding }), url);
  if (isJson(text)) return finishHls(checkAssets({ text, add: makeFinding }), url);
  const mpd = parseMpd(text, url);
  const findings = [];
  const add = (...finding) => findings.push(makeFinding(...finding));
  const loader = new Loader(load, budget);
  const open = Boolean(load) && canOpenSegments(mpd);

  if (open) await loadIndexes(mpd, loader);
  checkManifest(mpd, add, now);
  const old = older ? parseMpd(older, url) : undefined;
  // Ad services start a new session, with other ads, for each new viewer.
  // A live stream that has ended may turn into an on-demand one without that time.
  const ended = old?.dynamic && !mpd.dynamic && mpd.availabilityStart === undefined;
  const unrelated = old !== undefined && !ended && old.availabilityStart !== mpd.availabilityStart;
  if (older === text) add('update-unchanged', 'note', { line: mpd.root.line }, 'Both manifests are the same, so there was no update to check.', 'Save the second one later, after at least one more segment. If a live manifest stays the same for longer than that, it has stopped updating.');
  else if (old && !unrelated) compareManifests(old, mpd, add);
  if (open) {
    const misplaced = new Set(findings.filter((f) => f.rule === 'offset-mismatch').map((f) => f.period));
    await checkSegments(mpd, loader, add, now, misplaced);
  }
  // A manifest saved without its media says nothing about the real stream.
  const manifestOnly = Boolean(mpd.url?.startsWith('file:')) && loader.opened > 0 && !loader.found;
  const kept = manifestOnly ? findings.filter((f) => f.rule !== 'segment-missing') : findings;
  return buildReport(mpd, kept, { loader, open, load, older, unrelated, manifestOnly });
}

// When both are found in one Period, the first explains the second.
const EXPLAINS = [
  ['segment-time-mismatch', 'number-restart-without-offset'],
  ['event-outside-period', 'break-length-mismatch'],
  ['empty-period', 'missing-audio-or-video'],
];

function dropExplained(findings) {
  const has = (rule, period) => findings.some((f) => f.rule === rule && f.period === period);
  return findings.filter((f) => !EXPLAINS.some(([cause, effect]) => f.rule === effect && has(cause, f.period)));
}

/**
 * The same fault on audio and video of one Period is one finding. Each place
 * keeps its own line and fix, because the numbers differ between tracks.
 */
function mergeTracks(findings) {
  const merged = new Map();
  const lines = new Map();
  for (const f of findings) {
    const key = f.track === undefined ? `${f.rule}|${f.period}|${f.message}` : `${f.rule}|${f.period}`;
    const seen = merged.get(key);
    if (!seen) {
      merged.set(key, { ...f, tracks: f.track ? [f.track] : [], also: [] });
      lines.set(key, new Set());
    } else {
      const worse = LEVELS.indexOf(f.level) < LEVELS.indexOf(seen.level);
      const { track, line, fix } = worse ? seen : f;
      if (f.track && !seen.tracks.includes(f.track)) seen.tracks.push(f.track);
      if (worse) Object.assign(seen, f);
      if (line !== seen.line && !lines.get(key).has(line)) {
        lines.get(key).add(line);
        seen.also.push({ track, line, fix });
      }
    }
  }
  return [...merged.values()].map(({ track, ...f }) => f);
}

function buildReport(mpd, raw, { loader, open, load, older, unrelated, manifestOnly }) {
  const findings = dropExplained(mergeTracks(raw)).sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || (a.period ?? 0) - (b.period ?? 0));
  const counts = countLevels(findings);
  return {
    format: 'dash',
    url: redactUrl(mpd.url),
    live: mpd.dynamic,
    verdict: verdictOf(counts),
    counts,
    findings,
    periods: mpd.periods.map(summarize),
    filesOpened: manifestOnly ? 0 : loader.opened,
    notChecked: notChecked(mpd, { loader, open, load, older, unrelated, manifestOnly }),
  };
}

function summarize(p) {
  const tracks = [];
  for (const type of ['video', 'audio', 'text']) {
    const track = p.tracks.find((t) => t.type === type && t.reps.length);
    if (!track) continue;
    const seg = track.reps[0].segments;
    const cov = coverage(p, seg);
    tracks.push({ type, codecs: track.reps[0].codecs, encrypted: track.encrypted, start: cov?.start, end: cov?.end === Infinity ? p.end : cov?.end, nominal: seg.nominal === true, holes: cov?.holes ?? [] });
  }
  const cues = p.events.flatMap((s) => s.events.map((e) => ({ scheme: s.scheme, id: e.id, time: p.start === undefined ? undefined : p.start + e.time, duration: e.duration, cue: e.cue })));
  return { index: p.index, id: p.id, line: p.line, start: p.start, end: p.end, source: p.source, remote: Boolean(p.remote), tracks, cues };
}

function notChecked(mpd, { loader, open, load, older, unrelated, manifestOnly }) {
  const out = [`Faults outside its ${Object.keys(RULES).length} checks.`];
  const all = mpd.periods;
  if (!load) out.push('Media files. Only the manifest text was checked.');
  else if (!open) out.push('Media files. The segment addresses are relative, so the manifest URL is needed to find them.');
  else if (manifestOnly) out.push('Media files. None were found next to this saved manifest. Check the URL of the stream to include them.');
  else {
    if (loader.unreachable.length) out.push(`${loader.unreachable.length} media ${loader.unreachable.length === 1 ? 'file' : 'files'} that could not be reached (${oneLine(loader.unreachable[0].message)}).`);
    if (loader.skipped) out.push(`${loader.skipped} media files over the limit for one check.`);
    if (loader.opened) out.push(`Every media file. Only the lowest-bitrate video and audio were opened: ${loader.allOfShort ? 'all segments of Periods up to 60 s, and ' : ''}the first and last segment of each ${loader.allOfShort ? 'longer ' : ''}Period.`);
  }
  if (all.length === 1) out.push('Ad boundaries. This manifest has a single Period. If its ads are inserted in another way, there is no boundary here to check.');
  if (all.some((p) => p.remote && !p.imported)) out.push('Remote Periods (XLink). Their content was not fetched.');
  if (all.some((p) => p.imported)) out.push('Imported manifests (List MPD). Their content was not fetched, so the ad boundaries between them are unknown.');
  if (all.some((p) => p.start === undefined)) out.push('Periods whose start time the manifest does not give.');
  if (all.some((p) => p.tracks.some((t) => t.reps.some((r) => r.segments.unsupported)))) out.push('SegmentTimeline patterns (S@p). Their timing was not worked out.');
  if (all.some((p) => p.tracks.some((t) => t.reps.some((r) => coverage(p, r.segments)?.isPartial)))) out.push(`Every gap and overlap. Only the ${MAX_SPANS} longest of each kind in one timeline were looked at.`);
  if (all.some((p) => p.events.some((e) => /alternative-?mpd|:alternative/i.test(e.scheme)) || p.node.deep('ReplacePresentation').length || p.node.deep('InsertPresentation').length)) out.push('Alternative MPD events (server-guided ads). The ads they point at were not fetched.');
  if (mpd.dynamic && !older) out.push('Changes between manifest updates. Compare two versions of this live manifest to check them.');
  if (unrelated) out.push('Changes between the two manifests. Their availabilityStartTime differs, so they come from different sessions, or the stream was restarted in between.');
  out.push('Real playback, ad decisions, tracking beacons and DRM licenses.');
  return out;
}

export { isAbsolute };
