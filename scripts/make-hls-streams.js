// Builds the HLS test streams from the media that make-streams.js made: one
// correct and one broken version per fault.
// Usage: node scripts/make-hls-streams.js

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMpd } from '../src/mpd.js';
import { spliceInsert } from './splice-insert.js';

const root = fileURLToPath(new URL('../streams/', import.meta.url));
// Interstitial ads need a full address, so the streams have to be served here.
const HOST = 'http://localhost:8080';
const AD = `${HOST}/hls/ad/main.m3u8`;
const START = Date.parse('2026-01-01T00:00:00Z');
const at = (seconds) => new Date(START + Math.round(seconds * 1000)).toISOString();

function readMedia(name) {
  const mpd = parseMpd(readFileSync(`${root}media/${name}/source.mpd`, 'utf8'));
  return Object.fromEntries(mpd.periods[0].tracks.map((track) => {
    const { id, codecs, segments } = track.reps[0];
    const list = Array.from({ length: segments.count }, (_, i) => segments.at(i)).map((s, i) => ({ uri: `../../media/${name}/${id}-${i + 1}.m4s`, from: s.time / segments.timescale, length: s.duration / segments.timescale }));
    return [track.type, { init: `../../media/${name}/${id}-init.mp4`, codecs, list }];
  }));
}
const MEDIA = { content: readMedia('content'), ad: readMedia('ad') };

/** parts: [source, from, to] in seconds. tags: { index of a part: lines before it }. */
function mediaPlaylist(type, parts, { tags = {}, clock = true, live = false } = {}) {
  const lines = [];
  let time = 0;
  parts.forEach(([source, from, to], i) => {
    const { init, list } = MEDIA[source][type];
    if (i) lines.push('#EXT-X-DISCONTINUITY');
    lines.push(`#EXT-X-MAP:URI="${init}"`);
    if (clock) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${at(time)}`);
    lines.push(...(tags[i] ?? []));
    for (const s of list.filter((x) => x.from > from - 0.1 && x.from < to - 0.1)) lines.push(`#EXTINF:${s.length.toFixed(5)},`, s.uri);
    time += to - from;
  });
  lines.push(...(tags.end ?? []));
  return `${['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', ...(live ? ['#EXT-X-MEDIA-SEQUENCE:0'] : ['#EXT-X-PLAYLIST-TYPE:VOD']), '#EXT-X-INDEPENDENT-SEGMENTS', ...lines, ...(live ? [] : ['#EXT-X-ENDLIST'])].join('\n')}\n`;
}

/** variants: [name, bandwidth] of the video playlists. */
const multivariant = (audio, variants) => `${['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS',
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="${audio}"`,
  ...variants.flatMap(([name, bandwidth]) => [`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="${MEDIA.content.video.codecs},${MEDIA.content.audio.codecs}",RESOLUTION=640x360,FRAME-RATE=25.000,AUDIO="audio"`, name]),
].join('\n')}\n`;

const range = (id, start, ...attributes) => `#EXT-X-DATERANGE:${[`ID="${id}"`, `START-DATE="${at(start)}"`, ...attributes].join(',')}`;
const interstitial = (id, start, ...attributes) => range(id, start, 'CLASS="com.apple.hls.interstitial"', 'DURATION=4.0', ...attributes);
const asset = `X-ASSET-URI="${AD}"`;
const insert = 'X-RESUME-OFFSET=0';

const WHOLE = [['content', 0, 20]];
// 10 s of content, a 4 s ad, then the other 10 s of content.
const STITCHED = [['content', 0, 10], ['ad', 0, 4], ['content', 10, 20]];
const hex = (bytes) => `0x${Buffer.from(bytes).toString('hex').toUpperCase()}`;

/** A version is { parts, video, clock }, where video holds the tags of each video playlist. */
const update = (until, length) => ({ parts: [['content', 0, until]], live: { 0: [interstitial('ad-1', 18, asset, insert).replace('4.0', length.toFixed(1))] } });
const single = (...lines) => ({ parts: WHOLE, video: [{ 0: lines }] });
const stitched = (tags) => ({ parts: STITCHED, video: [tags] });

function pairs() {
  const damaged = spliceInsert(4);
  damaged[20] ^= 0x10;
  const good = single(interstitial('ad-1', 10, asset, insert));
  const cueRange = (bytes) => stitched({ 1: [range('break-1', 10, 'PLANNED-DURATION=4.0', `SCTE35-OUT=${hex(bytes)}`)] });
  const length = (seconds) => stitched({ 1: [range('break-1', 10, `DURATION=${seconds.toFixed(1)}`, `SCTE35-OUT=${hex(spliceInsert(4))}`)], 2: [range('break-1', 10, `SCTE35-IN=${hex(spliceInsert(undefined, 14))}`)] });
  return {
    'no-asset': { rule: 'interstitial-without-asset', what: 'The interstitial does not say which ad to play.', correct: good, broken: single(interstitial('ad-1', 10, insert)) },
    'relative-asset-uri': { rule: 'interstitial-asset-uri', what: 'The address of the ad is relative. It has to be absolute.', correct: good, broken: single(interstitial('ad-1', 10, 'X-ASSET-URI="../ad/main.m3u8"', insert)) },
    'asset-list-key': {
      rule: 'asset-list-form',
      what: 'The asset list says "assets". The key has to be "ASSETS". Check the .json file, not the playlist.',
      check: 'json',
      ...Object.fromEntries([['correct', 'ASSETS'], ['broken', 'assets']].map(([version, key]) => [version, { ...single(interstitial('ad-1', 10, `X-ASSET-LIST="${HOST}/hls/asset-list-key/${version}.json"`, insert)), json: { [key]: [{ URI: AD, DURATION: 4.0 }] } }])),
    },
    'quoted-resume-offset': { rule: 'interstitial-number-format', what: 'X-RESUME-OFFSET is written in quotes, so it is not a number.', correct: good, broken: single(interstitial('ad-1', 10, asset, 'X-RESUME-OFFSET="0"')) },
    'lowercase-restrict': { rule: 'interstitial-unknown-value', what: 'X-RESTRICT is in lowercase, so the ad can be skipped.', correct: single(interstitial('ad-1', 10, asset, insert, 'X-RESTRICT="SKIP,JUMP"')), broken: single(interstitial('ad-1', 10, asset, insert, 'X-RESTRICT="skip,jump"')) },
    'reused-break-id': { rule: 'daterange-conflict', what: 'Two breaks have the same id.', correct: single(interstitial('ad-1', 6, asset, insert), interstitial('ad-2', 14, asset, insert)), broken: single(interstitial('ad-1', 6, asset, insert), interstitial('ad-1', 14, asset, insert)) },
    'no-clock': { rule: 'daterange-without-clock', what: 'The playlist has no EXT-X-PROGRAM-DATE-TIME, so the date of the break has no place in it.', correct: good, broken: { ...good, clock: false } },
    'break-in-one-variant': {
      rule: 'variant-missing-daterange',
      what: 'The second break is missing in one of the two variants.',
      correct: { parts: WHOLE, video: [6, 6].map(() => ({ 0: [interstitial('ad-1', 6, asset, insert), interstitial('ad-2', 14, asset, insert)] })) },
      broken: { parts: WHOLE, video: [{ 0: [interstitial('ad-1', 6, asset, insert), interstitial('ad-2', 14, asset, insert)] }, { 0: [interstitial('ad-1', 6, asset, insert)] }] },
    },
    'damaged-cue': { rule: 'scte35-unreadable', what: 'One bit of the SCTE-35 cue in SCTE35-OUT was changed.', correct: cueRange(spliceInsert(4)), broken: cueRange(damaged) },
    'break-length': { rule: 'daterange-break-length', what: 'DURATION says 30 seconds, but the dates in the playlist put 4 seconds between the start and the end of the break.', correct: length(4), broken: length(30) },
    'cue-never-closed': { rule: 'cue-out-not-closed', what: 'EXT-X-CUE-IN is missing, so the break never ends.', correct: stitched({ 1: ['#EXT-X-CUE-OUT:4'], 2: ['#EXT-X-CUE-IN'] }), broken: stitched({ 1: ['#EXT-X-CUE-OUT:4'] }) },
    'changed-in-update': {
      rule: 'update-changed-daterange',
      what: 'A live update changes the length of a break that was already announced. Two playlists to compare, not to play.',
      compareWith: 'older.m3u8',
      older: update(14, 4),
      correct: update(16, 4),
      broken: update(16, 6),
    },
  };
}

const folder = (name) => {
  mkdirSync(`${root}hls/${name}`, { recursive: true });
  return (file, text) => writeFileSync(`${root}hls/${name}/${file}`, text);
};

const ad = folder('ad');
ad('main.m3u8', multivariant('audio.m3u8', [['video.m3u8', 200000]]));
for (const type of ['video', 'audio']) ad(`${type}.m3u8`, mediaPlaylist(type, [['ad', 0, 4]], { clock: false }));

const index = [];
for (const [name, { rule, what, check, compareWith, ...versions }] of Object.entries(pairs())) {
  const write = folder(name);
  for (const [version, { parts, video, clock, json, live }] of Object.entries(versions)) {
    if (live) {
      write(`${version}.m3u8`, mediaPlaylist('video', parts, { tags: live, live: true }));
      continue;
    }
    const names = video.map((_, i) => `${version}-video${video.length > 1 ? i + 1 : ''}.m3u8`);
    write(`${version}.m3u8`, multivariant(`${version}-audio.m3u8`, names.map((n, i) => [n, 200000 * (i + 1)])));
    video.forEach((tags, i) => write(names[i], mediaPlaylist('video', parts, { tags, clock })));
    write(`${version}-audio.m3u8`, mediaPlaylist('audio', parts, { clock }));
    if (json) write(`${version}.json`, `${JSON.stringify(json, null, 2)}\n`);
  }
  index.push({ name, rule, what, ...(check ? { check } : {}), ...(compareWith ? { compareWith } : {}) });
}
writeFileSync(`${root}hls/index.json`, `${JSON.stringify(index, null, 2)}\n`);
console.log(`${index.length} HLS pairs`);
