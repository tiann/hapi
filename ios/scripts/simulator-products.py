#!/usr/bin/env python3
"""Stage or validate a complete, native Build/Products in a disposable runner's temp area."""

import hashlib
import json
import os
import plistlib
import shutil
import stat
import sys
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fingerprint(root, key):
    # Hash the original tree including dotfiles, directory entries, permissions and link targets.
    # Never follow links while walking. Relative framework links must resolve within Products.
    digest = hashlib.sha256(key.encode() + b"\0")

    def visit(path):
        st = path.lstat()
        name = str(path.relative_to(root))
        link = ""
        size = 0
        if stat.S_ISLNK(st.st_mode):
            link = os.readlink(path)
            require(not os.path.isabs(link), "absolute product link")
            depth = len(path.parent.relative_to(root).parts)
            for part in Path(link).parts:
                depth += -1 if part == ".." else 1
                require(depth >= 0, "product link leaves the snapshot")
            path.resolve(strict=True).relative_to(root)
        elif stat.S_ISREG(st.st_mode):
            size = st.st_size
        else:
            require(stat.S_ISDIR(st.st_mode), "unexpected product file type")
        digest.update(json.dumps([name, st.st_mode, size, link]).encode() + b"\0")
        if stat.S_ISDIR(st.st_mode):
            for child in sorted(path.iterdir()):
                visit(child)
        elif stat.S_ISREG(st.st_mode):
            with path.open("rb") as source:
                for data in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(data)

    visit(root)
    return digest.hexdigest()


def validate(root, key):
    require(root.resolve(strict=True) == root and root.is_dir(), "unexpected Products root")
    checksum = fingerprint(root, key)
    plan, = root.glob("*.xctestrun")
    config, = plistlib.loads(plan.read_bytes())["TestConfigurations"]
    target, = config["TestTargets"]
    require(config["IsEnabled"] is True and target.get("IsEnabled", True) is True and
            not any(value.get(k) for value in (config, target)
                    for k in ("OnlyTestIdentifiers", "SkipTestIdentifiers")), "filtered or disabled tests")
    require(target["BlueprintName"] == "HapiTests" and
            target["TestHostBundleIdentifier"] == "run.hapi.app" and
            target["TestHostPath"] == "__TESTROOT__/Debug-iphonesimulator/Hapi.app" and
            target["TestBundlePath"] == "__TESTHOST__/PlugIns/HapiTests.xctest", "wrong test plan")

    # The build uses ARCHS=$(uname -m), so require a native 64-bit simulator executable.
    cpu = {"ARM64": 12, "X64": 7}[os.environ["RUNNER_ARCH"]]
    header = b"\xcf\xfa\xed\xfe" + bytes([cpu, 0, 0, 1])
    debug = root / "Debug-iphonesimulator"
    host = debug / "Hapi.app"
    for bundle in (host, host / "PlugIns/HapiTests.xctest", host / "PlugIns/HapiNotificationService.appex",
                   debug / "HapiNotificationService.appex"):
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        if bundle == host:
            require(info["CFBundleIdentifier"] == target["TestHostBundleIdentifier"], "wrong host identifier")
        require(info["CFBundleExecutable"] == bundle.stem and
                "iPhoneSimulator" in info["CFBundleSupportedPlatforms"], "wrong simulator bundle")
        executable = bundle / bundle.stem
        with executable.open("rb") as binary:
            require(os.access(executable, os.X_OK) and binary.read(8) == header, "wrong native executable")
    return checksum


def main(mode, key):
    require(key and mode in ("stage", "restore"), "expected stage or restore and a cache key")
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    local = temp / "hapi-test-build/Build/Products"
    stage = temp / "hapi-simulator-snapshot"
    cached = stage / "Products"
    manifest = stage / "SHA256"
    require(local.resolve() == local and stage.resolve() == stage, "unexpected runner path")
    if mode == "stage":
        checksum = validate(local, key)
        stage.mkdir()
        shutil.copytree(local, cached, symlinks=True)
        manifest.write_text(checksum + "\n", encoding="ascii")
    else:
        require(stat.S_ISREG(manifest.lstat().st_mode), "invalid manifest")
        checksum = validate(cached, key)
        require(manifest.read_text(encoding="ascii") == checksum + "\n", "checksum or key mismatch")
        require(not local.exists(), "will not overwrite products")
        local.parent.mkdir(parents=True, exist_ok=True)
        cached.rename(local)
    print(f"PRODUCTS {mode} {checksum}")


if __name__ == "__main__":
    main(*sys.argv[1:])
