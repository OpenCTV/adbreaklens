import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, parseMpd, updateUrl, InputError, isPlaylist, RULES, LEVELS, CATALOG } from './index.js';
import { formatText, formatMarkdown } from './report.js';
import { makeLoad, readInput, readPath } from './node-load.js';
import { decodeText, forJson, forTerminal, redactUrl } from './text.js';

const HELP = `Ad Break Lens: checks the ad breaks in an MPEG-DASH or HLS stream

  adbreaklens <url or file> [options]

  --refresh            Live streams: wait for the next manifest and compare the two
  --older <url|file>   Compare with an earlier version of the same manifest
  --manifest-only      Do not open any media files (HLS: they are never opened)
  --header "K: V"      Send a header to the server of the manifest (can be repeated)
  --header-host <host> Send the headers to this host too (can be repeated)
  --allow-private      Let a public manifest open addresses on private networks
  --fail-on <level>    Exit with 1 on: broken (default), risky, note, never
  --json               Print the full report as JSON
  --markdown           Print a report to paste into a ticket
  --rules              List every check
  --help, --version

  Reads DASH manifests (.mpd), HLS playlists (.m3u8) and HLS interstitial asset
  lists (JSON). Use - to read one from standard input.
  Exit codes: 0 nothing found at that level, 1 problems found, 2 could not check.
  Finding nothing does not mean that the stream plays. It misses faults that it
  has no rule for.`;

const MAX_REFRESH_WAIT = 30;

function parseArgs(argv) {
  const opts = { failOn: 'broken', headers: {}, headerHosts: [] };
  const value = (i, name) => {
    if (argv[i + 1] === undefined) throw new InputError(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version') opts.version = true;
    else if (a === '--rules') opts.rules = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--markdown') opts.markdown = true;
    else if (a === '--refresh') opts.refresh = true;
    else if (a === '--manifest-only') opts.manifestOnly = true;
    else if (a === '--allow-private') opts.allowPrivate = true;
    else if (a === '--header-host') opts.headerHosts.push(value(i++, a).toLowerCase());
    else if (a === '--older') opts.older = plainAddress(value(i++, a));
    else if (a === '--fail-on') {
      opts.failOn = value(i++, a);
      if (![...LEVELS, 'never'].includes(opts.failOn)) throw new InputError(`--fail-on must be one of: ${LEVELS.join(', ')}, never`);
    } else if (a === '--header') {
      const m = /^([^:\s]+):\s*(.*)$/.exec(value(i++, a));
      if (!m) throw new InputError('--header must look like "Name: value"');
      opts.headers[m[1]] = m[2];
    } else if (a.startsWith('-') && a !== '-') throw new InputError(`Unknown option ${a}. Try --help.`);
    else if (opts.input) throw new InputError('Give one manifest at a time.');
    else opts.input = plainAddress(a);
  }
  return opts;
}

const isUrl = (input) => /^[a-z][a-z0-9+.-]*:\/\//i.test(input);
/** The web page writes an address in this form when a Windows shell would change it. */
function plainAddress(input) {
  if (!/^https?%3A%2F%2F/i.test(input)) return input;
  try {
    return decodeURIComponent(input);
  } catch {
    throw new InputError(`This is not a valid address: ${redactUrl(input)}`);
  }
}
function toUrl(input) {
  if (!isUrl(input)) return pathToFileURL(input).href;
  try {
    return new URL(input).href;
  } catch {
    throw new InputError(`This is not a valid address: ${redactUrl(input)}`);
  }
}

async function readUrl(url, load) {
  const res = await load(url);
  if (res.status >= 400) throw new InputError(`The server answered ${res.status} for ${redactUrl(url)}`);
  return { text: decodeText(res.bytes), url: res.url };
}

/** The next version, from where a player would get it. Never a local file. */
async function readUpdate({ text, url }, load) {
  // Without a Location, stay on the address that redirects led to: the first
  // one may start a new session.
  const next = (isPlaylist(text) ? undefined : updateUrl(parseMpd(text, url))) ?? url;
  if (!/^https?:/i.test(next)) throw new InputError(`The manifest gives an update address that cannot be opened: ${redactUrl(next)}`);
  try {
    return await readUrl(next, load);
  } catch (e) {
    throw e instanceof InputError ? e : new InputError(`Could not load the next manifest from ${redactUrl(next)}: ${e.message}`);
  }
}

async function readManifest(input, load) {
  try {
    if (input === '-') return { text: decodeText(await readInput(process.stdin)) };
    const url = toUrl(input);
    if (/^file:/i.test(url)) return { text: decodeText(await readPath(fileURLToPath(url))), url };
    return await readUrl(url, load);
  } catch (e) {
    if (e instanceof InputError) throw e;
    throw new InputError(e.code === 'ENOENT' ? `There is no file ${input}` : `Could not load ${redactUrl(input)}: ${e.message}`);
  }
}

const clampWait = (s) => Math.min(Math.max(s, 2), MAX_REFRESH_WAIT);

function refreshDelay(text) {
  if (isPlaylist(text)) {
    const target = /^#EXT-X-TARGETDURATION:(\d{1,5})/m.exec(text);
    if (!target) throw new InputError('--refresh needs a media playlist. Give the address of one of the playlists that this one names.');
    return clampWait(Number(target[1]));
  }
  const m = /minimumUpdatePeriod="PT(?:(\d+)M)?([\d.]+)?S?"/.exec(text);
  const wanted = m ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : 5;
  return clampWait(wanted);
}

export async function main(argv, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`)) {
  try {
    const opts = parseArgs(argv);
    if (opts.version) {
      out(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
      return 0;
    }
    if (opts.rules) {
      for (const [id, r] of Object.entries(RULES)) out(`${id}\n    ${r.title}${r.rows.length ? ` (${r.rows.join(', ')})` : ''}`);
      return 0;
    }
    if (opts.help || !opts.input) {
      (opts.help ? out : err)(HELP);
      return opts.help ? 0 : 2;
    }
    const named = (input) => (input && input !== '-' ? toUrl(input) : undefined);
    const { load, withheld } = makeLoad({ ...opts, manifest: named(opts.input), others: [named(opts.older)].filter(Boolean) });
    let current = await readManifest(opts.input, load);
    let older = opts.older && (await readManifest(opts.older, load)).text;
    if (opts.refresh) {
      if (!current.url?.startsWith('http')) throw new InputError('--refresh needs a URL.');
      const wait = refreshDelay(current.text);
      err(`Waiting ${wait} s for the next manifest...`);
      await sleep(wait * 1000);
      older = current.text;
      current = await readUpdate(current, load);
    }
    const report = await check({ ...current, older, load: opts.manifestOnly && !isPlaylist(current.text) ? undefined : load });
    if (opts.json) out(forJson(JSON.stringify({ ...report, rules: Object.fromEntries([...new Set(report.findings.map((f) => f.rule))].map((id) => [id, { ...RULES[id], rows: (report.format === 'dash' ? RULES[id].rows : []).map((row) => ({ id: row, ...CATALOG[row] })) }])) }, null, 2)));
    else if (opts.markdown) out(formatMarkdown(report));
    else out(formatText(report, process.stdout.isTTY && !process.env.NO_COLOR));
    if (withheld.size) err(forTerminal(`Your --header was not sent to ${[...withheld].join(', ')}. If a host needs it, add --header-host with its name.`));
    const limit = LEVELS.indexOf(opts.failOn);
    return report.findings.some((f) => LEVELS.indexOf(f.level) <= limit) ? 1 : 0;
  } catch (e) {
    err(forTerminal(e instanceof InputError ? e.message : `The checker itself failed, so this says nothing about the stream. Please report it: ${e.message}`));
    return 2;
  }
}
