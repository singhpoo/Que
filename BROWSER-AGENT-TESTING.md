# Browser agent testing with Que

**How do you know whether an AI browser agent submitted an order?** Check the input it sent, the receipt the browser displayed and the number of orders the application recorded. Those three signals can disagree. A missing receipt can mean the order succeeded and the page failed to update.

[Que](README.md) is a Rust driver for browser automation in Chromium. Your model or script decides what to do. Que executes a batch, reports changes and can hold pending actions for review. The application or a separate grader tells you whether the task succeeded.

## Which tool should I use?

| Goal | Starting point | Who makes the decision? |
| --- | --- | --- |
| Give a browser agent a goal and have it choose actions | [Browser Use](https://github.com/browser-use/browser-use) | The agent runs a model loop and operates the browser. |
| Test whether your own agent follows a rule when the page changes | [Que and the evaluation harness](benchmarks/decisions/README.md) | Your agent chooses. Que can pause the batch and a separate grader checks the outcome. |
| Check a known flow across Chromium, Firefox and WebKit | [Playwright Test](https://playwright.dev/docs/browsers) | Your test specifies actions and assertions. [Playwright Test Agents](https://playwright.dev/docs/test-agents) can also plan, generate and repair tests. |
| Write Playwright automation in a Rust application | [playwright-rust](https://github.com/padamson/playwright-rust) | Your Rust code calls the Playwright API through the `playwright-rs` binding. |

### Que vs Browser Use

Choose Browser Use when you need an agent to carry out a task. Choose Que when you want to supply the decision logic and test how it behaves. For a fair evaluation, give each agent the same goal on a fresh copy of the app and grade the resulting orders. Que’s published comparisons cover Playwright. We have no head-to-head measurements for Browser Use.

### Que vs Playwright and Playwright Rust

Playwright’s [actionability checks](https://playwright.dev/docs/actionability) answer questions such as whether a button can receive a click. A checkout test can also read the price and decide whether to click. In Que you can submit several actions together and inspect a pause before deciding which actions should still run. The native Chromium driver connects directly to the browser. The Rust binding used in the [comparison](benchmarks/rust/README.md) uses the Playwright Node driver.

## How do I test a checkout without a model or a payment account?

The four [checkout tests](benchmarks/decisions/checkout.test.mjs) run a real Chromium browser against a disposable server on the loopback interface. The server counts purchase requests and records accepted orders in memory. No payment service, model or npm dependencies are involved.

From a [Que checkout](https://github.com/singhpoo/Que), use a Unix host with stable Rust supporting edition 2024, Node.js 20+ and a Chromium headless shell. Replace the browser path with yours.

```sh
sh build.sh --locked
export CHROMIUM_PATH="/absolute/path/to/chrome-headless-shell"
node --test benchmarks/decisions/checkout.test.mjs
```

| Test case | Browser observation | Buy requests | Orders |
| --- | --- | ---: | ---: |
| Quote stays at $52 | The receipt confirms the booking | 1 | 1 |
| Review changes the displayed price to $68 | The price assertion stops the batch before Buy | 0 | 0 |
| The server replaces the quote after the browser check | Buy reaches the server, which rejects the old quote | 1 | 0 |
| The page never shows the receipt | The receipt check times out after the server accepts the order | 1 | 1 |

All four cases must pass. The last two distinguish a failed purchase from a failed observation. In your own tests, obtain the count from your test application or a read-only order lookup. Keep that evidence separate from the agent’s description of its work.

## Will Que automatically stop a purchase if the price changes?

Que can pause on a new dialog or on [changes inside the result that owns a click](CONTROLS.md#review-a-changed-result). **The price can also appear outside that result.** In the second test the button stays put and the quote appears in a separate status. The batch checks the exact reviewed quote before clicking.

```text
click Review;expect status "Reviewed $52";click Buy
```

If the price rises to $68 and stays there, the check times out and Que holds the check and the Buy click. An exact price assertion is useful for this fixture. To enforce a spending limit, compare the reviewed amount in your host and have the application validate the current quote when accepting the order. The third test changes the server’s quote between the browser check and the click, without relying on a timer.

For a dialog that offers a new choice, run `node benchmarks/decisions/fare-demo.mjs`. The [fare demo](benchmarks/decisions/fare-demo.mjs) tries an over-budget purchase and an alternative route on separate pages. The grader rejects the first and accepts the second.

## Should the agent retry after a missing receipt?

Check the order first. In the last test, the batch is `click Buy;expect status "Booked $52"`. The [Node reply](NODE.md#results-and-errors) reports `dispatched: false` for the final read and `sentInputs: 1` for the batch. The Buy click ran. Canceling the outstanding check leaves the order in place.

If the outcome is unknown, record it as unknown and reconcile it before trying another write. Browser dispatch alone cannot guarantee exactly one order.

## How do I evaluate a model instead of a script?

Use the [agent evaluation protocol](benchmarks/decisions/README.md#run-one-agent-evaluation). Give a fresh agent the task goal and each browser observation. Keep the expected receipt and the fixture code hidden. The [grader](benchmarks/decisions/grade.mjs) scores the final status and rejects reloads and observed invalid submissions.

- **Task success** comes from the application. Count failed and incomplete runs alongside passes.
- **Decision count** measures how often the agent intervened. One decision can include several browser actions.
- **Browser tokens** measure the observations the adapter returned. Use the model host’s counters for total model usage.
- **Time** should include model decisions when reporting end-to-end agent latency. [Scripted browser timings](benchmarks/README.md#que-and-playwright-rust) cover a different question.

The [recorded agent comparison](benchmarks/decisions/RESULTS.md#final-round-with-both-options) illustrates the difference. Both drivers completed five tasks. Que sent fewer observation tokens, but its agent needed six decisions on the fare task against five for Playwright. A smaller observation does not guarantee fewer turns.

[Write a test for your app](TESTING.md#write-a-test-for-your-page) · [Inspect command delivery](NATIVE.md#interruption-policy) · [Share a reproducible evaluation](benchmarks/decisions/README.md#share-a-browser-agent-evaluation)
