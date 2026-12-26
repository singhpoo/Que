# Browser decisions

[See the independent Sol 6.2 trials and follow-up experiments](RESULTS.md).

Compare independent agents making their own decisions. The operator receives one task goal and one command at a time. [The three offline tasks](tasks.mjs) cover an asynchronous schedule, an unexpected price revision and a workspace with several switches. Each app computes a receipt from its actual state. [The grader](grade.mjs) checks the final result and rejects a reset after an incorrect submission. A model's own verdict does not affect the score.

## Run one matched pair

From the repository root, build Que and install development dependencies. Select the same isolated Chromium headless shell for both trials. Use fresh alphanumeric session names for every run. The example below runs the two sessions in separate terminals.

```sh
sh build.sh --locked
npm ci --ignore-scripts
export FRAME_HEADLESS_SHELL=/absolute/path/to/chrome-headless-shell
node benchmarks/decisions/run.mjs a01 que dispatch
```

```sh
export FRAME_HEADLESS_SHELL=/absolute/path/to/chrome-headless-shell
node benchmarks/decisions/run.mjs b01 playwright dispatch
```

Choose `dispatch`, `fares` or `alerts`. The runner does not start a model or use an API key. Start two fresh operators with the same model and reasoning setting. Give each the exact goal from `tasks.mjs` and only one session name. Rotate which driver starts first. Keep previous agents' messages, conclusions, test source and logs out of their context.

### Operator instructions

> Decide every action from the browser observations. Use `node benchmarks/decisions/ask.mjs SESSION 'start'` once. Replace `start` with one decision in each later call. Use no other commands or source files. Copy a reference exactly as observed. Commands are `click REF`, `fill REF TEXT`, `set REF NUMBER` for a slider, `press KEY`, `wait MS` up to 1500 ms and `full` for a new view. Send `reload` or `full` by itself. You can batch up to six input steps separated by `;`. Some interfaces return only changes. A NEW UI notification without pending input is acknowledged automatically. At a PAUSE, inspect the change before choosing `resume`, `cancel` or `replan;NEW STEPS`. Never repeat a delivered input. Finish within 24 decisions. Use `finish` by itself to close the session and report what the browser showed.

The input grammar is deliberately small. It does not expose navigation, selectors, JavaScript execution or a shell through the driver. The file mailbox is a transport for trusted local test operators. It is not a security boundary. Sessions expire after ten idle minutes. Keep the browser running until the operator sends `finish`.

## Measurement boundaries

Use the default zero pause window for the baseline. For a separate timing experiment set `QUE_PAUSE_WINDOW_MS=100` before starting a Que session. The report records the selected value. Use new sessions for both engines and keep the results separate from the original comparison.

Set `QUE_BINARY` to a frozen local executable when comparing builds. The runner records driver and executable hashes plus the Chromium, Node and Playwright versions. It checks the hashes at the end of the trial and marks a changed build as failed. Hash checks run outside the timed interval.

To test how a model handles a closing dialog, set `QUE_RECAP_ON_CLOSE=1` on a separate Que run. When a completed command removes a layer and returns only removals, the host includes a [short list of remaining actions](../../NODE.md#keep-references-when-a-panel-closes). The agent still chooses every action. The runner includes this extra text in `observationTokens` and records `recap: true` on the applicable turn. The native byte count excludes host additions.

- The Que adapter sends a batch to the native driver and returns the compact observation with a short delivery marker. When a fully dispatched action stops on new UI with an empty tail, the host acknowledges it on the next decision. The operator sees the change first. `ack` counts these local protocol calls.
- The Playwright adapter uses `page.getByRef`, `click`, `fill` and keyboard input. After each decision it returns `page.ariaSnapshot({ mode: 'ai' })` with a short completion or failure marker. Playwright stops a batch at a failed input. The locator timeout is two seconds. No extra diffing or checkpoint logic is added. Other Playwright integrations may send different amounts of text.
- Each `benchmarks/runs/decisions-SESSION/report.json` contains observations, commands, wall time and an independent outcome. Local test data may appear throughout. Keep these files private. Exclude startup, the hidden grading view, the closing message and the model's final summary from browser observation counts. Include the initial screen. `requestTokens` counts the command payload. `observationTokens` counts what the operator received using ordinary `o200k_base` encoding.
- Decisions exclude `start` and `finish`. They can include several browser actions. Track failed attempts, discarded tails, replacement plans and full refreshes separately. `elapsedMs` starts with the first request and ends at grading. Per-step `ms` measures browser work inside the adapter. It excludes the operator, file exchange and token counting.
- Obtain actual model usage per trial from the model host. Use **final cumulative input plus output**. Cached input is already part of input. Record how many model usage events occurred and compare first-call cache hits. Browser payloads cannot establish model cost or speed by themselves. The local runner only counts its own payloads.

The harness uses disposable offline pages. Their confirmation buttons change local state only. This is a small workload for finding regressions and studying tradeoffs, with no claim of broad benchmark coverage.
