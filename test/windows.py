"""Real Chromium regression tests for context boundaries and delta restoration."""
import json
import re
import unittest

import native


class Windows(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    def test_tabs_do_not_rebind_old_references(self):
        first = self.fixture("<button>Parent</button>")
        ref = re.search(r"(\d+) button:Parent", first)[1]
        self.assertIn("TAB 2", self.run_batch("newtab"))
        self.assertIn("Child", self.run_batch('open "data:text/html,<button>Child</button>"'))
        self.assertIn("PAUSE stale_ref", self.run_batch("click " + ref))
        self.run_batch("cancel")
        self.assertIn("TAB 1", self.run_batch("tab 1"))
        self.assertIn("Parent", self.run_batch("full"))
        self.assertIn("TAB 2", self.run_batch("tab 2"))
        self.assertIn("TAB 1", self.run_batch("closetab"))
        tabs = json.loads(self.run_batch("tabs").splitlines()[0][5:])
        self.assertEqual([row["tab"] for row in tabs], [1])
        self.assertIn("cannot close last tab", self.run_batch("closetab"))

    def test_frame_delta_and_parent_hit_test(self):
        self.fixture("""<h1>Parent</h1><output id=state>Initial</output>
        <iframe name=child srcdoc="<button onclick='parent.postMessage(1,&quot;*&quot;)'>Check</button>"></iframe>
        <script>onmessage=()=>document.getElementById('state').textContent='Verified'</script>""")
        self.assertIn("child", self.run_batch("frames"))
        self.assertIn("button:Check", self.run_batch("frame 1"))
        self.assertIn("DONE", self.run_batch("click Check"))
        delta = self.run_batch("frame main")
        self.assertNotIn("heading:Parent", delta)
        if "Verified" not in delta:
            delta = self.run_batch("expect status Verified")
        self.assertIn("status:Verified", delta)
        self.assertNotIn(":Check", self.run_batch("frame 1"))
        self.assertIn(":Check", self.run_batch("full"))

    def test_overlay_blocks_frame_click(self):
        self.fixture("""<iframe srcdoc="<button>Press</button>"></iframe>
        <div style="position:fixed;inset:0;background:red">Blocked</div>""")
        self.run_batch("frames")
        self.run_batch("frame 1")
        self.assertIn("PAUSE occluded sent=false", self.run_batch("click Press"))
        self.run_batch("cancel")

    def test_popup_cannot_inherit_held_steps(self):
        self.fixture("""<button onclick="window.open('about:blank')">Launch</button>
                        <button onclick="this.textContent='Oops'">Delete</button>""")
        self.assertIn("PAUSE popup sent=true remaining=1", self.run_batch("click Launch;click Delete"))
        self.assertIn("paused", self.run_batch("tab 2"))
        self.assertIn('"tab":2', self.run_batch("tabs"))
        self.run_batch("cancel")
        self.assertIn("TAB 2", self.run_batch("tab 2"))
        self.assertIn("TAB 1", self.run_batch("closetab"))
        self.assertNotIn("Oops", self.run_batch("full"))


if __name__ == "__main__":
    unittest.main()
