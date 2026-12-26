"""Agent protocol coverage for exact text, windowed indices and nested frames."""
import html
import json
import re
import unittest
from urllib.parse import quote

import native


class Scale(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    def test_rendered_text_round_trip(self):
        source = 'foo   bar\n  baz\t"quoted"\n\nDONE\nPAUSE test;click X\n' + 'z' * 1700
        view = self.fixture('<pre>' + html.escape(source) + '</pre><textarea aria-label="Paste"></textarea>'
                            '<button onclick="out.textContent=document.querySelector(\'textarea\').value==='
                            'document.querySelector(\'pre\').innerText?\'ok\':\'wrong\'">Check</button>'
                            '<output id=out></output>')
        ref = re.search(r'(\d+):foo bar', view)[1]
        reply = self.run_batch('text ' + ref)
        self.assertEqual(len(reply.splitlines()), 2, reply)
        value = json.loads(reply.splitlines()[0][6:])['text']
        self.assertEqual(value, source)
        reply = self.run_batch('fill Paste ' + json.dumps(value) + ';click Check')
        self.assertIn('status:ok', reply)

    def test_text_never_returns_password_or_hidden_copy(self):
        self.fixture('<input aria-label=Secret type=password value=hiddenvalue>'
                     '<aside aria-label=Details>Order <span hidden>hiddenvalue</span>12</aside>')
        value = self.run_batch('text Details')
        self.assertIn('Order 12', value)
        self.assertNotIn('hiddenvalue', value)
        value = self.run_batch('text Details details')
        self.assertIn('Order 12', value)
        self.assertNotIn('hiddenvalue', value)
        value = self.run_batch('text Secret details')
        self.assertIn('PAUSE not_text', value)
        self.assertNotIn('hiddenvalue', value)
        self.run_batch('cancel')
        value = self.run_batch('text Secret')
        self.assertIn('PAUSE not_text', value)
        self.assertNotIn('hiddenvalue', value)

    def test_large_document_automatically_windows_and_scrolls(self):
        view = self.fixture("""<style>p{height:50px;margin:0}</style>
        <div></div><script>document.body.insertAdjacentHTML('beforeend',
          Array.from({length:5100},(_,i)=>'<p>Item '+i+'</p>').join(''))</script>""")
        self.assertIn('viewport', view)
        self.assertIn('Item 0', view)
        self.assertLess(len(view.splitlines()), 50)
        ref = re.search(r'(\d+):Item 0', view)[1]
        change = self.run_batch('wheel 400 400 0 600000;wait 100')
        self.assertIn('Item 5099', change)
        self.assertIn('-[', change)
        self.assertIn('PAUSE stale_ref', self.run_batch('text ' + ref))
        self.run_batch('cancel')
        view = self.run_batch('full')
        self.assertIn('viewport', view)
        self.assertIn('Item 5099', view)
        self.assertNotIn('Item 0', view)

    def test_incremental_growth_switches_to_viewport(self):
        self.fixture("""<button onclick="loadRows()">Load</button>
            <script>function loadRows() {
              document.body.insertAdjacentHTML('beforeend',
                Array.from({length:4400}, (_,i)=>'<p>Entry '+i+'</p>').join(''))
            }</script>""")
        delta = self.run_batch('click Load')
        self.assertIn('viewport', delta)
        self.assertIn('Entry 0', delta)
        self.assertNotIn('Entry 4399', delta)
        self.assertTrue(delta.endswith('DONE'), delta)
        self.assertIn('Entry 4399', self.run_batch('wheel 250 250 0 300000;wait 100'))

    def test_exact_copy_refuses_oversized_text_without_truncation(self):
        view = self.fixture("""<pre id=source></pre>
            <script>source.textContent='A'.repeat(65537)</script>""")
        ref = re.search(r'(\d+):AAA', view)[1]
        self.assertIn('PAUSE text_too_large', self.run_batch('text ' + ref))
        self.run_batch('cancel')
        self.assertIn('PAUSE text_too_large', self.run_batch('text ' + ref + ' details'))

    def test_viewport_margin_and_full_reset(self):
        self.start()
        page = '<p>Start</p><p style="position:absolute;top:105vh">Near</p><p style="position:absolute;top:600vh">Far</p>'
        view = self.run_batch('open "data:text/html,' + quote(page) + '" viewport')
        self.assertIn('viewport', view)
        self.assertIn(':Near', view)
        self.assertNotIn(':Far', view)
        full = self.run_batch('full')
        self.assertIn(':Far', full)
        self.assertNotIn('viewport', full)
        self.assertIn('Far', self.run_batch('text Far'))

    def test_nested_coordinates_and_parent_delta(self):
        self.nested()
        self.assertIn('DONE', self.run_batch('click Send'))
        view = self.run_batch('frame main')
        if 'status:sent' not in view:
            view = self.run_batch('expect status sent')
        self.assertIn('status:sent', view)

    def test_return_to_child_preserves_nested_index(self):
        self.nested()
        self.run_batch('frame main')
        # The same leaf can be re-entered while still attached. An initial
        # snapshot would indicate that its isolated world was discarded.
        self.assertNotIn('button:Send', self.run_batch('frame 3'))
        self.assertIn('button:Send', self.run_batch('full'))
        self.run_batch('frame main')
        listing = self.run_batch('frames')
        self.assertIn('"parent":1', listing)

    def test_intermediate_cover_blocks_nested_click(self):
        self.nested(cover=True)
        self.assertIn('PAUSE occluded sent=false', self.run_batch('click Send'))
        self.run_batch('cancel')
        self.run_batch('frame main')
        self.assertIn('status:idle', self.run_batch('full'))

    def nested(self, cover=False):
        def frame(name, content):
            return (f'<iframe name="{name}" style="width:75%;height:60vh;margin:12px;border:5px solid" '
                    f'srcdoc="{html.escape(content, quote=True)}"></iframe>')
        inner = frame('inner', """<button onclick="top.postMessage('sent','*')">Send</button>""")
        if cover:
            inner += '<div style="position:fixed;inset:0;background:red">Block</div>'
        self.fixture('<output id=o>idle</output><script>onmessage=e=>o.textContent=e.data</script>'
                     + frame('outer', inner) + frame('sibling', '<p>Other</p>'))
        listing = json.loads(self.run_batch('frames').splitlines()[0][7:])
        self.assertEqual([(f['name'], f['parent']) for f in listing],
                         [('outer', 0), ('sibling', 0), ('inner', 1)])
        self.assertIn('button:Send', self.run_batch('frame 3'))


if __name__ == '__main__':
    unittest.main()
