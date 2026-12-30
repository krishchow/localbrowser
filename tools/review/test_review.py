import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest
import unittest.mock
from pathlib import Path

import review

HERE = Path(__file__).parent
REMOTE = {"id": "t", "title": "T", "host": "user@host", "dir": "~/stage", "sudo": True, "run": "sudo sh x.sh go",
          "what": "w", "changes": ["c"], "keeps": ["k"], "success": ["s"], "failure": ["f"], "undo": "u",
          "sources": [{"path": "tools/review/explain.py", "remote": "x.sh", "focus": "def second_opinion"}]}


def drive(proposal, keys, result):
    """Run the TUI in a pseudo-terminal, pressing each key once its cue is on screen."""
    pid, fd = pty.fork()
    if pid == 0:
        os.environ.update(TERM="xterm-256color", LINES="30", COLUMNS="100")
        os.execv(sys.executable, [sys.executable, "-B", str(HERE / "review.py"), str(proposal),
                                  "--result", str(result)])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    seen, pending, deadline = b"", list(keys), time.time() + 30
    while time.time() < deadline:
        if pending and pending[0][0].encode() in seen:
            os.write(fd, pending.pop(0)[1].encode())
            seen = b""
        if not select.select([fd], [], [], 0.2)[0]:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        seen += data
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


class ReviewTests(unittest.TestCase):
    def load(self, **changes):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "p.json"
            path.write_text(json.dumps({**REMOTE, **changes}))
            return review.load(path)

    def test_script_checks_files_before_sudo_and_drops_sudo_after(self):
        proposal = self.load()
        lines = review.script(proposal).splitlines()
        digest = proposal["sources"][0]["sha256"]
        self.assertEqual(lines[0], "cd ~/stage || exit 96")
        self.assertIn(f"{digest}  x.sh", lines)
        order = [lines.index(x) for x in ("sha256sum --quiet --strict -c - <<'SUMS' || exit 97",
                                          "sudo -v || exit 98", "sudo sh x.sh go", "status=$?", "sudo -k",
                                          "exit $status")]
        self.assertEqual(order, sorted(order))
        self.assertEqual(subprocess.run(["sh", "-n"], input=review.script(proposal), text=True).returncode, 0)
        plain = self.load(sudo=False, sources=[])
        self.assertNotIn("sudo -v", review.script(plain))
        self.assertNotIn("sha256sum", review.script(plain))

    def test_review_shows_the_script_and_every_claim(self):
        proposal = self.load()
        text = review.plain(review.blocks(proposal, "state line"))
        for expected in (review.script(proposal).splitlines() +
                         ["w", "  - c", "  - k", "  + s", "  ! f", "u", "state line", "def second_opinion",
                          "stub and makes no network calls"]):
            self.assertIn(expected, text)
        _, jumps = review.render(review.blocks(proposal, None), 100)
        self.assertIn("tools/review/explain.py:4", [label for _, label in jumps])

    def test_rejects_bad_proposals(self):
        for changes in ({"dir": "~/a; rm -rf b"}, {"id": "Bad Id"},
                        {"sources": [{"path": "tools/review/explain.py", "remote": "$(x)"}]}):
            with self.assertRaises(ValueError):
                self.load(**changes)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "p.json"
            path.write_text(json.dumps({k: v for k, v in REMOTE.items() if k != "undo"}))
            with self.assertRaises(ValueError):
                review.load(path)

    def test_outcomes(self):
        remote, local = self.load(), self.load(host="local", dir=".")
        self.assertEqual(review.judge(remote, 0)[0], "success")
        for code in (96, 97, 98):
            self.assertEqual(review.judge(remote, code)[:2], ("failed", "NOT RUN"))
        self.assertEqual(review.judge(remote, 255)[0], "unknown")
        self.assertEqual(review.judge(remote, 130)[0], "unknown")
        self.assertEqual(review.judge(remote, 1)[:2], ("failed", "FAILED"))
        self.assertEqual(review.judge(local, 97)[:2], ("failed", "FAILED"))

    def test_output_is_cleaned_and_classified(self):
        self.assertEqual(review.clean(b"\x1b[32mok\x1b[0m one\r\nprogress 1\rprogress 2\r\n"), "ok one\nprogress 2")
        self.assertEqual(review.clean(b"\x1b[0;1;38:5:185mwarn\x1b[0m"), "warn")
        typed = review.clean(b"[sudo] password for u: \r\nhunter2Sorry, try again.\r\n[sudo] password for u: \r\nSorry, try again.\r\n")
        self.assertNotIn("hunter2", typed)
        self.assertEqual(typed.count("Sorry, try again."), 2)
        self.assertEqual(typed.count("[typed text removed]"), 1)
        self.assertEqual(review.classify("ok    health answers"), "good")
        self.assertEqual(review.classify("stopped: no"), "bad")
        proposal = self.load()
        proposal["sources"][0]["text"] = "ok=1\nFAIL=2\n"
        kinds = {text.strip(): kind for text, kind in review.render(review.blocks(proposal, "ok fine"), 100)[0]}
        self.assertEqual((kinds["1  ok=1"], kinds["2  FAIL=2"], kinds["ok fine"]), ("code", "code", "good"))

    def test_terminal_flows(self):
        with tempfile.TemporaryDirectory() as directory:
            result = Path(directory) / "r.json"
            run = [("a APPROVE", "a"), ("Press y to run", "y")]
            code = drive(HERE / "examples/demo-ok.json", run + [("SUCCESS", "q")], result)
            saved = json.loads(result.read_text())
            self.assertEqual((code, saved["decision"], saved["outcome"], saved["exit_code"]),
                             (0, "approved", "success", 0))
            self.assertIn("RESULT ok", saved["output"])
            self.assertEqual(oct(result.stat().st_mode & 0o777), "0o600")

            code = drive(HERE / "examples/demo-fail.json", run + [("FAILED", "q")], result)
            saved = json.loads(result.read_text())
            self.assertEqual((code, saved["outcome"], saved["exit_code"]), (1, "failed", 7))
            self.assertIn("FAIL  second part", saved["output"])

            # Any key other than y at either question goes back. Declining takes q, then y.
            code = drive(HERE / "examples/demo-ok.json",
                         [("a APPROVE", "a"), ("Press y to run", "n"), ("a APPROVE", "q"),
                          ("Press y to decline", "x"), ("a APPROVE", "q"), ("Press y to decline", "y"),
                          ("DECLINED", "q")], result)
            saved = json.loads(result.read_text())
            self.assertEqual((code, saved["decision"], saved["outcome"], saved["output"]),
                             (2, "declined", "declined", ""))

    def test_model_text_is_labelled_and_cannot_change_the_verdict(self):
        proposal = self.load()
        result = {"outcome": "failed", "headline": "The step stopped with exit 7.", "output": "FAIL x"}
        with unittest.mock.patch("explain.digest", return_value={"summary": "all fine", "notes": ["n1"]}), \
             unittest.mock.patch("explain.second_opinion", return_value={"verdict": "ok", "summary": "looks right"}):
            after = review.plain(review.outcome_blocks(proposal, result))
            before = review.plain(review.blocks(proposal, None))
        self.assertLess(after.index("The step stopped with exit 7."), after.index("Machine-written"))
        mixed = {"outcome": "failed", "headline": "h", "output": "ok    a\nFAIL  1 fault lines\nnoise\nok    b"}
        shown = review.plain(review.outcome_blocks(proposal, mixed))
        self.assertLess(shown.index("marked as failed"), shown.index("== Digest"))
        self.assertIn("next to 2 lines marked ok", shown)
        self.assertIn("  ! FAIL  1 fault lines", shown)
        self.assertNotIn("marked as failed", review.plain(review.outcome_blocks(
            proposal, {"outcome": "success", "headline": "h", "output": "ok    a"})))
        self.assertLess(after.index("Machine-written"), after.index("all fine"))
        self.assertIn("  - n1", after)
        self.assertIn("  ! f", after)
        self.assertLess(before.index("Machine-written"), before.index("ok: looks right"))
        declined = review.plain(review.outcome_blocks(proposal, {"outcome": "declined", "headline": "h"}))
        self.assertNotIn("Digest", declined)

    def test_no_terminal_means_no_approval(self):
        done = subprocess.run([sys.executable, "-B", str(HERE / "review.py"), str(HERE / "examples/demo-ok.json")],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True)
        self.assertEqual(done.returncode, 3)
        self.assertIn("== Exactly what runs", done.stdout)


if __name__ == "__main__":
    unittest.main()
