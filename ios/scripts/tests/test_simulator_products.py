import importlib.util
import os
import plistlib
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "simulator-products.py"
spec = importlib.util.spec_from_file_location("simulator_products", script)
products = importlib.util.module_from_spec(spec)
spec.loader.exec_module(products)


class SimulatorProductsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.ipad = Path(temp.name) / "iPad runner"
        self.phone = Path(temp.name) / "iPhone runner"
        self.phone.mkdir()
        relative = Path("hapi-test-build/Build/Products")
        self.source = self.ipad / relative
        self.output = self.phone / relative
        self.snapshot = self.phone / "hapi-simulator-snapshot"
        debug = self.source / "Debug-iphonesimulator"
        host = debug / "Hapi.app"
        self.tests = host / "PlugIns/HapiTests.xctest"
        for bundle in (host, self.tests, host / "PlugIns/HapiNotificationService.appex",
                       debug / "HapiNotificationService.appex"):
            bundle.mkdir(parents=True)
            info = {"CFBundleExecutable": bundle.stem, "CFBundleSupportedPlatforms": ["iPhoneSimulator"]}
            if bundle == host:
                info["CFBundleIdentifier"] = "run.hapi.app"
            (bundle / "Info.plist").write_bytes(plistlib.dumps(info))
            binary = bundle / bundle.stem
            binary.write_bytes(bytes.fromhex("cffaedfe0c000001"))
            binary.chmod(0o755)
        target = {"BlueprintName": "HapiTests", "TestHostBundleIdentifier": "run.hapi.app",
                  "TestHostPath": "__TESTROOT__/Debug-iphonesimulator/Hapi.app",
                  "TestBundlePath": "__TESTHOST__/PlugIns/HapiTests.xctest"}
        plan = {"TestConfigurations": [{"IsEnabled": True, "TestTargets": [target]}]}
        (self.source / "Hapi.xctestrun").write_bytes(plistlib.dumps(plan))
        (self.source / ".fixture").write_bytes(b"original")

    def invoke(self, mode, key="exact-key", arch="ARM64"):
        temp = self.ipad if mode == "stage" else self.phone
        with patch.dict(os.environ, RUNNER_TEMP=str(temp), RUNNER_ARCH=arch), redirect_stdout(StringIO()):
            products.main(mode, key)

    def stage(self):
        self.invoke("stage")
        (self.ipad / self.snapshot.name).rename(self.snapshot)

    def test_round_trip_preserves_files_links_and_executable_mode(self):
        (self.source / "alias").symlink_to(".fixture")
        self.stage()
        self.invoke("restore")
        self.assertEqual((self.output / "alias").read_bytes(), b"original")
        self.assertTrue((self.output / "alias").is_symlink())
        self.assertTrue(os.access(self.output / self.tests.relative_to(self.source) / "HapiTests", os.X_OK))
        self.assertTrue((self.source / "Hapi.xctestrun").is_file())

    def test_wrong_key_architecture_or_modified_contents_never_install(self):
        self.stage()
        with self.assertRaisesRegex(ValueError, "key mismatch"):
            self.invoke("restore", key="exact-key-other")
        with self.assertRaisesRegex(ValueError, "native executable"):
            self.invoke("restore", arch="X64")
        (self.snapshot / "Products/.fixture").write_bytes(b"modified")
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.invoke("restore")
        self.assertFalse(self.output.exists())

    def test_rejects_device_bundle_before_staging(self):
        info = self.tests / "Info.plist"
        data = plistlib.loads(info.read_bytes())
        data["CFBundleSupportedPlatforms"] = ["iPhoneOS"]
        info.write_bytes(plistlib.dumps(data))
        with self.assertRaisesRegex(ValueError, "simulator bundle"):
            self.invoke("stage")

    def test_rejects_disabled_filtered_or_retargeted_plan(self):
        file = self.source / "Hapi.xctestrun"
        original = file.read_bytes()
        for edits in ({"IsEnabled": False}, {"SkipTestIdentifiers": ["OneTest"]},
                      {"OnlyTestIdentifiers": ["OneTest"]}, {"TestHostBundleIdentifier": "another.app"}):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                plan = plistlib.loads(original)
                config = plan["TestConfigurations"][0]
                (config if "IsEnabled" in edits else config["TestTargets"][0]).update(edits)
                file.write_bytes(plistlib.dumps(plan))
                self.invoke("stage")
        self.assertFalse((self.ipad / self.snapshot.name).exists())

    def test_rejects_links_outside_products(self):
        external = self.source.parent / "external"
        external.touch()
        for target in ("../external", str(external)):
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "link"):
                (self.source / "link").symlink_to(target)
                self.invoke("stage")
            (self.source / "link").unlink()

    def test_existing_output_is_untouched(self):
        self.stage()
        self.output.mkdir(parents=True)
        marker = self.output / "keep"
        marker.touch()
        with self.assertRaisesRegex(ValueError, "overwrite"):
            self.invoke("restore")
        self.assertEqual(list(self.output.iterdir()), [marker])
