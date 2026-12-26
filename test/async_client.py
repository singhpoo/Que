"""Async client checks with controlled ordering, no wall-clock speed assertions."""
import asyncio
import json
import re
import sys
import unittest
from urllib.parse import quote

import native

sys.path.insert(0, str(native.ROOT))
from que import AsyncBrowser, BrowserError


def page(body):
    return "open data:text/html," + quote(body)


class Client(unittest.IsolatedAsyncioTestCase):
    async def test_default_feedback_with_no_separate_row_stream(self):
        with self.assertRaises(ValueError):
            AsyncBrowser(1, feedback=1)
        async with AsyncBrowser(2, offline=True) as b:
            async def work(w):
                initial = await b.run(w, page(f"""<select aria-label=Service>
                    <option>Choose</option><option value=private>Visit {w}</option></select>
                    <button aria-pressed=false>Size</button>
                    <aside aria-label="Basket {w}" style="position:fixed;inset:0">
                    <button>Close</button></aside>"""))
                self.assertNotIn("changes", initial)
                self.assertNotIn("private", json.dumps(initial))
                self.assertEqual(initial["feedback"]["menus"][0]["choices"], ["Choose", f"Visit {w}"])
                blocked = await b.run(w, "click Size;click Close")
                self.assertEqual((blocked["reason"], blocked["sentInputs"]), ("occluded", 0))
                item = blocked["feedback"]["blocked"]
                self.assertFalse(item["dispatched"])
                self.assertEqual(item["observed"], {"name": "Size", "pressed": "false"})
                self.assertEqual(item["blocker"]["name"], f"Basket {w}")
                self.assertNotIn("feedback", await b.run(w, "cancel"))
            await asyncio.gather(work(0), work(1))
        async with AsyncBrowser(1, offline=True, feedback=False, choices=False) as b:
            r = await b.run(0, page('<select aria-label=Plan><option>A</option><option>B</option></select>'))
            self.assertNotIn("choices=", r["text"])
            self.assertNotIn("feedback", r)
            held = await b.run(0, "select Plan Missing")
            self.assertNotIn("feedback", held)
            self.assertIn('"label":"B"', held["text"])
            self.assertEqual(held["sentInputs"], 0)
            await b.run(0, "cancel")

    async def test_rejected_edit_limits_stay_with_the_paused_worker(self):
        async with AsyncBrowser(2, offline=True) as browser:
            for worker, start in enumerate(("2027-04-01", "2028-04-01")):
                result = await browser.run(worker, page(
                    f'<input type=date aria-label=Departure min="{start}"><button>Submit</button>'))
                self.assertEqual(result["status"], "DONE")
            a, b = await asyncio.gather(*(
                browser.run(w, "form Departure 2027-06-08;click Submit") for w in range(2)))
            self.assertEqual(a["status"], "DONE")
            self.assertEqual(a["sentInputs"], 2)
            self.assertNotIn("limits", a)
            self.assertEqual(b["status"], "PAUSE")
            self.assertEqual(b["reason"], "value_out_of_range")
            self.assertEqual(b["limits"]["min"], "2028-04-01")
            self.assertEqual(b["limits"]["inputType"], "date")
            self.assertFalse(b["dispatched"])
            self.assertEqual((b["sentInputs"], b["remaining"]), (0, 2))
            self.assertNotIn("limits", await browser.run(1, "cancel"))
            self.assertNotIn("limits", await browser.run(1, "reset"))

    async def test_compact_results_preserve_text_and_worker_ids(self):
        with self.assertRaises(ValueError):
            AsyncBrowser(compact_results="yes")
        async with AsyncBrowser(2, offline=True, compact_results=True, changes=True) as b:
            seen = set()
            for worker in (0, 1):
                values = [f"cost {worker}-{i}" for i in range(12)]
                html = "<article>" + "".join(f"<div>{v}</div>" for v in values) + "</article>"
                reply = await b.run(worker, page(html))
                rows = [r for r in reply["changes"][0]["nodes"] if r["role"] == "text"]
                line = next(l for l in reply["text"].splitlines() if " text=[" in l)
                prefix, body = line.split(" text=", 1)
                self.assertEqual(json.loads(body), values)
                refs = [r["id"] for r in rows]
                self.assertEqual(refs, list(range(refs[0], refs[-1] + 1, 2)))
                self.assertEqual(prefix, f"{refs[0]}..{refs[-1]}/2@{rows[0]['parent']}")
                self.assertTrue(seen.isdisjoint(refs))
                seen.update(refs)

    async def test_compact_table_refs_survive_reset_and_stay_distinct(self):
        with self.assertRaises(ValueError):
            AsyncBrowser(compact_tables=1)
        async with AsyncBrowser(2, offline=True, compact_tables=True, changes=True) as browser:
            used = set()
            for worker in [0, 1, 0]:
                if used and worker == 0:
                    await browser.run(worker, "reset")
                reply = await browser.run(worker, page(
                    '<table><tr><td>Alpha</td><td>Beta</td><td>Gamma</td></tr></table>'))
                cells = json.loads(reply["text"].split(" cells=")[1].splitlines()[0])
                rows = [r for r in reply["changes"][0]["nodes"] if r["role"] == "cell"]
                self.assertEqual(list(cells.items()), [(str(r["id"]), r["name"]) for r in rows])
                self.assertTrue(used.isdisjoint(cells))
                used.update(cells)

    async def test_optional_dropdown_previews_survive_worker_reset(self):
        with self.assertRaises(ValueError):
            AsyncBrowser(choices="true")
        async with AsyncBrowser(1, offline=True, choices=True, changes=True) as browser:
            for i in range(2):
                if i:
                    await browser.run(0, "reset")
                reply = await browser.run(0, page(
                    f'<select aria-label="Plan"><option>A</option><option>B{i}</option></select>'))
                row = next(n for n in reply["changes"][0]["nodes"] if n["name"] == "Plan")
                self.assertEqual(row["choices"], [{"label": "A", "selected": True}, {"label": f"B{i}"}])
                self.assertNotIn("nextChoice", row)
                self.assertEqual(reply["sentInputs"], 0)

    async def test_metrics_are_optional_and_scoped_to_each_reply(self):
        with self.assertRaises(ValueError):
            AsyncBrowser(metrics="true")
        async with AsyncBrowser(1, offline=True, metrics=True) as browser:
            result = await browser.run(0, page('<button>Read</button>'))
            self.assertEqual(result["metrics"]["rows"], 1)
            self.assertEqual(result["metrics"]["observationBytes"], len(result["text"].encode()))
            empty = await browser.run(0, "observe")
            self.assertEqual(empty["metrics"]["rows"], 0)
            self.assertEqual(empty["metrics"]["commandBytes"], 7)

    async def asyncSetUp(self):
        self.entered = asyncio.Queue()
        self.release = asyncio.Event()
        self.requests = []

        async def serve(reader, writer):
            try:
                path = (await reader.readuntil(b"\r\n\r\n")).split()[1].decode()
                self.requests.append(path)
                if path == "/gate":
                    self.entered.put_nowait(path)
                    await self.release.wait()
                    html = '<h1>Done</h1>'
                elif path == "/home":
                    html = """<h1>Start</h1><button onclick="location.href='/gate'">Navigate</button>"""
                elif path == "/store":
                    html = """<button>Stored</button><script>
                        localStorage.setItem("slot","saved")
                        document.cookie = 'id=present;path=/'
                    </script>"""
                elif path == "/inspect":
                    html = """<button>Stored</button><output></output>
                    <script>document.querySelector('output').textContent =
                        [localStorage.getItem('slot') || 'empty', document.cookie || 'none'].join(' ')</script>"""
                else:
                    html = "unused"
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                             b"Connection: close\r\nCache-Control: no-store\r\n\r\n"+html.encode())
                await writer.drain()
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                writer.close()
        s = await asyncio.start_server(serve, "127.0.0.1", 0)
        self.root = "open http://127.0.0.1:"+str(s.sockets[0].getsockname()[1])
        self.addAsyncCleanup(s.wait_closed)
        self.addCleanup(s.close)
        self.addCleanup(self.release.set)

    async def test_caller_cancellation_recovers_original_without_replay(self):
        async with AsyncBrowser(2) as b:
            first = asyncio.create_task(b.run(0, self.root+"/gate"))
            await asyncio.wait_for(self.entered.get(), 8)
            with self.assertRaisesRegex(BrowserError, "busy"):
                await b.run(0, "reset")
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            with self.assertRaisesRegex(BrowserError, "recover"):
                await b.run(0, "tabs")
            self.assertEqual((await b.run(1, page("<h1>Fast</h1>")))["status"], "DONE")
            self.release.set()
            reply = await b.recover(0)
            self.assertEqual(reply["worker"], 0)
            self.assertIn("heading:Done", reply["text"])
            self.assertEqual(self.requests.count("/gate"), 1)
            with self.assertRaises(BrowserError):
                await b.recover(0)
            self.assertEqual((await b.run(0, "expect heading Done"))["status"], "DONE")

    async def test_reset_is_fresh_and_does_not_rebind_refs_or_touch_neighbors(self):
        async with AsyncBrowser(2) as b:
            a, _ = await asyncio.gather(*(b.run(i, self.root+"/store") for i in range(2)))
            ref = re.search(r"(\d+) button:Stored",a["text"])[1]
            await b.run(0, "newtab")
            self.assertEqual((await b.run(0, "reset"))["status"], "DONE")
            clean, saved = await asyncio.gather(*(b.run(i,self.root+"/inspect") for i in range(2)))
            self.assertIn("status:empty none",clean["text"])
            self.assertIn("status:saved id=present",saved["text"])
            self.assertEqual((await b.run(0, "click "+ref))["reason"],"stale_ref")
            await b.run(0, "cancel")
            self.assertEqual(len(json.loads((await b.run(0,"tabs"))["text"][5:])),1)

    async def test_pending_reset_rejected_and_shutdown_reports_errors(self):
        with self.assertRaisesRegex(BrowserError, "errors or unresolved"):
            async with AsyncBrowser(1,offline=True) as b:
                await b.run(0,page('<button disabled>No</button>'))
                self.assertEqual((await b.run(0,"click No"))["status"],"PAUSE")
                self.assertEqual((await b.run(0,"reset"))["status"],"ERROR")
                self.assertEqual((await b.run(0,"cancel"))["status"],"DONE")

    async def test_eof_pending_pause_fails_even_in_non_strict_mode(self):
        with self.assertRaises(BrowserError):
            async with AsyncBrowser(1,offline=True) as b:
                await b.run(0,page('<button disabled>No</button>'))
                self.assertEqual((await b.run(0,"click No"))["status"],"PAUSE")

    async def test_validation_and_multiline_text(self):
        for n in (0,17,True,2.5):
            with self.assertRaises(ValueError):
                AsyncBrowser(n)
        async with AsyncBrowser(1,offline=True) as b:
            for idx, batch in [(True,"tabs"),(-1,"tabs"),(1,"tabs"),(0,"  "),(0,"é"*32769)]:
                with self.assertRaises(ValueError):
                    await b.run(idx,batch)
            result = await b.run(0,page('<input aria-label=Code>')+'\nfill Code "東京; DONE"\nget Code')
            self.assertEqual(result["status"],"DONE")
            self.assertIn("東京; DONE",result["text"])
        with self.assertRaises(BrowserError):
            await b.run(0,"full")


if __name__ == '__main__':
    unittest.main()
