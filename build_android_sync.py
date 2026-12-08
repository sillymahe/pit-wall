"""Sync frontend web assets into android_app/www for standalone Capacitor APK builds."""
from __future__ import annotations

import pathlib
import shutil


def sync() -> None:
    root = pathlib.Path(__file__).resolve().parent
    src = root / "frontend"
    dst = root / "android_app" / "www"
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)
    print(f"Synced {src} -> {dst}")


if __name__ == "__main__":
    sync()
