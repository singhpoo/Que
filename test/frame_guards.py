"""Frame-specific safety checks. Local HTTP renderer cases live in benchmarks/frames."""
import base64
import html
import re
import struct
import unittest
import native


def embed(content, attrs=''):
    return f'<iframe {attrs} srcdoc="{html.escape(content, quote=True)}"></iframe>'


class FrameGuards(unittest.TestCase):
    start = native.Native.start
    fixture = native.Native.fixture
    run_batch = native.Native.run_batch
    finish = native.Native.finish

    def enter(self, page, index=1):
        self.fixture(page)
        self.run_batch('frames')
        reply = self.run_batch(f'frame {index}')
        self.assertIn(f'FRAME {index}', reply)
        return reply

    def test_mask_blocks_focus_and_fill_before_input(self):
        inside = """<input aria-label=Name onfocus="out.textContent='focused'">
            <output id=out>idle</output>"""
        self.enter(embed(inside) + '<div style="position:fixed;inset:0">Cover</div>')
        self.assertIn('PAUSE occluded sent=false', self.run_batch('fill Name private'))
        self.assertIn('status:idle', self.run_batch('full'))
        self.assertIn('"value":""', self.run_batch('get Name'))
        self.run_batch('cancel')

    def test_mask_after_pointer_down_never_replays_partial_click(self):
        inner = """<button onmousedown="out.textContent=Number(out.textContent)+1;
            parent.document.getElementById('cover').hidden=false">Charge</button>
            <output id=out>0</output>"""
        self.enter(embed(inner) + '<div hidden id=cover style="position:fixed;inset:0">Cover</div>')
        self.assertIn('ERROR outcome_unknown', self.run_batch('click Charge;click Charge'))
        self.assertIn('nothing paused', self.run_batch('resume'))
        self.assertIn('status:1', self.run_batch('full'))

    def test_parent_mask_blocks_semantic_widget(self):
        inside = '<select aria-label=Mode><option>Draft</option><option>Live</option></select>'
        self.enter(embed(inside) + '<div style="position:fixed;inset:0">Cover</div>')
        self.assertIn('PAUSE occluded sent=false', self.run_batch('select Mode Live'))
        self.assertIn('"value":"Draft"', self.run_batch('get Mode'))
        self.run_batch('cancel')

    def test_switch_does_not_redirect_typing(self):
        self.fixture('<input aria-label=Parent>' + embed('<input aria-label=Child>'))
        self.run_batch('focus Parent')
        self.run_batch('frames')
        self.run_batch('frame 1')
        for op in ('type secret', 'press X'):
            self.assertIn('PAUSE frame_not_focused sent=false', self.run_batch(op))
            self.run_batch('cancel')
        self.assertIn('"value":"safe"', self.run_batch('focus Child;type safe;get Child'))
        self.run_batch('frame main')
        self.assertIn('"value":""', self.run_batch('get Parent'))

    def test_removed_frame_number_cannot_retarget_sibling(self):
        content = """<button onclick="out.textContent='wrong'">Save</button><output id=out>idle</output>"""
        self.fixture('<button onclick="a.remove()">Close</button>'+embed(content,'id=a')+embed(content))
        self.run_batch('frames')
        self.run_batch('click Close')
        self.assertIn('ERROR', self.run_batch('frame 1'))
        self.assertRegex(self.run_batch('full'), r'button(?: focus)?:Close')
        self.run_batch('frames')
        self.assertIn('status:idle', self.run_batch('frame 1'))

    def test_old_reference_cannot_write_same_named_sibling(self):
        content = '<input aria-label=Region>'
        old = self.enter(embed(content) + embed(content))
        key = re.search(r'(\d+) textbox:Region',old)[1]
        self.run_batch('frame 2')
        self.assertIn('PAUSE stale_ref sent=false', self.run_batch(f'fill {key} wrong'))
        self.assertIn('"value":""', self.run_batch('get Region'))
        self.run_batch('cancel')

    def test_transparent_frame_cannot_get_background_click(self):
        self.enter(embed('<button>Deploy</button>', 'style="opacity:0"'))
        self.assertIn('PAUSE occluded sent=false', self.run_batch('click Deploy'))
        self.run_batch('cancel')

    def test_rotated_frame_stops_without_click(self):
        self.enter(embed("""<button onclick="out.textContent='clicked'">Send</button>
            <output id=out>idle</output>""",'style="transform:rotate(8deg)"'))
        self.assertIn('PAUSE occluded sent=false', self.run_batch('click Send'))
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_scaled_clip_dimensions(self):
        self.enter(embed('<button>Crop</button>', 'style="transform:scale(.5);transform-origin:0 0"'))
        result = self.run_batch('image 4 4 80 40')
        png = base64.b64decode(result.splitlines()[0].split(' ')[1])
        self.assertEqual(struct.unpack('>II',png[16:24]), (40,20))

    def test_modal_after_first_action_holds_queued_write(self):
        inner = """<button onclick="parent.document.querySelector('dialog').showModal()">Open</button>
            <button onclick="out.textContent='sent'">Send</button><output id=out>idle</output>"""
        self.enter(embed(inner) + '<dialog>Review</dialog>')
        result = self.run_batch('click Open;click Send')
        self.assertIn('MAIN ', result)
        self.assertIn('dialog focus:Review', result)
        self.assertIn('PAUSE new_ui sent=true remaining=1', result)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')
        self.assertIn('dialog', self.run_batch('frame main'))

if __name__ == '__main__':
    unittest.main()
