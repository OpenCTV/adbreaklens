import { isAbsolute } from '../src/mpd.js';
import { headline, caveat, overview, place, groups, alsoShown, evidence, formatMarkdown, clock, plural } from '../src/report.js';
import { decodeText } from '../src/text.js';
import { command } from './command.js';
import { reportLink } from './load.js';
import { runInBackground } from './background.js';
import { EXAMPLES } from './examples.js';
import { OPEN_ADDRESSES, SHARE_LINKS, REPORT_PAGE, CONTACT } from './settings.js';

const $ = (id) => document.getElementById(id);
const MAX_SHOWN = 5;
const LEVEL_NAMES = { broken: 'Broken', risky: 'Risky', note: 'Note' };

/** el('p', { class: 'x' }, 'text', child): everything is text, never markup. */
function el(name, attrs = {}, ...children) {
  const node = document.createElement(name);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'style') Object.assign(node.style, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined) node.setAttribute(k, v);
  }
  node.append(...children.flat().filter((c) => c !== undefined && c !== false));
  return node;
}


function lane(period, track, type) {
  const label = { video: 'Video', audio: 'Audio', text: 'Subtitles' }[type];
  if (!track) return el('div', { class: 'lane none' }, el('span', {}, `No ${label.toLowerCase()}`));
  if (track.start === undefined || period.end === undefined) return el('div', { class: 'lane unknown' }, el('span', {}, label));
  const length = period.end - period.start || 1;
  const pct = (t) => Math.min(100, Math.max(0, ((t - period.start) / length) * 100));
  const parts = [];
  let from = track.start;
  // Differences under one frame are not holes, so do not draw them as such.
  const near = (t, edge) => (Math.abs(t - edge) < 0.045 ? edge : t);
  for (const hole of [...track.holes, { from: track.end, to: Infinity }]) {
    const [a, b] = [pct(near(from, period.start)), pct(near(hole.from, period.end))];
    if (b > a) parts.push(el('i', { style: { left: `${a}%`, width: `${b - a}%` } }));
    from = hole.to;
  }
  return el('div', { class: `lane${parts.length ? '' : ' empty'}` }, parts, el('span', {}, parts.length ? label : `${label} outside`));
}

function timeline(report) {
  const types = ['video', 'audio', 'text'].filter((t) => report.periods.some((p) => p.tracks.some((x) => x.type === t)));
  const nodes = [];
  report.periods.forEach((p, i) => {
    const prev = report.periods[i - 1];
    if (prev?.end !== undefined && p.start - prev.end > 0.045) nodes.push(el('div', { class: 'gap', title: `Nothing covers ${clock(prev.end)} to ${clock(p.start)}` }));
    const own = report.findings.filter((f) => f.period === i);
    const worst = ['broken', 'risky'].find((l) => own.some((f) => f.level === l));
    const length = p.end === undefined ? 10 : p.end - p.start;
    nodes.push(el('div', { class: `period${p.source && p.source !== 'A' ? ' other' : ''}`, style: { flexGrow: Math.max(1, Math.sqrt(length)) } },
      el('span', { class: 'name', title: p.id ?? '' }, p.id ?? `Period ${i + 1}`),
      el('span', { class: 'time' }, p.start === undefined ? 'start unknown' : `${clock(p.start)}${p.end === undefined ? ', open' : `, ${Number(length.toFixed(1))} s`}`),
      types.map((t) => (p.remote ? el('div', { class: 'lane unknown' }, el('span', {}, 'Remote')) : lane(p, p.tracks.find((x) => x.type === t), t))),
      worst ? el('span', { class: `flag ${worst}` }, LEVEL_NAMES[worst]) : ''));
  });
  const sources = new Set(report.periods.map((p) => p.source).filter(Boolean)).size;
  return [
    el('div', { class: 'timeline', tabindex: '0', role: 'group', 'aria-label': 'Timeline of the Periods' }, el('div', { class: 'periods' }, nodes)),
    el('p', { class: 'key' }, 'One column per Period, not to scale. Striped red means there is nothing to play.', sources > 1 ? ' Orange Periods come from a different source than the first one, so they are probably ads.' : ''),
  ];
}

function finding(group, lines) {
  const rows = evidence(group.rows);
  return el('article', { class: 'finding' },
    el('span', { class: `tag ${group.level}` }, LEVEL_NAMES[group.level]),
    el('div', {},
      el('h3', {}, group.title),
      group.findings.slice(0, MAX_SHOWN).map((f) => el('div', { class: 'case' },
        el('p', {}, f.message),
        f.file ? el('p', { class: 'why' }, `In ${place(f)}.`) : '',
        !f.file && f.line && lines[f.line - 1] !== undefined ? el('pre', { tabindex: '0' }, el('code', {}, `${f.line}: ${lines[f.line - 1].trim().slice(0, 300)}`)) : '',
        el('p', { class: 'fix' }, el('b', {}, 'Fix: '), f.fix),
        alsoShown(f).map((a) => el('p', { class: 'fix' }, el('b', {}, 'Also '), a)))),
      group.findings.length > MAX_SHOWN ? el('p', {}, `${group.findings.length - MAX_SHOWN} more like this. The copied report and the command line have the full count.`) : '',
      el('p', { class: 'why' }, group.why),
      group.spec ? el('p', { class: 'why' }, `Defined in: ${group.spec}.`) : '',
      rows.length ? el('details', {},
        el('summary', {}, plural(rows.length, 'documented case')),
        el('ul', {}, rows.map((r) => el('li', {}, r.title, '. ', el('a', { href: r.sources[0], target: '_blank', rel: 'noopener' }, 'Source'), ` (${r.id})`)))) : ''));
}

function copyButton(label, text) {
  const button = el('button', { type: 'button' }, label);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text());
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copying was blocked';
    }
    setTimeout(() => { button.textContent = label; }, 2000);
  });
  return button;
}

function show(report, { text, address }, sample) {
  const lines = text.split('\n');
  $('result').replaceChildren(el('div', {},
    sample ? el('p', { class: 'sample' }, `Example: ${sample}`) : '',
    el('h2', { class: 'verdict' }, headline(report)),
    el('p', { class: 'facts' }, caveat(report)),
    el('p', { class: 'facts' }, `${overview(report)}${report.format !== 'dash' ? '' : report.filesOpened ? `, ${plural(report.filesOpened, 'media file')} opened` : ', manifest only'}.`),
    report.notes.map((n) => el('p', { class: 'facts' }, n)),
    report.periods.length ? timeline(report) : '',
    report.findings.length ? el('div', { class: 'findings' }, groups(report).map((g) => finding(g, lines))) : '',
    el('div', { class: 'after' },
      el('h3', {}, 'Not checked'),
      el('ul', {}, report.notChecked.map((n) => el('li', {}, n))),
      el('div', { class: 'actions' },
        copyButton('Copy report', () => formatMarkdown(report)),
        SHARE_LINKS && address ? copyButton('Copy link to this check', () => `${location.origin}${location.pathname}#url=${encodeURIComponent(address)}`) : ''))));
}

function showError(e) {
  $('result').replaceChildren(el('div', { class: 'error', role: 'alert' },
    el('p', {}, el('b', {}, e.message)),
    e.url ? [
      el('p', {}, 'You can still check this stream:'),
      el('ul', {},
        el('li', {}, 'Open the address in a new tab, then paste the manifest text above.'),
        el('li', {}, 'Or save the manifest and use "Open a file".'),
        el('li', {}, 'Or run this in a terminal. It has none of the limits of a web page, and it can also check the media files:')),
      el('pre', { tabindex: '0' }, el('code', {}, command(e.url))),
      el('div', { class: 'actions' }, copyButton('Copy command', () => command(e.url))),
      el('p', {}, 'Tell us about it: ',
        reportLink(REPORT_PAGE) ? [el('a', { href: reportLink(REPORT_PAGE), target: '_blank', rel: 'noopener noreferrer' }, 'report this failure'), ' or write to '] : 'write to ',
        el('a', { href: `mailto:${CONTACT}` }, CONTACT), '. Leave out tokens and session ids.'),
    ] : ''));
}

let latest = 0;
async function run(sample) {
  const turn = ++latest;
  $('go').disabled = true;
  $('go').textContent = 'Checking...';
  const { report, error, ...current } = await runInBackground({ input: $('input').value, older: $('older').value, secure: location.protocol === 'https:', open: OPEN_ADDRESSES }, WORKER_SOURCE);
  if (turn !== latest) return;
  if (error) showError(error);
  else {
    show(report, current, sample);
    $('command').textContent = command(current.address);
  }
  $('go').disabled = false;
  $('go').textContent = 'Check';
}

function useExample(example) {
  $('input').value = example.text;
  $('older').value = example.older ?? '';
  $('compare').open = Boolean(example.older);
  return run(example.what);
}

async function useFile(file) {
  if (!file) return;
  $('input').value = decodeText(new Uint8Array(await file.arrayBuffer()));
  $('older').value = '';
  $('example').value = '';
  await run();
}

if (!OPEN_ADDRESSES) {
  for (const node of document.querySelectorAll('.by-address')) node.remove();
  $('input').placeholder = '<MPD ...> or #EXTM3U';
}
$('example').append(el('option', { value: '' }, 'Choose one'), ...EXAMPLES.map((x, i) => el('option', { value: i }, x.name)));
$('example').addEventListener('change', (e) => e.target.value !== '' && useExample(EXAMPLES[e.target.value]));
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('example').value = '';
  await run();
  $('result').focus({ preventScroll: true });
  $('result').scrollIntoView({ block: 'start' });
});
$('input').addEventListener('keydown', (e) => {
  const single = !$('input').value.trim().includes('\n') && isAbsolute($('input').value.trim());
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (single && !e.shiftKey))) {
    e.preventDefault();
    $('form').requestSubmit();
  }
});
$('file').addEventListener('change', (e) => useFile(e.target.files[0]));
for (const type of ['dragover', 'dragleave', 'drop']) {
  addEventListener(type, (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    $('form').classList.toggle('drop', type === 'dragover');
    if (type === 'drop') useFile(e.dataTransfer.files[0]);
  });
}

const shared = OPEN_ADDRESSES && SHARE_LINKS && /^#url=(.+)/.exec(location.hash)?.[1];
if (shared) {
  try {
    $('input').value = decodeURIComponent(shared);
    run();
  } catch {
    showError({ message: 'This link is damaged. Paste the address of the manifest above.' });
  }
} else {
  $('example').value = 0;
  useExample(EXAMPLES[0]);
}
