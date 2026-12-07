#!/bin/bash
# SPDX-FileCopyrightText: 2026 Taku AI Inc.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
output=${1:-"$here/out"}
mkdir -p "$output"

python3 - "$here" "$output" <<'PY'
import hashlib
import json
import pathlib
import sys
import zipfile

source = pathlib.Path(sys.argv[1])
output = pathlib.Path(sys.argv[2])
version = json.loads((source / "manifest.json").read_text())["version"]
archive = output / f"org.taku.z0live-godmode-{version}.zip"
files = (
    pathlib.Path("manifest.json"),
    pathlib.Path("permissions.json"),
    pathlib.Path("server.sh"),
    pathlib.Path("README.md"),
    pathlib.Path("skills/z0live-godmode/SKILL.md"),
)
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as package:
    for relative in files:
        info = zipfile.ZipInfo(str(relative), (2026, 12, 7, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = (0o100755 if relative.suffix == ".sh" else 0o100644) << 16
        package.writestr(info, (source / relative).read_bytes())
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix(".sha256").write_text(f"{digest}  {archive.name}\n")
print(f"{archive}\nsha256={digest}")
PY
