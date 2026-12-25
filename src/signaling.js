// How ad breaks are signaled in the manifest: the form of EventStreams and
// SCTE-35 cues, and the Period details that DASH-IF asks for around an ad.
// Each check follows one clause, named in rules.js.

import { short } from './text.js';
import { onlyEnds } from './scte35.js';
import { FRAME, clock, secs } from './check.js';

const SCTE35_NAMESPACE = 'http://www.scte.org/schemas/35';
const XML = 'urn:scte:scte35:2013:xml';
const XML_BIN = 'urn:scte:scte35:2014:xml+bin';
const XML_BIN_2013 = 'urn:scte:scte35:2013:xml+bin';
const CONTINUITY = ['urn:mpeg:dash:period-continuity:2015', 'urn:mpeg:dash:period-connectivity:2015'];
// One frame at the slowest common broadcast rate, 24000/1001 frames a second.
const ONE_FRAME = 1001 / 24000;

const nameOf = (event) => (event.id === undefined ? 'An SCTE-35 cue' : `SCTE-35 cue "${short(event.id)}"`);

function checkStream(period, stream, ctx) {
  const here = { period: period.index, line: stream.line };
  if (!stream.scheme.trim()) ctx.add('event-scheme-missing', 'broken', here, `An EventStream in ${period.label} has no schemeIdUri.`, `Set schemeIdUri, for example to "${XML_BIN}" for SCTE-35 cues.`);

  const late = stream.events.findIndex((e, i) => i > 0 && e.raw < stream.events[i - 1].raw);
  if (late > 0) ctx.add('events-out-of-order', 'note', { ...here, line: stream.events[late].line }, `An event in ${period.label} has presentationTime ${stream.events[late].raw}, but it is listed after one with ${stream.events[late - 1].raw}.`, 'Sort the Event elements by presentationTime.');
}

/** What the two SCTE-35 schemes allow inside an Event (SCTE 214-1). */
function checkForm(period, stream, event, ctx) {
  const here = { period: period.index, line: event.line };
  const name = `${nameOf(event)} in ${period.label}`;
  const signals = event.node.all('Signal');
  const inside = signals.flatMap((s) => s.children.filter((c) => c.name === 'SpliceInfoSection' || c.name === 'Binary'));
  const nothing = !event.spliceXml && event.binary === undefined;

  if (event.node.attr('messageData') !== undefined) ctx.add('cue-in-message-data', 'risky', here, `${name} has a messageData attribute.`, 'Remove messageData and put the cue inside the Event, in <Signal><Binary>.');
  if (inside.length > 1) ctx.add('several-cues-in-event', 'risky', here, `${name} holds ${inside.length} SCTE-35 sections in one Event.`, 'Give each section its own Event.');

  // An empty Event is reported as unreadable.
  if (nothing && !event.payload) return;
  if (nothing) ctx.add('cue-form', 'risky', here, `${name} holds something that is not an SCTE-35 cue.`, 'Put the cue in <Signal><Binary>.');
  else if (stream.scheme === XML_BIN && event.spliceXml) ctx.add('cue-form', 'risky', here, `${name} holds a SpliceInfoSection, but its scheme ${XML_BIN} promises base64 in a Binary element.`, `Send the cue as <Signal><Binary>, or use the scheme ${XML}.`);
  else if (!inside.length) ctx.add('cue-form', 'note', here, `${name} is not wrapped in a Signal element.`, 'Put a <Signal> element around the cue.');
  else if (stream.scheme === XML && !signals.some((s) => s.namespace === SCTE35_NAMESPACE)) ctx.add('cue-form', 'note', here, `${name} uses the namespace "${short(signals[0].namespace)}". SCTE 35 defines ${SCTE35_NAMESPACE}.`, `Declare xmlns="${SCTE35_NAMESPACE}" on the Signal element.`);
}

function checkDuration(period, event, ctx) {
  const { cue } = event;
  if (event.duration === undefined && onlyEnds(cue)) ctx.add('end-event-duration', 'note', { period: period.index, line: event.line }, `${nameOf(event)} in ${period.label} ends a break, but its Event has no duration, which means that it goes on without end.`, 'Set duration="0" on the Event of an end cue.');
  if (!cue || cue.error || event.duration === undefined || ctx.lengthReported.includes(event)) return;
  const announced = [cue.breakDuration, ...cue.descriptors.map((d) => d.duration)].filter((d) => d !== undefined);
  if (!announced.length || announced.some((a) => Math.abs(event.duration - a) <= ONE_FRAME)) return;
  ctx.add('event-duration', 'note', { period: period.index, line: event.line }, `${nameOf(event)} in ${period.label} announces ${announced.map(secs).join(' and ')}, but its Event duration is ${secs(event.duration)}.`, 'Set Event@duration to the length in the cue, in units of the EventStream timescale.');
}

/** Several streams with one scheme can only be told apart by @value. */
function checkValues(period, ctx) {
  for (const scheme of [XML, XML_BIN]) {
    const streams = period.events.filter((s) => s.scheme === scheme);
    if (streams.length < 2) continue;
    const seen = new Set();
    for (const s of streams) {
      const here = { period: period.index, line: s.line };
      const fix = 'Give each EventStream its own value, for example the PID of its cue stream.';
      if (s.value === undefined) ctx.add('cue-stream-value', 'risky', here, `${period.label} has ${streams.length} EventStreams with the scheme ${scheme}, and one of them has no value.`, fix);
      else if (seen.has(s.value)) ctx.add('cue-stream-value', 'risky', here, `${period.label} has more than one EventStream with the scheme ${scheme} and the value "${short(s.value)}".`, fix);
      else seen.add(s.value);
    }
  }
}

function checkSchemes(mpd, ctx) {
  for (const p of mpd.periods) {
    const node = [...p.node.all('EventStream'), ...p.node.deep('InbandEventStream')].find((n) => n.attr('schemeIdUri') === XML_BIN_2013);
    if (node) ctx.add('cue-scheme', 'note', { period: p.index, line: node.line }, `${p.label} uses the scheme ${XML_BIN_2013}. SCTE 35 and SCTE 214-1 define ${XML_BIN}.`, `Use ${XML_BIN}, unless a player you support expects the older name.`);
  }
}

/** An ad that was cut short may leave its old duration behind, with an Event that ends in time. */
const endsWithEvent = (period, length) => period.events.some((s) => s.events.some((e) => e.duration !== undefined && Math.abs(e.time + e.duration - length) <= FRAME));

function checkPeriodForm(mpd, ctx) {
  const inOrder = mpd.periods.every((p, i) => !i || !(p.start < mpd.periods[i - 1].start));
  // Assets seen before the previous Period.
  const earlier = new Set();
  mpd.periods.forEach((p, i) => {
    const prev = mpd.periods[i - 1];
    if (!prev) return;
    if (i > 1) earlier.add(mpd.periods[i - 2].assetId);
    const here = { period: p.index, line: p.line };

    if (inOrder && p.explicitStart !== undefined && prev.start !== undefined && prev.explicitDuration !== undefined) {
      const over = prev.start + prev.explicitDuration - p.start;
      if (over > FRAME && !endsWithEvent(prev, p.start - prev.start)) ctx.add('period-overlap', 'note', here, `${prev.label} has a duration that runs to ${clock(prev.start + prev.explicitDuration)}, but ${p.label} already starts at ${clock(p.start)}.`, `If the cut after ${secs(p.start - prev.start)} is intended, set the duration of ${prev.label} to that.`);
    }

    if (p.assetId === undefined) return;
    if (p.assetId === prev.assetId) {
      const before = new Set(prev.tracks.filter((t) => t.id !== undefined).map((t) => `${t.id}|${t.type}`));
      for (const t of p.tracks) {
        if (t.id === undefined || !before.has(`${t.id}|${t.type}`)) continue;
        if (t.node.all('SupplementalProperty').some((s) => CONTINUITY.includes(s.attr('schemeIdUri')))) continue;
        ctx.add('continuity-not-signaled', 'note', { ...here, track: t.type, line: t.line }, `The ${t.type} in ${p.label} continues the same asset as ${prev.label}, but nothing says that it is continuous.`, `Add <SupplementalProperty schemeIdUri="${CONTINUITY[0]}" value="${short(prev.id ?? '')}"/> to the AdaptationSet if the media timeline continues.`);
      }
    } else if (mpd.dynamic && earlier.has(p.assetId)) {
      const problems = [p.explicitStart === undefined && 'has no start', p.explicitDuration !== undefined && 'has a duration'].filter(Boolean);
      if (problems.length) ctx.add('resume-period-form', 'note', here, `${p.label} returns to content after an ad, but it ${problems.join(' and ')}.`, 'In a live manifest, give the Period that returns to content a start and no duration.');
    }
  });
}

/**
 * A stream makes these mistakes everywhere or nowhere, so one finding per
 * manifest is enough: the first place, and how many more there are.
 */
const ONCE = ['cue-form', 'continuity-not-signaled', 'cue-scheme', 'cue-in-message-data', 'event-duration', 'end-event-duration'];

function once(ctx) {
  const first = new Map();
  const add = (rule, level, where, message, fix) => {
    if (!ONCE.includes(rule)) return ctx.add(rule, level, where, message, fix);
    const key = `${rule}|${level}`;
    const seen = first.get(key);
    if (seen) seen.places.add(`${where.period}|${where.track ? '' : where.line}`);
    else first.set(key, { rule, level, where, message, fix, places: new Set([`${where.period}|${where.track ? '' : where.line}`]) });
  };
  const flush = () => {
    for (const { rule, level, where, message, fix, places } of first.values()) {
      const more = places.size - 1;
      ctx.add(rule, level, where, `${message}${more ? ` The same is true in ${more} more ${more === 1 ? 'place' : 'places'}.` : ''}`, fix);
    }
  };
  return { ctx: { ...ctx, add }, flush };
}

/** Needs the cues that checkManifest has decoded. */
export function checkSignaling(mpd, outer) {
  const { ctx, flush } = once(outer);
  checkSchemes(mpd, ctx);
  for (const p of mpd.periods) {
    checkValues(p, ctx);
    for (const stream of p.events) {
      checkStream(p, stream, ctx);
      for (const event of stream.events) {
        if (stream.scheme === XML || stream.scheme === XML_BIN) checkForm(p, stream, event, ctx);
        checkDuration(p, event, ctx);
      }
    }
  }
  checkPeriodForm(mpd, ctx);
  flush();
}

/** The same start time has to keep its Period id in every update. */
export function compareIds(older, newer, add) {
  const names = (periods) => new Set(periods.map((p) => p.id));
  const [then, now] = [names(older.periods), names(newer.periods)];
  // Starts within a millisecond are the same, so they are at most one key apart.
  const ms = (p) => Math.round(p.start * 1000);
  const byStart = new Map();
  for (const q of older.periods) if (q.start !== undefined && !byStart.has(ms(q))) byStart.set(ms(q), q);
  for (const p of newer.periods) {
    if (p.start === undefined) continue;
    const old = [0, -1, 1].map((d) => byStart.get(ms(p) + d)).find((q) => q && Math.abs(q.start - p.start) <= 0.001);
    // Where one of the ids still exists, a Period moved, which is its own check.
    if (!old || old.id === p.id || then.has(p.id) && now.has(old.id)) continue;
    const played = old.tracks.some((t) => t.reps.some((r) => r.segments.count > 0));
    add('update-changed-period-id', played ? 'broken' : 'risky', { period: p.index, line: p.line }, `The Period at ${clock(p.start)} had ${old.id === undefined ? 'no id' : `the id "${short(old.id)}"`} in the earlier manifest and has ${p.id === undefined ? 'no id' : `the id "${short(p.id)}"`} in the later one.`, 'Keep the id of a Period for as long as the Period is listed.');
  }
}
