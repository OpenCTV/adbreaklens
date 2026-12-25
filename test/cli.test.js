import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { createServer } from 'node:http';
import { live, period, set, stream } from './helpers.js';

const run = async (...args) => {
  const out = [];
  const err = [];
  const code = await main(args, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
};
const file = (p) => fileURLToPath(stream(p));

test('exit codes', async () => {
  assert.equal((await run(file('missing-offset/correct.mpd'))).code, 0);
  assert.equal((await run(file('missing-offset/broken.mpd'))).code, 1);
  assert.equal((await run(file('silent-ad/broken.mpd'))).code, 0);
  assert.equal((await run(file('silent-ad/broken.mpd'), '--fail-on', 'risky')).code, 1);
  assert.equal((await run(file('missing-offset/broken.mpd'), '--fail-on', 'never')).code, 0);
  assert.equal((await run('no-such-file.mpd')).code, 2);
  assert.equal((await run('--nope')).code, 2);
  assert.equal((await run()).code, 2);
});

test('--json is valid and carries the evidence', async () => {
  const report = JSON.parse((await run(file('missing-offset/broken.mpd'), '--json')).out);
  assert.equal(report.verdict, 'broken');
  assert.match(report.rules['offset-mismatch'].rows[0].sources[0], /^https:/);
});

test('--older compares two versions', async () => {
  const { out } = await run(file('reused-period-id/broken.mpd'), '--older', file('reused-period-id/older.mpd'));
  assert.match(out, /update-moved-period/);
});

test('--refresh stays in the session that the first answer opened', async (t) => {
  let sessions = 0;
  const asked = [];
  const manifest = (id, location) => live(100, period('c', 0, null, set('video', { n: 40 + id }))).replace('1970-01-01T00:00:00Z', `1970-01-01T00:00:0${id}Z`).replace('<Period', `${location ? `<Location>${location}</Location>` : ''}<Period`);
  const server = createServer((req, res) => {
    asked.push(req.url);
    if (req.url === '/redirect') return res.writeHead(302, { location: `/s/${++sessions}/a.mpd` }).end();
    const known = /^\/s\/(\d)/.exec(req.url)?.[1];
    return res.end(manifest(Number(known ?? ++sessions), req.url === '/location' ? `s/${sessions}/a.mpd` : ''));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const refresh = (path) => run(`http://127.0.0.1:${server.address().port}${path}`, '--refresh', '--manifest-only', '--fail-on', 'never');
  const [byLocation, byRedirect, none] = [await refresh('/location'), await refresh('/redirect'), await refresh('/other')];
  assert.deepEqual(asked, ['/location', '/s/1/a.mpd', '/redirect', '/s/2/a.mpd', '/s/2/a.mpd', '/other', '/other']);
  for (const { out } of [byLocation, byRedirect]) assert.doesNotMatch(out, /different sessions/);
  assert.match(none.out, /different sessions/);
  assert.doesNotMatch(none.out, /update-/);
});

test('a manifest that PowerShell saved as UTF-16', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'utf16-')), 'a.mpd');
  const text = Buffer.from(`\ufeff${readFileSync(file('missing-offset/broken.mpd'), 'utf8')}`, 'utf16le');
  for (const bytes of [text, Buffer.from(text).swap16()]) {
    writeFileSync(path, bytes);
    assert.match((await run(path, '--manifest-only')).out, /offset-mismatch/);
  }
});

test('an address in the form that the web page writes for Windows', async (t) => {
  const asked = [];
  const web = createServer((req, res) => {
    asked.push(req.url);
    res.end(readFileSync(file('missing-offset/correct.mpd')));
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const address = encodeURIComponent(`http://127.0.0.1:${web.address().port}/a%20b.mpd?x=1&y=%26`);
  assert.equal((await run(address, '--manifest-only')).code, 0);
  assert.deepEqual(asked, ['/a%20b.mpd?x=1&y=%26']);
  assert.match((await run('https%3A%2F%2Fa.example%2F%E0')).err, /not a valid address/);
});
