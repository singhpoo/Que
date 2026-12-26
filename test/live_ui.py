"""Public protocol checks for switch captions and continuously updating pages."""
import json
import unittest

import native


class LiveUI(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    def query(self, command):
        result = self.run_batch(command)
        answers = [s[6:] for s in result.splitlines() if s.startswith('QUERY ')]
        self.assertEqual(len(answers), 1, result)
        return json.loads(answers[0])

    def test_settings_switches_survive_rebuild(self):
        labels = ['Tilt steering', 'Reverse tilt', 'Game audio', 'Music', 'Voices', 'Camera motion']
        switches = ''.join(f'<button role="switch" aria-checked="false">'
                           f'<span>{label}</span><i aria-hidden="true">OFF</i></button>'
                           for label in labels)
        self.fixture(f'<main id="settings">{switches}</main>'
                     '<button onclick="settings.innerHTML=settings.innerHTML">Rebuild</button>')
        initial = set()
        for attempt in range(2):
            for name in labels:
                response = self.query('find role switch name ' + json.dumps(name))
                self.assertEqual(response['count'], 1, (attempt, name, response))
                ref = response['hits'][0]['id']
                self.assertNotIn(ref, initial)
                initial.add(ref)
                self.assertFalse(self.query(f'get {ref}')['checked'])
            if not attempt:
                result = self.run_batch('click Rebuild')
                self.assertIn('PAUSE new_ui sent=true', result)
                self.run_batch('cancel')

    def test_caption_changes_interrupt_and_explicit_labels_win(self):
        view = self.fixture("""
            <span id=label>External</span>
            <button role=switch aria-checked=true aria-labelledby=label><span>Visible</span></button>
            <button role=switch aria-checked=false aria-label=Internal>
              <span>Caption</span><i></i></button>
            <button role=switch aria-checked=false onclick="this.setAttribute('aria-checked','true')">
              <span id=caption>Voice</span><i></i></button>
            <button onclick="caption.textContent='Camera'">Rename</button>
        """)
        self.assertIn('switch [ ]:Voice', view)
        ref = self.query('find role switch name External')['hits'][0]['id']
        self.assertTrue(self.query(f'get {ref}')['checked'])
        self.assertEqual(self.query('get Internal')['text'], 'Caption')
        changed = self.run_batch('click Rename;click Voice')
        self.assertIn('PAUSE new_ui sent=true remaining=1', changed)
        self.assertIn('switch [ ]:Camera', changed)
        self.assertFalse(self.query('get Camera')['checked'])
        self.run_batch('cancel')
        self.assertTrue(self.run_batch('click Camera;wait checked Camera').endswith('DONE'))

    def test_live_clock_does_not_duplicate_or_lose_clicks(self):
        self.fixture("""
            <button onclick="receipt.textContent=String(++clicks)">Pause race</button>
            <output id=receipt>0</output><div id=clock></div>
            <script>
              let clicks=0, ticks=0
              function tick(){clock.textContent=String(++ticks);requestAnimationFrame(tick)}
              tick()
              setInterval(()=>clock.textContent=String(++ticks), 1)
            </script>
        """)
        for expected in range(1, 17):
            result = self.run_batch('click "Pause race";expect status ' + str(expected))
            self.assertTrue(result.endswith('DONE'), result)
            self.assertIn('status:' + str(expected), result)
        self.assertIn('status:16', self.run_batch('full'))

    def test_live_clock_cannot_bypass_review_or_replacement(self):
        self.fixture("""
          <button onclick="start()">Start</button>
          <button id=pay onclick="receipt.textContent='sent'">Pay</button>
          <output id=receipt>idle</output><div id=clock></div>
          <div id=cover hidden style="position:fixed;inset:0">Loading</div>
          <div role=dialog id=review hidden>Review</div>
          <script>
            let ticks=0
            function start(){
              setInterval(()=>clock.textContent=String(++ticks), 1)
              cover.hidden=false
              setTimeout(()=>{
                pay.replaceWith(pay.cloneNode(true))
                review.hidden=false
                cover.hidden=true
              },65)
            }
          </script>
        """)
        result = self.run_batch('click Start;click Pay')
        self.assertIn('sent=false remaining=1', result)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_wait_and_gone_can_be_literal_labels(self):
        self.fixture('<button>wait</button><button>gone</button><button>details</button>')
        for name in ('wait', 'gone', 'details'):
            self.assertEqual(self.query(f'find name "{name}" details')['hits'][0]['name'], name)
            self.assertEqual(self.query(f'find role button name "{name}" details wait 300')['count'], 1)

    def test_effective_disabled_state_matches_find_and_input(self):
        self.fixture("""
            <section aria-disabled=true><button aria-label=Apply>Go</button></section>
            <div inert><button>Archive</button></div>
            <div aria-disabled=true id=host></div>
            <script>
              host.attachShadow({mode:"open"}).innerHTML='<button>Upload</button>'
            </script>""")
        for name in ('Apply', 'Archive', 'Upload'):
            hit = self.query(f'find name {name} details')['hits'][0]
            self.assertFalse(hit['enabled'])
            self.assertTrue(hit['disabled'])
            self.assertIn('PAUSE disabled sent=false', self.run_batch(f'click {name}'))
            self.run_batch('cancel')


if __name__ == '__main__':
    unittest.main()
