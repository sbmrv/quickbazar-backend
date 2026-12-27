@echo off
rem Double-click to run the delivery regression scenarios. Docker Desktop must be running.
cd /d "%~dp0"
call npm run test:delivery
pause
