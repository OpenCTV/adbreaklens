# HLS test streams

Twelve pairs of synthetic HLS streams with one ad-break fault each. Every folder has a `correct.m3u8` and a `broken.m3u8` that differ by that one fault. They use the same media as the DASH streams: 20 seconds of content (green) and a 4 second ad (orange).

Two kinds of break are used. An interstitial names its ad in an `EXT-X-DATERANGE` tag, and the player adds it. A stitched break has the ad's segments in the playlist, between two discontinuities.

Interstitials need a full address for the ad, so serve the `streams` folder on port 8080 and open a playlist in your player:

```sh
npx http-server streams --cors -p 8080
```

## What happened in two players

Played from start to end, muted, in hls.js 1.7.5 and Shaka Player 5.4.0, default settings with Shaka's ad manager turned on, Chromium 159 on Linux, on 2026-12-25. Every correct stream showed its ads and played to the end in both. Only one broken stream made a player report an error. Other players, versions and settings can behave differently.

| Stream | Fault | What the viewer gets |
|---|---|---|
| `no-asset` | The interstitial does not say which ad to play | No ad in either player. |
| `no-clock` | The playlist has no EXT-X-PROGRAM-DATE-TIME | No ad in either player. |
| `asset-list-key` | The asset list says "assets", not "ASSETS" | No ad in either player. One reports an error. |
| `reused-break-id` | Two breaks have the same id | The first ad plays. The second one never does, in either player. |
| `break-in-one-variant` | The second break is missing in one of two variants | The second ad is lost in both players here. It can depend on the quality that the player picks. |
| `relative-asset-uri` | The address of the ad is relative | One player skips the ad. The other plays it. |
| `quoted-resume-offset` | X-RESUME-OFFSET is in quotes | Both play as if it were a number. Other players may not. |
| `lowercase-restrict` | X-RESTRICT is in lowercase | The ad plays. Whether it can be skipped was not tried. |

These three do not change the picture. They break what listens to the cue:

| Stream | Fault |
|---|---|
| `damaged-cue` | One bit of the SCTE-35 cue is wrong, so its checksum fails |
| `break-length` | DURATION says 30 seconds, but the dates in the playlist are 4 seconds apart |
| `cue-never-closed` | EXT-X-CUE-OUT has no EXT-X-CUE-IN |

`changed-in-update` is for comparing, not for playing. `older.m3u8` is a live playlist, and `correct.m3u8` and `broken.m3u8` are two versions of its next update.

`index.json` lists every stream with the check that should find it. `node scripts/make-hls-streams.js` rebuilds the playlists.
