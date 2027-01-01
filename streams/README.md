# Test streams

Twelve synthetic streams with one ad-break fault each. Every folder has a `correct.mpd` and a `broken.mpd` that differ by that one fault: 10 seconds of content (green), a 4 second ad (orange), then content again. The picture shows which one is playing and its media time.

Serve this folder with any static web server and open a manifest in your player:

```sh
npx http-server streams --cors
```

## What happened in two players

Played from start to end, muted, in dash.js 5.3.0 and Shaka Player 5.4.0, default settings, Chromium 159 on Linux, on 2026-12-24. The correct streams played through in both. **No player reported an error for any broken stream.** Other players, versions and settings can behave differently.

| Stream | Fault | What the viewer gets |
|---|---|---|
| `missing-offset` | Resumed content has no presentationTimeOffset | Both players freeze at the end of the ad. Content never returns. |
| `offset-in-seconds` | presentationTimeOffset is in seconds, not timescale units | One player freezes at the end of the ad. The other jumps to the end of the stream. |
| `number-without-offset` | Resumed content starts at segment 6 with no presentationTimeOffset | One player freezes at the end of the ad. The other jumps to the end of the stream. |
| `silent-ad` | The ad has no audio track | One player freezes as the ad starts. The other plays through. |
| `period-gap` | Content returns 2 seconds after the ad ends | Both jump over the hole. One then repeats the last half second and never finishes. |
| `content-ends-early` | The last content segment before the ad is missing | Both skip 2 seconds of content. |
| `codec-change` | VP9 ad in H.264 content | Both play through here. A device that cannot switch codecs may not. |
| `extra-segment` | One content segment too many before the ad | Both play through. The documented failures are in other players. |

These three do not change the picture. They break what listens to the cue:

| Stream | Fault |
|---|---|
| `damaged-cue` | One bit of the SCTE-35 cue is wrong, so its checksum fails |
| `cue-without-timescale` | The EventStream has no timescale, so the cue lands 25 hours later |
| `cue-length` | The cue announces 30 seconds, but content returns after 4 |

`reused-period-id` is for comparing, not for playing. `older.mpd` is a live manifest, and `correct.mpd` and `broken.mpd` are two versions of its next update.

The HLS streams are in [`hls/`](hls/).

`index.json` lists every stream with the check that should find it. `node scripts/make-streams.js` rebuilds everything.

The streams are by Prashant Chaudhary, OpenCTV, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
