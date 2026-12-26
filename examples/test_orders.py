"""Run with CHROMIUM_PATH set and python3 examples/test_orders.py -v."""
import json
import os
from pathlib import Path
from queue import Empty, Queue
import subprocess
from threading import Thread
from time import monotonic
import unittest

ROOT = Path(__file__).resolve().parents[1]
PAGE = (ROOT / "examples/order.html").as_uri()
REVIEW = ('click Review;check Verified;wait checked Verified 1000;'
          'click Confirm;expect status "Approved A17"')


class OrderTest(unittest.TestCase):
    def setUp(self):
        # Use a fresh, offline browser with no inherited file or profile grants.
        env = {k: v for k, v in os.environ.items() if not k.startswith("BROWSER_")}
        self.proc = subprocess.Popen(
            [ROOT / "bin/que", "--agent", "--offline"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            encoding="utf-8", env=env,
        )
        self.lines = Queue()
        self.reader = Thread(target=self.read_stdout, daemon=True)
        self.reader.start()
        self.addCleanup(self.close_driver)
        self.send('open ' + json.dumps(PAGE))
        self.send('expect status "Draft A17"')

    def read_stdout(self):
        for line in self.proc.stdout:
            self.lines.put(line.rstrip("\r\n"))
        self.lines.put(None)

    def close_driver(self):
        try:
            self.proc.stdin.close()
            self.assertEqual(self.proc.wait(timeout=5), 0, "Driver error or pending steps")
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            self.fail("Driver did not exit")
        finally:
            self.reader.join(timeout=1)
            self.proc.stdout.close()

    def send(self, batch, expected="DONE"):
        """Require the precise response, including the reason and remaining count."""
        print(batch, file=self.proc.stdin, flush=True)
        deadline = monotonic() + 20
        rows = []
        while True:
            try:
                line = self.lines.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                self.fail("No complete response within 20 seconds")
            if line is None:
                self.fail("Driver exited before completing the response")
            if line == "DONE" or line.startswith(("ERROR ", "PAUSE ")):
                self.assertEqual(line, expected, "\n".join(rows + [line]))
                return rows
            rows.append(line)

    def query(self, command, expected="DONE"):
        replies = [line[6:] for line in self.send(command, expected) if line.startswith("QUERY ")]
        self.assertEqual(len(replies), 1)
        return json.loads(replies[0])

    def review_order(self):
        self.send(REVIEW, "PAUSE new_ui sent=true remaining=4")
        held = "PAUSE held sent=false remaining=4"
        panel = self.query('find role panel name "Order review"', held)
        self.assertEqual(panel["count"], 1)
        panel_id = panel["hits"][0]["id"]
        title = self.query(f'find within {panel_id} role heading name "Order A17"', held)
        self.assertEqual(title["count"], 1)
        self.assertIs(self.query("get Verified", held)["checked"], False)
        self.assertEqual(self.query('find role status name "Draft A17"', held)["count"], 1)

    def test_approve(self):
        self.review_order()
        self.send("resume")
        self.assertIs(self.query("get Verified")["checked"], True)
        self.assertEqual(self.query('find role status name "Approved A17"')["count"], 1)

    def test_cancel(self):
        self.review_order()
        self.send("cancel")
        self.assertIs(self.query("get Verified")["checked"], False)
        self.send('expect status "Draft A17"')


if __name__ == "__main__":
    unittest.main()
