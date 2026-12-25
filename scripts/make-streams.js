// Builds the test streams: small synthetic media, then one correct and one
// broken manifest per fault. Needs ffmpeg with libx264 and libvpx-vp9.
// Usage: node scripts/make-streams.js [--manifests-only]

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMpd } from '../src/mpd.js';
import { crc32 } from '../src/scte35.js';

const root = fileURLToPath(new URL('../streams/', import.meta.url));
const FONT = process.env.FONT ?? '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

// name, seconds, background, label, tone, codec
const MEDIA = [
  ['content', 20, '0x17605a', 'CONTENT', 330, 'h264'],
  ['ad', 4, '0xb4531f', 'AD', 550, 'h264'],
  ['ad-vp9', 4, '0xb4531f', 'AD', 550, 'vp9'],
];

function makeMedia([name, length, color, label, tone, codec]) {
  const dir = `${root}media/${name}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const text = (value, size, y) => `drawtext=fontfile=${FONT}:text='${value}':fontcolor=white:fontsize=${size}:x=(w-tw)/2:y=${y}`;
  const video = codec === 'vp9'
    ? ['-c:v', 'libvpx-vp9', '-b:v', '150k', '-g', '50', '-keyint_min', '50']
    : ['-c:v', 'libx264', '-profile:v', 'main', '-level', '3.0', '-crf', '30', '-bf', '0', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0'];
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=640x360:r=25:d=${length}`,
    '-f', 'lavfi', '-i', `sine=frequency=${tone}:sample_rate=48000:duration=${length}`,
    '-vf', `${text(label, 64, 90)},${text('%{pts\\:hms}', 40, 200)},format=yuv420p`,
    ...video, '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'dash', '-dash_segment_type', 'mp4', '-seg_duration', '2', '-use_template', '1', '-use_timeline', '1',
    '-init_seg_name', '$RepresentationID$-init.mp4', '-media_seg_name', '$RepresentationID$-$Number$.m4s',
    'source.mpd',
  ], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
}

/** Segment lists as ffmpeg measured them, by source and track type. */
function readMedia() {
  const out = {};
  for (const [name] of MEDIA) {
    const mpd = parseMpd(readFileSync(`${root}media/${name}/source.mpd`, 'utf8'));
    out[name] = {};
    for (const track of mpd.periods[0].tracks) {
      const rep = track.reps[0];
      const segments = [];
      for (let i = 0; i < rep.segments.count; i++) segments.push({ number: i + 1, t: rep.segments.at(i).time, d: rep.segments.at(i).duration });
      out[name][track.type] = { rep: rep.id, timescale: rep.segments.timescale, codecs: rep.codecs, bandwidth: rep.bandwidth ?? 200000, rate: rep.rate, segments };
    }
  }
  return out;
}

const pt = (s) => `PT${s}S`;

/** One AdaptationSet covering media time [from, to) of a source. */
function track(media, source, type, { from, to, offset, numbered }) {
  const m = media[source][type];
  const list = m.segments.filter((s) => (s.t + s.d) / m.timescale > from + 0.03 && s.t / m.timescale < to - 0.03);
  const pto = offset === undefined ? Math.round(from * m.timescale) : offset === 'seconds' ? from : offset;
  const attrs = [
    `timescale="${m.timescale}"`,
    ...(pto === null ? [] : [`presentationTimeOffset="${pto}"`]),
    `startNumber="${list[0].number}"`,
    ...(numbered ? [`duration="${2 * m.timescale}"`] : []),
    `initialization="../media/${source}/$RepresentationID$-init.mp4"`,
    `media="../media/${source}/$RepresentationID$-$Number$.m4s"`,
  ].join(' ');
  const timeline = `>
        <SegmentTimeline>
${list.map((s) => `          <S t="${s.t}" d="${s.d}"/>`).join('\n')}
        </SegmentTimeline>
      </SegmentTemplate>`;
  const kind = type === 'video' ? 'width="640" height="360" frameRate="25"' : `audioSamplingRate="${m.rate}"`;
  return `    <AdaptationSet id="${type === 'video' ? 1 : 2}" contentType="${type}" mimeType="${type}/mp4"${type === 'audio' ? ' lang="en"' : ''} segmentAlignment="true" startWithSAP="1">
      <SegmentTemplate ${attrs}${numbered ? '/>' : timeline}
      <Representation id="${m.rep}" codecs="${m.codecs}" bandwidth="${m.bandwidth}" ${kind}/>
    </AdaptationSet>`;
}

function period(media, p) {
  const source = p.source ?? 'content';
  const types = p.types ?? ['video', 'audio'];
  const from = p.from ?? 0;
  const sets = types.map((type) => track(media, source, type, { from, to: p.to ?? from + p.duration, offset: p.offset, numbered: p.numbered }));
  return `  <Period id="${p.id}" start="${pt(p.start)}" duration="${pt(p.duration)}">
${[...(p.events ? [p.events] : []), ...sets].join('\n')}
  </Period>`;
}

function manifest(media, periods, live) {
  const total = Math.max(...periods.map((p) => p.start + p.duration));
  const type = live
    ? `type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z" publishTime="${live}" minimumUpdatePeriod="PT2S" timeShiftBufferDepth="PT10S"`
    : `type="static" mediaPresentationDuration="${pt(total)}"`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" ${type} minBufferTime="PT2S">
${periods.map((p) => period(media, p)).join('\n')}
</MPD>
`;
}

/** splice_insert, out of network, with a break duration. */
function spliceInsert(seconds) {
  const bits = [];
  const put = (value, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push(Math.floor(value / 2 ** i) % 2);
  };
  put(0xfc, 8); put(0, 1); put(0, 1); put(3, 2); put(37, 12); put(0, 8); put(0, 1); put(0, 6); put(0, 33); put(0, 8); put(0xfff, 12);
  put(20, 12); put(5, 8);
  put(1, 32); put(0, 1); put(0x7f, 7);
  put(1, 1); put(1, 1); put(1, 1); put(0, 1); put(0xf, 4);
  put(1, 1); put(0x3f, 6); put(10 * 90000, 33);
  put(1, 1); put(0x3f, 6); put(seconds * 90000, 33);
  put(1, 16); put(0, 8); put(0, 8);
  put(0, 16);
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const crc = crc32(Uint8Array.from(bytes));
  return Buffer.from([...bytes, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]);
}

const cueStream = (binary, { timescale = ' timescale="90000"', time = 0, seconds = 4 } = {}) => `    <EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin"${timescale}>
      <Event id="1" presentationTime="${time}" duration="${seconds * 90000}">
        <Signal xmlns="http://www.scte.org/schemas/35/2016"><Binary>${binary}</Binary></Signal>
      </Event>
    </EventStream>`;

/** 10 s of content, a 4 s ad, then the other 10 s of content. */
const base = (change = {}) => [
  { id: 'content-1', start: 0, duration: 10, ...change.before },
  { id: 'ad-1', source: 'ad', start: 10, duration: 4, ...change.ad },
  { id: 'content-2', start: 14, duration: 10, from: 10, ...change.after },
];

function pairs() {
  const good = spliceInsert(4).toString('base64');
  const damaged = Buffer.from(spliceInsert(4));
  damaged[20] ^= 0x10;
  const later = { id: 'content-2', start: 14, duration: 10, from: 10 };
  return {
    'missing-offset': { rule: 'offset-mismatch', what: 'Content that resumes after the ad has no presentationTimeOffset.', broken: base({ after: { offset: null } }) },
    'offset-in-seconds': { rule: 'offset-mismatch', what: 'presentationTimeOffset is written in seconds instead of timescale units.', broken: base({ after: { offset: 'seconds' } }) },
    'content-ends-early': { rule: 'media-ends-early', what: 'The last content segment before the ad is missing.', broken: base({ before: { to: 8 } }) },
    'period-gap': { rule: 'period-gap', what: 'Content returns 2 seconds after the ad ends.', broken: base({ after: { start: 16 } }) },
    'extra-segment': { rule: 'segments-outside-period', what: 'The content before the ad lists one segment too many.', broken: base({ before: { to: 12 } }) },
    'silent-ad': { rule: 'missing-audio-or-video', what: 'The ad has no audio track.', broken: base({ ad: { types: ['video'] } }) },
    'codec-change': { rule: 'codec-change', what: 'The ad is VP9 and the content is H.264.', broken: base({ ad: { source: 'ad-vp9' } }) },
    'number-without-offset': { rule: 'segment-time-mismatch', what: 'Resumed content starts at segment 6 with no presentationTimeOffset, using $Number$ and @duration.', correct: base({ after: { numbered: true } }), broken: base({ after: { numbered: true, offset: null } }) },
    'damaged-cue': { rule: 'scte35-unreadable', what: 'One bit of the SCTE-35 cue was changed.', correct: base({ ad: { events: cueStream(good) } }), broken: base({ ad: { events: cueStream(damaged.toString('base64')) } }) },
    'cue-without-timescale': { rule: 'event-outside-period', what: 'The cue is 1 second into the ad, but its EventStream has no timescale.', correct: base({ ad: { events: cueStream(good, { time: 90000 }) } }), broken: base({ ad: { events: cueStream(good, { time: 90000, timescale: '' }) } }) },
    'cue-length': { rule: 'break-length-mismatch', what: 'The cue announces a 30 second break, but content returns after 4.', correct: base({ ad: { events: cueStream(good) } }), broken: base({ ad: { events: cueStream(spliceInsert(30).toString('base64'), { seconds: 30 }) } }) },
    'reused-period-id': {
      rule: 'update-moved-period',
      what: 'A live update gives a second ad break the id of the first one. Two manifests to compare, not to play.',
      older: base(),
      live: ['2026-01-01T00:00:26Z', '2026-01-01T00:00:28Z'],
      correct: [later, { id: 'ad-2', source: 'ad', start: 24, duration: 4 }],
      broken: [later, { id: 'ad-1', source: 'ad', start: 24, duration: 4 }],
    },
  };
}

if (!process.argv.includes('--manifests-only') || !existsSync(`${root}media/content/source.mpd`)) MEDIA.forEach(makeMedia);
const media = readMedia();
const index = [];
for (const [name, p] of Object.entries(pairs())) {
  mkdirSync(`${root}${name}`, { recursive: true });
  const write = (file, periods, live) => writeFileSync(`${root}${name}/${file}.mpd`, manifest(media, periods, live));
  if (p.older) write('older', p.older, p.live[0]);
  write('correct', p.correct ?? base(), p.live?.[1]);
  write('broken', p.broken, p.live?.[1]);
  index.push({ name, rule: p.rule, what: p.what, ...(p.older ? { compareWith: 'older.mpd' } : {}) });
}
writeFileSync(`${root}index.json`, `${JSON.stringify(index, null, 2)}\n`);
console.log(`${index.length} pairs`);
