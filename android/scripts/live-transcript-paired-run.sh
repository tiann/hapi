#!/usr/bin/env bash
# Replays two local, sideload-only candidate APKs. Replaces the existing preview
# on SERIAL, not the regular HAPI app. Use a separate output directory per run.
# HAPI_BENCH_CLEAN_EMULATOR=1 deletes only the preview data between arms,
# on a confirmed emulator; use it when the version codes differ.
set -euo pipefail

if [[ $# -lt 5 || $# -gt 7 ]]; then
    printf 'Usage: %s SERIAL CONTROL.apk CURRENT.apk TEST.apk OUTPUT_DIR [PAIRS=6] [rc1|rc2|rc3|previous]\n' "$0" >&2
    exit 2
fi
serial=$1
control_apk=$2
current_apk=$3
test_apk=$4
out=$5
pairs=${6:-6}
control=${7:-previous}
[[ "$pairs" =~ ^[1-9][0-9]?$ ]] || { printf 'PAIRS must be 1-99\n' >&2; exit 2; }
[[ "$control" == rc1 || "$control" == rc2 || "$control" == rc3 || "$control" == previous ]] || { printf 'Use rc1, rc2, rc3, or previous as control\n' >&2; exit 2; }
clean=${HAPI_BENCH_CLEAN_EMULATOR:-0}
with_link=${HAPI_LIVE_TRANSCRIPT_LINK:-false}
with_code=${HAPI_LIVE_TRANSCRIPT_CODE:-false}
[[ "$clean" == 0 || "$clean" == 1 ]] || { printf 'HAPI_BENCH_CLEAN_EMULATOR must be 0 or 1\n' >&2; exit 2; }
[[ "$with_link" == false || "$with_link" == true ]] || { printf 'HAPI_LIVE_TRANSCRIPT_LINK must be false or true\n' >&2; exit 2; }
[[ "$with_code" == false || "$with_code" == true ]] || { printf 'HAPI_LIVE_TRANSCRIPT_CODE must be false or true\n' >&2; exit 2; }

if [[ -n "${HAPI_AAPT2:-}" ]]; then
    aapt2=$HAPI_AAPT2
else
    aapt2=$(python3 - "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" <<'PY'
import os, sys
from pathlib import Path
if not sys.argv[1]:
    raise SystemExit("Set ANDROID_HOME, ANDROID_SDK_ROOT, or HAPI_AAPT2")
root = Path(sys.argv[1]) / "build-tools"
tools = [p for p in root.glob("*/aapt2") if os.access(p, os.X_OK)]
if not tools:
    raise SystemExit("Android SDK aapt2 not found")
print(max(tools, key=lambda p: [int(x) for x in p.parent.name.split("-")[0].split(".")]))
PY
)
fi

package=run.hapi.companion.candidate
verify_package() {
    local apk=$1 expected=$2 actual
    actual=$("$aapt2" dump badging "$apk" | awk -F"'" '/^package: name=/{print $2}')
    if [[ "$actual" != "$expected" ]]; then
        printf 'Expected %s, got %s in %s; nothing installed\n' "$expected" "$actual" "$apk" >&2
        exit 2
    fi
}
verify_package "$control_apk" "$package"
verify_package "$current_apk" "$package"
verify_package "$test_apk" "$package.test"
version_code() { "$aapt2" dump badging "$1" | awk -F"'" '/^package: name=/{print $4}'; }
if [[ "$clean" == 0 && "$(version_code "$control_apk")" != "$(version_code "$current_apk")" ]]; then
    printf 'Different version codes require a disposable emulator and HAPI_BENCH_CLEAN_EMULATOR=1\n' >&2
    exit 2
fi
if [[ "$clean" == 1 ]]; then
    if [[ ! "$serial" =~ ^emulator-[0-9]+$ ]] || [[ "$(adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r')" != 1 ]]; then
        printf 'Refusing to remove preview data outside a confirmed Android emulator\n' >&2
        exit 2
    fi
fi

mkdir -p "$out"
if compgen -G "$out/pair-*.json" >/dev/null; then
    printf 'Output directory already contains a paired capture\n' >&2
    exit 2
fi
python3 - "$control_apk" "$current_apk" "$test_apk" <<'PY' >"$out/apk-sha256.txt"
import hashlib, sys
from pathlib import Path
for label, path in zip(("control", "current", "test"), map(Path, sys.argv[1:]), strict=True):
    print(label, hashlib.sha256(path.read_bytes()).hexdigest(), path.name)
PY

adb -s "$serial" get-state >/dev/null
# With matching version codes, install the runner once and preserve packages/data.
if [[ "$clean" == 0 ]]; then
    adb -s "$serial" install -r -t "$control_apk" >"$out/setup-app.txt"
    adb -s "$serial" install -r -t "$test_apk" >"$out/setup-test.txt"
fi

run_arm() {
    local arm=$1 name=$2 apk=$control_apk
    if [[ "$arm" == current ]]; then apk=$current_apk; fi
    uptime >> "$out/host-load.txt"
    if [[ "$clean" == 1 ]]; then
        if adb -s "$serial" shell pm path "$package" >"$out/$name-previous-package.txt"; then
            adb -s "$serial" uninstall "$package" >"$out/$name-uninstall.txt"
        fi
    fi
    adb -s "$serial" install -r -t "$apk" >"$out/$name-install.txt"
    if [[ "$clean" == 1 ]]; then adb -s "$serial" install -r -t "$test_apk" >"$out/$name-test-install.txt"; fi
    adb -s "$serial" shell am force-stop "$package"
    adb -s "$serial" shell am instrument -w \
        -e class app.hapi.companion.feature.chat.LiveTranscriptFrameProfileTest \
        -e hapiLiveTranscriptProfile true -e hapiLiveTranscriptLink "$with_link" \
        -e hapiLiveTranscriptCode "$with_code" -e hapiProfileArm "$arm" \
        "$package.test/androidx.test.runner.AndroidJUnitRunner" >"$out/$name-instrumentation.txt"
    awk '/^OK \(1 test\)/{ok=1} END{exit !ok}' "$out/$name-instrumentation.txt" || {
        printf 'Instrumentation did not pass; inspect %s\n' "$out/$name-instrumentation.txt" >&2
        return 1
    }
    adb -s "$serial" pull "/sdcard/Android/data/$package/files/live-transcript-frames.json" "$out/$name.json" >/dev/null
}

run_arm "$control" "warm-$control"
run_arm current warm-current
for (( pair = 1; pair <= pairs; pair++ )); do
    if (( pair % 2 )); then order=("$control" current); else order=(current "$control"); fi
    for arm in "${order[@]}"; do run_arm "$arm" "pair-$pair-$arm"; done
    printf 'Pair %s ready\n' "$pair"
done
python3 "$(dirname "$0")/live-transcript-paired-summary.py" "$out" --control "$control" | tee "$out/summary.txt"
