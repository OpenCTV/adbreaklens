// Loads files for the page. Browsers limit what a web page may open, so this
// retries http addresses as https and works out why a request failed.

import { readBody } from '../src/body.js';

const TIMEOUT = 20000;

/** `url` is set when another way of checking the stream may still work. */
export class LoadError extends Error {
  constructor(message, url) {
    super(message);
    this.url = url;
  }
}

// Browsers treat the user's own machine as safe, so http works there.
const isOwnMachine = (host) => /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1\])$/i.test(host);

/** The https form of an address that a page on https may not open. */
export function asHttps(url, secure) {
  if (!secure || !/^http:/i.test(url)) return undefined;
  const parsed = new URL(url);
  if (isOwnMachine(parsed.hostname)) return undefined;
  parsed.protocol = 'https:';
  return parsed.href;
}

const isWebPage = (res) => /text\/html/i.test(res.headers.get('content-type') ?? '');

/**
 * @param {object} options
 * @param {boolean} options.secure     Whether the page itself is on https.
 * @param {Function} [options.fetch]
 * @param {Function} [options.blocked] (url) => whether the page's own security policy refused it.
 * @param {Function} [options.online]
 */
export function makeLoader({ secure, fetch = globalThis.fetch.bind(globalThis), blocked = () => false, online = () => navigator.onLine !== false, timeout = TIMEOUT }) {
  const upgraded = new Set();
  // Hosts that did not answer on https. One try is enough for each.
  const silent = new Map();
  const probes = new Map();

  /**
   * A failed fetch looks the same whatever the reason. A no-cors request
   * tells more: it succeeds when the server is there but refuses web pages.
   */
  function answers(url) {
    const { origin } = new URL(url);
    if (!probes.has(origin)) {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), timeout);
      probes.set(origin, fetch(url, { mode: 'no-cors', credentials: 'omit', signal: stop.signal })
        .then(() => true, () => false)
        .finally(() => {
          clearTimeout(timer);
          stop.abort();
        }));
    }
    return probes.get(origin);
  }

  async function reason(error, url) {
    if (error.name === 'TimeoutError') return { silent: true, text: 'the server did not answer in time' };
    if (!online()) return { silent: true, text: 'your browser is offline' };
    // Browsers announce a policy refusal just after the request fails.
    await new Promise((r) => setTimeout(r, 50));
    if (blocked(url)) return { text: 'the site that hosts this page does not let it open other addresses' };
    if (await answers(url)) return { text: 'the server answers, but it does not allow web pages to read this file (CORS)' };
    return { silent: true, text: 'the browser got no usable answer. The address may be wrong, the server offline or private, or its certificate invalid' };
  }

  /** (url, range) => { status, bytes, url }. Throws with a readable reason. */
  async function load(address, range) {
    const https = asHttps(address, secure);
    const url = https ?? address;
    const { origin } = new URL(url);
    if (https && silent.has(origin)) throw new Error(silent.get(origin));
    let res;
    let bytes;
    try {
      res = await fetch(url, { headers: range ? { Range: `bytes=${range}` } : {}, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      const why = await reason(e, url);
      const message = https ? `the address is http, which a page on https may not open. Tried as https, ${why.text}` : why.text;
      if (https && why.silent) silent.set(origin, message);
      throw new Error(message);
    }
    // The https side of a host can be another site, so a bad answer there says
    // nothing about the http address in the manifest.
    if (https && (res.status >= 400 || isWebPage(res))) {
      throw new Error(`the address is http, which a page on https may not open. Tried as https, the server ${res.status >= 400 ? `answered ${res.status}` : 'sent a web page'}`);
    }
    if (https) upgraded.add(address);
    try {
      bytes = res.status >= 400 ? new Uint8Array() : await readBody(res, range);
    } catch (e) {
      throw new Error(e.name === 'TimeoutError' ? 'the server did not send the whole file in time' : e.message, { cause: e });
    }
    return { status: res.status, bytes, url: res.url || url };
  }

  return { load, upgraded };
}

/** What a refused status most likely means for a stream address. */
export function statusHint(status) {
  if (status === 401 || status === 403) return 'It may need a login or a fresh session token, or be limited to some countries or networks.';
  if (status === 404 || status === 410) return 'The address may be wrong, or the stream or its session has ended.';
  if (status === 429) return 'It is getting too many requests. Try again in a minute.';
  return status >= 500 ? 'The problem is on the server. Try again later.' : '';
}

/** Tells the reader which addresses were changed to https. */
export function httpsNotes(upgraded, manifests) {
  const media = [...upgraded].filter((u) => !manifests.includes(u)).length;
  const notes = [];
  if (media < upgraded.size) notes.push('The manifest address is http. This page is on https and may not open that, so it opened the same address as https.');
  if (media) notes.push(`${media} media ${media === 1 ? 'file has an http address and was' : 'files have http addresses and were'} opened as https instead. Browser players on https pages cannot load http media, so use https addresses in the manifest.`);
  return notes;
}

/** The launch page's report form. It gets the kind of failure, never the address. */
export const reportLink = (launchPage) => (launchPage ? `${launchPage}#report=will-not-open` : undefined);
