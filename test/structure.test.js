import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check, RULES } from '../src/index.js';
import { before, ad, after, vod, live, period, set, run, cue, segmentation, spliceInsert, sooner } from './helpers.js';

const levels = async (mpd, more) => [...new Set((await run(mpd, more)).findings.map((f) => `${f.level} ${f.rule}`))];
const clean = vod(before(), ad(), after());
const REP = (id, codecs = 'avc1.64001f') => `<Representation id="${id}" bandwidth="1" codecs="${codecs}"/>`;
const TIMES = '<SegmentTimeline><S t="0" d="2" r="1"/></SegmentTimeline>';
const adWith = (body, attrs = '') => vod(before(), period('ad', 10, 4, `<AdaptationSet contentType="video" ${attrs}>${body}</AdaptationSet>`), after());

test('a Period or track without media', async () => {
  assert.deepEqual(await levels(clean), []);
  assert.deepEqual(await levels(vod(before(), period('ad', 10, 4), after())), ['broken empty-period']);
  assert.deepEqual(await levels(adWith('')), ['broken empty-period']);
  assert.deepEqual(await levels(live(16, before(), period('next', 10, null)), { now: 16 }), [], 'announced, and not filled yet');
  assert.deepEqual(await levels(vod(before(), '<Period id="ad" start="PT10S" duration="PT4S" xlink:href="https://ads.example/pod"/>', after())), ['note remote-period']);
});

test('media without an address', async () => {
  const none = ['broken no-segment-address'];
  assert.deepEqual(await levels(adWith(REP('v'))), none);
  assert.deepEqual(await levels(adWith(`<BaseURL>https://ads.example/1/</BaseURL>${REP('v')}`)), none, 'a folder is not a file');
  assert.deepEqual(await levels(adWith(`<SegmentTemplate timescale="1" initialization="i">${TIMES}</SegmentTemplate>${REP('v')}`)), none);
  assert.deepEqual(await levels(adWith(`<SegmentTemplate timescale="1" initialization="$RepresentationID$/i" media="$RepresentationID$/$Number$">${TIMES}</SegmentTemplate>${REP('v').replace('id="v"', '')}`)), none);
  for (const file of ['<BaseURL>ad.mp4</BaseURL>', '<BaseURL>https://ads.example/get?id=1</BaseURL>']) {
    assert.deepEqual(await levels(adWith(file + REP('v'))), [], file);
  }
});

test('segments without times', async () => {
  const none = ['broken no-segment-times'];
  const template = (inside, media = 'ad/$Number$') => adWith(`<SegmentTemplate timescale="1" initialization="i" media="${media}">${inside}</SegmentTemplate>${REP('v')}`);
  assert.deepEqual(await levels(template('')), none);
  assert.deepEqual(await levels(template('', 'ad/all.mp4')), [], 'a single segment needs no times');
  assert.ok((await levels(template('<SegmentTimeline><S t="0" d="2"/><S r="1"/></SegmentTimeline>'))).includes(none[0]));
  assert.deepEqual((await levels(template('<SegmentTimeline><S t="0" d="4" p="2"/><S p="1"/></SegmentTimeline>'))).filter((f) => f === none[0]), [], 'patterns give the length elsewhere');
  const list = (n) => adWith(`<SegmentList timescale="1"><Initialization sourceURL="i"/>${'<SegmentURL media="a"/>'.repeat(n)}</SegmentList>${REP('v')}`);
  assert.ok((await levels(list(2))).includes(none[0]));
  assert.ok(!(await levels(list(1))).includes(none[0]));
});

test('renditions of one track with different addressing, and tracks with one address', async () => {
  const timed = `<SegmentTemplate timescale="1" initialization="i" media="$RepresentationID$/$Number$">${TIMES}</SegmentTemplate>`;
  const own = (id, inside) => REP(id).replace('/>', `>${inside}</Representation>`);
  assert.deepEqual(await levels(adWith(own('a', timed) + own('b', timed))), []);
  assert.deepEqual(await levels(adWith(own('a', timed) + own('b', '<BaseURL>b.mp4</BaseURL>'))), ['risky mixed-addressing']);
  const same = (type, codecs) => `<AdaptationSet contentType="${type}">${timed}${REP('1', codecs)}</AdaptationSet>`;
  assert.ok((await levels(vod(before(), period('ad', 10, 4, same('video'), same('audio', 'mp4a.40.2')), after()))).includes('broken renditions-share-address'));
});

test('an ad on http in an https stream', async () => {
  const at = (scheme) => ad({ media: `${scheme}://ads.example/ad` });
  const url = 'https://cdn.example/stream.mpd';
  assert.deepEqual(await levels(vod(before(), at('http'), after()), { url }), ['risky insecure-media']);
  assert.deepEqual(await levels(vod(before(), at('https'), after()), { url }), []);
  assert.deepEqual(await levels(vod(before(), at('http'), after()), { url: 'http://cdn.example/stream.mpd' }), []);
  assert.deepEqual(await levels(vod(before(), at('http'), after())), [], 'the address of the manifest is not known');
});

test('one subtitle file on both sides of a break', async () => {
  const text = (file) => `<AdaptationSet contentType="text" mimeType="application/ttml+xml"><Representation id="t" bandwidth="1"><BaseURL>${file}</BaseURL></Representation></AdaptationSet>`;
  const both = (a, b) => vod(before(text(a)), ad({}, text('ad.ttml')), after({}, text(b)));
  assert.deepEqual(await levels(both('all.ttml', 'all.ttml')), ['risky text-file-repeated']);
  assert.deepEqual(await levels(both('1.ttml', '2.ttml')), []);
});

test('encryption that some devices cannot follow', async () => {
  const uuid = { widevine: 'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', playready: '9a04f079-9840-4286-ab92-e65be0885f95' };
  const lock = ({ scheme = 'cenc', kid = '11111111-1111-1111-1111-111111111111', systems = ['widevine', 'playready'] } = {}) => ({
    extra: `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="${scheme}"${kid ? ` cenc:default_KID="${kid}"` : ''}/>${systems.map((s) => `<ContentProtection schemeIdUri="urn:uuid:${uuid[s]}"/>`).join('')}`,
  });
  const stream = (options) => vod(period('c1', 0, 10, set('video', lock())), ad(lock(options)), after(lock()));
  assert.deepEqual(await levels(stream()), []);
  assert.deepEqual(await levels(stream({ kid: '' })), ['risky key-id-missing']);
  assert.deepEqual(await levels(stream({ systems: ['playready'] })), ['risky drm-system-change']);
  assert.deepEqual(await levels(stream({ scheme: 'cbcs' })), ['risky encryption-scheme-change']);
  assert.deepEqual(await levels(vod(period('c1', 0, 10, set('video', lock({ kid: '' }))))), ['note key-id-missing'], 'left out everywhere');
  assert.match((await run(stream({ systems: ['playready'] }))).findings[0].message, /only has Widevine/);
});

test('a track that does not name its codec, and audio inside the video', async () => {
  assert.deepEqual(await levels(vod(before(), ad().replace(/ codecs="[^"]*"/, ''), after())), ['risky codecs-missing']);
  const mixed = vod(before(set('audio')), ad({ codecs: 'avc1.64001f,mp4a.40.2' }), after({}, set('audio', { pto: 10, t: 10, start: 6 })));
  const { findings } = await run(mixed);
  assert.deepEqual(findings.map((f) => f.rule), ['missing-audio-or-video']);
  assert.match(findings[0].message, /audio in the same files as its video/);
});

test('live: a Period that nobody can place', async () => {
  const first = await run(live(16, period('c1', null, null, set('video', { n: 5 }))), { now: 16 });
  assert.deepEqual(first.findings.map((f) => `${f.level} ${f.rule}`), ['risky period-start-unknown']);
  assert.match(first.findings[0].message, /Some players take that as 0/);
  const open = period('c1', 0, null, set('video', { n: 5 }));
  assert.deepEqual(await levels(live(16, open, period('ad', null, 4, set('video', { media: 'ad', n: 2 }))), { now: 16 }), ['risky period-start-unknown']);
  assert.ok((await levels(live(16, open, period('ad', null, 4, set('video', { media: 'ad', n: 2 })), after()), { now: 16 })).includes('broken period-start-unknown'));
});

test('an end cue in an event without a length', async () => {
  const stream = (attrs) => vod(before(), ad({}, cue(segmentation(7, 0x34, 4))), after({}, cue(segmentation(7, 0x35), attrs)));
  assert.deepEqual(await levels(stream('')), ['note end-event-duration']);
  assert.deepEqual(await levels(stream('duration="0"')), []);
  assert.deepEqual(await levels(vod(before(), ad({}, cue(spliceInsert(7, true), 'duration="4"')), after({}, cue(spliceInsert(7, false))))), ['note end-event-duration']);
});

test('updates: the same file, a repeated publishTime and removed Periods', async () => {
  const c1 = (from) => period('c1', 0, 40, set('video', { n: 20 - from / 2, t: from, start: 1 + from / 2 }));
  const next = (n) => period('c2', 40, null, set('video', { media: 'next', n }));
  const compare = (older, newer) => levels(newer, { older, now: 100 });
  const older = live(80, c1(20), next(20));
  assert.deepEqual(await compare(older, older), ['note update-unchanged']);
  assert.deepEqual(await compare(older, live(82, c1(22), next(21))), []);
  assert.deepEqual(await compare(older, live(80, c1(22), next(21))), ['note update-same-publish-time']);
  assert.deepEqual(await compare(older, live(82, next(21))), ['risky update-removed-period']);
  assert.deepEqual(await compare(older, live(100, next(30))), [], 'out of the window');
  assert.deepEqual(await compare(sooner(older), older), ['note update-same-publish-time'].slice(1));
});

test('a live stream that ended is compared with its on-demand version', async () => {
  const older = live(20, period('c1', 100, null, set('video', { n: 5 })));
  const ended = (start) => vod(period('c1', start, 10, set('video', { n: 5 })));
  assert.deepEqual((await run(ended(0), { older })).findings.map((f) => f.rule), ['update-moved-period']);
  const other = await check({ text: ended(0).replace('<MPD', '<MPD availabilityStartTime="2026-01-01T00:00:00Z"'), older });
  assert.deepEqual(other.findings, []);
});

test('CHECKS.md names every check, and no other', () => {
  const named = readFileSync(new URL('../CHECKS.md', import.meta.url), 'utf8').matchAll(/`([a-z0-9]+(?:-[a-z0-9]+)+)`/g);
  assert.deepEqual([...new Set([...named].map((m) => m[1]))].sort(), Object.keys(RULES).sort());
});

test('structure: long texts are read once, and unknown times are left out', async () => {
  const reps = (n) => Array.from({ length: n }, (_, i) => `<Representation id="${i}"/>`).join('');
  const base = `<MPD type="static" mediaPresentationDuration="PT9S"><Period id="a"><BaseURL>${'/?'.repeat(2000)}\nx/</BaseURL><AdaptationSet contentType="video">${reps(5000)}</AdaptationSet></Period></MPD>`;
  const codecs = `<MPD type="static" mediaPresentationDuration="PT9S"><Period id="a" duration="PT8S"><SegmentTemplate media="$RepresentationID$$Number$" duration="1"/><AdaptationSet contentType="video" codecs="${','.repeat(500000)}">${reps(12000)}</AdaptationSet></Period><Period id="b" duration="PT1S"><AdaptationSet contentType="audio"><Representation id="1"/></AdaptationSet></Period></MPD>`;
  for (const mpd of [base, codecs]) {
    const start = performance.now();
    await run(mpd);
    assert.ok(performance.now() - start < 5000);
  }
  const { findings } = await run(live(16, period('c1', 0, null, set('video')), period('ad', null, 4)), { now: 16 });
  assert.ok(findings.some((f) => f.rule === 'empty-period'));
  assert.ok(!findings.some((f) => /NaN|undefined/.test(f.message)));
  const back = await run(live(14, period('c1', 0, null)), { older: live(16, period('c1', 0, null, set('video', { n: 8 }))) });
  assert.match(back.findings.find((f) => f.rule === 'update-went-back').message, /all of the media is gone/);
});
