import test from 'node:test';
import assert from 'node:assert/strict';
import { ad, after, before, cue, live, period, run, segmentation, set, sooner, spliceInsert, vod } from './helpers.js';

const levels = async (mpd, more) => [...new Set((await run(mpd, more)).findings.map((f) => `${f.level} ${f.rule}`))];
const has = async (mpd, finding, more) => (await levels(mpd, more)).includes(finding);
const link = (kind, to) => `<SupplementalProperty schemeIdUri="urn:mpeg:dash:period-${kind}:2015" value="${to}"/>`;
const c1 = (options = {}) => period('c1', 0, 10, set('video', { id: 'v', ...options }));

test('links between Periods', async () => {
  const back = (extra, options = {}) => after({ id: 'v', extra, ...options });
  const wrong = 'risky period-link';
  assert.deepEqual(await levels(vod(c1(), ad(), back(link('continuity', 'c1')))), [], 'media time goes on where it stopped');
  assert.deepEqual(await levels(vod(c1(), ad(), back(link('connectivity', 'c1'), { pto: 14, t: 14, start: 8 }))), [], 'live replacement skips the break');
  assert.ok(await has(vod(c1(), ad(), back(link('continuity', 'c1'), { pto: 14, t: 14, start: 8 })), wrong), 'a jump is not continuous');
  assert.ok(await has(vod(c1(), ad(), back(link('continuity', 'c1') + link('connectivity', 'c1'))), wrong));
  assert.ok(await has(vod(c1(), ad(), back(link('continuity', 'gone'))), wrong));
  assert.ok(await has(vod(c1(), ad(), back(link('continuity', 'c2'))), wrong), 'itself');
  assert.ok(await has(vod(c1(), ad(), back(link('continuity', 'c1')).replace('Representation id="video"', 'Representation id="other"')), wrong));
  assert.ok(await has(vod(c1(), ad(), after({ extra: link('continuity', 'c1') })), 'note period-link'), 'no id to match');
  assert.ok(!await has(live(24, ad(), back(link('continuity', 'c1'))), wrong, { now: 24 }), 'old Periods leave a live manifest');
});

test('the clock of a live stream', async () => {
  const at = (start, published) => live(published, period('c', start, null, set('video', { n: 5 })));
  const off = 'broken live-clock-off';
  assert.ok(!await has(at(1000, 1010), off));
  assert.ok(await has(at(4600, 1010), 'risky live-clock-off'), 'an hour ahead, for one of two reasons');
  assert.ok(await has(at(4600, 1010), 'note live-clock-off', { now: 4612 }), 'only publishTime is old');
  const shifted = at(4600, 1010).replace('availabilityStartTime="1970-01-01T00', 'availabilityStartTime="1970-01-01T07');
  assert.ok(await has(shifted, off, { now: 4612 }), 'local time that is marked as UTC');
  assert.ok(!await has(live(10, period('a', 0, 5000, set('video', { n: 2500 })), period('b', 5000, null, set('video', { n: 5 }))), off), 'all prepared, from the start');
  assert.ok(await has(at(1000, 4610), 'risky live-clock-off'), 'an hour behind');
  const fixed = live(4610, period('c', 0, null, set('video', { timeline: false })));
  assert.deepEqual((await levels(fixed)).filter((f) => f.includes('clock-off')), [], 'segments without written times');
});

test('nothing after the last ad', async () => {
  const ended = (published) => live(published, before(), ad());
  assert.ok(await has(ended(40), 'broken nothing-after-break'));
  assert.ok(!await has(ended(18), 'broken nothing-after-break'), 'the update can still come');
  assert.ok(!await has(live(40, before(), ad(), period('c2', 14, null, set('video', { pto: 10, t: 10, start: 6, n: 13 }))), 'broken nothing-after-break'));
  assert.ok(!await has(ended(40).replace(' minimumUpdatePeriod="PT2S"', ''), 'broken nothing-after-break'), 'the stream is over');
});

test('audio far behind video at the live edge', async () => {
  const at = (n) => live(60, period('c', 0, null, set('video', { n: 30 }), set('audio', { n })));
  assert.ok(await has(at(18), 'broken tracks-out-of-step'));
  assert.ok(!await has(at(28), 'broken tracks-out-of-step'));
});

test('times in years or months', async () => {
  const start = (text) => vod(before(), ad().replace('duration="PT4S"', `duration="${text}"`), after());
  assert.ok(await has(start('P1M'), 'risky duration-in-months'));
  assert.deepEqual(await levels(start('P0Y0M0DT0H0M4S')), []);
});

test('a live ad that is fetched when playback gets there', async () => {
  const remote = (when) => live(16, before(), `<Period id="ad" start="PT10S" duration="PT4S" xlink:href="https://ads.example/pod" xlink:actuate="${when}"/>`);
  assert.ok(await has(remote('onRequest'), 'risky remote-period-in-live', { now: 16 }));
  assert.ok(!await has(remote('onLoad'), 'risky remote-period-in-live', { now: 16 }));
});

test('content that loses its protection after the break', async () => {
  const extra = '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" default_KID="11111111-2222-3333-4444-555555555555"/>';
  const rule = 'broken encryption-not-signaled';
  assert.ok(await has(vod(period('c1', 0, 10, set('video', { extra })), ad(), after()), rule));
  assert.ok(!await has(vod(period('c1', 0, 10, set('video', { extra })), ad(), after({ extra })), rule), 'a clear ad has other files');
});

test('a plain subtitle file with an offset', async () => {
  const subs = (base) => `<AdaptationSet contentType="text" mimeType="text/vtt"><Representation id="s" bandwidth="1"><BaseURL>s.vtt</BaseURL>${base}</Representation></AdaptationSet>`;
  assert.ok(await has(vod(before(subs('<SegmentBase timescale="1" presentationTimeOffset="5"/>'))), 'risky text-offset-ignored'));
  assert.ok(!await has(vod(before(subs(''))), 'risky text-offset-ignored'));
});

test('content with the asset id of the ad', async () => {
  const asset = (p, id) => p.replace(/(<Period[^>]*>)/, `$1<AssetIdentifier schemeIdUri="urn:x" value="${id}"/>`);
  const rule = 'risky asset-id-mixed-up';
  assert.ok(await has(vod(asset(before(), 'show'), asset(ad(), 'ad'), asset(after(), 'ad')), rule));
  assert.ok(!await has(vod(asset(before(), 'show'), asset(ad(), 'ad'), asset(after(), 'show')), rule));
  assert.ok(!await has(vod(asset(before(), 'show'), asset(ad(), 'ad'), asset(after(), 'next show')), rule), 'a channel plays many programs');
});

test('two ads with the same addresses', async () => {
  const pair = (d) => vod(before(), ad(), period('ad2', 14, 2 * d, set('video', { media: 'ad', n: 2, d })), period('c2', 14 + 2 * d, 10, set('video', { pto: 10, t: 10, start: 6 })));
  assert.ok(await has(pair(3), 'broken ads-share-address'));
  assert.ok(!await has(pair(2), 'broken ads-share-address'), 'the same ad can play twice');
  const timed = (p) => p.replace('$Number$', '$Time$');
  assert.ok(!await has(vod(timed(before()), ad(), timed(after({ pto: undefined, n: 4, start: 1 }))), 'broken ads-share-address'), 'other times are other files');
});

test('MPEG-TS ads in MP4 content', async () => {
  const typed = (p, mime) => p.replace('contentType="video"', `contentType="video" mimeType="${mime}"`);
  const rule = 'risky container-change';
  assert.ok(await has(vod(typed(before(), 'video/mp4'), typed(ad(), 'video/mp2t'), typed(after(), 'video/mp4')), rule));
  assert.ok(!await has(vod(typed(before(), 'video/mp4'), typed(ad(), 'video/mp4'), typed(after(), 'video/mp4')), rule));
});

test('a new Period under the old publishTime', async () => {
  const older = live(16, before());
  const newer = live(16, before(), ad());
  assert.ok(await has(newer, 'risky update-same-publish-time', { older, now: 16 }));
  assert.ok(!await has(newer, 'risky update-same-publish-time', { older: sooner(older), now: 16 }));
});

test('event ids that start again in every ad', async () => {
  const events = (scheme, ...texts) => `<EventStream schemeIdUri="${scheme}" timescale="1">${texts.map((t) => `<Event id="1" presentationTime="${t.length}">${t}</Event>`).join('')}</EventStream>`;
  const two = (a, b) => vod(before(a), ad({}, b), after());
  assert.ok(await has(two(events('urn:x:tracking', 'a'), events('urn:x:tracking', 'b')), 'note event-id-reused'));
  assert.ok(await has(two(events('urn:x:tracking', 'a', 'bb'), ''), 'risky event-id-reused'));
});

test('a video list that runs past the end of the last Period', async () => {
  const p = period('c', 0, 40, set('video', { n: 50 }), set('audio', { n: 20 }));
  assert.ok(!await has(live(60, p), 'broken tracks-out-of-step'));
});

test('a break that is replaced only in part', async () => {
  const signal = cue(segmentation(7, 0x34, 8), 'id="7" duration="8"');
  const rule = 'risky break-length-mismatch';
  assert.ok(await has(vod(before(), ad({}, signal), after()), rule), 'content stopped and came back too soon');
  assert.ok(!await has(vod(before(), ad({}, signal), after({ pto: 14, t: 14, start: 8 })), rule), 'the channel goes on with its own spot');
});

test('a return cue with the id of its break', async () => {
  const mpd = (second) => vod(before(), ad({}, cue(spliceInsert(7, true), 'id="7"')), after({}, cue(second, 'id="7"')));
  assert.ok(await has(mpd(spliceInsert(7, false)), 'note event-id-reused'));
  assert.ok(await has(mpd(spliceInsert(8, true)), 'risky event-id-reused'));
  const later = mpd(spliceInsert(7, false)).replace('</MPD>', `${period('c3', 24, 10, cue(spliceInsert(9, true), 'id="7"'), set('video', { pto: 20, t: 20, start: 11 }))}</MPD>`);
  assert.match((await run(later)).findings.find((f) => f.rule === 'event-id-reused').message, /in Period 4/, 'the real mistake, not the pair');
});
