"""Exercise P0 controls through the public line protocol and actual Chromium."""
import json
import os
from subprocess import Popen, PIPE, DEVNULL
import time
import unittest

import native


class Controls(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish

    def start(self):
        binary = os.environ.get("QUE_BINARY", native.ROOT / "bin/que")
        self.proc = Popen([binary, "--agent", "--offline"],
                          text=True, stdin=PIPE, stdout=PIPE, stderr=DEVNULL)
        self.addCleanup(self.finish)

    def query(self, command):
        reply = self.run_batch(command)
        self.assertTrue(reply.endswith("DONE"), reply)
        return json.loads(next(line[6:] for line in reply.splitlines()
                               if line.startswith("QUERY ")))

    def done(self, command):
        reply = self.run_batch(command)
        self.assertTrue(reply.endswith("DONE"), reply)
        return reply

    def test_find_scope_and_state(self):
        self.fixture("""<aside aria-label="East"><button>Save</button></aside>
            <aside aria-label="West"><button data-testid="west-save" title="Send">Save</button>
            <label>Job<input placeholder="Work"></label></aside>
            <input aria-label="Secret" type=password value=hunter2>
            <button hidden>Hidden</button>""")
        panel = self.query("find role panel name West")["hits"][0]["id"]
        self.assertEqual(self.query("find role button")["count"], 2)
        item = self.query(f"find within {panel} name Save")["hits"][0]
        for expr in ["role button nth 1", "text Save nth 1",
                     "testid west-save", "title Send contains sAV"]:
            self.assertEqual(self.query("find " + expr)["hits"], [item])
        self.assertEqual(self.query("find name Hidden")["count"], 0)
        self.assertEqual(self.query("find placeholder Work label Job")["count"], 1)
        field = self.query("get Job")
        self.assertTrue(field["editable"] and field["enabled"] and field["visible"])
        self.assertGreater(field["box"]["width"], 0)
        self.assertNotIn("hunter2", self.done("get Secret"))
        self.assertIn("PAUSE ambiguous", self.run_batch("get Save"))

    def test_keys_and_focus(self):
        self.fixture('<input aria-label=Title value=Draft>')
        self.done("focus Title;wait focused Title;press Ctrl+a;type Revised")
        self.assertEqual(self.query("get Title")["value"], "Revised")
        self.done("selecttext Title;type xyz;keydown Shift;press a;keyup Shift;blur Title")
        field = self.query("get Title")
        self.assertEqual(field["value"], "xyzA")
        self.assertFalse(field["focused"])
        self.assertIn("PAUSE key_not_held", self.run_batch("keyup Shift"))

    def test_double_right_click_and_modifiers(self):
        self.fixture("""<button ondblclick="out.textContent='twice'"
            oncontextmenu="event.preventDefault();out.textContent='menu'"
            onclick="if(event.shiftKey)out.textContent='shift'">Details</button>
            <output id=out>ready</output>""")
        self.done("dblclick Details;expect status twice")
        self.done("rightclick Details;expect status menu")
        self.done("keydown Shift;click Details;keyup Shift;expect status shift")

    def test_checkbox_and_radio(self):
        self.fixture("""<label>Urgent<input type=checkbox onchange="out.textContent=+out.textContent+1"></label>
            <label>Priority<input type=radio></label><output id=out>0</output>""")
        self.done("check Urgent;check Urgent;wait checked Urgent;expect status 1")
        self.done("uncheck Urgent;uncheck Urgent;wait unchecked Urgent;expect status 2")
        self.done("check Priority;wait checked Priority")
        self.assertIn("PAUSE not_checkable", self.run_batch("uncheck Priority"))

    def test_check_guard_and_overlay(self):
        self.fixture("""<button id=first onclick="first.hidden=true;nextButton.hidden=false">Open</button>
            <button id=nextButton hidden onclick="msg.textContent='unexpected'">Confirm</button>
            <output id=msg>idle</output>""")
        for cmd in ["check Open", "uncheck Open"]:
            self.assertIn("PAUSE not_checkable sent=false", self.run_batch(cmd))
            self.done("cancel")
        reply = self.run_batch("dblclick Open")
        self.assertIn("PAUSE new_ui", reply)
        self.assertNotIn("unexpected", self.run_batch("full"))
        self.done("cancel")

    def test_drag_and_hold(self):
        self.fixture("""<button style="width:100px;height:60px" onmousedown="out.textContent='started'">Source</button>
            <button style="width:100px;height:60px" onmousemove="if(event.buttons===1)out.textContent='moving'"
            onmouseup="out.textContent+='-done'">Dest</button><output id=out>pending</output>""")
        self.done("down 20 20;expect status started")
        self.done("move 150 20;expect status moving")
        self.done("up 150 20;expect status moving-done")
        self.done("drag Source Dest;expect status moving-done")
        self.assertIn("PAUSE button_not_held", self.run_batch("up 150 20"))

    def test_wait_preserves_deltas(self):
        self.fixture("""<button onclick="setTimeout(()=>stage.textContent='stage1',30);
            setTimeout(()=>msg.textContent='done',110)">Start</button>
            <output id=stage>idle</output><output id=msg>pending</output>""")
        reply = self.done("click Start;wait hidden pending 1000;wait visible done")
        self.assertIn("stage1", reply)
        self.assertIn("done", reply)
        self.done("wait load;wait url data:text/html")
        self.assertIn("PAUSE effect_timeout sent=false remaining=1",
                      self.run_batch("wait visible never 25"))

    def test_new_ui_interrupts_wait(self):
        self.fixture("""<button onclick="setTimeout(()=>p.hidden=false,80)">Start</button>
            <aside id=p hidden><button onclick="out.textContent='ran'">Submit</button></aside>
            <output id=out>none</output>""")
        reply = self.run_batch("click Start;wait visible Submit;click Submit")
        self.assertIn("PAUSE new_ui sent=false remaining=2", reply)
        self.assertNotIn("ran", reply)
        self.assertIn("QUERY ", self.run_batch("get Submit"))
        self.assertIn("status:ran", self.done("resume"))

    def test_wait_and_validation(self):
        self.fixture('<input aria-label=Field><button disabled>Hold</button>')
        self.done("wait disabled Hold;wait enabled Field;wait editable Field")
        start = time.monotonic()
        self.done("wait 50")
        self.assertGreaterEqual(time.monotonic() - start, 0.048)
        self.assertIn("ERROR", self.run_batch("fill Field oops;wait 60000"))
        self.assertEqual(self.query("get Field")["value"], "")


if __name__ == "__main__":
    unittest.main()
