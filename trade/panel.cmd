@echo off
rem Opens the trading panel without a console window.
start "" "%SystemRoot%\System32\conhost.exe" --headless powershell.exe -NoProfile -STA -File "%~dp0panel.ps1"
