// Reads the parts of an SCTE-35 splice_info_section that matter for an ad
// break: the command, the break duration and the segmentation descriptors.
// Lengths are measured against the syntax, so a wrong length field is reported
// as a problem and does not shift everything after it.

export function decodeBase64(text) {
  const clean = text.replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return undefined;
  try {
    return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

class Bits {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
    this.end = bytes.length * 8;
  }
  read(n) {
    this.need(n);
    let v = 0;
    for (let i = 0; i < n; i++, this.pos++) v = v * 2 + ((this.bytes[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
    return v;
  }
  skip(n) {
    this.need(n);
    this.pos += n;
  }
  need(n) {
    if (this.pos + n > this.end) throw new Error('it ends too early');
  }
}

const LEGACY_LENGTH = 0xfff;
const CUEI = 0x43554549;
// A section has at most 4,093 bytes after its length, and the shortest descriptor
// that says something about a break takes 11.
const MAX_DESCRIPTORS = 372;
const COMMANDS = { 0: 'splice_null', 4: 'splice_schedule', 5: 'splice_insert', 6: 'time_signal', 7: 'bandwidth_reservation', 255: 'private_command' };

export const SEGMENTATION_TYPES = {
  0x10: 'Program start', 0x11: 'Program end', 0x20: 'Chapter start', 0x21: 'Chapter end',
  0x22: 'Break start', 0x23: 'Break end',
  0x30: 'Provider ad start', 0x31: 'Provider ad end', 0x32: 'Distributor ad start', 0x33: 'Distributor ad end',
  0x34: 'Provider placement opportunity start', 0x35: 'Provider placement opportunity end',
  0x36: 'Distributor placement opportunity start', 0x37: 'Distributor placement opportunity end',
  0x3c: 'Provider promotion start', 0x3d: 'Provider promotion end', 0x3e: 'Distributor promotion start', 0x3f: 'Distributor promotion end',
  0x44: 'Provider ad block start', 0x45: 'Provider ad block end', 0x46: 'Distributor ad block start', 0x47: 'Distributor ad block end',
  0x40: 'Unscheduled event start', 0x41: 'Unscheduled event end', 0x50: 'Network start', 0x51: 'Network end',
};

/** Table 23 of SCTE 35 leaves every other value reserved. */
const isDefinedType = (id) => id <= 0x02 || (id >= 0x10 && id <= 0x1a) || (id >= 0x20 && id <= 0x27) || (id >= 0x30 && id <= 0x47) || id === 0x50 || id === 0x51;

function spliceTime(bits) {
  if (bits.read(1)) {
    bits.skip(6);
    return bits.read(33) / 90000;
  }
  bits.skip(7);
  return undefined;
}

function spliceInsert(bits, out) {
  out.eventId = bits.read(32);
  out.cancel = bits.read(1) === 1;
  bits.skip(7);
  if (out.cancel) return;
  out.outOfNetwork = bits.read(1) === 1;
  const program = bits.read(1);
  const hasDuration = bits.read(1);
  const immediate = bits.read(1);
  bits.skip(4);
  if (program && !immediate) out.time = spliceTime(bits);
  if (!program) {
    const n = bits.read(8);
    for (let i = 0; i < n; i++) {
      bits.skip(8);
      if (!immediate) spliceTime(bits);
    }
  }
  if (hasDuration) {
    out.autoReturn = bits.read(1) === 1;
    bits.skip(6);
    out.breakDuration = bits.read(33) / 90000;
  }
  bits.skip(32);
}

/** Only read to find where it ends. */
function spliceSchedule(bits) {
  for (let left = bits.read(8); left > 0; left--) {
    bits.skip(32);
    const cancel = bits.read(1);
    bits.skip(7);
    if (cancel) continue;
    bits.skip(1);
    const program = bits.read(1);
    const hasDuration = bits.read(1);
    bits.skip(5);
    if (program) bits.skip(32);
    else bits.skip(bits.read(8) * 40);
    if (hasDuration) bits.skip(40);
    bits.skip(32);
  }
}

function segmentation(bits) {
  const d = { eventId: bits.read(32) };
  d.cancel = bits.read(1) === 1;
  bits.skip(7);
  if (d.cancel) return d;
  const program = bits.read(1);
  const hasDuration = bits.read(1);
  bits.skip(6);
  if (!program) {
    const n = bits.read(8);
    bits.skip(n * 48);
  }
  if (hasDuration) d.duration = bits.read(40) / 90000;
  bits.skip(8);
  bits.skip(bits.read(8) * 8);
  d.type = bits.read(8);
  bits.skip(16);
  d.typeName = SEGMENTATION_TYPES[d.type];
  return d;
}

const hex = (n) => `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
const bytesOf = (n) => `${n} ${n === 1 ? 'byte' : 'bytes'}`;

/** Things to report about a section that can still be read. */
function judge(out) {
  for (const d of out.descriptors) {
    if (d.type !== undefined && !isDefinedType(d.type)) out.problems.push({ kind: 'reserved', message: `its segmentation type ${hex(d.type)} is reserved` });
  }
  if (out.command === 'splice_insert' && out.outOfNetwork === false && out.breakDuration !== undefined) out.problems.push({ kind: 'return-duration', message: 'it returns to the network, but it also carries a break duration' });
  return out;
}

function readDescriptors(bits, out) {
  const length = bits.read(16);
  const start = bits.pos;
  const wrong = (message) => out.problems.push({ kind: 'length', message });
  const loopEnd = start + length * 8;
  if (loopEnd > bits.end) wrong(`its descriptor_loop_length is ${length}, which runs ${bytesOf((loopEnd - bits.end) / 8)} past the descriptors`);
  const limit = Math.min(loopEnd, bits.end);
  const sectionEnd = bits.end;
  while (bits.pos < limit) {
    if (bits.pos + 16 > limit) return wrong('its descriptor loop ends inside a descriptor');
    const tag = bits.read(8);
    const size = bits.read(8);
    const end = bits.pos + size * 8;
    if (end > limit) return wrong(`a descriptor says it is ${bytesOf(size)} long, which runs past the end of the descriptor loop`);
    bits.end = end;
    try {
      const identifier = bits.read(32);
      if (tag === 2 && identifier === CUEI) out.descriptors.push(segmentation(bits));
    } catch {
      wrong(`a descriptor says it is ${bytesOf(size)} long, which is too short for its content`);
    }
    bits.end = sectionEnd;
    bits.pos = end;
  }
}

/**
 * Returns { error } when the section cannot be used. A section that can be
 * read may still have `problems`: [{ kind, message }], where kind is length,
 * reserved or return-duration.
 */
export function parseScte35(bytes) {
  if (!bytes?.length) return { error: 'it is empty' };
  if (bytes[0] !== 0xfc) return { error: `it starts with 0x${bytes[0].toString(16).padStart(2, '0')}, but a splice_info_section starts with 0xfc` };
  if (bytes.length < 3) return { error: 'it ends too early' };
  const length = 3 + (((bytes[1] & 0x0f) << 8) | bytes[2]);
  if (bytes.length < length) return { error: `it says it is ${length} bytes long, but only ${bytes.length} are there` };
  const section = bytes.subarray(0, length);
  if (crc32(section) !== 0) return { error: 'its checksum (CRC-32) is wrong, so the bytes were changed or cut after it was made' };

  const out = { descriptors: [], problems: [] };
  if (bytes.length > length) out.problems.push({ kind: 'length', message: `its section_length ends it after ${bytesOf(length)}, but ${bytesOf(bytes.length - length)} more follow` });
  try {
    const bits = new Bits(section);
    bits.end -= 32;
    bits.skip(24 + 8);
    out.encrypted = bits.read(1) === 1;
    bits.skip(6);
    out.ptsAdjustment = bits.read(33) / 90000;
    bits.skip(8 + 12);
    const declared = bits.read(12);
    const type = bits.read(8);
    out.command = COMMANDS[type] ?? `command ${type}`;
    if (out.encrypted) return out;
    if (!COMMANDS[type]) out.problems.push({ kind: 'reserved', message: `its splice_command_type ${hex(type)} is reserved` });
    const start = bits.pos;
    if (type === 4) spliceSchedule(bits);
    else if (type === 5) spliceInsert(bits, out);
    else if (type === 6) out.time = spliceTime(bits);
    else if (type !== 0 && type !== 7) {
      // Only the length field says where these commands end.
      if (declared === LEGACY_LENGTH) return out;
      bits.skip(declared * 8);
    }
    const actual = (bits.pos - start) / 8;
    if (declared !== LEGACY_LENGTH && declared !== actual) out.problems.push({ kind: 'length', message: `its splice_command_length is ${declared}, but its ${out.command} command takes ${bytesOf(actual)}` });
    readDescriptors(bits, out);
  } catch (e) {
    return { error: e.message };
  }
  return judge(out);
}

const uint = (node, name) => (/^\s*\d+\s*$/.test(node?.attr(name) ?? '') ? Number(node.attr(name)) : undefined);
const ticks = (node, name) => (uint(node, name) === undefined ? undefined : uint(node, name) / 90000);
const isTrue = (node, name) => /^\s*(true|1)\s*$/i.test(node.attr(name) ?? '');
const XML_COMMANDS = { SpliceNull: 0, SpliceSchedule: 4, SpliceInsert: 5, TimeSignal: 6, BandwidthReservation: 7, PrivateCommand: 255 };

/** Reads the XML form, a <SpliceInfoSection>, into the same shape. */
export function parseScte35Xml(node) {
  const command = node.children.find((c) => Object.hasOwn(XML_COMMANDS, c.name));
  if (!command) return { error: 'its SpliceInfoSection has no command' };
  const out = { descriptors: [], problems: [], ptsAdjustment: ticks(node, 'ptsAdjustment') ?? 0, encrypted: node.first('EncryptedPacket') !== undefined, command: COMMANDS[XML_COMMANDS[command.name]] };
  if (command.name === 'TimeSignal') out.time = ticks(command.first('SpliceTime'), 'ptsTime');
  if (command.name === 'SpliceInsert') {
    out.eventId = uint(command, 'spliceEventId') ?? 0;
    out.cancel = isTrue(command, 'spliceEventCancelIndicator');
    if (!out.cancel) {
      out.outOfNetwork = isTrue(command, 'outOfNetworkIndicator');
      if (!isTrue(command, 'spliceImmediateFlag')) out.time = ticks(command.first('Program')?.first('SpliceTime'), 'ptsTime');
      const length = command.first('BreakDuration');
      if (length) {
        out.autoReturn = isTrue(length, 'autoReturn');
        out.breakDuration = ticks(length, 'duration') ?? 0;
      }
    }
  }
  const descriptors = node.all('SegmentationDescriptor');
  if (descriptors.length > MAX_DESCRIPTORS) return { error: `it has ${descriptors.length} segmentation descriptors, more than fit in one SCTE-35 section` };
  for (const n of descriptors) {
    const d = { eventId: uint(n, 'segmentationEventId') ?? 0, cancel: isTrue(n, 'segmentationEventCancelIndicator') };
    if (!d.cancel) {
      const duration = ticks(n, 'segmentationDuration');
      if (duration !== undefined) d.duration = duration;
      d.type = uint(n, 'segmentationTypeId');
      d.typeName = SEGMENTATION_TYPES[d.type];
    }
    out.descriptors.push(d);
  }
  return judge(out);
}

const isStart = (d) => [0x22, 0x30, 0x32, 0x34, 0x36].includes(d.type);

/** Breaks this cue opens without saying how long they last. */
export function openEnded(cue) {
  if (!cue || cue.error || cue.cancel) return [];
  const out = cue.descriptors.filter((d) => isStart(d) && !d.duration).map((d) => ({ eventId: d.eventId, type: d.type, name: d.typeName }));
  if (cue.command === 'splice_insert' && cue.outOfNetwork && !cue.breakDuration && !cue.descriptors.some((d) => isStart(d) && d.duration)) out.push({ eventId: cue.eventId, name: 'splice_insert out' });
  return out;
}

/**
 * Whether this cue ends the given break. An end of the right kind counts even
 * when its event id differs, because encoders do not all repeat the id.
 */
export function closes(cue, start) {
  if (!cue || cue.error) return false;
  if (start.type === undefined) return cue.command === 'splice_insert' && (cue.cancel ? cue.eventId === start.eventId : !cue.outOfNetwork);
  return cue.descriptors.some((d) => (d.cancel ? d.eventId === start.eventId : d.type === start.type + 1));
}

/** Segments and breaks this cue opens, with the length it gives them. */
export function timedStarts(cue) {
  if (!cue || cue.error || cue.cancel) return [];
  const out = cue.descriptors.filter((d) => isStart(d) && d.duration).map((d) => ({ eventId: d.eventId, type: d.type, name: d.typeName, duration: d.duration }));
  if (cue.command === 'splice_insert' && cue.outOfNetwork && cue.breakDuration) out.push({ eventId: cue.eventId, name: 'splice_insert out', duration: cue.breakDuration });
  return out;
}

/** The end cue for this very event, which must repeat its id. */
export function endsEvent(cue, start) {
  if (!cue || cue.error || cue.cancel) return false;
  if (start.type === undefined) return cue.command === 'splice_insert' && !cue.outOfNetwork && cue.eventId === start.eventId;
  return cue.descriptors.some((d) => !d.cancel && d.eventId === start.eventId && d.type === start.type + 1);
}

/** Whether this cue only ends something, and opens nothing. */
export function onlyEnds(cue) {
  if (!cue || cue.error || cue.cancel || cue.outOfNetwork) return false;
  const kinds = cue.descriptors.filter((d) => !d.cancel);
  return (cue.command === 'splice_insert' || kinds.length > 0) && kinds.every((d) => [0x23, 0x31, 0x33, 0x35, 0x37].includes(d.type));
}

/** The break length the cue announces, in seconds, if it announces one. */
export function announcedBreak(cue) {
  if (!cue || cue.error) return undefined;
  if (cue.command === 'splice_insert' && cue.outOfNetwork) return cue.breakDuration;
  // Only opportunities and breaks describe the whole break.
  return cue.descriptors.find((d) => [0x22, 0x34, 0x36].includes(d.type) && d.duration)?.duration;
}
