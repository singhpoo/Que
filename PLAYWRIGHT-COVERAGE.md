# Que vs Playwright for computer use

This guide maps the public Que `--agent` interface to Playwright 1.64.1 for JavaScript. The commands have their own syntax, return values and timing. See [the benchmark guide](benchmarks/README.md) for the tested workloads.

For a choice between an agent, a browser driver and a test runner, see [Que, Browser Use, Playwright and playwright-rust](BROWSER-AGENT-TESTING.md#which-tool-should-i-use).

## What an agent can do today

| Task | Que commands | Limits |
|---|---|---|
| Start and navigate | Launch the executable, `open URL`, `quit` | Chromium defaults to a disposable session. Use `back`, `forward`, `reload`, `url` or `title`. Set `BROWSER_PROFILE` at launch to retain site data. |
| Read the page | `observe`, `full`, `text ref`, `open URL viewport` | Initial snapshot, then changed rows. Exact rendered text is available by reference. The compact view falls back to the viewport for pages over 4,096 rows. |
| See pixels | `image`, `image ref` | Viewport or node crop as base64 PNG. Use `image x y width height` for cropped regions. No full-page or JPEG output. |
| Measure and resize | `viewport`, `resize width height` | Read the selected document. Resize the active tab in the main frame at scale 1. No mobile device profiles. |
| Identify a control | Use a numeric reference or unique exact control name | Use `find` with role, name, substring, text, label, test ID or attribute filters and `get` for state and a box. Limited to the rendered index. |
| Target a control | `click ref`, `hover ref` | Basic left click and hover with hit testing and automatic scrolling when needed. `dblclick`, `rightclick`, keyboard modifiers, `check` and `uncheck` are supported. |
| Use coordinates | `point x y`, `move x y`, `drag x y x2 y2`, `wheel x y dx dy` | Viewport CSS pixels. One continuous left drag. Use `down`, `move`, `up` for holds or `drag ref ref` between visible targets. |
| Edit text | `fill ref text`, `fill ref ""`, `type text`, `press key` | Replace, clear, insert into the focused field, or send a single key. Text insertion does not generate individual key events. Use `press Ctrl+a`, `keydown`, `keyup`, `focus`, `blur` and `selecttext`. |
| Fill multiple controls | `form ref text ref text` | Runs guarded fills in order. Can stop partway. |
| Operate widgets | `options ref`, `select ref label`, `choose ref query`, `date ref YYYY-MM-DD`, `set ref number` | Inspect or filter native single-select labels, choose one enabled label, operate an associated ARIA or jQuery UI autocomplete, a native or jQuery UI date, or a native range. `fill` and `form` also support native date, month, week, time and local date-time fields. |
| Read a table | `row tableRef text` | Requires one matching row with an exact cell name. |
| Verify an outcome | `expect [role] name` | Visible exact match for up to two seconds. `wait` adds hidden, state, URL, load and timed conditions. No network response wait. |
| Handle JavaScript dialogs | `accept [text]`, `dismiss` | Dialog type and message appear on interruption. Supports prompts, alerts and confirmations. For a popup use `tabs` and `tab N`. |
| Control a batch | `resume`, `cancel` | Held steps stay in memory. Resuming rechecks the revision. Cancel discards pending steps and leaves completed actions in place. |

See [the context guide](NATIVE.md#tabs-and-frames) for `newtab`, `closetab`, `frames` and `frame`. [File operations](WORKFLOW.md) and [event inspection](ENGINES.md) require explicit host settings.

**The agent-specific behavior** is that a batch can stop on newly interactive UI, a blocking dialog, a popup attempt, an ambiguous target or stale state. The caller receives the change before deciding whether to continue. Detection is heuristic. A delayed update can arrive after an action finishes. The caller supplies the model loop.

## Parallel sessions and observation size

Use [workers](PARALLEL.md) for isolated contexts that can advance concurrently. Use `open URL dom brief` for a sampled initial view and [timed finds](CONTROLS.md) to wait for a specific control. A pause can carry both a query result and a new panel. Check the remaining steps before resuming.

## Playwright method inventory

The following tables group methods by the interface that declares them in the type definitions in `node_modules/playwright-core/types/types.d.ts` after `npm ci`. Overloads appear once. Properties, inherited duplicates and Playwright Test assertions are excluded. For example, look under Mouse for methods accessed via `page.mouse`. The list includes legacy methods so existing scripts can be checked.

- **Basic** means Que exposes the everyday action. Options, return objects and timing guarantees can differ.
- **Partial** means Que has a narrower command, automatic behavior, snapshot information or a multi-step workaround. For example, `find` searches the current rendered index. `isVisible` cannot reliably be inferred from a missing row.
- **Missing** means there is no corresponding public operation on that interface. The driver exposes commands and references in place of persistent Playwright objects.

### Page

| Coverage | Methods |
|---|---|
| Basic | `bringToFront()`, `check()`, `click()`, `dblclick()`, `fill()`, `focus()`, `goBack()`, `goForward()`, `goto()`, `hover()`, `reload()`, `screenshot()`, `title()`, `uncheck()`, `url()`, `waitForTimeout()` |
| Partial | `ariaSnapshot()`, `clearConsoleMessages()`, `close()`, `consoleMessages()`, `dragAndDrop()`, `frame()`, `frameLocator()`, `frames()`, `getByAltText()`, `getByLabel()`, `getByPlaceholder()`, `getByRef()`, `getByRole()`, `getByTestId()`, `getByText()`, `getByTitle()`, `innerText()`, `inputValue()`, `isChecked()`, `isDisabled()`, `isEditable()`, `isEnabled()`, `isHidden()`, `isVisible()`, `mainFrame()`, `pageErrors()`, `press()`, `requests()`, `selectOption()`, `setChecked()`, `setInputFiles()`, `setViewportSize()`, `textContent()`, `type()`, `viewportSize()`, `waitForLoadState()`, `waitForSelector()`, `waitForURL()` |
| Missing | `$()`, `$$()`, `$$eval()`, `$eval()`, `addInitScript()`, `addListener()`, `addLocatorHandler()`, `addScriptTag()`, `addStyleTag()`, `ariaSnapshotJSON()`, `cancelPickLocator()`, `clearPageErrors()`, `content()`, `context()`, `dispatchEvent()`, `emulateMedia()`, `evaluate()`, `evaluateHandle()`, `exposeBinding()`, `exposeFunction()`, `getAttribute()`, `hideHighlight()`, `innerHTML()`, `isClosed()`, `locator()`, `off()`, `on()`, `once()`, `opener()`, `pause()`, `pdf()`, `pickLocator()`, `prependListener()`, `removeAllListeners()`, `removeListener()`, `removeLocatorHandler()`, `requestGC()`, `route()`, `routeFromHAR()`, `routeWebSocket()`, `setContent()`, `setDefaultNavigationTimeout()`, `setDefaultTimeout()`, `setExtraHTTPHeaders()`, `tap()`, `unroute()`, `unrouteAll()`, `video()`, `waitForEvent()`, `waitForFunction()`, `waitForNavigation()`, `waitForRequest()`, `waitForResponse()`, `workers()` |

`open` always goes first in a batch. `quit` closes the entire session. A Que reference is valid only in Que. Window-open attempts interrupt execution. List and select the tab explicitly.

### Locator

| Coverage | Methods |
|---|---|
| Basic | `blur()`, `boundingBox()`, `check()`, `clear()`, `click()`, `dblclick()`, `fill()`, `focus()`, `hover()`, `screenshot()`, `selectText()`, `uncheck()` |
| Partial | `all()`, `ariaSnapshot()`, `count()`, `dragTo()`, `filter()`, `first()`, `frameLocator()`, `getByAltText()`, `getByLabel()`, `getByPlaceholder()`, `getByRole()`, `getByTestId()`, `getByText()`, `getByTitle()`, `innerText()`, `inputValue()`, `isChecked()`, `isDisabled()`, `isEditable()`, `isEnabled()`, `isHidden()`, `isVisible()`, `nth()`, `press()`, `scrollIntoViewIfNeeded()`, `selectOption()`, `setChecked()`, `setInputFiles()`, `textContent()`, `type()`, `visible()`, `waitFor()`, `within()` |
| Missing | `allInnerTexts()`, `allTextContents()`, `and()`, `ariaSnapshotJSON()`, `contentFrame()`, `describe()`, `description()`, `dispatchEvent()`, `drop()`, `elementHandle()`, `elementHandles()`, `evaluate()`, `evaluateAll()`, `evaluateHandle()`, `getAttribute()`, `hideHighlight()`, `highlight()`, `innerHTML()`, `last()`, `locator()`, `normalize()`, `or()`, `page()`, `pressSequentially()`, `tap()`, `toString()`, `waitForFunction()` |

An exact name or ID can target an action. `expect` can check role and name. Neither creates a reusable locator. Coordinate dragging needs known positions. Targeting can scroll automatically.

### Keyboard

| Coverage | Methods |
|---|---|
| Basic | `down()`, `insertText()`, `press()`, `up()` |
| Partial | `type()` |

For `press`, supported keys include single characters, Enter, Tab, Backspace, Escape, the four arrows, Home, End, Delete, PageUp and PageDown. Use a literal space for Space. Repeated single-key commands can approximate typing.

### Mouse

| Coverage | Methods |
|---|---|
| Basic | `click()`, `down()`, `move()`, `up()`, `wheel()` |
| Partial | `dblclick()` |

### Touchscreen

| Coverage | Methods |
|---|---|
| Missing | `tap()` |

### Dialog

| Coverage | Methods |
|---|---|
| Basic | `accept()`, `dismiss()`, `message()`, `type()` |
| Missing | `defaultValue()`, `page()` |

The pause includes the kind and message. The caller must choose how to answer.

### FileChooser

| Coverage | Methods |
|---|---|
| Missing | `element()`, `isMultiple()`, `page()`, `setFiles()` |

### Download

| Coverage | Methods |
|---|---|
| Partial | `path()`, `saveAs()`, `suggestedFilename()` |
| Missing | `cancel()`, `createReadStream()`, `delete()`, `failure()`, `page()`, `url()` |

### BrowserType

| Coverage | Methods |
|---|---|
| Basic | `launch()` |
| Partial | `launchPersistentContext()` |
| Missing | `connect()`, `connectOverCDP()`, `executablePath()`, `launchServer()`, `name()` |

Chromium can reuse a dedicated profile. The optional Firefox and WebKit bridge uses Playwright Core. Existing running browsers cannot be attached.

### Browser

| Coverage | Methods |
|---|---|
| Basic | `close()` |
| Partial | `newContext()`, `newPage()` |
| Missing | `addListener()`, `bind()`, `browserType()`, `contexts()`, `isConnected()`, `newBrowserCDPSession()`, `off()`, `on()`, `once()`, `prependListener()`, `removeAllListeners()`, `removeListener()`, `startTracing()`, `stopTracing()`, `unbind()`, `version()` |

New tabs share the initial browser context.

### BrowserContext

| Coverage | Methods |
|---|---|
| Basic | `newPage()`, `pages()` |
| Partial | `close()`, `setOffline()` |
| Missing | `addCookies()`, `addInitScript()`, `addListener()`, `backgroundPages()`, `browser()`, `clearCookies()`, `clearPermissions()`, `cookies()`, `exposeBinding()`, `exposeFunction()`, `grantPermissions()`, `isClosed()`, `newCDPSession()`, `off()`, `on()`, `once()`, `prependListener()`, `removeAllListeners()`, `removeListener()`, `route()`, `routeFromHAR()`, `routeWebSocket()`, `serviceWorkers()`, `setDefaultNavigationTimeout()`, `setDefaultTimeout()`, `setExtraHTTPHeaders()`, `setGeolocation()`, `setHTTPCredentials()`, `setStorageState()`, `storageState()`, `unroute()`, `unrouteAll()`, `waitForEvent()` |

Offline mode is a startup flag. Session state and permissions are unavailable as agent commands. Viewport size is a per-tab command.

### Frame

| Coverage | Methods |
|---|---|
| Partial | `check()`, `childFrames()`, `click()`, `dblclick()`, `dragAndDrop()`, `fill()`, `focus()`, `getByAltText()`, `getByLabel()`, `getByPlaceholder()`, `getByRole()`, `getByTestId()`, `getByText()`, `getByTitle()`, `hover()`, `innerText()`, `inputValue()`, `isChecked()`, `isDisabled()`, `isEditable()`, `isEnabled()`, `isHidden()`, `isVisible()`, `name()`, `press()`, `selectOption()`, `setChecked()`, `setInputFiles()`, `textContent()`, `title()`, `type()`, `uncheck()`, `url()`, `waitForLoadState()`, `waitForSelector()`, `waitForTimeout()`, `waitForURL()` |
| Missing | `$()`, `$$()`, `$$eval()`, `$eval()`, `addScriptTag()`, `addStyleTag()`, `content()`, `dispatchEvent()`, `evaluate()`, `evaluateHandle()`, `frameElement()`, `frameLocator()`, `getAttribute()`, `goto()`, `innerHTML()`, `isDetached()`, `locator()`, `page()`, `parentFrame()`, `setContent()`, `tap()`, `waitForFunction()`, `waitForNavigation()` |

Use `frames` then `frame N` for nested frames in native Chromium. The list includes parent IDs and linked out-of-process targets. Positive axis-aligned scaling and translation are supported. Rotation, reflections, skew and perspective remain outside coverage. Re-list after replacement. See the [portal benchmark](benchmarks/README.md).

### FrameLocator

| Coverage | Methods |
|---|---|
| Partial | `first()`, `getByAltText()`, `getByLabel()`, `getByPlaceholder()`, `getByRole()`, `getByTestId()`, `getByText()`, `getByTitle()`, `nth()` |
| Missing | `frameLocator()`, `last()`, `locator()`, `owner()` |

### ElementHandle

| Coverage | Methods |
|---|---|
| Basic | `boundingBox()`, `check()`, `click()`, `dblclick()`, `fill()`, `focus()`, `hover()`, `screenshot()`, `selectText()`, `uncheck()` |
| Partial | `contentFrame()`, `innerText()`, `inputValue()`, `isChecked()`, `isDisabled()`, `isEditable()`, `isEnabled()`, `isHidden()`, `isVisible()`, `press()`, `scrollIntoViewIfNeeded()`, `selectOption()`, `setChecked()`, `setInputFiles()`, `textContent()`, `type()`, `waitForElementState()`, `waitForSelector()` |
| Missing | `$()`, `$$()`, `$$eval()`, `$eval()`, `dispatchEvent()`, `getAttribute()`, `innerHTML()`, `ownerFrame()`, `tap()` |

These action matches apply to Que references. There is no object handle or inherited JavaScript evaluation API.

### WebStorage

| Coverage | Methods |
|---|---|
| Missing | `clear()`, `getItem()`, `items()`, `removeItem()`, `setItem()` |

### Other Playwright interfaces

These interfaces have no direct public Que objects. `console` and `network` expose a limited metadata stream. They include developer tools and platform-specific features outside ordinary browser computer use. The optional Que timing CSV records CDP performance and does not implement Playwright tracing. The agent command language deliberately excludes arbitrary JavaScript execution.

| Interface | Missing methods |
|---|---|
| APIRequest | `newContext()` |
| APIRequestContext | `addCookies()`, `clearCookies()`, `cookies()`, `delete()`, `dispose()`, `fetch()`, `get()`, `head()`, `patch()`, `post()`, `put()`, `storageState()` |
| APIResponse | `body()`, `dispose()`, `headers()`, `headersArray()`, `json()`, `ok()`, `securityDetails()`, `serverAddr()`, `status()`, `statusText()`, `text()`, `timing()`, `url()` |
| Android | `connect()`, `devices()`, `launchServer()`, `setDefaultTimeout()` |
| AndroidDevice | `addListener()`, `close()`, `drag()`, `fill()`, `fling()`, `info()`, `installApk()`, `launchBrowser()`, `longTap()`, `model()`, `off()`, `on()`, `once()`, `open()`, `pinchClose()`, `pinchOpen()`, `prependListener()`, `press()`, `push()`, `removeListener()`, `screenshot()`, `scroll()`, `serial()`, `setDefaultTimeout()`, `shell()`, `swipe()`, `tap()`, `wait()`, `waitForEvent()`, `webView()`, `webViews()` |
| AndroidInput | `drag()`, `press()`, `swipe()`, `tap()`, `type()` |
| AndroidSocket | `addListener()`, `close()`, `off()`, `on()`, `once()`, `prependListener()`, `removeListener()`, `write()` |
| AndroidWebView | `addListener()`, `off()`, `on()`, `once()`, `page()`, `pid()`, `pkg()`, `prependListener()`, `removeListener()` |
| BrowserServer | `addListener()`, `close()`, `kill()`, `off()`, `on()`, `once()`, `prependListener()`, `process()`, `removeListener()`, `wsEndpoint()` |
| CDPSession | `addListener()`, `detach()`, `off()`, `on()`, `once()`, `prependListener()`, `removeListener()`, `send()` |
| Clock | `fastForward()`, `install()`, `pauseAt()`, `resume()`, `runFor()`, `setFixedTime()`, `setSystemTime()` |
| ConnectOverCDPTransport | `close()`, `send()` |
| ConsoleMessage | `args()`, `location()`, `page()`, `text()`, `timestamp()`, `type()`, `worker()` |
| Coverage | `startCSSCoverage()`, `startJSCoverage()`, `stopCSSCoverage()`, `stopJSCoverage()` |
| Credentials | `create()`, `delete()`, `get()`, `install()` |
| Debugger | `addListener()`, `next()`, `off()`, `on()`, `once()`, `pausedDetails()`, `prependListener()`, `removeListener()`, `requestPause()`, `resume()`, `runTo()` |
| Disposable | `dispose()` |
| Electron | `launch()` |
| ElectronApplication | `addListener()`, `browserWindow()`, `close()`, `context()`, `evaluate()`, `evaluateHandle()`, `firstWindow()`, `off()`, `on()`, `once()`, `prependListener()`, `process()`, `removeListener()`, `waitForEvent()`, `windows()` |
| JSHandle | `asElement()`, `dispose()`, `evaluate()`, `evaluateHandle()`, `getProperties()`, `getProperty()`, `jsonValue()` |
| Logger | `isEnabled()`, `log()` |
| Request | `allHeaders()`, `existingResponse()`, `failure()`, `frame()`, `headerValue()`, `headers()`, `headersArray()`, `isNavigationRequest()`, `method()`, `postData()`, `postDataBuffer()`, `postDataJSON()`, `redirectedFrom()`, `redirectedTo()`, `resourceType()`, `response()`, `serviceWorker()`, `sizes()`, `timing()`, `url()` |
| Response | `allHeaders()`, `body()`, `finished()`, `frame()`, `fromServiceWorker()`, `headerValue()`, `headerValues()`, `headers()`, `headersArray()`, `httpVersion()`, `json()`, `ok()`, `request()`, `securityDetails()`, `serverAddr()`, `status()`, `statusText()`, `text()`, `url()` |
| Route | `abort()`, `continue()`, `fallback()`, `fetch()`, `fulfill()`, `request()` |
| Screencast | `hideActions()`, `hideOverlays()`, `showActions()`, `showChapter()`, `showOverlay()`, `showOverlays()`, `start()`, `stop()` |
| Selectors | `register()`, `setTestIdAttribute()` |
| Tracing | `group()`, `groupEnd()`, `start()`, `startChunk()`, `startHar()`, `stop()`, `stopChunk()`, `stopHar()` |
| Video | `delete()`, `path()`, `saveAs()` |
| WebError | `error()`, `location()`, `page()` |
| WebMCP | `callTool()`, `tools()` |
| WebSocket | `addListener()`, `isClosed()`, `off()`, `on()`, `once()`, `prependListener()`, `removeListener()`, `url()`, `waitForEvent()` |
| WebSocketRoute | `close()`, `connectToServer()`, `onClose()`, `onMessage()`, `protocols()`, `send()`, `url()` |
| Worker | `addListener()`, `evaluate()`, `evaluateHandle()`, `off()`, `on()`, `once()`, `prependListener()`, `removeListener()`, `url()`, `waitForEvent()` |

## Evidence

- [Que command guide](NATIVE.md), [parser and pause handling](src/agent.rs), [Chromium input and navigation](src/main.rs), [snapshot reader](src/surface.js) and [widgets](src/semantic.js)
- Playwright’s [Page](https://playwright.dev/docs/api/class-page), [Locator](https://playwright.dev/docs/api/class-locator), [Mouse](https://playwright.dev/docs/api/class-mouse) and [Keyboard](https://playwright.dev/docs/api/class-keyboard) references describe the upstream behavior. The installed declarations determine the method names here.
