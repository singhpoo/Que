"""Compare independent Python asyncio sessions on one Chromium per arm.

Use an absolute CHROMIUM_PATH pointing at the same isolated headless shell.
Runs fixed local transactions. No model, external site or payment.
"""
import argparse
import asyncio
import csv
from contextlib import asynccontextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import sys
from time import perf_counter_ns

from rustwright import _rustwright, backend_marker
from rustwright.async_api import async_playwright

ROOT = Path(os.environ.get("QUE_ROOT", Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(ROOT))
from que import AsyncBrowser

PAGE = b"""<!doctype html><meta charset=utf-8>
<title>Order desk</title>
<label>Reference <input id=code autocomplete=off></label>
<button id=review>Review</button>
<aside aria-label="Order review" hidden><button id=approve></button></aside>
<output>Ready</output>
<script>
const slot = location.pathname.slice(1), storageKey = "order-session";
let crossed = localStorage.getItem(storageKey) !== null;
localStorage.setItem(storageKey,slot);
window.addEventListener("storage", () => crossed = true);
const code = document.querySelector("input"), panel = document.querySelector("aside");
const approve = document.querySelector("#approve"), receipt = document.querySelector("output");
let reviews = 0, approvals = 0, edits = 0, next = "";
code.oninput = () => ++edits;
document.querySelector("#review").onclick = () => {
  ++reviews;
  next = code.value;
  const open = () => {
    approve.textContent = "Approve " + next;
    panel.hidden = false;
  };
  if (next.startsWith("D")) setTimeout(open, 24);
  else open();
};
approve.onclick = () => {
  ++approvals;
  const id = localStorage.getItem(storageKey);
  receipt.textContent = [crossed || id !== slot || code.value !== next ? "Invalid" : "Saved",
                         id, next, edits, reviews, approvals].join(" ");
  panel.hidden = true;
  code.value = "";
};
</script>"""


async def serve(reader, writer):
    try:
        await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 8)
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                     b"Cache-Control: no-store\r\nConnection: close\r\nContent-Length: "
                     + str(len(PAGE)).encode() + b"\r\n\r\n" + PAGE)
        await writer.drain()
    except (TimeoutError, ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()


def check(result, sent=None):
    if result["status"] != "DONE" or (sent is not None and result.get("sentInputs") != sent):
        raise RuntimeError(str(result)[:850])


@asynccontextmanager
async def que_arm(count, origin, browser, binary, split):
    async with AsyncBrowser(count, strict=True, chromium=browser, executable=binary) as q:
        opened = await asyncio.gather(*[
            q.run(i, "open " + json.dumps(f"{origin}/w{i}")) for i in range(count)
        ])
        for item in opened:
            check(item)

        async def job(i, ref, saved):
            script = (f'fill Reference {ref};click Review;expect-ui panel "Order review";'
                      f'expect-ui button "Approve {ref}" enabled wait 2000;'
                      f'click "Approve {ref}";expect status "{saved}"')
            if not split:
                check(await q.run(i, script), 3)
                return ()
            stages = []
            for batch, writes in [(f'fill Reference {ref}', 1),
                                  ('click Review;expect-ui panel "Order review";'
                                   f'expect-ui button "Approve {ref}" enabled wait 2000', 1),
                                  (f'click "Approve {ref}"', 1),
                                  (f'expect status "{saved}"', 0)]:
                start = perf_counter_ns()
                check(await q.run(i, batch), writes)
                stages.append(micros(start))
            return stages

        yield job


@asynccontextmanager
async def rustwright_arm(count, origin, browser, _binary, split):
    async with async_playwright() as pw:
        chromium = await pw.chromium.launch(executable_path=browser, headless=True)
        try:
            contexts = [await chromium.new_context() for _ in range(count)]
            pages = [await context.new_page() for context in contexts]
            await asyncio.gather(*[
                page.goto(f"{origin}/w{i}", wait_until="load", timeout=10000)
                for i, page in enumerate(pages)
            ])
            async def job(i, ref, saved):
                page = pages[i]
                if split:
                    start = perf_counter_ns()
                await page.get_by_role("textbox", name="Reference", exact=True).fill(ref, timeout=2000)
                if split:
                    edited = perf_counter_ns()
                await page.get_by_role("button", name="Review", exact=True).click(timeout=2000)
                if split:
                    review = perf_counter_ns()
                await page.get_by_role("button", name="Approve " + ref, exact=True).click(timeout=2000)
                if split:
                    approve = perf_counter_ns()
                await page.get_by_text(saved, exact=True).wait_for(state="visible", timeout=2000)
                if split:
                    stamps = (start, edited, review, approve, perf_counter_ns())
                    return tuple((b - a + 500) // 1000 for a, b in zip(stamps, stamps[1:]))
                return ()

            yield job
        finally:
            await chromium.close()


ARMS = {"que": que_arm, "rustwright": rustwright_arm}
FIELDS = "pair,position,workers,delay_ms,engine,worker,job,latency_us,elapsed_us".split(",")


def micros(start):
    return max(1, (perf_counter_ns() - start + 500) // 1000)


async def measure(job, count, iterations, delay, offset):
    async def worker(i):
        rows = []
        for seq in range(1, iterations + 1):
            n = offset + seq
            ref = f"{'D' if delay else 'I'}{i}r{n}"
            receipt = f"Saved w{i} {ref} {n} {n} {n}"
            start = perf_counter_ns()
            timings = await job(i, ref, receipt)
            rows.append((i, seq, micros(start), timings))
        return rows
    start = perf_counter_ns()
    results = await asyncio.gather(*(worker(i) for i in range(count)))
    elapsed = micros(start)
    return elapsed, [record for records in results for record in records]


async def run(args, browser, binary):
    marker = backend_marker()
    if marker['python_playwright_driver'] or marker['transport'] != 'raw-cdp':
        raise RuntimeError('Requires native Rustwright')
    for name, path in [("que", binary), ("rustwright", _rustwright.__file__)]:
        print(name, hashlib.sha256(Path(path).read_bytes()).hexdigest(), flush=True)
    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    origin = "http://127.0.0.1:" + str(server.sockets[0].getsockname()[1])
    async with server:
        with open(args.output, "x", encoding="utf-8", newline="") as f:
            csvout = csv.writer(f, lineterminator="\n")
            csvout.writerow(FIELDS + (["edit_us", "review_us", "approve_us", "receipt_us"] if args.split else []))
            for pair in range(1, args.pairs + 1):
                counts = args.workers if pair % 2 else args.workers[::-1]
                arms = list(ARMS) if pair % 2 else list(ARMS)[::-1]
                for count in counts:
                    for pos, engine in enumerate(arms, 1):
                        async with ARMS[engine](count, origin, browser, binary, args.split) as job:
                            offset = 0
                            for delay in ([0, 24] if pair % 4 in (1, 2) else [24, 0]):
                                await measure(job, count, 2, delay, offset)
                                offset += 2
                                elapsed, rows = await measure(job, count, args.jobs, delay, offset)
                                offset += args.jobs
                                for worker, seq, latency, timings in rows:
                                    csvout.writerow([pair, pos, count, delay, engine, worker, seq,
                                                     latency, elapsed, *timings])
                                f.flush()
                                times = sorted(latency / 1000 for _, _, latency, _ in rows)
                                print(f"{pair} {engine} {count}w +{delay}ms | {len(rows)} passed | "
                                      f"{1e6*len(rows)/elapsed:.1f}/s | "
                                      f"p50 {statistics.median(times):.2f} "
                                      f"p95 {times[math.ceil(len(rows)*.95)-1]:.2f} ms", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output")
    parser.add_argument("--workers", nargs="+", type=int, choices=range(1, 17), default=[1, 4, 8, 16])
    parser.add_argument("--jobs", type=int, default=32)
    parser.add_argument("--split", action="store_true",
                        help="Issue four Que requests per job and time each call in both drivers")
    parser.add_argument("--pairs", type=int, default=4)
    args = parser.parse_args()
    if min(args.jobs, args.pairs) < 1 or len(set(args.workers)) != len(args.workers):
        parser.error("Use positive counts and distinct worker settings")
    asyncio.run(run(args, os.environ["CHROMIUM_PATH"], os.environ.get("QUE_BINARY", ROOT / "bin/que")))
