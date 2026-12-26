# Writing tests with Que

Use a `.agent` file for a fixed flow. Use a small test runner when the page asks a question, opens a panel or supplies a value you need to read. The same native driver runs both. No model or JavaScript client is required.

## Run a first test

Start in the Que repository or the root of the unpacked native archive. Set `CHROMIUM_PATH` to your installed headless shell. The following example uses an Apple Silicon Playwright browser cache. Replace the build number if your installation differs.

```sh
export CHROMIUM_PATH="$HOME/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"
test -x "$CHROMIUM_PATH"
bin/que --agent --strict --offline --script examples/receipt.agent </dev/null
```

To build from source with a stable Rust toolchain supporting edition 2024, run `sh build.sh --locked`. If the dependencies are cached, you can add `--offline` to the build command.

The [receipt test](examples/receipt.agent) embeds a small HTML page so it works offline. It starts in a draft state, fills the item, clicks Save and checks a receipt containing that exact item.

```text
expect status Draft
fill Item "Blue notebook"
click Save
expect status "Saved Blue notebook"
```

The last UI update should include `status:Saved Blue notebook`, followed by `DONE`. The numeric reference may differ. The `</dev/null` closes input so an unexpected pause fails the run instead of waiting for a decision. Use the process exit status in CI for this fixed script. With `--strict`, a failed assertion still fails the process after cleanup sends `cancel`. As a negative control, replace the expected receipt with a different product and check for `PAUSE effect_timeout` and a nonzero exit. Keep stderr separate from the protocol on stdout.

**A process that exits successfully can still have canceled a failed assertion.** In interactive tests, check the exact reply to each command. Never convert a timeout into a pass by sending `cancel`.

## Write a test for your page

1. Start the application with a disposable test account and known records. For a web server, omit the driver's `--offline` flag. The examples here use only local files and data URLs.
2. Start `bin/que --agent` interactively and send `open "http://127.0.0.1:8000/orders/A17"` with your own URL. Inspect the returned roles, names and status. Type `quit` to exit.
3. Create a UTF-8 file named `save-order.agent`. Use the names and states from your page. For example, a page with a labelled note field and an existing status could use

```text
open "http://127.0.0.1:8000/orders/A17"
expect heading "Order A17"
expect status "Draft A17"
fill "Delivery note" "Leave at reception"
wait enabled Save 3000
click Save
expect status "Saved A17"
```

4. Run `bin/que --agent --script save-order.agent </dev/null`. This template assumes your own application and a starting draft. Reset the record before repeating. For a persistence test, reopen the order and verify the stored note as well.
5. Make the expected receipt deliberately wrong once on a disposable fixture. Confirm that the test fails. Restore it and rerun. This catches assertions that match an old status or never run.

A script is **one batch**. Newlines or semicolons separate instructions. In an interactive process a newline submits a batch, and semicolons group steps within it. Put `open` first. Use JSON double quotes for spaces, punctuation, leading zeroes or literal numeric names. A batch is limited to 128 steps and 64 KiB. Que does not provide variables, loops, comments or a built-in test suite runner. Use a host language for branching, fixtures and reporting.

## Find the right control

Prefer a unique accessible name when it identifies the intended action. A bare number refers to a row ID. `click "123"` looks for a control named 123. An ID belongs to the document and context that returned it. Never save IDs from a previous run.

When several buttons are named Save, narrow the search to a panel. Send each query separately, read its `QUERY` JSON line, and require exactly one hit. For example, if the first query returns panel 12 and the second returns button 18, the interaction is

```text
find role panel name "Shipping address"
find within 12 role button name Save
get 18
click 18
```

Substitute the actual IDs. In Python use `json.dumps(value)` for dynamic command arguments. Never concatenate page text into the instruction stream as code. Recheck the record ID and the button's visible copy immediately before a consequential action.

| Test goal | Command or check |
|---|---|
| Assert a named outcome | `expect status "Saved A17"` checks any indexed row with that exact role and name for up to two seconds. Verify a distinct starting state first. |
| Check a value | `get "Delivery note"` returns a JSON object. Compare its `value` field in the host. Passwords are masked. |
| Verify a checkbox | `check Verified;wait checked Verified 1000`. Use `get Verified` to distinguish `true`, `false` and `"mixed"`. |
| Select a native option | `select Plan Pro`. Verify the selected value and the application response. |
| Wait for one matching row | `find role button name Submit wait 3000`. Check for `QUERY` and a possible `new_ui` pause in the same reply. |
| Wait for a delayed control | `wait enabled Submit 3000`. A newly introduced control may trigger a pause before the wait completes. |
| Read a code block | `text 24` returns rendered text with whitespace preserved as JSON. Obtain 24 from the current view. |
| Verify a disappearance | First establish that the item exists. `wait hidden Saving 2000` can succeed for a missing row in a complete index. A missing viewport match pauses with `partial_view`. Pair it with a positive final assertion. |
| Diagnose the current state | `observe` reports changes. `full` asks for a fresh index. `image` returns a PNG as base64. Capture only the evidence needed for the test. |

New rows and updates start with `+`, removed IDs with `-`. An optional `splice` changes row order. A quiet reply can contain only `DONE`. Query existing state when the value you need might not have changed. On huge pages `open URL viewport` requests nearby rows. Even `full` can fall back to a marked `viewport` response above 4,096 rows. A row outside this index can still exist on the page.

## Test a panel that interrupts a script

Run the included [interactive script](examples/edit.agent) without redirecting stdin.

```sh
bin/que --agent --offline --script examples/edit.agent
```

The Edit click opens a panel. The terminal line should be `PAUSE new_ui sent=true remaining=3`. The click has already run. Fill, Save and the assertion are held. Send each line below separately, reading the response before sending the next.

```text
find role panel name "Edit customer"
get Name
resume
quit
```

Check for exactly one matching panel and an empty Name field before resuming. The inspection replies end with `PAUSE held sent=false remaining=3`. After `resume`, check for the updated receipt and `DONE`. To test cancellation instead, send `cancel` in place of `resume`, then `get Name` and verify the value is still empty. Cancel discards pending instructions. Earlier actions remain in effect.

**Wait for the intended transition.** A delayed panel can arrive after the driver has advanced to the next step. Stop the batch at a decision boundary or insert a positive condition before the next input. A click alone does not prove that a save or navigation finished.

## Test a delayed result

Put an old choice inside the same panel as the new choices. Use [a scoped fresh wait](CONTROLS.md#wait-for-a-result-of-one-click) and assert the returned identities. Repeat with an unrelated button that opens before the results. Expect one sent click and a pending wait. Verify independently that no later action ran. On a timeout, resume the read once and check that the trigger still ran exactly once. From a source checkout, run the [additional tests](https://github.com/singhpoo/Que/blob/main/test/result.test.mjs) for price changes, redirects, disabled controls and duplicate receipts.

```sh
node --test --test-concurrency=1 test/result.test.mjs
```

To compare native Que with Skyvern Rustwright, follow the [benchmark instructions](https://github.com/singhpoo/Que/blob/main/benchmarks/rustwright/README.md). The local workflows, form interruptions and concurrent sessions run without a model or an external benchmark archive.

### Recover from rejected form edits

The native archive includes two examples that work offline with Node.js 20 or later.

```sh
node examples/appointments.mjs
node examples/flight-form.mjs
```

The [appointment test](examples/appointments.mjs) catches an option list changing in place. The [flight test](examples/flight-form.mjs) tries a site’s internal code, a non-ISO date and a date outside the permitted window. Each rejection should leave two pending commands and zero delivered inputs. The example inspects the limits, verifies the requested label and date, then checks that the local preview ran exactly once. It uses interactive mode because strict mode records an expected rejection as a test failure.

## Test a predictable screen

Open the form on the first line of [edit.agent](examples/edit.agent). Then send this batch.

```text
click Edit;expect-ui panel "Edit customer";expect-ui textbox Name enabled;expect-ui button Save enabled wait 800;fill Name Taylor;click Save;expect status "Saved Taylor"
```

Verify both `DONE` and the receipt. As a negative test, reload the initial form and omit `expect-ui button Save enabled wait 800`. Save is now an unexpected control. Check for `UI_MISMATCH` and `PAUSE new_ui sent=true remaining=3`. Confirm the field is empty with `get Name`. To abandon the held edit and make a different request in one call, send `replan;get Name`. In strict mode an unmet declaration still makes the process exit nonzero.

Use exact role and name pairs from the live index. Declare only transitions you intend to accept. The [screen contract](NATIVE.md#declare-expected-ui) stops at the first interactive change, including when the expected screen is delivered in stages.

## Automate the decision

For JavaScript and TypeScript, run `node examples/orders.mjs`. The [Node client](NODE.md) returns parsed queries and delivery state. Use `run` when a decision is expected and `done` for a required success. A [single lookup](CONTROLS.md#find-controls-and-inspect-state) such as `find role switch iname Voices details` includes state even when a fast-changing screen would disappear before a second read.

The [Python example](examples/test_orders.py) uses only the standard library. Its [local fixture](examples/order.html) opens an order review panel and posts a delayed receipt. Run both tests from the source or unpacked archive.

```sh
python3 examples/test_orders.py -v
node examples/orders.mjs
node --test test/client.test.mjs
```

The additional renderer, token and benchmark tests use the development dependencies. Build the [optional tokenizer](NATIVE.md#measure-observations) and run

```sh
npm ci --ignore-scripts
QUE_TOKEN_BINARY="$PWD/bin/que-tokens" node --test test/*.test.mjs
```

Use a recent TypeScript compiler to check the package declarations with `tsc --strict --noEmit --target es2022 --module nodenext --moduleResolution nodenext test/client.types.mts`.

The two tests start independent offline sessions. Both start at `Draft A17` and submit this batch.

```text
click Review;check Verified;wait checked Verified 1000;click Confirm;expect status "Approved A17"
```

The test requires `PAUSE new_ui sent=true remaining=4`. It then checks that the panel contains the heading for A17, the checkbox is still clear, and the receipt is still a draft. One test resumes and waits for the final receipt. The other cancels and asserts that the checkbox and receipt are unchanged.

To extend the example, add another `test_...` method to `OrderTest`. The helpers fail on unexpected terminal lines. This example verifies the check and uncheck transitions without submitting the order.

```python
def test_toggle(self):
    self.review_order()
    self.send("cancel")
    self.send("check Verified;wait checked Verified 1000")
    self.assertIs(self.query("get Verified")["checked"], True)
    self.send("uncheck Verified;wait unchecked Verified 1000")
    self.assertIs(self.query("get Verified")["checked"], False)
    self.send('expect status "Draft A17"')
```

### Handle replies explicitly

| Response | What the test should do |
|---|---|
| `DONE` | The batch finished. Check a meaningful application outcome. |
| `PAUSE new_ui` | Inspect the new surface and expected remaining count. Resume only for the expected branch. Even zero remaining steps requires a decision. |
| `PAUSE held` | An inspection finished while the original batch is still held. |
| `PAUSE state_changed` | Check for `ITEM_CHANGED` or `ROW_CHANGED`. Confirm that the input was unsent, inspect the [original result and current terms](CONTROLS.md#review-a-changed-result) and discard stale plans. |
| `PAUSE target_moved` | Review the latest geometry and target identity before proposing a fresh action. |
| `PAUSE dialog` | Inspect the message, then send `accept` or `dismiss` separately. Inspect the next reply before continuing. |
| `PAUSE popup` | Inspect `tabs`, cancel the old continuation before switching, then send `tab N` with a listed number. |
| `PAUSE navigation` | Inspect `full`, then `url`. Check the destination and discard stale steps. On Chromium, `startupBlank: true` identifies a [return to the worker's internal page](WORKFLOW.md#when-an-app-returns-to-the-startup-page). |
| `PAUSE effect_timeout`, `ambiguous`, `stale_ref`, `occluded` | Fail an unexpected result. Record the state before cleanup. Diagnose the target or missing transition. |
| `ERROR` or early EOF | Fail the test. After an uncertain write, verify the external state before starting another attempt. |

`sent` describes the interrupted step. Earlier instructions may already have executed. A `focus_lost` fill can fire focus handlers and reports `sent=null`. After this or `check_unconfirmed`, inspect and `cancel`. Resuming produces `cancel_required`. When `sent=null` the dispatch is uncertain. Avoid blindly replaying a batch.

For a large table, use `open URL outline`, read the ID from `table rows=…`, then request `row 4 "IN-3417"` with the actual table ID and record key. Assert both the key and amount belong to the same row. Use `full` to verify all indexed rows after an edit.

For iframes, send `frames` or `frames ending "/checkout"`, select the listed `frame N`, and inspect its own view. Return with `frame main` to check a parent receipt. Frame numbers come from the last listing. Keep tab and frame commands in separate batches. Native Chromium also discovers frames in separate renderer processes.

### Test a portal blade

For a portal with a policy editor in a child frame, send each line separately. Read each reply before sending the next one. Substitute the unique frame number from the listing and the resource ID from the task.

```text
frames ending "/editor"
frame 2
fill Policy RG17
click Save
frame main
expect status "Saved RG17"
```

Assert that the parent started in a draft state. Check the frame name and parent as well as the URL. The exact suffix includes any query string. If several frames match, inspect their parents before choosing. If a review blade opens, handle the pause, list frames again and select the new blade by identity. Treat a missing receipt as an uncertain outcome and check the resource before attempting another write.

To test a blocked write, cover the editor with a parent dialog. Require an unsent pause and verify the field value and focus-handler counter stayed unchanged. For delayed or replaced blades, check that references from the previous frame cannot write to the new one. Test with site isolation enabled and verify the browser created separate iframe targets.

If a click opens a parent panel, check for `MAIN` and `PAUSE new_ui sent=true`. Confirm the queued child action stayed pending and its receipt count is zero. A click blocked before dispatch instead reports `sent=false`. For `ERROR outcome_unknown` the old continuation is gone. Check the application's actual state before proceeding.

## Test independent flows concurrently

Use Python 3.11 or later and run `python3 examples/parallel_orders.py`. The [async example](examples/parallel_orders.py) verifies an approval and a cancellation with different browser contexts. Assert each reply, then assert the two final receipts separately. The [parallel guide](PARALLEL.md) covers worker assignment, JSON lines, cancellation recovery and timeouts.

## Run the framework's own checks

From a source checkout with Cargo available, run

```sh
sh build.sh --locked
cargo test --locked
python3 -m unittest discover -s test -p '*.py' -v
python3 examples/test_orders.py -v
```

To check the Node client, browser guards and autonomous task graders from the checkout, use Node 22 or later with `CHROMIUM_PATH` set to the test shell.

```sh
npm ci --ignore-scripts
npm test
```

Set `QUE_TOKEN_BINARY` to the absolute path of a [tokenizer build](NATIVE.md#measure-observations) to include the independent encoding cross-check. With a local TypeScript compiler, run `tsc --strict --target es2022 --module nodenext --moduleResolution nodenext --noEmit test/client.types.mts` to verify the declarations.

For the optional widget test, set `QUE_JQUERY_UI` to a jQuery UI directory containing `jquery-ui.min.js`, `jquery-ui.min.css` and `external/jquery/jquery.js`. The test skips if that directory is unavailable. Firefox and WebKit checks require `TEST_PORTABLE=1`, Node.js, matching Playwright Core and browser installations. See [portable engines](ENGINES.md). For CI, count skips separately and fail unexpected pauses. The driver has a 15-second batch deadline. Give the host a longer timeout to report early exits and clean up the child.

[Command reference](NATIVE.md) · [Controls and waits](CONTROLS.md) · [Files and sessions](WORKFLOW.md) · [Agent instructions](instructions.txt)
