import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/index.js';
import { rulesOf } from './helpers.js';

const DISC = '#EXT-X-DISCONTINUITY';
const time = (s) => new Date(Date.UTC(2026, 0, 1) + s * 1000).toISOString();
const at = (s) => `#EXT-X-PROGRAM-DATE-TIME:${time(s)}`;
const seg = (name, start, length = 6) => [at(start), `#EXTINF:${length},`, name];
const live = (sequence, ...lines) => ['#EXTM3U', '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${sequence}`, ...lines.flat()].join('\n');
const run = async (text, older) => rulesOf(await check({ text, older }));
const swap = (text, from, to) => {
  assert.ok(text.includes(from), from);
  return text.replace(from, to);
};

// Content 100 to 101, two ads of two segments, then content again.
const numbered = (d) => `#EXT-X-DISCONTINUITY-SEQUENCE:${d}`;
const PARTS = [
  seg('p/100.ts', 0), seg('p/101.ts', 6),
  [DISC, seg('https://ads.test/a/1.ts', 12)].flat(), seg('https://ads.test/a/2.ts', 18),
  [DISC, seg('https://ads.test/b/1.ts', 24)].flat(), seg('https://ads.test/b/2.ts', 30),
  [DISC, seg('p/106.ts', 36)].flat(), seg('p/107.ts', 42), seg('p/108.ts', 48),
];
const windowOf = (from, to, d) => live(100 + from, numbered(d), ...PARTS.slice(from, to));
const FIRST = windowOf(0, 7, 3);
const LATER = windowOf(3, 9, 4);

test('a correct live break, and its next versions, are clean', async () => {
  assert.deepEqual(await run(FIRST), []);
  assert.deepEqual(await run(LATER, FIRST), []);
  assert.deepEqual(await run(windowOf(2, 9, 3), FIRST), []);
  assert.deepEqual(await run(FIRST, FIRST), []);
  // Every address carries a new token, or comes from another server.
  assert.deepEqual(await run(LATER.replaceAll('.ts', '.ts?t=2'), FIRST), []);
  assert.deepEqual(await run(LATER.replaceAll('https://ads.test', 'https://other.test').replaceAll('p/', 'q/'), FIRST), []);
});

test('sequence tags', async () => {
  assert.deepEqual(await run(swap(FIRST, `${numbered(3)}\n`, '')), ['discontinuity-sequence-missing']);
  assert.deepEqual(await run(swap(FIRST, numbered(3), numbered('NaN'))), ['sequence-tag']);
  assert.deepEqual(await run(swap(swap(FIRST, `${numbered(3)}\n`, ''), 'p/100.ts', `p/100.ts\n${numbered(3)}`)), ['sequence-tag']);
  assert.deepEqual(await run(swap(FIRST, 'SEQUENCE:100', 'SEQUENCE:-1')), ['sequence-tag']);
  // A complete playlist removes nothing.
  assert.deepEqual(await run(`${swap(FIRST, `${numbered(3)}\n`, '')}\n#EXT-X-ENDLIST`), []);
});

test('a missing discontinuity', async () => {
  assert.deepEqual(await run(swap(FIRST, 'https://ads.test/b/1.ts', 'https://ads.test/a/1.ts')), []);
  assert.deepEqual(await run(swap(FIRST, 'https://ads.test/a/2.ts', 'https://ads.test/a/1.ts')), ['discontinuity-missing']);
  // The same empty subtitle file is allowed, and so are parts of one file.
  assert.deepEqual(await run(FIRST.replaceAll(/^.*\.ts$/gm, 'empty.vtt')), []);
  let n = 0;
  assert.deepEqual(await run(FIRST.replaceAll(/^.*\.ts$/gm, () => `#EXT-X-BYTERANGE:100@${100 * n++}\nall.ts`)), []);
  n = 0;
  assert.deepEqual(await run(FIRST.replaceAll(/^.*\.ts$/gm, () => `#EXT-X-BYTERANGE:100${n++ ? '' : '@0'}\nall.ts`)), []);

  const map = (name) => `#EXT-X-MAP:URI="${name}.mp4"`;
  const parts = FIRST.replaceAll('.ts', '.m4s');
  assert.deepEqual(await run(swap(swap(parts, numbered(3), `${numbered(3)}\n${map('p')}`), `${DISC}\n${at(12)}`, `${map('a')}\n${at(12)}`)), ['return-without-map', 'discontinuity-missing']);
});

test('content that returns without its key or init section', async () => {
  for (const [rule, own, ad] of [['return-without-key', '#EXT-X-KEY:METHOD=AES-128,URI="k"', '#EXT-X-KEY:METHOD=NONE'], ['return-without-map', '#EXT-X-MAP:URI="p.mp4"', '#EXT-X-MAP:URI="ad.mp4"']]) {
    const base = swap(swap(rule === 'return-without-key' ? FIRST : FIRST.replaceAll('.ts', '.m4s'), numbered(3), `${numbered(3)}\n${own}`), `${DISC}\n${at(12)}`, `${DISC}\n${ad}\n${at(12)}`);
    assert.deepEqual(await run(base), [rule]);
    assert.deepEqual(await run(swap(base, `${DISC}\n${at(36)}`, `${DISC}\n${own}\n${at(36)}`)), []);
  }
  // A key that changes during the content is a rotation.
  const rotated = swap(FIRST, at(6), `#EXT-X-KEY:METHOD=AES-128,URI="k2"\n${at(6)}`);
  assert.deepEqual(await run(rotated), []);
});

test('an MP4 init section over MPEG-TS ads', async () => {
  const mixed = swap(FIRST, numbered(3), `${numbered(3)}\n#EXT-X-MAP:URI="p.mp4"`).replaceAll(/p\/(\d+)\.ts/g, 'p/$1.m4s');
  assert.deepEqual(await run(mixed), ['map-on-other-format']);
  // Some servers name MP4 segments .ts.
  assert.deepEqual(await run(mixed.replaceAll('.m4s', '.ts')), []);
});

test('dates, segment lengths and the length of the window', async () => {
  const back = swap(FIRST, at(36), at(-300));
  assert.deepEqual((await check({ text: back })).findings.map((f) => [f.rule, f.level]), [['clock-runs-back', 'broken']]);
  assert.deepEqual((await check({ text: swap(FIRST, at(36), at(34)) })).findings.map((f) => [f.rule, f.level]), [['clock-runs-back', 'risky']]);
  assert.deepEqual(await run(swap(FIRST, at(36), at(35.5))), []);

  assert.deepEqual(await run(swap(FIRST, `${at(36)}\n#EXTINF:6,`, `${at(36)}\n#EXTINF:6.4,`)), []);
  assert.deepEqual(await run(swap(FIRST, `${at(36)}\n#EXTINF:6,`, `${at(36)}\n#EXTINF:10,`)), ['segment-over-target']);

  assert.deepEqual(await run(live(5, seg('a.ts', 0), seg('b.ts', 6))), ['live-window-short']);
  assert.deepEqual(await run(live(5, seg('a.ts', 0, 2), seg('b.ts', 2, 2), seg('c.ts', 4, 2))), ['live-window-short']);
  assert.deepEqual(await run(live(5, seg('a.ts', 0), seg('b.ts', 6), seg('c.ts', 12))), []);
  // The stream has only just started, or is over.
  assert.deepEqual(await run(live(0, seg('a.ts', 0))), []);
  assert.deepEqual(await run(`${live(5, seg('a.ts', 0))}\n#EXT-X-ENDLIST`), []);
});

test('updates that break the numbering', async () => {
  assert.deepEqual(await run(swap(LATER, 'SEQUENCE:103', 'SEQUENCE:12'), FIRST), ['update-media-sequence']);
  assert.deepEqual(await run(swap(LATER, 'SEQUENCE:103', 'SEQUENCE:102'), FIRST), ['update-media-sequence']);
  const without = (text, n) => swap(text, `#EXT-X-MEDIA-SEQUENCE:${n}\n`, '');
  assert.deepEqual(await run(without(LATER, 103), without(FIRST, 100)), ['update-media-sequence']);

  assert.deepEqual(await run(swap(LATER, numbered(4), numbered(3)), FIRST), ['update-discontinuity-sequence']);
  assert.deepEqual(await run(windowOf(1, 8, 4), FIRST), ['update-discontinuity-sequence']);
  assert.deepEqual(await run(swap(LATER, `${DISC}\n${at(24)}`, at(24)), FIRST), ['update-discontinuity-sequence']);
});

test('updates that change what is published', async () => {
  assert.deepEqual(await run(swap(LATER, 'https://ads.test/b/2.ts', 'https://ads.test/z/2.ts'), FIRST), ['update-changed-segment']);
  assert.deepEqual(await run(swap(LATER, `${at(30)}\n#EXTINF:6,`, `${at(30)}\n#EXTINF:5,`), FIRST), ['update-changed-segment']);
  const shifted = LATER.replaceAll(/^#EXT-X-PROGRAM-DATE-TIME:(.*)$/gm, (_, d) => `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.parse(d) + 36e3).toISOString()}`);
  assert.deepEqual(await run(shifted, FIRST), ['update-changed-clock']);
  assert.deepEqual(await run(swap(LATER, 'TARGETDURATION:6', 'TARGETDURATION:10'), FIRST), ['update-changed-target']);
  const event = (text) => swap(text, '#EXTM3U', '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT');
  assert.deepEqual(await run(event(LATER), event(FIRST)), ['update-event-removed']);
  assert.deepEqual(await run(event(windowOf(0, 9, 3)), event(FIRST)), []);
});

const range = (start, more, id = 'a') => `#EXT-X-DATERANGE:ID="${id}",START-DATE="${time(start)}"${more ? `,${more}` : ''}`;
const withRange = (text, tag, before = numbered(3)) => swap(text, before, `${before}\n${tag}`);
const OUT = 'SCTE35-OUT=0xFC302500000000000000FFF0140500000BB97FEFFE26B86A20FE002932E0000101010000CADDCED2';

test('a break that has partly left the window keeps its length', async () => {
  const both = (text, length) => swap(withRange(text, range(12, OUT), numbered(4)), at(36), `${range(12, `DURATION=${length},SCTE35-IN=0xFC302000000000000000FFF00F0500000BB97F4FFE00000000000101010000`)}\n${at(36)}`);
  assert.ok(!(await run(both(LATER, 24))).includes('daterange-break-length'));
  assert.ok((await run(both(LATER, 60))).includes('daterange-break-length'));
});

test('a range that disappears', async () => {
  const older = withRange(FIRST, range(12, 'DURATION=24'));
  assert.deepEqual(await run(LATER, older), ['update-removed-daterange']);
  assert.deepEqual(await run(LATER, withRange(FIRST, range(6, 'DURATION=12'))), []);
  // An announcement for later may be taken back.
  assert.deepEqual(await run(LATER, withRange(FIRST, range(900, 'DURATION=24'))), []);
});

test('names, places and values that players ignore', async () => {
  const asset = 'DURATION=24,X-ASSET-URI="https://ads.test/m.m3u8"';
  const cls = 'CLASS="com.apple.hls.interstitial"';
  const one = (more, start = 12) => run(withRange(FIRST, range(start, more)));
  assert.deepEqual(await one(`${cls},${asset}`), []);
  assert.deepEqual(await one(`CLASS="com.apple.hls.interstitials",${asset}`), ['interstitial-class']);
  assert.deepEqual(await one(asset), ['interstitial-class']);
  assert.deepEqual(await one(`${cls},X-CUE="ONCE",${asset}`), ['daterange-attribute-name']);
  assert.deepEqual(await one(`${cls},CUE="once",${asset}`), ['daterange-attribute-name']);
  assert.deepEqual(await one(`${cls},X-COM-EXAMPLE="1",CUE="PRE,ONCE",${asset}`), []);
  assert.deepEqual(await one(`${cls},X-RESUME-OFFSET=0,${asset}`), ['interstitial-live-offset']);
  assert.deepEqual(await one('END-ON-NEXT=YES'), ['daterange-end-on-next']);

  const ended = (more, start) => run(`${withRange(FIRST, range(start, more))}\n#EXT-X-ENDLIST`);
  assert.deepEqual(await ended(`${cls},${asset}`, 9000), ['daterange-away-from-media']);
  assert.deepEqual(await ended(`${cls},CUE="POST",${asset}`, 9000), []);
  // Live: a break may be announced early.
  assert.deepEqual(await one(`${cls},${asset}`, 9000), []);
});

test('breaks that start in the wrong place', async () => {
  assert.deepEqual(await run(withRange(FIRST, range(12, `PLANNED-DURATION=30,${OUT}`))), []);
  assert.deepEqual(await run(withRange(FIRST, range(14.5, `PLANNED-DURATION=30,${OUT}`))), ['break-inside-segment']);
  const next = (start) => swap(FIRST, `${DISC}\n${at(12)}`, `${DISC}\n#EXT-X-CUE-OUT:30\n${range(start, `PLANNED-DURATION=30,${OUT}`)}\n${at(12)}`);
  assert.deepEqual(await run(next(12)), []);
  assert.deepEqual(await run(next(12 - 8 * 3600)), ['daterange-away-from-media']);
});

test('cues and older tags that cannot be used', async () => {
  const before = (line) => swap(FIRST, `${DISC}\n${at(12)}`, `${DISC}\n${line}\n${at(12)}`);
  assert.deepEqual(await run(before('#EXT-X-CUE-OUT:PT30S')), ['cue-out-duration-format']);
  assert.deepEqual(await run(before('#EXT-X-CUE-OUT:DURATION=PT30S')), ['cue-out-duration-format']);
  assert.deepEqual(await run(before('#EXT-OATCLS-SCTE35:BASE64=FC30')), ['cue-tag-unreadable']);
  assert.deepEqual(await run(before('#EXT-OATCLS-SCTE35:/DAlAAAAAAAAAP/wFAUAAA+if+/+INAJ0P4AKTLgAAAAAAAA9UTkTA==')), []);
  assert.deepEqual(await run(withRange(FIRST, range(12, 'SCTE35-OUT=0xFC301600000000000000FFF0050500000BB9FF00006DE7E242'))), ['cue-cancelled']);
  assert.deepEqual(await run('#EXTM3U\n#EXT-X-CUE-OUT:30\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8\n'), ['cue-tag-in-multivariant']);
});

test('end tags, target duration and byte ranges', async () => {
  const early = (text) => swap(text, `${DISC}\n${at(36)}`, `#EXT-X-ENDLIST\n${DISC}\n${at(36)}`);
  assert.deepEqual(await run(early(FIRST)), ['end-before-the-end']);
  assert.deepEqual(await run(early(LATER), early(FIRST)), ['update-after-end', 'end-before-the-end']);
  assert.deepEqual(await run(LATER, swap(FIRST, '#EXTM3U', '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD')), ['update-after-end']);
  assert.deepEqual(await run(`${LATER}\n#EXT-X-ENDLIST`, FIRST), []);
  assert.deepEqual(await run(`${FIRST}\n#EXT-X-ENDLIST`, `${FIRST}\n#EXT-X-ENDLIST`), []);

  for (const bad of ['TARGETDURATION:6.006', 'TARGETDURATION:0', 'TARGETDURATION:']) assert.deepEqual(await run(swap(FIRST, 'TARGETDURATION:6', bad)), ['target-duration-format']);
  assert.deepEqual(await run(swap(FIRST, '#EXT-X-TARGETDURATION:6\n', '')), ['target-duration-format']);

  assert.deepEqual(await run(swap(FIRST, 'https://ads.test/a/1.ts', '#EXT-X-BYTERANGE:100\nhttps://ads.test/a/1.ts')), ['byterange-without-offset']);
});

test('a key or init section that is lost at a refresh', async () => {
  const under = (text, tag, d) => swap(text.replaceAll('.ts', '.m4s'), numbered(d), `${numbered(d)}\n#EXT-X-MAP:URI="p.mp4"${tag}`);
  const key = '\n#EXT-X-KEY:METHOD=AES-128,URI="k"';
  assert.deepEqual(await run(under(LATER, key, 4), under(FIRST, key, 3)), []);
  assert.deepEqual(await run(under(LATER, '', 4), under(FIRST, key, 3)), ['update-lost-key-or-map']);
  assert.deepEqual(await run(LATER.replaceAll('.ts', '.m4s'), under(FIRST, '', 3)), ['map-missing', 'update-lost-key-or-map']);
});

test('older break tags: places, lengths and updates', async () => {
  const OATCLS = '#EXT-OATCLS-SCTE35:/DAlAAAAAAAAAP/wFAUAAA+if+/+INAJ0P4AKTLgAAAAAAAA9UTkTA==';
  const put = (text, second, ...lines) => swap(text, at(second), `${lines.join('\n')}\n${at(second)}`);
  const both = (length) => put(FIRST, 12, `#EXT-X-CUE-OUT:${length}`, OATCLS);
  assert.deepEqual(await run(both(30)), []);
  assert.deepEqual(await run(both(60)), ['cue-out-other-length']);
  assert.deepEqual(await run(put(FIRST, 12, '#EXT-X-CUE-OUT:4', '#EXT-X-CUE-IN')), ['cue-out-empty']);

  const ranged = (start) => withRange(put(FIRST, 12, '#EXT-X-CUE-OUT:24'), range(start, `PLANNED-DURATION=30,${OUT}`));
  assert.deepEqual(await run(ranged(12)), []);
  assert.deepEqual(await run(ranged(18)), ['cue-out-position']);
  // Another break, much later.
  assert.deepEqual(await run(ranged(36)), []);

  assert.deepEqual(await run(put(LATER, 24, '#EXT-X-CUE-OUT:12'), FIRST), ['update-changed-cue-tag']);
  assert.deepEqual(await run(put(LATER, 48, '#EXT-X-CUE-OUT:12'), FIRST), []);
  const cont = (text, elapsed) => put(text, 24, `#EXT-X-CUE-OUT-CONT:${elapsed}/30`);
  assert.deepEqual(await run(cont(LATER, 12), cont(FIRST, 12)), []);
  assert.deepEqual(await run(cont(LATER, 0), cont(FIRST, 12)), ['update-changed-cue-tag']);
});

test('ranges that players cannot read or join', async () => {
  const one = (tag) => run(withRange(FIRST, tag));
  for (const bad of ['START-DATE="1767225612"', 'START-DATE=2026-01-01T00:00:12Z', 'START-DATE="soon"']) assert.deepEqual(await one(`#EXT-X-DATERANGE:ID="a",${bad}`), ['daterange-date-format']);
  assert.deepEqual(await one('#EXT-X-DATERANGE:ID="a",START-DATE="20260101T000012Z"'), []);
  assert.deepEqual(await one(range(12, 'END-ON-NEXT=NO,CLASS="x"')), ['daterange-end-on-next']);
  assert.deepEqual(await one(range(12, 'X-COM-EXAMPLE-AD-ID=XYZ')), ['daterange-value-format']);
  assert.deepEqual(await one(range(12, 'X-COM-EXAMPLE-A=-1.5,X-COM-EXAMPLE-B=0x0F,X-COM-EXAMPLE-C="XYZ"')), []);

  const IN = 'SCTE35-IN=0xFC302000000000000000FFF00F0500000BB97F4FFE26E19D00000101010000E43FD439';
  const event = (id, more) => `${range(12, OUT, 'break')}\n${range(36, `${IN}${more}`, id)}`;
  assert.deepEqual(await one(event('other', '')), ['daterange-end-under-other-id']);
  assert.ok(!(await one(`${range(12, OUT, 'break')}\n${range(12, `DURATION=24,${IN}`, 'break')}`)).includes('daterange-end-under-other-id'));

  const preload = 'CLASS="com.apple.hls.preload",X-URI="https://ads.test/l",X-TARGET-ID="b",X-TARGET-CLASS="c"';
  assert.deepEqual(await one(range(0, `${preload},DURATION=6`)), []);
  assert.deepEqual(await one(range(0, preload)), ['preload-range']);
  assert.deepEqual(await one(range(0, `${preload},DURATION=6,CUE="PRE"`)), ['preload-range']);

  const ad = (id, asked) => range(12, `CLASS="com.apple.hls.interstitial",DURATION=12,X-ASSET-LIST="https://ads.test/l?_HLS_interstitial_id=${asked}"`, id);
  assert.deepEqual(await one(`${ad('a 1', 'a%201')}\n${ad('b', 'b')}`), []);
  assert.deepEqual(await one(`${ad('a', 'a')}\n${ad('b', 'a')}`), ['interstitial-id-parameter']);
  assert.deepEqual(await one(ad('a', '%E0%A4%A')), []);
});

test('the skip button', async () => {
  const list = (skip) => run(JSON.stringify({ ASSETS: [{ URI: 'https://ads.test/m.m3u8', DURATION: 15 }], 'SKIP-CONTROL': skip }));
  assert.deepEqual(await list({ OFFSET: 5, 'LABEL-ID': 'Skip-ad' }), []);
  assert.deepEqual(await list({ OFFSET: 5.5, 'LABEL-ID': 'Skip in 5 s' }), ['skip-control', 'skip-control']);
  assert.deepEqual(await list('none'), []);
});

test('a break that is over may lose its tags one by one', async () => {
  const older = withRange(FIRST, `${range(0, 'PLANNED-DURATION=18')}\n${range(0, 'DURATION=18')}`);
  assert.deepEqual(await run(withRange(LATER, range(0, 'DURATION=18'), numbered(4)), older), []);
  const running = withRange(FIRST, `${range(12, 'PLANNED-DURATION=24')}\n${range(12, 'DURATION=24')}`);
  assert.deepEqual(await run(withRange(LATER, range(12, 'DURATION=24'), numbered(4)), running), ['update-changed-daterange']);
});

test('an address that changes only in its hidden part says so', async () => {
  const ad = (token) => range(24, `CLASS="com.apple.hls.interstitial",DURATION=12,X-ASSET-LIST="https://ads.test/l?s=${token}"`);
  const { findings } = await check({ text: withRange(LATER, ad('new'), numbered(4)), older: withRange(FIRST, ad('old')) });
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /not shown here/);
  assert.doesNotMatch(JSON.stringify(findings), /s=(old|new)/);
});

test('variants and audio are compared', async () => {
  const compare = async (...texts) => {
    const master = `#EXTM3U\n${texts.map((_, i) => `#EXT-X-STREAM-INF:BANDWIDTH=${i + 1}\n${i}.m3u8\n`).join('')}`;
    const load = async (url) => ({ status: 200, url, bytes: new TextEncoder().encode(texts[Number(/(\d+)\.m3u8/.exec(url)[1])]) });
    return rulesOf(await check({ text: master, url: 'https://x.test/m.m3u8', load }));
  };
  assert.deepEqual(await compare(FIRST, LATER), []);
  assert.deepEqual(await compare(FIRST, swap(FIRST, numbered(3), numbered(4))), ['variant-discontinuity-differs']);
  assert.deepEqual(await compare(FIRST, swap(swap(FIRST, `${DISC}\n${at(12)}`, at(12)), at(18), `${DISC}\n${at(18)}`)), ['variant-discontinuity-differs']);
  assert.deepEqual(await compare(FIRST, FIRST.replaceAll(`${DISC}\n`, '')), ['variant-discontinuity-differs']);
  assert.deepEqual(await compare(FIRST, FIRST.replaceAll(/^#EXT-X-PROGRAM.*\n/gm, '')), ['variant-clock-missing']);
  assert.deepEqual(await compare(FIRST, FIRST.replaceAll(/^#EXT-X-PROGRAM.*\n/gm, '').replaceAll('.ts', '.vtt')), []);
  assert.deepEqual(await compare(FIRST, swap(FIRST, 'TARGETDURATION:6', 'TARGETDURATION:7')), []);
  assert.deepEqual(await compare(FIRST, swap(FIRST, 'TARGETDURATION:6', 'TARGETDURATION:10')), ['variant-target-duration']);
  const cue = (second) => swap(FIRST, at(second), `#EXT-X-CUE-OUT:24\n${at(second)}`);
  assert.deepEqual(await compare(cue(12), cue(12)), []);
  assert.ok((await compare(cue(12), cue(18))).includes('variant-cue-out-differs'));
});

test('messages never show the login or token of an address', async () => {
  const address = 'https://u:pw@h.test/a/x.ts?token=SECRET';
  const twice = (v) => withRange(FIRST, `${range(12, 'X-FOO="1"')}\n${range(12, `X-FOO="${v}"`)}`);
  const texts = [swap(FIRST, numbered(3), `#EXT-X-MEDIA-SEQUENCE:${address}`), swap(FIRST, 'TARGETDURATION:6', `TARGETDURATION: ${address}`), swap(FIRST, at(12), `#EXT-X-CUE-OUT:${address}\n${at(12)}`), twice(address), twice(` ${address}`), twice(`https://h.test/go/${address}`), withRange(FIRST, range(12, `DURATION=x,X-BAD=${address}`, address))];
  for (const text of texts) {
    const { findings } = await check({ text });
    assert.ok(findings.length, text);
    assert.doesNotMatch(JSON.stringify(findings), /u:pw|SECRET/);
  }
});

test('a long key or init section that applies to many segments stays fast', async () => {
  const from = Date.now();
  for (const tag of [`#EXT-X-MAP:URI="${'x'.repeat(1e6)}" `, `#EXT-X-MAP:${' '.repeat(1e6)}URI="x"`, `#EXT-X-KEY:METHOD=AES-128,URI="${'x'.repeat(1e6)}" `, `#EXT-X-KEY:${'A=1,'.repeat(2e5)}`]) {
    const text = live(7, [tag], Array.from({ length: 40000 }, (_, i) => `${DISC}\n#EXTINF:6,\n${i}.m4s`).join('\n'));
    await check({ text, older: text });
  }
  assert.ok(Date.now() - from < 15000, `${Date.now() - from} ms`);
});

test('two discontinuity tags in a row count as two', async () => {
  // An ad of no length was between them.
  const older = swap(FIRST, `${DISC}\n${at(12)}`, `${DISC}\n${DISC}\n${at(12)}`);
  const gone = (d) => windowOf(3, 9, d);
  assert.deepEqual(await run(gone(5), older), []);
  assert.deepEqual(await run(gone(4), older), ['update-discontinuity-sequence']);
  const delta = (d) => live(103, numbered(d), '#EXT-X-SKIP:SKIPPED-SEGMENTS=4', ...PARTS.slice(7));
  assert.deepEqual(await run(delta(5), older), []);
  assert.deepEqual(await run(delta(3), older), ['update-discontinuity-sequence']);
});

test('audio, subtitles and I-frame playlists have the same ads and the same end', async () => {
  const compare = async (kinds) => {
    const names = Object.keys(kinds);
    const lines = { audio: '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="audio.m3u8"', subs: '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="s",URI="subs.m3u8"', iframe: '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="iframe.m3u8"' };
    const master = ['#EXTM3U', ...names.map((n) => lines[n] ?? `#EXT-X-STREAM-INF:BANDWIDTH=1\n${n}.m3u8`)].join('\n');
    const load = async (url) => ({ status: 200, url, bytes: new TextEncoder().encode(kinds[/(\w+)\.m3u8/.exec(url)[1]]) });
    return (await check({ text: master, url: 'https://x.test/m.m3u8', load })).findings.map((f) => `${f.level} ${f.rule} ${f.file}`);
  };
  const subs = (text) => text.replaceAll('.ts', '.vtt');
  const iframe = (text) => swap(text, '#EXTM3U', '#EXTM3U\n#EXT-X-I-FRAMES-ONLY');
  const bare = (text) => text.replaceAll(`${DISC}\n`, '');
  assert.deepEqual(await compare({ audio: FIRST, subs: subs(FIRST), iframe: iframe(FIRST), video: FIRST }), []);
  assert.deepEqual(await compare({ video: FIRST, subs: subs(bare(FIRST)) }), ['risky variant-discontinuity-differs subs.m3u8']);
  assert.deepEqual(await compare({ video: FIRST, iframe: iframe(bare(FIRST)) }), ['risky variant-discontinuity-differs iframe.m3u8']);

  // A film with ads after it that only the video has. No dates are needed.
  const film = (parts) => [live(0, ...parts), '#EXT-X-ENDLIST'].join('\n').replaceAll(/#EXT-X-PROGRAM.*\n/g, '');
  const [all, some] = [film(PARTS.slice(0, 6)), film(PARTS.slice(0, 2))];
  assert.deepEqual(await compare({ video: all, audio: all }), []);
  assert.deepEqual(await compare({ video: all, audio: some }), ['broken variant-discontinuity-differs audio.m3u8']);
  assert.deepEqual(await compare({ video: all, subs: subs(some) }), ['note variant-discontinuity-differs subs.m3u8']);
  // Subtitles in one file.
  assert.deepEqual(await compare({ video: all, subs: subs(film(PARTS.slice(0, 1))) }), []);

  const ended = `${FIRST}\n#EXT-X-ENDLIST`;
  assert.deepEqual(await compare({ video: ended, audio: ended, subs: subs(ended) }), []);
  assert.deepEqual(await compare({ video: ended, audio: FIRST }), ['broken variant-end-missing audio.m3u8']);

  const cue = (second) => swap(FIRST, at(second), `#EXT-X-CUE-OUT:24\n${at(second)}`);
  assert.deepEqual(await compare({ audio: FIRST, low: cue(12), high: cue(12) }), []);
  assert.deepEqual(await compare({ audio: FIRST, low: cue(12), high: FIRST }), ['risky variant-cue-out-differs high.m3u8']);
  assert.deepEqual(await compare({ low: FIRST, high: cue(12) }), ['risky variant-cue-out-differs high.m3u8']);
  // Without a date at the tag, nobody can tell.
  assert.deepEqual((await compare({ low: FIRST, high: swap(FIRST, `${at(12)}\n`, '') })).filter((f) => f.includes('differs')), []);
});

test('huge playlists stay fast', async () => {
  const n = 45000;
  const lines = Array.from({ length: n }, (_, i) => `${i % 3 ? '' : `${DISC}\n`}#EXT-X-CUE-OUT:30\n#EXT-X-DATERANGE:ID="${i}",START-DATE="${time(i * 6)}",${OUT}\n${at(i * 6)}\n#EXTINF:6,\n${i}.ts`);
  const long = `${'a/'.repeat(5e5)}b.ts`;
  const text = live(7, lines, '#EXTINF:6,', long);
  const from = Date.now();
  await check({ text, older: text });
  assert.ok(Date.now() - from < 15000, `${Date.now() - from} ms`);
});
