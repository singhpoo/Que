"""Small asyncio client for the native Que worker protocol (Python 3.11+)."""
import asyncio
import json
import os
from pathlib import Path

BINARY = Path(__file__).resolve().parent / "bin/que"
_NATIVE_DEFAULT = object()


class BrowserError(RuntimeError):
    """Worker lifecycle or protocol error. Never retry an uncertain input."""


class AsyncBrowser:
    """One process, independently addressable workers, at most one call per worker.

    await run(worker, batch) returns the actual DONE, PAUSE or ERROR packet.
    If the awaiting task was cancelled, use recover(worker) for that same reply.
    No input, continuation or cancellation is sent automatically.
    """

    def __init__(self, workers=4, *, offline=False, strict=False, metrics=False, changes=False,
                 choices=_NATIVE_DEFAULT, feedback=True,
                 compact_tables=False, compact_results=False, pause_window_ms=0,
                 executable=BINARY, chromium=None,
                 stderr=asyncio.subprocess.DEVNULL):
        if type(workers) is not int or not 1 <= workers <= 16:
            raise ValueError("workers must be an integer from 1 to 16")
        self.workers = workers
        self._cmd = [executable, "--agent", "--workers", str(workers)]
        if offline:
            self._cmd.append("--offline")
        if strict:
            self._cmd.append("--strict")
        if changes:
            self._cmd.append("--changes")
        if type(compact_tables) is not bool:
            raise ValueError("compact_tables must be a bool")
        if compact_tables:
            self._cmd.append("--compact-tables")
        if type(compact_results) is not bool:
            raise ValueError("compact_results must be a bool")
        if compact_results:
            self._cmd.append("--compact-results")
        if type(feedback) is not bool:
            raise ValueError("feedback must be a bool")
        if not feedback:
            self._cmd.append("--no-feedback")
        if choices is True:
            self._cmd.append("--choices")
        elif choices is False:
            self._cmd.append("--no-choices")
        elif choices is not _NATIVE_DEFAULT:
            if not isinstance(choices, (list, tuple)) or not 1 <= len(choices) <= 6:
                raise ValueError("choices must be a bool or 1–6 dropdown names")
            for name in choices:
                if (not isinstance(name, str) or not name.strip() or '\0' in name
                        or len(name.encode("utf-16-le")) > 2400):
                    raise ValueError("invalid dropdown name")
                self._cmd.extend(["--choices-for", name])
        if type(pause_window_ms) is not int or not 0 <= pause_window_ms <= 250:
            raise ValueError("pause_window_ms must be an integer from 0 to 250")
        if pause_window_ms:
            self._cmd.extend(["--pause-window", str(pause_window_ms)])
        if metrics is True:
            self._cmd.append("--metrics")
        elif metrics == "tokens":
            self._cmd.append("--tokens")
        elif metrics is not False:
            raise ValueError("metrics must be True, False or 'tokens'")
        self._chromium = chromium
        if stderr in (asyncio.subprocess.PIPE, asyncio.subprocess.STDOUT):
            raise ValueError("stderr must be a file, None or DEVNULL")
        self._stderr = stderr
        self._p = self._reader = None
        self._next = 0
        self._slots = {}
        self._pending = {}
        self._canceled = set()
        self._closing = False

    async def __aenter__(self):
        if self._p is not None or self._closing:
            raise BrowserError("create a new AsyncBrowser for each run")
        env = os.environ.copy()
        if self._chromium:
            env["CHROMIUM_PATH"] = os.fspath(self._chromium)
        if not env.get("CHROMIUM_PATH"):
            raise BrowserError("provide chromium= or set CHROMIUM_PATH")
        self._p = await asyncio.create_subprocess_exec(
            *self._cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            env=env, stderr=self._stderr, limit=64 << 20,
        )
        self._reader = asyncio.create_task(self._read(), name="que replies")
        return self

    async def _read(self):
        problem = "driver exited before replying"
        try:
            async for raw in self._p.stdout:
                r = json.loads(raw)
                key = r["id"]
                worker, future = self._pending[key]
                if r["worker"] != worker or r["status"] not in {"DONE", "PAUSE", "ERROR"}:
                    raise BrowserError("unexpected worker reply")
                del self._pending[key]
                future.set_result(r)
        except (ValueError, LookupError, TypeError, BrowserError) as exc:
            problem = "invalid driver reply"
            self._p.stdin.close()
            raise BrowserError(problem) from exc
        finally:
            for _, future in self._pending.values():
                if not future.done():
                    future.set_exception(BrowserError(problem))
            self._pending.clear()

    def _check(self, worker):
        if type(worker) is not int or not 0 <= worker < self.workers:
            raise ValueError("invalid worker index")
        if self._closing or self._p is None:
            raise BrowserError("use an open AsyncBrowser context")

    async def run(self, worker, batch):
        """Send one batch. Busy slots fail locally to avoid queuing stale actions."""
        self._check(worker)
        if worker in self._slots:
            raise BrowserError("worker busy or canceled call needs recover()")
        if self._reader.done() or self._p.returncode is not None:
            raise BrowserError("driver stopped")
        if not isinstance(batch, str) or not batch.strip() or len(batch.encode()) > 65536:
            raise ValueError("batch must contain 1 to 65536 UTF-8 bytes")
        self._next += 1
        key = self._next
        request = dict(worker=worker, id=key, batch=batch)
        data = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        future = asyncio.get_running_loop().create_future()
        self._slots[worker] = future
        self._pending[key] = (worker, future)
        try:
            # No suspension between reserving the slot and writing one frame.
            self._p.stdin.write(data)
            await self._p.stdin.drain()
        except asyncio.CancelledError:
            self._canceled.add(worker)
            raise
        except (OSError, RuntimeError) as exc:
            self._canceled.add(worker)
            raise BrowserError("submission outcome unknown, use recover()") from exc
        return await self._receive(worker)

    async def _receive(self, worker):
        try:
            return await asyncio.shield(self._slots[worker])
        except asyncio.CancelledError:
            self._canceled.add(worker)
            raise
        finally:
            if worker not in self._canceled:
                self._slots.pop(worker, None)

    async def recover(self, worker):
        """Await a canceled call's original result. Does not send a new command."""
        self._check(worker)
        if worker not in self._canceled:
            raise BrowserError("no canceled call to recover")
        self._canceled.remove(worker)
        return await self._receive(worker)

    async def __aexit__(self, exc_type, exc, tb):
        self._closing = True
        self._p.stdin.close()
        failure = None
        try:
            # EOF drains accepted work, including 15s driver timeouts.
            async with asyncio.timeout(22):
                await self._reader
                await self._p.wait()
        except (TimeoutError, BrowserError, OSError) as error:
            failure = error
        finally:
            if self._p.returncode is None:
                try:
                    self._p.kill()
                except ProcessLookupError:
                    pass
                await self._p.stdout.read()
                await self._p.wait()
            for future in self._slots.values():
                if future.done() and not future.cancelled():
                    future.exception()
        if exc_type is None:
            if failure:
                raise BrowserError("driver did not shut down cleanly") from failure
            if self._canceled:
                raise BrowserError("unrecovered canceled calls at shutdown")
            if self._p.returncode:
                raise BrowserError("driver reported errors or unresolved pauses")
