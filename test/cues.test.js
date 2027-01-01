import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ad, after, before, cue, live, period, rulesOf, run, segmentation, set, sooner, spliceInsert, vod } from './helpers.js';

const levels = async (mpd, rule, more) => (await run(mpd, more)).findings.filter((f) => f.rule === rule).map((f) => f.level);
const open = segmentation(7, 0x34, 4);
const at = (time, binary = open) => cue(binary, 'id="7" duration="4"').replace('presentationTime="0"', `presentationTime="${time}"`);

test('cue-scheme-unknown: the exact text counts', async () => {
  const mpd = (scheme, binary = open) => vod(before(), ad({}, at(0, binary).replace('urn:scte:scte35:2014:xml+bin', scheme)), after());
  for (const bad of ['urn:scte:scte35:2014:xml-bin', 'urn:scte:scte35:2014:XML+bin', ' urn:scte:scte35:2014:xml+bin']) assert.deepEqual(await levels(mpd(bad), 'cue-scheme-unknown'), ['broken'], bad);
  assert.deepEqual(await levels(mpd('urn:example:cues'), 'cue-scheme-unknown'), ['note']);
  for (const good of ['urn:scte:scte35:2014:xml+bin', 'urn:scte:scte35:2013:xml+bin']) assert.deepEqual(await levels(mpd(good), 'cue-scheme-unknown'), [], good);
  // Not a cue, so its scheme is its own business.
  assert.deepEqual(await levels(mpd('urn:example:cues', 'AAAA'), 'cue-scheme-unknown'), []);
});

test('cue-namespace-missing: Signal taken for a DASH element', async () => {
  const mpd = (signal) => vod(before(), ad({}, at(0).replace('<Signal>', signal)), after()).replace('<MPD', '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"');
  assert.deepEqual(await levels(mpd('<Signal>'), 'cue-namespace-missing'), ['risky']);
  assert.deepEqual(await levels(mpd('<Signal xmlns="http://www.scte.org/schemas/35/2016">'), 'cue-namespace-missing'), []);
});

test('cue-away-from-ads: near the start of the ads, but not at it', async () => {
  const inContent = (time, binary) => vod(before(at(time, binary)), ad(), after());
  assert.deepEqual(await levels(inContent(4), 'cue-away-from-ads'), ['risky']);
  assert.deepEqual(await levels(vod(before(), ad({}, at(3)), after()), 'cue-away-from-ads'), ['risky']);
  for (const near of [0, 1, 2]) assert.deepEqual(await levels(vod(before(), ad({}, at(near)), after()), 'cue-away-from-ads'), []);
  // At the end of content: lost with its Period, unless the ad repeats it.
  assert.deepEqual(await levels(inContent(10), 'cue-away-from-ads'), ['risky']);
  assert.deepEqual(await levels(vod(before(at(10)), ad({}, at(0)), after()), 'cue-away-from-ads'), []);
  // A break further away may have been replaced in part, and a cue that ends one belongs elsewhere.
  assert.deepEqual(await levels(vod(period('c1', 0, 20, set('video', { n: 10 }), at(5)), period('ad', 20, 4, set('video', { media: 'ad', n: 2 })), period('c2', 24, 10, set('video', { pto: 20, t: 20, start: 11 }))), 'cue-away-from-ads'), []);
  assert.deepEqual(await levels(inContent(4, spliceInsert(7, false)), 'cue-away-from-ads'), []);
});

test('cue-away-from-ads: names a pts_adjustment that was not added', async () => {
  const bytes = Buffer.from(open, 'base64');
  bytes.writeUInt32BE(6 * 90000, 5);
  const { crc32 } = await import('../src/scte35.js');
  bytes.writeUInt32BE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  const { findings } = await run(vod(before(at(4, bytes.toString('base64'))), ad(), after()));
  assert.match(findings.find((f) => f.rule === 'cue-away-from-ads').message, /6 s later, in .*pts_adjustment/);
});

test('audio-video-drift: the distance between the offsets changes', async () => {
  const inHundredths = (audio) => audio.replace(/timescale="1"/, 'timescale="100"').replace(/( t| d)="(\d+)"/g, (_, name, n) => `${name}="${n * 100}"`);
  const mpd = (offset) => vod(period('c1', 0, 10, set('video', { pto: 0 }), inHundredths(set('audio', { pto: 0 }))), period('ad', 10, 4, set('video', { media: 'ad', n: 2 }), set('audio', { media: 'ad', n: 2 })), period('c2', 14, 10, set('video', { pto: 10, t: 10, start: 6 }), inHundredths(set('audio', { pto: Math.round(offset * 100), t: 10, start: 6 })).replace('t="1000"', `t="${Math.round(offset * 100)}"`)));
  assert.deepEqual(await levels(mpd(10), 'audio-video-drift'), []);
  assert.deepEqual(await levels(mpd(9.95), 'audio-video-drift'), []);
  assert.deepEqual(await levels(mpd(9.65), 'audio-video-drift'), ['risky']);
  assert.deepEqual(await levels(mpd(8), 'audio-video-drift'), ['broken']);
});

test('an update may not change the limits, a rendition or the asset', async () => {
  const asset = (id) => `<AssetIdentifier schemeIdUri="urn:x" value="${id}"/>`;
  const now = live(20, period('ad', 0, null, asset('a'), set('video', { n: 9, extra: '<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>' }), set('audio', { n: 9 }))).replace('<MPD', '<MPD maxSegmentDuration="PT5S"');
  const compare = async (from, to) => {
    const next = now.replace(from, to);
    assert.notEqual(next, now);
    return (await run(next, { older: sooner(now), now: 20 })).findings.filter((f) => /^update-changed-(limits|format|asset)$/.test(f.rule)).map((f) => `${f.rule} ${f.level}`);
  };
  assert.deepEqual(await compare('minimumUpdatePeriod="PT2S"', 'minimumUpdatePeriod="PT4S"'), []);
  assert.deepEqual(await compare('timeShiftBufferDepth="PT60S"', 'timeShiftBufferDepth="PT30S"'), ['update-changed-limits risky']);
  assert.deepEqual(await compare('timeShiftBufferDepth="PT60S"', 'timeShiftBufferDepth="PT90S"'), ['update-changed-limits note']);
  assert.deepEqual(await compare('Duration="PT5S"', 'Duration="PT9S"'), ['update-changed-limits risky']);
  assert.deepEqual(await compare('Duration="PT5S"', 'Duration="PT4S"'), []);
  assert.deepEqual(await compare('avc1.64001f', 'avc1.4d401f'), ['update-changed-format broken']);
  assert.deepEqual(await compare('value="main"', 'value="alternate"'), ['update-changed-format note']);
  assert.deepEqual(await compare(/timescale="1" startNumber="1" init(.*?)<S t="0" d="2"/, 'timescale="2" startNumber="1" init$1<S t="0" d="4"'), ['update-changed-format risky']);
  assert.deepEqual(await compare('value="a"', 'value="b"'), ['update-changed-asset risky']);
});

test('many cues next to many tracks or many other cues stay fast', async () => {
  const cue = (id, time, out) => `<Event id="${id}" presentationTime="${time}"><Signal><SpliceInfoSection><SpliceInsert outOfNetworkIndicator="${out}"/></SpliceInfoSection></Signal></Event>`;
  const events = (n, f) => `<EventStream schemeIdUri="urn:scte:scte35:2013:xml" timescale="1">${Array.from({ length: n }, (_, i) => f(i)).join('')}</EventStream>`;
  const started = Date.now();
  await run(vod(before(events(30000, (i) => cue(`a${i}`, 10, true))), ad({}, events(30000, (i) => cue(`b${i}`, 3, false))), after()));
  await run(vod(period('c1', 0, 10, '<AdaptationSet contentType="audio"></AdaptationSet>'.repeat(60000), set('video', {}), events(20000, (i) => cue(i, 5, true))), ad(), after()));
  assert.ok(Date.now() - started < 15000, `${Date.now() - started} ms`);
});
