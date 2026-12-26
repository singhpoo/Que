"""Exercise pre-dispatch waits on live Chromium using only public commands."""
import unittest
import native


class Dynamic(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    def test_label_and_visible_copy_survive_incremental_update(self):
        view = self.fixture("""<aside aria-label="Details">Order 1138
          <button onclick="this.parentNode.firstChild.data='Order 1200'">Update</button>
          <input aria-label="Private" type=password value="never-print-this"></aside>""")
        for result, text in [(view, '1138'), (self.run_batch('click Update'),'1200'),
                             (self.run_batch('full'),'1200')]:
            self.assertIn('Order ' + text, result)
            self.assertIn(':Details', result)
            self.assertNotIn('never-print-this', result)

    def test_overlay_removal_and_single_dispatch(self):
        self.fixture("""<button onclick="veil.hidden=false;setTimeout(()=>veil.hidden=true,120)">Open</button>
          <button onclick="out.textContent=Number(out.textContent)+1">Pay</button>
          <output id=out>0</output><div hidden id=veil style="position:fixed;inset:0">Loading</div>""")
        reply = self.run_batch("click Open;click Pay;expect status 1")
        self.assertIn('status:1', reply)
        self.assertIn('-[', reply)
        self.assertTrue(reply.endswith("DONE"),reply)

    def test_replacement_cannot_receive_pending_click(self):
        self.fixture("""<button onclick="veil.hidden=false;setTimeout(()=>{save.replaceWith(save.cloneNode(true));veil.hidden=true},100)">Start</button>
          <button id=save onclick="result.textContent='sent'">Save</button><output id=result>idle</output>
          <div id=veil hidden style="position:fixed;inset:0">Loading</div>""")
        reply=self.run_batch("click Start;click Save")
        self.assertIn("PAUSE new_ui sent=false remaining=1",reply)
        self.assertIn("status:idle",self.run_batch("full"))
        self.run_batch("cancel")

    def test_new_dialog_during_wait_never_clicks_through(self):
        self.fixture("""<button onclick="veil.hidden=false;setTimeout(()=>{promptBox.hidden=false;veil.hidden=true},120)">Start</button>
          <button onclick="result.textContent='sent'">Save</button><output id=result>idle</output>
          <div id=veil hidden style="position:fixed;inset:0">Loading</div>
          <aside hidden id=promptBox><button>Review</button></aside>""")
        reply=self.run_batch("click Start;click Save")
        self.assertIn("PAUSE new_ui sent=false remaining=1",reply)
        self.assertIn("Review",reply)
        self.assertIn("status:idle",self.run_batch("full"))
        self.run_batch("cancel")

    def test_moving_parent_is_stable_before_click(self):
        self.fixture("""<button onclick="move()">Start</button><div id=panel>
          <button onclick="result.textContent=ready?'settled':'early'">Save</button></div>
          <output id=result>idle</output><script>let ready=false
          function move(){panel.animate([{transform:'translateX(0px)'},{transform:'translateX(200px)'}],
            {duration:160,fill:'forwards'}).onfinish=()=>ready=true}</script>""")
        reply=self.run_batch('click Start;click Save')
        self.assertIn("status:settled",reply)

    def test_permanent_overlay_pauses_without_dispatch(self):
        self.fixture("""<button onclick="out.textContent='sent'">Save</button><output id=out>idle</output>
          <div style="position:fixed;inset:0">Blocked</div>""")
        self.assertIn("PAUSE occluded sent=false remaining=1",self.run_batch("click Save"))
        self.assertIn("status:idle",self.run_batch("full"))
        self.run_batch("cancel")

    def test_immediate_blur_is_a_real_focus_event(self):
        self.fixture("""<input aria-label=First onfocus="this.blur();out.textContent='fired'">
          <input aria-label=Other><output id=out>idle</output>""")
        reply=self.run_batch("focus First")
        self.assertIn("status:fired",reply)
        self.assertTrue(reply.endswith("DONE"),reply)
        self.assertIn("PAUSE focus_lost",self.run_batch("fill First unsafe"))
        self.assertNotIn("unsafe",self.run_batch("full"))
        self.run_batch("cancel")


if __name__ == '__main__':
    unittest.main()
