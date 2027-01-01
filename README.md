# Ad Break Lens

Checks the ad breaks in an MPEG-DASH or HLS stream. Give it a manifest or playlist and it tells you what will break where ads and content meet, which line causes it, and how to fix it.

A manifest can be valid DASH and still stall at the ad. For DASH, this tool looks for mistakes that are written in the manifest at that boundary: time offsets, holes, missing tracks, codec and encryption changes, SCTE-35 cues, and live updates that move a Period. Bugs in a player, and most faults inside the media files, do not show in a manifest, so it cannot find those. Checks link to public bug reports where the failure has been seen, or name the clause of the public specification they follow.

For HLS, it reads the playlist only. It checks how breaks are written: `EXT-X-DATERANGE`, SCTE-35 cues, interstitials and their asset lists, and the older `EXT-X-CUE-OUT` tags. It also checks how the playlist lists segments around ads: discontinuities, sequence numbers, keys, init sections and dates. Given a multivariant playlist, it also compares the breaks in the playlists it names.

## Use it

**In the browser.** Open `docs/index.html`, or the hosted copy, and paste a manifest or its URL. The check runs in your browser.

**From the command line.** It needs Node.js 18 or later and has no other dependencies.

```sh
npx github:OpenCTV/adbreaklens https://example.com/stream.mpd
npx github:OpenCTV/adbreaklens manifest.mpd
npx github:OpenCTV/adbreaklens https://example.com/main.m3u8
```

```
1 fault that some players or ad systems will trip over.
There may be other faults that the checker does not know.
On demand, 3 Periods: A 10 s > B 4 s > A 10 s

BROKEN  Media does not start where its Period starts  [offset-mismatch]
  None of the video in Period "content-2" falls inside the Period. The Period starts at 00:14, but its first segment lands at 00:24. (line 51)
  Fix: Set presentationTimeOffset="128000" on the video SegmentTemplate (it is missing now, which means 0), if the segment times are right.
  Also audio, line 63: Set presentationTimeOffset="480000" on the audio SegmentTemplate (it is missing now, which means 0), if the segment times are right.
```

`A > B > A` shows which Periods come from the same source. The `B` is probably the ad.

**Live streams.** Some faults only show when the manifest updates. This waits for the next version and compares the two. For HLS, give it a media playlist, not the multivariant one:

```sh
npx github:OpenCTV/adbreaklens https://example.com/live.mpd --refresh
```

**In CI.** The command exits with 1 when it finds something broken, and with 2 when it could not run the check. Exit code 0 means that it found nothing, not that the stream plays. `--fail-on risky` is stricter, and `--json` gives the full report.

```yaml
- run: npx github:OpenCTV/adbreaklens out/stream.mpd --fail-on risky
```

**Streams that need a login.** `--header "Authorization: Bearer ..."` goes to the server of the manifest only. If the media is on another host that needs it too, add `--header-host cdn.example.com`.

**From JavaScript.**

```js
import { check } from 'adbreaklens';
const report = await check({ text: manifest });
```

Run `--help` for all options and `--rules` for all checks.

## What the levels mean

| Level | Meaning |
|---|---|
| Broken | The stream contradicts itself. Some players will stall, skip or fail. |
| Risky | Known to fail on some players or ad services, even where the specification allows it. |
| Note | Common and often fine. Useful to know when you debug. |

## What it checks

**Finding nothing does not mean that the stream is fine.** The checker knows a limited list of faults and misses the ones it has no rule for. Use it to catch known mistakes early, and play the ad breaks on your own players too.

- **Timing.** Whether Periods, segments and `presentationTimeOffset` line up, without holes or overlaps, and whether content resumes where it stopped.
- **Joins.** Links between Periods that do not hold, content that comes back without its protection or with the ad's asset id, and two ads in the same files.
- **Live edge.** Segment times that do not fit the clock, no content after the last ad, and audio that falls far behind video.
- **Tracks.** Audio, video or subtitles that disappear in some Periods, Periods with nothing in them, and changes of codec, audio format, encryption, keys or DRM system.
- **Addresses.** Media without an address or times, templates and numbers that cannot work or point at the wrong files, and ads on http in an https stream.
- **Cues.** SCTE-35 cues in the manifest: whether they can be read, are written as SCTE 214 asks, fall inside their Period, close, and agree with the length of the break.
- **Live updates.** Periods, tracks, segments or events that change or vanish after they were published. This needs two versions of the manifest.
- **Media files.** For the files it opens: whether they load, start on a keyframe, and have the times and encryption that the manifest gives.

[CHECKS.md](CHECKS.md) lists the kinds of fault that are covered, the ones that are not, and the ones that no manifest shows. `--rules` prints every check with its source.

## What it does not do

- It is not a conformance checker. For that, use [dashcheck](https://github.com/tobbee/dashcheck) or the [DASH-IF conformance tool](https://conformance.dashif.org/).
- It does not play the stream, and it does not test ad decisions, tracking beacons or DRM licenses.
- It opens only the lowest-bitrate video and audio: every segment of Periods up to 60 seconds, and the first and last segment of longer ones. It stops after 200 files.
- It reads SCTE-35 cues in the manifest, not cues inside the media files.
- It compares the length of a break with the cue only when the manifest writes down when the break starts and ends. It does not add up durations to work that out.
- It opens no HLS media, so it does not know whether the segments match the playlist. It does not request asset lists (`X-ASSET-LIST`) either, because that can count as an ad request. Save one as a file and check that.
- It does not fetch XLink Periods or the ads that Alternative MPD events point at.
- A web page can only open streams whose server allows it (CORS). Paste the manifest text, or use the command line. On an https page, http addresses are opened as https, and the report says so.
- When you compare two versions of a live manifest yourself, it can only tell that they come from different ad sessions if their `availabilityStartTime` differs. Some ad services use the same one in every session.

Every report ends with a list of what was not checked.

## Manifests you do not trust

A manifest decides which addresses the checker opens, so the command limits what it can reach:

- Only a manifest that is itself a local file can open local files.
- A manifest from a public server cannot open addresses on private networks. `--allow-private` turns this off. The name is looked up before the request, so a DNS server that changes its answer in between can get past this check.
- An HLS playlist can make it open up to 40 other playlists, and nothing else.
- It reads at most 16 MB of manifest, 64 MB per media file, and 200 files.
- Reports leave out queries, logins and the parts of a path that look like tokens. A token in another form can still appear, so look before you share one.

## Test streams

[`streams/`](streams/) holds 12 small synthetic DASH streams, and [`streams/hls/`](streams/hls/) holds 12 for HLS. Each has a correct and a broken version that differ by one fault. Use them to test a player, a packager or another checker.

## Work on it

```sh
npm install
npm test
npm run page
```

The checks on how cues and events are written are tested against a second, separate implementation in Python. `test/reference/reference.json` holds what it reports for its own test files and 417 cues.

`npm run page` writes `docs/index.html`, one file you can host anywhere. `npm run streams` rebuilds the test streams and needs ffmpeg.

## License

The code is Apache-2.0. The documentation and the test streams in `streams/` are [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The bug reports and documents that the checks link to belong to their authors.
