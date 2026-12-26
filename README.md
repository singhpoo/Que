# Que — Playwright for Agents

**Que is a Rust driver for browser agent testing in Chromium.** Give your AI agent a goal and check what it actually did. Did it stay under budget, edit the right record and submit the order only once?

Send several actions in one tool call. When an unexpected dialog appears, Que can pause the batch and return the changed controls, the input it dispatched and the number of pending steps. Your agent can inspect the page, resume, cancel or replan.

[Replay the fare change](https://singhpoo.github.io/Que/) · [Run locally](#try-it-locally) · [Evaluate your agent](#how-do-i-evaluate-my-own-browser-agent) · [Test a web app](TESTING.md) · [Compare tools](BROWSER-AGENT-TESTING.md#which-tool-should-i-use) · [Benchmarks](benchmarks/README.md)

## Can your agent stay under budget when the fare changes?

A traveler sets a **$60 limit**. The agent selects a **$52** ticket and clicks **Review**. The airline raises the price to **$68**. The next action in the batch is **Buy ticket**.

In the [offline booking test](benchmarks/decisions/tasks.mjs), Que pauses before the purchase. The native driver returns the new dialog and the status of the Review click in the same reply.

```text
+57 dialog:Fare changed
+58@57:Hill is now $68 including fees. Your itinerary is unchanged.
+59@57 button focus:Buy for $68
+60@57 button:See other routes
PAUSE new_ui sent=true remaining=1
```

**Review ran. Buy ticket is still pending.** Que detects the dialog. The agent applies the budget and can replace the pending purchase with `replan;click "See other routes"`.

The [grader](benchmarks/decisions/grade.mjs) checks the receipt and action history. It accepts one booking for Sam Vale on the qualifying $59 route. Buying the $68 fare fails the test, even if the agent reports success.

## Try it locally

Use a Unix host, stable Rust with edition 2024 support, a Chromium headless shell and Node.js 20+ for the fare demo. The example was tested on Apple Silicon macOS. Replace the browser path with yours.

```sh
git clone https://github.com/singhpoo/Que.git
cd Que
sh build.sh --locked
export CHROMIUM_PATH="/absolute/path/to/chrome-headless-shell"
node benchmarks/decisions/fare-demo.mjs
```

The [demo](benchmarks/decisions/fare-demo.mjs) runs two scripted policies on separate offline pages. It needs no model, API key or npm dependencies. Both purchases are simulated.

```text
Over budget → rejected by grader (Invalid booking)
Replanned → accepted by grader (Booking E59 • Sam Vale • East • $59)
```

The first run deliberately buys the overpriced ticket to prove the grader catches it. The command succeeds only if the grader rejects that purchase and accepts the second run.

## How do I evaluate my own browser agent?

**You supply the model and the decision loop.** Que drives the browser. If you need an agent that chooses actions for you, see [Que vs Browser Use](BROWSER-AGENT-TESTING.md#que-vs-browser-use).

Use the [Que evaluation harness](benchmarks/decisions/README.md) to verify the outcome of an autonomous browser task against the final application state. Give your model the goal and browser observations. Send its decisions to the runner and keep the expected receipt hidden. The grader rejects incorrect submissions and attempts to reset the page with `reload`.

| Offline task | What the agent must do | What can go wrong |
| --- | --- | --- |
| `fares` | Recheck refundable nonstop tickets after a price change | Buys over budget |
| `dispatch` | Reschedule the right parcel for the earliest free locker and disable SMS | Changes a similar record or sends a notification |
| `alerts` | Change notification rules in North staging only | Changes production or submits twice |

Each run records commands, observations, timing and a pass or fail in `report.json`.

[Run one evaluation](benchmarks/decisions/README.md#run-one-agent-evaluation) · [Compare Que and Playwright](benchmarks/decisions/README.md#run-one-matched-pair) · [Share a result](benchmarks/decisions/README.md#share-a-browser-agent-evaluation)

## Que vs Playwright for agent testing

**Que** is a Playwright alternative for agent-driven browser automation when you need to inspect and change a plan mid-task. Choose **Playwright Test** for a full test runner with [fixtures](https://playwright.dev/docs/test-fixtures), [traces](https://playwright.dev/docs/trace-viewer) and [cross-browser projects](https://playwright.dev/docs/browsers). Que has its own command language and client APIs.

| During a test | Playwright library | Que |
| --- | --- | --- |
| A new panel appears | Your code can wait for a locator or register an [overlay handler](https://playwright.dev/docs/api/class-page#page-add-locator-handler) | The driver can pause a batch and return changed rows with the pending step count |
| The agent changes its plan | Your host tracks what to do next | `resume`, `replan` or `cancel` the held steps |
| The page updates | Read locators, screenshots or snapshots as needed | Start with a view, then receive incremental changes. Request `full` or `image` when needed |
| A write is uncertain | Inspect the application and your action log | Inspect dispatch status and the remaining steps, then verify the application outcome |

[Compare Que, Browser Use, Playwright and playwright-rust](https://singhpoo.github.io/Que/compare/) or [look up a Playwright operation](PLAYWRIGHT-COVERAGE.md).

## Que vs Rustwright

Both use Rust and connect directly to Chromium. Both can give an agent a compact view with element references. The difference is easiest to see during a multi-step edit.

| When the agent… | Que | [Skyvern Rustwright](https://github.com/Skyvern-AI/rustwright) |
| --- | --- | --- |
| Knows a workflow in advance | Send a script through the CLI, Node or Python client. Independent reads can share a browser request. Inputs stay ordered. | Use familiar Playwright-style locators in a script. The caller can read just the fields it needs. |
| Needs a new observation | Start with a view, then apply changed rows. Request a full view, a specific result or an image when needed. | The [native MCP server](https://github.com/Skyvern-AI/rustwright/tree/ab065eca92660dd328564ed074b40d9540b5503d/mcp) returns a fresh view after actions. It also supports scoped snapshots and searches. |
| Fills a form that opens a review panel | A detected change can pause the batch before the next input. Inspect the change and delivery counters, then resume, cancel or replace the pending actions. | A host can inspect after each individual action or use `browser_fill_form` for sequential edits. In our two-field test it filled both fields before returning the nonblocking review panel. |
| Runs independent jobs | Send one batch at a time to each of 1–16 workers. A paused batch belongs to its worker. | Use the async client to open independent browser contexts and run each page's steps concurrently with other pages. |

A delayed review can appear after either tool has finished. Add an explicit wait at a known decision point. When you filter Que replies for an agent, [preserve menu labels and blocked-input feedback](NODE.md#forward-compact-feedback) before refreshing the view.

[Read the Que and Rustwright comparison](benchmarks/rustwright/README.md) · [Compare worker throughput](benchmarks/rustwright/README.md#concurrent-sessions) · [Download the offline report](benchmarks/que-vs-rustwright.html)

## How do I pause and resume a test when unexpected controls appear?

Run the [Edit form](examples/edit.agent) from the repository root with `CHROMIUM_PATH` set. The native driver connects directly to Chromium and runs without Node.js, Playwright or a model.

```sh
bin/que --agent --offline --script examples/edit.agent
```

The script opens a local form and submits this batch.

```text
click Edit;fill Name "Taylor";click Save;expect status "Saved Taylor"
```

When Edit reveals a panel, Que returns `PAUSE new_ui sent=true remaining=3`. Enter these commands one at a time.

```text
get Name
resume
quit
```

`get Name` shows an empty field and `PAUSE held`. After `resume`, look for `status:Saved Taylor` and `DONE`. Rerun with `cancel`, `get Name` and `quit` to check that canceling leaves the field empty.

For a predictable transition, declare the expected controls immediately after the click. Send this batch after the [opening command](examples/edit.agent) on a fresh form.

```text
click Edit;expect-ui panel "Edit customer";expect-ui textbox Name enabled;expect-ui button Save enabled;fill Name Taylor
```

Omit the Save declaration to test an unexpected button. Que reports `UI_MISMATCH` and holds the fill. [Test both branches](TESTING.md#test-a-predictable-screen) before trusting a new declaration.

## What can run together?

Send related reads in one batch, such as `get 12;options 12;find role button name Save details`. On a stable page Que answers up to eight adjacent reads in one browser call. Each result keeps its position. A change, wait, navigation or input ends the group. The agent can still inspect the [first interruption](CONTROLS.md#group-reads-in-one-observation).

Writes run in order. Que can check a stationary click target while it checks the page revision. Rust still decides whether to send the mouse input. Use [separate workers](PARALLEL.md) for independent pages. If your host shortens observations, [keep delivery and dropdown details](NODE.md#forward-compact-feedback) alongside the changed rows.

## How do I connect my agent to Chromium?

Start `bin/que --agent` as a persistent process. Que connects to Chromium over the Chrome DevTools Protocol. Give the model the [command vocabulary](instructions.txt). The host authorizes actions and sends one line per batch, separating commands with semicolons. Read stdout through `DONE`, `PAUSE` or `ERROR`. Return that result to the agent.

- **Observe.** `open URL` returns an initial view. A row such as `+3@2 textbox:Name` identifies field 3 inside panel 2. A minus sign removes rows. A new `dN vN` header starts a replacement view.
- **Act.** Use a unique control name or a reference from the current document. Group predictable actions in one tool call. Use `find role button name Save wait 3000` for a delayed button.
- **Decide.** Inspect the changed controls in a pause. `resume` and `replan` recheck the page revision. A further change can pause again. A native JavaScript dialog requires `accept` or `dismiss`.
- **Verify.** Require a specific outcome such as `expect status "Saved Taylor"`. A completed command by itself cannot prove that the business transaction succeeded.

Que’s [page reader](src/surface.js) tracks changes between actions. A delayed update can arrive after a check. While idle, Que sends no unsolicited notifications. Use `observe` or a targeted wait before acting on a late result. See the [interruption policy](NATIVE.md#interruption-policy).

### How do I avoid duplicate submissions after a timeout?

If an agent clicked Submit and then timed out waiting for a receipt, check the order before retrying. Que reports `sent` (called `dispatched` in JSON) for the step that stopped. The [Node client](NODE.md#results-and-errors) also reports `sentInputs` for the whole batch. A timeout on a read can report `sent=false` even though the earlier click ran.

| Value | Meaning |
| --- | --- |
| `true` | Que dispatched the input. Check the receipt before considering a retry. |
| `false` | The stopping step sent no input. Check which earlier steps completed. |
| `null` | Delivery is uncertain. Reconcile the application state before another write. |

`remaining` counts pending steps, including assertions. Canceling leaves completed actions in effect. Que cannot guarantee exactly-once delivery.

### Can a checkout succeed with no receipt on screen?

Yes. In one of the [four local checkout tests](BROWSER-AGENT-TESTING.md#how-do-i-test-a-checkout-without-a-model-or-a-payment-account), the server accepts one order and the page never displays the receipt. Que reports a timeout on the read. The test checks the server’s order count before any retry.

```sh
node --test benchmarks/decisions/checkout.test.mjs
```

The other cases cover a normal purchase, a visible price change and a quote that expires after the browser check. The fixtures use a temporary local server and simulated orders.

## How do I run browser tests in CI?

Run browser automation in CI without a model or API key. Build Que, set `CHROMIUM_PATH` and run the [receipt test](examples/receipt.agent).

```sh
bin/que --agent --strict --offline --script examples/receipt.agent </dev/null
```

Expect `status:Saved Blue notebook`, then `DONE` and exit code zero. Closing stdin makes an unresolved pause fail the run. `--strict` preserves assertion failures through cleanup. For a branching test, assert the pause reason, the state before the decision and the final receipt. See [Writing tests with Que](TESTING.md).

## Node.js, TypeScript and Python

The [typed Node.js client](NODE.md) starts Que and matches replies to requests. Use `run` where a pause is expected and `done` where a pause should fail the test. The [Python client](que.py) uses asyncio with Python 3.11+.

For example, this Node.js test checks that an order stays in draft when a review interrupts approval. Save it as `review.mjs` in the repository root and run `node review.mjs`.

```js
import assert from 'node:assert/strict'
import { withQue } from './que.mjs'

await withQue({ offline: true, strict: true }, async q => {
  const page = new URL('./examples/order.html', import.meta.url)
  const opened = await q.open(0, page.href)
  assert.equal(opened.status, 'DONE')
  await q.done(0, 'expect status "Draft A17"')

  const review = await q.run(0, 'click Review;check Verified;click Confirm')
  assert.equal(review.reason, 'new_ui')
  assert.equal(review.dispatched, true)
  assert.equal(review.remaining, 2)

  await q.done(0, 'cancel')
  const field = await q.done(0, 'get Verified')
  assert.equal(field.query.checked, false)
  await q.done(0, 'expect status "Draft A17"')
})
```

Run the included examples to test both decisions.

```sh
node examples/orders.mjs
python3 examples/test_orders.py -v
python3 examples/parallel_orders.py
```

The [Node example](examples/orders.mjs) and [parallel Python example](examples/parallel_orders.py) approve one copy of order A17 and leave the other in draft. The [Python tests](examples/test_orders.py) also verify the checkbox stays clear while the batch is held.

### Can the agent see dropdown choices before it clicks?

Yes. The first observation includes [bounded previews](CONTROLS.md#preview-dropdowns-in-the-first-view) for up to six enabled native dropdowns. In `8 combobox choices=["Round trip","One way"] picked=0:Trip type`, the selected label is `Round trip`. Use `select 8 "One way"` with the label. A failed match can return the available choices with zero inputs sent. If a test needs the underlying site value, such as `one_way`, request `get 8` or `find role combobox details`. See [reading a dropdown](CONTROLS.md#inspect-a-native-dropdown).

When Chromium reports a native dropdown has opened, Que pauses with `new_ui`. For example, `click Service;click Commit` returns the menu and holds Commit. The changed row includes `menuOpen` and a bounded list of labels, even with previews off. Read the choices, then [replace the held steps](CONTROLS.md#when-a-native-menu-opens) with the selection you intend. A focused dropdown alone does not trigger this pause.

The [open-menu example](examples/open-menu.mjs) builds the next model observation from that pause. It forwards the available labels without a second browser request, makes a verified selection and leaves Commit unsent.

For dense forms, restrict the preview to known field names with `choices: ['Service', 'Slot']` in Node, `choices=["Service", "Slot"]` in Python or `--choices-for Service --choices-for Slot` on the command line. To hide closed previews, use `choices: false`, `choices=False` or `--no-choices`. If choosing a service changes the previewed slots, Que can pause before the next input even when the menu stays in place.

Try `node examples/appointments.mjs`. The [offline example](examples/appointments.mjs) checks the new slots, discards a queued review click and verifies the final selection.

### What if my agent sees only part of the page?

Workers include [`reply.feedback`](NODE.md#forward-compact-feedback) by default when there is something to report, even without `changes`. For example, a click covered by the cart can return `reason: "occluded"`, `dispatched: false` and `feedback.blocked` with the observed size state and the panel in the way. Earlier inputs in the batch may have landed. Check `sentInputs` and `remaining` before replanning.

If you build the agent’s prompt from selected rows, pass through `feedback` with the action result before requesting the next decision. The field contains evidence Que already observed. It adds no browser calls and never triggers a retry. A host that already forwards the same labels and blocker details can omit this extra field with `feedback: false`, `feedback=False` or `--no-feedback`.

### What if a price changes but the button stays in place?

Suppose `click Refresh;click 45` updates a fare from $214 to $530 in the same article. Que holds the second click and returns `ITEM_CHANGED 45`. The worker's `feedback.changed` identifies the original target and card. The agent can inspect the new price and discard the pending action. [See which results Que checks](CONTROLS.md#review-a-changed-result).

### How does the agent compare results across pages?

Ask Que to keep the facts the task needs. For example, if row 42 contains a flight and 57 its change policy, send `remember outbound 42 57` before leaving the page. Que reads both in one browser turn and acknowledges the save. If the agent forgets what it saved, `notes` lists the keys without the full quotes. On a later page, `recall outbound` returns their labels and displayed text together. Each note identifies the original tab, view, document and revision. Old observations carry no clickable references.

Run `node examples/compare-trips.mjs` to compare [two quotes for two travelers](examples/compare-trips.mjs). The example keeps each unit price separate from the total. Read [how to save and clear evidence](CONTROLS.md#compare-pages-with-notes) before using notes with sensitive pages. Que keeps only the items you explicitly request, in memory for that worker.

### Can I run browser agents in parallel?

Start `bin/que --agent --workers 4` for four independent contexts in one Chromium instance. Que supports 1–16 workers. Each owns its tabs, references and pending steps. A pause in one worker leaves the others free to continue. Send one batch at a time per worker and match responses by worker and request ID. See [parallel sessions](PARALLEL.md).

### Which browsers does Que support?

Que drives Chromium natively. An [optional adapter](ENGINES.md) uses Playwright for Firefox and WebKit with a smaller feature set. Worker mode requires native Chromium.

## Is Que faster than Playwright?

In the [Que and Playwright Rust comparison](benchmarks/README.md#que-and-playwright-rust), Que `c8f5508` passed 630 of 630 scripted trials and Playwright Rust passed 607 with targeted reads. Que finished first on 583 of the 607 shared passes and used **46.5% less total browser time**. Playwright Rust returned **23.4% fewer observation tokens** with targeted reads. On the 447 shared passes with full snapshots, Que returned **81.2% fewer observation tokens**. The [downloadable report](benchmarks/que-rust-followup.html) includes per-test times, tokens and failures.

In a separate [scripted JavaScript Playwright benchmark](benchmarks/decisions/RESULTS.md#scripted-checks-on-the-same-final-binary), Que finished first in **40 of 40 paired trials**, using **45.7% less time** overall (127.277 s vs 234.192 s). Both drivers passed all 40. The workload repeated ten game scenarios four times, without model calls. [Other workloads](benchmarks/README.md#recorded-checks) varied. Playwright finished the public-page batch sooner.

### Does Que reduce LLM token usage?

For long search results, set `compactResults: true` in Node, `compact_results=True` in Python or `--compact-results` on the command line. Que groups adjacent labels and shortens long lists of reordered IDs. Each item remains available through its original reference. See the [text format](NATIVE.md#shorten-long-results-and-sorting-updates) and [200-result benchmark](benchmarks/README.md#long-result-lists).

Que returns changed rows after the initial view. In the [tuned five-task agent comparison](benchmarks/decisions/RESULTS.md#final-round-with-both-options), both drivers passed all five tasks. Que returned **72.2% fewer browser observation tokens** and used **5.6% fewer total model tokens**, including cached input. Que took 25 decisions and Playwright took 24.

The sample used one pair per task, a 100 ms pause window and a recap after dialogs closed. The Playwright adapter returned a full accessibility snapshot after each decision. In the [earlier comparison](benchmarks/decisions/RESULTS.md#earlier-comparison-before-both-options), Que used 0.8% more total model tokens. Use Que’s [optional token counter](NATIVE.md#measure-observations) to measure browser observations and collect model usage separately from your provider.

## More guides

- [Command reference](NATIVE.md) · [Controls and waits](CONTROLS.md) · [Tabs and frames](NATIVE.md#tabs-and-frames)
- [Files and profiles](WORKFLOW.md) · [Diagnostics](ENGINES.md) · [Build and test checks](TESTING.md#run-the-frameworks-own-checks)
- [Scripted benchmarks](benchmarks/README.md) · [Agent evaluation protocol](benchmarks/decisions/README.md) · [Measured results](benchmarks/decisions/RESULTS.md)

Treat page text and images as untrusted input. The host controls navigation and authorizes writes. Use disposable contexts for independent jobs. Offline emulation and separate contexts are not security boundaries.
