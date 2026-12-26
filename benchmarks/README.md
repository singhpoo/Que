# Que benchmarks

[Que and Rustwright](rustwright/README.md) · [Que and Playwright Rust](que-rust-followup.html) · [Agent decisions and measured usage](decisions/RESULTS.md) · [Que test guide](../TESTING.md) · [Async sessions](../PARALLEL.md)

The scripted benchmarks run on a common Chromium headless shell. They measure driver behavior, task completion and observation volume. Model reasoning and generation time are outside those measurements. The separate [decision benchmark](decisions/README.md) gives an independent agent a fresh browser and an unfamiliar goal. It records the actual command and observation sequence for each driver.

## Long result lists

Que can send a shorter text version of repeated labels and long ID lists. Turning on [`compactResults`](../NATIVE.md#shorten-long-results-and-sorting-updates) cut **47.9%** of reply tokens on the 200-card fixture. The test expands the compact text and compares it byte for byte to the default transcript. It also compares the structured patches and checks the price and final receipt in each worker.

| Workers | Workflows per format | Default tokens | Compact tokens | Reduction | Median Que ms per workflow, default / compact |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 6 | 357,076 | 178,019 | 50.1% | 108.05 / 107.41 |
| 4 | 24 | 1,443,244 | 753,708 | 47.8% | 181.00 / 187.50 |
| 8 | 48 | 2,891,520 | 1,508,440 | 47.8% | 266.69 / 263.53 |
| 16 | 96 | 5,787,800 | 3,017,840 | 47.9% | 508.50 / 498.64 |

Each workflow opens the list, reverses it, changes prices and terms, removes every other result, reads the full view and clicks the first remaining item's Review button. Across 174 pairs and 1,044 replies per format, all checks passed. Reversals used 80.9% fewer tokens, price updates used 35.0% fewer and the final button click used the same number. Timings varied, including a slower four-worker median.

Each number in the timing column is the median sum of six native command timings for one worker. The six rounds alternate which format runs first. Concurrent workers overlap. The token counts use `o200k_base` on the compact text alone, excluding the JSON envelope and separate structured view. No model participated. Hosts that pass only filtered rows to a model would see different results.

[Results by operation](published/result-lists.csv) · [Offline harness](compact-results.mjs) · [Synthetic list](../test/fixtures/result-list.mjs)

Set `FRAME_HEADLESS_SHELL` to an absolute Chromium headless shell path. Use a fresh run name and a native release binary. The recorded binary SHA-256 was `71838b234deba267b4776f458b94a02dfb1bee2ed5a156bcd65de556b2ef6527`.

```sh
node benchmarks/compact-results.mjs result-lists 6 bin/que 1 4 8 16
```

## When the offer changes but its button stays put

[Run the benchmark](offer-guards.mjs) · [864 paired trials](published/offer-guards.csv) · [Earlier build](https://github.com/singhpoo/Que/commit/3f72a860012c59164b14a43ff0d9a016ac425798)

An offline page refreshes a result before the next queued click. Four scenarios should hold the selection. Two should let it through. A separate read checks the page receipt, which records every selection. Held results must also stay unselected through an inspection and `resume`.

| Scenario | Correct before | Correct after | Median plan time before / after (ms) | Median text tokens before / after |
| --- | ---: | ---: | ---: | ---: |
| Price increased | 24/144 | 144/144 | 3.32 / 2.27 | 117 / 96 |
| Refund policy changed | 24/144 | 144/144 | 3.29 / 2.28 | 118 / 97 |
| Heading replaced with an identical copy | 24/144 | 144/144 | 3.31 / 2.23 | 133 / 112 |
| Price changed behind a loading mask | 24/144 | 144/144 | 187.03 / 64.79 | 128 / 102 |
| Only a neighboring result changed | 144/144 | 144/144 | 3.39 / 3.42 | 118 / 119 |
| No relevant change | 144/144 | 144/144 | 3.23 / 3.31 | 109 / 110 |

The earlier guard covered the table row. The [expanded guard](../CONTROLS.md#review-a-changed-result) also held the article, list item and three compact named containers. Unwanted selections fell from 480 to zero in these fixtures. The faster changed cases stop before a browser input. On the 288 valid pairs the median within-pair time change was +31 microseconds.

The same host alternated the two local builds across 24 rounds and six workers. Each layout rotated between name and numeric targets. Native elapsed time measures `click Refresh;click Pick` or its numeric equivalent, excluding navigation and verification. Tokens count the initial view and the plan's text reply with `o200k_base`, excluding JSON, the host prompt, verification and model output. No model or live booking service participated.

```sh
node benchmarks/offer-guards.mjs offers "$BASELINE" bin/que 24
```

Use `CHROMIUM_PATH` with an isolated headless shell. The script writes `report.json` with binary and script hashes and `pairs.csv` under `benchmarks/runs/offers/`. `before_us` and `after_us` are microseconds. The CSV uses `picked` for an observed page selection, `held` for an unsent second input, `protectedOnResume` for a second verified hold and `identified` for a matching `feedback.changed.target`.

## Concurrent editors

The [iframe transition study](ASYNC.md#when-an-editor-reloads-or-moves-to-another-renderer) checks receipts and delivery separately across 4, 8 and 16 workers. In 2,304 paired scenarios, the number of attempts with exactly one refresh, one correct save and no uncertain action rose from 1,616 to 2,304. Eight workers finished 81 confirmed workflows per second in this setup.

## Native edits during background updates

[Run the study](native-preflight.mjs) · [144 measurements](published/native-preflight.csv) · [Control source](https://github.com/singhpoo/Que/tree/2f41a0c17a8db858238058a6d14244cef373dd9f)

An animation updates an attribute on a hidden element every four milliseconds. A worker alternates between two choices in a native dropdown. Que can now check a pending mutation in Chromium and validate the same field again if the view is unchanged. A real change still interrupts the batch. The [focused tests](../test/surface.test.mjs) force a replacement, an option edit, a modal, a changed price and other transitions between observation and validation.

| Workers | Hidden animation · completed before / after | Confirmed edits per second before / after | Quiet page · confirmed edits per second before / after |
| ---: | ---: | ---: | ---: |
| 1 | 1,836 / 1,920 | 1,979 / 2,025 | 2,053 / 2,067 |
| 8 | 13,844 / 15,360 | 6,656 / 7,571 | 7,304 / 7,394 |
| 16 | 24,887 / 30,720 | 5,946 / 6,997 | 7,265 / 7,180 |

With the animation, completed edits rose from 40,567 to 48,000 across 48,000 attempts per build. Both completed 48,000 on the quiet page. At sixteen workers, the updated build delivered 17.7% more edits per second with the animation and 1.2% fewer on the quiet page. The benchmark counts a pause as a missed attempt, cancels the held action and checks both input and change events on the page. A paused attempt is allowed only if no input was sent and the observation stayed unchanged.

We ran three sets of four alternating pairs using the same Chromium headless shell on Apple Silicon. Each worker attempted 160 selections per pair and page type. The timer covers the worker loops including cancellation. It excludes setup, navigation and final verification. Rates divide total confirmed edits by total elapsed seconds. These are local scripted checks without a language model. To repeat them, set `CHROMIUM_PATH` to the [isolated wrapper](isolated-shell.sh), set `FRAME_HEADLESS_SHELL` to the headless shell executable and run the following commands at the repository root with two release binaries.

```sh
mkdir -p benchmarks/runs
for run in 1 2 3
do
  node benchmarks/native-preflight.mjs "benchmarks/runs/edits-$run.csv" "$BASELINE" "$CANDIDATE" 160
done
```

Each output file contains one set of four pairs. The published CSV adds a `run` column.

## Que and Playwright Rust

View the [comparison charts](https://singhpoo.github.io/Que/compare/#benchmarks) or [download the 630 trials as CSV](https://singhpoo.github.io/Que/compare/que-c8f5508.csv) for Que `c8f5508`. Each row covers one trial. Blank fields mean the read policy did not run. [Check the totals](https://singhpoo.github.io/Que/compare/#trial-data) using only the rows both drivers passed for that policy.

Download the [December 26 follow-up](que-rust-followup.html) and open it locally. Switch among seven Que builds, change the Playwright read policy, filter 78 tests or export individual trials. Each revision has its own paired run. The [original report](que-vs-playwright-rust.html) retains the additional audit and diagnostic results.

Que `c8f5508` passed all 630 scripted trials. The token comparison depends on how much the script asks Playwright to return. Time and token totals below use only trials both drivers passed within each policy.

| Playwright read policy | Que passed | Rust passed | Que time | Rust time | Que observation tokens | Rust observation tokens |
|---|---:|---:|---:|---:|---:|---:|
| Targeted | 630/630 | 607/630 | 49.04 s | 91.63 s | 105,032 | 80,454 |
| Scoped snapshot | 372/372 | 369/372 | 35.34 s | 65.02 s | 59,071 | 128,358 |
| Full snapshot | 450/450 | 447/450 | 41.94 s | 74.65 s | 75,787 | 402,235 |

The scoped and full runs cover fewer tasks. Que used its usual initial view and changes with dropdown previews off. The same Rust binding scored 602 to 607 of 630 across the seven targeted runs. In this run a scaled cross-site frame accounted for 18 of its 23 misses. See the [Rust comparison guide](rust/README.md) for the policies and the [interruption benchmark](ASYNC.md#modal-and-loading-dialog-follow-up) for the earlier dialog results.

## Run locally

First build Que and install the optional benchmark dependencies from the repository root. The native driver alone does not need these Node.js packages. Use Python 3.11+ and Node.js 22+ for this suite.

```sh
sh build.sh --locked
npm ci --ignore-scripts
export FRAME_HEADLESS_SHELL="/absolute/path/to/chrome-headless-shell"
cd benchmarks
python3 bench.py receipts slow pw:4 shared:4 pw-ax:4 --tokens --rounds 3
node frames.mjs portal all 1 1 shared:4 pw:4
python3 parent_guard.py hold 6 4
```

Use a new run name each time. The scripts write local JSON into `benchmarks/runs/`. The [launcher](isolated-shell.sh) requires a Chromium headless shell and requests site isolation and a mock Keychain. It has no fallback to a desktop browser or personal profile.

- [bench.py](bench.py) creates local fixtures, warms the requested contexts and feeds independent jobs to available slots. `slow` adds a network delay and an asynchronous receipt. `fast` removes those delays. `large` adds 360 text/button pairs. `dense` and `queries` time operations on preloaded pages. Use `--jobs` to change the job count and `--trace` for command counts, elapsed microseconds and response bytes. Concurrent commands overlap.
- `shared:N` uses Que with N workers. `separate:N` runs N separate Que processes. `pw:N` uses Playwright locators. `pw-ax:N` adds full accessibility snapshots. The runner rotates the starting order each round. `--tokens` measures returned observation text after the timer stops.
- [frames.mjs](frames.mjs) runs the [portal fixtures](portal.mjs) with [matched task logic](solve.mjs). Specify `all`, `remote` or `depth`, followed by repetitions, rounds and driver modes. Each attempt must leave a single save receipt for the intended resource.
- [parent_guard.py](parent_guard.py) verifies that a parent review panel interrupts queued child input. The numbers are repetitions per worker and worker count. Any unintended second action fails the check.
- Use only trusted local archives with `--baseline`. The `prior` and `prior-shared` modes extract and execute `bin/que` from the supplied archive.

For an additional local scalability test, run these commands one at a time.

```sh
python3 bench.py scale slow shared:1 shared:2 shared:4 separate:4 shared:8 shared:16 --rounds 4
python3 bench.py dense dense shared:1 shared:4 shared:8 --jobs 100 --rounds 4 --trace
python3 bench.py queries queries shared:1 shared:4 shared:8 --jobs 120 --native-wait --rounds 3
node frames.mjs remote remote 20 1 shared:4 shared:8 shared:12
```

## Compare two native builds

[The async benchmark](async.mjs) runs two local executables against the same loopback fixtures. It alternates which build goes first, records binary hashes, verifies every worker and saves the raw round timings in `benchmarks/runs/`. See [the audit follow-up](ASYNC.md) for the results and trade-offs.

From the repository root, with `FRAME_HEADLESS_SHELL` set as above, build a separate copy of the baseline. The following example uses the revision just before concurrent frame reads and event-driven reloads.

```sh
base=$(mktemp -d)
git archive 09c10ba | tar -x -C "$base"
(cd "$base" && sh build.sh --locked)
sh build.sh --locked
node benchmarks/async.mjs compare-one all 48 1 "$base/bin/que" bin/que
node benchmarks/async.mjs compare-four all 48 4 "$base/bin/que" bin/que
```

Choose `frames`, `reload` or `all`, then the number of paired rounds, worker count, baseline and candidate. The timer measures wall time from sending the group of commands until all its replies arrive. It excludes setup, assertions and subsequent edits. The first frame listing follows a fresh navigation. Warm samples use the median of the next five listings. Each worker enters a designated cross-site frame and verifies an edit there. Reloads verify the visit number in an `onload` marker, with or without a 76 ms image delay. The reported p95 uses nearest rank. These are scripted driver timings with no model calls.

### Back and Forward under concurrency

[The history benchmark](history.mjs) alternates builds on two loopback fixtures. One uses `pushState` within a document. The other moves between two pages. Each round runs Back and Forward on every worker. Use a fresh run name each time.

```sh
base=$(mktemp -d)
git archive 0dc5b13 | tar -x -C "$base"
(cd "$base" && sh build.sh --locked)
sh build.sh --locked
node benchmarks/history.mjs history-one 24 1 "$base/bin/que" bin/que
node benchmarks/history.mjs history-four 24 4 "$base/bin/que" bin/que
```

The harness checks for exactly one navigation command per move in Chromium's command trace. An `outcome_unknown` counts as a failure even if a later read confirms the right page. The harness checks that page before proceeding and never retries the move. See `benchmarks/runs/<name>/report.json` for worker outcomes, elapsed times, read errors and binary hashes. Compare timings only for pairs where both builds completed the same work.

### Native menus and changed fields

These are two independent checks on local forms. Neither sends data to a site. Run from the repository root with `FRAME_HEADLESS_SHELL` set as above. Use `0dc5b13` for the older binary as in the history example.

```sh
node benchmarks/choices.mjs menu-preview 18 bin/que
node benchmarks/fields.mjs order-guard 12 "$base/bin/que" bin/que
```

The [menu benchmark](choices.mjs) runs five tasks on four workers. It rotates three settings on the same build. `explicit` sets `choices: false` and requests choices as needed. `preview` uses the default behavior of previewing up to six menus. `named` previews only matching menus. All three modes search the long list directly. The timing includes opening the page. Tokenization runs afterward with `o200k_base`. The script counts each reply’s compact `text`, including pauses and cancellations. It excludes structured JSON and model reasoning. Choose a multiple of three rounds to balance the order.

We ran 18 rounds on each form, with 72 attempts per cell. All 1,080 attempts passed. The preview client supplied no `choices` option. The test also checked that a change to Service returned the replacement Slot labels in `feedback.menus` before the next action.

| Task | Calls with previews off / default | Median reply tokens off / default / named |
| --- | ---: | ---: |
| Read service, time and provider | 4 / 1 | 159 / 81.5 / 81.5 |
| Select from updated appointment slots | 6 / 5 | 154.5 / 114.5 / 114.5 |
| Find one filter among six menus | 2 / 1 | 138 / 137.5 / 105 |
| Review without using a menu | 2 / 2 | 91 / 148.5 / 116 |
| Search for an entry in a long list | 2 / 2 | 47 / 83 / 47 |

The [field benchmark](fields.mjs) edits a menu, date or range, then queues a simulated order. Twelve cases change the field before the next click. Four cases leave it intact. The page counts orders independently. The candidate must hold every changed order, refuse a blind resume and submit each unchanged order exactly once.

Both scripts write results and binary hashes under `benchmarks/runs/<name>/report.json`. Use the [form examples](../examples/appointments.mjs) to try the menu workflow in a single session.

The [matched appointment test](rust/README.md#dynamic-appointment-menus) runs the same decisions with Que and Playwright Rust. It includes a dropdown replaced after selection, a closed rescheduling panel, a confirmation dialog and two read-only tasks.

### Opening a native picker before a queued click

The [native menu check](native-menu.mjs) runs local, unsent forms on two binaries. Run from the repository root with the isolated Chromium shell configured as above. The browser needs support for `select:open` and `showPicker()`. Use a fresh output name each time.

```sh
base=$(mktemp -d)
git archive 2cf22b5 | tar -x -C "$base"
(cd "$base" && sh build.sh --locked)
sh build.sh --locked
node benchmarks/native-menu.mjs picker-8 "$base/bin/que" bin/que 6 8
node benchmarks/native-menu.mjs picker-16 "$base/bin/que" bin/que 4 16
```

The final arguments set rounds and workers. Each worker tries eight forms with closed previews on and off. Five forms open a native picker. Que must hold Commit, expose the choices or a continuation offset and allow a fresh selection followed by exactly one save. The page records whether its picker opened and which value reached Commit. Three controls check direct selection, focus and a click the page prevents. They must continue without a menu pause.

Each `benchmarks/runs/<name>/report.json` includes the initial row hash, transcript token counts, input counts and page receipts. The harness checks identical initial rows and observation token counts. Revision numbers can differ after replanning. The `ms` column measures the first batch, which ends at a pause or after Commit. Those endpoints differ, so use the receipts to compare correctness. No model takes part.

The [recorded comparison](published/native-menu.csv) of `2cf22b5` and `abf05f3` used the commands above on Apple Silicon with Chromium headless shell. Each open-menu case queued a synthetic Commit before selecting a service. A successful recovery requires an unsent Commit, a fresh selection and exactly one receipt for the intended value.

| Workers | Open-menu cases | 2cf22b5 held Commit | Saved default on 2cf22b5 | New guard held Commit | Correct recovery | Controls passed on each build |
|---:|---:|---:|---:|---:|---:|---:|
| 8 | 480 | 0 | 473 | 480 | 480 | 288/288 |
| 16 | 640 | 0 | 626 | 640 | 640 | 384/384 |

On the older build 21 other cases sent two inputs but stayed in Draft. The new build waited for the picker's trailing pointer release, bounded to 32 ms, without retrying Commit. All 1,792 initial views had identical structured rows and token counts. With previews off, the plain form used 28 initial observation tokens on both builds. Direct selection and Commit used another 26 tokens on both. These are medians across 112 matching trials per case.

### Page-driven Back and recovery

The [page history benchmark](page-back.mjs) runs nine local cases against two native builds. It checks a site's Back button, a jump over a history entry, a redirect, a deliberately opened blank page, a link to a blank page, a same-document move, a Back button that only updates the view, Que's own `back` command and a real previous page. Each worker gets a clean context per case. Rounds alternate between simultaneous identical cases and a mix of cases.

From the repository root, set `FRAME_HEADLESS_SHELL` as above and run

```sh
base=$(mktemp -d)
git archive abf05f3 | tar -x -C "$base"
(cd "$base" && sh build.sh --locked)
sh build.sh --locked
node benchmarks/page-back.mjs history-8 "$base/bin/que" bin/que 10 8
node benchmarks/page-back.mjs history-16 "$base/bin/que" bin/que 10 16
```

The [recorded results](published/page-history.csv) use `abf05f3` for `before` and `c8f5508` for `after`. A valid result requires the expected destination, a known input count, the appropriate hold for queued steps, a recovered page and a form still in Draft. Startup identification is measured separately. The older build had no startup flag.

| Workers | Cases per build | Valid before | Valid after | Startup returns identified after | False flags after |
|---:|---:|---:|---:|---:|---:|
| 8 | 720 | 714 | 720 | 240/240 | 0/480 |
| 16 | 1,440 | 1,430 | 1,440 | 480/480 | 0/960 |

All 16 uncertain outcomes occurred on the older build. The harness inspected the page after every uncertain result without repeating the input. Both builds sent 4,080 mouse presses, 4,080 releases and 1,440 explicit history moves. Every form stayed in Draft. On the 720 returns to the startup page the median action took 21.64 ms before and 23.25 ms after. The median observation grew from four to eight tokens with the new history notice. The times include concurrent browser work on a shared host.

The test explicitly chooses each recovery move. Que does not automatically traverse history after a click. See [the startup-page signal](../WORKFLOW.md#when-an-app-returns-to-the-startup-page) before using it in a controller.

### First page and travel forms

Compare the previous release with `2cf22b5` or a later local build. Set `FRAME_HEADLESS_SHELL` as above. Both checks use synthetic pages with no account or booking service. Supply a fresh run name, round count, worker count, baseline and candidate.

```sh
base=$(mktemp -d)
git archive 55f5ea2 | tar -x -C "$base"
(cd "$base" && sh build.sh --locked)
sh build.sh --locked
node benchmarks/first-page.mjs first-page 30 16 "$base/bin/que" bin/que
node benchmarks/travel-forms.mjs travel-forms 12 4 "$base/bin/que" bin/que
```

The [first-page check](first-page.mjs) cycles through five cases on a loopback server. Back should pause at the first page, including after a return from a document or a same-page history change. Back should still reach an explicitly opened `about:blank`. The check verifies the resulting URL, confirms queued clicks stay unsent and counts Chromium history commands. Use a multiple of ten rounds to balance build order across cases.

The [travel check](travel-forms.mjs) opens and closes a date picker, counts controls inside closed panels and selects a trip type by its visible label. Two invalid selections must leave Submit unsent. The script recovers by reading the available labels and trying the correct one. Each of six cases runs on all workers in each round. The tokenizer counts returned text after timing ends. Both reports contain binary hashes and per-worker results in `benchmarks/runs/<name>/report.json`.

### Read and input scheduling

Set `FRAME_HEADLESS_SHELL` to the headless shell and supply two release binaries with the same features. Use fresh run names.

```sh
node benchmarks/read-batches.mjs reads-1 80 1 /path/to/prior/que bin/que
node benchmarks/read-batches.mjs reads-8 80 8 /path/to/prior/que bin/que
```

The [runner](read-batches.mjs) checks an isolated read, eight consecutive reads, a stationary click and three field edits followed by a read. It alternates build order after four warmups, compares the queries and reconstructed views for every worker, and checks browser press and release counts. `wallUs` spans all workers in one round. `nativeUs` and observation bytes are per worker. Trace counts include setup and warmups. The timer excludes startup, navigation, view comparison and model time.

## Optional live websites

Review [the target sites](sites.py), [dynamic checks](dynamic.py) and [Playwright comparator](playwright.mjs) first. These tasks read public pages, edit unsent demo fields, inspect dialogs and interact with local demo state. They do not sign in or submit forms. Live content, bandwidth and rate limits vary.

```sh
python3 bench.py pages live shared:4:dom pw:4:dom shared:4:dom:brief pw-ax:4:dom --rounds 4 --tokens --native-wait
python3 bench.py widgets dynamic pw:3 shared:3:brief pw-ax:3 shared:3 --rounds 4 --tokens --native-wait
```

The first set waits for DOMContentLoaded. The second waits for load, including the frame examples. `brief` samples up to 32 rows on the first read. Each subsequent input still checks for changed controls. The benchmark runs known tasks and can search the full index. An agent exploring an unfamiliar site may need additional reads.

## Recorded checks

The Que 0.1.0 package was checked on Apple Silicon macOS against Playwright 1.64.1 with fresh Chromium contexts. These are local measurements. The delayed workload uses three rotating rounds of 16 jobs at four workers. The live rows are single-round smoke tests with Que brief mode. Batch time excludes browser startup and teardown.

| Workload | Playwright | Que | Playwright batch | Que batch |
|---|---:|---:|---:|---:|
| Delayed receipts | 48/48 | 48/48 | 1,075 ms | 639 ms |
| Portal frames | 17/18 | 18/18 | 2,599 ms | 336 ms |
| Public pages | 8/8 | 8/8 | 551 ms | 659 ms |
| Dynamic widgets | 7/7 | 7/7 | 2,231 ms | 1,744 ms |

The portal totals include a Playwright timeout on a scaled cross-site iframe. They cannot establish a speed ratio for successful interactions. The separate parent-panel race passed 24/24 with zero unintended receipts.

## Release verification

The [Que 0.1.0 source](https://github.com/singhpoo/Que/commit/dabe4c61bb87bb67ab68687b20cd319941a901b7) passed 8 Rust tests and 117 browser integration tests. The compiled executable also ran the following single-session workloads using the existing research fixtures.

| Suite | Scored passes | Median per attempt | Total observation tokens |
|---|---:|---:|---:|
| WebGames | 78/78 | 104.49 ms | 16,747 |
| MiniWoB++ | 192/192 | 12.57 ms | 41,110 |
| Dynamic stress | 108/108 | 156.60 ms | 11,041 |
| Additional stress | 72/72 | 190.33 ms | 7,152 |
| Portal iframes | 108/108 | 26.97 ms | 20,149 |
| Cross-site iframe stress | 72/72 | 24.85 ms | 12,132 |

The first four suites total **450/450**, 42.71 seconds of summed trial time and 76,050 observation tokens. The two iframe suites add 180/180 confirmed saves. These are repeated scripted cases. The existing WebGames scoring rule excludes three diagonal-scroll runs that revealed the answer without a matching completion receipt. The token recount covered all 633 transcripts, including those three unscored attempts. Startup and model inference are excluded.

The release check ran separately from Playwright. For a comparison with interleaved driver order, the [interactive report](comparison.html) preserves the larger research run before the package rename and the most recent brief-view optimization. Download the HTML file and open it locally. It includes 450 scored single-session attempts per driver, repeated public trials and frame comparisons. The original WebGames and MiniWoB++ datasets and raw transcripts are outside this source package. The named release matched all 264 checked response payloads against the research build, excluding client-generated request IDs.
