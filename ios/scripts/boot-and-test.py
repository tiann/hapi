#!/usr/bin/env python3
"""Compare simulator-first and Xcode-first startup without changing the test command."""
import errno
import os
import pty
import re
import selectors
import subprocess
import sys
import termios
import time
from datetime import datetime, timezone


def mark(event):
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    print(f"TIMING {os.environ['DEVICE']}-{event} {stamp}", flush=True)


def launch(role, command):
    # Both arms get line-buffered terminal stdout. Disable terminal LF to CRLF rewriting.
    reader, writer = pty.openpty()
    try:
        attrs = termios.tcgetattr(writer)
        attrs[1] &= ~termios.OPOST
        termios.tcsetattr(writer, termios.TCSANOW, attrs)
        mark("test-invoked" if role == "xcode" else "boot-start")
        process = subprocess.Popen(command, stdout=writer, stderr=subprocess.PIPE)
        return process, os.fdopen(reader, "rb")
    except BaseException:
        os.close(reader)
        raise
    finally:
        os.close(writer)


def run(udid, command):
    order = os.getenv("XCODE_FIRST", "false")
    if order not in ("true", "false"):
        sys.exit("XCODE_FIRST must be true or false")
    first, second = ("xcode", "boot") if order == "true" else ("boot", "xcode")
    commands = {"boot": ["xcrun", "simctl", "bootstatus", udid, "-b"], "xcode": command}
    processes, codes, tails, deadlines = {}, {}, {}, {}
    banner = booting = triggered = result_path = False
    measure = os.getenv("DEVICE") == "ipad"
    writes = {}

    def start(role):
        try:
            proc, stdout = launch(role, commands[role])
        except OSError as error:
            print(f"::error::Cannot start {role}: {error}", file=sys.stderr, flush=True)
            codes[role] = 127 if isinstance(error, FileNotFoundError) else 126
            return
        processes[role] = proc
        for stream, dest in ((stdout, sys.stdout.buffer), (proc.stderr, sys.stderr.buffer)):
            streams.register(stream, selectors.EVENT_READ, (role, dest))
            tails[stream] = b""

    def receive(key, *, final=False):
        nonlocal banner, booting, triggered, result_path
        role, dest = key.data
        source = key.fileobj
        try:
            block = b"" if final else os.read(key.fd, 65536)
        except OSError as exc:
            if exc.errno != errno.EIO or dest is not sys.stdout.buffer:
                raise
            block = b""  # Linux PTYs report EIO when the last writer closes.
        lines = (tails.pop(source) + block).split(b"\n")
        if block:
            tails[source] = lines.pop()
        else:
            streams.unregister(source)
            source.close()
        for line in lines:
            if not block and not line:
                continue
            # End an unterminated stdout tail before printing another timing record.
            payload = line + (b"\n" if block or dest is sys.stdout.buffer else b"")
            if measure:
                began = time.monotonic()
            dest.write(payload)
            dest.flush()
            if measure:
                elapsed = time.monotonic() - began
                channel = "stdout" if dest is sys.stdout.buffer else "stderr"
                stat = writes.setdefault((role, channel), [0, 0.0, 0.0, "-"])
                stat[0] += len(payload)
                stat[1] += elapsed
                if elapsed > stat[2]:
                    stat[2] = elapsed
                    stat[3] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
                if role == "xcode" and not result_path and line.startswith(b"Writing result bundle at path:"):
                    result_path = True
                    mark("result-observed")
            if banner and booting:
                continue
            heading = re.sub(rb"\x1b\[[0-9;]*m", b"", line).strip()
            if role == "xcode" and not banner and heading == b"Command line invocation:":
                banner = True
                mark("banner-observed")
            if role == "boot" and re.match(rb"(?:\[[^]]+\]\s*)?Status=0,\s*isTerminal=NO\b", heading):
                booting = True
            if second not in processes and second not in codes and (banner if first == "xcode" else booting):
                triggered = processes[first].poll() is None
                start(second)

    with selectors.DefaultSelector() as streams:
        start(first)
        if first in codes:
            start(second)
        while len(codes) < 2 or streams.get_map():
            for key, _ in streams.select(timeout=0.05):
                receive(key)
            now = time.monotonic()
            for role, proc in list(processes.items()):
                if role in codes or proc.poll() is None:
                    continue
                codes[role] = proc.returncode
                deadlines[role] = now + 1.0
                if measure and role == "xcode":
                    mark("xcode-exited")
                if role == "boot" and proc.returncode == 0:
                    mark("ready")
                if second not in processes and second not in codes:
                    start(second)  # Missing marker: still run both commands; exclude the measurement.

            # A service may retain a descriptor after the CLI exits. Drain late output
            # for at most one second, without treating an inherited open FD as a live CLI.
            for key in list(streams.get_map().values()):
                role = key.data[0]
                if role in deadlines and now >= deadlines[role]:
                    receive(key, final=True)
                    print(f"::warning::{role} output remained open after exit", flush=True)

    valid = triggered and banner and not any(codes.values())
    if not valid:
        print("::warning::Startup order unverified or a command failed. Exclude this timing.", flush=True)
    print(f"LAUNCH_ORDER first={first} triggered={triggered} banner={banner} status0={booting} "
          f"boot_rc={codes['boot']} xcode_rc={codes['xcode']} valid={valid}", flush=True)
    for (role, channel), (length, total, longest, end) in sorted(writes.items()):
        print(f"OUTPUT_WRITE role={role} channel={channel} bytes={length} "
              f"total_s={total:.6f} longest_s={longest:.6f} longest_end={end}", flush=True)
    rc = codes["xcode"] or codes["boot"]
    return 128 - rc if rc < 0 else rc


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("usage: boot-and-test.py DEVICE_ID XCODEBUILD [ARGS...]")
    sys.exit(run(sys.argv[1], sys.argv[2:]))
