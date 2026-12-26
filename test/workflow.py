"""Offline public-CLI integration tests for the workflow commands."""
from base64 import b64decode
from contextlib import contextmanager
import json
import os
from pathlib import Path
import struct
from subprocess import DEVNULL, PIPE, Popen
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BINARY = Path(os.environ.get("QUE_BINARY", ROOT / "bin/que"))


class Workflow(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    @contextmanager
    def driver(self, **options):
        env = {k: v for k, v in os.environ.items() if not k.startswith("BROWSER_")}
        env.update(options)
        with Popen([BINARY, "--agent", "--offline"], text=True, stdin=PIPE,
                   stdout=PIPE, stderr=DEVNULL, env=env) as proc:
            expected_error = False

            def send(script, end="DONE"):
                nonlocal expected_error
                expected_error |= end == "ERROR"
                print(script, file=proc.stdin, flush=True)
                lines = []
                for line in proc.stdout:
                    lines.append(line.rstrip())
                    if line.startswith(("DONE", "PAUSE", "ERROR")):
                        self.assertTrue(line.startswith(end), (script, lines))
                        return "\n".join(lines)
                self.fail(f"driver exited early at {script!r}")

            try:
                yield send
            finally:
                if proc.poll() is None:
                    proc.stdin.close()
                    proc.wait(timeout=10)
            self.assertEqual(proc.returncode, int(expected_error))

    def page(self, name, content):
        file = self.root / (name + ".html")
        file.write_text("<!doctype html><title>" + name + "</title>" + content)
        return file.as_uri()

    def test_navigation(self):
        one = self.page("One", "<button>First</button>")
        two = self.page("Two", "<button>Second</button>")
        with self.driver() as send:
            send("open " + one)
            send("open " + two)
            self.assertIn("button:First", send("back"))
            self.assertIn("url " + json.dumps(one), send("url"))
            self.assertIn('title "One"', send("title"))
            self.assertIn("button:Second", send("forward"))
            self.page("Two", "<button>Changed</button>")
            self.assertIn("button:Changed", send("reload"))
            send("forward", "PAUSE no_history sent=false")
            send("cancel")

    def test_same_document_history(self):
        url = self.page("Same", "<a href=#done>Advance</a>")
        with self.driver() as send:
            send("open " + url)
            send("click Advance")
            self.assertIn("#done", send("url"))
            send("back")
            self.assertNotIn("#done", send("url"))
            send("forward")
            self.assertIn("#done", send("url"))

    def test_first_back_rejects_implicit_page_only(self):
        home = self.page("Home", "<h1>Catalog</h1>")
        with self.driver() as send:
            send("open " + home)
            send("back", "PAUSE no_history sent=false remaining=1")
            send("cancel")
            self.assertIn("url " + json.dumps(home), send("url"))
            send("open about:blank")
            send("open " + home)
            send("back")
            self.assertIn('url "about:blank"', send("url"))

    def test_history_retries_only_post_move_inactive_reads(self):
        peer = ROOT / "test/fixtures/history_peer.py"
        payload = "".join(json.dumps({"op": op}) + "\n"
                          for op in ["open", "back", "version", "close"])
        for mode, moves, reads in [
            ("inactive", 1, 3), ("other", 1, 2), ("command", 1, 1), ("before", 0, 1),
        ]:
            with self.subTest(mode=mode):
                env = {k: v for k, v in os.environ.items() if not k.startswith("BROWSER_")}
                env["QUE_TEST_HISTORY"] = mode
                with Popen([BINARY, peer], text=True, stdin=PIPE, stdout=PIPE, env=env) as proc:
                    output, _ = proc.communicate(payload, timeout=5)
                    self.assertEqual(proc.returncode, 0)
                opened, back, counts = map(json.loads, output.splitlines())
                self.assertIn("result", opened)
                self.assertIn("result" if mode == "inactive" else "error", back)
                self.assertEqual(counts["result"], {"moves": moves, "reads": reads})

    def test_persistent_and_disposable_profiles(self):
        url = self.page("Prefs", """<output id=msg></output>
          <script>msg.textContent=localStorage.pref || "unset";
          localStorage.pref="stored"</script>""")
        opts = {"BROWSER_PROFILE": str(self.root / "agent-profile")}
        for settings, expected in [(opts, "unset"), (opts, "stored"), ({}, "unset")]:
            with self.driver(**settings) as send:
                self.assertIn("status:" + expected, send("open " + url))

    def test_upload_download_and_guard(self):
        src = self.root / "source"
        src.mkdir()
        (src / "one file.txt").write_text("hello")
        (src / "two.txt").write_text("world")
        dest = self.root / "exports"
        dest.mkdir()
        (dest / "before.txt").write_text("unrelated")
        url = self.page("Export", """
          <input type=file multiple aria-label=Proof onchange="show(this.files)">
          <aside hidden id=pane aria-label=Review>
            <a id=link download=report.txt>Export</a>
          </aside>
          <script>
          function show(files) {
            pane.hidden = false
            link.href = URL.createObjectURL(new Blob([files[0], " ", files[1]]))
          }
          </script>""")
        with self.driver(BROWSER_UPLOADS=str(src), BROWSER_DOWNLOADS=str(dest)) as send:
            send("open " + url)
            out = send('upload Proof "one file.txt" two.txt;click Export', "PAUSE new_ui sent=true")
            self.assertIn("remaining=1", out)
            self.assertIn("downloads []", send("downloads", "PAUSE held"))
            self.assertFalse((dest / "report.txt").exists())
            send("resume")
            out = send("downloads report.txt")
            self.assertIn('"bytes":11', out)
            self.assertNotIn("before.txt", out)
            self.assertEqual((dest / "report.txt").read_text(), "hello world")

    def test_upload_rejections(self):
        url = self.page("File", "<input type=file aria-label=Proof><input aria-label=Text>")
        src = self.root / "source"
        src.mkdir()
        (src / "link.txt").symlink_to(self.root / "File.html")
        (src / "ok.txt").write_text("okay")
        with self.driver(BROWSER_UPLOADS=str(src)) as send:
            send("open " + url)
            for name in ["missing.txt", "link.txt"]:
                send("upload Proof " + name, "PAUSE upload_denied sent=false")
                send("cancel")
            for target in ["Proof ok.txt ok.txt", "Text ok.txt"]:
                send("upload " + target, "PAUSE invalid_file_input sent=false")
                send("cancel")
            send("upload Proof ../File.html", "ERROR")
        with self.driver() as send:
            send("open " + url)
            self.assertIn('"enabled":false', send("downloads"))
            send("upload Proof ok.txt", "PAUSE upload_denied sent=false")
            send("cancel")

    def test_image_region(self):
        url = self.page("Crop", """<style>body{margin:0}div{height:800px}</style>
            <div style="background:linear-gradient(to right, red 160px, blue 160px)"></div>
            <div style="background:blue"></div>
            <button style="position:fixed;right:0;top:0" onclick="window.scrollTo(0,800);document.title=String(window.scrollY)">Scroll</button>""")
        with self.driver() as send:
            send("open " + url)
            out = send("image 10 20 123 46")
            blue = send("image 200 20 123 46")
            self.assertNotEqual(out, blue)
            png = b64decode(out.splitlines()[0].split(" ", 1)[1])
            self.assertEqual(struct.unpack(">II", png[16:24]), (123, 46))
            send("click Scroll")
            self.assertIn('title "800"', send("title"))
            self.assertEqual(blue, send("image 10 20 123 46"))
            send("image 1 1 0 10", "ERROR")
            send("image -1 1 50 50", "ERROR")

    def test_frame_region_and_title(self):
        child = self.page("Child", "<style>body{background:blue}</style><p>Embedded</p>")
        outer = self.page("Outer", f"""<style>body{{background:red}}</style>
            <iframe style="position:absolute; left:300px;top:160px;border:0" src="{child}"></iframe>""")
        with self.driver() as send:
            send("open " + outer)
            sample = send("image 320 240 66 24")
            self.assertNotEqual(sample, send("image 20 80 66 24"))
            send("frames")
            send("frame 1")
            self.assertIn('title "Child"', send("title"))
            self.assertEqual(sample, send("image 20 80 66 24"))
            send("frame main")
            self.assertIn('title "Outer"', send("title"))


if __name__ == "__main__":
    unittest.main()
