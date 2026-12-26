"""Agent-visible wait semantics and optional initial summaries."""
import json
import re
import unittest
from urllib.parse import quote

import native


class Features(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    start = native.Native.start
    finish = native.Native.finish

    def query(self, command):
        result = self.run_batch(command)
        self.assertTrue(result.endswith('DONE'), result)
        return json.loads(next(l[6:] for l in result.splitlines() if l.startswith('QUERY ')))

    def test_find_wait_consumes_only_a_satisfied_read_before_new_ui(self):
        self.fixture("""<button onclick="setTimeout(()=>editor.hidden=false,140)">Reveal</button>
            <input id=editor hidden aria-label=Note><button onclick="receipt.textContent='Sent'">Send</button>
            <output id=receipt>Draft</output>""")
        result = self.run_batch('click Reveal;find role textbox name Note wait 1500;click Send')
        self.assertIn('PAUSE new_ui sent=false remaining=1',result)
        self.assertIn('"count":1',result)
        self.assertIn('textbox:Note',result)
        self.assertNotIn('status:Sent',result)
        self.run_batch('cancel')
        self.assertIn('status:Draft',self.run_batch('full'))

    def test_an_unrelated_control_interrupts_wait_without_losing_it(self):
        self.fixture("""<button onclick="setTimeout(()=>banner.hidden=false,140)">Reveal</button>
            <button hidden id=banner>Cancel</button><output>Draft</output>""")
        result = self.run_batch('click Reveal;find role textbox wait 600;click Cancel')
        self.assertIn('PAUSE new_ui sent=false remaining=2',result)
        self.assertNotIn('QUERY ',result)
        self.assertIn('button:Cancel',result)
        self.run_batch('cancel')
        self.assertIn('PAUSE effect_timeout sent=false remaining=1',
                      self.run_batch('find role textbox wait 40'))
        self.run_batch('cancel')
        self.assertEqual(self.query('find role textbox')['count'],0)

    def test_gone_wait_and_intermediate_deltas(self):
        self.fixture("""<button onclick="finish()">Start</button><output id=state>Draft</output>
            <span id=progress>Working</span><script>function finish(){
              setTimeout(()=>state.textContent='Stored',40)
              setTimeout(()=>progress.remove(),100)
            }</script>""")
        result = self.run_batch('click Start;find text Working gone 1000')
        self.assertTrue(result.endswith("DONE"),result)
        self.assertIn('status:Stored',result)
        self.assertIn('-[',result)
        self.assertIn('QUERY {"count":0,"hits":[]}',result)
        self.assertIn('PAUSE effect_timeout',self.run_batch('find role button gone 0'))

    def test_wait_reads_nth_and_property_changes_without_attribute_events(self):
        self.fixture("""<label><input type=checkbox id=chk>Updated</label><button>Item</button>
          <button>Item</button><button onclick="setTimeout(()=>chk.checked=true,100)">Start</button>""")
        res = self.query('find role button name Item nth 1 wait 0')
        self.assertEqual((res['count'],len(res['hits'])), (2,1))
        check = self.run_batch("click Start;wait checked Updated 1500")
        self.assertIn('[x]',check)
        self.assertTrue(check.endswith('DONE'),check)
        self.assertIn('PAUSE effect_timeout',self.run_batch('find role button name Item nth 2 wait 10'))

    def test_wait_validates_before_mutation_and_rejects_partial_absence(self):
        self.start()
        self.run_batch('open data:text/html,'+quote(
            '<input aria-label=Note><p style="margin-top:2600px">Outside</p>')+' viewport')
        self.assertIn('PAUSE partial_view',self.run_batch('find text Outside gone 0'))
        self.run_batch('cancel')
        for invalid in ['find role textbox wait -1','find wait 3','find role textbox wait 10001',
                        'find role textbox nth 0 gone 50','find role textbox wait 10 gone 5']:
            self.assertIn('ERROR',self.run_batch("fill Note oops;"+invalid),invalid)
        self.assertNotIn('oops',self.run_batch('full'))

    def test_brief_keeps_index_and_reports_every_new_control(self):
        self.start()
        html = '<h1>Accounts</h1><input aria-label=Filter><output id=state>Draft</output>'
        html += ''.join('<button>Edit '+str(i)+'</button>' for i in range(100))
        html += """<button onclick="box.hidden=false">More</button>
            <button onclick="state.textContent='Sent'">Send</button>
            <aside id=box hidden><button>Inspect</button></aside>"""
        url = 'data:text/html,'+quote(html)
        info = self.run_batch('open '+url+' dom brief')
        stats = json.loads(next(l[6:] for l in info.splitlines() if l.startswith('brief ')))
        self.assertLessEqual(stats['shown'],32)
        self.assertGreater(stats['indexed'],100)
        self.assertNotIn('Edit 99',info)
        target=self.query('find role button name "Edit 99"')['hits'][0]['id']
        self.assertEqual(self.query('get '+str(target))['name'],'Edit 99')
        result = self.run_batch("click More;click Send")
        self.assertIn('button:Inspect',result)
        self.assertIn('PAUSE new_ui sent=true remaining=1',result)
        self.run_batch('cancel')
        complete=self.run_batch('full')
        self.assertIn('Edit 99',complete)
        self.assertIn('status:Draft',complete)
        self.assertNotIn('brief ',complete)
        self.assertIn('ERROR',self.run_batch('open '+url+' brief viewport'))
        self.assertIn('ERROR',self.run_batch('open '+url+' brief outline'))

    def test_brief_modal_restoration_never_masks_new_or_changed_controls(self):
        self.start()
        page = """<button onclick="back.hidden=true;panel.hidden=false">Show</button>
            <main id=back>"""
        page += ''.join(f'<button id=b{i}>Edit {i}</button>' for i in range(130))
        page += """<input aria-label="Secret" type=password value="secret-never-shown"></main>
            <aside id=panel hidden>
            <button onclick="b115.textContent='Changed'; b117.replaceWith(b117.cloneNode(true));
                panel.hidden=true;back.hidden=false">Dismiss</button></aside>"""
        self.run_batch('open data:text/html,'+quote(page)+' brief')
        known=self.query('find role button name "Edit 113"')['hits'][0]['id']
        hidden=self.run_batch('click Show')
        self.assertGreater(json.loads(next(l[6:] for l in hidden.splitlines()
                                            if l.startswith('brief ')))['hidden'],100)
        removed=json.loads(next(l[1:] for l in hidden.splitlines() if l.startswith('-[')))
        self.assertIn(known,removed)
        self.assertIn('PAUSE new_ui',hidden)
        self.run_batch('cancel')
        restored=self.run_batch('click Dismiss;click "Edit 113"')
        self.assertGreater(json.loads(next(l[6:] for l in restored.splitlines()
                                            if l.startswith('brief ')))['restored'],100)
        self.assertIn('PAUSE new_ui sent=true remaining=1',restored)
        self.assertIn('button:Edit 113',restored)
        self.assertIn('button:Changed',restored)
        self.assertIn('button:Edit 117',restored)
        self.assertNotIn('button:Edit 118',restored)
        self.assertNotIn('secret-never-shown',restored)
        self.run_batch('cancel')
        self.assertEqual(self.query('find name "Edit 118"')['count'],1)
        self.assertIn('button:Edit 118',self.run_batch('full'))

    def test_brief_reverts_to_ordered_deltas_after_full(self):
        self.start()
        page = """<button onclick="list.prepend(list.lastChild)">Shift</button><main id=list>"""
        page += ''.join(f'<div>Row {i}</div>' for i in range(60))+'</main>'
        self.run_batch('open data:text/html,'+quote(page)+' brief')
        self.assertNotIn('splice ',self.run_batch('click Shift'))
        full = self.run_batch('full')
        self.assertRegex(full,r"\d+:Row 59")
        self.assertIn('splice ',self.run_batch('click Shift'))


if __name__ == '__main__':
    unittest.main()
