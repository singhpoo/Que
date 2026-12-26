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

### Collect late text in the same pause

For a screen that paints controls first and a status shortly afterwards, try `new Que({ pauseWindowMs: 100 })`. When an action opens unexpected UI **with steps left**, Que can include the next change in that pause. Both patches stay in order with `changes: true`. The agent must still review the pause and decide what to do. A later change can stop a resume or replacement plan again.

The default is zero. The maximum is 250 ms. A quiet page can cost the full window. Ordinary clicks, completed batches and failed screen declarations do not incur this wait. See the [interruption policy](NATIVE.md#interruption-policy).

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

## Client reference

| Method | Use |
| --- | --- |
| `open(worker, url)` | Navigate and get the initial view |
| `find(worker, filters)` | Search by `role`, `name`, `iname`, `contains`, `label`, `alt`, `text`, `title`, `testid`, `placeholder`, `within` or `nth`. Add `details`, `wait` or `gone` as needed |
| `click(worker, target, options?)` | Click a name or reference. `expect` and `wait` describe the next UI. Only numeric targets support `allowRemounts: true` |
| `fill(worker, target, text)` | Fill an editable control |
| `set(worker, target, value)` | Set a native range |
| `key(worker, key, mode?)` | Use `press`, `keydown` or `keyup`. Defaults to `press` |
| `run(worker, batch)` | Send any [native commands](NATIVE.md#send-commands-from-any-language) |
| `done(worker, batch)` | Require `DONE`. A pause throws a `QueError` with the reply |
| `replan(worker, batch)` | Replace the remaining plan after a pause |
| `close()` | Drain accepted calls and check exit status |

Use the typed methods for data supplied by a page or model. They quote string arguments. Pass only trusted command strings to `run`, `done` and `replan`. Use `JSON.stringify` when inserting a literal string into a batch.

### Results and errors

- `reply.query` is the last parsed `QUERY`. `reply.queries` contains all answers in order. A timed find can pause before any match. Check the status, count and visibility before using a reference.
- `reply.at` identifies the one-based executing step, command and target when available. Declarations do not count as inputs. `reply.mismatch` describes a failed screen declaration. `reply.changes` is opt-in. See [worker fields](PARALLEL.md#use-json-lines-from-another-language).
- `run` rejects on driver errors. `QueError.reply` holds the structured response if one arrived. If a cleanup command is rejected while a batch is held, `error.cause` retains the earlier pause. A missing reply can mean unknown delivery.
- `withQue(options, use)` closes the process on success or error and preserves a thrown exception through cleanup. `strict: true` keeps failed assertions and mismatched declarations visible at close. Use `new Que(options)` and `await q.close()` for a longer-lived service.
- Pass `chromium` to override `CHROMIUM_PATH`, `executable` to select the native binary, and `stderr: 'inherit'` for driver diagnostics. Worker mode rejects persistent profiles, file transfer directories and portable engines.
- `metrics: true` counts response bytes, rows and elapsed time. `metrics: 'tokens'` needs the [optional tokenizer build](NATIVE.md#measure-observations). Send the compact text and needed status fields to the model. Sending the entire reply can duplicate the same content in `text`, `changes` and `queries`.
