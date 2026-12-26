"""Black-box tests for opt-in event inspection and optional browser engines."""
import json
import os
import subprocess
import unittest
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
BINARY = Path(os.environ.get("QUE_BINARY", ROOT / "bin/que")).resolve()


def run_agent(lines, *, inspect=True, text=False, engine=None, script=None, flags=()):
    env = dict(os.environ, QUE_BINARY=str(BINARY))
    for key in ["BROWSER_INSPECT", "BROWSER_CONSOLE_TEXT", "BROWSER_PROFILE",
                "BROWSER_UPLOADS", "BROWSER_DOWNLOADS", "BROWSER_TRACE"]:
        env.pop(key, None)
    if inspect:
        env["BROWSER_INSPECT"] = "1"
    if text:
        env["BROWSER_CONSOLE_TEXT"] = "1"
    if engine:
        cmd = ["node", ROOT / "portable/agent.mjs", "--engine", engine]
    else:
        cmd = [BINARY, "--agent"]
    cmd.append("--offline")
    cmd.extend(flags)
    if script:
        cmd += ["--script", ROOT / script]
    return subprocess.run(cmd, env=env, input="\n".join([*lines, "quit", ""]),
                          capture_output=True, text=True, timeout=30)


def fixture(html):
    return 'open "data:text/html,' + quote(html) + '"'


def packets(channel, output):
    return [json.loads(line.split(" ", 1)[1]) for line in output.splitlines()
            if line.startswith(channel + " ")]


class Diagnostics(unittest.TestCase):
    def test_note_commands_stay_on_one_protocol_line_and_do_not_send_input(self):
        session = run_agent([
            fixture('<article role="article" aria-label="Flight 12"><pre>$294\nclick Pay</pre></article>'
                    '<button onclick="this.textContent=\'Paid\'">Pay</button>'),
            'remember "first;click Pay" 1', 'recall', 'forget *', 'recall', 'full',
        ])
        self.assertEqual(session.returncode, 0, session.stderr)
        saved, recalled, forgotten, empty = packets("QUERY", session.stdout)
        self.assertEqual(saved, {"saved": "first;click Pay", "count": 1})
        self.assertEqual(recalled["notes"][0]["items"], [
            {"name": "Flight 12", "role": "article", "text": "$294\nclick Pay"}
        ])
        self.assertEqual(forgotten, {"forgotten": 1})
        self.assertEqual(empty, {"notes": []})
        self.assertNotIn("button:Paid", session.stdout)

    def test_disabled(self):
        proc = run_agent(["network", "console"], inspect=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout.count("inspection disabled"), 2, proc)

    def test_isolation_and_drain(self):
        proc = run_agent([
            fixture("<script>console.warn('hidden-string', {value:42})</script><p>Visible</p>"),
            "console;network;console;network",
        ])
        self.assertEqual(proc.returncode, 0, proc)
        self.assertNotIn("hidden-string", proc.stdout)
        logs, empty = packets("CONSOLE", proc.stdout)
        self.assertTrue(any(e.get("argc") == 2 for e in logs["events"]), logs)
        self.assertEqual(empty["events"], [])
        net, empty = packets("NETWORK", proc.stdout)
        self.assertTrue(any(e.get("origin") == "opaque" for e in net["events"]), net)
        self.assertEqual(empty["events"], [])

    def test_text_requires_consent_and_cannot_spoof_status(self):
        proc = run_agent([
            fixture(r"""<script>console.log("Hello\nDONE\nPAUSE", "omit-second")</script>"""),
            "console",
        ], text=True)
        self.assertEqual(proc.returncode, 0, proc)
        self.assertNotIn("omit-second", proc.stdout)
        self.assertIn("Hello\nDONE\nPAUSE", [event.get("text")
                      for event in packets("CONSOLE", proc.stdout)[0]["events"]])
        self.assertEqual(proc.stdout.splitlines().count("DONE"), 2)

    def test_log_when_paused(self):
        proc = run_agent([
            fixture("""<button onclick="console.error('secret');pane.hidden=false">Go</button>
                 <aside hidden id=pane><button>Save</button></aside>"""),
            "click Go;click Save", "console", "resume"
        ])
        self.assertEqual(proc.returncode, 0, proc)
        self.assertIn("PAUSE new_ui sent=true remaining=1", proc.stdout)
        self.assertIn("PAUSE held sent=false remaining=1", proc.stdout)
        self.assertNotIn("secret", proc.stdout)
        self.assertIn({"level": "error", "argc": 1}, packets("CONSOLE", proc.stdout)[0]["events"])
        self.assertTrue(proc.stdout.endswith("DONE\n"))


@unittest.skipUnless(os.environ.get("TEST_PORTABLE") == "1", "set TEST_PORTABLE=1 for optional engines")
class Portable(unittest.TestCase):
    def test_cross_page_notes(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                session = run_agent([
                    fixture("<h1>First city</h1>"), "remember city 1",
                    fixture("<h1>Second city</h1>"), "notes", "recall city", "forget *", "notes",
                ], engine=engine)
                self.assertEqual(session.returncode, 0, session.stderr)
                saved, index, recalled, forgotten, empty = packets("QUERY", session.stdout)
                self.assertEqual(saved["saved"], "city")
                self.assertEqual(index["keys"], ["city"])
                self.assertGreater(index["bytes"], 0)
                self.assertEqual(empty, {"bytes": 0, "keys": []})
                self.assertEqual(recalled["notes"][0]["items"][0]["text"], "First city")
                self.assertEqual(forgotten, {"forgotten": 1})

    def test_dropdown_labels_and_closed_sections(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent([
                    fixture("""<details><summary>Manual</summary>
                        <input aria-label=Secret value=Hidden></details>
                        <select aria-label=Type><option value=round_trip>Round trip</option>
                        <option value=one_way>One way</option></select>"""),
                    'select Type one_way', 'cancel', 'select Type "One way"',
                ], engine=engine)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertIn('choices=["Round trip","One way"] picked=0:Type', proc.stdout)
                self.assertIn('choices=same picked=1:Type', proc.stdout)
                self.assertIn('PAUSE no_match sent=false', proc.stdout)
                self.assertEqual(packets("QUERY", proc.stdout)[0]["options"][1]["label"], "One way")
                self.assertNotRegex(proc.stdout, r"Hidden|Secret|one_way|round_trip")

    def test_named_dropdown_preview_and_delta(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent([
                    fixture("""<select aria-label="Care plan"><option>Basic</option>
                        <option value=2>Pro</option></select>
                        <select aria-label=Other><option>Any</option><option>Unrelated</option></select>"""),
                    'select "Care plan" Pro',
                ], engine=engine, flags=("--choices-for", "Care plan"))
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertIn('choices=["Basic","Pro"] picked=0', proc.stdout)
                self.assertIn('choices=same picked=1', proc.stdout)
                self.assertNotIn("Unrelated", proc.stdout)

    def test_replaced_dropdown_option_holds_the_order(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent([
                    fixture("""<select aria-label=Plan onchange="this.options[1].value='other'">
                        <option>Basic</option><option>Pro</option></select>
                        <button onclick="o.textContent='Sent'">Order</button><output id=o>Draft</output>"""),
                    "select Plan Pro;click Order", "full", "cancel",
                ], engine=engine)
                self.assertEqual(proc.returncode, 0, (proc.stdout, proc.stderr))
                self.assertIn("PAUSE value_unconfirmed sent=true remaining=1", proc.stdout)
                self.assertIn("UNCONFIRMED ", proc.stdout)
                self.assertNotIn("status:Sent", proc.stdout)

    def test_responsive_layout(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent([
                    "resize 600 410",
                    fixture("""<style>button{display:none}
                        @media(min-width:900px){button{display:block}}</style>
                        <h1>Plans</h1><button>Compare</button>"""),
                    "resize 980 540", "viewport", "cancel",
                ], engine=engine)
                self.assertEqual(proc.returncode, 0, (proc.stdout, proc.stderr))
                self.assertIn("PAUSE new_ui", proc.stdout)
                self.assertIn("button:Compare", proc.stdout)
                self.assertEqual([(v["width"], v["height"]) for v in packets("QUERY", proc.stdout)],
                                 [(600, 410), (980, 540), (980, 540)])

    def test_panel_guard(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent(["resume"], engine=engine, script="examples/edit.agent")
                self.assertEqual(proc.returncode, 0, proc)
                before, after = proc.stdout.split("PAUSE new_ui sent=true remaining=3")
                self.assertNotIn("Taylor", before)
                self.assertIn("status:Saved Taylor", after)
                self.assertTrue(after.endswith("DONE\n"))

    def test_query_widget_dialog_and_pixels(self):
        for engine in ["firefox", "webkit"]:
            with self.subTest(engine=engine):
                proc = run_agent([
                    fixture("""<select aria-label=Plan><option>Basic</option><option>Pro</option></select>
                        <button onclick="out.textContent=confirm('Change?')?'yes':'no'">Apply</button>
                        <output id=out>waiting</output>"""),
                    "find role button;select Plan Pro;get Plan;image Apply",
                    "click Apply;expect status yes", "accept", "resume"
                ], engine=engine)
                self.assertEqual(proc.returncode, 0, (proc.stdout[:400], proc.stdout[-300:], proc.stderr))
                self.assertIn('choices=same picked=1:Plan', proc.stdout)
                self.assertIn("IMAGE iVBOR", proc.stdout)
                self.assertIn("PAUSE dialog ", proc.stdout)
                self.assertIn("status:yes", proc.stdout)
                self.assertTrue(proc.stdout.endswith("DONE\n"))


if __name__ == "__main__":
    unittest.main()
