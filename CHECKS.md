# What the checks cover

The ways an ad break can fail, first in DASH and then in HLS, grouped by what goes wrong, with the checks for each. The names in brackets are the ones in a report. `--rules` prints what each one means and its source.

Three things limit every row:

- A check sees the manifest, and the first and last segments when it can open them. It never plays the stream.
- "Covered" means that the usual form of the fault is reported. Unusual forms can get through.
- Rows marked **update** need two versions of a live manifest: `--refresh` or `--older`.

## Covered

| What goes wrong at the break | Checks |
|---|---|
| The media is not where its Period is | `offset-mismatch`, `number-restart-without-offset`, `segments-outside-period`, `segment-time-mismatch`, `timescale-missing` |
| Nothing to play for a while | `media-ends-early`, `timeline-hole`, `period-gap`, `empty-period`, `empty-track`, `late-start` |
| Two things claim the same time | `timeline-overlap`, `period-overlap`, `period-order` |
| Content comes back at the wrong place | `content-jump`, `segment-number-reused`, `text-file-repeated`, `text-offset-ignored` |
| Nobody can tell when a Period starts or ends | `period-start-unknown`, `duration-unknown`, `duration-mismatch`, `no-period-duration`, `duration-in-months` |
| Ad slot that was not filled | `short-period`, `empty-period` |
| The segments cannot be found | `no-segment-address`, `no-segment-times`, `template-address`, `renditions-share-address`, `init-missing`, `segment-missing`, `insecure-media`, `shared-service-location`, `ads-share-address` |
| The segments cannot be used | `segment-unreadable`, `no-keyframe-at-start`, `mid-segment-boundary` |
| The way of addressing changes or conflicts | `addressing-change`, `mixed-addressing`, `two-timings` |
| Audio and video move apart from break to break | `audio-video-drift` |
| Tracks appear and disappear | `missing-audio-or-video`, `missing-text` |
| The decoder has to change | `codec-change`, `audio-format-change`, `codecs-missing`, `container-change` |
| Clear ads in encrypted content, and the other way around | `starts-clear-then-encrypted`, `encryption-switch`, `encryption-not-signaled`, `encryption-scheme-change` |
| Keys and DRM systems | `key-change`, `key-id-missing`, `zero-key-id`, `drm-system-change` |
| Period identity | `period-id`, `period-link`, `continuity-not-signaled`, `resume-period-form`, `asset-id-mixed-up` |
| The live window and clock | `availability-start-missing`, `no-clock-source`, `delay-exceeds-window`, `window-not-filled`, `max-segment-duration`, `no-update`, `live-clock-off` |
| Live stream that stops at the break | `nothing-after-break`, `tracks-out-of-step` |
| The cue cannot be found or read | `scte35-unreadable`, `cue-length-fields`, `cue-reserved-value`, `event-scheme-missing`, `cue-form`, `cue-scheme`, `cue-in-message-data`, `several-cues-in-event`, `cue-stream-value`, `cue-scheme-unknown`, `cue-namespace-missing` |
| The cue is at the wrong time or repeated | `event-outside-period`, `cue-away-from-ads`, `event-id-reused`, `events-out-of-order` |
| The cue and the break disagree | `break-length-mismatch`, `break-never-closes`, `event-duration`, `end-event-duration`, `cue-return-duration` |
| **Update:** a Period moves, changes its name or vanishes | `update-moved-period`, `update-changed-period-id`, `update-removed-period`, `update-extended-ended-period` |
| **Update:** tracks or segments change after publication | `update-changed-tracks`, `update-changed-renditions`, `update-changed-offset`, `update-rewrote-media`, `update-renumbered` |
| **Update:** limits, formats or names change after publication | `update-changed-limits`, `update-changed-format`, `update-changed-asset` |
| **Update:** a cue moves | `update-moved-event` |
| **Update:** the wrong version, or no new one | `update-went-back`, `update-unchanged`, `update-same-publish-time` |
| Ads fetched from elsewhere (only noted, not followed) | `remote-period`, `remote-period-in-live` |

## Visible in a manifest, but not checked

- A second break that opens while the first is still running. Nested cues are normal in many streams, so this gives false alarms.
- Audio that runs a segment past the end of its Period. Players cut it, and many packagers do it on purpose.
- Changes of picture size, frame rate, color format or language between ads and content.
- Two ads of the same length that point at the same files. It looks the same as one ad that plays twice.
- Different clock sources in different versions of a live manifest.
- A live manifest that has stopped updating, unless you compare two versions that you saved some time apart.
- Problems that need more than two versions to show.
- Break lengths that can only be found by adding up durations. The checker compares a cue only with times that the manifest writes down.

## Not visible in a manifest

- Whether a player can buffer the ad in time, or drops it after a stall.
- What a device does when it switches decoder, resolution or key. The checker can only say that a switch happens.
- Cues inside the media files (`emsg` boxes).
- Loudness, picture quality, and audio out of sync inside the media.
- Which ad was chosen, how often it repeats, and whether the break was filled as sold.
- Tracking beacons, ad clicks and companion ads.
- DRM licenses: whether the server grants one, and how long it lasts.
- Faults of one server, region or cache, unless the check runs against it.

## HLS

For HLS the checker reads playlists and asset lists only. It opens no media, so it cannot tell whether the segments match what the playlist says.

| What goes wrong at the break | Checks |
|---|---|
| The date range cannot be placed or read | `daterange-id-missing`, `daterange-start-missing`, `daterange-ends-before-start`, `daterange-duration-format`, `daterange-end-on-next`, `daterange-pre-and-post`, `daterange-without-clock`, `discontinuity-without-clock`, `daterange-attribute-name`, `daterange-date-format`, `daterange-value-format` |
| The break is in the wrong place | `daterange-away-from-media`, `break-inside-segment`, `clock-runs-back`, `cue-out-position` |
| Two answers about one break | `daterange-conflict`, `daterange-length-conflict`, `daterange-id-shared`, `daterange-end-under-other-id`, `cue-out-other-length` |
| The length of the break | `daterange-length-missing`, `daterange-break-length`, `planned-duration-mismatch` |
| The SCTE-35 cue | `cue-not-hex`, `cue-in-wrong-attribute`, `cue-cancelled`, and the DASH checks for cues that cannot be read |
| Interstitials and asset lists | `interstitial-class`, `interstitial-live-offset`, `interstitial-id-parameter`, `skip-control`, `preload-range`, `interstitial-without-asset`, `interstitial-two-sources`, `interstitial-asset-uri`, `interstitial-number-format`, `interstitial-unknown-value`, `asset-list-form`, `asset-duration` |
| Variants that disagree | `variant-missing-daterange`, `variant-daterange-differs`, `variant-break-start-differs`, `variant-interstitial-order`, `variant-discontinuity-differs`, `variant-end-missing`, `variant-target-duration`, `variant-clock-missing`, `variant-cue-out-differs` |
| Segments where ads and content meet | `discontinuity-missing`, `return-without-key`, `return-without-map`, `map-on-other-format`, `map-missing`, `byterange-without-offset`, `segment-over-target` |
| Numbering and length of a live playlist | `sequence-tag`, `target-duration-format`, `discontinuity-sequence-missing`, `live-window-short`, `end-before-the-end` |
| **Update:** a published break changes | `update-reused-daterange-id`, `update-changed-daterange`, `update-removed-daterange`, `update-changed-cue-tag` |
| **Update:** published segments or their numbers change | `update-media-sequence`, `update-discontinuity-sequence`, `update-changed-segment`, `update-changed-clock`, `update-changed-target`, `update-event-removed`, `update-lost-key-or-map`, `update-after-end` |
| The older `EXT-X-CUE-OUT` tags | `cue-out-not-closed`, `cue-out-nested`, `cue-cont-elapsed`, `cue-cont-duration`, `cue-out-length`, `cue-out-without-duration`, `cue-in-without-out`, `cue-cont-form`, `cue-out-duration-format`, `cue-tag-unreadable`, `cue-tag-in-multivariant`, `cue-out-empty` |

Not checked in HLS:

- Media that is missing or does not match the playlist. A missing `EXT-X-DISCONTINUITY` is found only when the init section changes or the same file plays again. An ad with different timestamps, codecs or tracks and no other sign of it is not found.
- Codec, resolution and encryption changes at a discontinuity, and an ad that is listed under the key of the content.
- Ads and content in the same folder: a key or init section that is missing after the ad is found only when the two come from different folders.
- Dates and lengths of single segments that differ between variants or audio playlists. Discontinuities are compared where both playlists have dates, or are complete from the start. Break tags are compared only where both have dates.
- An audio playlist without any break tags, and subtitles in a single file that run on through the ads.
- `EXT-X-PLAYLIST-TYPE` that differs between playlists, and an `EXT-X-VERSION` that is too low for the tags in the playlist.
- The attributes of `EXT-X-KEY`: a missing `URI`, or an `IV` in the wrong form.
- An `EXTINF` that is missing or negative, and an `EXT-X-PROGRAM-DATE-TIME` that is not a date. Dates that run faster or slower than the segments.
- Dates of segments that have no `EXT-X-PROGRAM-DATE-TIME` of their own, and a live break whose date is wrong with no `EXT-X-CUE-OUT` next to it.
- A refresh that puts published segments under another key, takes the newest segments away again, announces a break after it began, or changes the length in the older tags.
- Whether the SCTE-35 cue fits the break: a cue that starts nothing, a return cue at the start or from another event, an odd number of hexadecimal digits, or the same break announced twice under two IDs.
- An `EXT-X-CUE-OUT` in milliseconds, or one with another length than the date range next to it.
- Ranges of one `CLASS` that overlap, and an `X-ASSET-LIST` that is empty.
- Low-latency parts and preload hints. In a delta update, only the ranges and the discontinuity sequence are checked.
- Whether a live playlist updates in time. The checker compares the versions that it is given.
- Asset lists that the playlist points at. Save one as a file to check it.
