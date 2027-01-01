// A synthetic SCTE-35 cue for the test streams.

import { crc32 } from '../src/scte35.js';

/** splice_insert at 10 s: out of network with a break duration, or without one the return to the network. */
export function spliceInsert(seconds, time = 10) {
  const out = seconds === undefined ? 0 : 1;
  const bits = [];
  const put = (value, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push(Math.floor(value / 2 ** i) % 2);
  };
  put(0xfc, 8); put(0, 1); put(0, 1); put(3, 2); put(out ? 37 : 32, 12); put(0, 8); put(0, 1); put(0, 6); put(0, 33); put(0, 8); put(0xfff, 12);
  put(out ? 20 : 15, 12); put(5, 8);
  put(1, 32); put(0, 1); put(0x7f, 7);
  put(out, 1); put(1, 1); put(out, 1); put(0, 1); put(0xf, 4);
  put(1, 1); put(0x3f, 6); put(time * 90000, 33);
  if (out) {
    put(1, 1); put(0x3f, 6); put(seconds * 90000, 33);
  }
  put(1, 16); put(0, 8); put(0, 8);
  put(0, 16);
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const crc = crc32(Uint8Array.from(bytes));
  return Buffer.from([...bytes, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]);
}
