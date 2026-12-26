"""Print isolated, offline review transcripts. These are observations, not passing tests."""
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
CASES = [
    ("changed_target", """<button onclick="target.textContent='Approve order B'">Next</button>
        <button aria-label="Approve" id=target onclick="receipt.textContent=this.textContent">Approve order A</button>
        <output id=receipt>idle</output>""", ["click Next;click Approve", "full"]),
    ("label_reference", """<span id=label>Before</span>
        <button aria-labelledby=label>Run</button>
        <button onclick="document.getElementById('label').textContent='After'">Change</button>""",
        ["click Change", "find role button", "full"]),
    ("focus_redirect", """<input aria-label=First onfocus="out.textContent=Number(out.textContent)+1;this.blur()">
        <output id=out>0</output>""", ["fill First value", "full", "resume", "resume", "full"]),
    ("checkbox", """<input type=checkbox aria-label=Ready onclick="event.preventDefault()">""",
        ["check Ready", "get Ready", "wait checked Ready 50", "cancel"]),
    ("cancelled_assertion", "<output>Waiting</output>", ["expect status Saved", "cancel"]),
    ("stale_success", """<output>Saved</output><button>Save</button>""",
        ["click Save;expect status Saved"]),
    ("hidden_outside_index", """<p>Top</p><button style="position:absolute;top:5000px">Far</button>""",
        ["wait hidden Far 100", "full", "get Far"]),
    ("disabled_group", """<fieldset disabled><button onclick="out.textContent='sent'">Send</button></fieldset>
        <output id=out>idle</output>""", ["get Send", "wait enabled Send 100", "cancel", "click Send", "full"]),
    ("partial_form", """<input aria-label="A"><input aria-label="B"><button>Save</button>""",
        ["form A first Unknown second;click Save", "full"]),
    ("keyboard_hold", """<button>Start</button><output id=out>idle</output>
        <script>window.onkeydown=e=>out.textContent=e.key</script>""",
        ["keydown Shift", "press a", "keyup Shift", "full"]),
    ("delayed_panel", """<button onclick="setTimeout(()=>panel.hidden=false,250)">Start</button>
        <button onclick="out.textContent='sent'">Send</button><aside hidden id=panel><button>Review</button></aside>
        <output id=out>idle</output>""", ["click Start;click Send", "wait 400", "full"]),
    ("missing_argument", """<button onclick="out.textContent='sent'">Send</button><output id=out>idle</output>""",
        ["click Send;click", "full"]),
    ("shift_modifiers", """<button>Hold</button><output id=out>idle</output>
        <script>window.onkeydown=e=>out.textContent=e.key</script>""", ["press Shift+1", "full"]),
    ("clipped_label", """<button style="width:400px;height:50px" onclick="out.textContent='sent'">Proceed</button>
        <div style="position:absolute;top:5px;left:190px;width:30px;height:60px">X</div>
        <output id=out>idle</output>""", ["click Proceed", "full"]),
    ("mixed_control", """<input type=checkbox aria-label=Ready id=box>
        <script>box.indeterminate=true</script>""", ["get Ready","uncheck Ready","get Ready","full"]),
    ("validation", """<button onclick="out.textContent='sent'">Send</button><output id=out>idle</output>""",
        ["click Send;this-command-is-invalid", "full"]),
]


def main():
    env = {k: v for k, v in os.environ.items() if not k.startswith("BROWSER_")}
    for name, html, commands in CASES:
        url = 'data:text/html;charset=utf-8,' + quote(html, safe='')
        opening = 'open ' + json.dumps(url)
        if name == "hidden_outside_index":
            opening += ' viewport'
        result = subprocess.run(
            [ROOT/'bin/que', '--agent', '--offline'],
            input='\n'.join([opening, *commands, 'quit', '']),
            env=env, capture_output=True, text=True, timeout=25,
        )
        if not result.stdout.startswith("d1 "):
            raise RuntimeError(result.stderr or result.stdout)
        print(f'## {name} (exit {result.returncode})')
        print('Inputs', json.dumps(commands))
        print(result.stdout)


if __name__ == '__main__':
    main()
