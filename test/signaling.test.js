import { test } from 'node:test';
import assert from 'node:assert/strict';
import { after, ad, before, cue, live, period, rules, rulesOf, run, segmentation, set, spliceInsert, vod, sooner } from './helpers.js';
import { formatMarkdown, formatText } from '../src/report.js';

const xmlCue = (inner, ns = 'http://www.scte.org/schemas/35/2016', prefix = '') => `<EventStream schemeIdUri="urn:scte:scte35:2013:xml" timescale="1"><Event presentationTime="0" id="1"><${prefix}Signal xmlns${prefix ? `:${prefix.slice(0, -1)}` : ''}="${ns}">${inner}</${prefix}Signal></Event></EventStream>`;
const OUT = '<SpliceInfoSection><SpliceInsert spliceEventId="7" outOfNetworkIndicator="true"><BreakDuration autoReturn="true" duration="360000"/></SpliceInsert></SpliceInfoSection>';
const SCTE = 'http://www.scte.org/schemas/35';
const inAd = (stream, ...more) => vod(before(), ad({}, stream), ...more);

test('a cue in XML is read like a binary one', async () => {
  assert.deepEqual(await rules(inAd(xmlCue(OUT, SCTE), after())), []);
  assert.deepEqual(await rules(inAd(xmlCue(OUT.replaceAll(/<(\/?)/g, '<$1s:'), SCTE, 's:'), after())), [], 'with a prefix');
  assert.deepEqual(await rules(inAd(xmlCue(OUT.replace('360000', '1800000'), SCTE), after())), ['break-length-mismatch']);
  assert.deepEqual(await rules(inAd(xmlCue('<SpliceInfoSection/>', SCTE), after())), ['scte35-unreadable']);
  const many = `<SpliceInfoSection><TimeSignal/>${'<SegmentationDescriptor segmentationTypeId="52"/>'.repeat(400)}</SpliceInfoSection>`;
  assert.deepEqual(await rules(inAd(xmlCue(many, SCTE), after())), ['scte35-unreadable']);
});

test('a repeated mistake is one finding that counts the rest', async () => {
  const bare = (id) => cue(spliceInsert(id, true), 'duration="4"').replace(/<\/?Signal>/g, '');
  const report = await run(vod(period('a', 0, 4, set('video', { n: 2 }), bare(1)), period('b', 4, 4, set('video', { n: 2, media: 'b' }), bare(2)), period('c', 8, 16, set('video', { n: 8, media: 'c' }), bare(3))));
  const found = report.findings.filter((f) => f.rule === 'cue-form');
  assert.equal(found.length, 1);
  assert.match(found[0].message, /The same is true in 2 more places\.$/);
});

test('audio and video of one Period count as one place', async () => {
  const asset = '<AssetIdentifier schemeIdUri="urn:a" value="x"/>';
  const p = (id, start) => period(id, start, 12, asset, set('video', { id: 1, n: 6, pto: start, t: start, start: 1 + start / 2 }), set('audio', { id: 2, n: 6, pto: start, t: start, start: 1 + start / 2 }));
  const report = await run(vod(p('a', 0), p('b', 12)));
  assert.deepEqual(rulesOf(report), ['continuity-not-signaled']);
  assert.doesNotMatch(report.findings[0].message, /more place/);
});

test('break length is not worked out from durations', async () => {
  const long = cue(segmentation(7, 0x34, 9));
  assert.deepEqual(await rules(inAd(long, after())), ['break-length-mismatch']);
  const unwritten = inAd(long, after()).replace(/ start="PT1[04]S"/g, '');
  assert.deepEqual(await rules(unwritten), []);
});

test('an update that renames a Period', async () => {
  const at = (id) => live(16, period(id, 0, null, set('video', { n: 8 })));
  assert.deepEqual(await rules(at('b'), { older: sooner(at('a')), now: 16 }), ['update-changed-period-id']);
  assert.deepEqual(await rules(at('a'), { older: at('a'), now: 16 }), ['update-unchanged']);
});

test('reports name the document behind a rule', async () => {
  const report = await run(inAd(cue(spliceInsert(1, true), 'duration="4"').replace(/schemeIdUri="[^"]*"/, 'schemeIdUri=""'), after()));
  assert.deepEqual(rulesOf(report), ['event-scheme-missing']);
  for (const format of [formatText, formatMarkdown]) assert.match(format(report), /Defined in: DASH-IF IOP v5\.0\.0 Part 10, 7\.1/);
});
