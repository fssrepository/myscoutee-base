#!/usr/bin/env python3
"""Check an APK against the web build and identity of the current application."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
from zipfile import ZipFile


def properties(path):
    return dict(line.split("=", 1) for line in path.read_text().splitlines() if "=" in line)


def verify(apk, mobile, unsigned=False):
    android = mobile / "android"
    framework = os.environ.get("FRONTEND_FRAMEWORK") or "angular"
    if framework not in ("angular", "react"):
        raise ValueError("Expected FRONTEND_FRAMEWORK=angular or react")
    web = mobile.parent / framework / "prod"
    config = properties(android / "app.properties")
    local = android / "local.properties"
    sdk = (properties(local).get("sdk.dir") if local.exists() else None) or os.environ["ANDROID_HOME"]
    tools = Path(sdk) / "build-tools/36.0.0"
    if unsigned:
        with ZipFile(apk) as archive, apk.open("rb") as stream:
            # Android v1 uses JAR signatures. v2 and v3 use an APK Signing Block
            # immediately before the ZIP central directory.
            stream.seek(archive.start_dir - 16)
            if stream.read(16) == b"APK Sig Block 42" or any(
                n.upper().startswith("META-INF/") and n.upper().endswith((".RSA", ".DSA", ".EC", ".SF"))
                for n in archive.namelist()
            ):
                raise ValueError("Unexpected signature on unsigned APK")
    else:
        subprocess.run([tools / "apksigner", "verify", apk], check=True)
    label = subprocess.check_output([tools / "aapt", "dump", "badging", apk], text=True).splitlines()[0]
    version = json.loads((web / "app-version.json").read_text())["version"]
    code = os.environ.get("ANDROID_VERSION_CODE", config["versionCode"])
    for key, value in (("name", config["applicationId"]), ("versionCode", code), ("versionName", version)):
        if f"{key}='{value}'" not in label:
            raise ValueError(f"Unexpected APK {key}")
    wanted = {"assets/www/" + str(p.relative_to(web)): p for p in web.rglob("*") if p.is_file()}
    with ZipFile(apk) as archive:
        actual = [name for name in archive.namelist() if name.startswith("assets/www/")]
        if sorted(actual) != sorted(wanted) or "assets/www/index.html" not in wanted:
            raise ValueError(f"APK web inventory differs from {framework}/prod")
        for name, file in wanted.items():
            if archive.read(name) != file.read_bytes():
                raise ValueError(f"APK contains different bytes for {name}")
        for name in archive.namelist():
            if name.endswith((".keystore", ".jks", "keystore.properties",
                              "local.properties", "google-services.json")):
                raise ValueError(f"Unexpected private input in APK at {name}")
    print(label)
    print(f"Verified {len(wanted)} web files. APK SHA-256 {hashlib.sha256(apk.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("--unsigned", action="store_true", help="Require a release APK without a signature")
    args = parser.parse_args()
    verify(args.apk, Path.cwd(), args.unsigned)
