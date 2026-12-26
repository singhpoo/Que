# Session, file and navigation commands

Use the [agent protocol](NATIVE.md) with a Chromium executable set in `CHROMIUM_PATH`.
The host can opt into a persistent profile, file uploads and downloads independently.
By default the profile is disposable and both file transfer commands are disabled. On macOS the native driver launches disposable profiles with Chromium’s `--use-mock-keychain` test flag. A persistent profile keeps its normal browser storage settings.

| Environment variable | What it enables |
|---|---|
| `BROWSER_PROFILE` | A dedicated Chromium user data directory reused across launches. Start one process per directory. Chromium decides which cookies and site data persist. |
| `BROWSER_UPLOADS` | An existing directory containing files that the host has approved for upload. Every ordinary file directly inside this directory may be sent to a website. |
| `BROWSER_DOWNLOADS` | A dedicated output directory for Chromium downloads. Files are saved automatically after the site starts a download. |

Use separate absolute directories without nesting. The driver creates the profile
and download directories when they do not exist. Keep the upload directory under
trusted host control throughout the session. Leave the browser's own user profile
alone and create a separate agent profile. Treat downloaded files as untrusted.
The directory checks apply to these commands. They do not sandbox the browser
or restrict the URLs an agent can open.

## Example

Assume the host has staged `receipt.pdf` inside `BROWSER_UPLOADS`, granted a
download directory and opened a page containing a labeled file control.

```text
upload Evidence receipt.pdf
click Export
downloads statement.csv
```

Send each line after the prior batch finishes. A newly opened review panel will
pause execution. Inspect the returned rows and resume or cancel before sending
another action. The `downloads` command also works during a pause.

| Command | Result |
|---|---|
| `upload ref file [file ...]` | Select up to 32 files on a live, enabled file input. Multiple files require the HTML `multiple` attribute. Use a basename such as `"signed copy.pdf"`. Directories, symlinks and paths are rejected. The site controls submission. |
| `downloads` | List new ordinary files in the output directory as JSON, with names and byte counts. The list skips existing filenames, dotfiles and Chromium partial files. Use a directory reserved for this process. |
| `downloads filename` | Wait up to three seconds for the requested new file, returning the list or a `download_timeout` pause. A large transfer can outlast this check. Inspect again with `downloads`. |
| `url` and `title` | Read the URL and document title of the selected document as JSON strings. |
| `back`, `forward` and `reload` | Start a batch in the main document. Que returns a fresh snapshot and pauses before any queued input, even on a normal reload. A missing history entry pauses with `no_history`. |
| `image x y width height` | Return a PNG region in CSS pixels relative to the selected viewport. Use integer coordinates and positive dimensions, with an area up to 2.5 million CSS pixels. |

Native Chromium reloads check the main document's loader before dispatch. Que waits up to 10 seconds for a newer main-frame commit with a different loader and its matching `load` event. A dialog can interrupt the wait. A child frame, a previous document, or another worker finishing cannot satisfy it. A competing top-level navigation can still win. Page load alone does not prove an application has hydrated or saved a change.

### When a page redirects Back or Forward

In native Chromium, a fresh agent worker starts on an internal blank page. At the first real page, `back` pauses with `no_history` before sending a move to that internal entry. Use `cancel` to discard the held batch. The current page and any Forward destination stay available. Explicitly opened blank pages remain valid destinations. This guard is specific to the worker's startup entry. It does not constrain navigation to a particular site or origin.

A page can change history in a `popstate` handler, even while keeping the same document. After sending `back` or `forward` once, Que checks the destination. If Chromium temporarily reports an inactive page while switching renderers, Que can retry the status read. It never resends the move. When Que observes a different entry or a replaced destination, it returns the current view and pauses with `navigation`, even for a standalone move.

Inspect `full` and then `url`, and `cancel` if the destination changed. A page can still navigate after the reply. After `outcome_unknown`, check `full` and `url` before deciding what to do. Sending another `back` can skip the page you wanted.

### When an app returns to the startup page

Clicking a page's Back button runs the site's own code. It can traverse history even when Que would hold a direct `back`. A native Chromium worker reports `startupBlank: true` when it confirms a return to the exact internal entry with a Forward destination. A `navigation` pause also prints `HISTORY startup_blank`. Opening `about:blank` on purpose or visiting another blank entry does not set this flag.

Keep any site restrictions in place. Inspect `full` and then `url`. Discard the previous plan with `cancel`. If the next destination is known and permitted, a separate `forward` can return to it. Recheck the page and any prior edits before acting. Que never sends a recovery move automatically. Missing confirmation leaves the field absent, so keep checking the destination.

Chromium can interrupt an observation during a document swap. For a navigation or closure error on that read, Que waits up to 250 ms for a different main document on the same live session. It can then observe the replacement and pause. It never replays the input. An unconfirmed swap still leaves an uncertain outcome.

Prefer a standalone history command. When `reload;click Save` pauses with `navigation`, verify the destination and the record first. The click remains pending. Use `cancel` and obtain fresh references when the document changed. Resume only if the proposed operation is still appropriate. When `open URL` has a later input in its batch, Que checks the final URL against the requested destination. A redirect holds that input for review. Standalone opens can follow redirects normally. URL equality alone cannot establish the identity of a record.

Use `quit` to close Chromium cleanly and allow profile data to flush. Run
`python3 test/workflow.py -v` to test these commands offline against local
fixtures. Set `QUE_BINARY` to test a particular build.
