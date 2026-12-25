// Limits on what one response may cost, shared by the command and the page.

/** No media segment that this tool needs comes close to this. */
export const MAX_FILE = 64e6;

/** Carries what was downloaded before the refusal, so that it still counts. */
export class TooLargeError extends Error {
  constructor(limit, bytesRead) {
    super(`the file is larger than ${limit / 1e6} MB`);
    this.bytesRead = bytesRead;
  }
}

/** "0-99" or "100-" as { from, to }. */
export function parseRange(range) {
  const m = /^\s*(\d{1,15})-(\d{0,15})\s*$/.exec(range);
  const [from, to] = m ? [Number(m[1]), m[2] ? Number(m[2]) : Infinity] : [];
  if (!m || to < from) throw new Error('the manifest gives a byte range that is not valid');
  return { from, to };
}

/** Reads a response, and stops as soon as it has the bytes that were asked for. */
export async function readBody(res, range, limit = MAX_FILE) {
  // A server may ignore Range and send the file from its start.
  const { from, to } = range ? parseRange(range) : { from: 0, to: Infinity };
  const skip = res.status === 206 ? 0 : from;
  const wanted = to - from + 1 + skip;
  const chunks = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader && size < wanted) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > limit && wanted > limit) {
      reader.cancel().catch(() => {});
      throw new TooLargeError(limit, size);
    }
  }
  if (size >= wanted) reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes.slice(skip, wanted);
}
