# Que async audit follow-up

On a page with eight cross-site frames, a single worker took **32% less time** for first discovery and **58% less** for a repeated listing. Four workers together took **23% less** and **35% less** respectively. Single-frame listings and fast reloads were essentially tied. One worker's p95 increased for first discovery of one frame and for fast reloads.

## Paired measurements

[Reproduction instructions](README.md#compare-two-native-builds) · [Local benchmark](async.mjs) · [Baseline source](https://github.com/singhpoo/Que/tree/09c10ba32d736689d9fe3f692fef1d9a1e05fb4e)

All times are milliseconds for the group of workers to finish. Each cell uses 48 paired rounds with alternating build order on one Apple Silicon Mac, Chromium headless shell 156, Node 24 and native release builds. Each frame round verifies five repeat listings and an edit in the intended frame. Warm timings use the median of the five repeats per round. The delayed page requests an image after a 76 ms server delay. Both builds completed 720 frame scenarios and 480 reloads apiece. These numbers describe the measured commands. Overall agent time also includes model calls, actions, waits and application work.

| Workers | Operation | Before p50 | After p50 | Before p95 | After p95 | Faster rounds |
|---:|---|---:|---:|---:|---:|---:|
| 1 | First, 1 frame | 1.268 | 1.256 | 1.416 | 1.508 | 26/48 |
| 1 | Warm, 1 frame | 0.270 | 0.269 | 0.312 | 0.311 | 28/48 |
| 1 | First, 4 frames | 3.050 | 2.438 | 4.167 | 3.508 | 36/48 |
| 1 | Warm, 4 frames | 0.581 | 0.324 | 0.659 | 0.423 | 48/48 |
| 1 | First, 8 frames | 5.485 | 3.710 | 6.389 | 4.755 | 48/48 |
| 1 | Warm, 8 frames | 0.927 | 0.390 | 1.068 | 0.474 | 48/48 |
| 1 | Reload | 5.735 | 5.751 | 7.500 | 7.786 | 27/48 |
| 1 | Reload with delayed image | 90.644 | 84.716 | 95.746 | 89.437 | 47/48 |
| 4 | First, 1 frame | 1.556 | 1.539 | 1.771 | 1.760 | 23/48 |
| 4 | Warm, 1 frame | 0.412 | 0.412 | 0.487 | 0.481 | 24/48 |
| 4 | First, 4 frames | 3.923 | 3.223 | 4.576 | 3.899 | 45/48 |
| 4 | Warm, 4 frames | 0.873 | 0.655 | 1.148 | 0.880 | 45/48 |
| 4 | First, 8 frames | 7.092 | 5.446 | 8.849 | 6.597 | 48/48 |
| 4 | Warm, 8 frames | 1.511 | 0.989 | 1.806 | 1.413 | 47/48 |
| 4 | Reload | 15.041 | 14.792 | 17.728 | 17.867 | 29/48 |
| 4 | Reload with delayed image | 97.192 | 88.880 | 100.383 | 90.761 | 43/48 |

## What changed

- **Frame discovery.** Que reads up to eight sibling renderer trees concurrently under a verified parent. All reads in a group finish before the driver reports an error. Que keeps healthy sessions for retry and invalidates the numbered list on failure. Each worker still sends inputs sequentially.
- **Reload.** Native Chromium checks the outgoing document's loader ID and wakes on a matching main-frame load for a new document. A concurrent navigation can still redirect the page. Que returns a fresh observation and holds queued input for review. Back, forward and the portable bridge keep their previous completion checks.
- **Tuning.** Two, four and eight concurrent reads were tested. Against four, eight won 22/24 single-worker and 19/24 four-worker rounds for the first listing of eight frames. The limit bounds work even on larger pages. Reusing a saved loader in place of the pre-dispatch check showed no consistent median benefit in a two-worker comparison, so the fresh check remains.

## Failure checks

- A [controlled protocol peer](../test/fixtures/frame_peer.py) reversed replies, detached a new session during setup, detached a cached session during retrieval, and returned a wrong root. [The regression test](../test/parallel.py) checks offline setup, invalidation, recovery, nested routes and stable numbering across groups.
- A separate probe of 24 rounds per frame count recorded 385 attachments per build, including the main tabs. Every listing, repeated read and edit passed. Each build also entered the intended frame in 48/48 renderer swaps and owner replacements.
- Across 64 navigation checks per build, all 48 queued clicks stayed pending with zero dispatched inputs. The other 16 standalone reloads returned the competing page. Independent fast, delayed, concurrent, redirect and dialog checks passed.
- The candidate also passed 630/630 scored cases in a separate run of the [historical corpus](rust/README.md#optional-historical-corpus). This includes 192 MiniWoB++, 108 dynamic, 72 holdout, 78 WebGames, 108 portal and 72 cross-site trials. The original grader excludes three diagonal scroll trials. All 633 observation counts were independently recomputed.

The earlier [Que and Playwright Rust report](que-vs-playwright-rust.html) measured the baseline build. This page compares two Que builds. The binary SHA-256 digests below identify the builds used here.

| Build | SHA-256 |
|---|---|
| Before | `221270b08b552fbcd8134cf4c73b623f0834ab92d36e792787bcce7d1c974f1b` |
| After | `521d83f298b7d08c73e39c275df13d9b9e2b8c91f0333f66a521fa66ccc13f45` |
