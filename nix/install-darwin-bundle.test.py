import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest

INSTALLER = Path(__file__).with_name("install-darwin-bundle.py")
HELPERS = ("google-keychain", "maintenance-rename", "delegated-workspace-edit")


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.release = self.root / "release"
        self.output = self.root / "output"
        self.lipo = self.root / "lipo"
        self.lipo.write_text('#!/bin/sh\ncat "$2"\n')
        self.lipo.chmod(0o755)

    def bundle(self, name, bundle_id="sh.paseo.desktop", exe="Paseo", arch="arm64"):
        contents = self.release / name / "Contents"
        files = [contents / "MacOS" / exe]
        files += [contents / "Helpers" / f"paseo-{name}" for name in HELPERS]
        for file in files:
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(arch)
            file.chmod(0o755)
        with (contents / "Info.plist").open("wb") as stream:
            plistlib.dump({"CFBundleIdentifier": bundle_id, "CFBundleExecutable": exe},
                          stream, fmt=plistlib.FMT_BINARY)
        return contents

    def run_installer(self, arch="arm64"):
        return subprocess.run([sys.executable, INSTALLER, self.release, self.output, arch,
                               self.lipo], capture_output=True, text=True)

    def test_accepts_internal_name_and_ignores_unrelated_and_nested_apps(self):
        self.bundle("mac-arm64/Paseo.app")
        self.bundle("mac-arm64/Other.app", "com.example.unrelated")
        self.bundle("mac-arm64/Paseo.app/Contents/Frameworks/Nested.app")
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr)
        launcher = self.output / "bin/paseo-desktop"
        self.assertTrue(launcher.is_symlink())
        self.assertTrue(os.access(launcher, os.X_OK))
        self.assertEqual(launcher.resolve().parts[-4:], ("Neko Agent.app", "Contents", "MacOS", "Paseo"))

    def test_accepts_unqualified_intel_output(self):
        self.bundle("mac/Paseo.app", arch="x86_64")
        result = self.run_installer("x86_64")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_wrong_executable_architecture_and_missing_helper(self):
        contents = self.bundle("mac-arm64/Paseo.app")
        (contents / "MacOS/Paseo").write_text("x86_64")
        self.assertIn("Unexpected architecture", self.run_installer().stderr)
        (contents / "MacOS/Paseo").write_text("arm64")
        (contents / "Helpers/paseo-google-keychain").unlink()
        self.assertIn("Missing executable", self.run_installer().stderr)
        self.assertFalse(self.output.exists())

    def test_rejects_ambiguous_identity(self):
        self.bundle("mac-arm64/Paseo.app")
        self.bundle("mac-arm64/Neko Agent.app")
        self.assertIn("Expected one", self.run_installer().stderr)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
