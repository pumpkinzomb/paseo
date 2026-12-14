"""Install electron-builder's single native desktop bundle under its public name."""
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys

HELPERS = ("google-keychain", "maintenance-rename", "delegated-workspace-edit")


def verify(bundle, architecture, lipo):
    for file in (
        bundle / "Contents/MacOS/Paseo",
        *(bundle / f"Contents/Helpers/paseo-{name}" for name in HELPERS),
    ):
        if not file.is_file() or not os.access(file, os.X_OK):
            raise SystemExit(f"Missing executable: {file}")
        actual = subprocess.check_output([lipo, "-archs", str(file)], text=True).strip()
        if actual != architecture:
            raise SystemExit(f"Unexpected architecture for {file}: {actual}, expected {architecture}")


def matches(bundle):
    try:
        with (bundle / "Contents/Info.plist").open("rb") as stream:
            plist = plistlib.load(stream)
    except (OSError, ValueError, plistlib.InvalidFileException):
        return False
    return (
        isinstance(plist, dict)
        and plist.get("CFBundleIdentifier") == "sh.paseo.desktop"
    )


def main(release, output, architecture, lipo):
    # electron-builder can use an unqualified directory for its default architecture.
    directories = ("mac", "mac-arm64") if architecture == "arm64" else ("mac", "mac-x64")
    candidates = [
        bundle
        for name in directories
        for bundle in sorted((release / name).glob("*.app"))
        if bundle.is_dir() and not bundle.is_symlink() and matches(bundle)
    ]
    if len(candidates) != 1:
        found = ", ".join(map(str, candidates)) or "none"
        raise SystemExit(f"Expected one {architecture} sh.paseo.desktop bundle; found {found}")
    bundle = candidates[0]
    with (bundle / "Contents/Info.plist").open("rb") as stream:
        if plistlib.load(stream).get("CFBundleExecutable") != "Paseo":
            raise SystemExit(f"Unexpected CFBundleExecutable in {bundle}")
    verify(bundle, architecture, lipo)
    dest = output / "Applications/Neko Agent.app"
    shutil.copytree(bundle, dest, symlinks=True)
    verify(dest, architecture, lipo)
    launcher = output / "bin/paseo-desktop"
    launcher.parent.mkdir(parents=True, exist_ok=True)
    launcher.symlink_to("../Applications/Neko Agent.app/Contents/MacOS/Paseo")


if __name__ == "__main__":
    release, output, architecture, lipo = sys.argv[1:]
    main(Path(release), Path(output), architecture, lipo)
