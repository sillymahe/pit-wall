from __future__ import annotations

import asyncio
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

# PyInstaller --noconsole sets stdout/stderr to None; redirect safely for logging
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")

import server as pitwall_server  # noqa: E402


def _find_free_port(preferred: int = 8765) -> int:
    for p in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", p))
                return int(s.getsockname()[1])
            except OSError:
                continue
    return preferred


def _asset_path(rel: str) -> Path:
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    else:
        base = Path(__file__).resolve().parent
    return base / rel


def _start_server_thread(port: int) -> threading.Thread:
    def _runner() -> None:
        try:
            asyncio.run(pitwall_server.main("127.0.0.1", port, False))
        except Exception:
            pass

    t = threading.Thread(target=_runner, name="PitWallServer", daemon=True)
    t.start()
    return t


def _wait_for_server(port: int, timeout_s: float = 15.0) -> bool:
    deadline = time.time() + timeout_s
    url = f"http://127.0.0.1:{port}/api/health"
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def _launch_app_window_fallback(url: str) -> None:
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    exe = next((p for p in candidates if Path(p).exists()), None)
    if exe:
        profile_dir = pitwall_server.CACHE_DIR / "app_window_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        proc = subprocess.Popen([
            exe,
            f"--app={url}",
            f"--user-data-dir={profile_dir}",
            "--window-size=1500,900",
        ])
        proc.wait()
    else:
        import webbrowser

        webbrowser.open(url)
        while True:
            time.sleep(1)


def main() -> None:
    port = _find_free_port(8765)
    _start_server_thread(port)
    _wait_for_server(port)
    url = f"http://127.0.0.1:{port}"
    icon_file = _asset_path("desktop/pitwall.ico")

    try:
        import webview

        kwargs = dict(
            title="Pit Wall — F1 Live Timings",
            url=url,
            width=1500,
            height=900,
            min_size=(1024, 680),
            background_color="#03060f",
            text_select=True,
        )
        webview.create_window(**kwargs)
        webview.start(icon=str(icon_file) if icon_file.exists() else None)
    except Exception:
        _launch_app_window_fallback(url)
    finally:
        os._exit(0)


if __name__ == "__main__":
    main()
