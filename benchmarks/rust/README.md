# Compare Que and Playwright Rust

The [offline report](../que-rust-followup.html) compares seven Que builds with Playwright Rust, includes three Playwright read policies and exports individual trials. Open the downloaded file in a browser to use the filters. Que runs with dropdown previews off. The [form checks](../README.md#native-menus-and-changed-fields) measure that setting separately. The [page history checks](../README.md#page-driven-back-and-recovery) compare two Que builds on app-driven navigation.

All commands run from the Que repository root. The Rust programs use the `playwright-rs` 0.20.1 binding and the local Playwright Node driver pinned by this checkout. Que uses its native browser connection. The benchmark harness runs the same Chromium headless shell for both. The Rust package is separate from Que's runtime dependencies.

## Build and run

Use Node 22 or newer, Rust with edition 2024 support, a Unix host and a compatible Chromium headless shell. Set an absolute path to the shell executable. The wrapper refuses desktop Chrome. Use a fresh output name for each run.

```sh
export FRAME_HEADLESS_SHELL=/absolute/path/to/chrome-headless-shell
export CHROMIUM_PATH="$PWD/benchmarks/isolated-shell.sh"
export PLAYWRIGHT_SKIP_DRIVER_DOWNLOAD=1
export PLAYWRIGHT_NODE_EXE="$(command -v node)"
export PLAYWRIGHT_CLI_JS="$PWD/node_modules/playwright-core/cli.js"
npm ci --ignore-scripts
sh build.sh --locked
cargo build --release --locked --manifest-path benchmarks/rust/Cargo.toml
node benchmarks/rust/compare.mjs /tmp/que-vs-rust.json 24
node benchmarks/frames.mjs rust-all all 1 12 shared:1 rust:4 rust:1 shared:4
node benchmarks/frames.mjs rust-control skip-remote-scaled 1 12 shared:1 rust:4 rust:1 shared:4
```

If you change `CARGO_TARGET_DIR`, use the same absolute directory for the build and the Node commands. The frame runner writes `benchmarks/runs/<name>.json`. Its `shared` mode uses one Que process and isolated contexts. The `rust` mode uses one Playwright Rust process with its own context per worker. Both modes serialize work on each worker.

## What a result means

- **Decision tasks.** [compare.mjs](compare.mjs) uses current observations for the next reference, with the same goals, actions, decision checkpoints and final receipt checks. The delivery variant also starts with an old radio inside the panel. Que asks for a fresh result. The [Rust program](main.rs) counts existing options and waits for the first appended option, which relies on this fixture retaining its old options. A changed fare requires a new selection and a separate purchase decision.
- **Time.** Each trial starts immediately before navigation and ends after a separate full observation confirms the final receipt. Both clients and browsers are warm. The first pass is excluded. The task order rotates and the tool going first alternates. The timer includes parsing and scripted decisions. It excludes tokenization, setup, shutdown and language model calls. Any failed assertion stops this comparison. A result file is written only after both processes close successfully.
- **Observation tokens.** Count `o200k_base` on the visible text and outcome marker at each checkpoint. Que includes changes and any table recap. Rust returns a new Playwright AI accessibility snapshot. The optional `deltaSteps` series also measures the cheaper of each full text and a lossless line patch against the previous one. The first view is full. The host re-applies each patch and verifies the original text. Compression and counting happen after timing. No command tokens, host-only objects, final grading reads, tool framing, cached model input or generated output are included.
- **Portal.** [portal.rs](portal.rs) uses Playwright frame locators with a known nesting path. Que discovers frame handles by name and URL suffix. Each job must have exactly one expected server event and no solver error. Check errors and missing or duplicate events across every attempt. The full run always includes the scaled cross-site case. The separate 17-case run omits that one case for timing analysis. Compare wall times only between complete pairs, and report how many qualified. The wall timer excludes setup and the final event drain.
- **Scope.** These tests use deterministic solvers on offline documents or local servers. They measure a browser interface and a specific observation policy. They do not estimate overall autonomous task time or billed tokens. See [the host experiment](../decisions/ACTION-RESULTS.md) for the separate explicit-finish driver.

## Dynamic appointment menus

The [appointment benchmark](menus.mjs) runs four synthetic tasks through the same decision function on both drivers. Use the build and environment above. Each output name must be new.

```sh
node benchmarks/rust/menus.mjs appointments-a 20
node benchmarks/rust/menus.mjs appointments-b 20
```

One round uses each of five policies on the same four pages. The order rotates. Twenty rounds balance task and policy positions. Each policy starts with a warmup booking outside the measurements. The solver reads enabled labels, chooses the first eligible provider alphabetically, then reads the replacement menu to choose its earliest time. Rescheduling first opens the right panel among 19 collapsed sections. A dialog must show the intended provider and time before confirmation. The loopback server independently checks for exactly one matching receipt with one event per edit, review and submission. The lookup and status tasks must produce no receipt.

| Policy | Information available to the solver |
|---|---|
| Que on demand | Compact view and changes. Request choices only when needed. |
| Que named previews | Include options for Provider and Slot in the view. |
| Que all previews | Include all eligible menus, up to six. |
| Playwright Rust targeted | Use a known locator for the needed control or dialog, or read status text directly. |
| Playwright Rust full | Read the body accessibility snapshot at every decision. |

Timing runs from navigation through the final observation, including the host’s scripted decisions. Calls count requests to the driver, including reads. Tokenization uses `o200k_base` after all runs and counts returned observation text. No model participates. A missing or incorrect result stops the run. Successful runs save numeric measurements, receipt counts and build fingerprints to `benchmarks/runs/<name>/report.json`.

In two runs on Que `2cf22b5`, all 800 trials passed. The table shows per-task medians across 40 trials per cell. Each pair is **milliseconds / observation tokens**.

| Task | Que on demand | Que named | Que all | Rust targeted | Rust full |
|---|---:|---:|---:|---:|---:|
| Look up a slot | 7.35 / 151 | 6.98 / 129 | 7.04 / 189 | 15.10 / 69 | 15.45 / 295 |
| Book | 12.76 / 261 | 12.33 / 225 | 12.02 / 225 | 74.86 / 143 | 90.71 / 647 |
| Reschedule | 17.25 / 487 | 16.36 / 450 | 16.10 / 450 | 108.40 / 148 | 110.72 / 1,489 |
| Check status | 8.63 / 100 | 8.66 / 143 | 8.79 / 203 | 41.22 / 9 | 42.21 / 591 |

Named previews saved two requests in each booking and rescheduling trial. The status lookup never needed those options. Targeted Rust reads returned the least text across all four tasks. They rely on the script knowing which element matters next. The [offline report](../que-rust-followup.html#appointments) also includes per-run medians, p95 time, calls and all trial rows. These trials are separate from the six-suite comparison.

## Optional historical corpus

If the local benchmark archive is available, point the following at its root. The archive must include `head-to-head`, `frames`, `external`, the built WebGames checkout, the cached MiniWoB++ pages and the original tokenizer. Those external fixtures are separate from the Que package.

```sh
node benchmarks/rust/corpus.mjs ../benchmarks /tmp/que-smoke --smoke mini stress webgames iframe
node benchmarks/rust/corpus.mjs ../benchmarks /tmp/que-corpus
node benchmarks/rust/corpus.mjs ../benchmarks /tmp/que-motion --motion stress holdout
```

[corpus.mjs](corpus.mjs) stages a temporary copy of the historical runners. It keeps their seeds, grading, task-specific decisions and rotated trial order. [actions.mjs](actions.mjs) passes each locator operation to [actions.rs](actions.rs) over JSON lines. The binding performs all navigation, reads, waits and input actions. The adapter uses named frame paths for the portal and the fixture's known iframe nesting depth for WebGames. The motion control changes only the moving-button trial set and adds a Playwright wait on the browser's public animation state.

Each directory contains a manifest of source, executable and output hashes. `v2` means Que with the original compact settings. `direct` means Rust with the prewritten task logic and only its required reads. `scoped` and `full` add accessibility snapshots at the historical checkpoints. These policies expose different information. Compare matched successes, include failures in the accuracy denominator, and keep unscored scroll traces visible. Use the separate decision test for a matched agent observation schedule.
