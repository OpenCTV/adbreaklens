// Reads the few MP4 boxes the segment checks need.

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex', 'moof', 'traf', 'sinf', 'schi']);
const SAMPLE_ENTRY_HEADER = { video: 78, audio: 28 };

const MAX_DEPTH = 16;

/** The file is not what its own boxes say, for example because it was cut off. */
export class MediaError extends Error {}

const type4 = (v, p) => String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
const u64 = (v, p) => v.getUint32(p) * 4294967296 + v.getUint32(p + 4);

/** Calls visit(type, view, bodyStart, end) for each box, containers included. */
function walk(view, pos, end, visit, depth = 0) {
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = type4(view, pos + 4);
    let body = pos + 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = u64(view, pos + 8);
      body += 8;
    } else if (size === 0) size = end - pos;
    if (size < 8) return;
    const stop = Math.min(pos + size, end);
    visit(type, view, body, stop);
    if (CONTAINERS.has(type)) {
      if (depth < MAX_DEPTH) walk(view, body, stop, visit, depth + 1);
      else throw new MediaError('Boxes are nested too deep');
    }
    pos += size;
  }
}

// Reading past the end of the data means that a box is shorter than it says.
const guarded = (parse) => (...args) => {
  try {
    return parse(...args);
  } catch (e) {
    throw e instanceof RangeError ? new MediaError('A box ends too early') : e;
  }
};

const TOP_LEVEL = new Set(['ftyp', 'styp', 'moov', 'sidx', 'moof', 'mdat', 'emsg', 'prft', 'mfra']);

/** Whether the last box needs more bytes than the file has. */
export function isCutOff(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let pos = 0; pos + 8 <= bytes.length;) {
    let size = view.getUint32(pos);
    if (!TOP_LEVEL.has(type4(view, pos + 4)) && pos === 0) return false;
    if (size === 1 && pos + 16 <= bytes.length) size = u64(view, pos + 8);
    if (size < 8) return false;
    if (pos + size > bytes.length) return TOP_LEVEL.has(type4(view, pos + 4));
    pos += size;
  }
  return false;
}

export const parseInit = guarded((bytes) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = { mediaTime: 0, defaults: {} };
  let sawMoov = false;
  const entry = (v, pos, end) => {
    const type = type4(v, pos + 4);
    out.sampleEntry = type;
    const size = pos + v.getUint32(pos);
    const header = /^(mp4a|enca|ac-3|ec-3|ac-4|Opus|fLaC)$/.test(type) ? SAMPLE_ENTRY_HEADER.audio : SAMPLE_ENTRY_HEADER.video;
    out.encrypted = /^enc[avts]$/.test(type);
    walk(v, pos + 8 + header, Math.min(size, end), (t, w, b, e) => {
      if (t === 'frma') out.sampleEntry = type4(w, b);
      if (t === 'avcC') out.codecTail = [1, 2, 3].map((i) => w.getUint8(b + i).toString(16).padStart(2, '0')).join('');
      if (t === 'tenc' && e >= b + 24) {
        out.kid = [...new Uint8Array(w.buffer, w.byteOffset + b + 8, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
        out.isProtected = w.getUint8(b + 6) === 1;
      }
    });
  };
  walk(view, 0, view.byteLength, (type, v, b, e) => {
    if (type === 'moov') sawMoov = true;
    else if (type === 'mdhd') out.timescale = v.getUint32(b + (v.getUint8(b) === 1 ? 20 : 12));
    else if (type === 'mvhd') out.movieTimescale = v.getUint32(b + (v.getUint8(b) === 1 ? 20 : 12));
    else if (type === 'hdlr') out.handler ??= type4(v, b + 8);
    else if (type === 'elst') {
      const v1 = v.getUint8(b) === 1;
      const n = v.getUint32(b + 4);
      for (let i = 0, p = b + 8; i < n && p < e; i++, p += v1 ? 20 : 12) {
        const mediaTime = v1 ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
        if (mediaTime >= 0) {
          out.mediaTime = mediaTime;
          break;
        }
      }
    } else if (type === 'stsd' && e > b + 16) entry(v, b + 8, e);
    else if (type === 'trex') out.defaults = { duration: v.getUint32(b + 12), flags: v.getUint32(b + 20) };
  });
  return sawMoov ? out : undefined;
});

const isSync = (flags) => !(flags & 0x10000);

/** Start time, duration and first-sample type, in media timescale units. */
export const parseSegment = guarded((bytes, init) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = { duration: 0 };
  let traf = {};
  let firstTrun = true;
  walk(view, 0, view.byteLength, (type, v, b, e) => {
    const full = () => v.getUint32(b) & 0xffffff;
    if (type === 'tfhd') {
      const flags = full();
      let p = b + 8;
      if (flags & 1) p += 8;
      if (flags & 2) p += 4;
      traf = { ...init?.defaults };
      if (flags & 8) { traf.duration = v.getUint32(p); p += 4; }
      if (flags & 0x10) p += 4;
      if (flags & 0x20) traf.flags = v.getUint32(p);
    } else if (type === 'tfdt') {
      const t = v.getUint8(b) === 1 ? u64(v, b + 4) : v.getUint32(b + 4);
      out.decodeTime ??= t;
    } else if (type === 'trun') {
      const version = v.getUint8(b);
      const flags = full();
      const n = v.getUint32(b + 4);
      let p = b + 8;
      if (flags & 1) p += 4;
      let firstFlags;
      if (flags & 4) { firstFlags = v.getUint32(p); p += 4; }
      // The count is a claim. Without fields per sample, nothing backs it.
      const fields = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length;
      if (n * fields * 4 > e - p) throw new MediaError('The sample table ends too early');
      const listed = fields ? n : Math.min(n, 1);
      let dts = 0;
      for (let i = 0; i < listed; i++) {
        let duration = traf.duration ?? 0;
        let sampleFlags = i === 0 && firstFlags !== undefined ? firstFlags : traf.flags;
        let offset = 0;
        if (flags & 0x100) { duration = v.getUint32(p); p += 4; }
        if (flags & 0x200) p += 4;
        if (flags & 0x400) { sampleFlags = v.getUint32(p); p += 4; }
        if (flags & 0x800) { offset = version ? v.getInt32(p) : v.getUint32(p); p += 4; }
        if (firstTrun) {
          if (i === 0) out.startsWithSync = sampleFlags === undefined ? undefined : isSync(sampleFlags);
          out.firstOffset = Math.min(out.firstOffset ?? Infinity, dts + offset);
        }
        dts += duration;
      }
      out.duration += fields ? dts : n * (traf.duration ?? 0);
      firstTrun = false;
    }
  });
  if (out.decodeTime === undefined) return undefined;
  out.start = out.decodeTime + (out.firstOffset ?? 0) - (init?.mediaTime ?? 0);
  return out;
});

/** Turns a sidx into the same runs a SegmentTimeline gives. */
export const parseSidx = guarded((bytes) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let out;
  walk(view, 0, view.byteLength, (type, v, b, e) => {
    if (type !== 'sidx' || out) return;
    const long = v.getUint8(b) === 1;
    const timescale = v.getUint32(b + 8);
    let t = long ? u64(v, b + 12) : v.getUint32(b + 12);
    let p = b + (long ? 28 : 20);
    const n = v.getUint16(p + 2);
    p += 4;
    const runs = [];
    for (let i = 0; i < n && p + 12 <= e; i++, p += 12) {
      const d = v.getUint32(p + 4);
      runs.push({ t, d, count: 1, index: i, explicit: true });
      t += d;
    }
    out = { timescale, runs };
  });
  return out;
});
