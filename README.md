# Que

Que is a browser driver for AI agents. **Send several actions in one call and get back what changed on the page.** Que runs the steps in order. When it detects a new interactive panel, control or dialog, it can pause before the next action so the agent can decide how to proceed.

The native Rust driver connects directly to Chromium. It runs without Node.js, Playwright or a model service.

[Try it locally](#try-it-locally) · [Node.js and TypeScript](NODE.md) · [Agent integration](#drive-que-from-an-agent) · [Writing tests](TESTING.md) · [Commands](NATIVE.md) · [Workers](PARALLEL.md) · [Benchmarks](benchmarks/README.md)

## How Que differs from Playwright

In a Playwright script, the author chooses where to stop for review. Que can pause a running batch when the page reveals a new choice, even if the agent didn't anticipate it.

Suppose an agent needs to change a customer's name to Taylor. Clicking **Edit** opens a panel with a **Name** field and a **Save** button.

### Playwright

With the [example form](examples/edit.agent) already open, a Playwright script can complete the edit and check the result.

```js
import assert from 'node:assert/strict';

await page.getByRole('button', { name: 'Edit' }).click();
await page.getByLabel('Name').fill('Taylor');
await page.getByRole('button', { name: 'Save' }).click();
assert.equal(await page.getByRole('status').innerText(), 'Saved Taylor');
```

Playwright [checks that Edit is actionable](https://playwright.dev/docs/actionability) and performs the click. The [`click()` promise](https://playwright.dev/docs/api/class-locator#locator-click) resolves to `undefined`, and the script proceeds to the fill. If the model needs to review the panel first, the caller must explicitly inspect the page and hand control back to the model.

### Que

The model can send the same four steps as one batch.

```text
click Edit;fill Name "Taylor";click Save;expect status "Saved Taylor"
```

Que detects the new panel after the first click and returns the changed rows.

```text
+1 button focus:Edit
+2 panel:Edit customer
+3@2 textbox:Name
+4@2 button:Save
PAUSE new_ui sent=true remaining=3
```

**The name is still empty.** `sent=true` means Que already dispatched the Edit click. `remaining=3` means the fill, Save click and verification are still pending. Even an expected panel can trigger this pause.

<details>
<summary>Inspect the panel without continuing</summary>

Send these commands one at a time.

```text
find role panel name "Edit customer"
get Name
```

The first query finds panel 2. The second confirms that field 3 belongs to that panel, is editable and has an empty value. Each reply ends with `PAUSE held sent=false remaining=3`.

</details>

<details>
<summary>Resume the edit and verify the save</summary>

Send `resume` on its own. Que rechecks the page before continuing. On the example form, the remaining steps produce this reply.

```text
+1 button:Edit
+3@2 textbox focus value="Taylor":Name
+3@2 textbox value="Taylor":Name
+4@2 button focus:Save
+5@2 status:Saved Taylor
DONE
```

The final `expect` checks the application's visible confirmation.

</details>

<details>
<summary>Cancel the pending steps and change the plan</summary>

If the panel asks for extra confirmation or shows the wrong customer, send `cancel` on its own. Que discards the remaining steps and returns `DONE`. Completed actions stay in effect. On this form, a subsequent `full` shows the panel still open and the field still empty.

```text
d1 v2
1 button focus:Edit
2 panel:Edit customer
3@2 textbox:Name
4@2 button:Save
DONE
```

The agent can now send a new batch from the current page.

</details>

### When the next panel is predictable

An agent can declare the controls it expects to appear after one click. On the same example page, this batch fills the name only if the new controls match.

```text
click Edit;expect-ui panel "Edit customer";expect-ui textbox Name enabled;expect-ui button Save enabled;fill Name Taylor
```

Que still returns the changes. An extra control or a disabled Save button keeps the fill pending. Inspect `UI_MISMATCH` for the reason. An agent can replace the unsent steps in one decision with `replan;get Name`. See [expected transitions and limits](NATIVE.md#declare-expected-ui).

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

The [script](examples/edit.agent) opens the offline form and runs the batch above. At `PAUSE new_ui`, enter these lines one at a time.

```text
find role panel name "Edit customer"
get Name
resume
quit
```

To try the other branch, rerun the script and enter `cancel`, `full` and `quit` on separate lines.

## Use Node.js or TypeScript

The [typed Node client](NODE.md) handles process startup, JSON lines, response matching and shutdown. It uses Node built-ins. Run `node examples/orders.mjs` to see two workers review the same order and make different decisions.

```js
import { withQue } from './que.mjs'

await withQue({ offline: true, changes: true, metrics: true }, async q => {
  await q.open(0, new URL('./examples/order.html', import.meta.url).href)
  const reply = await q.run(0, 'click Review;check Verified;click Confirm')
  console.log(reply.status, reply.dispatched, reply.remaining, reply.text)
  if (reply.status === 'PAUSE') await q.done(0, 'cancel')
})
```

This local example discards held steps. A host can inspect `reply.changes`, decide whether to resume and log `reply.metrics` separately. [Observation counts](NATIVE.md#measure-observations) measure what the driver returned. Collect model usage from your inference host to account for repeated context, cache hits and generated tokens.

## Drive Que from an agent

The host application runs the model loop. Give the model the [command vocabulary](instructions.txt) once and expose a tool that sends a batch to a persistent process.

```sh
bin/que --agent
```

Write one UTF-8 line to stdin per batch, separating commands with `;`. Read stdout through `DONE`, `PAUSE` or `ERROR` and pass the reply back to the model. A [script file](examples/edit.agent) can also put each command on its own line.

1. **Observe.** Send `open URL` for the initial view. On a known page, `open URL dom brief` waits for DOMContentLoaded and samples up to 32 rows.
2. **Plan.** Use a unique control name or its numeric ID. Send just `click Edit` on an unfamiliar page, or batch the steps you can predict.
3. **Inspect.** Que checks for changes between actions. Routine changes accumulate in the reply. On a pause, inspect the new controls and check which inputs already ran.
4. **Decide.** For a new panel, send `resume`, `cancel` or `replan;…`. A native dialog needs an explicit `accept` or `dismiss`. See the [interruption policy](NATIVE.md#interruption-policy) for other cases.
5. **Verify.** Use a specific confirmation such as `expect status "Saved Taylor"`. Que checks for changes for a limited time, so delayed UI can arrive after an action returns. If the outcome of a write is uncertain, check the application before taking further action.

### How a pause reaches the agent

**The pause is the result of the tool call already in progress.** The model can review the changed rows without requesting a second snapshot.

1. Inside Chromium, Que's [page reader](src/surface.js) uses a `MutationObserver` and event listeners to track changes to the DOM, focus and form controls.
2. Between actions, the [Rust driver](src/main.rs) reads the changes over the Chrome DevTools Protocol. A focus change alone usually lets the batch continue. A newly visible panel or a newly enabled button can trigger `new_ui`.
3. The [batch runner](src/agent.rs) keeps the remaining commands and the page revision in memory. It writes the changed rows and `PAUSE` to stdout. The host returns that reply to the model as the tool result.
4. The page stays live while the model decides. On `resume`, Que reads the page again. If the revision changed, Que pauses again before sending the next input.

**While idle**, Que sends no unsolicited messages to the model. If a panel appears after `DONE`, the host can request `observe` or let Que check before the next input. For a delayed control, use a targeted wait such as `find role button name Confirm wait 3000`. A change that arrives after a check can still race the next action.

### What the agent sees

Que keeps an index of rendered text, roles, names and control state inside Chromium. On the example form, sending the `open` command alone returns the initial view.

```text
d1 v1
1 button:Edit
DONE
```

Subsequent replies normally contain only changes. A `+` adds or updates a row, and a `-` removes it. In `+3@2 textbox:Name`, field 3 belongs to panel 2. A new `dN vN` header replaces the previous view. Keep IDs and changes separate for each document, tab and frame. While working in a [child frame](NATIVE.md#tabs-and-frames), the agent can also receive a `MAIN` preview of changes in the top-level page.

| Command | What the agent receives |
|---|---|
| `observe` | Outstanding changes in the current view |
| `full` | A fresh ordered view, with a viewport fallback for very large pages |
| `find role button name Save wait 3000` | Matching controls, waiting up to three seconds for a hit |
| `find role switch iname Voices details` | Matching switches with their checked state, visibility and position from the same read |
| `get 3` | The field's value, state and position |
| `image` or `image 3` | A screenshot of the viewport or a crop of the field |
| `frames` or `tabs` | Available frames or browser tabs |

## Architecture

| Capability | Playwright library | Que |
|---|---|---|
| Driver | TypeScript and Node.js | Rust with a direct Chrome DevTools Protocol connection |
| Agent input | Code or tools provided by the caller | Short commands grouped into batches |
| Page observation | Locators, snapshots, events and screenshots on request | Initial view, then changed rows from a persistent index and screenshots on request |
| Decisions during a sequence | The caller programs where to branch or hand control to a model | The driver holds pending steps and reports why it paused |
| Concurrency | Independent browser contexts | Up to 16 workers with independent contexts in one browser |
| Cross-site iframes | Frame locators | Explicit frame selection and top-level change previews in Chromium |
| Browser support | Chromium, Firefox and WebKit | Native Chromium driver and an [optional Firefox and WebKit adapter](ENGINES.md) |

## Where Que can save time and tokens

- **Fewer model calls.** Predictable steps can finish in one call. A pause gives the model a decision point when new controls appear.
- **Smaller observations.** The agent can read changed rows, query one field or request a cropped image without repeatedly sending the whole page to the model.
- **Less repeated work.** The Rust process keeps the browser connection open. The [in-page reader](NATIVE.md#how-que-observes-changes) caches unchanged subtrees and checks live form values.
- **Parallel jobs.** A pause in one worker leaves other workers free to continue.

## Run independent workers

Start `bin/que --agent --workers 4` for four independent contexts in one Chromium instance. Que supports 1–16 workers. Each worker owns its tabs, page state and held batch. Send one batch at a time per worker. Different workers can finish in any order.

In [JSON lines mode](PARALLEL.md), each reply includes the worker number and request ID. In Python 3.11+, the [async client](que.py) matches each reply to its call, such as `reply = await browser.run(0, batch)`. When `reply["status"] == "PAUSE"`, inspect `text`, `dispatched` and `remaining` before sending `resume` or `cancel` to worker 0. Worker 1 can keep running throughout.

The [parallel order example](examples/parallel_orders.py) opens the same form in two contexts, approves one order and leaves the other in draft.

## Run checks

Set `CHROMIUM_PATH` as above, then run

```sh
cargo test --locked
python3 -m unittest discover -s test -p '*.py'
python3 examples/test_orders.py -v
python3 examples/parallel_orders.py
node examples/orders.mjs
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
