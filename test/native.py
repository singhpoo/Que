"""Exercise the public Rust binary over stdin without a JS host."""
import base64
import json
import re
import tempfile
import os
from pathlib import Path
from subprocess import PIPE, DEVNULL, Popen
import time
import unittest
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]


class Native(unittest.TestCase):
    def test_patch_and_full_agree(self):
        first=self.fixture("""<button onclick="revise()">Next</button>
          <main id=items><div>A</div><div>B</div><div>C</div></main>
          <input aria-label=Source><output id=total>0</output>
          <script>
          let i=0
          function revise(){
            i++; total.textContent=i
            document.querySelector('input').value='v'+i
            if(i%4===1)items.insertAdjacentHTML('afterbegin','<div>New '+i+'</div>')
            if(i%4===2)items.appendChild(items.firstElementChild)
            if(i%4===3)items.firstElementChild.textContent='Text'+i
            if(i%4===0)items.lastElementChild.remove()
          }
          </script>""")
        def snapshot(text):
            return [s for s in text.splitlines() if re.match(r"^\d",s)]
        def key(s):
            return int(re.match(r"\d+",s).group())
        state=snapshot(first)
        for i in range(40):
            delta=self.run_batch("click Next")
            self.assertTrue(delta.endswith("DONE"),delta)
            data={key(s):s for s in state}
            order=list(data)
            added=[]
            changed=False
            for line in delta.splitlines():
                if line.startswith('+'):
                    k=key(line[1:])
                    if k not in data:added.append(k)
                    data[k]=line[1:]
                if line.startswith('-'):
                    order=[k for k in order if k not in json.loads(line[1:])]
                if line.startswith('splice '):
                    start,count,ids=json.loads(line[7:])
                    order[start:start+count]=ids
                    changed=True
            if not changed:order.extend(added)
            state=[data[k] for k in order]
            self.assertEqual(state,snapshot(self.run_batch("full")),i)

    def test_navigation_invalidates_old_ids(self):
        self.fixture('<button onclick="location.href=\'about:blank\'">Next</button><button>Buy</button>')
        result=self.run_batch("click Next;click Buy")
        self.assertIn("PAUSE navigation",result)
        self.assertIn("remaining=1",result)
        self.run_batch("cancel")
        self.assertNotIn("Buy",self.run_batch("full"))

    def test_masked_and_disabled(self):
        self.fixture('<input aria-label=Pass type=password><button disabled>Go</button>')
        out=self.run_batch("fill Pass private;click Go")
        self.assertNotIn("private",out)
        self.assertIn("PAUSE disabled sent=false",out)
        self.run_batch("cancel")

    def test_delayed_panel(self):
        self.fixture("""<button onclick="setTimeout(()=>pane.hidden=false,70)">Open</button>
        <aside id=pane hidden aria-label=Details><button>Buy</button></aside>""")
        out=self.run_batch("click Open;expect panel Details;click Buy")
        self.assertIn("PAUSE new_ui",out)
        self.assertIn("panel:Details",out)
        self.run_batch("cancel")

    def test_fields(self):
        self.fixture("""<input aria-label="A"><input aria-label="B">
        <select aria-label="Country"><option>France</option><option>Canada</option></select>
        <input aria-label="Score" type=range min=0 max=100>
        <input aria-label="D" type=date>""")
        self.assertIn('value="Grace"',self.run_batch("form A Ada B Grace"))
        self.assertIn('choices=same picked=1:Country',self.run_batch("select Country Canada"))
        self.assertIn('value="73"',self.run_batch("set Score 73"))
        self.assertIn("value_out_of_range sent=false",self.run_batch("set Score 130"))
        self.run_batch("cancel")
        self.assertIn('value="2024-02-29"',self.run_batch("date D 2024-02-29"))
        self.assertIn("invalid_date",self.run_batch("date D 2023-02-29"))
        self.run_batch("cancel")
        self.assertIn("unsupported_control sent=false",self.run_batch("set A 10"))
        self.run_batch("cancel")

    def test_row(self):
        self.fixture('<table aria-label="Sales"><tr><td>Alpha</td><td>34</td></tr><tr><td>Beta</td><td>80</td></tr></table>')
        out=self.run_batch("row Sales Beta")
        self.assertIn("80",out)
        self.assertNotIn("34",out)

    def test_widget(self):
        lib=Path(os.environ.get("QUE_JQUERY_UI", ROOT/".cache/jquery-ui")).resolve()
        if not lib.is_dir():self.skipTest("local widget library unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/"fixture.html"
            path.write_text(f"""<!doctype html><link rel=stylesheet href="{lib.as_uri()}/jquery-ui.min.css">
              <script src="{lib.as_uri()}/external/jquery/jquery.js"></script>
              <script src="{lib.as_uri()}/jquery-ui.min.js"></script>
              <input id="town" aria-label="City"><input id="day" readonly aria-label="Day">
              <button onclick="msg.textContent=town.value+' '+day.value">Check</button><output id=msg></output>
              <script>$('#town').autocomplete({{source:['New York (NY)','Paris (FR)']}});
              $('#day').datepicker({{defaultDate:new Date(2024,4,1)}})</script>""")
            self.start()
            self.assertIn("autocomplete",self.run_batch("open "+path.as_uri()))
            out=self.run_batch('choose City "New York"')
            self.assertTrue(out.endswith("DONE") and 'New York (NY)' in out,out)
            out=self.run_batch('date Day 2024-02-29;click Check')
            self.assertIn("status:New York (NY) 02/29/2024",out)

    def test_unrelated_ui(self):
        self.fixture("""<input aria-label="City" aria-controls="choices" oninput="popup.hidden=false">
             <ul id=choices role=listbox><li role=option onclick="out.textContent='picked'">Berlin</li></ul>
             <aside hidden id=popup><button>Continue</button></aside><output id=out></output>""")
        out=self.run_batch('choose City Berlin;click Continue')
        self.assertIn('PAUSE new_ui',out)
        self.assertNotIn('picked',out)
        self.run_batch('cancel')

    def start(self, *args):
        proc = Popen([ROOT/"bin/que", "--agent", "--offline", *args],
                     text=True, stdin=PIPE, stdout=PIPE, stderr=DEVNULL)
        self.proc = proc
        self.addCleanup(self.finish)

    def finish(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=8)
        self.proc.stdout.close()

    def run_batch(self, command=None):
        if command is not None:
            print(command, file=self.proc.stdin, flush=True)
        lines = []
        for line in self.proc.stdout:
            lines.append(line.rstrip())
            if line.startswith(("DONE", "PAUSE", "ERROR")):
                return "\n".join(lines)
        self.fail("driver exited before responding")

    def fixture(self, html):
        self.start()
        return self.run_batch('open "data:text/html,' + quote(html) + '"')

    def test_sample(self):
        self.start("--script", ROOT/"examples/edit.agent")
        pause = self.run_batch()
        self.assertIn("PAUSE new_ui sent=true remaining=3", pause)
        self.assertIn("panel:Edit customer", pause)
        self.assertNotIn("Taylor", pause)
        self.assertEqual(self.run_batch("observe"), "PAUSE held sent=false remaining=3")
        self.assertIn("ERROR", self.run_batch("click Save"))
        result = self.run_batch("resume")
        self.assertIn("status:Saved Taylor", result)
        # Edit loses focus, so it can be upserted. The panel itself is unchanged.
        self.assertNotIn("panel:Edit customer", result)
        self.assertTrue(all(line.startswith("+") for line in result.splitlines()[:-1]))
        self.assertTrue(result.endswith("DONE"))
        self.assertIn("ERROR", self.run_batch("resume"))

    def test_cancel_and_replan(self):
        self.start("--script", ROOT/"examples/edit.agent")
        self.run_batch()
        self.assertEqual(self.run_batch("cancel"), "DONE")
        s = self.run_batch('fill Name "A; B";click Save;expect status "Saved A; B"')
        self.assertIn("Saved A; B", s)
        self.assertTrue(s.endswith("DONE"))
        self.assertNotIn("Taylor", self.run_batch("full"))

    def test_stale(self):
        self.fixture("""<button onclick="p.hidden=false;setTimeout(()=>p.hidden=true,250)">Edit</button>
            <aside id=p hidden><button>Save</button></aside>""")
        self.assertIn("PAUSE new_ui", self.run_batch("click Edit; click Save"))
        time.sleep(.35)
        self.assertIn("PAUSE state_changed sent=false remaining=1",self.run_batch("resume"))
        self.run_batch("cancel")

    def test_ambiguous_and_bad_syntax(self):
        self.fixture('<button>Go</button><button>Go</button><label>User<input></label>')
        self.assertIn("ERROR", self.run_batch("fill User X;bogus"))
        self.assertNotIn("X", self.run_batch("full"))
        self.assertIn("PAUSE ambiguous sent=false", self.run_batch("click Go"))
        self.run_batch("cancel")
        self.assertIn("PAUSE stale_ref", self.run_batch("click 99"))
        self.run_batch("cancel")
        self.assertIn("PAUSE effect_timeout", self.run_batch('expect status "Missing"'))
        self.run_batch("cancel")

    def test_dialog(self):
        self.fixture("""<button onclick="out.textContent=confirm('Send?')?'yes':'no'">Ask</button><output id=out></output>""")
        self.assertIn("PAUSE dialog", self.run_batch("click Ask;expect status no"))
        self.assertIn("ERROR", self.run_batch("cancel"))
        self.assertIn("status:no", self.run_batch("dismiss"))
        self.assertTrue(self.run_batch("resume").endswith("DONE"))

    def test_image_and_redaction(self):
        self.assertNotIn("secret",self.fixture('<input type=password value=secret><button>Go</button>'))
        reply = self.run_batch("image Go")
        self.assertTrue(base64.b64decode(reply.split()[1]).startswith(b"\x89PNG"))

    def test_unresolved_pause_fails_script(self):
        self.start("--script", ROOT/"examples/edit.agent")
        self.run_batch()
        self.proc.stdin.close()
        self.assertNotEqual(0,self.proc.wait(timeout=5))


if __name__ == "__main__":
    unittest.main()
