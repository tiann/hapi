#!/usr/bin/env bash
# usage: run-interactive.sh LABEL COMMAND [ARGS...]
#
# Runs COMMAND as a launchd agent with ProcessType=Interactive. On the hosted
# macOS runner every step descends from a launchd job that runs at QoS base
# priority 20, while the simulator's services run at 31 and above, so a
# booting simulator starves xcodebuild. An Interactive agent runs at 31.
# The command gets this shell's environment and working directory. Its
# output is streamed here and its exit status becomes ours. If this script
# is interrupted (a cancelled job), the command and everything it started
# are killed before the agent is removed.
set -uo pipefail
label=$1
shift
uid=$(id -u)
dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/interactive.XXXXXX")
: > "$dir/out"
{
    export -p
    printf 'cd %q\n' "$PWD"
    printf 'echo $$ > %q\n' "$dir/pid"
    printf 'exec > %q 2>&1 < /dev/null\n' "$dir/out"
    printf '%q ' "$@"
    printf '\necho $? > %q.tmp && mv %q.tmp %q\n' "$dir/rc" "$dir/rc" "$dir/rc"
} > "$dir/run.sh"
cat > "$dir/job.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$dir/run.sh</string></array>
<key>ProcessType</key><string>Interactive</string>
<key>RunAtLoad</key><true/>
</dict></plist>
PLIST

tree() {
    local child
    for child in $(pgrep -P "$1"); do tree "$child"; done
    echo "$1"
}
pump_pid=
stop() {
    trap - EXIT INT TERM
    [[ -n $pump_pid ]] && kill "$pump_pid" 2> /dev/null
    if [[ -s $dir/pid && ! -s $dir/rc ]]; then
        # shellcheck disable=SC2046
        kill -9 $(tree "$(cat "$dir/pid")") 2> /dev/null || true
        echo "run-interactive: stopped $label" >&2
    fi
    launchctl bootout "gui/$uid/$label" 2> /dev/null || true
    return 0
}
trap stop EXIT
trap 'stop; exit 130' INT TERM

launchctl bootstrap "gui/$uid" "$dir/job.plist" || { echo "run-interactive: cannot start $label" >&2; exit 125; }
# Copy the output until the command has written its status and the output
# is drained, so nothing is lost even when this side lags behind. Runs in
# the background because bash only handles a signal once a foreground
# child returns, but interrupts `wait` at once.
python3 - "$dir" << 'PUMP' &
import os, sys, time
d = sys.argv[1]
out, rc, pid = (os.path.join(d, n) for n in ("out", "rc", "pid"))
src, dst, start, gone = open(out, "rb"), sys.stdout.buffer, time.time(), None
while True:
    chunk = src.read(1 << 16)
    if chunk:
        dst.write(chunk); dst.flush(); continue
    if os.path.exists(rc):
        rest = src.read()
        if not rest:
            sys.exit(0)
        dst.write(rest); dst.flush(); continue
    try:
        os.kill(int(open(pid).read()), 0)
        gone = None
    except (OSError, ValueError):
        if os.path.exists(pid) or time.time() - start > 60:
            gone = gone or time.time()
            if time.time() - gone > 3:
                sys.exit(125)
    time.sleep(0.2)
PUMP
pump_pid=$!
wait "$pump_pid"
pump_status=$?
pump_pid=
if [[ ! -s $dir/rc ]]; then
    echo "run-interactive: $label exited without a status ($pump_status)" >&2
    exit 125
fi
exit "$(cat "$dir/rc")"
