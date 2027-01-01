// Manifests and media from strangers must not hang the checker, crash it, or
// make it send, open or print what it should not.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../src/index.js';
import { main } from '../src/cli.js';
import { makeLoad } from '../src/node-load.js';
import { readBody } from '../src/body.js';
import { isCutOff, parseInit, parseSegment } from '../src/bmff.js';
import { fillTemplate } from '../src/mpd.js';
import { parseXml } from '../src/xml.js';
import { formatMarkdown, formatText } from '../src/report.js';
import { forJson, forMarkdown, forTerminal, redactUrl } from '../src/text.js';
import { emptyBox, run, rules, stream } from './helpers.js';

const ok = { status: 200, bytes: emptyBox };
const single = (template, { base = 'https://cdn.example/', id = 'p', attrs = '' } = {}) => `<MPD type="static" mediaPresentationDuration="PT10S" ${attrs}><Period id="${id}" duration="PT10S"><BaseURL>${base}</BaseURL><AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate initialization="i.mp4" ${template}</SegmentTemplate><Representation codecs="avc1.4d401f" id="v" bandwidth="1"/></AdaptationSet></Period></MPD>`;
const timeline = (s, more = 'timescale="1" media="$Number$.m4s"') => single(`${more}><SegmentTimeline>${s}</SegmentTimeline>`);

async function cli(...args) {
  const out = [];
  const err = [];
  const code = await main(args, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
}
/** A server whose answers and log the test controls. */
async function serve(t, answer) {
  const log = [];
  const server = createServer((req, res) => { log.push({ path: req.url, token: req.headers['x-token'] }); answer(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { log, host: `127.0.0.1:${server.address().port}`, url: `http://127.0.0.1:${server.address().port}` };
}

test('a short manifest cannot ask for endless work', { timeout: 20000 }, async () => {
  const cases = [
    timeline('<S t="0" d="1" r="60000000"/>'),
    timeline('<S t="0" d="1" r="Infinity"/>'),
    timeline('<S t="0" d="1" r="5000000000"/>'),
    timeline('<S t="0" d="1" r="1e300"/>'),
    single('timescale="1" duration="1" media="$Number%0400000000d$.m4s">'),
    single('timescale="10000000" duration="1" media="$Number$.m4s">'),
    `<MPD ${'a'.repeat(300000)}><Period/></MPD>`,
    `<MPD ${'a '.repeat(150000)}><Period/></MPD>`,
    `<MPD type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" timeShiftBufferDepth="PT1S"><Period id="p" start="PT0S"><AdaptationSet contentType="video"><SegmentTemplate timescale="1000000" media="https://x/$Number$"><SegmentTimeline><S t="0" d="1" r="900000000000000"/></SegmentTimeline></SegmentTemplate><Representation codecs="avc1.4d401f" id="v"/></AdaptationSet></Period></MPD>`,
  ];
  for (const text of cases) {
    let asked = 0;
    const started = performance.now();
    await run(text, { now: 1.7e9, older: text, load: async () => { asked++; return ok; } });
    assert.ok(performance.now() - started < 2000, text.slice(0, 200));
    assert.ok(asked <= 200);
  }
});

test('comparing two updates with huge timelines ends', { timeout: 5000 }, async () => {
  const wrap = (s) => timeline(s).replace('type="static"', 'type="dynamic"');
  await run(wrap('<S t="0" d="1" r="60000000"/>'), { older: wrap('<S t="0" d="1" r="60000001"/>') });
});

test('deep nesting is refused, not a crash', async () => {
  await assert.rejects(run(`<MPD><Period>${'<a>'.repeat(200000)}`), /nested more than/);
});

test('attributes and entities are read as before', () => {
  const node = parseXml(`<a x="1" y = '2>"' flag z:q="&lt;&constructor;&#65;" xmlns:z="u"/>`);
  assert.deepEqual({ ...node.attrs }, { x: '1', y: '2>"', q: '<&constructor;A' });
});

test('times past 2^53 keep every digit', async () => {
  const start = 17666208001234567n;
  const real = Array.from({ length: 5 }, (_, i) => `${start + 20000001n * BigInt(i)}`);
  for (const s of [`<S t="${start}" d="20000001" r="4"/>`, `<S t="${start}" d="20000001"/>${'<S d="20000001"/>'.repeat(4)}`]) {
    const text = timeline(s, `timescale="10000000" presentationTimeOffset="${start}" media="$Time$"`);
    const asked = [];
    const report = await run(text, { load: async (url) => { if (!url.endsWith('mp4')) asked.push(url.split('/').pop()); return ok; } });
    assert.deepEqual(asked.sort(), real);
    assert.equal(report.verdict, 'clean');
  }
  assert.match((await run(timeline(`<S t="${start}" d="20000001" r="4"/>`, 'timescale="10000000" media="$Time$"'))).findings[0].fix, new RegExp(`"${start}"`));
});

test('a window that slides past 2^53 is not a rewrite', async () => {
  const start = 17666208001234567n;
  const at = (first) => timeline(`<S t="${start + 20000001n * BigInt(first)}" d="20000001" r="9"/>`, `timescale="10000000" presentationTimeOffset="${start}" media="$Time$"`).replace('type="static"', 'type="dynamic"');
  for (const n of [1, 3, 5]) assert.ok(!(await rules(at(n), { older: at(0) })).includes('update-rewrote-media'), `${n}`);
  assert.ok((await rules(at(1).replace(/<S t="(\d+)"/, (a, t) => `<S t="${BigInt(t) + 1n}"`), { older: at(0) })).includes('update-rewrote-media'));
});

const box = (type, ...body) => { const b = Buffer.concat(body); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8); h.write(type, 4); return Buffer.concat([h, b]); };
const u32 = (...n) => { const b = Buffer.alloc(4 * n.length); n.forEach((x, i) => b.writeUInt32BE(x, 4 * i)); return b; };

test('a sample count is not believed', () => {
  const segment = (flags, count, duration) => new Uint8Array(box('moof', box('traf', box('tfhd', u32(8, 1, duration)), box('tfdt', u32(0, 0)), box('trun', u32(flags, count)))));
  assert.equal(parseSegment(segment(0, 4000000000, 2)).duration, 8000000000);
  assert.throws(() => parseSegment(segment(0x100, 4000000000, 2)), /sample table/);
});

test('media cut at any point never crashes the check, and is reported', async () => {
  const init = new Uint8Array(readFileSync(stream('media/content/0-init.mp4')));
  const text = timeline('<S t="0" d="5" r="1"/>');
  const firstBox = new DataView(init.buffer).getUint32(0);
  assert.ok(!isCutOff(init));
  for (let n = 8; n < init.length; n += 3) {
    // Right after a whole box, nothing shows that more should follow.
    if (n >= firstBox && n < firstBox + 8) continue;
    assert.ok(isCutOff(init.slice(0, n)), `${n}`);
    const found = await rules(text, { load: async (url) => (url.endsWith('mp4') ? { status: 200, bytes: init.slice(0, n) } : ok) });
    assert.ok(found.includes('segment-unreadable'), `${n}`);
  }
  let nested = Buffer.alloc(0);
  for (let i = 0; i < 100; i++) nested = box('moov', nested);
  assert.throws(() => parseInit(new Uint8Array(nested)), /nested/);
});

test('headers go to the server of the manifest only', async (t) => {
  const media = await serve(t, (req, res) => { res.statusCode = 403; res.end(); });
  const site = await serve(t, (req, res) => {
    if (req.url === '/a.mpd') return res.end(single('timescale="1" duration="5" media="$Number$.m4s">', { base: `${media.url}/` }));
    res.writeHead(302, { location: `${media.url}/moved` }).end();
  });
  const { out, err } = await cli(`${site.url}/a.mpd`, '--header', 'X-Token: S');
  assert.equal(site.log[0].token, 'S');
  assert.ok(media.log.length && media.log.every((x) => x.token === undefined));
  assert.match(err, /was not sent to 127/);
  assert.doesNotMatch(out, /segment-missing/);
  await cli(`${site.url}/redirect`, '--header', 'X-Token: S');
  assert.equal(media.log.at(-1).path, '/moved');
  assert.equal(media.log.at(-1).token, undefined);
  await cli(`${site.url}/a.mpd`, '--header', 'X-Token: S', '--header-host', media.host);
  assert.equal(media.log.at(-1).token, 'S');
});

test('only a local manifest may open local files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adbreak-'));
  writeFileSync(join(dir, 'i.mp4'), emptyBox);
  const text = (base) => single('timescale="1" duration="5" media="$Number$.m4s">', { base });
  const site = await serve(t, (req, res) => res.end(text(`file://${dir}/`)));
  const remote = JSON.parse((await cli(`${site.url}/a.mpd`, '--json')).out);
  assert.deepEqual([remote.filesOpened, remote.findings], [0, []]);
  assert.match(remote.notChecked.join(), /itself a local file/);
  writeFileSync(join(dir, 'a.mpd'), text('./'));
  assert.ok(JSON.parse((await cli(join(dir, 'a.mpd'), '--json')).out).filesOpened > 0);

  const { load } = makeLoad({ manifest: `file://${dir}/a.mpd` });
  if (process.platform !== 'win32') await assert.rejects(load('file:///dev/zero'), /regular file/);
  await assert.rejects(load('file://server/share/x'), /another computer/);
  assert.equal((await load(`file://${dir}/i.mp4`, '0-99999999999999')).bytes.length, 8);
  assert.equal((await load(`file://${dir}/none`)).status, 404);
});

test('a public manifest cannot reach private addresses', async () => {
  const addresses = { 'cdn.example': '93.184.215.14', 'inside.example': '10.0.0.5', 'corp.example': '10.0.0.6' };
  const lookup = async (host) => [{ address: addresses[host] }];
  const open = (input, more) => makeLoad({ manifest: input, lookup, fetch: async (url) => (url.endsWith('/hop') ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }) : new Response('x')), ...more }).load;
  const load = open('https://cdn.example/a.mpd');
  for (const url of ['http://169.254.169.254/x', 'http://127.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[64:ff9b:1::1]/', 'http://[2002:a00:1::1]/', 'http://[::10.0.0.1]/', 'https://inside.example/', 'https://cdn.example/hop']) await assert.rejects(load(url), /private address/, url);
  for (const url of ['https://cdn.example/1', 'http://[64:ff9b::5db8:d70e]/', 'http://[2002:5db8:d70e::1]/', 'http://[2606:4700::1]/']) assert.equal((await load(url)).status, 200, url);
  assert.equal((await open('https://corp.example/a.mpd')('https://inside.example/')).status, 200);
  assert.equal((await open('https://cdn.example/a.mpd', { allowPrivate: true })('https://inside.example/')).status, 200);
});

test('a response stops at its limit', async (t) => {
  await assert.rejects(readBody(new Response('x'.repeat(100)), undefined, 50), /larger than/);
  assert.equal((await readBody(new Response('0123456789'), '2-4')).toString(), '50,51,52');
  assert.equal((await readBody(new Response('234567', { status: 206 }), '2-4')).toString(), '50,51,52');
  await assert.rejects(readBody(new Response('x'), 'a\r\nb'), /not valid/);
  const bomb = gzipSync(Buffer.alloc(200e6));
  const site = await serve(t, (req, res) => { res.setHeader('content-encoding', 'gzip'); res.end(bomb); });
  await assert.rejects(makeLoad({ manifest: site.url }).load(`${site.url}/x`), /larger than 64 MB/);
});

test('text from the manifest cannot steer a terminal, a CI log or Markdown', async () => {
  const id = '&#27;]0;x&#7;&#155;31m&#10;::error::x ##[error]y ![i](https://evil.example/t.png) @someone &#x202e;';
  const report = await run(`<MPD type="static"><Period id="${id}" duration="PT1S"/><Period id="${id}" duration="PT1S"/></MPD>`);
  const text = formatText(report);
  assert.doesNotMatch(text, /[^\n\P{Cc}]|\u202e|^\s*::|##\[/mu);
  const markdown = formatMarkdown(report);
  assert.doesNotMatch(markdown, /!\[|@someone|[^`]https:\/\/evil/);
  assert.doesNotMatch(forJson(JSON.stringify(report)), /[\x7f-\x9f\u202e]/);
  assert.deepEqual(JSON.parse(forJson(JSON.stringify(report))), JSON.parse(JSON.stringify(report)));
  assert.equal(forTerminal('a\r\nb'), 'a b');
  assert.equal(forMarkdown('<S> at https://a.example/x_y.m4s.'), '\\<S> at `https://a.example/x_y.m4s`.');
});

test('tokens stay out of every report format', async () => {
  const text = single('timescale="1" duration="5" media="$Number$.m4s?tok=SECRET">', { base: 'https://user:SECRET@cdn.example/hdntl=SECRET/' });
  const report = await run(text, { url: 'https://x.example/m.mpd?token=SECRET', load: async () => ({ status: 403, bytes: new Uint8Array() }) });
  assert.equal(report.findings[0].rule, 'segment-missing');
  for (const s of [formatText(report), formatMarkdown(report), JSON.stringify(report)]) assert.doesNotMatch(s, /SECRET/);
  assert.equal(redactUrl('https://a.example/v/video_1080p_segment-000012.m4s'), 'https://a.example/v/video_1080p_segment-000012.m4s');
  assert.equal(redactUrl('https://a.example/s/0f8fad5b-d9cb-469f-a165-70867728950e/1.m4s;jsessionid=9?x#y'), 'https://a.example/s/0f8fad.../1.m4s;...?...');
  assert.equal(redactUrl('ad/1.m4s?x=1'), 'ad/1.m4s?...');
  assert.equal(redactUrl('https://a.example/1.m4s%3Ftoken%3DSECRET'), 'https://a.example/1.m4s%3F...');
  assert.equal(redactUrl('https://a.example/v.ism/QualityLevels(128000)/Fragments(audio=0)'), 'https://a.example/v.ism/QualityLevels(128000)/Fragments(audio=0)');
});

// An access list inside the token has slashes of its own, so the token spans several path segments.
for (const acl of ['/*', '/live/*', '/a/*!/b/*', '%2f*', '/v/a+b,c$']) {
  test(`a token with the access list ${acl} stays out of the report`, async () => {
    const token = `hdnts=exp=1999999999~acl=${acl}~hmac=SECRET`;
    assert.doesNotMatch(redactUrl(`https://cdn.example/${token}/v/1.m4s`), /SECRET/);
    assert.match(redactUrl(`https://cdn.example/${token}/v/1.m4s`), /\/v\/1\.m4s$/);
    const text = single('timescale="1" duration="5" media="$Number$.m4s">', { base: `https://cdn.example/${token}/` });
    const report = await run(text, { url: `https://x.example/${token}/m.mpd`, load: async () => ({ status: 403, bytes: new Uint8Array() }) });
    assert.equal(report.findings[0].rule, 'segment-missing');
    for (const s of [formatText(report), formatMarkdown(report), JSON.stringify(report)]) assert.doesNotMatch(s, /SECRET/);
  });
}

test('a token in a remote Period address stays out of the report', async () => {
  const token = 'hdnts=exp=1999999999~acl=/*~hmac=SECRET';
  const text = single('timescale="1" duration="5" media="$Number$.m4s">').replace('<Period', `<Period xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://ads.example/${token}/p.xml"`);
  const report = await run(text);
  assert.ok(report.findings.some((f) => f.rule === 'remote-period'));
  assert.doesNotMatch(JSON.stringify(report), /SECRET/);
});

test('exit code 2 means the check did not run', async (t) => {
  const site = await serve(t, (req, res) => res.end('<MPD>'));
  assert.equal((await cli(site.url)).code, 2);
  assert.equal((await cli('http://')).code, 2);
  t.mock.method(JSON, 'stringify', () => { throw new Error('boom'); });
  const broken = await cli(new URL('../streams/missing-offset/broken.mpd', import.meta.url).href, '--json');
  assert.equal(broken.code, 2);
  assert.match(broken.err, /checker itself failed.*boom/);
});

test('--refresh does not follow a Location to a local file', async (t) => {
  const site = await serve(t, (req, res) => res.end('<MPD type="dynamic" minimumUpdatePeriod="PT2S"><Location>file:///etc/hostname</Location><Period id="1" start="PT0S"/></MPD>'));
  const { code, err } = await cli(`${site.url}/a.mpd`, '--refresh');
  assert.equal(code, 2);
  assert.match(err, /cannot be opened: file:/);
});

test('an older local file does not open the disk to a remote manifest', async () => {
  const { load } = makeLoad({ manifest: 'https://pub.example/m.mpd', others: ['file:///tmp/old.mpd'] });
  await assert.rejects(load('file:///etc/hostname'), /itself a local file/);
  await assert.rejects(makeLoad({ others: ['file:///tmp/old.mpd'] }).load('file:///etc/hostname'), /itself a local file/);
});

test('files refused for their size count toward the total', async () => {
  let asked = 0;
  const load = async () => {
    asked++;
    throw new Error('large', { cause: { bytesRead: 64e6 } });
  };
  await run(timeline('<S t="0" d="1" r="199"/>', 'timescale="20" media="$Number$.m4s"'), { load });
  assert.ok(asked < 30, `${asked}`);
  const error = await readBody(new Response('x'.repeat(100)), undefined, 50).catch((e) => e);
  assert.equal(error.bytesRead, 100);
});

test('a long list of renditions is read once, not once for each', async () => {
  const reps = Array.from({ length: 60000 }, (_, i) => `<Representation codecs="avc1.4d401f" id="${i}"><SegmentTemplate media="$Q$" duration="2"/></Representation>`).join('');
  const started = Date.now();
  assert.deepEqual(await rules(`<MPD type="static" mediaPresentationDuration="PT9S"><Period id="a" start="PT0S" duration="PT9S"><AdaptationSet contentType="video">${reps}</AdaptationSet></Period></MPD>`), ['template-address']);
  assert.ok(Date.now() - started < 15000);
});

test('track lists that only look equal do not crash the comparison', async () => {
  const live = (sets) => `<MPD type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z"><Period id="a" start="PT0S">${sets.map((id) => `<AdaptationSet id="${id}" contentType="video"><Representation codecs="avc1.4d401f" id="v"/></AdaptationSet>`).join('')}</Period></MPD>`;
  for (const [older, newer] of [[[], ['']], [[''], []], [['1,2'], ['1', '2']], [['1', '2'], ['1,2']]]) {
    const { findings } = await check({ text: live(newer), older: live(older), now: 0 });
    assert.ok(findings.some((f) => f.rule === 'update-changed-tracks'), JSON.stringify([older, newer]));
  }
});

test('a long template or id is not copied in full for every rendition', async () => {
  const many = (attrs, n, id = '') => check({ text: `<MPD type="static" mediaPresentationDuration="PT9S"><Period id="a" start="PT0S" duration="PT9S"><SegmentTemplate duration="1" ${attrs}/><AdaptationSet contentType="video">${Array.from({ length: n }, (_, i) => `<Representation codecs="avc1.4d401f" id="${id}${i}"/>`).join('')}</AdaptationSet></Period></MPD>` });
  const long = 'x'.repeat(2e6);
  const started = Date.now();
  const reports = [
    await many(`media="${long}$RepresentationID$$Number$" initialization="i"`, 4000),
    await many(`media="$RepresentationID$$Number$" initialization="${long}$RepresentationID$"`, 4000),
    await many(`media="${'$RepresentationID$'.repeat(5000)}$Number$" initialization="i"`, 2000, 'y'.repeat(2000)),
  ];
  assert.ok(Date.now() - started < 5000);
  // An address that was cut says nothing about the ones that are not.
  for (const r of reports) assert.deepEqual(r.findings, []);
  assert.ok(fillTemplate('$RepresentationID$'.repeat(200), { id: long }).length <= 4096);
});

test('a timeline that many tracks inherit is worked out once', async () => {
  const s = Array.from({ length: 10000 }, (_, i) => `<S t="${i * 2}" d="1"/>`).join('\n');
  const sets = Array.from({ length: 1000 }, (_, i) => `<AdaptationSet id="${i}" contentType="${i % 2 ? 'audio' : 'video'}"><Representation codecs="avc1.4d401f" id="${i}"/></AdaptationSet>`).join('');
  const started = Date.now();
  const report = await check({ text: `<MPD type="static" mediaPresentationDuration="PT20000S"><Period id="a" start="PT0S" duration="PT20000S"><SegmentTemplate timescale="1" media="$RepresentationID$/$Number$" initialization="i"><SegmentTimeline>${s}</SegmentTimeline></SegmentTemplate>${sets}</Period></MPD>` });
  assert.ok(Date.now() - started < 5000);
  const hole = report.findings.find((f) => f.rule === 'timeline-hole');
  assert.deepEqual([hole.tracks, hole.also.length], [['video', 'audio'], 499]);
  assert.ok(report.notChecked.some((n) => n.startsWith('Every gap and overlap. Only the 500 longest')));
});

test('tracks that share a timeline keep an offset and a Period end of their own', async () => {
  const set = (type, pto) => `<AdaptationSet contentType="${type}"><SegmentTemplate presentationTimeOffset="${pto}"/><Representation codecs="avc1.4d401f" id="${type}"/></AdaptationSet>`;
  const { findings, periods } = await check({ text: `<MPD type="static" mediaPresentationDuration="PT10S"><Period id="a" start="PT0S" duration="PT10S"><SegmentTemplate timescale="1" media="$RepresentationID$/$Number$" initialization="i"><SegmentTimeline><S t="100" d="2" r="-1"/></SegmentTimeline></SegmentTemplate>${set('video', 100)}${set('audio', 96)}</Period></MPD>` });
  assert.deepEqual(periods[0].tracks.map((t) => [t.start, t.end]), [[0, 10], [4, 10]]);
  assert.deepEqual(findings.map((f) => [f.rule, f.tracks]), [['offset-mismatch', ['audio']]]);
});
