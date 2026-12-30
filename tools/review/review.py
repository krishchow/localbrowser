#!/usr/bin/env python3
"""Review a privileged step before it runs.

Read it like less, approve or decline, watch it run, then read the outcome.
What you read is what runs: the script is shown in full, and every file it uses
is checked against the copy you reviewed before anything starts.
"""
import argparse
import curses
import fcntl
import hashlib
import json
import os
import pty
import re
import select
import shlex
import subprocess
import sys
import termios
import textwrap
import time
import tty
from pathlib import Path

import explain

ROOT = Path(__file__).resolve().parents[2]
SSH = ["ssh", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
       "-o", "ControlPath=none", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes"]
MARK = "---review-preview---"
# Exit codes of the generated script, before the step itself starts.
EARLY = {96: "The working directory is missing on the host. Nothing ran.",
         97: "A file on the host differs from the copy you reviewed. Nothing ran.",
         98: "sudo was not granted. Nothing ran."}
SAFE = re.compile(r"[~/A-Za-z0-9._+-]+")
REQUIRED = ("id", "title", "host", "run", "what", "changes", "keeps", "success", "failure", "undo")


def load(path):
    proposal = json.loads(Path(path).read_text())
    missing = [key for key in REQUIRED if key not in proposal]
    if missing:
        raise ValueError(f"{path}: missing {', '.join(missing)}")
    if not re.fullmatch(r"[a-z0-9-]+", proposal["id"]):
        raise ValueError("id must be lowercase letters, digits and dashes")
    for source in proposal.get("sources", []):
        text = (ROOT / source["path"]).read_bytes()
        source["text"] = text.decode()
        source["sha256"] = hashlib.sha256(text).hexdigest()
    for name in [proposal.get("dir", ".")] + [s.get("remote", "x") for s in proposal.get("sources", [])]:
        if not SAFE.fullmatch(name):
            raise ValueError(f"unsafe path in proposal: {name}")
    return proposal


def is_local(proposal):
    return proposal["host"] == "local"


def script(proposal, as_root=False):
    """The exact text handed to sh. Shown in full in the review.

    as_root: for a runner that is root already. The directory change, the file
    checks and the step are the same; only the two lines that ask sudo for a password go.
    """
    if is_local(proposal):
        return f"cd {shlex.quote(str(ROOT / proposal.get('dir', '.')))} || exit 96\n{proposal['run']}\n"
    lines = [f"cd {proposal.get('dir', '.')} || exit 96"]
    checked = [s for s in proposal.get("sources", []) if s.get("remote")]
    if checked:
        sums = "\n".join(f"{s['sha256']}  {s['remote']}" for s in checked)
        lines.append(f"sha256sum --quiet --strict -c - <<'SUMS' || exit 97\n{sums}\nSUMS")
    if proposal.get("sudo") and not as_root:
        lines.append("sudo -v || exit 98")
    lines += [proposal["run"], "status=$?"]
    if proposal.get("sudo") and not as_root:
        lines.append("sudo -k")
    lines.append("exit $status")
    return "\n".join(lines) + "\n"


def argv(proposal, text, interactive=True):
    if is_local(proposal):
        return ["sh", "-c", text]
    mode = ["-tt"] if interactive else ["-T", "-o", "BatchMode=yes"]
    return SSH + mode + [proposal["host"], "sh -c " + shlex.quote(text)]


def preview(proposal):
    """Unprivileged and read-only: the host's copies of the files, and the step's own preview."""
    remote = [s for s in proposal.get("sources", []) if s.get("remote")]
    if is_local(proposal):
        for source in remote:
            source["host_copy"] = "same file"
        text = f"cd {shlex.quote(str(ROOT / proposal.get('dir', '.')))} && {proposal.get('preview', 'true')}"
    else:
        names = " ".join(s["remote"] for s in remote)
        text = (f"cd {proposal.get('dir', '.')} || exit 96\n"
                + (f"sha256sum {names} 2>&1\n" if names else "")
                + f"echo {MARK}\n{proposal.get('preview', 'true')}\n")
    try:
        done = subprocess.run(argv(proposal, text, interactive=False), stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, errors="replace", timeout=40)
    except (OSError, subprocess.TimeoutExpired) as error:
        return f"Could not read the host: {error}"
    out = done.stdout + done.stderr
    if not is_local(proposal):
        sums, _, out = out.partition(MARK + "\n")
        found = dict(reversed(line.split(None, 1)) for line in sums.splitlines() if len(line.split()) == 2)
        for source in remote:
            got = found.get(source["remote"])
            source["host_copy"] = ("identical" if got == source["sha256"] else
                                   "DIFFERENT from what is shown here" if got else "missing or unreadable")
    if done.returncode and not out.strip():
        out = f"exit {done.returncode}"
    return out.rstrip()


# --- the document ---------------------------------------------------------------------------

def blocks(proposal, live):
    """The review as (kind, text) pairs. Kinds: h, p, li, code, out, jump, good, bad, warn, dim."""
    where = "this Mac" if is_local(proposal) else proposal["host"]
    out = [("h", "What this does"), ("dim", "Written by the agent that proposed the step."),
           ("p", proposal["what"]),
           ("p", f"Runs on {where}" + (", with sudo." if proposal.get("sudo") else ", without sudo."))]
    for heading, key, kind in (("What it changes", "changes", "li"), ("What it leaves alone", "keeps", "li"),
                               ("Success looks like", "success", "good"),
                               ("How it can fail", "failure", "bad")):
        out.append(("h", heading))
        out += [(kind, item) for item in proposal[key]] or [("li", "Nothing.")]
    out += [("h", "Undo"), ("p", proposal["undo"])]

    out += [("h", "Second opinion"), ("dim", "Machine-written. It can inform you, never approve for you.")]
    opinion = explain.second_opinion(proposal, script(proposal))
    if opinion is None:
        out.append(("p", "Not configured. tools/review/explain.py is a stub and makes no network calls."))
    else:
        out.append(({"ok": "good", "caution": "warn", "stop": "bad"}.get(opinion.get("verdict"), "p"),
                    f"{opinion.get('verdict', 'no verdict')}: {opinion.get('summary', '')}"))
        out += [("li", note) for note in opinion.get("notes", [])]

    if live is not None:
        out += [("h", "Host state now"), ("dim", "Read just now, without sudo: " + proposal.get("preview", "file check only")),
                ("out", live or "(no output)")]
    out += [("h", "Exactly what runs"),
            ("dim", "This text is handed to sh" + ("" if is_local(proposal) else " on the host") + ", unchanged."),
            ("code", script(proposal).rstrip())]
    for source in proposal.get("sources", []):
        out.append(("h", "Source: " + source["path"]))
        if source.get("why"):
            out.append(("p", source["why"]))
        copy = source.get("host_copy")
        if source.get("remote") and not is_local(proposal):
            state = f"Host copy {source['remote']}: {copy or 'not checked yet'}. Checked again before the step starts."
            out.append(("bad" if copy and copy != "identical" else "dim", state))
        numbered = source["text"].rstrip("\n").split("\n")
        focus = source.get("focus")
        for number, line in enumerate(numbered, 1):
            if focus and line.startswith(focus):
                out.append(("jump", f"{source['path']}:{number}"))
            out.append(("code", f"{number:4}  {line}"))
    return out


def outcome_blocks(proposal, result):
    kind = {"success": "good", "declined": "warn"}.get(result["outcome"], "bad")
    out = [("h", "Outcome"), (kind, result["headline"])]
    marked = [line.strip() for line in result.get("output", "").split("\n")]
    failed = [line for line in marked if classify(line) == "bad"]
    passed = sum(classify(line) == "good" for line in marked)
    if failed and result["outcome"] != "declined":
        out += [("h", "Lines the step itself marked as failed"),
                ("dim", f"Found in the output below, next to {passed} lines marked ok.")]
        out += [("bad", line) for line in failed]
    if result["outcome"] != "declined":
        out += [("h", "Digest"), ("dim", "Machine-written. The verdict above comes from the exit code, not from this.")]
        told = explain.digest(proposal, result)
        if told is None:
            out.append(("p", "Not configured. tools/review/explain.py is a stub and makes no network calls."))
        else:
            out.append(("p", told.get("summary", "")))
            out += [("li", note) for note in told.get("notes", [])]
    if result["outcome"] == "success":
        out += [("h", "It should now be true that")] + [("good", item) for item in proposal["success"]]
    elif result["outcome"] != "declined":
        out += [("h", "Known ways this fails")] + [("bad", item) for item in proposal["failure"]]
        out += [("h", "Undo"), ("p", proposal["undo"])]
    if result.get("output"):
        out += [("h", "Output"), ("out", result["output"])]
    return out


def render(items, width):
    """Wrap blocks into screen lines: (text, kind). Also returns the jump targets."""
    lines, jumps = [], []
    for kind, text in items:
        if kind == "jump":
            jumps.append((len(lines), text))
        elif kind == "h":
            if lines:
                lines.append(("", "p"))
            jumps.append((len(lines), text))
            lines += [("== " + text, "h"), ("", "p")]
        elif kind in ("code", "out"):
            for raw in text.split("\n"):
                parts = textwrap.wrap(raw.expandtabs(4), width - 4, subsequent_indent="      ",
                                      drop_whitespace=False, break_on_hyphens=False) or [""]
                lines += [("  " + part, classify(raw) if kind == "out" else "code") for part in parts]
        else:
            lead = {"li": "  - ", "good": "  + ", "bad": "  ! ", "warn": "  ~ "}.get(kind, "  ")
            parts = textwrap.wrap(text, width - 2 - len(lead)) or [""]
            lines += [((lead if i == 0 else " " * len(lead)) + part, kind) for i, part in enumerate(parts)]
    return lines, jumps


def classify(line):
    """Colour a line of command output. Source lines are never classified."""
    text = line.strip()
    if re.match(r"(ok\b|RESULT ok|smoke test passed)", text):
        return "good"
    if re.match(r"(FAIL|stopped:|RESULT failed|smoke test FAILED|Unsafe|Missing blacklist)", text):
        return "bad"
    return "code"


# --- the screen -----------------------------------------------------------------------------

def pager(stdscr, proposal, items, status, tone, keys, approve=False):
    """Scroll through the document. Returns True only on an explicit approval."""
    curses.curs_set(0)
    curses.use_default_colors()
    for number, colour in enumerate((curses.COLOR_GREEN, curses.COLOR_RED, curses.COLOR_YELLOW,
                                     curses.COLOR_CYAN), 1):
        curses.init_pair(number, colour, -1)
    style = {"h": curses.A_BOLD | curses.color_pair(4), "good": curses.color_pair(1),
             "bad": curses.color_pair(2), "warn": curses.color_pair(3), "dim": curses.A_DIM}
    bar = {"good": curses.color_pair(1), "bad": curses.color_pair(2),
           "warn": curses.color_pair(3)}.get(tone, 0) | curses.A_REVERSE | curses.A_BOLD
    top, query, note = 0, "", ""
    while True:
        rows, cols = stdscr.getmaxyx()
        lines, jumps = render(items, max(30, cols))
        body = max(1, rows - 2)
        top = max(0, min(top, len(lines) - body))
        stdscr.erase()
        place = f" {min(len(lines), top + body)}/{len(lines)} "
        head = f" {status}  {proposal['title']}"
        stdscr.addnstr(0, 0, (head + " " * cols)[:cols - len(place)] + place, cols - 1, bar)
        for row, (text, kind) in enumerate(lines[top:top + body], 1):
            stdscr.addnstr(row, 0, text, cols - 1, style.get(kind, 0))
        stdscr.addnstr(rows - 1, 0, (" " + (note or keys) + " " * cols)[:cols - 1], cols - 1, curses.A_REVERSE)
        stdscr.refresh()
        note = ""
        key = stdscr.getch()
        if key in (ord("q"), 27):
            if not approve:
                return False
            question = " Decline? Nothing will run. Press y to decline, any other key to go back. "
            stdscr.addnstr(rows - 1, 0, (question + " " * cols)[:cols - 1], cols - 1,
                           curses.color_pair(3) | curses.A_REVERSE | curses.A_BOLD)
            if stdscr.getch() == ord("y"):
                return False
            continue
        if key in (curses.KEY_DOWN, ord("j"), 10):
            top += 1
        elif key in (curses.KEY_UP, ord("k")):
            top -= 1
        elif key in (curses.KEY_NPAGE, ord(" "), ord("f")):
            top += body - 1
        elif key in (curses.KEY_PPAGE, ord("b")):
            top -= body - 1
        elif key in (curses.KEY_HOME, ord("g")):
            top = 0
        elif key in (curses.KEY_END, ord("G")):
            top = len(lines)
        elif key == 9:
            later = [line for line, _ in jumps if line > top]
            top = later[0] if later and top < len(lines) - body else 0
        elif key == curses.KEY_BTAB:
            earlier = [line for line, _ in jumps if line < top]
            top = earlier[-1] if earlier else 0
        elif key in (ord("/"), ord("n")):
            if key == ord("/"):
                stdscr.addnstr(rows - 1, 0, " /" + " " * cols, cols - 1, curses.A_REVERSE)
                curses.echo()
                curses.curs_set(1)
                query = stdscr.getstr(rows - 1, 2, 60).decode(errors="replace")
                curses.noecho()
                curses.curs_set(0)
            hits = [i for i, (text, _) in enumerate(lines) if query and query.lower() in text.lower()]
            after = [i for i in hits if i > top]
            if hits:
                top = (after or hits)[0]
            note = "" if hits else f"not found: {query}"
        elif key == ord("a") and approve:
            where = "this Mac" if is_local(proposal) else proposal["host"]
            question = f" Run this on {where}? Press y to run, any other key to go back. "
            stdscr.addnstr(rows - 1, 0, (question + " " * cols)[:cols - 1], cols - 1,
                           curses.color_pair(3) | curses.A_REVERSE | curses.A_BOLD)
            if stdscr.getch() == ord("y"):
                return True


def clean(data):
    text = data.decode(errors="replace")
    text = re.sub(r"\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07]*\x07", "", text).replace("\r\n", "\n")
    text = "\n".join(line.rsplit("\r", 1)[-1] for line in text.split("\n")).strip("\n")
    # Keys typed while sudo pauses after a wrong password are echoed by the host. Never keep them.
    return re.sub(r"(?m)^.+(?=Sorry, try again\.)", "[typed text removed] ", text)


def spawn(command, sink):
    """Run command on a new pseudo-terminal wired to this one. Returns its exit code.

    pty.spawn is not used: before Python 3.10 it keeps waiting for a keypress after
    the command has ended.
    """
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(command[0], command)
        finally:
            os._exit(127)
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, fcntl.ioctl(0, termios.TIOCGWINSZ, b"\0" * 8))
        saved = termios.tcgetattr(0)
        tty.setraw(0)
    except (OSError, termios.error):
        saved = None
    watched = [master, 0]
    try:
        while True:
            ready = select.select(watched, [], [])[0]
            if master in ready:
                try:
                    data = os.read(master, 4096)
                except OSError:
                    data = b""
                if not data:
                    break
                sink(data)
                os.write(1, data)
            if 0 in ready:
                data = os.read(0, 1024)
                if not data:
                    watched.remove(0)
                    continue
                try:
                    while data:
                        data = data[os.write(master, data):]
                except OSError:
                    break
    finally:
        if saved is not None:
            termios.tcsetattr(0, termios.TCSAFLUSH, saved)
        os.close(master)
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


def run_live(proposal):
    """Run the step in the plain terminal so sudo can ask for the password itself."""
    where = "this Mac" if is_local(proposal) else proposal["host"]
    print(f"\n--- running on {where}: {proposal['title']}\n--- output is live; the review comes back when it ends\n")
    chunks = []
    code = spawn(argv(proposal, script(proposal)), chunks.append)
    return code, clean(b"".join(chunks))


def judge(proposal, code):
    if code == 0:
        return "success", "SUCCESS", "The step finished and reported success (exit 0)."
    if not is_local(proposal) and code in EARLY:
        return "failed", "NOT RUN", EARLY[code]
    if not is_local(proposal) and code == 255:
        return "unknown", "UNKNOWN", ("The connection failed or dropped. The step may or may not have run. "
                                      "Check the host before trying again; do not simply rerun it.")
    if code in (130, -2):
        return "unknown", "INTERRUPTED", "Interrupted. The step may have run in part. Check the host."
    return "failed", "FAILED", f"The step stopped with exit {code}. Read the output below."


def save(path, result):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(result, handle, indent=1)
        handle.write("\n")


def plain(items):
    return "\n".join(text for text, _ in render(items, 100)[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("proposal", help="path to a proposal JSON file")
    parser.add_argument("--print", action="store_true", dest="dump", help="print the review and exit")
    parser.add_argument("--no-preview", action="store_true", help="skip reading the host first")
    parser.add_argument("--result", type=Path, help="where to write the outcome as JSON")
    args = parser.parse_args()
    proposal = load(args.proposal)
    live = None if args.no_preview else preview(proposal)
    items = blocks(proposal, live)
    if args.dump:
        print(plain(items))
        return 0
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        print(plain(items))
        print("\nNot a terminal, so nothing can be approved here.", file=sys.stderr)
        return 3
    target = args.result or Path.home() / ".local/state/localbrowser/reviews" / (proposal["id"] + ".json")
    result = {"id": proposal["id"], "title": proposal["title"], "host": proposal["host"],
              "script_sha256": hashlib.sha256(script(proposal).encode()).hexdigest(),
              "started": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    scroll = "j/k scroll  space page  tab section  / search"
    if curses.wrapper(pager, proposal, items, "REVIEW", "warn", "a APPROVE  q decline  |  " + scroll, True):
        code, output = run_live(proposal)
        outcome, status, headline = judge(proposal, code)
        result.update(decision="approved", outcome=outcome, exit_code=code, headline=headline, output=output)
    else:
        status, headline = "DECLINED", "You declined. Nothing ran."
        result.update(decision="declined", outcome="declined", exit_code=None, headline=headline, output="")
    result["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    save(target, result)
    tone = {"success": "good", "declined": "warn"}.get(result["outcome"], "bad")
    curses.wrapper(pager, proposal, outcome_blocks(proposal, result), status, tone, "q close  |  " + scroll)
    print(f"{status}: {headline}\nOutcome saved in {target}")
    return {"success": 0, "declined": 2}.get(result["outcome"], 1)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"review: {error}")
