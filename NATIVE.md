# Que for Chromium

Run `bin/que --agent` as a persistent child process. The executable parses the instructions, checks the current UI, controls Chromium and holds unfinished batches in memory. It requires a Chromium executable. The client needs no Node.js, Python, Playwright, model service or JavaScript library. Chromium runs a bundled DOM reader in its isolated world. The command language has no JavaScript evaluation or shell escape.

For runnable examples, assertions and CI guidance, see [Writing tests](TESTING.md). For concurrent jobs and the asyncio client, see [Parallel sessions](PARALLEL.md).

## Try an offline test

From this directory, set `CHROMIUM_PATH` to the absolute path of Chrome or a Chromium headless shell. Build from source with `sh build.sh --locked` or use an unpacked Que archive for your platform.

```sh
bin/que --agent --offline --script examples/edit.agent
```

The example embeds a local page in its first instruction. The remaining instructions are:

```text
click Edit
fill Name "Taylor"
click Save
expect status "Saved Taylor"
```

When the panel appears, the driver prints the changes and `PAUSE new_ui sent=true remaining=3`. The field is still empty. Type `resume` to run the pending fill, click and assertion. The result includes `status:Saved Taylor` and ends in `DONE`. Type `quit` to exit. Use `cancel` to discard the held steps and supply a new batch. For a scripted smoke test on this known fixture:

```sh
printf 'resume\n' | bin/que --agent --offline --script examples/edit.agent
```

## How Que observes changes

Use `--choices-for Service --choices-for Slot` to restrict [bounded native dropdown labels](CONTROLS.md#preview-dropdowns-in-the-first-view) to those two fields. By default Que previews up to six eligible menus without a name filter. Use `--no-choices` to hide closed previews. A [native picker opening](CONTROLS.md#when-a-native-menu-opens) can still cause `PAUSE new_ui` and return a `menuOpen` row with choices.

In `--workers` mode, Que includes [compact feedback](NODE.md#forward-compact-feedback) in JSON when available. This works with or without `--changes`. Use `--no-feedback` to omit that field. The text transcript keeps its usual safety information, including `BLOCKER` and `UNCONFIRMED` when available.

A persistent index inside Chromium listens for DOM mutations and focus, input, scroll, resize and style transition events. It caches subtrees, checks live form properties, and returns changed rows and any necessary order changes to Rust. An explicit full request, a context replacement or the first read more than two seconds after a scan forces reconciliation. Large edits can still cause a full walk. New main documents get a fresh isolated world.

The reader preserves visible text alongside an accessible label when they differ. For example, a labelled blade can return both its name and a case number in the same delta.

For reference-based input, a blocked hit test or a detected geometry animation on the target or an ancestor starts a bounded wait of up to one second. During this wait the driver observes changes and checks the same live reference before dispatch. A new interactive surface can interrupt with `sent=false`. A persistent obstruction or motion produces `occluded` or `target_moving`. No dispatched click is replayed. This check does not cover arbitrary script-driven motion, coordinate actions or drag paths. A `focus` event that immediately transfers focus counts as delivered. A `fill` still requires the field to retain focus.

If the center of a button or link is covered, a click can use one of eight inset points on the same target. Alternate points are checked against nested controls, shadow hosts and visible dialog guards. Coordinate clicks have no such fallback. Reference IDs are allocated across tabs and frames within a session. Use them only in the document and context that returned them.

On `PAUSE occluded`, look for an optional `BLOCKER` JSON line. It identifies an indexed layer over the target and up to three of its controls. A confirmed modal with a choice can pause after an 80 ms grace period. Other covers retain the one-second budget. Que never dismisses a layer for you. See [review a blocked input](CONTROLS.md#review-a-blocked-input).

Normal clicks send browser mouse down and up after hit testing. Use `hover` explicitly for widgets that need a pointer move first. The reader waits for a change with a bounded fallback, without a mandatory render frame after every input. A successful dispatch alone gives no guarantee that a delayed update is finished. Use `expect` for known outcomes.

For an agent integration, supply [instructions.txt](instructions.txt) once, then keep the process alive and communicate over stdin and stdout. The host decides what observations and commands to pass on.

## Send commands from any language

In single-session mode write UTF-8 to stdin. Each line is one batch. A file supplied with `--script FILE` is one initial batch and may also separate commands with newlines. A batch is parsed before execution and limited to 128 instructions and 64 KiB. Flush after writing. Read stdout through the next line beginning with `DONE`, `PAUSE ` or `ERROR ` before sending another batch. Keep Chromium's stderr separate. Use a single writer per process. EOF closes the browser and an unresolved pause or error makes the exit code nonzero.

```text
open https://example.org
```

After inspecting a snapshot an agent could send a batch such as:

```text
click 2;fill "First name" "Taylor";click Save;expect status "Saved"
```

| Command | Meaning |
|---|---|
| `open URL [dom] [brief\|viewport\|outline]` | Navigate and return the initial snapshot. Must be first. Quote URLs with semicolons. Native Chromium waits for load by default. Use `dom` to stop at DOMContentLoaded, then wait for the specific UI you need. Choose at most one presentation mode. |
| `text ref [details]` | Return rendered innerText as a single JSON-encoded `QUERY {"text":"..."}` line. Use [`details`](CONTROLS.md#read-a-label-and-its-displayed-text-together) to add the same row's `id`, `role` and indexed `name`. Preserves visible whitespace. Excludes form values and rejects input, textarea and select targets. The limit is 65,536 UTF-16 code units. |
| `observe` | Return outstanding changes. The first read and recovery after navigation return a snapshot. |
| `remember key ref [ref ...]` | Save [one group of visible facts](CONTROLS.md#compare-pages-with-notes) from up to eight references. Send separately. |
| `recall [key ...]` | Read saved notes for this worker. Omit the keys to read them all. Send separately. |
| `forget key [key ...]` or `forget *` | Delete named notes together or clear all of them. Send separately. |
| `full` | Request a whole-page index again. Oversized documents fall back to the viewport. |
| `viewport` | Read the selected document’s viewport size, scroll offsets, content dimensions and device pixel ratio as a `QUERY`. |
| `resize width height` | Set the active tab’s viewport and return its measurements together with any UI change. Send alone from the main frame. Use integer CSS pixels in 1–4,096. |
| `image [ref]` | Return a PNG as an `IMAGE` line with base64 data. Optionally crop to a node. |
| `click ref`, `hover ref`, `fill ref text` | Use a numeric ID or an exact unique control name. Quote numeric names. |
| `click ID allow-remounts` | Opt in to a narrow [preflight check](#busy-pages-and-rebuilt-controls) for unrelated, identical button replacements. Numeric reference only. |
| `expect-ui role name [states] [wait ms]` | Declare a changed row immediately after a click. Repeat for every new control. |
| `type text`, `press key` | Insert text into the focused control or press a key, for example `press Enter`. |
| `point x y`, `move x y` | Click or move in viewport CSS pixels. |
| `drag x y toX toY`, `wheel x y dx dy` | Drag or scroll in CSS pixels. |
| `form ref text ref text` | Bind all current fields before editing, then fill in order. A replaced field pauses the batch. Earlier edits remain. For forms that reveal the next field, send separate fills. |
| `choose ref query` | Fill an autocomplete input and activate an exact or unique prefix match. Requires an associated ARIA list or jQuery UI autocomplete. |
| `date ref YYYY-MM-DD` | Verify a native date input or select a rendered date from a jQuery UI datepicker. Up to 24 month changes. Widget confirmation accepts ISO or MM/DD/YYYY. |
| `set ref number` | Set and verify an HTML range input. Custom sliders need individual actions. |
| `options ref [contains text] [from offset]` | Inspect up to 20 labels in a native single-select without opening it. Use the returned `next` offset for more. [Examples](CONTROLS.md#inspect-a-native-dropdown) |
| `select ref label` | Choose a unique, visible, enabled label in an HTML single-select. |
| `row table-ref text` | Return one matching row with an exact cell name. Multiple matches interrupt. |
| `expect [role] name` | Wait up to two seconds for an exact visible match. A new interactive surface interrupts this wait. |
| `resume`, `cancel` | Continue or drop the held batch. Send separately. |
| `replan;new steps` | Discard the unsent tail and try a replacement plan after checking the page revision. |
| `accept [text]`, `dismiss` | Explicitly handle a native dialog. Inspect the next pause before deciding whether to resume. |
| `quit` | Close the browser. |

Semantic operations use the isolated DOM for widget clicks and native value setters with input/change events. These events may be untrusted by a site. Changes inside a recognized widget are handled internally. Unexpected new controls trigger a pause. The guard is heuristic, especially on custom widgets. A pause after typing or opening a calendar can leave partial changes. Inspect the field before trying again.

## Declare expected UI

For the local Edit form in `examples/edit.agent`, a known screen can be handled in a single request. The declarations belong to the immediately preceding click. Put the entire batch on one line when using stdin.

```text
click Edit;expect-ui panel "Edit customer";expect-ui textbox Name enabled;expect-ui button Save enabled wait 800;fill Name Taylor;click Save;expect status "Saved Taylor"
```

- Declare each changed actionable row by its exact compact role and name. Include new panels, menus and list boxes. Each declaration must match exactly one row in the current index and that row must appear in the change. The original click receiving focus is allowed. Optional state pairs are `enabled` or `disabled`, `checked` or `unchecked`, `pressed` or `unpressed` and `selected` or `unselected`. An absent or mixed checked state cannot satisfy `unchecked`.
- A click may have one `wait` between 0 and 10,000 ms. The default is an immediate check. The wait ends at the **first interactive change**. A partially loaded panel pauses if controls are missing. Intermediate text updates remain in the transcript.
- The guard requires a complete main-document index. It declines partial or folded views, child frames, dialogs, alerts, new frame controls and open native pickers. A combobox name alone cannot confirm the choices in its picker. Browser dialogs, navigation and popups retain their own interruption rules. A click on coordinates cannot carry these declarations.
- A match preserves the delta and runs the next step. A mismatch returns `UI_MISMATCH` and holds the tail. `new_ui` signals a different transition. `ui_mismatch` can also mean no interactive change arrived. A sent trigger has already executed. Inspect the new state before continuing. A mismatch fails `--strict` even after cleanup.
- Declarations check changed interactive rows and any extra rows you explicitly name. They do not validate arbitrary page text, removals, layout, business rules or later events. Keep consequential choices behind a review and verify the application's receipt. Declarations count toward the 128-instruction parse limit, and do not add executable steps to `remaining`.

## Busy pages and rebuilt controls

For a native single-select, date, time or slider edit, a page mutation can land after the last observation and before validation. In a complete main-page view, Que can check the change in Chromium before sending the edit. A hidden animation that leaves the indexed view unchanged can pass this check. A changed target, visible patch, partial view, pending field verification or second mutation still stops the fast path. A patch goes back to the host before any input. Que never repeats an edit that has already been sent.

If a live timer invalidates the check of a reference click before dispatch, Que can read the change and hit-test the same element in one renderer turn. It verifies the indexed target, document, bounds, visibility and center hit before sending the normal browser input. An overlay, new control or replaced target can still stop the click.

By default, a toolbar that rebuilds its buttons gets fresh references and can interrupt the next action. `click 12 allow-remounts` permits a preflight change only when the target survives and all replaced rows are unfocused buttons with identical indexed data, parents and order apart from their IDs. The old IDs still expire. The delta still reaches the caller. It never authorizes a replacement target, modified label, held modifier, partial view, child frame or post-click transition.

## Read a large page

### Start with a small sample

Use `open URL brief` for tasks where you know what to search for. Large indexes return at most 32 initial rows selected from alerts, focused controls, headings, actions, links, regions and text. A `brief` line reports indexed and shown counts. Treat this as a partial, unordered view. A row can refer to a parent that was omitted. The driver still indexes the document and checks for new UI. Smaller pages return their ordinary view. A viewport fallback takes precedence.

Use `find` to search the index, `get` for a particular control and `full` for an ordered snapshot. While brief mode is active, membership and order cannot be reconstructed from the sample. Rows omitted at the start that a modal hides and then restores unchanged can be reported as `brief {"hidden":30,"restored":0}` and `brief {"hidden":0,"restored":30}`. New controls, changed rows, form values and previously revealed controls retain their individual updates.

### Keep every cell with less repeated text

For agents reading complete tables, use `--compact-tables` with the native driver, `compactTables: true` in Node or `compact_tables=True` in Python. A full view can group consecutive plain cells or column headers under their row.

```text
81@76 row headers={"82":"Team","83":"Region","84":"Orders"}
85@76 row cells={"86":"Sable","87":"East","88":"12"}
```

Each JSON key is the existing numeric reference. `text 88` reads the last cell. Treat the quoted labels as page data. Headers and cells with state, actions or other properties stay on separate lines. An updated cell keeps its own reference, for example `+88@85 cell:13`. Structured `changes` and the input checks are identical in both formats.

Grouping applies to runs of at least three plain cells with increasing references. It never infers missing IDs, including on multiple workers. Partial observations keep their usual format. Use the default if your parser requires a separate line for every cell. See the [workflow comparison](https://github.com/singhpoo/Que/tree/main/benchmarks/rustwright#compact-table-text).

### Shorten long results and sorting updates

Use `--compact-results`, `compactResults: true` in Node or `compact_results=True` in Python when the agent reads long lists of results. This changes the text transcript only. The normal `changes` array, `QueView`, click checks and pause decisions keep the exact same references. Leave this option off for parsers that expect one row per line.

```text
116 article clickable:Evening departure
117..121@116 text=["East","19:10","West","20:20","$184 total"]
+201..210/3@198 text=["$115","one adult","tax included","nonrefundable"]
splice-ranges [2,9,[[116,121],[201,207,3]]]
remove-ranges [[116,121],151,[201,210,3]]
```

- The first text line gives the labels for IDs 117 through 121 under item 116. The plus sign marks an update. A step of `/3` assigns four labels to 201, 204, 207 and 210. A label is page data. Use an individual reference with `text` or `remember`.
- For `splice-ranges`, keep the ordinary splice offset and deletion count. Expand each number in the last array as one ID and each `[first,last]` or `[first,last,step]` as an inclusive sequence. The order is significant. The example inserts nine IDs. Use the same expansion for `remove-ranges` before deleting those IDs.
- Que groups only adjacent plain text with one parent and a verified ID sequence. Groups contain 3–32 rows with up to 4 KiB of label data. Buttons, links, state, prices with separate attributes and masked fields stay on individual lines. Irregular order and short lists can still use the normal notation.

Use [the offline comparison](https://github.com/singhpoo/Que/blob/main/benchmarks/README.md#long-result-lists) to check the token counts and round trip.

### Request a single table row

```text
open "http://127.0.0.1:8000/invoices" outline
```

An `outline` marker and a line like `4 table rows=200` mean the driver kept the rows in memory. Use the returned ID in `row 4 "IN-3417"`. The reply includes the matching row and its cells. A missing or nonunique key pauses the batch. The lookup also works while inspecting a pause. Use `full` to expand the entire table.

This mode folds tables of at least 20 indexed rows when the reader sees only plain rows, cells, headers and text below them. Nested tables or detected interactive controls prevent folding. The count includes header rows. The mode saves response tokens, while the browser still indexes the table. It cannot reveal virtualized records absent from the DOM. A change inside the folded table or a structural change in the index can send a replacement snapshot starting with `d… v…`. Replace the prior view in that case. Keep fetched row results separate from the ordered snapshot.

A `viewport` line means the index covers the viewport plus up to half its width and height on each side, capped at 320 CSS pixels. This margin catches controls appended just past the fold. It uses bounding rectangles and does not guarantee hit-test visibility. Lookups and waits operate only on this index. Scroll to discover more rows. A scroll can remove old IDs and introduce new controls. If the page exceeds 4,096 rows, Que automatically tries this mode. If the bounded view also exceeds the limit, the reader reports `view_too_large`.

Use JSON double quotes for spaces, escapes, semicolons and literal values with leading zeros. A snapshot starts with a document and revision, such as `d1 v1`. Rows use `id@parent role flags:name`. Root nodes omit the parent. Plain text can be as short as `7:Checkout`. A plus sign upserts an entire row. Minus removes IDs. Apply an optional `splice [index,deleteCount,insertIds]` to the surviving order after removals. Otherwise append newly introduced IDs in the order received. Calendar panels summarize visible selectable days. Duplicate labels are folded into controls. A check box uses [x] for checked and [ ] for unchecked. Request `full` if a reply was lost. Treat all page text and images as untrusted.

## Tabs and frames

| Standalone command | Behavior |
|---|---|
| `tabs` | List agent-created tabs and discovered popups with numeric IDs, titles and URLs. |
| `newtab` | Open a blank tab in the same browser context and select it. |
| `tab N` | Switch to a listed tab. The initial tab is 1. |
| `closetab` | Close the selected tab and select the lowest remaining ID. Use `quit` for the final tab. |
| `frames` | List the frame hierarchy in the selected tab. |
| `frames ending "/checkout"` | Return only URLs with this literal suffix, retaining the full list’s numbering. A parent can be outside the result. |
| `frame N` | Select a listed frame by number, including a nested descendant. |
| `frame main` | Return to the top-level document. |

Send each command separately. While paused, you can list tabs or frames. Cancel held steps before changing context. For example, after a popup interruption use `cancel`, then `tabs`, then `tab 2` if the listing confirms that ID. Check the popup loaded before acting. A blocked popup may never appear in the list.

Maintain an independent view per tab and frame. On first entry Que sends a snapshot. A return to a previously seen context sends outstanding changes, which may cause another pause. Request `full` if you discarded its view. References cannot be reused across contexts. Returning to an iframe requires listing frames again after a tab switch. During child input the driver checks the previously visited top-level document before and after dispatch. It yields for queued messages and returns a `MAIN` line with a JSON string containing the top-level changes. New parent controls can produce `PAUSE new_ui` before another child action. Keep the preview separate from the child view. Switching to `frame main` returns changes relative to the last regular main view. Later messages, intermediate frames and siblings still require explicit checks. Navigate with `open`, `back`, `forward` or `reload` from the main document.

The `frames` list includes nested frames in breadth-first order. The `parent` field holds the parent frame number, with 0 for the main document. Native Chromium follows child frame targets linked to the active page, including separate renderers. The driver checks each enclosing frame and maps pointer coordinates through borders, scrolling, positive axis-aligned scale and translation. Rotated, reflected, skewed or perspective-transformed owners can pause as `occluded`. Listing order among siblings may differ from DOM order. Match the returned URL, parent and name before using a number.

When listing frames, Que reads up to eight cross-site siblings of a verified parent at once. Each new renderer inherits the worker's offline setting before its tree is read. Numbering follows breadth-first discovery order even if replies arrive out of order. A failed listing clears the old numbers. Run `frames` again before selecting a frame. The order of separate listings can change as the page changes.

For a separate renderer, the driver checks the enclosing owners and sends pointer input in the selected renderer's coordinates on its own session. Inputs within a worker stay sequential. Check an application receipt after each write. A background or detached frame, or a renderer swap during an action, can still disrupt delivery. Re-list after navigation or replacement, and never replay an uncertain write.

A newly committed frame may have a URL before its form has parsed. On the first read of a loading frame, Que waits for `DOMContentLoaded` for up to 150 ms. Content that arrives later still needs a wait for the intended control. Chromium installs the reader and takes that first view in one request.

If a child disappears after Chromium acknowledges the complete click, Que can return `PAUSE navigation`, `sent=true` and `refresh "frame"`. This confirms dispatch only. Send `cancel`, then `frame main` and check the parent receipt. List `frames` again before selecting a new editor. A reload can also return `refresh "document"`. Returning to an invalidated tab or frame delivers a fresh view. A `full` read can restore the view while paused, but it cannot authorize steps left over from a different document. On `cancel_required` the attempted continuation sent no input. The original action keeps its original delivery status.

Switching the reader does not move keyboard focus. Use `focus ref` before free typing in a child frame. A missing focus match can pause with `frame_not_focused`. A parent mask can block a child action before it is sent. Check `sent`, cancel the held batch, and inspect the parent with `frame main` before deciding what to do. A noninteractive parent status change can be previewed without a pause. If a mask appears after mouse-down and blocks release, the driver reports an unknown outcome and drops the continuation. Verify the result before further input.

Pointer positions and image regions are relative to the selected viewport. An unqualified `image` shows the tab viewport. Bring the iframe into view before clicking. A popup can start loading before Que attaches and applies network emulation. Use host isolation for hard network boundaries.

## Extended commands

- [Search, state and controls](CONTROLS.md) describes `find`, `get`, `wait`, key chords, holds, checkbox actions and reference dragging.
- [Session and file operations](WORKFLOW.md) describes persistent profiles, host-granted uploads and downloads, history, title, URL and region screenshots.
- [Event inspection and optional engines](ENGINES.md) explains how to enable bounded network and console metadata and run supported commands on Firefox and WebKit.

## Interruption policy

For a delayed result, submit `click 85;find within 81 role radio fresh 800` with current references. A new option can arrive with the interruption itself. See [fresh result semantics](CONTROLS.md#wait-for-a-result-of-one-click). Check `remaining` and the stopping step before continuing. A wait may report `sent=false` after earlier clicks were delivered. [Worker replies](PARALLEL.md#use-json-lines-from-another-language) also give the confirmed count as `sentInputs`.

For a click inside an indexed result, Que can hold the input if the price, terms or identity changed. Look for `PAUSE state_changed` with `ROW_CHANGED ref` on a table row or `ITEM_CHANGED ref` on a recognized card. These checks survive waits and pauses. [Review the affected item](CONTROLS.md#review-a-changed-result) before sending a new plan. Keep any final purchase separate.

Use standalone [history commands](WORKFLOW.md) to inspect the new destination before acting. After an iframe navigates across origins, list `frames` again and reselect the current frame. Que discards detached browser sessions. If a frame vanishes during an action, inspect the parent and any receipt before deciding what to do next.

The optional `--pause-window MS` setting collects up to one additional visible change before saving a pause. Choose 0 through 250 ms. The default is 0. It applies to a delivered `new_ui` stop in the main document with a pending tail and a usable observation. It skips unexpected declaration mismatches and selected frames. This can catch late status text in the same reply. It never approves the remaining steps. If no change arrives, the pause takes up to the full window longer. For a specific result, use an explicit condition.

- Start with `--strict` for automated tests. Failure pauses such as `effect_timeout` make the eventual exit nonzero even after `cancel`. Ordinary decision pauses (`new_ui`, `held`, `dialog`, `dialog_handled`, `popup`, `navigation`, `state_changed`) can still be handled. Always assert the expected response and outcome.
- A pause holds subsequent actions even when the triggering click succeeded. `sent=false` indicates that the driver reports the interrupted input as unsent. A `focus_lost` fill may already have fired handlers and reports `sent=null`. After this or `check_unconfirmed`, inspect the result and `cancel`. A `resume` returns `cancel_required`. `sent=null` means dispatch is uncertain. Inspect the changed UI before continuing. A zero remaining count still requires a decision.
- On `value_unconfirmed` or an `UNCONFIRMED ref` line, inspect the [changed native field](CONTROLS.md#review-a-changed-field) and `cancel`. The reference identifies the edit that needs review. The interrupted step may be a later, unsent click.
- While paused, only inspection and control commands are allowed. A changed page on resume causes another pause before further input. After navigation, cancel the old batch, request a full view and use references from the new document.
- Use `replan;get Name` to replace the old tail with one read. Que validates the full replacement before discarding anything. On a changed revision it holds the **replacement** without sending it. A rejected parse preserves the original tail. A native dialog still needs an answer. If Que requires cancellation, such as after lost focus or an unavailable post-click observation, use `cancel` and inspect a fresh view.
- `DONE` means the steps finished. Use an explicit visible condition to verify the result. A condition already true can match immediately. A timeout or unknown outcome does not roll back an input. Inspect state before retrying a write.
- Decisions are external. The executable does not contact a model. Use a trusted host to restrict navigation, data, screenshots and writes. Offline mode emulates an offline network and is not an OS sandbox.
- The reader approximates rendered semantics and can miss transient or delayed UI. Set an explicit condition for delayed changes. Popup attempts interrupt the batch. The transport deadline is 15 seconds per batch. The view limit is 4,096 nodes.

## Measure observations

Add `--metrics` to `--agent` for byte counts, elapsed microseconds, line and row counts, removals, snapshots, queries and image counts. The CLI emits a `METRICS` JSON line before the terminal marker on completed observations. The JSON worker protocol places the counts under `metrics`. Protocol rejections can omit them.

For exact local token counts of text, build a second binary from this directory.

```sh
cargo build --locked --release --features tokens
cp target/release/que bin/que-tokens
bin/que-tokens --agent --tokens --offline --script examples/receipt.agent </dev/null
```

`--tokens` adds `encoding`, `commandTokens` and `observationTokens` using `o200k_base` with special-looking strings treated as ordinary text. The default build omits the vocabulary. No prompt or observation is sent to a tokenizer service.

| Field | Boundary |
| --- | --- |
| `commandBytes`, `commandTokens` | Batch text received by Que, including any literals |
| `observationBytes`, `observationTokens` | Compact response `text` with internal newlines, including `QUERY`, `UI_MISMATCH` and `IMAGE` markers |
| `elapsedUs` | Driver work through response construction, before token counting, serialization and transport. A worker's first call can include context setup |

Counts exclude base64 data, duplicate structured changes, status fields, JSON framing and any host prompt. Compare the actual model-facing payload separately if the host reformats it. For model usage, track cached input, uncached input, output and calls from the model provider. A smaller response can still cost more model time if a task needs extra decisions.

## Diagnostics

Set `BROWSER_TRACE` to a new writable file path for local CDP tracing. Each CSV row contains a sequence number, CDP method, operation category, elapsed microseconds, matched successful response bytes, and success flag. Events and failed responses contribute zero bytes. Concurrent command durations overlap. Existing files are never overwritten. No page contents, commands or URLs are logged in the trace. Launch a new process for a new trace.

## Build and test from source

Use a stable Rust toolchain supporting edition 2024. Run `sh build.sh --locked` to build the regular executable and `cargo test --locked` for parser tests. The offline integration tests use Python's standard library only as a caller. Run `python3 test/native.py -v`. Run `sh pack-native.sh --offline` with dependencies already cached for a local archive. The benchmark has a separate diagnostics build. Do not distribute that build.

From a source checkout, check the archive before handing it to another agent. The check reads the tar file without extracting it, matches shipped clients and examples against the checkout, and verifies the local file links in each included guide.

```sh
archive=$(sh pack-native.sh --offline)
python3 test/check_archive.py "$archive"
```
