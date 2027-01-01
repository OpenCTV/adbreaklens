// Text and Markdown versions of a report, shared by the command and the page.

import { RULES } from './rules.js';
import { CATALOG } from './catalog.js';
import { clock } from './check.js';
import { forMarkdown, forTerminal } from './text.js';

const NAMES = { broken: 'BROKEN', risky: 'RISKY', note: 'NOTE' };
const COLORS = { broken: 31, risky: 33, note: 36 };
const MAX_REPEATS = 5;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const MAX_ALSO = 3;

/** Other places in the same Period that need the same kind of fix. */
export function alsoShown(finding) {
  const shown = finding.also.slice(0, MAX_ALSO).map((a) => `${a.track ? `${a.track}, ` : ''}line ${a.line}: ${a.fix}`);
  const more = finding.also.length - shown.length;
  return more > 0 ? [...shown, `${more} more in this Period.`] : shown;
}

/** What was read, in one line. */
export function overview(report) {
  if (report.format === 'asset-list') return 'HLS interstitial asset list';
  if (report.format !== 'hls') return `${report.live ? 'Live' : 'On demand'}, ${plural(report.periods.length, 'Period')}`;
  if (report.kind === 'multivariant') return report.playlists.length ? `${report.live ? 'Live' : 'On demand'}, HLS multivariant playlist, ${plural(report.playlists.length, 'media playlist')} checked` : 'HLS multivariant playlist';
  const [{ segments, ranges, cueTags }] = report.playlists;
  return `${report.live ? 'Live' : 'On demand'}, HLS media playlist, ${plural(segments, 'segment')}, ${plural(ranges, 'date range')}, ${plural(cueTags, 'cue tag')}`;
}

const hasMarkers = (report) => report.playlists.some((p) => p.ranges || p.cueTags);

/** Where a finding is. The playlist is named when it is not the one that was given. */
export function place(f) {
  const line = f.line ? `line ${f.line}` : '';
  const others = f.alsoIn?.length ? `, and in ${plural(f.alsoIn.length, 'more playlist')}` : '';
  return f.file ? `${f.file}, ${line}${others}` : line;
}

export function headline(report) {
  // The same fault in 40 Periods is one thing to fix, not 40.
  const kinds = (level) => {
    const n = new Set(report.findings.filter((f) => f.level === level).map((f) => f.rule)).size;
    return n < report.counts[level] ? [`${plural(n, 'kind')} of`, ''] : [`${n}`, n === 1 ? '' : 's'];
  };
  const { broken, risky } = report.counts;
  const [r, rs] = kinds('risky');
  const [b, bs] = kinds('broken');
  const risks = `${r} risk${rs} to test on your players`;
  if (broken) return `${b} fault${bs} that some players or ad systems will trip over${risky ? `, and ${risks}` : ''}.`;
  if (risky) return `No faults, but ${risks}.`;
  if (report.format === 'asset-list') return 'None of the faults this checker knows were found in this asset list.';
  if (report.format === 'hls') {
    if (!report.playlists.length) return 'This multivariant playlist names other playlists, and none of them could be checked.';
    return hasMarkers(report) ? 'None of the faults this checker knows were found.' : 'No ad markers found, so there was no ad break to check.';
  }
  if (report.periods.length === 1) return 'This manifest has one Period, so it has no ad boundary to check.';
  return 'None of the faults this checker knows were found.';
}

/** Shown under every headline. No finding is not proof that a stream plays. */
export function caveat(report) {
  if (report.counts.broken) return 'There may be other faults that the checker does not know.';
  return 'That does not mean the stream is fine. The checker misses faults that it has no rule for, so play the ad breaks on your own players too.';
}

/** "A 10 s, B 4 s, A 10 s": which source plays when. */
export function structure(report) {
  const shown = report.periods.slice(0, 12).map((p) => {
    const length = p.start !== undefined && p.end !== undefined ? ` ${Number((p.end - p.start).toFixed(1))} s` : '';
    return `${p.remote ? 'remote' : p.source ?? '?'}${length}`;
  });
  const more = report.periods.length - shown.length;
  return shown.join(' > ') + (more > 0 ? ` > ${more} more` : '');
}

const summary = (report) => (report.format === 'dash' ? `${overview(report)}: ${structure(report)}` : overview(report));
const capital = (s) => (s.startsWith('line') ? `L${s.slice(1)}` : s);

/** Findings grouped by check, worst first. */
export function groups(report) {
  const out = new Map();
  for (const f of report.findings) {
    const key = `${f.level}|${f.rule}`;
    // The documented cases are about DASH players.
    if (!out.has(key)) out.set(key, { rule: f.rule, level: f.level, ...RULES[f.rule], ...(report.format === 'dash' ? {} : { rows: [] }), findings: [] });
    out.get(key).findings.push(f);
  }
  return [...out.values()];
}

export const evidence = (rows) => rows.map((id) => ({ id, ...CATALOG[id] }));

export function formatText(report, color = false) {
  const paint = (s, code) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const plain = forTerminal;
  const lines = [paint(headline(report), 1), caveat(report), summary(report), ''];
  for (const g of groups(report)) {
    lines.push(`${paint(NAMES[g.level], COLORS[g.level])}  ${paint(g.title, 1)}  [${g.rule}]`);
    for (const f of g.findings.slice(0, MAX_REPEATS)) lines.push(`  ${plain(f.message)}${f.line ? ` (${plain(place(f))})` : ''}`, `  Fix: ${plain(f.fix)}`, ...alsoShown(f).map((a) => `  Also ${plain(a)}`));
    if (g.findings.length > MAX_REPEATS) lines.push(`  ...and ${g.findings.length - MAX_REPEATS} more like this. Use --json to see all.`);
    lines.push(`  Why it matters: ${g.why}`);
    if (g.spec) lines.push(`  Defined in: ${g.spec}`);
    for (const e of evidence(g.rows)) lines.push(`  Seen in the field: ${e.id} ${e.sources[0]}`);
    lines.push('');
  }
  lines.push('Not checked:');
  for (const n of report.notChecked) lines.push(`  - ${plain(n)}`);
  return lines.join('\n');
}

export function formatMarkdown(report) {
  const md = forMarkdown;
  const lines = [`## ${report.format === 'dash' ? 'DASH' : 'HLS'} ad-break check`, '', `**${headline(report)}** ${caveat(report)}`, '', md(summary(report)), ''];
  for (const g of groups(report)) {
    lines.push(`### ${md(g.title)} (${g.level})`, '');
    for (const f of g.findings.slice(0, MAX_REPEATS)) lines.push(`- ${md(f.message)}${f.line ? ` ${md(capital(place(f)))}.` : ''} **Fix:** ${md(f.fix)}${alsoShown(f).map((a) => ` Also ${md(a)}`).join('')}`);
    if (g.findings.length > MAX_REPEATS) lines.push(`- ...and ${g.findings.length - MAX_REPEATS} more like this.`);
    lines.push('', md(g.why), '');
    if (g.spec) lines.push(`Defined in: ${md(g.spec)}`, '');
    const rows = evidence(g.rows);
    if (rows.length) lines.push(`Documented cases: ${rows.map((e) => `[${e.id}](${e.sources[0]})`).join(', ')}`, '');
  }
  if (report.notes?.length) lines.push(...report.notes.flatMap((n) => [md(n), '']));
  lines.push('**Not checked:**', '', ...report.notChecked.map((n) => `- ${md(n)}`), '', '_Checked with Ad Break Lens by OpenCTV._');
  return lines.join('\n');
}

export { clock, plural };
