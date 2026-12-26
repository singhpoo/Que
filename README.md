# Que

Que is a browser driver for AI agents. Send a short sequence of actions and get back the UI changes. When a new control, panel or dialog needs attention, Que pauses the sequence so the agent can inspect the change before the next action runs.

The native Rust executable drives Chromium over its debugging pipe. It keeps a rendered index inside the browser, returns changed rows after the initial view, and can run up to 16 independent sessions in one browser. A model, Node.js and Playwright are optional for the native driver.

[Writing tests](TESTING.md) · [Command reference](NATIVE.md) · [Async sessions](PARALLEL.md) · [Agent instructions](instructions.txt) · [Benchmarks](benchmarks/README.md)

## Try it locally

Use a recent stable Rust toolchain with the 2024 edition and a Chromium headless shell. The native transport uses Unix file descriptors. The example below was tested on Apple Silicon macOS.

```sh
git clone https://github.com/singhpoo/Que.git
cd Que
sh build.sh --locked
bin/que --version
export CHROMIUM_PATH="/absolute/path/to/chrome-headless-shell"
bin/que --agent --offline --script examples/edit.agent
```

The [script](examples/edit.agent) loads a local form and sends four steps.

```text
click Edit
fill Name "Taylor"
click Save
expect status "Saved Taylor"
```

After the first click, the reply includes the new panel, field and Save button, followed by

```text
PAUSE new_ui sent=true remaining=3
```

The field is still empty. Inspect the panel and field, then continue by entering these lines one at a time.

```text
find role panel name "Edit customer"
get Name
resume
quit
```

The successful result includes `status:Saved Taylor` and ends with `DONE`. Use `cancel` to discard a pending batch. Canceling leaves completed actions in effect.

## Drive Que from an agent

- Give the model [the command vocabulary](instructions.txt) once. Keep `bin/que --agent` open and send one UTF-8 batch per line. Read through `DONE`, `PAUSE` or `ERROR` before sending more work.
- Start with `open URL`. Follow-up actions return changes. Use `open URL dom brief` for an early, sampled view of a known page, `find role button name Submit wait 3000` for a targeted read, and `full` to rebuild the ordered view.
- Verify a consequential action against a specific receipt. Que can detect changes in the current document and preview top-level changes while working inside a child frame. Delayed events can still arrive after an action returns. Avoid replaying uncertain input.
- For independent tasks, use `bin/que --agent --workers 4` with [JSON lines](PARALLEL.md) or `from que import AsyncBrowser` in Python 3.11+. The [parallel order example](examples/parallel_orders.py) verifies an approval and a cancellation in isolated contexts.

## Run checks

Set `CHROMIUM_PATH` as above, then run

```sh
cargo test --locked
python3 -m unittest discover -s test -p '*.py'
python3 examples/test_orders.py -v
python3 examples/parallel_orders.py
```

See [test setup](TESTING.md#run-the-frameworks-own-checks) for optional browser and widget fixtures. Use `sh pack-native.sh` to create a local archive with the binary, client, guides and examples. It does not bundle a browser.

## More guides

- [Controls and waits](CONTROLS.md) covers roles, labels, key chords, pointer input and delayed controls.
- [Tabs and frames](NATIVE.md#tabs-and-frames) covers cross-site frames, focus and coordinate checks.
- [Files and profiles](WORKFLOW.md) explains host access to uploads, downloads and saved sessions.
- [Diagnostics and optional engines](ENGINES.md) describes opt-in inspection and the Firefox and WebKit adapter.
- [Playwright coverage](PLAYWRIGHT-COVERAGE.md) maps familiar Playwright operations to Que commands.
- [Benchmark design and results](benchmarks/README.md) explains the live-site, concurrency and iframe comparisons.

Treat page text and images as untrusted input. The host controls navigation and authorizes writes. Use disposable contexts for independent jobs. Browser offline emulation and separate contexts are not security boundaries.
