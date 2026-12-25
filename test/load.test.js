import test from 'node:test';
import assert from 'node:assert/strict';
import { asHttps, httpsNotes, makeLoader, reportLink } from '../web/load.js';

const answer = (status = 200, type = 'application/dash+xml') => new Response('abc', { status, headers: { 'content-type': type } });
const refuse = () => { throw new TypeError('Failed to fetch'); };
/** Runs one load against a fake network and returns every address it asked for. */
async function attempt(address, network, options = {}) {
  const asked = [];
  const loader = makeLoader({ secure: true, online: () => true, ...options, fetch: async (url, init) => { asked.push(url); return network(url, init); } });
  const result = await loader.load(address).catch((e) => e.message);
  return { ...loader, asked, result };
}

test('http becomes https only where the browser would block it', () => {
  assert.equal(asHttps('http://cdn.example/a.mpd?x=1', true), 'https://cdn.example/a.mpd?x=1');
  assert.equal(asHttps('http://cdn.example:8080/a.mpd', true), 'https://cdn.example:8080/a.mpd');
  for (const [url, secure] of [['http://cdn.example/a', false], ['https://cdn.example/a', true], ['http://localhost:8000/a', true], ['http://127.0.0.1/a', true]]) assert.equal(asHttps(url, secure), undefined, url);
});

test('an upgraded address is loaded and reported', async () => {
  const { asked, result, upgraded } = await attempt('http://cdn.example/a.mpd', () => answer());
  assert.deepEqual([asked, result.url, [...upgraded]], [['https://cdn.example/a.mpd'], 'https://cdn.example/a.mpd', ['http://cdn.example/a.mpd']]);
  assert.match(httpsNotes(upgraded, ['http://cdn.example/a.mpd']).join(), /^The manifest address is http/);
  assert.match(httpsNotes(upgraded, []).join(), /^1 media file has an http address/);
  assert.deepEqual(httpsNotes(new Set(), []), []);
});

test('a bad answer on https is not blamed on the http address', async () => {
  assert.match((await attempt('http://cdn.example/a', () => answer(404))).result, /Tried as https, the server answered 404/);
  assert.match((await attempt('http://cdn.example/a', () => answer(200, 'text/html'))).result, /sent a web page/);
  assert.equal((await attempt('https://cdn.example/a', () => answer(404))).result.status, 404);
});

test('the reason for a failure, as far as the browser tells', async () => {
  const url = 'https://cdn.example/a.mpd';
  assert.match((await attempt(url, (u, { mode }) => (mode === 'no-cors' ? answer() : refuse()))).result, /CORS/);
  assert.match((await attempt(url, refuse)).result, /no usable answer/);
  assert.match((await attempt(url, refuse, { online: () => false })).result, /offline/);
  assert.match((await attempt(url, refuse, { blocked: () => true })).result, /hosts this page/);
  assert.match((await attempt(url, () => { throw new DOMException('', 'TimeoutError'); })).result, /in time/);
});

test('a host that is silent on https is asked once', async () => {
  const first = await attempt('http://cdn.example/1.m4s', refuse);
  const before = first.asked.length;
  await assert.rejects(first.load('http://cdn.example/2.m4s'), /Tried as https/);
  assert.equal(first.asked.length, before);
});

test('the report link needs a launch page and names only the kind of failure', () => {
  assert.equal(reportLink(''), undefined);
  assert.equal(reportLink('https://launch.example/'), 'https://launch.example/#report=will-not-open');
});

test('a page that may not open addresses says so and checks only the text', async () => {
  const { runCheck } = await import('../web/run.js');
  const { error } = await runCheck({ input: 'https://cdn.example/a.mpd', older: '', secure: true, open: false });
  assert.match(error.message, /does not open addresses/);
  assert.equal(error.url, 'https://cdn.example/a.mpd');
  const { report } = await runCheck({ input: '<MPD type="static" mediaPresentationDuration="PT1S"><Period/></MPD>', older: '', secure: true, open: false });
  assert.equal(report.filesOpened, 0);
});
