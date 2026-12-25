import test from 'node:test';
import assert from 'node:assert/strict';
import { command } from '../web/command.js';

const address = (url) => command(url).replace(/^npx github:\S+ /, '');

test('an address cannot break out of the quotes', () => {
  assert.match(address('https://a.example/x"$(id)`id`\\!\''), /^"[^"$`\\!']*"$/);
  assert.equal(address('https://a.example/a%20b.mpd?x=1'), '"https://a.example/a%20b.mpd?x=1"');
  assert.equal(address(undefined), 'manifest.mpd');
});

test('an address that a Windows shell would change is encoded, and comes back the same', () => {
  const NAMES = ['%DATABASE_URL%', '%AWS_SECRET_ACCESS_KEY:~0,40%', '%PATH:a=b%', '%ProgramFiles(x86)%', '%cd%', '%CD:~0,3%'];
  for (const x of [...NAMES, 'a?x=1&calc&y=2', 'a|b', 'a^b', `a"$(id)\`id\`\\!'*&b`, 'a\u201d;calc;\u201c.mpd', 'a\u201e;calc', 'a\u2019b', 'é.mpd']) {
    const url = `https://a.example/${x}`;
    assert.match(address(url), /^https%3A%2F%2F[\w.~%-]+$/, x);
    assert.doesNotMatch(address(url), /%(?![0-9A-F]{2})/, x);
    assert.equal(decodeURIComponent(address(url)), url.replace(/[^\x20-\x7e]+/g, encodeURIComponent));
  }
  assert.equal(decodeURIComponent(address('https://a.example/\u0340\ud800&')), 'https://a.example/%CD%80%EF%BF%BD&');
  for (const x of ['a%20b%20c', '%E0%A4%B9/a%20b', 'x?u=https%3A%2F%2Fb.example%2Fa.mpd%3Ft%3D1', '100%']) assert.equal(address(`https://a.example/${x}`), `"https://a.example/${x}"`);
});
