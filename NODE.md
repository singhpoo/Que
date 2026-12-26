# Que for Node.js and TypeScript

The [ES module](que.mjs) starts one native Que process and matches responses to promises. The [TypeScript declarations](que.d.mts) ship with it. The client uses only Node built-ins. It works with the native Chromium backend on supported Unix hosts.

## Run a local example

Use Node 20 or later. Build once with `sh build.sh --locked` or unpack a matching native archive. Point `CHROMIUM_PATH` at your Chromium headless shell. From this directory run

```sh
node examples/orders.mjs
```

[The example](examples/orders.mjs) reviews the same order in two independent workers. It verifies the order number in the newly opened panel, approves one copy and leaves the other in draft. No account or external service is involved.

For a separate project on the same platform, run `npm pack` in a built Que checkout, then install the resulting local tarball in your project. It includes the current `bin/que`. Rebuild for a different CPU or OS. The package is private. No registry login or publication is needed.

## Read a control in one call

Save this as `demo.mjs` alongside `que.mjs`. If you installed the local package, use `import { withQue } from 'que'` instead.

```js
import assert from 'node:assert/strict'
import { withQue } from './que.mjs'

const html = '<button role="switch" aria-checked="true"><span>Voices</span></button>'
await withQue({ offline: true, metrics: true }, async q => {
  const first = await q.open(0, 'data:text/html,' + encodeURIComponent(html))
  assert.equal(first.status, 'DONE')
  const r = await q.find(0, { role: 'switch', iname: 'voices', details: true, wait: 800 })
  assert.equal(r.status, 'DONE')
  assert.equal(r.query.count, 1)
  assert.equal(r.query.hits[0].checked, true)
  console.log(r.metrics.observationBytes, 'bytes')
})
```

The first argument is a zero-based worker. Use `workers: 1` through `workers: 16`. Each worker starts an isolated context on its first call. Different workers can run concurrently with `Promise.all`. Await each reply before sending another command to that worker. A second overlapping call fails locally. Use `await q.done(worker, 'reset')` between unrelated tasks after resolving any pause.

## Discover a native dropdown choice

For a native dropdown, `row.value` now shows the visible label. If your code needs the site’s underlying value, use `q.find(worker, { role: 'combobox', name: 'Service', details: true })`. The control in `reply.query.hits` exposes the DOM `value` and the displayed `selectedLabel`. Check `valueClipped` before using the label.

When a selection pauses on a missing or ambiguous option, check `reply.query?.options` for a short list of labels. Continue with `q.options` if `reply.query.next` is a number. Cancel the unsent selection before sending a correction. Que never retries by guessing a label.

Que previews the first six eligible native menus by default. Use `choices: ['Service', 'Slot']` to restrict closed previews to exact field names or `choices: false` to disable them. `reply.feedback?.menus` is available without `changes: true`. Enable `changes` for ordered patches and the full `row.choices` records.

With `changes: true`, apply the reply to your `QueView` even if it paused. An [open native menu](CONTROLS.md#when-a-native-menu-opens) has `row.menuOpen === true` and a bounded `row.choices` list regardless of the preview setting. After checking the label and any additional pages, use `q.replan(0, 'select Service "Consultation"')` to discard a pending action and make that choice.

Run `node examples/open-menu.mjs` to see the [model-facing observation](examples/open-menu.mjs). A prompt that forwards only `new_ui` and the selected value loses the other choices. Preserve the menu ID, labels, disabled and clipped flags, and any `nextChoice` offset. Keep the delivery counts with the pause. The example disables closed previews, uses an exact request for its next decision, checks the updated value and confirms the original Commit never ran.

In the [offline appointment example](examples/appointments.mjs), `view.rows` exposes `row.choices` as read-only option records. The next enabled label can appear in a `new_ui` change on an existing reference. If `row.nextChoice !== undefined`, use `q.options(worker, row.id, { from: row.nextChoice })` to continue. See [preview limits and text output](CONTROLS.md#preview-dropdowns-in-the-first-view).

Run `node examples/flight-form.mjs` to see how an agent can recover when its first proposal fails. The [flight form](examples/flight-form.mjs) intentionally submits an internal value to exercise a rejected selection. When a selection pauses, forward `reply.query` along with the reason and the changed rows. The example checks the control ID, available labels, completeness and delivery status before dropping the old batch. It uses an exact requested label and an ISO date, then verifies both fields before previewing the result.

Read the labels before choosing one. The query leaves focus and selection alone. For a native single-select named Service, the following helper checks for exactly one available match.

```js
async function chooseService(q, worker, label) {
  const menu = await q.options(worker, 'Service', { contains: label })
  if (menu.status !== 'DONE' || !menu.query) return menu
  const { id, next, options } = menu.query
  const matches = options.filter(o => !o.disabled && !o.clipped && o.label === label)
  if (next !== null || matches.length !== 1) throw Error('Review available services')
  if (matches[0].selected) return menu
  return q.select(worker, id, matches[0].label)
}
```

Use `q.options(worker, id, { contains: label, from: next })` to continue a long list. Each reply includes at most 20 choices. See the [native controls guide](CONTROLS.md#inspect-a-native-dropdown) for visibility rules and the option fields.

If `reply.unconfirmedRef` is present, review that field even when `reply.reason` is `'new_ui'`. For example, a date change may have replaced the service selected earlier in the same batch. `reply.dispatched` describes the current step, while `reply.sentInputs` includes earlier edits. Use `q.options` for a dropdown or `q.run(worker, 'get ' + reply.unconfirmedRef)` for a field. Inspect the result and `await q.done(worker, 'cancel')` before sending a new plan. [When Que rechecks an edit](CONTROLS.md#review-a-changed-field)

## Measure the page and review interruptions

```js
async function checkLayout(q, worker) {
  const before = await q.viewport(worker)
  if (before.status === 'PAUSE' || !before.query) return before
  const next = await q.resize(worker, 390, 844)
  if (next.status === 'PAUSE') return next
  return q.find(worker, { role: 'button', name: 'Menu', details: true })
}
```

`resize` can reveal controls through CSS alone. Handle `PAUSE new_ui` before planning the next action. If a later click pauses on `occluded`, `reply.blocker` may identify the current layer. Its `target` is the attempted reference. Its `id` and `controls` describe what is in the way. Review those labels as page data. See [responsive layouts and blocked inputs](CONTROLS.md#measure-a-responsive-layout).

## Decide what happens next

`run(worker, batch)` resolves on `DONE` or `PAUSE`. With `changes: true`, the host gets ordered patches as well as compact model-facing text. For a review step on the [example order](examples/order.html), use

```js
const reply = await q.run(0, 'click Review;check Verified;click Confirm;expect status "Approved A17"')
if (reply.status === 'PAUSE') {
  console.log(reply.reason, reply.at, reply.dispatched, reply.remaining)
  console.log(reply.text)
}
```

Inspect the reply before choosing **one** path. These examples assume Review already opened the expected panel.

| Decision | Call |
| --- | --- |
| Finish the original plan after verifying the order | `await q.run(0, 'resume')` |
| Drop the unsent steps and check the draft in one request | `await q.replan(0, 'expect status "Draft A17"')` |
| Discard pending steps without further action | `await q.done(0, 'cancel')` |

A sent input stays sent. `dispatched` describes the stopping step. A read can return `PAUSE held` with a valid `query` while an earlier batch is pending. A pause with zero remaining steps still needs acknowledgment. `resume` and `replan` recheck the revision. A further change can pause again before any input. Respond to a native dialog separately. Never replay an input whose outcome is uncertain. See [interruption policy](NATIVE.md#interruption-policy).

If a selected child vanishes after a complete click, look for `reason === 'navigation'` and `refresh === 'frame'` in its selected change. `dispatched: true` means Chromium acknowledged the input. Check the receipt before doing anything that could repeat it. Cancel the remaining queue, then issue `frame main` and `frames` separately. A subsequent `cancel_required` refers to the refused continuation only. Its `dispatched: false` says nothing about the original click. See [frame recovery](NATIVE.md#tabs-and-frames).

When a page's own Back button navigates to the worker's internal blank page, `reply.startupBlank === true` identifies the exact history entry. A `navigation` pause keeps any remaining steps on hold. Inspect `full` before `url`, discard the held plan, and check scope before choosing another destination. See [page-driven navigation](WORKFLOW.md#when-an-app-returns-to-the-startup-page).

### Collect late text in the same pause

For a screen that paints controls first and a status shortly afterwards, try `new Que({ pauseWindowMs: 100 })`. When an action opens unexpected UI **with steps left**, Que can include the next change in that pause. Both patches stay in order with `changes: true`. The agent must still review the pause and decide what to do. A later change can stop a resume or replacement plan again.

The default is zero. The maximum is 250 ms. A quiet page can cost the full window. Ordinary clicks, completed batches and failed screen declarations do not incur this wait. See the [interruption policy](NATIVE.md#interruption-policy).

## Ask for a result with the action

Check the worker's current view first. If button 85 starts a search in panel 81, ask for a radio that matches **after** the click. Use references from the active document.

```js
const result = await q.click(0, 85, {
  fresh: { within: 81, role: 'radio', timeoutMs: 800 },
})
console.log(result.status, result.reason, result.query?.hits)
console.log(result.sentInputs, result.at?.step, result.remaining)
```

The match can arrive with `PAUSE new_ui`. Give the agent the changes and the query together. Let it review the new controls before the next input. An old match moved into the panel is excluded. See [fresh waits](CONTROLS.md#wait-for-a-result-of-one-click) for scoping and limits.

For pages with slow decorative assets, opt into an earlier read when the application exposes a reliable readiness signal. Here the application enables the named button only after installing its handlers.

```js
const screen = await q.open(0, url, {
  waitUntil: 'dom',
  ready: { role: 'button', name: 'Check times', timeoutMs: 2000 },
})
if (screen.status === 'DONE' && screen.query?.count === 1) {
  console.log(screen.query.hits[0].id)
}
```

`open` waits for load by default. The early path requires an exact role and name. It waits for a visible enabled match, which cannot prove hydration on sites that enable controls too soon. Review interruptions as usual.

### Check a public receipt

When a trusted caller already knows the exact success message for a particular operation, use `changes: true` and request that status in a single authorized click.

```js
const expected = 'Saved record 7421'
const sent = await q.click(0, 'Save', {
  fresh: { role: 'status', name: expected, timeoutMs: 1500 },
})
const { verified, check } = await q.verifyReceipt(sent, expected)
if (!verified) console.log(check?.text ?? sent.text)
```

The check is read-only. It requires one confirmed click, no pending actions, a fresh unique main-document status and a second full read on the same worker, document and revision. Conflicting statuses, alerts or dialogs disqualify the receipt. Pass the original reply before any other call on that worker. A verification read consumes the candidate. A match confirms visible UI only. Check the backing service separately if the task requires durable storage. The host decides when to finish.

## Declare a predictable transition

Use an explicit list of changed controls when a click opens a known screen. Include new panels and all interactive controls. This example applies to `examples/order.html`.

```js
const reply = await q.click(0, 'Review', {
  expect: [
    { role: 'panel', name: 'Order review' },
    { role: 'checkbox', name: 'Verified', checked: false },
    { role: 'button', name: 'Confirm', enabled: true },
  ],
  wait: 800,
})
```

Que returns the changed rows even on a match. An extra control, missing item, wrong state or unexpected dialog still pauses. Inspect `reply.mismatch` when present. To run a tail in the same trip, use `q.run` with [`expect-ui` declarations](NATIVE.md#declare-expected-ui). The optional wait ends on the first interactive change.

Store a known screen definition in the host. For instance, define the array once as `orderReview` and call `q.click(0, id, { expect: orderReview, wait: 800 })` only when the observed target corresponds to the expected order. The model can select a reference without repeating the definition. Keep unknown transitions subject to normal review. Check the order number and price separately before approving a write.

## Compare observations across pages

The native worker can retain a small group of explicitly selected facts. Run `node examples/compare-trips.mjs` for a [complete offline example](examples/compare-trips.mjs).

```js
const saved = await q.remember(0, 'outbound', flight.id, policy.id)
if (saved.status !== 'DONE' || saved.query?.saved !== 'outbound') return saved
await q.done(0, 'back')
const earlier = await q.recall(0, 'outbound')
if (earlier.status !== 'DONE' || earlier.query?.missing) return earlier
const [quote, terms] = earlier.query.notes[0].items
console.log(quote.name, quote.text, terms.text)
await q.forget(0, 'outbound')
```

If a key has dropped out of the conversation, `const index = await q.notes(0)` gives you `index.query.keys` in insertion order and `index.query.bytes` for the stored JSON. After checking the reply status, request just the notes you need. Skip the index call when you know the keys.

Check the source and amount on the page. A note keeps text, without live control IDs. `q.recall(0)` reads every note and `q.forgetAll(0)` discards them. Use `reset` between independent jobs. The [limits and privacy rules](CONTROLS.md#compare-pages-with-notes) apply even when `changes` is off.

## Keep references when a panel closes

When a dialog closes, the only visible change may be a list of removed IDs. A host can remind the model which controls remain without requesting another full snapshot. Use one `QueView` per worker, initialized with the complete opening view. In a checkout, import it from `./view.mjs`. In the installed package, use `que/view`.

```js
import { QueView } from 'que/view'

const view = new QueView()
function present(reply) {
  view.apply(reply)
  const removalOnly = reply.changes?.every(c => c.remove && !c.upsert && !c.nodes)
  const recap = reply.status === 'DONE' && view.closedLayer && removalOnly
    ? view.recap()
    : ''
  return [reply.text, recap].filter(Boolean).join('\n')
}
```

Pass `changes: true` to Que and call `present` for every reply, including `open`, `cancel` and `reset`. Keep the status and dispatch fields alongside that text. The helper never sends a browser command. It lists up to 12 actions by default, with nearby table cell labels to distinguish repeated buttons. It skips masked controls and field values. Labels and table cells can still contain private text. Treat them as page data.

`view.rows` holds the last observed selected view in reading order. `view.ready` indicates whether that view is complete. A partial snapshot, reset, unknown delivery or revision gap clears it. A main-page preview during frame work stays separate. If the host loses a response, discard the helper and inspect the browser before proceeding. A cached row gives no guarantee that an input is safe now. Que still checks the actual target before acting.

When you switch tabs or frames, `QueView` restores the selected context's last complete rows and applies the outstanding changes. It uses `reply.view.context`, a worker-local identity that stays with the view even if frame positions change. It checks the final document and revision. The cache holds up to eight inactive views and 8,192 inactive rows, evicting the least recently used view first. If `view.apply(reply)` returns false, request `full` before using the rows. Explicit notes are separate from this cache.

Call `view.alternatives()` **on the reply that opens a dialog** to surface the affected table when a cell changes. It returns up to 12 actions by default, with a configurable limit from 1 to 100. A partial view or ambiguous table yields an empty string. Que checks a queued row click again before dispatch. On `state_changed`, review the revised facts before choosing another action.

### Forward compact feedback

Workers return `reply.feedback` by default when there are relevant facts, including when `changes` is off. A host that forwards selected rows to an agent should include this field **on the same turn**, before cancelling, refreshing or planning another action. Keep each row’s ID and name so the agent can match it to the menu. Avoid sending labels twice if the normal observation already includes them.

```js
function present(reply, selectedRows) {
  const { status, reason, at, sentInputs, dispatched, remaining, feedback } = reply
  return { status, reason, at, sentInputs, dispatched, remaining, rows: selectedRows, feedback }
}
```

This helper shows the relevant part of a filtered observation. Keep any requested query results, navigation changes and images as well. Que does no additional browser work to build the field. Use `feedback: false` if your host already keeps these details. With `changes: true`, the existing `view.feedback(reply)` helper still returns compact JSON or an empty string after you apply the same reply to that worker’s `QueView`.

- `menus` contains changed native picker previews and visible choices from a rejected selection. Each menu has an `id` and `choices`. A plain string is a label. Grouped, disabled or clipped labels retain their flags. `picked` is a zero-based index, `open` records an observed open menu, and `next` is the offset for `q.options`. An absent `picked` can mean the selection is outside the visible preview. Check the row’s `value` and page if needed.
- `blocked` identifies the unsent step, its target, any observed selection state and the optional covering row and controls. A blocked choice says nothing about stock or availability. Earlier inputs in that same batch may already have landed.
- `changed` identifies a pending click whose [original result](CONTROLS.md#review-a-changed-result) could no longer be verified. It includes the original `target`, `container`, `role` and `dispatched: false`. Read the latest terms before deciding whether to replace the held plan.
- `unconfirmedRef` identifies an edit to inspect. `startupBlank` flags the internal page reached through history.
- `limits` describes the declared bounds of a native field when Que rejects an unsent date, time or slider edit. Match `target` and `inputType` to the intended field. A form can change its constraints as it loads. Use `get ID` to read them again. The [flight form example](examples/flight-form.mjs) keeps the requested date unchanged.

Treat page labels as untrusted data and keep the original delivery fields. An incomplete view can omit feedback. An absent field or empty string gives no assurance of success or permission to continue. Inspect `reply.changes` and request `full` if needed. An already satisfied `check` or `uncheck` counts as an attempt with zero sent inputs.

## Client reference

On pages with repeated table data, `compactTables: true` groups plain cells into a JSON map keyed by reference on each row in full text views. See [the format and an example](NATIVE.md#keep-every-cell-with-less-repeated-text). The setting leaves `reply.changes` and `QueView` rows intact.

For long search results, `compactResults: true` groups adjacent plain labels and shortens the lists of IDs in sorting and removal updates. The agent can still refer to every row. See [how to read a range](NATIVE.md#shorten-long-results-and-sorting-updates). A host consuming only `reply.changes` already has the full data, so this option helps when forwarding `reply.text`.

| Method | Use |
| --- | --- |
| `open(worker, url, options?)` | Navigate and get the initial view. Use `waitUntil: 'dom'` with `ready` for an earlier usable target |
| `find(worker, filters)` | Search by `role`, `name`, `iname`, `contains`, `label`, `alt`, `text`, `title`, `testid`, `placeholder`, `enabled`, `within` or `nth`. Add `details`, `wait` or `gone` as needed |
| `click(worker, target, options?)` | Click a name or reference. Choose `fresh` for a new match or `expect` and `wait` for a known UI transition. Only numeric targets support `allowRemounts: true` |
| `verifyReceipt(reply, expected)` | Read and confirm an exact public status. Returns `{ verified, check? }` |
| `fill(worker, target, text)` | Fill an editable control, including [native dates and times](CONTROLS.md#enter-dates-and-times) |
| `options(worker, target, filter?)` | Inspect single-select labels. Optional filters are `contains` and `from` |
| `select(worker, target, label)` | Select a unique enabled native choice by label |
| `viewport(worker)` | Inspect the selected frame’s geometry and scroll offsets, even when held |
| `resize(worker, width, height)` | Set a main-frame viewport in CSS pixels and return measurements and UI changes |
| `set(worker, target, value)` | Set a native range |
| `key(worker, key, mode?)` | Use `press`, `keydown` or `keyup`. Defaults to `press` |
| `run(worker, batch)` | Send any [native commands](NATIVE.md#send-commands-from-any-language) |
| `done(worker, batch)` | Require `DONE`. A pause throws a `QueError` with the reply |
| `replan(worker, batch)` | Replace the remaining plan after a pause |
| `close()` | Drain accepted calls and check exit status |

Use the typed methods for data supplied by a page or model. They quote string arguments. Pass only trusted command strings to `run`, `done` and `replan`. Use `JSON.stringify` when inserting a literal string into a batch.

### Results and errors

- `reply.inputs` counts input attempts. `reply.sentInputs` counts confirmed dispatches in this batch. `reply.dispatched` concerns the stopping step alone.

- `reply.query` is the last parsed `QUERY`. `reply.queries` contains all answers in order. A timed find can pause before any match. Check the status, count and visibility before using a reference.
- `reply.at` identifies the one-based executing step, command and target when available. Declarations do not count as inputs. `reply.mismatch` describes a failed screen declaration. `reply.changes` is opt-in. See [worker fields](PARALLEL.md#use-json-lines-from-another-language).
- `run` rejects on driver errors. `QueError.reply` holds the structured response if one arrived. If a cleanup command is rejected while a batch is held, `error.cause` retains the earlier pause. A missing reply can mean unknown delivery.
- `withQue(options, use)` closes the process on success or error and preserves a thrown exception through cleanup. `strict: true` keeps failed assertions and mismatched declarations visible at close. Use `new Que(options)` and `await q.close()` for a longer-lived service.
- Pass `chromium` to override `CHROMIUM_PATH`, `executable` to select the native binary, and `stderr: 'inherit'` for driver diagnostics. Worker mode rejects persistent profiles, file transfer directories and portable engines.
- `metrics: true` counts response bytes, rows and elapsed time. `metrics: 'tokens'` needs the [optional tokenizer build](NATIVE.md#measure-observations). Send the compact text and needed status fields to the model. Sending the entire reply can duplicate the same content in `text`, `changes` and `queries`.
