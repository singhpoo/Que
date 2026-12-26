# Concurrent browser sessions

Run independent jobs in parallel. Keep decisions within a single job ordered. A worker owns one Chromium browser context, its tabs, references and any held batch. If a panel interrupts worker 0, worker 1 can still finish its work. One native process multiplexes commands over one browser connection.

Start with a few workers and measure both throughput and tail latency. In a [local comparison with Rustwright](https://github.com/singhpoo/Que/blob/main/benchmarks/rustwright/README.md#concurrent-sessions), eight Que workers handled 1,709 immediate orders per second. Going to sixteen raised the median from 4.54 to 9.58 ms without increasing throughput. When each panel took 24 ms to appear, sixteen workers handled 1.91 times as many orders per second as eight. Choose the count for your application and machine.

In a separate [test of eight iframe transitions](https://github.com/singhpoo/Que/blob/main/benchmarks/ASYNC.md#when-an-editor-reloads-or-moves-to-another-renderer), four workers had the lowest median latency at 57 ms. Eight had the highest throughput at 81 confirmed workflows per second. Sixteen reached 74 per second. Each configuration completed all 768 attempts with exactly one refresh and one save per attempt.

The [Node and TypeScript client](NODE.md) and [Python client](que.py) both use this protocol. Run `node examples/orders.mjs` for a two-worker example, or use the Python example below. Both clients accept `changes` and `metrics` options.

## Run the example

By default `AsyncBrowser(4)` previews up to six enabled native dropdowns. Use `choices=False` to suppress closed previews. On a booking form, `AsyncBrowser(4, changes=True, choices=["Service", "Slot"])` limits [native dropdown previews](CONTROLS.md#preview-dropdowns-in-the-first-view) to those two fields. All workers share the name filter. Each worker retains its own references and observations across commands. A reset clears the observed page and keeps the filter.

Set `CHROMIUM_PATH` to the absolute path of a **headless shell**. Use Python 3.11 or later. The [async client](que.py) uses only the standard library. From this package directory, run

```sh
python3 examples/parallel_orders.py
```

[The example](examples/parallel_orders.py) opens the same local order in two isolated contexts. Both workers stop at a review panel and inspect its identity. One continues and verifies approval. The other discards the remaining steps and verifies the draft. Neither sends network requests.

## Write a concurrent check

This complete example uses two local pages. The field appears after the initial read. The query can return the match **and** a pause in the same response. Verify both before deciding what to do next.

```python
import asyncio
import json
from urllib.parse import quote

from que import AsyncBrowser

async def check(browser, worker):
    html = f"""<h1>Order {worker}</h1>
      <button onclick="setTimeout(() => code.hidden=false, 60)">Edit</button>
      <input hidden id=code aria-label="Code">"""
    url = "data:text/html," + quote(html)
    first = await browser.run(worker, "open " + json.dumps(url) + " dom brief")
    assert first["status"] == "DONE" and f"Order {worker}" in first["text"], first
    result = await browser.run(worker, "click Edit;find role textbox name Code wait 1500")
    assert result["status"] == "PAUSE" and result["reason"] == "new_ui", result
    assert "textbox:Code" in result["text"], result
    # The field might already have appeared during click. Drop any held read
    # and check the field by name without repeating the click.
    assert (await browser.run(worker, "cancel"))["status"] == "DONE"
    read = await browser.run(worker, "find role textbox name Code")
    assert read["status"] == "DONE", read
    hit = next(line[6:] for line in read["text"].splitlines() if line.startswith("QUERY "))
    assert json.loads(hit)["count"] == 1
    return worker

async def main():
    async with AsyncBrowser(2, offline=True, strict=True) as browser:
        assert await asyncio.gather(check(browser, 0), check(browser, 1)) == [0, 1]

asyncio.run(main())
```

For a larger queue, assign a coroutine to each worker. Have it take a job only after finishing its previous one. Use `await browser.run(worker, "reset")` between unrelated jobs to drop all tabs and site data in that context. A reset preserves the reference high watermark. Old IDs stay invalid. Resolve all pauses before resetting.

## Choose the right observation

| Need | Command | What to check |
|---|---|---|
| Scripts have initialized the document | `open URL dom` | Waits for the main document's DOMContentLoaded. Images, subframes and later hydration may still be pending. Omit `dom` to wait for load. |
| Small initial result on a known page | `open URL dom brief` | The `brief` marker gives counts and up to 32 sampled rows. Use targeted queries to search the full index. |
| An input that appears later | `find role textbox name Region wait 3000` | Returns a `QUERY` when matched. A new surface can pause the batch even when the query succeeded. |
| A dialog that should disappear | `find role dialog name Review gone 3000` | Requires zero matches across the index. A partial viewport cannot establish absence. |
| A complete ordered view | `full` | Ends brief presentation. Check for viewport fallback on very large pages. |
| Change in the main page while editing an iframe | `MAIN` in a reply | Decode the following JSON string as a preview. Keep child references separate. Inspect the main document with `frame main` after resolving any pause. |

Use [the control reference](CONTROLS.md) for filters and [the native guide](NATIVE.md) for the full observation format. Match a receipt from the application after every consequential action. Delayed messages can arrive after an action returns.

## Use JSON lines from another language

Start `bin/que --agent --workers 4 --strict`. Add `--offline` for local files and data URLs. Flush one JSON object per line. For example, these independent requests may complete in either order.

```jsonl
{"worker":0,"id":"home","batch":"open https://example.org dom brief"}
{"worker":1,"id":2,"batch":"open about:blank"}
```

- Use a zero-based worker in the range selected by `--workers N`, where N is 1 through 16. The first request starts that worker's context.
- Each worker owns its own [saved notes](CONTROLS.md#compare-pages-with-notes). For example, `await browser.run(w, "remember fare 42 57")` stores a pair of facts. Check `QUERY` for the save receipt. Later use `await browser.run(w, "recall fare")`. Reset the worker before changing jobs.
- With `--changes`, `view` identifies the selected `context`, `tab`, `document` and `revision` when available. A child frame adds `frame: true`. Context IDs are local to this worker and reset with the job. Use this identity to apply deltas after switching back to a tab or frame. `closedTab` identifies a tab removed by `closetab`. Discard its cached views.
- Supply exactly `worker`, `id` and `batch`. Use a unique unsigned integer or nonempty string of up to 128 UTF-8 bytes for `id`. Match replies by worker and ID. There is no request deduplication.
- Use one writer and continuously drain stdout. Wait for each worker's reply before sending its next batch. An occupied worker returns `worker_busy`. Another worker may run immediately.
- The limit is 64 KiB and 128 parsed instructions per batch. An encoded line exceeding 512 KiB, including its newline, ends the stream. Keep stderr separate.
- Normal replies include `status`, `reason`, `text`, `images`, `remaining`, `dispatched`, `executed`, `inputs`, `worker` and `id`. Protocol errors may include only routing, status and reason. Each `IMAGE` marker in `text` corresponds to the next base64 image in `images`.
- When available, `at.step`, `at.command` and `at.target` identify the stop in the current execution. Counting starts at 1 and excludes declarations. `mismatch` describes an unmet `expect-ui` declaration.
- Use `--pause-window 100`, `AsyncBrowser(4, pause_window_ms=100)` or `new Que({ workers: 4, pauseWindowMs: 100 })` to [include a late change in the same pause](NATIVE.md#interruption-policy). The waiting worker holds its own tail. Others can keep running.
- By default, `reply.get("feedback")` can include changed `menus`, a `blocked` step, a `changed` result, `unconfirmedRef`, `limits` or `startupBlank`. Send those details to the agent once if you filter its normal observation. `feedback=False` or `--no-feedback` suppresses the field. See the [field guide](NODE.md#forward-compact-feedback).
- With `--changes`, `changes` contains ordered structured patches. Each has a `step` and `scope` of `selected` or `main`. A `nodes` array replaces the view. Apply `remove` before `upsert` and honor `splice` in the surviving order. A `main` preview during child work belongs to a different view. Respect `viewport`, `outline`, `brief` and `refresh`. Commands without a row change can return an empty list. The compact transcript is still available in `text`.
- `--metrics` and `--tokens` add [measurement fields](NATIVE.md#measure-observations). In Python use `AsyncBrowser(4, changes=True, metrics=True)`. In Node use `new Que({ workers: 4, changes: true, metrics: true })`.
- `dispatched` describes the stopping step. Earlier inputs in the batch can already have run. An unknown outcome requires checking the application. Never retry an input automatically.
- On `PAUSE`, inspect the response even when `remaining` is zero. Use `resume` to continue after revalidation, `cancel` to drop held steps or `replan;…` to replace them. A native dialog requires `accept` or `dismiss` first. Each response can expose a further dialog. No dialog is answered automatically.
- Send bare `quit` on its own line or close stdin. Drain replies and check the exit status. Errors and unresolved pauses fail the process. `--strict` remembers failed assertions and unexpected stops even after cancellation. Check each individual result in your test.

## Cancellation and limits

`inputs` counts input steps attempted by the batch. `sentInputs` counts steps with confirmed dispatch. `dispatched` describes only the stopping step. For example, a fill, two clicks and a delayed `find` can stop at step 4 with `sentInputs: 3` and `dispatched: false`. Review `remaining` and `reason` before continuing. An unknown outcome still requires inspection. Never infer that a failed command is safe to repeat from a zero count alone.

Canceling a Python await does not retract the action. The client reserves that slot. Call `await browser.recover(worker)` to collect the original response. Closing with an unrecovered call raises `BrowserError`. A worker that exceeds its 15-second batch deadline returns `driver_timeout` and is retired. Other workers can continue. A lost browser connection affects all workers.

Use separate processes for different trust boundaries. Workers share the browser process, host resources and network access. Worker mode supports the native Chromium backend with temporary contexts. It rejects `--script`, portable engines, persistent profiles and file transfer directories. For those workflows, use [single-session mode](NATIVE.md).
