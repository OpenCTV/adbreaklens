// Every stream pair: the correct one passes, and the broken one gives the
// check it was built for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { check } from '../src/index.js';
import { stream, text, rulesOf } from './helpers.js';

const load = async (url) => {
  const path = fileURLToPath(url);
  return existsSync(path) ? { status: 200, bytes: new Uint8Array(readFileSync(path)) } : { status: 404, bytes: new Uint8Array() };
};

for (const { name, rule, compareWith } of JSON.parse(text('index.json'))) {
  const older = compareWith && text(`${name}/${compareWith}`);
  const report = (file) => check({ text: text(`${name}/${file}`), url: stream(`${name}/${file}`).href, older, load, now: Date.parse('2026-01-01T00:00:28Z') / 1000 });
  test(`${name}: the correct stream passes`, async () => {
    assert.deepEqual(rulesOf(await report('correct.mpd'), 'broken', 'risky'), []);
  });
  test(`${name}: the broken stream gives ${rule}`, async () => {
    const found = rulesOf(await report('broken.mpd'), 'broken', 'risky');
    assert.equal(found[0], rule);
    assert.equal(new Set(found).size, 1, `one fault should give one kind of finding, got ${found}`);
  });
}

for (const { name, rule, check: type = 'm3u8', compareWith } of JSON.parse(text('hls/index.json'))) {
  const older = compareWith && text(`hls/${name}/${compareWith}`);
  const report = (version) => check({ text: text(`hls/${name}/${version}.${type}`), url: stream(`hls/${name}/${version}.${type}`).href, older, load });
  test(`HLS ${name}: the correct one has no findings, and the broken one gives ${rule}`, async () => {
    assert.deepEqual(rulesOf(await report('correct')), []);
    const broken = await report('broken');
    assert.deepEqual([...new Set(rulesOf(broken))], [rule]);
    assert.doesNotMatch(broken.notChecked.join(), /could not be read/);
  });
}
