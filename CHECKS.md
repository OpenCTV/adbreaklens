# What the checks cover

The ways an ad break can fail in DASH, grouped by what goes wrong, with the checks for each. The names in brackets are the ones in a report. `--rules` prints what each one means and its source.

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
| Tracks appear and disappear | `missing-audio-or-video`, `missing-text` |
| The decoder has to change | `codec-change`, `audio-format-change`, `codecs-missing`, `container-change` |
| Clear ads in encrypted content, and the other way around | `starts-clear-then-encrypted`, `encryption-switch`, `encryption-not-signaled`, `encryption-scheme-change` |
| Keys and DRM systems | `key-change`, `key-id-missing`, `zero-key-id`, `drm-system-change` |
| Period identity | `period-id`, `period-link`, `continuity-not-signaled`, `resume-period-form`, `asset-id-mixed-up` |
| The live window and clock | `availability-start-missing`, `no-clock-source`, `delay-exceeds-window`, `window-not-filled`, `max-segment-duration`, `no-update`, `live-clock-off` |
| Live stream that stops at the break | `nothing-after-break`, `tracks-out-of-step` |
| The cue cannot be read | `scte35-unreadable`, `cue-length-fields`, `cue-reserved-value`, `event-scheme-missing`, `cue-form`, `cue-scheme`, `cue-in-message-data`, `several-cues-in-event`, `cue-stream-value` |
| The cue is at the wrong time or repeated | `event-outside-period`, `event-id-reused`, `events-out-of-order` |
| The cue and the break disagree | `break-length-mismatch`, `break-never-closes`, `event-duration`, `end-event-duration`, `cue-return-duration` |
| **Update:** a Period moves, changes its name or vanishes | `update-moved-period`, `update-changed-period-id`, `update-removed-period`, `update-extended-ended-period` |
| **Update:** tracks or segments change after publication | `update-changed-tracks`, `update-changed-renditions`, `update-changed-offset`, `update-rewrote-media`, `update-renumbered` |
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
