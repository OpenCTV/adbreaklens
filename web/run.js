// One check, from what the user typed to a report. Runs in a worker.

import { check, InputError, isAbsolute } from '../src/index.js';
import { decodeText } from '../src/text.js';
import { LoadError, makeLoader, statusHint, httpsNotes } from './load.js';

async function read(input, load, open) {
  const text = input.trim();
  if (!isAbsolute(text) || /\s/.test(text)) return { text };
  if (!/^https?:/i.test(text)) throw new LoadError('Only http and https addresses can be checked.');
  if (!open) throw new LoadError('This page does not open addresses.', text);
  let res;
  try {
    res = await load(text);
  } catch (e) {
    throw new LoadError(`Could not open the manifest: ${e.message}.`, text);
  }
  if (res.status >= 400) throw new LoadError(`The server answered ${res.status} for this address. ${statusHint(res.status)}`, [404, 410].includes(res.status) ? undefined : text);
  return { text: decodeText(res.bytes), url: res.url, address: text };
}

// Some hosts of this page, such as previews, forbid it to open other sites.
const refused = new Set();
globalThis.addEventListener?.('securitypolicyviolation', (e) => {
  if (e.effectiveDirective === 'connect-src') refused.add(e.blockedURI);
});
const isRefused = (url) => refused.has(url) || refused.has(new URL(url).origin);

/** Never throws. The result can be sent between threads: { report, text, address } or { error }. */
export async function runCheck({ input, older, secure, open = true }) {
  try {
    const { load, upgraded } = makeLoader({ secure, blocked: isRefused });
    const current = await read(input, load, open);
    const before = older.trim() ? await read(older, load, open) : undefined;
    const report = await check({ ...current, older: before?.text, load: open && current.url ? load : undefined });
    report.notes = httpsNotes(upgraded, [current.address, before?.address]);
    return { report, text: current.text, address: current.address };
  } catch (e) {
    if (e instanceof InputError || e instanceof LoadError) return { error: { message: e.message, url: e.url } };
    console.error(e);
    return { error: { message: 'The checker itself failed on this manifest. Please report it with the manifest attached.' } };
  }
}
