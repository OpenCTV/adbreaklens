import { readFileSync } from 'node:fs';
import { check } from '../src/index.js';
import { crc32 } from '../src/scte35.js';

export const stream = (path) => new URL(`../streams/${path}`, import.meta.url);
export const text = (path) => readFileSync(stream(path), 'utf8');

const template = ({ pto, start = 1, t = 0, d = 2, n = 5, media = 'content', timeline = true }) => `<SegmentTemplate timescale="1" startNumber="${start}"${pto === undefined ? '' : ` presentationTimeOffset="${pto}"`}${timeline ? '' : ` duration="${d}"`} initialization="${media}/init.mp4" media="${media}/$Number$.m4s">${timeline ? `<SegmentTimeline><S${t === null ? '' : ` t="${t}"`} d="${d}" r="${n - 1}"/></SegmentTimeline>` : ''}</SegmentTemplate>`;

export function set(type, options = {}) {
  const { codecs = { video: 'avc1.64001f', audio: 'mp4a.40.2', text: 'stpp' }[type], extra = '', rep = '' } = options;
  return `<AdaptationSet contentType="${type}"${options.id ? ` id="${options.id}"` : ''}>${extra}${template({ ...options, ...(type === 'video' ? {} : { media: `${options.media ?? 'content'}-${type}` }) })}<Representation id="${type}" bandwidth="1" codecs="${codecs}" ${rep}/></AdaptationSet>`;
}

export const period = (id, start, duration, ...body) => `<Period${id === null ? '' : ` id="${id}"`}${start === null ? '' : ` start="PT${start}S"`}${duration === null ? '' : ` duration="PT${duration}S"`}>${body.join('')}</Period>`;
export const vod = (...periods) => {
  const [, start, length] = / start="PT([\d.]+)S" duration="PT([\d.]+)S"/.exec(periods.at(-1)) ?? [0, 24, 0];
  return `<MPD type="static" mediaPresentationDuration="PT${Number(start) + Number(length)}S">${periods.join('')}</MPD>`;
};
export const live = (at, ...periods) => `<MPD type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" publishTime="${new Date(at * 1000).toISOString()}" timeShiftBufferDepth="PT60S" minimumUpdatePeriod="PT2S"><UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="1970-01-01T00:00:00Z"/>${periods.join('')}</MPD>`;

export const before = (...more) => period('c1', 0, 10, set('video'), ...more);
export const ad = (options = {}, ...more) => period('ad', 10, 4, set('video', { media: 'ad', n: 2, ...options }), ...more);
export const after = (options = {}, ...more) => period('c2', 14, 10, set('video', { pto: 10, t: 10, start: 6, ...options }), ...more);

export const rulesOf = (report, ...levels) => report.findings.filter((f) => !levels.length || levels.includes(f.level)).map((f) => f.rule);
export const run = async (mpd, more) => check({ text: mpd, now: 0, ...more });
/** The same manifest, published a second sooner than live() says. */
export const sooner = (mpd) => mpd.replace(/publishTime="([^"]*)"/, (_, at) => `publishTime="${new Date(Date.parse(at) - 1000).toISOString()}"`);
export const rules = async (mpd, more) => rulesOf(await run(mpd, more));

const u32 = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 0xff);
function section(command, payload, descriptors = []) {
  const body = [0, 0, 0, 0, 0, 0, 0, 0xff, 0xf0, payload.length, command, ...payload, 0, descriptors.length, ...descriptors];
  const bytes = [0xfc, 0x30, body.length + 4, ...body];
  return Buffer.from([...bytes, ...u32(crc32(bytes))]).toString('base64');
}
export const spliceInsert = (id, out) => section(5, [...u32(id), 0x7f, out ? 0xdf : 0x5f, 0, 1, 0, 0]);
export const segmentation = (id, type, seconds) => {
  const length = seconds === undefined ? [] : [0, ...u32(seconds * 90000)];
  return section(6, [0x7f], [2, 15 + length.length, 0x43, 0x55, 0x45, 0x49, ...u32(id), 0x7f, length.length ? 0xff : 0xbf, ...length, 0, 0, type, 0, 0]);
};
/** An MP4 box with nothing in it. */
export const emptyBox = new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]);
export const cue = (binary, attrs = '') => `<EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin" timescale="1"><Event presentationTime="0" ${attrs}><Signal><Binary>${binary}</Binary></Signal></Event></EventStream>`;
