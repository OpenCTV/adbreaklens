// Loads files for the command line. The manifest decides which addresses are
// opened, and it may come from anyone, so this limits what it can reach.

import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MAX_FILE, parseRange, readBody } from './body.js';

const TIMEOUT = 20000;
const MAX_REDIRECTS = 10;

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15]]) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b:1::', 48], ['fc00::', 7], ['fe80::', 10]]) PRIVATE.addSubnet(net, bits, 'ipv6');

/** The IPv4 address inside a NAT64, 6to4 or IPv4-compatible IPv6 address. */
function embedded(address) {
  // The URL parser writes every form of an address the same way.
  const [head, tail] = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1).split('::').map((s) => (s ? s.split(':') : []));
  const groups = (tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head).map((g) => parseInt(g, 16));
  const [high, low] = groups[0] === 0x2002 ? groups.slice(1, 3) : groups.slice(6);
  const carries = groups[0] === 0x2002 || [[0x64, 0xff9b, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]].some((p) => p.every((g, i) => g === groups[i]));
  return carries ? [high >> 8, high & 255, low >> 8, low & 255].join('.') : undefined;
}

function isPrivateAddress(address) {
  if (isIP(address) !== 6) return PRIVATE.check(address, 'ipv4');
  const v4 = embedded(address);
  return PRIVATE.check(address, 'ipv6') || (v4 !== undefined && PRIVATE.check(v4, 'ipv4'));
}

async function isPrivate(url, lookup) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let found = [{ address: host }];
  if (!isIP(host)) {
    try {
      found = await lookup(host, { all: true });
    } catch {
      return false; // The request itself will say what is wrong.
    }
  }
  return found.some(({ address }) => isPrivateAddress(address));
}

const describe = (e) => (e.name === 'TimeoutError' ? `no answer after ${TIMEOUT / 1000} s` : e.cause?.code ?? e.cause?.message ?? e.message);

async function readFileRange(path, range) {
  // Devices and pipes can block or never end.
  if (!(await stat(path)).isFile()) throw new Error('it is not a regular file');
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const { from, to } = range ? parseRange(range) : { from: 0, to: Infinity };
    const length = Math.max(0, Math.min(to + 1, size) - from);
    if (length > MAX_FILE) throw new Error(`the file is larger than ${MAX_FILE / 1e6} MB`);
    const { buffer, bytesRead } = await file.read(new Uint8Array(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Reads what the user named: a file, a pipe or standard input. */
export async function readInput(stream) {
  const chunks = [];
  let size = 0;
  for await (const c of stream) {
    chunks.push(c);
    size += c.length;
    if (size > MAX_FILE) throw new Error(`it is larger than ${MAX_FILE / 1e6} MB`);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
export const readPath = (path) => readInput(createReadStream(path));

/**
 * @param {object} options
 * @param {string} [options.manifest]      URL of the manifest that names the media. None for standard input.
 * @param {string[]} [options.others]      Other URLs that the user named.
 * @param {object} [options.headers]       Sent to the servers the user named only.
 * @param {string[]} [options.headerHosts] Other hosts that may get the headers.
 * @param {boolean} [options.allowPrivate] Let a public manifest name private hosts.
 * @returns `load`, and `withheld`: hosts that were asked without the headers.
 */
export function makeLoad({ manifest, others = [], headers = {}, headerHosts = [], allowPrivate = false, fetch = globalThis.fetch, lookup = dnsLookup }) {
  const source = manifest && new URL(manifest);
  const isLocal = source?.protocol === 'file:';
  const web = [source, ...others.map((u) => new URL(u))].filter((u) => u && u.protocol !== 'file:');
  const origins = new Set(web.map((u) => u.origin));
  const plainHttp = !web.some((u) => u.protocol === 'https:');
  const withheld = new Set();
  const hasHeaders = Object.keys(headers).length > 0;
  let publicManifest;

  const trusted = (url) => origins.has(url.origin) || (headerHosts.includes(url.host) && (url.protocol === 'https:' || plainHttp));

  async function checkHost(url) {
    if (allowPrivate || !source || isLocal || origins.has(url.origin)) return;
    publicManifest ??= isPrivate(source, lookup).then((is) => !is);
    if (await publicManifest && await isPrivate(url, lookup)) throw new Error('a public manifest points at a private address. Use --allow-private to open it');
  }

  async function loadWeb(address, range) {
    let url = new URL(address);
    const signal = AbortSignal.timeout(TIMEOUT);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!/^https?:$/.test(url.protocol)) throw new Error(`${url.protocol} addresses are not opened`);
      await checkHost(url);
      const send = trusted(url);
      if (hasHeaders && !send) withheld.add(url.host);
      const res = await fetch(url.href, { headers: { ...(send ? headers : {}), ...(range ? { Range: `bytes=${range}` } : {}) }, redirect: 'manual', signal });
      const next = [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location');
      if (next || res.status >= 400) res.body?.cancel().catch(() => {});
      if (next) {
        url = new URL(next, url);
        continue;
      }
      // Without the header this answer says nothing about the stream.
      if (hasHeaders && !send && [401, 403].includes(res.status)) throw new Error(`the server answered ${res.status} without your --header. To send it there, add --header-host ${url.host}`);
      return { status: res.status, bytes: res.status >= 400 ? new Uint8Array() : await readBody(res, range), url: url.href };
    }
    throw new Error('too many redirects');
  }

  async function loadFile(address, range) {
    if (!isLocal) throw new Error('only a manifest that is itself a local file may name local files');
    // On Windows, file://host/ opens a network share and logs in to it.
    if (source.host !== new URL(address).host) throw new Error('files on another computer are not opened');
    try {
      return { status: 200, bytes: await readFileRange(fileURLToPath(address), range) };
    } catch (e) {
      if (e.code === 'ENOENT') return { status: 404, bytes: new Uint8Array() };
      throw e;
    }
  }

  async function load(address, range) {
    try {
      return await (/^file:/i.test(address) ? loadFile : loadWeb)(address, range);
    } catch (e) {
      throw new Error(describe(e), { cause: e });
    }
  }
  return { load, withheld };
}
