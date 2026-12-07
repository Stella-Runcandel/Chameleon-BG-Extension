"""Build a Chromium release ZIP (and optional unpacked directory) using only the Python standard library.

Run from any directory:
  python scripts/build_chromium.py
  python scripts/build_chromium.py --unpacked

Takes all shared extension files from the repository root and replaces
manifest.json with browser-ports/chromium/manifest.json.
"""

import argparse
import hashlib
import json
import re
import shutil
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent.parent
CHROMIUM_MANIFEST = ROOT / "browser-ports" / "chromium" / "manifest.json"
SHARED_FILES = (
    "LICENSE",
    "PRIVACY.md",
    "access-control.js",
    "background.js",
    "content.css",
    "content.js",
    "dom3d-view.js",
    "icons/icon16.png",
    "icons/icon48.png",
    "icons/icon128.png",
    "popup-theme.js",
    "popup.css",
    "popup.html",
    "popup.js",
    "renderer-engine.js",
    "selection-engine.js",
    "site-access.css",
    "site-access.html",
    "site-access.js",
    "storage-service.js",
    "studio.css",
    "studio.html",
    "studio.js",
    "video-manager.js",
)


def load_validated_manifests():
    root_manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    chromium_manifest_bytes = CHROMIUM_MANIFEST.read_bytes()
    chromium_manifest = json.loads(chromium_manifest_bytes.decode("utf-8"))

    version = chromium_manifest.get("version", "")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit(f"Expected semantic version (X.Y.Z) in Chromium manifest, got {version!r}")
    if version != root_manifest.get("version"):
        raise SystemExit(
            f"Chromium manifest version ({version}) does not match root manifest version ({root_manifest.get('version')!r})"
        )
    if "test" in chromium_manifest.get("name", "").lower():
        raise SystemExit("Refusing to package a test-labelled add-on")
    if chromium_manifest.get("background", {}).get("service_worker") != "background.js":
        raise SystemExit("Chromium manifest must configure background.service_worker = 'background.js'")
    if "browser_specific_settings" in chromium_manifest:
        raise SystemExit("Chromium manifest must not contain Firefox-only browser_specific_settings")

    return version, chromium_manifest_bytes


def collect_file_entries(chromium_manifest_bytes):
    entries = [("manifest.json", chromium_manifest_bytes)]
    for name in SHARED_FILES:
        source = ROOT / name
        if not source.is_file():
            raise SystemExit(f"Missing release file: {name}")
        entries.append((name, source.read_bytes()))
    return entries


def build_zip(destination, entries):
    destination.parent.mkdir(exist_ok=True)
    with ZipFile(destination, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for name, data in entries:
            entry = ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = ZIP_DEFLATED
            entry.external_attr = 0o644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)

    expected_names = [name for name, _ in entries]
    with ZipFile(destination) as archive:
        if archive.namelist() != expected_names or archive.testzip() is not None:
            raise SystemExit("Chromium release ZIP verification failed")
        for name, expected_bytes in entries:
            if archive.read(name) != expected_bytes:
                raise SystemExit(f"Chromium release ZIP differs from source: {name}")

    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    print(f"Created {destination}")
    print(f"Files: {len(entries)}; bytes: {destination.stat().st_size}; SHA-256: {digest}")


def build_unpacked(destination_dir, entries):
    if destination_dir.exists():
        shutil.rmtree(destination_dir)
    destination_dir.mkdir(parents=True, exist_ok=True)
    for name, data in entries:
        target = destination_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    for name, expected_bytes in entries:
        target = destination_dir / name
        if not target.is_file() or target.read_bytes() != expected_bytes:
            raise SystemExit(f"Unpacked Chromium output differs from source: {name}")

    print(f"Created unpacked directory {destination_dir} ({len(entries)} files)")


def main():
    parser = argparse.ArgumentParser(description="Package ChameleonBG for Chromium browsers.")
    parser.add_argument(
        "--unpacked",
        action="store_true",
        help="Also emit an unpacked extension directory under dist/ for Load unpacked testing.",
    )
    args = parser.parse_args()

    version, chromium_manifest_bytes = load_validated_manifests()
    entries = collect_file_entries(chromium_manifest_bytes)

    zip_destination = ROOT / "dist" / f"chameleonbg-{version}-chromium.zip"
    build_zip(zip_destination, entries)

    if args.unpacked:
        unpacked_destination = ROOT / "dist" / f"chameleonbg-{version}-chromium-unpacked"
        build_unpacked(unpacked_destination, entries)


if __name__ == "__main__":
    main()
