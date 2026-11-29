@echo off
rem AI Presence - Windows installer.
rem Double-click this file (for a downloaded file Windows may ask: More info - Run anyway).
rem Needs Node.js 18+ (https://nodejs.org). Installs into %USERPROFILE%\.ai-presence.
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
echo AI Presence - one Discord Rich Presence for Claude Code, Codex and Antigravity
echo.

set "NODE="
for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE set "NODE=%%N"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE (
  echo Node.js was not found. Install the LTS version from https://nodejs.org and run this installer again.
  start "" "https://nodejs.org/en/download"
  goto :fail
)
"%NODE%" -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)"
if errorlevel 1 (
  echo Node.js 18 or newer is needed - https://nodejs.org
  goto :fail
)
for /f "delims=" %%V in ('call "%NODE%" -v') do echo Node.js: %NODE% (%%V)
echo.

set "LOG=%TEMP%\ai-presence-install-%RANDOM%.log"
"%NODE%" bin\ai-presence.js install > "%LOG%" 2>&1
set "RC=%ERRORLEVEL%"
type "%LOG%"
if not "%RC%"=="0" (
  echo.
  echo Installation failed - see the messages above.
  goto :fail
)
set "AIPHOME=%AIP_HOME%"
if not defined AIPHOME set "AIPHOME=%USERPROFILE%\.ai-presence"
set "CLI=%AIPHOME%\app\bin\ai-presence.js"

findstr /c:"CONFLICT" "%LOG%" >nul
if not errorlevel 1 (
  echo.
  set "MIG="
  set /p "MIG=Other Discord presences were found. Turn them off and let AI Presence take over? [Y/n] "
  call :migrate
)
del "%LOG%" >nul 2>&1

echo.
echo Optional: the Application ID of your own Discord app named "Antigravity" (Developer Portal).
set "APP="
set /p "APP=Antigravity Application ID (Enter = skip): "
if defined APP "%NODE%" "%CLI%" set-app antigravity %APP%

echo.
"%NODE%" "%CLI%" doctor
echo.
echo Done. Restart open Claude Code / Codex / agy sessions so they load the hooks.
echo   Codex: start the Codex CLI in a terminal (codex) once and choose "Trust all and continue"
echo          on the "Hooks need review" screen - until then Codex skips the hooks silently.
echo          "doctor" above shows whether they are trusted.
echo Status at any time: "%NODE%" "%CLI%" status
echo.
pause
exit /b 0

:migrate
if not defined MIG goto :domigrate
if /i "%MIG:~0,1%"=="n" (
  echo Left as they are - they will compete for the Discord card.
  exit /b 0
)
:domigrate
"%NODE%" bin\ai-presence.js install --migrate | findstr /r /c:"migrated" /c:"legacy" /c:"warning"
exit /b 0

:fail
echo.
pause
exit /b 1
