@echo off
call python "%~dp0wwp_preview.py" %*
if errorlevel 1 pause
