// Manifests are written by strangers. These functions make their text safe to
// print, and keep access tokens out of reports that people share.

// Control characters, and the invisible ones that reorder or hide text.
const UNSAFE = /[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/gu;

/** The text of a file. PowerShell on Windows saves UTF-16 when output goes to a file. */
export function decodeText(bytes) {
  const [a, b] = bytes;
  return new TextDecoder(a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8').decode(bytes);
}

/** One line of plain text, whatever the manifest put in it. */
export const oneLine = (s) => String(s).replace(UNSAFE, ' ');

/** A name from the manifest, short enough to repeat in many messages. */
export function short(s, max = 80) {
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

/** For terminals and CI logs. GitHub Actions acts on "##[" anywhere in a line. */
export const forTerminal = (s) => oneLine(s).replaceAll('##[', '# #[');

/** JSON leaves some control characters as they are. This escapes them too. */
export const forJson = (json) => json.replace(/[\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const OPAQUE = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32,}$/i,
  /^eyJ[\w-]+\./,
  /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9]{24,}$/,
];

function redactSegment(segment) {
  const [name, ...params] = segment.split(';');
  // The path inside a token (acl=/*~hmac=...) splits it, so any text may come before the "=".
  // With a "(" it is the name of a segment instead: Fragments(video=0).
  const value = /^([^=(]+?)(=|%3d)./i.exec(name);
  const kept = value ? `${value[1]}=...` : OPAQUE.some((r) => r.test(name)) ? `${name.slice(0, 6)}...` : name;
  return params.length ? `${kept};...` : kept;
}

/** An address without its query, login and anything in its path that looks like a token. */
export function redactUrl(url) {
  if (!url) return url;
  const [, scheme, rest] = /^([a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?)?([^]*)$/i.exec(url);
  // Some addresses carry a query that was encoded once more.
  const [mark] = /[?#]|%3f|%26/i.exec(rest) ?? [];
  const end = mark ? rest.indexOf(mark) : -1;
  const path = (end < 0 ? rest : rest.slice(0, end)).split('/').map((s, i) => (scheme && i === 0 ? s : redactSegment(s))).join('/');
  return `${scheme ? scheme.replace(/\/\/.*@$/, '//') : ''}${path}${end < 0 ? '' : `${mark}...`}`;
}

/** Any text from a manifest, short, and without the login and query of an address in it. */
export function shown(text, max) {
  let at = text.indexOf('://');
  if (at < 0) return short(text, max);
  while (at > 0 && /[a-z0-9+.-]/i.test(text[at - 1])) at--;
  // The address may hold a second one, with a login of its own.
  return short(text.slice(0, at) + redactUrl(text.slice(at)).replace(/\/\/[^/?#]*@/g, '//'), max);
}

const escapeText = (s) => s
  .replace(/[\\`*_[\]<|~]/g, '\\$&')
  .replace(/&(?=#?\w+;)/g, '\\&')
  // A zero-width space keeps GitHub from notifying people or linking issues.
  .replace(/[@#](?=\w)|\bwww(?=\.)/gi, '$&\u200b');

/** Text that Markdown shows as it is. Addresses become code, so they are not links. */
export function forMarkdown(s) {
  return oneLine(s).split(/((?:https?|file):\/\/[^\s"]*[^\s".,)])/i).map((part, i) => (i % 2 ? `\`${part.replaceAll('`', '%60')}\`` : escapeText(part))).join('');
}
