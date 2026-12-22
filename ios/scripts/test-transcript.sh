#!/usr/bin/env bash
# Isolated app-hosted UIKit layout tests; never installs into a user's device.
set -euo pipefail
cd "$(dirname "$0")/../.."

device_type=${HAPI_TEST_DEVICE_TYPE:-com.apple.CoreSimulator.SimDeviceType.iPhone-15}
# Newest iOS runtime that offers the device type (some runtimes ship for
# a single device, e.g. iOS 27.1 for iPhone Duo).
runtime=$(xcrun simctl list runtimes -j | python3 -c '
import json, sys
device_type = sys.argv[1]
items = [x for x in json.load(sys.stdin)["runtimes"]
         if x.get("isAvailable") and x.get("name", "").startswith("iOS")
         and any(d["identifier"] == device_type for d in x.get("supportedDeviceTypes", []))]
print(max(items, key=lambda x: tuple(map(int, x["version"].split("."))))["identifier"])
' "$device_type")
if [[ ${1:-} == --reuse-device ]]; then
    existing=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
runtime, device_type = sys.argv[1:]
devices = json.load(sys.stdin)["devices"].get(runtime, [])
matching = [d for d in devices if d.get("deviceTypeIdentifier") == device_type]
print(f"SIMULATOR inventory {runtime}: " + ", ".join("{}={}".format(d["name"], d["state"]) for d in devices), file=sys.stderr)
if matching:
    device = sorted(matching, key=lambda d: (d["state"] != "Booted", d["udid"]))[0]
    print(device["udid"])
' "$runtime" "$device_type")
    if [[ -n $existing ]]; then
        printf 'SIMULATOR existing %s %s %s\n' "$runtime" "$device_type" "$existing" >&2
        printf '%s\n' "$existing"
        exit 0
    fi
fi

device=$(xcrun simctl create "HAPI Transcript Tests" "$device_type" "$runtime")
if [[ ${1:-} == --reuse-device ]]; then
    printf 'SIMULATOR created %s %s %s\n' "$runtime" "$device_type" "$device" >&2
    printf '%s\n' "$device"
    exit 0
fi
trap 'xcrun simctl delete "$device" >/dev/null 2>&1 || true' EXIT

result_bundle_args=()
if [[ -n "${HAPI_TEST_RESULT_BUNDLE_PATH:-}" ]]; then
    result_bundle_args=(-resultBundlePath "$HAPI_TEST_RESULT_BUNDLE_PATH")
fi

xcodebuild test -project ios/Hapi.xcodeproj -scheme Hapi \
    -destination "platform=iOS Simulator,id=$device" \
    -derivedDataPath "${HAPI_TEST_DERIVED_DATA:-/tmp/hapi-transcript-tests}" \
    -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO \
    ${result_bundle_args[@]+"${result_bundle_args[@]}"} "$@"
