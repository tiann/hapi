#!/usr/bin/env bash
set -euo pipefail

api=${1:?Android API required}
shard=${2:?shard index required}
# The Android workflow adds a third shard for the slower API 36 suite.
shard_count=2
if [[ "$api" == 36 ]]; then shard_count=3; fi
sdk=${ANDROID_HOME:?Android SDK required}
sdk_package="system-images;android-$api;default;x86_64"
image="$sdk/system-images/android-$api/default/x86_64"
work=${RUNNER_TEMP:?runner temp required}
avd=test
export ANDROID_AVD_HOME=${ANDROID_AVD_HOME:-"$HOME/.android/avd"}
export ANDROID_SERIAL=emulator-5554
adb="$sdk/platform-tools/adb"
emulator="$sdk/emulator/emulator"
sdk_tools="$sdk/cmdline-tools/latest/bin"
prebuild_pid=
emulator_pid=

log_time() { printf 'ANDROID_CI %s %s\n' "$1" "$(date -u +%FT%TZ)"; }
cleanup() {
    local result=$?
    if [[ -n "$prebuild_pid" ]]; then kill "$prebuild_pid" 2>/dev/null || true; fi
    if [[ -n "$emulator_pid" ]]; then
        timeout 10s "$adb" emu kill || kill "$emulator_pid" 2>/dev/null || true
    fi
    if (( result != 0 )) && [[ -f "$work/hapi-emulator.log" ]]; then
        tail -80 "$work/hapi-emulator.log"
    fi
    return "$result"
}
trap cleanup EXIT

# The hosted image provides API 36 for compilation. Do not upgrade unrelated SDK tools.
test -f "$sdk/platforms/android-36/android.jar"
log_time apk_build_start
(
    timeout 8m ./gradlew --console=plain :app:assembleDebug :app:assembleDebugAndroidTest
    log_time apk_build_ready
) > "$work/hapi-emulator-apk.log" 2>&1 &
prebuild_pid=$!

log_time sdk_image_start
packages=()
if [[ ! -x "$adb" ]]; then packages+=(platform-tools); fi
if [[ ! -x "$emulator" ]]; then packages+=(emulator); fi
if [[ ! -s "$image/system.img" || ! -s "$image/package.xml" ]]; then
    packages+=("$sdk_package")
fi
if (( ${#packages[@]} > 0 )); then
    if ! timeout 150s "$sdk_tools/sdkmanager" --install "${packages[@]}"; then
        sleep 2
        timeout 150s "$sdk_tools/sdkmanager" --install "${packages[@]}"
    fi
fi
test -s "$image/system.img"
"$adb" version
log_time sdk_image_ready

# Finish Kotlin/Dex compilation before launching QEMU to avoid starving device startup.
prebuild_status=0
wait "$prebuild_pid" || prebuild_status=$?
prebuild_pid=
cat "$work/hapi-emulator-apk.log"
(( prebuild_status == 0 )) || exit "$prebuild_status"

mkdir -p "$ANDROID_AVD_HOME"
"$sdk_tools/avdmanager" create avd --force --name "$avd" --package "$sdk_package" <<<"no"
printf 'hw.cpu.ncore=2\n' >> "$ANDROID_AVD_HOME/$avd.avd/config.ini"
"$adb" start-server
log_time emulator_boot_start
"$emulator" -port 5554 -avd "$avd" -no-window -gpu swiftshader \
    -no-snapshot -noaudio -no-boot-anim -no-metrics > "$work/hapi-emulator.log" 2>&1 &
emulator_pid=$!

ready=false
for ((attempt=0; attempt<180; attempt++)); do
    kill -0 "$emulator_pid"
    if [[ "$(timeout 3s "$adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]] &&
       timeout 3s "$adb" shell pm path android >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 1
done
[[ "$ready" == true ]]
"$adb" shell input keyevent 82
for animation in window_animation_scale transition_animation_scale animator_duration_scale; do
    "$adb" shell settings put global "$animation" 0.0
done
[[ "$("$adb" shell getprop ro.build.version.sdk | tr -d '\r')" == "$api" ]]
log_time emulator_boot_ready
./gradlew --console=plain :app:connectedDebugAndroidTest \
    "-Pandroid.testInstrumentationRunnerArguments.numShards=$shard_count" \
    "-Pandroid.testInstrumentationRunnerArguments.shardIndex=$shard"
log_time device_tests_complete
