import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { check, InputError } from '../src/index.js';
import { formatMarkdown, formatText, headline } from '../src/report.js';
import { main } from '../src/cli.js';
import { parseAttributes, parseDate } from '../src/hls.js';
import { rulesOf, segmentation } from './helpers.js';

const HEAD = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n';
const SEGMENTS = '#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts\n';
const range = (more, id = 'a') => `#EXT-X-DATERANGE:ID="${id}",START-DATE="2026-01-01T00:00:06Z"${more ? `,${more}` : ''}\n`;
const media = (...lines) => HEAD + lines.join('') + SEGMENTS;
const master = (...names) => `#EXTM3U\n${names.map((n) => `#EXT-X-STREAM-INF:BANDWIDTH=1\n${n}\n`).join('')}`;
const server = (files) => {
  const asked = [];
  const load = async (url) => {
    asked.push(url);
    if (files[url] instanceof Error) throw files[url];
    return { status: files[url] === undefined ? 404 : 200, bytes: new TextEncoder().encode(files[url] ?? ''), url };
  };
  return { asked, load };
};
const URL_ = 'https://x.test/main.m3u8';

test('dates and attributes', () => {
  assert.equal(parseDate('1970-01-01T00:00:01.5Z'), 1.5);
  assert.equal(parseDate('1970-01-01T01:00:00+01:00'), 0);
  assert.equal(parseDate('1970-01-01T00:00:00-0130'), 5400);
  assert.equal(parseDate('1970-01-01T00:00:10'), 10);
  for (const bad of ['2026-02-30T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01', '', undefined]) assert.equal(parseDate(bad), undefined);
  assert.deepEqual(parseAttributes('A="x,y",B=2,junk,C="open', 1).map((a) => [a.name, a.value]), [['A', 'x,y'], ['B', '2'], ['C', 'open']]);
});

test('a playlist without ad markers says so, and one with a correct break is clean', async () => {
  assert.match(headline(await check({ text: media() })), /No ad markers found/);
  assert.match(headline(await check({ text: media(range('DURATION=6')) })), /None of the faults/);
  assert.deepEqual(rulesOf(await check({ text: `\uFEFF${media(range('DURATION=6')).replaceAll('\n', '\r\n')}` })), []);
});

test('a multivariant playlist: shared faults are one finding, and what could not be read is named', async () => {
  const bad = media(range('DURATION=x'));
  const files = { 'https://x.test/1.m3u8': bad, 'https://x.test/2.m3u8': bad, 'https://x.test/web.m3u8': '<html>secret</html>', 'https://x.test/down.m3u8': new Error('no answer') };
  const { asked, load } = server(files);
  const report = await check({ text: master('1.m3u8', '2.m3u8', '1.m3u8', 'web.m3u8', 'down.m3u8', 'gone.m3u8', '{$cdn}/3.m3u8'), url: URL_, load });
  assert.deepEqual(rulesOf(report), ['daterange-duration-format']);
  assert.deepEqual([report.findings[0].file, report.findings[0].alsoIn], ['1.m3u8', ['2.m3u8']]);
  assert.equal(asked.length, 5);
  assert.match(report.notChecked.join(), /4 of the named playlists that could not be read/);
  assert.match(formatText(report), /1\.m3u8, line 4, and in 1 more playlist/);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
});

test('the breaks of two variants are compared', async () => {
  const files = { 'https://x.test/1.m3u8': media(range('DURATION=6'), range('DURATION=6', 'b')), 'https://x.test/2.m3u8': media(range('DURATION=5')) };
  const report = await check({ text: master('1.m3u8', '2.m3u8'), url: URL_, load: server(files).load });
  assert.deepEqual(rulesOf(report).sort(), ['variant-daterange-differs', 'variant-missing-daterange']);
});

test('without an address nothing is opened, and asset lists are never requested', async () => {
  const alone = await check({ text: master('1.m3u8') });
  assert.match(headline(alone), /none of them could be checked/);
  assert.match(alone.notChecked.join(), /address is needed/);
  const { asked, load } = server({});
  const report = await check({ text: media(range('CLASS="com.apple.hls.interstitial",X-ASSET-LIST="https://ads.test/list"')), url: URL_, load });
  assert.deepEqual(asked, []);
  assert.match(report.notChecked.join(), /can count as an ad request/);
});

test('at most 40 playlists are opened', async () => {
  const { asked, load } = server({});
  const report = await check({ text: master(...Array.from({ length: 60 }, (_, i) => `${i}.m3u8`)), url: URL_, load });
  assert.equal(asked.length, 40);
  assert.match(report.notChecked.join(), /20 playlists over the limit/);
});

test('a playlist token with a wildcard stays out of the report', async () => {
  const address = 'https://cdn.other.test/hdnts=exp=1999999999~acl=/*~hmac=SECRET/1.m3u8';
  const broken = HEAD + range('CLASS="com.apple.hls.interstitial"') + SEGMENTS;
  const found = await check({ text: master(address), url: URL_, load: async () => ({ status: 200, bytes: new TextEncoder().encode(broken) }) });
  assert.ok(rulesOf(found).includes('interstitial-without-asset'));
  const missing = await check({ text: master(address), url: URL_, load: server({}).load });
  assert.match(JSON.stringify(missing), /could not be read/);
  for (const r of [found, missing]) for (const s of [formatText(r), formatMarkdown(r), JSON.stringify(r)]) assert.doesNotMatch(s, /SECRET/);
});

test('break length is never added up from segment durations', async () => {
  const cue = '#EXT-X-CUE-OUT:DURATION=6\n#EXTINF:6,\n1.ts\n#EXTINF:6,\n2.ts\n#EXTINF:6,\n3.ts\n#EXTINF:6,\n4.ts\n#EXT-X-CUE-IN\n';
  assert.deepEqual(rulesOf(await check({ text: HEAD + cue + SEGMENTS })), []);
  const dated = `${HEAD}${cue}#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:24Z\n${SEGMENTS}`;
  assert.deepEqual(rulesOf(await check({ text: dated })), ['cue-out-length']);
});

test('text from a playlist cannot act in a report, and tokens in addresses stay out', async () => {
  const text = media(range('DURATION=[x](y)<img>\u202e', '\u001b[31m@someone'));
  const report = await check({ text });
  assert.equal(report.findings.length, 1);
  assert.doesNotMatch(formatText(report), /\u001b|\u202e/);
  assert.doesNotMatch(formatMarkdown(report), /(?<!\\)\[x\]|(?<!\\)<img/);
  const token = 'abcdefabcdefabcdefabcdefabcdefabcdef';
  const failed = await check({ text: master(`https://x.test/${token}/1.m3u8?key=${token}`), url: URL_, load: server({}).load });
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(token));
  const ad = (n) => range(`CLASS="com.apple.hls.interstitial",X-ASSET-URI="https://a.test/${n}?t=secret"`);
  const changed = await check({ text: media(ad(1), ad(2)) });
  assert.deepEqual(rulesOf(changed), ['daterange-conflict']);
  assert.doesNotMatch(JSON.stringify(changed), /secret/);
});

test('long variables, long lists and absurd numbers stay small', async () => {
  const define = `#EXT-X-DEFINE:NAME="v",VALUE="${'x'.repeat(4096)}"\n`;
  const uses = '{$v}'.repeat(1000);
  const { asked, load } = server({});
  const many = Array.from({ length: 100 }, (_, i) => `${i}.m3u8`);
  const long = await check({ text: master(uses, ...many, '0.m3u8').replace('#EXTM3U\n', `#EXTM3U\n${define}`), url: URL_, load });
  assert.equal(asked.length, 39);
  assert.match(long.notChecked.join(' '), /too long, or has a variable/);
  assert.match(long.notChecked.join(' '), /61 playlists over the limit/);

  const uri = (value) => range(`CLASS="com.apple.hls.interstitial",X-ASSET-URI="${value}"`);
  assert.deepEqual(rulesOf(await check({ text: media(define, uri(uses)) })), []);
  assert.deepEqual(rulesOf(await check({ text: media('#EXT-X-DEFINE:NAME="v",VALUE="a.mp4"\n', uri('x/{$v}')) })), ['interstitial-asset-uri']);

  const assets = await check({ text: `{"ASSETS": [${Array(2000).fill('{}').join(',')}]}` });
  assert.equal(assets.findings.length, 1000);
  assert.match(assets.notChecked[0], /^3000 more findings/);

  const out = `#EXT-X-DATERANGE:ID="a",START-DATE="2026-01-01T00:00:01Z",SCTE35-OUT=0xFC\n`;
  const variant = (extinf) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${out}#EXTINF:${extinf},\na.ts\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:06Z\n#EXTINF:6,\nb.ts\n`;
  const files = server({ 'https://x.test/1.m3u8': variant(6), 'https://x.test/2.m3u8': variant('99999999999999999999') });
  const absurd = await check({ text: master('1.m3u8', '2.m3u8'), url: URL_, load: files.load });
  assert.match(absurd.findings.find((f) => f.rule === 'variant-break-start-differs').message, /a time out of range/);
});

test('asset lists', async () => {
  const good = await check({ text: '{"ASSETS": [{"URI": "https://a.test/1.m3u8", "DURATION": 15}]}' });
  assert.match(headline(good), /found in this asset list/);
  assert.match(formatMarkdown(good), /HLS interstitial asset list/);
  for (const [text, message] of [['{', /not valid JSON/], ['{"a": 1}', /not an HLS asset list/], [`{"ASSETS":${'['.repeat(5000)}${']'.repeat(5000)}}`, /nested too deeply/]]) {
    await assert.rejects(check({ text }), (e) => e instanceof InputError && message.test(e.message));
  }
});

test('mixed input is refused', async () => {
  await assert.rejects(check({ text: media(), older: '<MPD/>' }), /not an HLS playlist/);
  await assert.rejects(check({ text: media(), older: master('1.m3u8') }), /earlier version is a multivariant/);
});

const run = async (...args) => {
  const out = [];
  const err = [];
  const code = await main(args, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
};

test('the command reads local playlists, with and without --manifest-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hls-'));
  await writeFile(join(dir, 'main.m3u8'), master('v1.m3u8'));
  await writeFile(join(dir, 'v1.m3u8'), media(range('DURATION=-1')));
  for (const more of [[], ['--manifest-only']]) {
    const { code, out } = await run(join(dir, 'main.m3u8'), ...more);
    assert.equal(code, 1);
    assert.match(out, /daterange-duration-format/);
  }
  const json = JSON.parse((await run(join(dir, 'v1.m3u8'), '--json')).out);
  assert.equal(json.format, 'hls');
  assert.equal((await run(join(dir, 'v1.m3u8'), '--markdown')).out.startsWith('## HLS ad-break check'), true);
});

test('--refresh compares two versions of a media playlist, and refuses a multivariant one', async (t) => {
  let n = 0;
  const web = createServer((req, res) => res.end(req.url === '/main.m3u8' ? master('v.m3u8') : media(range(`DURATION=${++n}`)).replace('DURATION:6', 'DURATION:1')));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => { web.closeAllConnections(); web.close(); });
  const at = `http://127.0.0.1:${web.address().port}`;
  assert.match((await run(`${at}/v.m3u8`, '--refresh')).out, /update-changed-daterange/);
  const refused = await run(`${at}/main.m3u8`, '--refresh');
  assert.equal(refused.code, 2);
  assert.match(refused.err, /needs a media playlist/);
});

test('playlists whose names differ only in a hidden part stay apart', async () => {
  const bad = media(range('DURATION=x'));
  const files = { 'https://x.test/a=1.m3u8': bad, 'https://x.test/a=2.m3u8': bad };
  const report = await check({ text: master('a=1.m3u8', 'a=2.m3u8'), url: URL_, load: server(files).load });
  assert.deepEqual(report.findings.map((f) => [f.file, f.alsoIn]), [['a=...', ['a=... (2)']]]);
});

test('forms that work in the field are not called faults', async () => {
  const cut = (n) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:${n}\n${SEGMENTS}#EXT-X-CUE-IN\n#EXTINF:6,\nc.ts\n#EXT-X-ENDLIST\n`;
  assert.deepEqual(rulesOf(await check({ text: cut(0) })), ['cue-in-without-out']);
  // The start of the break can be among the segments that were dropped.
  assert.deepEqual(rulesOf(await check({ text: cut(356) })), []);

  const cont = (total) => media('#EXT-X-CUE-OUT:20.02\n', '#EXTINF:6,\nd.ts\n', `#EXT-X-CUE-OUT-CONT:ElapsedTime=12,Duration=${total}\n`, '#EXTINF:6,\nc.ts\n', '#EXT-X-CUE-IN\n');
  assert.deepEqual(rulesOf(await check({ text: cont(21) })), []);
  assert.deepEqual(rulesOf(await check({ text: cont(22) })), ['cue-cont-duration']);
  assert.deepEqual(rulesOf(await check({ text: cont(20.5) })), ['cue-cont-duration']);

  const cue = (type) => `SCTE35-CMD=0x${Buffer.from(segmentation(7, type), 'base64').toString('hex').toUpperCase()}`;
  const { findings } = await check({ text: media(range(cue(0x10)), range(`DURATION=6,${cue(0x11)}`)) });
  assert.deepEqual(findings.filter((f) => f.level !== 'note').map((f) => [f.rule, f.level]), [['daterange-conflict', 'risky']]);
});
