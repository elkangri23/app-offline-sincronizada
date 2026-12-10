import os
import platform
from pathlib import Path

try:
    import PyInstaller.__main__
except ImportError as error:
    raise SystemExit(
        "Falta PyInstaller. Instálalo con: python -m pip install -r requirements-build.txt"
    ) from error


DESKTOP = Path(__file__).resolve().parent
ROOT = DESKTOP.parent
ARCH = platform.machine().lower()
TARGETS = {
    "amd64": "x86_64-pc-windows-msvc",
    "x86_64": "x86_64-pc-windows-msvc",
    "arm64": "aarch64-pc-windows-msvc",
    "aarch64": "aarch64-pc-windows-msvc",
}

if os.name != "nt":
    raise SystemExit("El instalador MSI y este empaquetado requieren Windows.")
if ARCH not in TARGETS:
    raise SystemExit(f"Arquitectura de Windows no compatible: {platform.machine()}")

target = TARGETS[ARCH]
output = DESKTOP / "src-tauri" / "binaries"
work = DESKTOP / ".pyinstaller-build"
web = ROOT / "bitacora" / "web"
entry = DESKTOP / "scripts" / "server_main.py"
output.mkdir(parents=True, exist_ok=True)

PyInstaller.__main__.run([
    "--noconfirm",
    "--clean",
    "--onefile",
    "--windowed",
    "--name",
    f"bitacora-server-{target}",
    "--distpath",
    str(output),
    "--workpath",
    str(work),
    "--specpath",
    str(work),
    "--paths",
    str(ROOT),
    "--add-data",
    f"{web}{os.pathsep}bitacora/web",
    str(entry),
])
