#!/usr/bin/env python3
"""Check local Android release artifacts; does not upload or publish anything."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys


def run(*args):
    result = subprocess.run(args, text=True, capture_output=True, env={**os.environ, "LC_ALL": "C"})
    if result.returncode:
        raise ValueError(f"{Path(args[0]).name} failed ({result.returncode}): {result.stderr.strip() or result.stdout.strip()}")
    return result.stdout


def build_tools(sdk):
    installs = [p for p in (sdk / "build-tools").glob("*")
                if re.fullmatch(r"\d+(?:\.\d+)*", p.name)
                and all((p / name).is_file() for name in ("aapt2", "apksigner"))]
    if not installs:
        raise ValueError("Android SDK build-tools with aapt2/apksigner required")
    return max(installs, key=lambda p: tuple(map(int, p.name.split("."))))


def verify(apk, bundle, code, name, sdk):
    tools = build_tools(sdk)
    jvm = ["-J-Duser.language=en", "-J-Duser.country=US"]
    badging = run(tools / "aapt2", "dump", "badging", apk)
    metadata = re.search(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']*)'", badging, re.M)
    if not metadata or metadata.groups() != ("run.hapi.companion", str(code), name):
        raise ValueError(f"APK package/version mismatch: {metadata.groups() if metadata else 'missing metadata'}")
    apk_verify = run(tools / "apksigner", "verify", "--print-certs", apk)
    apk_digests = re.findall(r"Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})", apk_verify)
    if len(apk_digests) != 1:
        raise ValueError("expected one APK signing certificate")
    bundle_verify = run("jarsigner", *jvm, "-verify", "-verbose", bundle)
    if not re.search(r"^jar verified\.$", bundle_verify, re.M) or "unsigned entries" in bundle_verify.lower():
        raise ValueError("expected a signed AAB with no unsigned entries")
    certificates = run("keytool", *jvm, "-printcert", "-jarfile", bundle)
    if len(re.findall(r"^Signer #\d+:", certificates, re.M)) != 1:
        raise ValueError("expected one AAB signer")
    digest = re.search(r"^\s*SHA256:\s*([0-9a-fA-F:]+)\s*$", certificates, re.M)
    if not digest or digest[1].replace(":", "").lower() != apk_digests[0].lower():
        raise ValueError("APK and AAB signing certificates differ")
    print(f"Verified run.hapi.companion {name} ({code}); APK and AAB signatures match")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("aab", type=Path)
    parser.add_argument("version_code", type=int)
    parser.add_argument("version_name")
    parser.add_argument("--sdk", type=Path, default=os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT"))
    args = parser.parse_args()
    if args.sdk is None:
        parser.error("set ANDROID_HOME or pass --sdk")
    try:
        verify(args.apk, args.aab, args.version_code, args.version_name, args.sdk)
    except (OSError, ValueError) as error:
        print(f"Release verification failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
