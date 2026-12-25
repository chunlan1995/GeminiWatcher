@echo off
setlocal

REM Launch Gemini Web as a standalone Windows desktop app window.
REM Note (Chrome 137+): Branded Google Chrome ignores --load-extension.
REM - Unbranded Chromium/Chrome for Testing auto-loads GeminiWatcher directly.
REM - On Google Chrome / Edge, load GeminiWatcher once in chrome://extensions (Load unpacked),
REM   and this script opens Gemini in your existing profile as a standalone desktop app window.

set "EXT_DIR=%~dp0.."
for %%I in ("%EXT_DIR%") do set "EXT_DIR=%%~fI"

if exist "%LocalAppData%\Chromium\Application\chrome.exe" (
  set "PROFILE_DIR=%USERPROFILE%\.gemini-watcher-chromium-profile"
  if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%"
  start "" "%LocalAppData%\Chromium\Application\chrome.exe" ^
    --user-data-dir="%PROFILE_DIR%" ^
    --app="https://gemini.google.com/app" ^
    --load-extension="%EXT_DIR%" ^
    --disable-extensions-except="%EXT_DIR%" ^
    --no-first-run
  exit /b 0
)

set "BROWSER="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "BROWSER=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if not defined BROWSER (
  echo Chromium / Chrome / Edge not found. Please install a browser first.
  pause
  exit /b 1
)

echo Opening standalone Gemini App window. First time only: load unpacked once from %EXT_DIR%
start "" "%BROWSER%" --app="https://gemini.google.com/app"
