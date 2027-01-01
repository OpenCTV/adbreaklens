import test from 'node:test';
import assert from 'node:assert/strict';
import { RULES, CATALOG, InputError, check } from '../src/index.js';
import { parseXml } from '../src/xml.js';
import { parseDuration, fillTemplate } from '../src/mpd.js';
import { parseScte35, decodeBase64, announcedBreak } from '../src/scte35.js';
import { formatText, formatMarkdown, headline } from '../src/report.js';
import { before, ad, after, vod, live, period, set, run, rules, rulesOf, cue, segmentation, spliceInsert, emptyBox, text, sooner } from './helpers.js';

const cp = '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" default_KID="11111111-1111-1111-1111-111111111111"/>';
const events = (attrs, ...list) => `<EventStream schemeIdUri="urn:test" ${attrs}>${list.join('')}</EventStream>`;

test('a correct ad break has no findings', async () => {
  assert.deepEqual(await rules(vod(before(), ad(), after())), []);
});

const cases = [
  ['offset-mismatch', 'a missing presentationTimeOffset', vod(before(), ad(), after({ pto: undefined }))],
  ['offset-mismatch', 'a first S without @t', vod(before(), ad(), after({ t: null }))],
  ['media-ends-early', 'missing media at the end of a Period', vod(before(), ad({ n: 1 }), after())],
  ['period-gap', 'an uncovered stretch between Periods', vod(before(), ad(), period('c2', 16, 8, set('video', { pto: 10, t: 10, n: 4, start: 6 })))],
  ['segments-outside-period', 'a segment after the Period end', vod(before(), ad({ n: 3 }), after())],
  ['segments-outside-period', 'a segment before the Period start', vod(before(), ad(), after({ t: 8, n: 6 }))],
  ['mid-segment-boundary', 'a Period that starts inside a segment', vod(before(), ad(), after({ t: 9, n: 6 }))],
  ['short-period', 'a Period under a second', vod(period('c1', 0, 10, set('video')), period('x', 10, 0.5, set('video', { media: 'ad', d: 0.5, n: 1 })), period('c2', 10.5, 13.5, set('video', { pto: 10, t: 10, n: 7, start: 6 })))],
  ['period-id', 'a repeated id', vod(before(), ad(), period('ad', 14, 10, set('video', { pto: 10, t: 10, start: 6 })))],
  ['missing-audio-or-video', 'an ad without audio', vod(before(set('audio')), ad(), after({}, set('audio', { pto: 10, t: 10, start: 6 })))],
  ['missing-text', 'an ad without subtitles', vod(before(set('text')), ad(), after({}, set('text', { pto: 10, t: 10 })))],
  ['codec-change', 'another codec in the ad', vod(before(), ad({ codecs: 'hvc1.1.6.L93' }), after())],
  ['codec-change', 'another sample entry in the ad', vod(before(), ad({ codecs: 'avc3.64001f' }), after())],
  ['audio-format-change', 'another sample rate in the ad', vod(period('c1', 0, 10, set('audio', { rep: 'audioSamplingRate="48000"' })), period('ad', 10, 4, set('audio', { media: 'ad', n: 2, rep: 'audioSamplingRate="44100"' })))],
  ['starts-clear-then-encrypted', 'a clear preroll before encrypted content', vod(period('ad', 0, 10, set('video', { media: 'ad' })), period('c1', 10, 10, set('video', { extra: cp })))],
  ['encryption-switch', 'a clear ad in encrypted content', vod(period('c1', 0, 10, set('video', { extra: cp })), ad(), after({ extra: cp }))],
  ['key-change', 'another key in the ad', vod(period('c1', 0, 10, set('video', { extra: cp })), ad({ extra: cp.replaceAll('1111', '2222') }), after({ extra: cp }))],
  ['event-outside-period', 'an event after its Period', vod(before(events('timescale="1"', '<Event id="1" presentationTime="12"/>')), ad(), after())],
  ['event-id-reused', 'one event id with two payloads', vod(before(events('timescale="1"', '<Event id="1" presentationTime="1">a</Event>')), ad({}, events('timescale="1"', '<Event id="1" presentationTime="1">b</Event>')), after())],
  ['content-jump', 'content that resumes in the wrong place', vod(before(), ad(), after({ pto: 30, t: 30 }))],
  ['remote-period', 'an XLink Period', vod(before(), '<Period xlink:href="https://ads.example/pod" duration="PT4S"/>', after())],
  ['no-period-duration', 'a last Period without a duration', vod(period('c1', 0, null, set('video', { n: 12 })))],
  ['number-restart-without-offset', 'later numbers without an offset', vod(before(), ad(), after({ pto: undefined, timeline: false }))],
];
for (const [rule, what, mpd] of cases) {
  test(`${rule}: ${what}`, async () => {
    assert.deepEqual([...new Set((await rules(mpd)).filter((r) => r !== 'encryption-switch' || rule === r))], [rule]);
  });
}

test('live content may skip the length of the break', async () => {
  assert.deepEqual(await rules(vod(before(), ad(), after({ pto: 14, t: 14 }))), []);
});

test('the fix names the right offset', async () => {
  const [f] = (await run(vod(before(), ad(), after({ pto: undefined })))).findings;
  assert.match(f.fix, /presentationTimeOffset="10"/);
});

test('subtitles that end early are only a note', async () => {
  const report = await run(vod(before(set('text', { n: 2 })), ad({}, set('text', { media: 'ad', n: 2 })), after({}, set('text', { pto: 10, t: 10 }))));
  assert.deepEqual(report.findings.map((f) => [f.rule, f.level]), [['media-ends-early', 'note']]);
});

test('live: trimmed and unfinished Periods are not faults', async () => {
  const mpd = live(1015, period('c1', 900, 100, set('video', { pto: 900, t: 960, d: 2, n: 20 })), period('ad', 1000, 30, set('video', { media: 'ad', n: 7 })));
  assert.deepEqual(await rules(mpd, { now: 1016 }), []);
});

test('live: a hole after a finished Period is a fault', async () => {
  const mpd = live(1100, period('c1', 900, 100, set('video', { pto: 900, t: 960, d: 2, n: 18 })), period('ad', 1000, 30, set('video', { media: 'ad', n: 15 })), period('c2', 1030, null, set('video', { pto: 1030, t: 1030, n: 35, start: 36 })));
  assert.deepEqual(await rules(mpd, { now: 1100 }), ['media-ends-early']);
});

test('updates: offset, tracks and rewritten media', async () => {
  const version = (options, ...more) => live(100, period('p', 0, null, set('video', { n: 20, ...options }), ...more));
  const compare = async (a, b) => rules(b, { older: sooner(a), now: 100 });
  assert.deepEqual(await compare(version({}), version({ n: 21 })), []);
  assert.deepEqual(await compare(version({}), version({ t: 4, n: 19, start: 3 })), []);
  assert.deepEqual(await compare(version({ pto: 0 }), version({ pto: 2, t: 2, n: 20 })), ['update-changed-offset']);
  assert.deepEqual(await compare(version({}), version({}, set('audio', { n: 20 }))), ['update-changed-tracks']);
  assert.deepEqual(await compare(version({ n: 20 }), version({ d: 4, n: 10 })), ['update-rewrote-media']);
});

test('segments that fail to load are faults, and unreachable ones are not', async () => {
  const mpd = vod(before(), ad(), after());
  const url = 'https://cdn.example/a/stream.mpd';
  const gone = await run(mpd, { url, load: async () => ({ status: 404, bytes: new Uint8Array() }) });
  assert.ok(rulesOf(gone, 'broken').every((r) => r === 'segment-missing') && gone.counts.broken === 3);
  const blocked = await run(mpd, { url, load: async () => { throw new Error('blocked'); } });
  assert.deepEqual(blocked.findings, []);
  assert.match(blocked.notChecked.join(), /could not be reached \(blocked\)/);
});

// The line a finding points at has to be the line its fix changes.
test('each finding points at the element to edit', async () => {
  const lines = (mpd) => mpd.replaceAll('><', '>\n<');
  const places = async (mpd, more) => {
    const source = lines(mpd);
    const report = await run(source, more);
    return report.findings.flatMap((f) => [f, ...f.also].map((x) => `${f.rule} ${source.split('\n')[x.line - 1].match(/<(\w+)/)[1]}`));
  };
  const hvc = { codecs: 'hvc1.1.6.L93' };
  const gap = '<SegmentTemplate timescale="1" media="c/$Time$.m4s"><SegmentTimeline><S t="0" d="2"/><S t="4" d="2"/><S t="8" d="2"/></SegmentTimeline></SegmentTemplate>';
  const holes = period('c1', 0, 10, `<AdaptationSet contentType="video">${gap}<Representation codecs="avc1.4d401f" id="v" bandwidth="1"/></AdaptationSet>`);
  assert.deepEqual(await places(vod(before(), ad(), after({ pto: undefined }))), ['offset-mismatch SegmentTemplate']);
  assert.deepEqual(await places(vod(before(), ad(), after({ t: null }))), ['offset-mismatch S']);
  assert.deepEqual(await places(vod(before(), ad(), after({ pto: 12, t: 12 }))), ['content-jump SegmentTemplate']);
  assert.deepEqual(await places(vod(before(), ad(), after({ pto: undefined, timeline: false }))), ['number-restart-without-offset SegmentTemplate']);
  assert.deepEqual(await places(vod(before(), ad({ n: 1 }), after())), ['media-ends-early S']);
  assert.deepEqual(await places(vod(before(), ad({ n: 3 }), after())), ['segments-outside-period S']);
  assert.deepEqual(await places(vod(before(), ad({}, cue('AAAA')), after())), ['scte35-unreadable Binary']);
  assert.deepEqual(await places(vod(before(), ad({}, events('', '<Event presentationTime="90000"/>')), after())), ['event-outside-period EventStream']);
  assert.deepEqual(await places(vod(holes, ad(), after())), ['timeline-hole S', 'timeline-hole S']);
  // Both changes are the ad's doing, on the way in and on the way out.
  const codec = lines(vod(before(), ad(hvc), after()));
  assert.ok((await run(codec)).findings.every((f) => codec.split('\n')[f.line - 1].includes('hvc1')));
  // An attribute set for the whole Period is edited there.
  const shared = lines(vod(before(), ad(), after({ pto: undefined }).replace('<AdaptationSet', '<SegmentTemplate presentationTimeOffset="3"/><AdaptationSet')));
  assert.match(shared.split('\n')[(await run(shared)).findings[0].line - 1], /presentationTimeOffset="3"/);
});

test('audio and video each keep their own line and value, and the fixes work', async () => {
  for (const name of ['missing-offset', 'offset-in-seconds']) {
    const source = text(`${name}/broken.mpd`).split('\n');
    const [finding, ...rest] = (await run(source.join('\n'))).findings;
    assert.deepEqual([rest.length, finding.also.length], [0, 1]);
    for (const { line, fix } of [finding, ...finding.also]) {
      const value = /(?:Offset=|Set it to )"(\d+)"[^"]*$/.exec(fix.replace(/ \(it is.*?\)/, ''))[1];
      source[line - 1] = source[line - 1].replace(/ presentationTimeOffset="\d+"/, '').replace('<SegmentTemplate', `<SegmentTemplate presentationTimeOffset="${value}"`);
    }
    assert.deepEqual((await run(source.join('\n'))).findings, [], name);
    assert.match(formatText(await run(text(`${name}/broken.mpd`))), /Also audio, line \d+: /);
  }
});

test('a manifest saved without its media is not a broken stream', async () => {
  const mpd = vod(before(), ad(), after());
  const url = 'file:///saved/stream.mpd';
  const none = async () => ({ status: 404, bytes: new Uint8Array() });
  const saved = await run(mpd, { url, load: none });
  assert.deepEqual(saved.findings, []);
  assert.equal(saved.filesOpened, 0);
  assert.match(saved.notChecked.join(), /None were found next to this saved manifest/);
  // Once some media is there, a missing file is a fault again.
  const partly = await run(mpd, { url, load: async (u) => (u.includes('/ad/') ? none() : { status: 200, bytes: emptyBox }) });
  assert.deepEqual(rulesOf(partly), ['segment-missing']);
  assert.match(partly.findings[0].message, /^There is no file/);
});

test('a break without a length needs an end cue once content is back', async () => {
  const breaks = (start, end, attrs) => vod(before(), ad({}, cue(start, attrs)), after({}, end ? cue(end, 'duration="0"') : ''));
  const never = ['break-never-closes'];
  for (const [name, open, close] of [['splice_insert', spliceInsert(7, true), spliceInsert(7, false)], ['segmentation', segmentation(7, 0x34), segmentation(7, 0x35)]]) {
    assert.deepEqual(await rules(breaks(open)), never, `${name}, no end`);
    assert.deepEqual(await rules(breaks(open, close)), [], `${name}, ended`);
    assert.deepEqual(await rules(breaks(open, undefined, 'duration="4"')), [], `${name}, length on the Event`);
    assert.deepEqual(await rules(vod(before(), ad({}, cue(open)))), [], `${name}, still running`);
  }
  assert.deepEqual(await rules(breaks(segmentation(7, 0x34), segmentation(7, 0x31))), never, 'the end of something else');
  assert.deepEqual(await rules(vod(before(cue(segmentation(7, 0x34)).replace('presentationTime="0"', 'presentationTime="10"')), ad(), after())), [...never, 'cue-away-from-ads'], 'cue at the end of the content');
});

test('break length: end cues and content from another address', async () => {
  const back = (more = '') => period('c2', 14, 10, set('video', { media: 'elsewhere' }), more);
  const lengths = async (start, end = '', last = back) => rules(vod(before(), ad({}, cue(start)), last(end)));
  const wrong = ['break-length-mismatch'];
  assert.deepEqual(await lengths(segmentation(7, 0x34, 4)), []);
  assert.deepEqual(await lengths(segmentation(7, 0x34, 30)), wrong, 'longer than the stream');
  assert.deepEqual(await lengths(segmentation(7, 0x34, 7)), wrong, 'over in the middle of a Period');
  assert.deepEqual(await lengths(segmentation(7, 0x34, 2), cue(segmentation(7, 0x35), 'duration="0"')), wrong, 'ended too late');
  for (const last of [back, (more) => after({}, more)]) assert.deepEqual(await lengths(segmentation(7, 0x34, 30), cue(segmentation(7, 0x35), 'duration="0"'), last), [], 'ended early on purpose');
  assert.deepEqual(await lengths(segmentation(7, 0x34)), ['break-never-closes']);
  // Live: the break may still be running, or its end not announced yet.
  const running = (start) => live(16, before(), ad({}, cue(start)), period('ad2', 14, null, set('video', { media: 'ad2', n: 1 })));
  assert.deepEqual(await rules(running(segmentation(7, 0x34, 30)), { now: 16 }), []);
  assert.deepEqual(await rules(running(segmentation(7, 0x34)), { now: 16 }), []);
});

test('a file that is not media is a fault, in the middle of an ad too', async () => {
  const mpd = vod(before(), ad({ n: 4, d: 1 }), after()).replaceAll('contentType="video"', 'contentType="video" mimeType="video/mp4"');
  const url = 'https://cdn.example/a/stream.mpd';
  const serve = (bad, body, status = 200) => run(mpd, { url, load: async (u) => (u.endsWith(bad) ? { status, bytes: new TextEncoder().encode(body) } : { status: 200, bytes: emptyBox }) });
  assert.deepEqual(rulesOf(await serve('nothing', '')), []);
  for (const body of ['', '\n<!DOCTYPE html>', '{"error": 1}', '\x1f\x43\xb6\x75 \x01\x02\x03']) assert.deepEqual(rulesOf(await serve('/ad/1.m4s', body)), ['segment-unreadable'], body);
  assert.deepEqual(rulesOf(await serve('/ad/2.m4s', 'gone', 404)), ['segment-missing']);
  const sealed = mpd.replaceAll('<SegmentTemplate', `${cp}<SegmentTemplate`);
  const scrambled = await run(sealed, { url, load: async () => ({ status: 200, bytes: new Uint8Array(16).fill(1) }) });
  assert.deepEqual(rulesOf(scrambled), []);
});

test('Period order, unknown starts and manifests that never update', async () => {
  assert.deepEqual(await rules(vod(before(), after(), ad())), ['period-order']);
  assert.deepEqual(await rules(vod(period('c1', 0, null, set('video')), period('ad', null, 4, set('video', { media: 'ad', n: 2 })))), ['period-start-unknown']);
  const open = live(10, period('p', 0, null, set('video')));
  assert.deepEqual(await rules(open.replace(/ minimumUpdatePeriod="\w+"/, ''), { now: 10 }), ['no-update']);
  assert.deepEqual(await rules(open, { now: 10 }), []);
});

test('an extra audio segment, and a file that holds more than its Period', async () => {
  const audio = (d, n) => vod(period('c1', 0, 10, set('video'), set('audio', { d, n })), period('ad', 10, 4, set('video', { media: 'ad', n: 2 }), set('audio', { media: 'ad', n: 2 })));
  const outside = async (...a) => rulesOf(await run(audio(...a)), 'broken', 'risky');
  assert.deepEqual(await outside(1.998, 6), ['segments-outside-period']);
  assert.deepEqual(await outside(1.99, 6), []);
});

test('updates: a new Period over time that was already published', async () => {
  const older = live(19, period('c1', 0, null, set('video', { n: 10 })));
  const newer = (at) => live(20, period('c1', 0, at, set('video', { n: at / 2 })), period('ad', at, null, set('video', { media: 'ad', n: 2 })));
  assert.deepEqual(await rules(newer(14), { older, now: 20 }), ['update-rewrote-media']);
  assert.deepEqual(await rules(newer(20), { older, now: 20 }), []);
});

test('input that is not a DASH manifest gets a clear message', async () => {
  for (const [input, message] of [['', /nothing to check/], ['<!DOCTYPE html>', /web page/], ['hello', /does not look like/], ['<a/>', /<a>, not <MPD>/], ['<MPD><Period></MPD>', /line 1/], ['<MPD/>', /no Period/]]) {
    await assert.rejects(check({ text: input }), (e) => e instanceof InputError && message.test(e.message));
  }
});

test('xml: lines, entities, CDATA and quoted angle brackets', () => {
  const root = parseXml('<?xml version="1.0"?>\n<!-- <x> -->\n<a:b c="1 &gt; 0" d=\'>\'>\n<e/><![CDATA[<f>]]></a:b>');
  assert.equal(root.name, 'b');
  assert.deepEqual([root.attr('c'), root.attr('d'), root.first('e').line, root.text.trim()], ['1 > 0', '>', 4, '<f>']);
});

test('durations and templates', () => {
  assert.equal(parseDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseDuration('P1DT1S'), 86401);
  assert.equal(parseDuration('10'), undefined);
  assert.equal(fillTemplate('$RepresentationID$/$Number%05d$_$Time$$$', { id: 'v' }, { number: 7, time: 90 }), 'v/00007_90$');
});

// A widely published splice_insert sample, with a 60.293567 s break.
test('scte35: a published example', () => {
  const cue = parseScte35(decodeBase64('/DAvAAAAAAAA///wFAVIAACPf+/+c2nALv4AUsz1AAAAAAAKAAhDVUVJAAABNWLbowo='));
  assert.equal(cue.command, 'splice_insert');
  assert.equal(cue.eventId, 0x4800008f);
  assert.ok(Math.abs(announcedBreak(cue) - 60.293567) < 1e-5);
});

test('every check has catalog rows that exist, with a source', () => {
  for (const [id, rule] of Object.entries(RULES)) {
    assert.ok(rule.title && rule.why, id);
    for (const row of rule.rows) assert.match(CATALOG[row].sources[0], /^https?:/);
  }
});

test('reports name the fault and what was not checked', async () => {
  const report = await run(vod(before(), ad(), after({ pto: undefined })));
  for (const out of [formatText(report), formatMarkdown(report)]) {
    assert.match(out, /1 fault/);
    assert.match(out, /DP-0116/);
    assert.match(out, /Not checked/);
  }
});

test('a List MPD takes its times from the manifests it imports', async () => {
  const report = await run('<MPD type="list"><Period id="1"><ImportedMPD>https://a.example/1.mpd</ImportedMPD></Period><Period id="2"><ImportedMPD>https://a.example/2.mpd</ImportedMPD></Period></MPD>');
  assert.deepEqual(report.findings, []);
  assert.match(report.notChecked.join(), /Imported manifests/);
});

test('a fault that repeats is told once', async () => {
  const events = (x) => `<EventStream schemeIdUri="urn:x" timescale="1"><Event id="1" presentationTime="0">${x}</Event><Event id="2" presentationTime="0">${x}</Event></EventStream>`;
  const report = await run(vod(before(events('a')), ad({}, events('b')), after({}, events('c'))));
  const [found, ...more] = report.findings.filter((f) => f.rule === 'event-id-reused');
  assert.equal(more.length, 0);
  assert.match(found.message, /3 more events repeat/);
  const slates = Array.from({ length: 40 }, (_, i) => period(`s${i}`, null, 0.9, set('video', { d: 1, n: 1, media: `s${i}` })));
  const many = await run(`<MPD type="static">${slates.join('')}</MPD>`);
  assert.ok(many.counts.risky >= 39);
  assert.match(headline(many), /1 kind of risk to test/);
});

// Each pair: the fault, and what makes it right.
const video = (options) => set('video', options);
const pairs = [
  ['timescale-missing', 'an ad in ticks without a timescale', (bad) => vod(before(), ad({ d: 180000 }).replace(' timescale="1"', bad ? '' : ' timescale="90000"'), after())],
  ['timeline-overlap', 'a timeline that steps back', (bad) => vod(before(), ad(), after()).replace('<S t="10" d="2" r="4"/>', `<S t="10" d="2" r="1"/><S t="${bad ? 12 : 14}" d="2" r="${bad ? 3 : 2}"/>`)],
  ['segment-number-reused', 'numbers that start again, in a timeline', (bad) => vod(before(), ad(), after({ start: bad ? 1 : 6 }))],
  ['segment-number-reused', 'numbers that start again, with a fixed duration', (bad) => vod(before(video({ timeline: false })), ad(), after({ start: bad ? 1 : 6, timeline: false }))],
  ['template-address', 'a misspelled name', (bad) => vod(before(), ad().replace('ad/$Number$', bad ? 'ad/$Numbr$' : 'ad/$Number%05d$'), after())],
  ['template-address', 'one address for all segments', (bad) => vod(before(), ad().replace('ad/$Number$', bad ? 'ad/$RepresentationID$' : 'ad/$Time$'), after())],
  ['renditions-share-address', 'two renditions, one address', (bad) => vod(before(), ad().replace('ad/$Number$', bad ? 'ad/$Number$' : 'ad/$Bandwidth$/$Number$').replace('<Representation id="video" ', '<Representation id="low" bandwidth="2" codecs="avc1.64001f"/>$&'), after())],
  ['init-missing', 'an ad without an init segment', (bad) => vod(before(), ad({ rep: 'mimeType="video/mp4"' }).replace(' initialization="ad/init.mp4"', bad ? '' : '$&'), after())],
  ['two-timings', 'a duration beside the timeline', (bad) => vod(before(), ad().replace('timescale="1"', bad ? 'timescale="1" duration="2"' : '$&'), after())],
  ['late-start', 'a removed preroll', (bad) => vod(period('c1', bad ? 30 : 0, 10, video()))],
  ['duration-unknown', 'no duration anywhere', (bad) => vod(period('c1', 0, bad ? null : 10, video())).replace(/ mediaPresentationDuration="\w+"/, '')],
  ['duration-mismatch', 'a total that leaves out the ad', (bad) => vod(before(), ad(), after()).replace('PT24S', bad ? 'PT20S' : 'PT24S')],
  ['max-segment-duration', 'ad segments over the maximum', (bad) => vod(before(), ad(), after()).replace('<MPD ', `<MPD maxSegmentDuration="PT${bad ? 1 : 2}S" `)],
  ['short-period', 'an ad slot that nobody filled', (bad) => vod(before(), ad(), bad ? period('ad2', 14, 0, video({ media: 'ad2', n: 2 })) : '', after())],
  ['media-ends-early', 'one rendition that is shorter', (bad) => vod(before(), ad().replace('</AdaptationSet>', `<Representation id="low" bandwidth="2" codecs="avc1.64001f">${/<SegmentTemplate[^]*<\/SegmentTemplate>/.exec(ad({ media: 'low', n: bad ? 1 : 2 }))[0]}</Representation>$&`), after())],
  ['event-id-reused', 'two cues with one id in a Period', (bad) => vod(before(events('timescale="1"', '<Event id="1" presentationTime="1">a</Event>', `<Event id="${bad ? 1 : 2}" presentationTime="5">b</Event>`)), ad(), after())],
];
const liveMpd = (attrs, ...more) => live(1000, period('p', 0, null, video({ t: 940, start: 471, n: 30 }), ...more)).replace('<MPD ', `<MPD ${attrs} `);
pairs.push(
  ['availability-start-missing', 'a live manifest', (bad) => liveMpd('').replace(/ availabilityStartTime="[^"]+"/, bad ? '' : '$&')],
  ['no-clock-source', 'a live manifest', (bad) => liveMpd('').replace(/<UTCTiming[^>]+>/, bad ? '' : '$&')],
  ['delay-exceeds-window', 'a delay as long as the window', (bad) => liveMpd(`suggestedPresentationDelay="PT${bad ? 60 : 6}S"`)],
  ['window-not-filled', 'a window that promises more', (bad) => liveMpd('').replace('timeShiftBufferDepth="PT60S"', `timeShiftBufferDepth="PT${bad ? 900 : 60}S"`)],
  ['event-outside-period', 'an event on the media clock, far ahead', (bad) => live(9000, period('p', 8990, null, video({ pto: 9e8, t: 9e8, start: 9, n: 5 }), events(`timescale="1"${bad ? '' : ' presentationTimeOffset="900000000"'}`, '<Event id="1" presentationTime="900000004"/>')))],
);
for (const [rule, what, make] of pairs) {
  test(`${rule}: ${what}, and the right way`, async () => {
    assert.deepEqual([...new Set(await rules(make(true), { now: 1000 }))], [rule]);
    assert.deepEqual(await rules(make(false), { now: 1000 }), []);
  });
}

test('an ad slot that resolves to zero takes no time', async () => {
  const none = '<Period xlink:href="urn:mpeg:dash:resolve-to-zero:2013" id="x"/>';
  assert.deepEqual(await rules(vod(period('c1', 0, 10, video()), none, period('c2', null, 14, video({ pto: 10, t: 10, start: 6, n: 7 })))), []);
});

test('media in the wrong place is broken, and one extra segment is not', async () => {
  const levels = async (options) => (await run(vod(before(), ad(), after(options)))).findings.map((f) => `${f.level} ${f.rule}`);
  assert.deepEqual(await levels({ pto: 14 }), ['broken segments-outside-period', 'broken media-ends-early']);
  assert.deepEqual(await levels({ t: 8, n: 6, start: 5 }), ['risky segments-outside-period']);
});

test('an event on another clock names the offset that is missing', async () => {
  const at = (time) => vod(before(), ad({}, events('timescale="10"', `<Event id="1" presentationTime="${time}"/>`)), after());
  const [f] = (await run(at(110))).findings;
  assert.deepEqual([f.rule, f.level], ['event-outside-period', 'broken']);
  assert.match(f.fix, /presentationTimeOffset="100"/);
  assert.deepEqual((await run(at(900))).findings.map((x) => x.level), ['risky']);
  assert.deepEqual((await run(at(1).replace('timescale="10"', '').replace('id="1"', 'id="1" duration="2700000"'))).findings.map((x) => x.level), ['broken']);
});

test('updates that change what was already published', async () => {
  const at = (now, options = {}, ...more) => live(now, period('c', 0, null, video({ n: 20, ...options }), ...more));
  const compare = async (a, b) => (await run(b, { older: a, now: 100 })).findings.map((f) => `${f.level} ${f.rule}`);
  assert.deepEqual(await compare(at(50), at(48, { n: 19 })), ['broken update-went-back']);
  assert.deepEqual(await compare(at(50), at(48)), ['risky update-went-back']);
  assert.deepEqual(await compare(at(48), at(50, { t: 2, start: 1 })), ['broken update-renumbered']);
  assert.deepEqual(await compare(at(48), at(50).replace('id="video"', 'id="v2"')), ['broken update-changed-renditions']);
  assert.deepEqual(await compare(at(48, {}, set('audio', { n: 20 })), at(50)), ['broken update-changed-tracks']);
  assert.deepEqual(await compare(at(48, {}, set('audio', { n: 20 })), at(50).replace('<AdaptationSet', `${set('audio', { n: 20 })}$&`)), ['broken update-changed-tracks']);
  assert.deepEqual(await compare(at(48), at(50).replace(/<Period id="c"[^]*<\/Period>/, '<Period id="c" start="PT0S" xlink:href="https://ads.example/pod"/>')), ['note remote-period'], 'became remote');
  const cueAt = (now, time) => at(now, {}, events('timescale="1"', `<Event id="1" presentationTime="${time}">a</Event>`));
  assert.deepEqual(await compare(cueAt(48, 4), cueAt(50, 9)), ['broken update-moved-event']);
  assert.deepEqual(await compare(cueAt(48, 4), cueAt(50, 4)), []);
  const ended = (now, n) => live(now, period('c', 0, null, video({ n })), period('ad', 40, null, video({ media: 'ad', n: 5 })));
  assert.deepEqual(await compare(ended(48, 20), ended(50, 20)), []);
  assert.ok((await compare(ended(48, 20), ended(50, 23))).includes('broken update-extended-ended-period'));
  assert.deepEqual(await compare(ended(48, 18), ended(50, 20)), [], 'the last segments may come late');
});

test('the offset suggested for audio keeps it in sync with the video', async () => {
  const set = (type, timescale, t, d, pto = '') => `<AdaptationSet contentType="${type}"><SegmentTemplate timescale="${timescale}" media="${type}$Number$" initialization="i"${pto && ` presentationTimeOffset="${pto}"`}><SegmentTimeline><S t="${t}" d="${d}" r="4"/></SegmentTimeline></SegmentTemplate><Representation codecs="avc1.4d401f" id="${type}"/></AdaptationSet>`;
  const offsets = async (...sets) => {
    const { findings } = await check({ text: `<MPD type="static" mediaPresentationDuration="PT10S"><Period id="a" start="PT0S" duration="PT10S">${sets.join('\n')}</Period></MPD>` });
    const f = findings.find((x) => x.rule === 'offset-mismatch');
    return [f, ...f.also].map((x) => /presentationTimeOffset="(\d+)"/.exec(x.fix)[1]);
  };
  // Audio starts 5 ms after the video, or 11 ms before it.
  assert.deepEqual(await offsets(set('video', 12800, 128000, 25600), set('audio', 48000, 480256, 96256)), ['128000', '480000']);
  assert.deepEqual(await offsets(set('video', 12800, 128000, 25600), set('audio', 48000, 479488, 96256)), ['128000', '480000']);
  // Only the audio is wrong.
  assert.deepEqual(await offsets(set('video', 12800, 128000, 25600, '128000'), set('audio', 48000, 480256, 96256)), ['480000']);
  // Times past 2^53 keep every digit.
  assert.deepEqual(await offsets(set('video', 10000000, '17981640000000000', 20000000), set('audio', 48000, '86311872000256', 96256)), ['17981640000000000', '86311872000000']);
  // Audio with a clock of its own cannot be lined up.
  assert.deepEqual(await offsets(set('video', 12800, 128000, 25600), set('audio', 48000, 4800000, 96256)), ['128000', '4800000']);
});

test('a report without findings does not promise that the stream is fine', async () => {
  const report = await check({ text: text('missing-offset/correct.mpd') });
  assert.equal(report.verdict, 'clean');
  for (const out of [formatText(report), formatMarkdown(report)]) assert.match(out, /That does not mean the stream is fine/);
  assert.match(report.notChecked[0], /^Faults outside its \d+ checks/);
});
