// A second, separate implementation in Python is the reference for the checks on
// cues and events. test/reference/reference.json holds what it reports for its
// own test files and for 417 cues. SAME maps its rule ids to the names used here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check } from '../src/index.js';
import { cue, period, set, vod, rulesOf } from './helpers.js';

const { manifests, cues } = JSON.parse(readFileSync(new URL('./reference/reference.json', import.meta.url), 'utf8'));

// The rule or rules here that report what each Python rule reports.
const SAME = {
  SC008: ['scte35-unreadable'],
  SC009: ['cue-length-fields', 'scte35-unreadable'],
  SC010: ['cue-length-fields', 'scte35-unreadable'],
  SC011: ['cue-reserved-value', 'scte35-unreadable'],
  SC012: ['cue-length-fields', 'scte35-unreadable'],
  SC013: ['scte35-unreadable'],
  SC014: ['cue-reserved-value', 'scte35-unreadable'],
  SC015: ['cue-return-duration', 'scte35-unreadable'],
  DE001: ['event-scheme-missing'],
  DE002: ['events-out-of-order'],
  DE003: ['cue-form', 'scte35-unreadable'],
  DE004: ['cue-form', 'scte35-unreadable'],
  DE005: ['cue-scheme'],
  DE006: ['cue-stream-value'],
  DE007: ['several-cues-in-event'],
  DE008: ['event-duration', 'break-length-mismatch'],
  DE009: ['cue-in-message-data'],
  DP001: ['resume-period-form'],
  DP002: ['period-id'],
  DP003: ['period-gap', 'period-overlap'],
  DP004: ['continuity-not-signaled'],
  DP005: ['update-moved-period'],
  DP006: ['update-changed-period-id'],
};
const PORTED = ['event-scheme-missing', 'events-out-of-order', 'event-duration', 'cue-form', 'cue-scheme', 'cue-stream-value', 'several-cues-in-event', 'cue-in-message-data', 'cue-length-fields', 'cue-reserved-value', 'cue-return-duration', 'period-overlap', 'continuity-not-signaled', 'resume-period-form', 'update-changed-period-id'];

// A changed availabilityStartTime usually means another ad session, not a
// fault, so it is reported as something that could not be compared.
const NOT_A_FAULT = 'DP005/fail/availability_start_moved';

/** What is missing here, and what only this checker reports. */
function compare(python, here) {
  const missing = python.filter((r) => SAME[r] && !SAME[r].some((s) => here.includes(s)));
  const extra = here.filter((r) => PORTED.includes(r) && !python.some((p) => SAME[p]?.includes(r)));
  return [...missing.map((r) => `missing ${r}`), ...extra.map((r) => `extra ${r}`)];
}

test('the DASH test files of the Python version give the same result', async () => {
  const different = {};
  for (const { name, texts, rules } of manifests) {
    const report = await check({ text: texts.at(-1), older: texts.length > 1 ? texts[0] : undefined, now: 0 });
    if (name === NOT_A_FAULT) {
      assert.deepEqual(rulesOf(report, 'broken', 'risky'), []);
      assert.match(report.notChecked.join(), /availabilityStartTime differs/);
      continue;
    }
    const list = compare(rules, rulesOf(report));
    if (list.length) different[name] = list;
  }
  assert.deepEqual(different, {});
});

test('generated and published cues give the same result', async () => {
  const different = {};
  for (const { name, base64, rules, problems } of cues) {
    const report = await check({ text: vod(period('p', 0, 24, set('video'), cue(base64))), now: 0 });
    const list = compare(rules, rulesOf(report));
    const unreadable = rulesOf(report).includes('scte35-unreadable');
    if (unreadable && !problems.some((p) => ['truncated', 'crc', 'section_length'].includes(p)) && !rules.includes('SC008')) list.push('unreadable only here');
    // The Python version has no rule for a cue that is cut off.
    if (problems.includes('truncated') && !unreadable) list.push('missing cut-off cue');
    if (list.length) different[name] = [...list, rules.join(), problems.join()];
  }
  assert.deepEqual(different, {});
});
