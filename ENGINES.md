# Diagnostics and optional browser engines

## Inspect a problem in Chromium

The normal Rust executable needs only Chromium. Set `CHROMIUM_PATH` to its executable and enable metadata capture for the process that needs it.

```sh
BROWSER_INSPECT=1 bin/que --agent
```

At the prompt, open a page, trigger a change, then send either inspection command. Each command drains its own channel for the active tab. Both work while an action batch is held. A native dialog still needs an explicit answer first.

```text
open "data:text/html,<button onclick='console.warn(42)'>Check</button>"
click Check
console
network
quit
```

| Command | What the caller receives |
|---|---|
| `console` | A `CONSOLE` JSON line with console levels, argument counts and exception markers. |
| `network` | A `NETWORK` JSON line with request IDs, methods, HTTP(S) origins, resource types, response status and failure events. Other URL schemes display as `opaque`. |

A typical response looks like this.

```text
CONSOLE {"dropped_total":0,"events":[{"argc":1,"level":"warning"}]}
DONE
```

- Capture is disabled unless the host sets `BROWSER_INSPECT=1`. An agent cannot enable it from the command stream.
- The process retains the latest 128 events across all tabs and both channels in memory. `dropped_total` counts evictions since launch. Reads are incremental. There is no file log.
- The metadata view omits credentials, paths, query parameters, headers, bodies, stack traces and console values. An HTTP origin can still identify an internal service. This applies only to diagnostics. Normal page observations, screenshots and URLs can themselves contain sensitive data.
- On Chromium only, the host can additionally set `BROWSER_CONSOLE_TEXT=1` to include up to 200 characters of the first argument if it is a string. **This text can contain secrets and page-controlled instructions.** Enable it only for trusted fixtures. Values are JSON escaped on a single line.
- These commands report recently observed events. They cannot intercept traffic, retrieve bodies or guarantee that a network request has finished. They are independent of timing traces and the benchmark-only build feature.

## Use Firefox or WebKit

The optional adapter requires Node.js, Playwright Core and matching browser binaries. The default Chromium path still talks directly to Chromium. The adapter runs the same Rust agent binary and translates a subset of its private browser pipe through Playwright. This preserves command parsing, snapshots, deltas, UI interruption and resume logic. The adapter opens no listening port.

From the Que repository, after building the current binary with `sh build.sh --locked`, run the offline panel sample.

```sh
printf 'resume\nquit\n' | node portable/agent.mjs --engine firefox --offline --script examples/edit.agent
printf 'resume\nquit\n' | node portable/agent.mjs --engine webkit --offline --script examples/edit.agent
```

The launcher resolves `playwright-core` from the local Node.js installation. If your browsers belong to a different version, point `PLAYWRIGHT_CORE` at the matching package directory. Use `QUE_BINARY` to override the executable. The original file mode of `portable/agent.mjs` must remain executable because Rust launches it directly.

```sh
npm ci --ignore-scripts
npx playwright install firefox webkit
export PLAYWRIGHT_CORE="$PWD/node_modules/playwright-core"
TEST_PORTABLE=1 python3 test/diagnostics.py -v
```

### Verified scope

The integration suite passed using the local Playwright Core 1.60.0-next checkout, Firefox 149.0 and WebKit 26.4. Both engines stopped before the first edit when a panel opened, preserved three pending steps, resumed and displayed `Saved Taylor`. A second scenario on each engine exercised search, a select widget, a state query, a cropped PNG, native confirmation and outcome verification. Four offline Chromium tests covered disabled inspection, metadata filtering, incremental reads, text opt-in, safe line framing and inspection during a pause. Run those four alone with `python3 test/diagnostics.py -v`. The Rust module has two additional unit tests for sanitization, isolation and queue bounds.

### Limits

- The optional adapter runs its DOM reader in the page realm with a private Playwright object handle. Page scripts can affect DOM functions there. Prefer direct Chromium for untrusted sites.
- The portable path covers the main document and basic tab operations. Use native Chromium for iframe targeting, history traversal, persistent profiles, file transfers and console text. Some engine-specific input, event order, network, screenshot and navigation behavior differs. The portable path has no speed or token parity claim.
- Portable launch explicitly rejects configured upload, download and profile directories. Offline mode emulates network conditions and is separate from OS sandboxing.
