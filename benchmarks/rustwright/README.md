# Que and Skyvern Rustwright

[Offline HTML report](../que-vs-rustwright.html) · [Workflow trials](../published/rustwright-workflows.csv) · [Input events](../published/rustwright-interruptions.csv) · [Script trials](../published/rustwright-corpus.csv)

Both drivers talk to Chromium from Rust. [Rustwright](https://github.com/Skyvern-AI/rustwright/tree/ab065eca92660dd328564ed074b40d9540b5503d) has Playwright-style locators as well as a [native MCP server](https://github.com/Skyvern-AI/rustwright/blob/ab065eca92660dd328564ed074b40d9540b5503d/mcp/README.md) for agents. Que takes an ordered sequence and can pause it with the latest changes and delivery information. This comparison uses Skyvern's engine throughout. The [older playwright-rs study](../rust/README.md) used a different driver.

## Release check

We ran the same three workflows, six two-field form probes and six locator suites again with [Que d7d120f](https://github.com/singhpoo/Que/commit/d7d120f5ab8ae6703db0289d8368986b27e174a4) and the same Rustwright and Chromium binaries. Rustwright ran only in local scripts. No agent or model ran these tasks. The optional [`text ID details` read](../../CONTROLS.md#read-a-label-and-its-displayed-text-together) was unused. The [interactive report](../que-vs-rustwright.html#repeat) keeps this release separate from the original study below.

| Scripted caller | Que | Rustwright | Matched successes |
| --- | --- | --- | ---: |
| One action at a time | Node · 72/72 · 5.04 s · 78,729 tokens · 528 calls | Native MCP · 72/72 · 19.06 s · 320,911 tokens · 552 calls | 72 |
| Original locators | 630/630 · 41.43 s · 105,171 tokens | 587/630 · 54.12 s · 80,218 tokens | 587 |
| Tuned locators | 630/630 · 50.36 s · 108,184 tokens | 630/630 · 62.19 s · 80,671 tokens | 630 |

The grouped Que calls also passed 72/72 with 408 calls, 4.98 s and 78,609 tokens. All 96 form probes repeated the [original input sequences](#interruption-behavior). On 630 matched successes with tuned locators, Que took 50.36 s and Rustwright took 62.19 s. Rustwright’s targeted reads returned 25.4% fewer tokens than Que. The frame subsets scored 180/180 for Que and 174/180 for Rustwright before tuning, then 180/180 for Que and 180/180 for Rustwright.

The workflow and locator rows measure different tasks and clients. Counts cover every eligible attempt. Time and text totals use only the successes common to both tools in that row. There was no model or billing. Run-to-run differences alone cannot isolate a change in driver speed.

[Workflows](../published/d7d120f/rustwright-workflows.csv) · [Form probes](../published/d7d120f/rustwright-interruptions.csv) · [Script results](../published/d7d120f/rustwright-corpus.csv)

## Original study with Que 6b2c3cc

| Interface | Que | Rustwright |
| --- | --- | --- |
| Scripted agent decisions, 72 attempts each | 72 passed · 4.83 s · 78,729 tokens | Native MCP · 72 passed · 18.60 s · 320,911 tokens |
| Original locator scripts, run 1 | 630/630 · 41.09 s · 105,170 tokens | Python · 587/630 · 53.54 s · 80,218 tokens |
| Original locator scripts, run 2 | 630/630 · 40.74 s · 104,915 tokens | Python · 586/630 · 52.95 s · 80,210 tokens |
| Extra waits and explicit click position | 630/630 · 50.13 s · 108,103 tokens | Python · 629/630 · 61.92 s · 80,662 tokens |
| Extra waits and a conditional click position | 630/630 · 49.96 s · 108,234 tokens | Python · 630/630 · 61.74 s · 80,671 tokens |

Timing and token totals in each row cover the cases **both tools passed**. All eligible attempts count toward accuracy. The last two rows modify Rustwright's scripts after inspecting the original failures. Que's scripts stayed fixed. The same 630 cases repeat across rows. Neither driver used a language model. Returned text tokens do not include tool definitions, prompts, model output, reasoning, images or billing.

Run `python3 benchmarks/rustwright/check.py` from the repository root to recompute the interactive tables from the public CSV files and check the workflow totals and interruption outcomes. This check needs only Python 3.11+.

### Agent decisions and grouped input

[agent.mjs](agent.mjs) runs the [same three local apps](../decisions/tasks.mjs) with fresh references at each decision. Each mode gets a separate long-lived browser and one warm-up round. The order rotates and reverses. The timer starts before navigation and stops at the reply containing the final receipt. An additional observation verifies the receipt outside the timer. The apps reject duplicate writes and wrong outcomes. The following numbers are medians over 24 runs per cell.

| Task | Que ms | MCP ms | Que tokens | MCP tokens | Que calls | MCP calls | Que grouped calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Alert switches | 15.3 | 161.5 | 961 | 3,767 | 6 | 6 | 4 |
| Delayed delivery slots | 165.1 | 382.4 | 1,351 | 6,372 | 8 | 9 | 6 |
| Fare change | 18.5 | 229.1 | 1,049 | 3,261 | 8 | 8 | 7 |

The single-action Que path waits for fresh slots in the same request as the click. MCP uses a separate wait when needed. Grouping predictable edits reduced Que calls from 528 to 408. Time was similar, 4.83 s versus 4.87 s. Fewer calls do not guarantee faster browser execution.

The first Que observations totaled 42,966 tokens, compared with 36,831 for MCP. Later responses used 35,763 versus 284,080. The Que text includes status and changed table context. The MCP text includes every text block the server returned. Both counts use `o200k_base`. An additional host-side [lossless line patch](../line-patch.mjs) would reduce the MCP text to 143,887 tokens by retaining earlier snapshots and choosing the cheaper representation per reply. That estimate excludes patching time. Reference IDs grow as browsers stay open, so a short run can have smaller counts.

### Compact table text

A follow-up run compares the optional [compact table format](../../NATIVE.md#keep-every-cell-with-less-repeated-text) with ordinary Que text and Rustwright MCP. It uses the same 24 rounds per workflow. Each policy received the same initial goals and used the same decisions. In both runs, all three modes passed 72/72. These measurements are separate from the original HTML report.

| Mode | Opening tokens | Later tokens | Total tokens | Calls | Run 1 | Run 2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Que | 42,966 | 35,763 | 78,729 | 528 | 4.91 s | 4.87 s |
| Que with `compactTables` | 31,410 | 35,763 | 67,173 | 528 | 4.92 s | 4.87 s |
| Rustwright MCP | 36,831 | 284,080 | 320,911 | 552 | 18.77 s | 18.76 s |

Opening text shrank 26.9% and total observation text shrank 14.7% versus regular Que. All three workflows use tables. The host selected controls from structured rows in both Que modes, so this test measures representation size and browser behavior. It cannot establish whether a model will interpret either text format more accurately.

Run 1 used the optional tokenizer build of Que. Run 2 used the normal release. The benchmark tokenizes returned text identically outside the timer in both runs. [Individual trials](../published/rustwright-tables.csv) include first and total tokens for each attempt. To repeat either run after the setup below, use `node benchmarks/rustwright/agent.mjs "$out/table.json" 24 --compare-tables` with a fresh filename. Export one or more runs using `python3 benchmarks/rustwright/export.py --tables "$out/table.json" --out "$out/compact"`.

### Interruption behavior

[interrupt.mjs](interrupt.mjs) compares Que's `form` with Rustwright's `browser_fill_form` on identical pages. Each page records the order of input events and sends a final count when leaving. There are eight measured repetitions per case and driver. These are behavioral observations, with no points awarded for one policy or the other.

- With no new control, both edited both fields.
- An immediate nonblocking review panel paused Que after one edit. Rustwright completed both and returned the panel. Replacing the second field with a new element carrying the same label also paused Que. Rustwright filled the replacement.
- A blocking modal prevented the second edit on both paths. Que returned the modal. MCP returned a partial-form error at the configured five-second limit.
- With a 150 ms delay both edited both fields before the panel appeared. The last case explicitly waits. Que submits the first edit, a wait and the next edit in one sequence. The MCP host sends one edit and then waits for the review. Both stop with a single edit.

### Concurrent sessions

[parallel.py](parallel.py) compares Python asyncio clients on a small order form served on loopback. One browser at a time hosts 1, 4, 8 or 16 contexts on the same origin. Each worker edits its reference, opens a review panel, approves the matching order and checks the receipt. The receipt includes the reference, a marker from local storage and cumulative counts of edits, reviews and approvals. An unexpected storage event, wrong value, duplicate click or missing receipt fails the run. Both drivers passed **7,424 measured orders each** in the first study.

| Workers | Immediate · Que / Rustwright per second | Median ms | 24 ms panel · Que / Rustwright per second | Median ms |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 499.6 / 42.5 | 1.99 / 23.46 | 35.0 / 16.5 | 28.43 / 58.15 |
| 4 | 1,476.5 / 160.4 | 2.50 / 24.86 | 136.5 / 64.4 | 28.89 / 63.77 |
| 8 | 1,708.7 / 283.9 | 4.54 / 27.55 | 271.5 / 125.0 | 29.30 / 55.98 |
| 16 | 1,650.3 / 395.7 | 9.58 / 39.51 | 517.8 / 238.5 | 29.87 / 60.37 |

Que sends one guarded batch and checks the expected panel and button before approval. Rustwright uses four calls with role locators and an exact receipt text wait. A [second study](../published/rustwright-split.csv) splits Que into four calls as well. Both drivers passed another 7,424 orders each. With one worker and an immediate panel, median order time measured 2.29 ms for Que and 23.14 ms for Rustwright. The largest observed gap was the field edit at 0.62 ms versus 14.81 ms. When the panel is delayed, the wait falls in Que's Review call and Rustwright's Approve call. Compare full order times across drivers.

The four paired runs alternate driver order, with the second half reversing panel order. Each worker runs two warm-ups and 32 measured orders per delay. The [main CSV](../published/rustwright-parallel.csv) and the second CSV each have one row per order. Within a driver, count and delay, divide the number of rows by the sum of one `elapsed_us` per pair in seconds. The elapsed time repeats for every row of a pair. Compute medians and nearest-rank p95 across individual `latency_us` values. Setup, initial navigation and warm-up are excluded. No model, network fetch or token accounting occurs during a measured order. These rates apply to this predictable form and local machine.

### Locator scripts

The [corpus runner](../rust/corpus.mjs) reuses the original seeded solvers and graders from the optional [historical archive](../rust/README.md#optional-historical-corpus). It checks input fixture hashes, verifies the Que executable and Rustwright extension, then passes individual calls through [the Python adapter](../rust/skyvern.py). The adapter requires Rustwright's native raw-CDP backend. Its standard input bridge and the Node harness contribute to elapsed time. These times do not isolate the Rust engines.

Rustwright's targeted policy reads only what the solver asks for. WebGames includes a body read. The scoped and full policies add snapshots on the subsets with defined checkpoints. The same Que attempt pairs with each available policy. Per run, 630 cases have targeted reads, 372 have scoped reads and 450 have full reads. Three extra `scroll-diagonal` trials per applicable policy have no recorded reward despite revealing the target. They remain in the CSV as `eligible=0`.

The moving button caused 36 misses per original run. Six clicks landed on a mask above an iframe, and the center of one button was covered by another button. One late frame lost its execution context in run 2. The tuned scripts wait for animations, the mask and the late-frame input. They hit-test the first button in the two-button sequence. Forcing a position even at a clear center introduced a different miss. The last script keeps the ordinary center click when it is available. No failed write is retried.

## Run the tests

We used [Que 6b2c3cc](https://github.com/singhpoo/Que/commit/6b2c3cc70b75793e8facc9ddf73222b3da921f94), Rustwright core 0.3.3 and MCP 0.1.0 on Apple Silicon macOS with Node 24.22.1, Python 3.12.9 and Chromium headless shell 156.0.8078.4. The workflow and interruption fixtures live in this repository. The historical archive is separate. The browser wrapper requires a headless shell, uses a mock keychain and never falls back to desktop Chrome.

For the release check, use Que `d7d120f` and follow the same workflow and form commands below. In the historical archive section, run only the `a` and `d` commands. Export with one `--default "$out/a"` and one `--guarded "$out/d"`. The two inputs use the original and conditional-center scripts respectively.

Start at the Que repository root. Use fresh output paths and an absolute path to the shell. The commands build the MCP server and Python extension from the same source revision. The worker study and historical corpus use the Python extension.

```sh
export FRAME_HEADLESS_SHELL="/absolute/path/to/chrome-headless-shell"
export QUE_BINARY="$PWD/bin/que"
export CHROMIUM_PATH="$PWD/benchmarks/isolated-shell.sh"
out="$(mktemp -d)"
rw="$out/rustwright"
git clone https://github.com/Skyvern-AI/rustwright.git "$rw"
git -C "$rw" checkout --detach ab065eca92660dd328564ed074b40d9540b5503d
npm ci --ignore-scripts
sh build.sh --locked
CARGO_TARGET_DIR="$out/target" cargo build --locked --release --manifest-path "$rw/mcp/Cargo.toml"
export RUSTWRIGHT_MCP="$out/target/release/rustwright-mcp"
node benchmarks/rustwright/agent.mjs "$out/workflows.json" 24
node benchmarks/rustwright/interrupt.mjs "$out/probes.json" 8
```

The [stdio client](stdio.mjs) uses local transport, the default MCP tool profile, a 5,000 ms tool timeout and disabled page evaluation. Browser launches, resizing to 1280 × 720 and tokenization are outside the timers. The MCP client never sends trial data to another service.

For the concurrent study, install a release build of the Python binding into a clean virtual environment. The worker fixture is included.

```sh
python3.12 -m venv "$out/env"
export RUSTWRIGHT_PYTHON="$out/env/bin/python"
"$RUSTWRIGHT_PYTHON" -m pip install "$rw"
"$RUSTWRIGHT_PYTHON" benchmarks/rust/skyvern.py --identify
"$RUSTWRIGHT_PYTHON" benchmarks/rustwright/parallel.py "$out/parallel.csv"
"$RUSTWRIGHT_PYTHON" benchmarks/rustwright/parallel.py "$out/split.csv" --split
```

For the optional historical archive, run the tests consecutively. The corpus runner stages temporary copies of the archived scripts and leaves the originals unchanged.

```sh
fixtures=/absolute/path/to/benchmarks
node benchmarks/rust/corpus.mjs "$fixtures" "$out/a" --rustwright
node benchmarks/rust/corpus.mjs "$fixtures" "$out/b" --rustwright
node benchmarks/rust/corpus.mjs "$fixtures" "$out/c" --rustwright --guarded --explicit-center
node benchmarks/rust/corpus.mjs "$fixtures" "$out/d" --rustwright --guarded
python3 benchmarks/rustwright/export.py --default "$out/a" --default "$out/b" \
  --guarded "$out/c" --guarded "$out/d" --workflows "$out/workflows.json" \
  --probes "$out/probes.json" --out "$out/measurements"
```

[export.py](export.py) accepts complete runs. It checks the expected fixture names, seeds, modes, original fingerprints, browser versions, paired page hashes, frame events, file digests and counters. The CSV files contain allowlisted labels and measurements. Keep raw browser text and machine-specific data local.
