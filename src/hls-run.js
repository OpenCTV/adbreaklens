// Runs the HLS checks and builds the report. Media files are never opened.
// The addresses of asset lists are not opened either, because a request there
// can count as an ad request.

import { checkAssetList, checkPlaylist, comparePlaylists, compareVariants } from './hls-check.js';
import { isPlaylist, parseAssetList, parsePlaylist, substitute } from './hls.js';
import { InputError, isAbsolute, resolveUrl } from './mpd.js';
import { decodeText, oneLine, redactUrl, short } from './text.js';

const MAX_PLAYLISTS = 40;
// Characters of playlist text in one check.
const MAX_TOTAL = 32e6;
const PARALLEL = 4;
// Findings of one rule in one playlist. A long list of the same fault helps nobody.
const MAX_SAME = 500;

const LEGACY = ['EXT-X-CUE-OUT', 'EXT-X-CUE-IN', 'EXT-X-CUE-OUT-CONT'];

/** The end of an address is enough to tell playlists apart. */
const nameOf = (uri) => {
  const clean = redactUrl(uri);
  return short(isAbsolute(clean) ? clean.replace(/^[a-z][\w+.-]*:\/\/[^/]*\//i, '') || clean : clean, 120);
};

async function loadVariants(main, load) {
  const result = { members: [], failed: [], skipped: 0, opened: 0 };
  const named = [...new Set(main.references.map((r) => r.uri))];
  result.skipped = Math.max(0, named.length - MAX_PLAYLISTS);
  const targets = new Map();
  const variants = new Set(main.references.filter((r) => !r.isRendition).map((r) => r.uri));
  // Without the parts that may be secret, two addresses can read the same.
  const used = new Map();
  const unique = (name) => {
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    return n > 1 ? `${name} (${n})` : name;
  };
  for (const uri of named.slice(0, MAX_PLAYLISTS)) {
    const full = substitute(main, uri);
    const address = full !== undefined && resolveUrl(full, main.url);
    if (!address || !isAbsolute(address)) result.failed.push({ name: nameOf(uri), why: full === undefined ? 'its address is too long, or has a variable that is not defined here' : 'its address is not valid' });
    else if (!targets.has(address)) targets.set(address, { name: unique(nameOf(full)), isRendition: !variants.has(uri) });
  }
  const queue = [...targets].map(([address, target], order) => ({ address, order, ...target }));
  let total = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (queue.length) {
      const { address, name, order, isRendition } = queue.shift();
      if (total > MAX_TOTAL) {
        result.skipped++;
        continue;
      }
      try {
        const res = await load(address);
        result.opened++;
        if (res.status >= 400) throw new InputError(`the server answered ${res.status}`);
        const text = decodeText(res.bytes);
        total += text.length;
        if (!isPlaylist(text)) throw new InputError('it is not an HLS playlist');
        const pl = parsePlaylist(text, address);
        if (pl.isMultivariant) throw new InputError('it is another multivariant playlist');
        result.members.push({ name, order, isRendition, pl });
      } catch (e) {
        result.failed.push({ name, why: e.message });
      }
    }
  }));
  result.members.sort((a, b) => a.order - b.order);
  return result;
}

/** Keeps the first findings of each rule in each playlist, and counts the rest. */
function collector(add) {
  const findings = [];
  const seen = new Map();
  let dropped = 0;
  const to = (file) => (rule, level, line, message, fix) => {
    const key = `${rule}|${level}|${file ?? ''}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > MAX_SAME) dropped++;
    else findings.push(add(rule, level, file === undefined ? { line } : { file, line }, message, fix));
  };
  const note = () => (dropped ? [`${dropped} more findings of the kinds listed. Only the first ${MAX_SAME} of each kind in each playlist are shown.`] : []);
  return { findings, to, note };
}

/** Variants usually share a fault, so it is one finding with the names of the others. */
function mergeFiles(findings) {
  const merged = new Map();
  for (const f of findings) {
    const key = `${f.rule}|${f.message}`;
    const seen = merged.get(key);
    if (!seen) merged.set(key, { file: f.file, own: [f], others: new Set() });
    else if (seen.file === f.file) seen.own.push(f);
    else seen.others.add(f.file);
  }
  return [...merged.values()].flatMap(({ own, others }) => own.map((f) => ({ ...f, also: [], ...(others.size ? { alsoIn: [...others] } : {}) })));
}

function notChecked(main, { load, older, variants }) {
  const out = ['Media files, and SCTE-35 cues inside them. Only playlists were read.'];
  const all = [main, ...variants.members.map((m) => m.pl)];
  if (main.isMultivariant && (!load || (!variants.members.length && !variants.failed.length && !variants.skipped))) out.push('The playlists that this multivariant playlist names. Their address is needed to open them.');
  if (variants.failed.length) out.push(`${variants.failed.length} of the named playlists that could not be read (${oneLine(short(variants.failed[0].name))}: ${oneLine(short(variants.failed[0].why, 200))}).`);
  if (variants.skipped) out.push(`${variants.skipped} playlists over the limit for one check.`);
  if (all.some((pl) => pl.ranges.some((r) => r.get('X-ASSET-LIST')))) out.push('Asset lists (X-ASSET-LIST). They were not requested, because that can count as an ad request. Save one and check it on its own.');
  if (all.some((pl) => pl.isDelta)) out.push('Segments and ranges that a delta update (EXT-X-SKIP) leaves out.');
  if (main.isMultivariant) {
    if (older) out.push('Changes over time. Compare two versions of one media playlist, not of the multivariant playlist.');
  } else {
    if (!older && !main.isComplete) out.push('Changes between updates. Compare two versions of this live playlist to check them.');
    out.push('Differences between variants. Check the multivariant playlist to compare them.');
  }
  out.push('Real playback, ad decisions and tracking beacons.');
  return out;
}

const countsOf = (pl) => ({
  segments: pl.segments.length,
  ranges: pl.ranges.length,
  interstitials: pl.ranges.filter((r) => r.isInterstitial).length,
  cueTags: LEGACY.reduce((n, name) => n + pl.all(name).length, 0),
});

export async function checkHls({ text, url, older, load, add }) {
  const main = parsePlaylist(text, url);
  const { findings, to, note } = collector(add);
  checkPlaylist(main, to(undefined));

  if (older !== undefined && !main.isMultivariant) {
    const before = parsePlaylist(older, url);
    if (before.isMultivariant) throw new InputError('The earlier version is a multivariant playlist, but the later one is a media playlist.');
    comparePlaylists(before, main, to(undefined));
  }

  const canLoad = Boolean(load && url && main.isMultivariant);
  const variants = canLoad ? await loadVariants(main, load) : { members: [], failed: [], skipped: 0, opened: 0 };
  for (const m of variants.members) checkPlaylist(m.pl, to(m.name));
  compareVariants(variants.members, (m, ...rest) => to(m.name)(...rest));

  return {
    format: 'hls',
    kind: main.isMultivariant ? 'multivariant' : 'media',
    live: main.isMultivariant ? variants.members.some((m) => !m.pl.isComplete) : !main.isComplete,
    findings: mergeFiles(findings),
    playlists: main.isMultivariant ? variants.members.map((m) => ({ name: m.name, ...countsOf(m.pl) })) : [countsOf(main)],
    filesOpened: variants.opened,
    notChecked: [...note(), ...notChecked(main, { load: canLoad, older, variants })],
  };
}

export function checkAssets({ text, add }) {
  const root = parseAssetList(text);
  const { findings, to, note } = collector(add);
  checkAssetList(root, to(undefined));
  return { format: 'asset-list', live: false, findings: findings.map((f) => ({ ...f, also: [] })), filesOpened: 0, notChecked: [...note(), 'The ads that the list names. They were not opened.', 'Real playback, ad decisions and tracking beacons.'] };
}
