# How to evaluate a browser agent with Que

Give an agent a goal and a live browser. The [test applications](tasks.mjs) generate receipts from the actions the agent takes. The [grader](grade.mjs) checks for one exact receipt in the final status, rejects earlier invalid submissions and disallows reloads. The agent’s own verdict has no effect on its score.

[Run the scripted fare demo](../../README.md#try-it-locally) · [Compare drivers](#run-one-matched-pair) · [See measured results](RESULTS.md)

For a regression test without a model, run the [checkout cases](../../BROWSER-AGENT-TESTING.md#how-do-i-test-a-checkout-without-a-model-or-a-payment-account). They check how many orders the server recorded when the price changed or the receipt went missing.

## Run one agent evaluation

From the repository root, use Node.js 22+, stable Rust and a Chromium headless shell. Choose a new session name for each run. This example uses `fare01`. The runner needs the development dependencies, even for a Que-only trial.

```sh
sh build.sh --locked
npm ci --ignore-scripts
export FRAME_HEADLESS_SHELL="/absolute/path/to/chrome-headless-shell"
node benchmarks/decisions/run.mjs fare01 que fares
```

When the first terminal prints `Ready fare01`, leave it running. In a second terminal, print just the task goal for the agent.

```sh
node --input-type=module -e "import { tasks } from './benchmarks/decisions/tasks.mjs'; console.log(tasks.fares.goal)"
```

Give the agent that goal, the [operator instructions](#operator-instructions) and the session name. Keep the fixture, expected receipt and previous runs private. The runner makes no model calls. Your agent or host sends the following first request once, then uses the same command with each new decision in place of `start`.

```sh
node benchmarks/decisions/ask.mjs fare01 start
```

Return each observation to the agent. If it chooses a click, substitute the numeric reference it saw, for example `'click 12'`. The evaluation runner accepts a [restricted set of commands](#operator-instructions). Native batches using control names belong in the [driver](../../NATIVE.md), outside this runner.

When the agent finishes, send `finish` once. Check the grade after the runner exits. In CI, read `passed` explicitly because a completed session can have a failing grade.

```sh
node benchmarks/decisions/ask.mjs fare01 finish
node -e "const r = require('./benchmarks/runs/decisions-fare01/report.json'); console.log(r.task, r.passed); process.exitCode = r.passed === true ? 0 : 1"
```

If a test fails, compare `turns` with `finalView` in the report. Check the last dispatched input, any pending commands and the final receipt before changing the prompt or the agent’s retry logic.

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

## Share a browser agent evaluation

You can [report a trial on GitHub](https://github.com/singhpoo/Que/issues/new?template=agent-evaluation.yml) whether the agent passed or failed. Identify who chose the actions. The [fare demo](fare-demo.mjs) uses a fixed script. An autonomous trial gives the model only the goal, instructions and observations.

For a completed session, run this from the repository root. Replace `fare01` with your session name. The command prints counts and a grade without copying commands, page text or the actual receipt.

```sh
node --input-type=module - benchmarks/runs/decisions-fare01/report.json <<'JS'
import { readFileSync } from 'node:fs'
const r = JSON.parse(readFileSync(process.argv[2], 'utf8'))
if (!r.turns.at(-1)?.terminal || typeof r.passed !== 'boolean') {
  throw new Error('Incomplete session. Report it separately.')
}
const observations = r.turns.slice(0, -1)
console.log({
  task: r.task,
  driver: r.engine,
  passed: r.passed,
  decisions: observations.filter(t => t.request !== 'start').length,
  browserTokens: observations.reduce((sum, t) => sum + t.observationTokens, 0),
  elapsedMs: r.elapsedMs,
  budgetExceeded: r.budgetExceeded,
  buildChanged: r.buildChanged,
})
JS
```

Report all attempts, including failures. Include the Que commit from `git rev-parse HEAD` at the time of the run, model and reasoning setting, browser version, driver options and whether the final receipt matched. Separate results by setup. Browser tokens include the opening view. Report model usage from the model host separately.

Review the summary before posting. Keep raw reports, session identifiers, prompts and screenshots private.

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
