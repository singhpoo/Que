"""Acceptance gates for failures found during the engineering review."""
import json
import re
import subprocess
import unittest
from urllib.parse import quote

import native


class Review(unittest.TestCase):
    start = native.Native.start
    fixture = native.Native.fixture
    run_batch = native.Native.run_batch
    finish = native.Native.finish

    def test_changed_caption_blocks_queued_approval(self):
        view = self.fixture("""<button onclick="target.textContent='Approve B'">Next</button>
            <button id=target aria-label=Approve onclick="out.textContent='sent'">Approve A</button>
            <output id=out>idle</output>""")
        self.assertIn('Approve A', view)
        reply = self.run_batch('click Next;click Approve')
        self.assertIn('Approve B', reply)
        self.assertIn('PAUSE new_ui sent=true remaining=1', reply)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_referenced_label_refreshes(self):
        self.fixture("""<span id=label>Before</span><button aria-labelledby=label>Run</button>
            <button onclick="label.textContent='After'">Change</button>""")
        reply = self.run_batch('click Change;click Before')
        self.assertIn('PAUSE new_ui sent=true remaining=1', reply)
        self.assertIn('"name":"After"', self.run_batch('find role button'))
        self.run_batch('cancel')
        self.assertIn('stale_ref', self.run_batch('click Before'))
        self.run_batch('cancel')

    def test_shadow_label_dependency(self):
        self.fixture("""<div id=host></div><script>
            let s=host.attachShadow({mode:'open'})
            s.innerHTML='<b id=l>Old</b><button aria-labelledby=l>Run</button><button>Change</button>'
            s.lastChild.onclick=()=>s.firstChild.firstChild.data='Updated'
            </script>""")
        self.assertIn('PAUSE new_ui', self.run_batch('click Change'))
        self.assertIn('"name":"Updated"', self.run_batch('find role button'))
        self.run_batch('cancel')

    def test_no_duplicate_focus_effect(self):
        self.fixture("""<input aria-label=First onfocus="out.textContent=Number(out.textContent)+1;this.blur()">
            <output id=out>0</output>""")
        reply = self.run_batch('fill First unsafe')
        self.assertIn('status:1', reply)
        self.assertIn('PAUSE focus_lost sent=null', reply)
        for _ in range(2):
            self.assertIn('PAUSE cancel_required', self.run_batch('resume'))
        self.assertIn('status:1', self.run_batch('full'))
        self.run_batch('cancel')
        self.assertTrue(self.run_batch('expect status 1').endswith('DONE'))

    def test_mixed_checkbox_is_not_unchecked(self):
        view = self.fixture('<input type=checkbox aria-label=Ready id=box><script>box.indeterminate=true</script>')
        self.assertIn('checked="mixed"', view)
        self.assertIn('PAUSE mixed_state sent=false', self.run_batch('uncheck Ready'))
        self.assertIn('"checked":"mixed"', self.run_batch('get Ready'))
        self.run_batch('cancel')

    def test_checkbox_cannot_silently_fail(self):
        self.fixture("""<input type=checkbox aria-label=Ready onclick="event.preventDefault()">
            <button onclick="out.textContent='sent'">Send</button><output id=out>idle</output>""")
        self.assertIn('PAUSE check_unconfirmed sent=true remaining=1', self.run_batch('check Ready;click Send'))
        self.assertIn('PAUSE cancel_required', self.run_batch('resume'))
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_offscreen_is_not_hidden(self):
        self.start()
        page = '<p>Top</p><button style="position:absolute;top:5000px">Far</button>'
        self.run_batch('open "data:text/html,' + quote(page) + '" viewport')
        self.assertIn('PAUSE partial_view', self.run_batch('wait hidden Far 100'))
        self.run_batch('cancel')
        self.assertIn('button:Far', self.run_batch('full'))

    def test_partial_cover_and_modal_cover(self):
        self.fixture("""<button style="width:400px;height:50px" onclick="out.textContent='sent'">Proceed</button>
            <div style="position:absolute;top:5px;left:190px;width:30px;height:60px">X</div>
            <output id=out>idle</output>""")
        self.assertIn('status:sent', self.run_batch('click Proceed;expect status sent'))
        page = """<button style="width:400px;height:50px" onclick="out.textContent='sent'">Proceed</button>
            <div role=dialog style="position:absolute;top:5px;left:190px;width:30px;height:60px">X</div>
            <output id=out>idle</output>"""
        self.run_batch('open "data:text/html,' + quote(page) + '"')
        self.assertIn('PAUSE occluded sent=false', self.run_batch('click Proceed'))
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_keyboard_shift_digits(self):
        self.fixture("""<input aria-label=Value>""")
        reply = self.run_batch('focus Value;press Shift+1;press Shift+0;press Shift+2;get Value')
        self.assertIn('"value":"!)@"', reply)

    def test_form_preflight(self):
        self.fixture('<input aria-label=A><input aria-label=B><input aria-label=C disabled>')
        for name, reason in [('Missing','stale_ref'), ('C','disabled')]:
            reply = self.run_batch('form A changed '+name+' second')
            self.assertIn('PAUSE '+reason+' sent=false remaining=2', reply)
            self.assertIn('"value":""', self.run_batch('get A'))
            self.run_batch('cancel')
        self.assertTrue(self.run_batch('form A first B second').endswith('DONE'))
        self.assertIn('"value":"second"',self.run_batch('get B'))

    def test_form_does_not_rebind_replacement(self):
        self.fixture("""<input aria-label=A oninput="b.replaceWith(b.cloneNode())"><input id=b aria-label=B>""")
        self.assertIn('PAUSE new_ui', self.run_batch('form A first B second'))
        self.assertIn('PAUSE stale_ref', self.run_batch('resume'))
        self.assertIn('"value":""', self.run_batch('get B'))
        self.run_batch('cancel')

    def test_delayed_panel_wait_stops_a_write(self):
        self.fixture("""<button onclick="setTimeout(()=>panel.hidden=false,250)">Start</button>
            <button onclick="out.textContent='sent'">Send</button>
            <aside hidden id=panel><button>Review</button></aside><output id=out>idle</output>""")
        result = self.run_batch('click Start;wait visible Review 1200;click Send')
        self.assertIn('PAUSE new_ui', result)
        self.assertIn('button:Review', result)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_strict_allows_inspected_panel_and_row(self):
        page = """<button onclick="p.hidden=false">Next</button><aside hidden id=p><button>Confirm</button></aside>
            <table aria-label=Orders><tr><td>INV</td><td>42</td></tr></table>"""
        result = subprocess.run([native.ROOT/'bin/que', '--agent', '--offline', '--strict'],
            input='open "data:text/html,' + quote(page) + '"\nclick Next;click Confirm\nrow Orders INV\ncancel\nquit\n',
            capture_output=True, text=True, timeout=20)
        self.assertIn('PAUSE new_ui', result.stdout)
        self.assertIn('cell:42', result.stdout)
        self.assertIn('PAUSE held sent=false remaining=1', result.stdout)
        self.assertEqual(result.returncode, 0, result)

    def test_strict_failure_survives_cancel(self):
        result = subprocess.run([native.ROOT/'bin/que', '--agent', '--offline', '--strict'],
            input='open "data:text/html,<output>Draft</output>"\nwait visible Approved 25\ncancel\nquit\n',
            capture_output=True, text=True, timeout=20)
        self.assertIn('PAUSE effect_timeout', result.stdout)
        self.assertNotEqual(result.returncode, 0)

    def test_outline_lookup_and_rebase(self):
        self.start()
        rows = ''.join(f'<tr><td>Order{i}</td><td>{i*7}</td></tr>' for i in range(50))
        page = """<button onclick="document.querySelector('td').textContent='Revised'">Edit</button>"""
        page += f'<table>{rows}</table>'
        cmd = 'open "data:text/html,' + quote(page) + '" outline'
        view = self.run_batch(cmd)
        self.assertIn('table rows=50', view)
        table = re.search(r'(\d+) table rows=50', view)[1]
        self.assertNotIn('cell:', view)
        self.assertEqual(self.run_batch('observe'), 'DONE')
        record = self.run_batch('row ' + table + ' Order12')
        self.assertIn('cell:84', record)
        self.assertEqual(record.count(' cell:'), 2)
        edited = self.run_batch('click Edit')
        self.assertIn('cell:Revised', edited)
        self.assertEqual(edited.count(' cell:'), 100)
        self.assertEqual(edited, self.run_batch('full'))
        self.run_batch(cmd)
        self.assertEqual(self.run_batch('full').count(' cell:'), 100)

    def test_outline_preserves_interactive_and_small_tables(self):
        self.start()
        rows = '<tr><td>A</td></tr>' * 22
        for content in (rows + '<tr><td><button>Send</button></td></tr>',
                        rows + '<tr><td><span role=checkbox>Send</span></td></tr>',
                        rows + '<tr onclick="alert(1)"><td>Review</td></tr>',
                        '<tr><td>A</td></tr>'):
            page = f'<table>{content}</table>'
            view = self.run_batch('open "data:text/html,' + quote(page) + '" outline')
            self.assertNotIn('outline', view)
            self.assertIn('cell:A', view)
            if 'Send' in page:
                self.assertRegex(view, r'(button|checkbox).*:Send')

    def test_filtered_frames_keep_original_indices(self):
        self.fixture("""<iframe name=a></iframe><iframe name=b srcdoc="<button>Child</button>"></iframe>""")
        self.assertEqual(self.run_batch('frames ending "missing"'), 'FRAMES []\nDONE')
        data = json.loads(self.run_batch('frames ending "srcdoc"').splitlines()[0][7:])
        self.assertEqual([(r['frame'],r['name']) for r in data], [(2,'b')])
        self.assertIn('button:Child', self.run_batch('frame 2'))

    def test_refs_allocated_after_switch_are_unique(self):
        first = self.fixture("""<button onclick="b.hidden=false">Next</button><button hidden id=b>More</button>""")
        self.run_batch('newtab')
        second = self.run_batch('open "data:text/html,<button>Child</button>"')
        self.run_batch('tab 1')
        changed = self.run_batch('click Next')
        ids = [re.search(r'(\d+) button[^:]*:' + name, data)[1]
               for data, name in [(first, 'Next'), (second, 'Child'), (changed, 'More')]]
        self.assertEqual(len(set(ids)), 3)
        self.assertIn('PAUSE new_ui', changed)
        self.run_batch('cancel')
        self.assertIn('PAUSE stale_ref', self.run_batch('click ' + ids[1]))
        self.run_batch('cancel')

if __name__ == '__main__':
    unittest.main()
