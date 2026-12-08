@echo off
title Apex Pitwall - F1 Live Timing
cd /d "%~dp0"
echo Starting Apex Pitwall on http://127.0.0.1:8765 ...
python server.py
pause
