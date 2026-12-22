"""Exercise the actual subprocess boundary on macOS or Linux, without Xcode."""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


HELPER = Path(__file__).resolve().parents[1] / "boot-and-test.py"
ARGS = ["test-without-building", "-destination", "platform=iOS Simulator,id=abc", "", "$literal *"]
FAKE = r'''#!/usr/bin/env python3
import json, os, signal, subprocess, sys, time
from pathlib import Path

role = "boot" if Path(sys.argv[0]).name == "xcrun" else "xcode"
first = "xcode" if os.environ["XCODE_FIRST"] == "true" else "boot"
mode = os.environ["MODE"]
peer = Path("boot" if role == "xcode" else "xcode")
with Path(role).open("x") as fp:
    json.dump(sys.argv[1:], fp)
if role != first:
    assert peer.exists()
start = "[2026-12-12 01:23:27 +0000] Status=0, isTerminal=NO, Elapsed=00:00."
banner = "  Command line invocation:  "
if role == "boot":
    print("Command line invocation:")  # never count the other command's text
    print("warning: Status=0, isTerminal=NO")
    print("Status=2, isTerminal=NO" if mode == "already" else "Monitoring boot")
    if mode not in ("already", "missing-boot"):
        if mode == "stderr":
            print(start, file=sys.stderr)
        else:
            print(start)
            print(start)
else:
    print("warning: Command line invocation: extra text")
    if mode != "missing-xcode":
        if mode == "ansi":
            print("\x1b[1m  Command line invocation:  \x1b[0m")
        elif mode == "split":
            os.write(1, b"Command line invo")
            os.write(2, b"chunk between pieces\n")
            os.write(1, b"cation:\n")
        else:
            print(banner)  # deliberately no flush
            print(banner)
if role == first and mode != "missing-" + role:
    deadline = time.monotonic() + 3
    while not peer.exists() and time.monotonic() < deadline:
        time.sleep(.005)
    assert peer.exists(), "second process didn't launch on the marker"
if mode == "pressure":
    for fd in (2, 1):
        for index in range(128):
            os.write(fd, role.encode() + b"\xff" + b"x"*4096 + b"\n")
if mode == "inherited":
    subprocess.Popen([sys.executable, "-c",
        "import sys,time; time.sleep(.15); print(sys.argv[1]+' late', flush=True); "
        "print(sys.argv[1]+' err late', file=sys.stderr); time.sleep(4)", role])
if role == "boot":
    print("Status=4294967295, isTerminal=YES")
print(role + " complete")
print(role + " error stream", file=sys.stderr)
code = int(os.environ[role.upper() + "_RC"])
if code < 0:
    signal.raise_signal(-code)
sys.exit(code)
'''


class BootAndTestTests(unittest.TestCase):
    def invoke(self, first, mode="normal", boot=0, xcode=0, device="ipad"):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            for name in ("xcrun", "Fake Xcode"):
                f = d / name
                f.write_text(FAKE)
                f.chmod(0o755)
            env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], DEVICE=device,
                       BOOT_RC=str(boot), XCODE_RC=str(xcode), MODE=mode, XCODE_FIRST=str(first).lower())
            env.pop("PYTHONUNBUFFERED", None)
            p = subprocess.run([sys.executable, str(HELPER), "abc", str(d / "Fake Xcode"), *ARGS],
                               env=env, cwd=d, capture_output=True, timeout=3 if mode == "inherited" else 9)
            rc = xcode or boot
            self.assertEqual(p.returncode, 128 - rc if rc < 0 else rc, p.stderr[-900:])
            self.assertEqual(json.loads((d / "xcode").read_text()), ARGS)
            self.assertEqual(json.loads((d / "boot").read_text()), ["simctl", "bootstatus", "abc", "-b"])
        for role in (b"xcode", b"boot"):
            self.assertEqual(p.stdout.count(role + b" complete\n"), 1)
            self.assertEqual(p.stderr.count(role + b" error stream\n"), 1)
        text = p.stdout.decode(errors="replace")
        marks = re.findall(rf"^TIMING {device}-(\S+) \d{{4}}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{{6}}Z$", text, re.M)
        self.assertEqual(len(marks), text.count("TIMING "))
        self.assertEqual(marks.count("test-invoked"), 1)
        self.assertEqual(marks.count("boot-start"), 1)
        self.assertEqual(marks.count("ready"), int(not boot))
        self.assertEqual(marks.count("banner-observed"), int(mode != "missing-xcode"))
        self.assertEqual(marks[0], "test-invoked" if first else "boot-start")
        if first and mode != "missing-xcode":
            self.assertLess(marks.index("banner-observed"), marks.index("boot-start"))
        self.assertIn(f"boot_rc={boot} xcode_rc={xcode}", text)
        return p

    def test_order_and_real_markers(self):
        for first in (False, True):
            for mode in ("normal", "split", "stderr", "ansi"):
                with self.subTest(first=first, mode=mode):
                    p = self.invoke(first, mode, device="iphone-a" if first else "iphone-b")
                    self.assertIn(b"valid=True", p.stdout)
        self.assertIn(b"status0=False boot_rc=0 xcode_rc=0 valid=True", self.invoke(True, "already").stdout)

    def test_missing_marker_runs_both_commands_but_rejects_measurement(self):
        for first, mode in ((False, "missing-boot"), (False, "missing-xcode"), (True, "missing-xcode")):
            self.assertIn(b"valid=False", self.invoke(first, mode).stdout)

    def test_failures(self):
        for first in (False, True):
            for boot, xcode in ((37, 0), (0, 65), (37, 65), (0, -15)):
                self.assertIn(b"valid=False", self.invoke(first, boot=boot, xcode=xcode).stdout)

        self.assertIn(b"valid=False", self.invoke(True, "missing-xcode", xcode=65).stdout)
        self.assertIn(b"valid=False", self.invoke(False, "missing-boot", boot=37).stdout)

    def test_drain_stdout_and_stderr(self):
        for first in (False, True):
            p = self.invoke(first, "pressure")
            for role in (b"xcode", b"boot"):
                for stream in (p.stdout, p.stderr):
                    self.assertEqual(stream.count(role + b"\xff" + b"x"*4096 + b"\n"), 128)

    def test_inherited_descriptors_do_not_hold_the_runner(self):
        p = self.invoke(True, "inherited", xcode=65)
        for role in (b"xcode", b"boot"):
            self.assertIn(role + b" late\n", p.stdout)
            self.assertIn(role + b" err late\n", p.stderr)
