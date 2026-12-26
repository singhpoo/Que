"""An opt-in screen contract can never approve extra controls by accident."""
import time
import unittest
import native


class ExpectedUI(unittest.TestCase):
    run_batch = native.Native.run_batch
    fixture = native.Native.fixture
    finish = native.Native.finish
    start = native.Native.start

    batch = ('click Settings;expect-ui panel Preferences;expect-ui switch Voices enabled checked;'
             'expect-ui button Back unpressed;click Voices;expect status once')

    def settings(self, extra='', checked='true'):
        self.fixture(f"""
            <button onclick="prefs.hidden=false">Settings</button>
            <aside id=prefs aria-label=Preferences hidden>
              <button role=switch aria-checked="{checked}" onclick="
                  out.textContent=out.textContent==='idle'?'once':'twice'">
                <span>Voices</span><i></i>
              </button>
              <button aria-pressed=false>Back</button>
              {extra}
            </aside>
            <output id=out>idle</output>
        """)

    def held(self, cause):
        result = self.run_batch(self.batch)
        self.assertIn('UI_MISMATCH ', result)
        self.assertIn(cause, result)
        self.assertIn('PAUSE new_ui sent=true remaining=2', result)
        self.assertIn('status:idle', self.run_batch('full'))
        self.assertEqual(self.run_batch('cancel'), 'DONE')

    def test_declared_screen_returns_delta_and_runs_tail(self):
        self.settings()
        result = self.run_batch(self.batch)
        self.assertIn('panel:Preferences', result)
        self.assertIn('switch [x]:Voices', result)
        self.assertIn('status:once', result)
        self.assertTrue(result.endswith('DONE'), result)

    def test_unlisted_review_panel(self):
        self.settings('<aside aria-label=Review><button>Approve</button></aside>')
        self.held('unexpected_control')

    def test_changed_checkbox(self):
        self.settings(checked='false')
        self.held('unexpected_state')

    def test_extra_control(self):
        self.settings('<button>Buy</button>')
        self.held('unexpected_control')

    def test_ambiguous_or_missing_controls(self):
        self.settings('<button>Back</button>')
        self.held('ambiguous')

    def test_cannot_whitelist_modal(self):
        self.settings('<div role=dialog aria-label=Review>Details</div>')
        self.batch = self.batch.replace(';click Voices', ';expect-ui dialog Review;click Voices')
        self.held('review_required')

    def test_declarations_apply_to_one_click_only(self):
        self.settings()
        result = self.run_batch('click Settings;click Voices')
        self.assertIn('PAUSE new_ui sent=true remaining=1', result)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_missing_change_holds_tail_without_repeating_click(self):
        self.fixture("""<button onclick="n.textContent=1+Number(n.textContent)">Start</button>
          <output id=n>0</output><button onclick="n.textContent=99">Save</button>""")
        result = self.run_batch('click Start;expect-ui panel Settings;click Save')
        self.assertIn('no_new_ui', result)
        self.assertIn('PAUSE ui_mismatch sent=true remaining=1', result)
        self.assertIn('status:1', self.run_batch('full'))
        self.run_batch('cancel')

    def test_bad_contract_fails_before_click(self):
        self.settings()
        for bad in ['expect-ui panel Preferences', 'click Settings;expect-ui button',
                    'point 10 10;expect-ui button Back',
                    'click Settings;expect-ui button Back;expect-ui button Back',
                    'click Settings;expect-ui button Back enabled disabled',
                    'click Settings;expect-ui button Back wait 10001',
                    'click Settings;expect-ui button Back wait 500;expect-ui panel Preferences wait 300',
                    'click Settings;expect-ui button Back wait -1',
                    'click Settings;expect-ui switch Voices checkd',
                    'click Settings;' + ';'.join(f'expect-ui button b{i}' for i in range(128))]:
            self.assertTrue(self.run_batch(bad).startswith('ERROR'), bad)
        self.assertNotIn('panel:Preferences', self.run_batch('full'))

    def test_wait_stops_on_first_unexpected_change(self):
        self.fixture("""
          <button onclick="setTimeout(()=>extra.hidden=false,50);
                           setTimeout(()=>save.hidden=false,200)">Edit</button>
          <button hidden id=extra>Unexpected</button>
          <button hidden id=save onclick="receipt.textContent='sent'">Save</button>
          <output id=receipt>idle</output>""")
        reply = self.run_batch('click Edit;expect-ui button Save wait 800;click Save')
        self.assertIn('button:Unexpected', reply)
        self.assertIn('UI_MISMATCH', reply)
        self.assertIn('PAUSE new_ui sent=true remaining=1', reply)
        self.assertIn('status:idle', self.run_batch('full'))
        self.run_batch('cancel')

    def test_losing_focus_alone_is_a_normal_click_effect(self):
        self.fixture("""
          <input aria-label=Search>
          <button onclick="edit.hidden=false">Show</button>
          <button id=edit hidden>Edit</button>""")
        reply = self.run_batch('fill Search q;click Show;expect-ui button Edit;click Edit')
        self.assertTrue(reply.endswith('DONE'), reply)

    def test_focus_loss_cannot_hide_another_state_change(self):
        self.fixture("""
          <input id=search aria-label=Search>
          <button onclick="search.disabled=true;edit.hidden=false">Show</button>
          <button id=edit hidden>Edit</button>""")
        reply = self.run_batch('fill Search q;click Show;expect-ui button Edit;click Edit')
        self.assertIn('unexpected_control', reply)
        self.assertIn('PAUSE new_ui sent=true remaining=1', reply)
        self.run_batch('cancel')

    def test_wait_for_delayed_first_screen_preserves_intermediate_status(self):
        self.fixture("""
          <button onclick="receipt.textContent='loading';
                           setTimeout(()=>save.hidden=false,110)">Edit</button>
          <button hidden id=save onclick="receipt.textContent='sent'">Save</button>
          <output id=receipt>idle</output>""")
        reply = self.run_batch('click Edit;expect-ui button Save enabled wait 900;click Save')
        self.assertIn('status:loading', reply)
        self.assertIn('button:Save', reply)
        self.assertIn('status:sent', reply)
        self.assertTrue(reply.endswith('DONE'), reply)

    def test_wait_timeout_does_not_rerun_trigger(self):
        self.fixture("""
          <button onclick="receipt.textContent=Number(receipt.textContent)+1">Edit</button>
          <output id=receipt>0</output>""")
        result = self.run_batch('click Edit;expect-ui button Save wait 80;click Edit')
        self.assertIn('PAUSE ui_mismatch sent=true remaining=1', result)
        self.assertIn('status:1', self.run_batch('full'))
        self.run_batch('cancel')

    def test_replan_replaces_only_unsent_tail(self):
        self.settings()
        stopped = self.run_batch('click Settings;click Voices;click Voices')
        self.assertIn('sent=true remaining=2', stopped)
        after = self.run_batch('replan;click Voices;expect status once')
        self.assertTrue(after.endswith('DONE'), after)
        self.assertIn('status:once', self.run_batch('full'))

    def test_invalid_replan_keeps_original_tail(self):
        self.settings()
        self.run_batch('click Settings;click Voices')
        for bad in ('replan', 'replan;unknown', 'click Settings;replan',
                    'replan;resume', 'replan;click Voices;cancel'):
            self.assertIn('ERROR', self.run_batch(bad))
            self.assertIn('held sent=false remaining=1', self.run_batch('observe'))
        self.assertIn('status:once', self.run_batch('resume'))

    def test_replan_cannot_bypass_changed_revision(self):
        self.fixture("""
          <button onclick="save.hidden=false;setTimeout(()=>out.textContent='changed',100)">Edit</button>
          <button id=save hidden onclick="out.textContent='sent'">Save</button>
          <output id=out>idle</output>""")
        self.assertIn('remaining=1', self.run_batch('click Edit;click Edit'))
        time.sleep(.18)
        self.assertIn('status:changed', self.run_batch('observe'))
        changed = self.run_batch('replan;click Save')
        self.assertIn('PAUSE state_changed sent=false remaining=1', changed)
        self.assertIn('status:changed', self.run_batch('full'))
        self.assertIn('status:sent', self.run_batch('resume'))


if __name__ == '__main__':
    unittest.main()
