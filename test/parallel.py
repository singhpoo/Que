"""Black-box tests of the native worker protocol and real network gates."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import queue
import re
import subprocess
import threading
import unittest
from urllib.parse import quote

import native

BIN = native.ROOT / "bin/que"


def page(html):
    return 'open "data:text/html,' + quote(html) + '"'


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path
        if path == "/marked":
            self.server.entered.put(path)
        if path.startswith("/hold"):
            self.server.entered.put(path)
            self.server.release.wait(25)
        mime = "text/html"
        if path == "/hold-script.js":
            mime = "application/javascript"
            body = "document.querySelector('h1').textContent='After defer'"
        elif path == "/deferred":
            body = """<h1>Before defer</h1><script defer src="/hold-script.js"></script>
                <script>document.addEventListener('DOMContentLoaded',
                  event=>event.stopImmediatePropagation())</script>"""
        elif path == "/redirect":
            body = """<script>location.replace('/ok')</script>"""
        elif path == "/reload":
            waiting = self.server.hold_reload.is_set()
            marker = "Reloaded" if waiting else "Original"
            image = '<img src="/hold-reload">' if waiting else ""
            body = f"""<h1>Loading</h1>{image}
              <button onclick="out.textContent='Sent'">Mark</button><output id=out>Safe</output>
              <script>onload=()=>document.querySelector('h1').textContent='{marker}'</script>"""
        elif path == "/alert":
            body = """<button onclick="msg.textContent='Sent'">Send</button>
                <output id=msg>Draft</output>
                <script>fetch('/hold-alert').then(() => {
                  fetch('/marked')
                  alert('approval')
                })</script>"""
        elif path == "/hydrate":
            body = """<h1>Order list</h1><button onclick="msg.textContent='Sent'">Send</button>
                <output id=msg>Draft</output><aside id=panel hidden>
                <button>Review</button></aside>
                <script>fetch('/hold-hydration').then(() => {
                    panel.hidden=false
                    fetch('/marked')
                })</script>"""
        elif path.startswith("/store/"):
            name = path.split("/")[-1]
            body = f"""<title>{name}</title><h1>Stored</h1><script>
            localStorage.setItem('id','{name}')
            document.cookie='id={name}; path=/'
            console.log('marker-{name}')
            </script>"""
        elif path == "/check":
            body = """<h1></h1><script>document.querySelector('h1').textContent =
              localStorage.getItem('id') + ' ' + document.cookie</script>"""
        elif path.startswith("/asset/"):
            body = '<h1>Interactive</h1><img src="/hold' + path + '">'
        else:
            body = "<h1>Complete</h1>"
        try:
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body.encode())
        except (BrokenPipeError, ConnectionResetError):
            pass


class Parallel(unittest.TestCase):
    def server(self):
        self.http = s = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:" + str(s.server_port)
        s.entered, s.release = queue.Queue(), threading.Event()
        s.hold_reload = threading.Event()
        threading.Thread(target=s.serve_forever, kwargs={"poll_interval": .05}, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        self.addCleanup(s.release.set)

    def start(self, n=2, *args, **env):
        clean = {k: v for k, v in os.environ.items() if not k.startswith("BROWSER_")}
        self.p = subprocess.Popen([BIN, "--agent", "--workers", str(n), *args],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                  stderr=subprocess.DEVNULL, env=dict(clean, **env))
        self.q = queue.Queue()

        def read():
            for line in self.p.stdout:
                self.q.put(json.loads(line))

        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()
        self.addCleanup(self.close)

    def close(self):
        if hasattr(self, 'http'):
            self.http.release.set()
        self.p.stdin.close()
        self.p.wait(timeout=9)
        self.reader.join(timeout=2)
        self.p.stdout.close()
        return self.p.returncode

    def send(self, worker, batch, tag=None):
        request = dict(worker=worker, batch=batch, id=worker if tag is None else tag)
        print(json.dumps(request), file=self.p.stdin, flush=True)

    def recv(self, status="DONE", tag=None, timeout=6):
        r = self.q.get(timeout=timeout)
        self.assertEqual(r["status"], status, r)
        if tag is not None:
            self.assertEqual(r["id"], tag, r)
        return r

    def batch(self, worker, batch, status="DONE"):
        self.send(worker, batch)
        reply = self.recv(status, worker)
        self.assertEqual(reply["worker"], worker)
        return reply

    def test_resize_checks_pending_input_and_invalidates_frame_numbers(self):
        def width(r):
            return next(json.loads(line[6:])["width"] for line in r["text"].splitlines()
                        if line.startswith("QUERY "))

        self.start(1, "--offline")
        self.batch(0, page("""<button onclick="review.hidden=false">Show</button>
            <button hidden id=review>Review</button>
            <iframe width=344 height=220 srcdoc="Child"></iframe>"""))
        for invalid in ["resize 0 20", "resize 300 4097", "resize 4.3 10",
                        "click Show;resize 500 400", "resize 500 400;click Show"]:
            self.batch(0, invalid, "ERROR")
        self.assertNotIn(":Review", self.batch(0, "full")["text"])
        for hold, release in [("keydown Shift", "keyup Shift"), ("down 500 400", "up 500 400")]:
            self.batch(0, hold)
            self.assertIn("release held", self.batch(0, "resize 800 600", "ERROR")["reason"])
            self.batch(0, release)
        self.batch(0, "frames")
        self.batch(0, "frame 1")
        self.assertIn("frame main", self.batch(0, "resize 800 600", "ERROR")["reason"])
        self.batch(0, "frame main")
        self.assertEqual(width(self.batch(0, "viewport")), 1280)
        self.batch(0, "frames")
        self.batch(0, "resize 950 550")
        self.assertIn("list frames", self.batch(0, "frame 1", "ERROR")["reason"])
        self.batch(0, "click Show;click Review", "PAUSE")
        self.assertIn("paused", self.batch(0, "resize 800 600", "ERROR")["reason"])
        held = self.batch(0, "viewport", "PAUSE")
        self.assertEqual((width(held), held["remaining"], held["sentInputs"]), (950, 1, 0))
        self.batch(0, "cancel")
        self.assertNotEqual(self.close(), 0)

    def test_concurrent_frame_read_failures_clear_indexes_and_reuse_live_siblings(self):
        peer = native.ROOT / "test" / "fixtures" / "frame_peer.py"
        self.start(1, "--offline", CHROMIUM_PATH=str(peer))
        names = ["local"] + [f"slot{i}" for i in range(10)] + ["nested"]
        for phase in ["during setup", "during cached read", "wrong root"]:
            with self.subTest(phase=phase):
                failed = self.batch(0, "frames", "ERROR")
                self.assertNotEqual(failed["reason"], "driver_timeout")
                stale = self.batch(0, "frame 1", "ERROR")
                self.assertIn("list frames first", stale["reason"])
                recovered = self.batch(0, "frames")
                rows = json.loads(recovered["text"].removeprefix("FRAMES "))
                self.assertEqual([f["name"] for f in rows], names)
                self.assertEqual([f["frame"] for f in rows], list(range(1, 13)))
                self.assertEqual([f["parent"] for f in rows], [0] * 11 + [4])
        self.assertNotEqual(self.close(), 0)  # Intentional errors above.

    def test_stalled_navigation_does_not_block_other_worker_or_permit_overwrite(self):
        self.server()
        self.start()
        self.send(0, "open "+self.url+"/hold", "slow")
        self.assertEqual(self.http.entered.get(timeout=6), "/hold")
        self.send(0, "open about:blank", "stale")
        self.assertEqual(self.recv("ERROR", "stale")["reason"], "worker_busy")
        self.send(1, "open "+self.url+"/ok", "fast")
        self.assertIn("heading:Complete", self.recv(tag="fast")["text"])
        self.http.release.set()
        self.assertIn("heading:Complete", self.recv(tag="slow")["text"])
        self.assertIn("/hold", self.batch(0, "url")["text"])
        self.assertNotEqual(self.close(), 0)  # protocol error remains sticky

    def test_reload_waits_for_its_own_load_and_holds_input(self):
        self.server()
        self.start()
        self.assertIn("heading:Original", self.batch(0, "open "+self.url+"/reload")["text"])
        self.batch(1, "open "+self.url+"/ok")
        self.http.hold_reload.set()
        self.send(0, "reload;click Mark", "slow")
        self.assertEqual(self.http.entered.get(timeout=6), "/hold-reload")
        self.assertIn("heading:Complete", self.batch(1, "reload")["text"])
        self.http.release.set()
        held = self.recv("PAUSE", "slow")
        self.assertEqual((held["reason"], held["sentInputs"], held["remaining"]), ("navigation", 0, 1))
        self.assertIn("heading:Reloaded", held["text"])
        self.assertIn("status:Safe", held["text"])
        self.batch(0, "cancel")
        self.assertEqual(self.close(), 0)

    def test_dom_waits_for_parser_but_not_images_and_full_open_waits_for_load(self):
        self.server()
        self.start()
        self.send(0, "open "+self.url+"/asset/default")
        self.send(1, "open "+self.url+"/asset/dom dom")
        paths = {self.http.entered.get(timeout=6) for _ in range(2)}
        self.assertEqual(paths, {"/hold/asset/default", "/hold/asset/dom"})
        self.assertIn("Interactive", self.recv(tag=1)["text"])
        self.batch(1, "expect heading Interactive")
        self.http.release.set()
        self.assertIn("Interactive", self.recv(tag=0)["text"])
        self.assertEqual(self.close(), 0)

    def test_dom_includes_deferred_scripts_even_if_page_intercepts_document_events(self):
        self.server()
        self.start()
        self.send(0, "open "+self.url+"/deferred dom")
        self.assertEqual(self.http.entered.get(timeout=6), "/hold-script.js")
        self.batch(1, "open "+self.url+"/ok")
        self.http.release.set()
        self.assertIn("heading:After defer", self.recv(tag=0)["text"])
        self.assertIn("heading:After defer", self.batch(0, "open "+self.url+"/deferred#part")["text"])
        self.assertEqual(self.close(), 0)

    def test_client_redirect_waits_for_destination(self):
        self.server()
        self.start()
        result = self.batch(0, "open "+self.url+"/redirect")
        self.assertIn("heading:Complete", result["text"])
        self.assertIn("/ok", self.batch(0, "url")["text"])
        self.assertEqual(self.close(), 0)

    def test_search_control_semantics(self):
        self.start(1, "--offline")
        data = self.batch(0, page("""<input type=search aria-label="Search">
            <input type=search list="items" aria-label="Suggest"><datalist id=items>
            <option>Paris</option></datalist>"""))["text"]
        self.assertIn("searchbox:Search", data)
        self.assertIn("combobox:Suggest", data)
        self.assertIn('value="draft"',self.batch(0, "fill Search draft")["text"])
        self.assertIn('value="draft"',self.batch(0, "full")["text"])
        self.assertIn("draft", self.batch(0, "get Search")["text"])
        self.assertEqual(self.close(), 0)

    def test_tabs_storage_and_diagnostics_do_not_cross_workers(self):
        self.server()
        self.start(BROWSER_INSPECT="1", BROWSER_CONSOLE_TEXT="1")
        for i in range(2):
            self.send(i, f"open {self.url}/store/worker{i}")
        self.assertEqual({self.recv()["worker"] for _ in range(2)}, {0, 1})
        for i in range(2):
            row = self.batch(i, "console")["text"]
            self.assertIn("marker-worker"+str(i), row)
            self.assertNotIn("marker-worker"+str(1-i), row)
            tabs = json.loads(self.batch(i, "tabs")["text"][5:])
            self.assertEqual([t["title"] for t in tabs], ["worker"+str(i)])
            self.batch(i, "newtab")
            state = self.batch(i, "open "+self.url+"/check")["text"]
            self.assertIn(f"heading:worker{i} id=worker{i}", state)
        self.assertEqual(self.close(), 0)

    def test_disjoint_references_and_held_steps(self):
        self.start(2, "--offline")
        html = """<button onclick="panel.hidden=false">Open</button>
          <aside id=panel hidden><button>Review</button></aside>
          <button onclick="this.textContent='Sent'">Send</button>"""
        refs = []
        for i in range(2):
            out = self.batch(i, page(html))["text"]
            refs.append(re.search(r"(\d+) button:Open", out)[1])
        self.assertNotEqual(refs[0], refs[1])
        held = self.batch(0, "click Open;click Send", "PAUSE")
        self.assertEqual((held["reason"], held["remaining"]), ("new_ui", 1))
        stale = self.batch(1, "click "+refs[0], "PAUSE")
        self.assertEqual((stale["reason"], stale["dispatched"]), ("stale_ref", False))
        self.batch(1, "cancel")
        self.assertNotIn("Review", self.batch(1, "full")["text"])
        done = self.batch(0, "resume", "PAUSE")
        self.assertEqual((done["reason"], done["remaining"]), ("new_ui", 0))
        self.assertIn("Sent", done["text"])
        self.batch(0, "cancel")
        self.assertNotIn("Sent", self.batch(1, "full")["text"])
        self.assertEqual(self.close(), 0)

    def test_dialog_arriving_between_batches_holds_the_entire_next_batch(self):
        self.server()
        self.start()
        self.batch(0, "open "+self.url+"/alert")
        self.assertEqual(self.http.entered.get(timeout=6), "/hold-alert")
        self.http.release.set()
        self.assertEqual(self.http.entered.get(timeout=6), "/marked")
        self.batch(1, "open "+self.url+"/ok")
        r = self.batch(0, 'click Send;expect status Sent', 'PAUSE')
        self.assertEqual((r['reason'], r['dispatched'], r['inputs'], r['remaining']),
                         ('dialog', False, 0, 2))
        self.assertIn('approval', r['text'])
        handled = self.batch(0, 'dismiss', 'PAUSE')
        self.assertEqual((handled['reason'], handled['remaining']), ('dialog_handled', 2))
        self.assertIn('status:Draft', self.batch(0, 'full', 'PAUSE')['text'])
        self.assertIn('status:Sent', self.batch(0, 'resume')['text'])
        self.assertEqual(self.close(), 0)

    def test_back_to_back_dialogs_keep_the_held_batch(self):
        self.start(1, '--offline')
        self.batch(0, page("""<button onclick="alert('First');alert('Second');
                          msg.textContent='Ready'">Ask</button><output id=msg>Waiting</output>"""))
        first = self.batch(0, 'click Ask;expect status Ready', 'PAUSE')
        self.assertIn('First', first['text'])
        second = self.batch(0, 'dismiss', 'PAUSE')
        self.assertEqual((second['reason'],second['remaining']), ('dialog',1))
        self.assertIn('Second', second['text'])
        self.assertEqual(self.batch(0, 'dismiss', 'PAUSE')['reason'], 'dialog_handled')
        self.batch(0, 'resume')
        self.assertEqual(self.close(), 0)

    def test_dialog_does_not_interrupt_another_session(self):
        self.server()
        self.start()
        self.send(0, "open "+self.url+"/hold")
        self.http.entered.get(timeout=6)
        self.batch(1, page("""<button onclick="alert('worker one')">Prompt</button>"""))
        reply = self.batch(1, "click Prompt", "PAUSE")
        self.assertEqual(reply["reason"], "dialog")
        self.http.release.set()
        self.recv(tag=0)
        self.batch(0, "expect heading Complete")
        self.batch(1, "dismiss", "PAUSE")
        self.batch(1, "cancel")
        self.assertEqual(self.close(), 0)

    def test_many_out_of_order_replies_and_drain_on_eof(self):
        n = 8
        self.start(n, "--offline")
        for i in range(n):
            self.send(i, page('<input aria-label=Job><output>Draft</output>'))
        for j in range(12):
            replies = [self.recv() for _ in range(n)]
            self.assertEqual({r["worker"] for r in replies}, set(range(n)))
            for r in replies:
                i = r["worker"]
                self.assertEqual(r["id"], i)
                if j:
                    self.assertIn(f"job-{i}-{j-1}", r["text"])
                self.send(i, f"fill Job job-{i}-{j};get Job")
        self.assertEqual(self.close(), 0)
        for _ in range(n):
            r = self.recv()
            self.assertIn("job-"+str(r["worker"])+"-11", r["text"])

    def test_protocol_errors_do_not_execute_and_bad_modes_fail_fast(self):
        self.start()
        for request, reason in [
            ("{", "invalid_json"),
            ('{"id":false,"worker":0,"batch":"tabs"}', "invalid_request_id"),
            ('{"id":0,"worker":-1,"batch":"tabs"}', "invalid_worker"),
            ('{"id":0,"worker":2,"batch":"tabs"}', "invalid_worker"),
            ('{"id":0,"worker":0,"batch":" "}', "invalid_request"),
            ('{"id":0,"worker":0,"batch":"newtab","extra":1}', "invalid_request"),
        ]:
            print(request, file=self.p.stdin, flush=True)
            self.assertEqual(self.recv("ERROR")["reason"], reason)
        self.assertEqual(len(json.loads(self.batch(0, "tabs")["text"][5:])), 1)
        for bad in ("dom dom", "viewport outline", "invalid"):
            self.batch(0, "open about:blank "+bad, "ERROR")
        self.assertNotEqual(self.close(), 0)
        for args, overrides in [(["0"], {}), (["17"], {}), (["2", "--script", "-"], {}),
                                (["1"], {"BROWSER_PROFILE": "/unused"}),
                                (["1"], {"BROWSER_UPLOADS": "/unused"}),
                                (["1"], {"BROWSER_PORTABLE_ENGINE": "webkit"})]:
            p = subprocess.run([BIN, "--agent", "--workers", *args], input=b"",
                               env=dict(os.environ, **overrides), capture_output=True, timeout=3)
            self.assertNotEqual(p.returncode, 0, args)

    def test_query_returns_a_same_tick_answer_and_holds_the_next_action(self):
        self.server()
        self.start()
        self.batch(0, "open "+self.url+"/hydrate")
        self.assertEqual(self.http.entered.get(timeout=6), "/hold-hydration")
        self.http.release.set()
        self.assertEqual(self.http.entered.get(timeout=6), "/marked")
        paused = self.batch(0, "find role button name Review;click Send", "PAUSE")
        self.assertEqual((paused["reason"], paused["remaining"], paused["inputs"]),
                         ("new_ui", 1, 0))
        self.assertIn("button:Review", paused["text"])
        hit = json.loads(next(l[6:] for l in paused["text"].splitlines() if l.startswith("QUERY ")))
        self.assertEqual(hit["count"], 1)
        self.assertEqual(hit["hits"][0]["name"], "Review")
        self.batch(0, "cancel")
        self.batch(0, "expect status Draft")
        self.assertEqual(self.close(), 0)

    def test_strict_retains_canceled_failure(self):
        self.start(2, "--offline", "--strict")
        self.batch(1, page("<button disabled>Blocked</button>"))
        self.batch(1, "click Blocked", "PAUSE")
        self.batch(1, "cancel")
        self.batch(0, "tabs")
        self.assertNotEqual(self.close(), 0)

    def test_timeout_quarantines_worker_and_ignores_late_replies(self):
        self.server()
        self.start()
        self.send(0, "open "+self.url+"/hold")
        self.http.entered.get(timeout=6)
        self.batch(1, page("<h1>Alive</h1>"))
        self.assertEqual(self.recv("ERROR", 0, 18)["reason"], "driver_timeout")
        self.http.release.set()
        self.assertEqual(self.batch(0, "tabs", "ERROR")["reason"], "worker_stopped")
        self.batch(1, "expect heading Alive")
        self.assertNotEqual(self.close(), 0)


if __name__ == "__main__":
    unittest.main()
