# Testing action results and persistent requests

The [decision runner](README.md) defaults to the original mailbox and command grammar. Set `QUE_ACTION_RESULTS=1` for a Que session to allow a click and a fresh read in the same decision. In the restricted grammar, give both a current positive parent reference and a lowercase role. The timeout is 0–1,500 ms.

```text
fill 83 Q7M;click 84;click 85;find within 81 role radio fresh 800
```

These example references come from one local fixture. Read the current references before sending anything. Keep the [native freshness rules](../../CONTROLS.md#wait-for-a-result-of-one-click) in the operator instructions. A bare `find` and arbitrary selectors are unavailable. The runner reports the stopping step and input count. A `NEW UI` with no tail allows a new action decision. The adapter sends it as a revision-checked `replan`. A nonempty tail requires an explicit decision to resume, cancel or replace it.

A changed fare dialog can include `Updated alternatives` from the complete view. Choose from the updated facts. If closing the dialog changes the chosen row, the next selection stays pending. Recheck route, passenger, eligibility and price before a separately authorized purchase. A match or status never sends `finish` automatically.

## Persistent host

Set `FRAME_HEADLESS_SHELL` as described in the [benchmark instructions](../rust/README.md) and choose a unique session.

```sh
QUE_DECISION_STDIO=1 QUE_ACTION_RESULTS=1 QUE_PAUSE_WINDOW_MS=100 QUE_RECAP_ON_CLOSE=1 \
  node benchmarks/decisions/run.mjs fresh01 que dispatch
```

Wait for `Ready fresh01`. Keep the process alive. Send a single line of JSON on stdin and read one line of JSON from stdout per decision.

```json
{"id":1,"command":"start"}
```

The result contains `id`, `text` and `terminal`. Supply only `text` as the observation to an independent agent. Increase the integer id by one for each request, wait for each response and send a final `finish`. Wait for a clean exit and check the saved `passed` field. Duplicate or skipped ids, malformed input and disconnects stop the session. Never replay an uncertain write. Each reply follows the same atomic report update and token accounting as the mailbox. The input transport applies to both engines. The added result syntax is specific to Que.

## Measure the host

From the Que root, after building the native binary and installing the development dependencies, choose an unused destination.

```sh
node benchmarks/decisions/transport.mjs /tmp/que-transport.json 6
```

The runner checks all three offline tasks on both transports and rejects a duplicate and an out-of-order request. It then alternates six pairs of 20 local counter clicks. It compares all non-timing turn fields, including the observation, tokens and grade-related fields. The one-shot mailbox includes process startup and file polling. The persistent client reuses one process. Neither timing includes model inference. No external site or live order is involved.
