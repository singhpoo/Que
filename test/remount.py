"""Rebuilt button rows are still a stop unless a surviving click opts in."""
import json
import time
import unittest

import native


class Remount(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    def prepare(self, mutation):
        self.fixture(f"""
          <button onclick="setTimeout(rebuild,100)">Start</button>
          <div id=tools><button id=sound>Sound</button><button>Help</button></div>
          <button id=save onclick="receipt.textContent=Number(receipt.textContent)+1">Save</button>
          <output id=receipt>0</output>
          <script>function rebuild(){{{mutation}}}</script>""")
        reply = self.run_batch('find role button name Save')
        ref = json.loads(reply.splitlines()[0][6:])['hits'][0]['id']
        self.assertTrue(self.run_batch('click Start').endswith('DONE'))
        # Change the page during the decision, before the next input.
        time.sleep(.18)
        return f'click {ref}'

    def assert_blocked(self, reply):
        self.assertIn('PAUSE new_ui sent=false remaining=1', reply)
        self.assertIn('status:0', self.run_batch('full'))
        self.run_batch('cancel')

    def test_normal_click_retains_stop(self):
        self.assert_blocked(self.run_batch(self.prepare('tools.innerHTML=tools.innerHTML')))

    def test_numeric_opt_in_keeps_delta_and_sends_once(self):
        step = self.prepare('tools.innerHTML=tools.innerHTML') + ' allow-remounts'
        reply = self.run_batch(step + ';expect status 1')
        self.assertIn('button:Sound', reply)
        self.assertIn('-[', reply)
        self.assertIn('status:1', reply)
        self.assertTrue(reply.endswith('DONE'), reply)
        self.assertIn('status:1', self.run_batch('full'))

    def test_same_name_replacement_does_not_rebind(self):
        self.assert_blocked(self.run_batch(self.prepare('save.outerHTML=save.outerHTML')+' allow-remounts'))

    def test_new_label_stops_click(self):
        self.assert_blocked(self.run_batch(self.prepare(
            "tools.innerHTML=tools.innerHTML.replace('Sound','Unmute')")+' allow-remounts'))

    def test_new_control_stops_click(self):
        self.assert_blocked(self.run_batch(self.prepare(
            "tools.innerHTML+='<button>Approve</button>'")+' allow-remounts'))

    def test_state_change_stops_click(self):
        self.assert_blocked(self.run_batch(self.prepare(
            "tools.innerHTML=tools.innerHTML;sound.disabled=true")+' allow-remounts'))

    def test_post_click_review_still_stops_tail(self):
        self.fixture("""<button onclick="tools.innerHTML=tools.innerHTML">Start</button>
          <div id=tools><button>Help</button></div>
          <button onclick="receipt.textContent=1">Save</button><output id=receipt>0</output>""")
        reply = self.run_batch('find role button name Start')
        ref = json.loads(reply.splitlines()[0][6:])['hits'][0]['id']
        self.assertIn('PAUSE new_ui sent=true remaining=1',
                      self.run_batch(f'click {ref} allow-remounts;click Save'))
        self.assertIn('status:0', self.run_batch('full'))
        self.run_batch('cancel')

    def test_no_implicit_opt_in_for_names_or_points(self):
        self.fixture('<button>Save</button>')
        for step in ['click Save allow-remounts','click "1" allow-remounts',
                     'point 1 1 allow-remounts','press Enter allow-remounts']:
            self.assertTrue(self.run_batch(step).startswith('ERROR'), step)


if __name__ == '__main__':
    unittest.main()
