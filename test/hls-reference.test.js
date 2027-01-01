// The HLS checks against the second implementation in Python, by rule, playlist
// and line: its own test files, and generated playlists. ADBREAKLENS_CASES
// names another file of cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check } from '../src/index.js';

const cases = JSON.parse(readFileSync(process.env.ADBREAKLENS_CASES ?? new URL('./reference/hls.json', import.meta.url), 'utf8'));

const NAMES = {
  DR001: 'daterange-id-missing', DR002: 'daterange-start-missing', DR003: 'daterange-ends-before-start', DR004: 'daterange-duration-format',
  DR005: 'daterange-duration-format', DR006: 'daterange-end-on-next', DR007: 'daterange-pre-and-post', DR008: 'daterange-without-clock',
  DR009: 'daterange-conflict', DR010: 'daterange-length-conflict', DR011: 'update-reused-daterange-id', DR012: 'update-changed-daterange',
  SC001: 'cue-not-hex', SC002: 'daterange-id-shared', SC003: 'cue-in-wrong-attribute', SC004: 'cue-in-wrong-attribute', SC005: 'cue-in-wrong-attribute',
  SC006: 'daterange-length-missing', SC007: 'planned-duration-mismatch', SC008: 'scte35-unreadable', SC009: 'cue-length-fields', SC010: 'cue-length-fields',
  SC011: 'cue-reserved-value', SC012: 'cue-length-fields', SC013: 'scte35-unreadable', SC014: 'cue-reserved-value', SC015: 'cue-return-duration',
  BR001: 'daterange-break-length', BR002: 'discontinuity-without-clock', BR003: 'variant-missing-daterange', BR004: 'variant-daterange-differs',
  BR005: 'variant-break-start-differs',
  IS001: 'interstitial-asset-uri', IS002: 'interstitial-without-asset', IS003: 'interstitial-two-sources', IS004: 'asset-list-form', IS005: 'interstitial-asset-uri',
  IS006: 'asset-duration', IS007: 'interstitial-number-format', IS008: 'interstitial-number-format', IS009: 'interstitial-unknown-value',
  IS010: 'interstitial-unknown-value', IS011: 'variant-interstitial-order',
  CV001: 'cue-out-not-closed', CV002: 'cue-out-nested', CV003: 'cue-cont-elapsed', CV004: 'cue-cont-duration', CV005: 'cue-out-length',
  CV006: 'cue-out-without-duration', CV007: 'cue-in-without-out', CV008: 'cue-cont-form',
};

const BASE = 'https://example.com/';

const COMPARED = new Set(Object.values(NAMES));

async function checkCase({ files, older }) {
  const [main] = Object.keys(files);
  const load = async (url) => {
    const text = files[url.slice(BASE.length)];
    return { status: text === undefined ? 404 : 200, bytes: new TextEncoder().encode(text ?? ''), url };
  };
  const report = await check({ text: files[main], url: BASE + main, older, load });
  // Python does not look at the CLASS next to END-ON-NEXT, or at other values than YES.
  return report.findings.filter((f) => !/END-ON-NEXT=YES but no CLASS|YES is the only value/.test(f.message)).flatMap((f) => [f.file ?? main, ...(f.alsoIn ?? [])].map((file) => `${f.rule} ${file}:${file === (f.file ?? main) ? f.line : '*'}`));
}

test('HLS playlists give the same result as in Python', async () => {
  const different = {};
  for (const c of cases) {
    const here = new Set(await checkCase(c));
    // A cue that is cut off has no rule in Python.
    if (!c.findings.some(([rule]) => ['SC008', 'SC013'].includes(rule))) for (const f of here) if (f.startsWith('scte35-unreadable')) here.delete(f);
    // Checks that Python does not have.
    for (const f of here) if (!COMPARED.has(f.split(' ', 1)[0])) here.delete(f);
    // Python also reports an end without a start in an ended stream that had
    // already dropped its first segments. The start can be among those.
    const dropped = (file) => /#EXT-X-MEDIA-SEQUENCE:0*[1-9]/.test(c.files[file]);
    const python = new Set(c.findings.filter(([rule, file]) => rule !== 'CV007' || !dropped(file)).map(([rule, file, line]) => `${NAMES[rule] ?? rule} ${file}:${line}`));
    const any = (f) => f.replace(/:\d+$/, ':*');
    const missing = [...python].filter((f) => !here.has(f) && !here.has(any(f)));
    const extra = [...here].filter((f) => (f.endsWith(':*') ? ![...python].some((p) => any(p) === f) : !python.has(f)));
    if (missing.length || extra.length) different[c.name] = { missing, extra };
  }
  assert.deepEqual(different, {});
});

test('every rule of the Python version is exercised', () => {
  const seen = new Set(cases.flatMap((c) => c.findings.map(([rule]) => rule)));
  assert.deepEqual(Object.keys(NAMES).filter((r) => !seen.has(r)), []);
});
