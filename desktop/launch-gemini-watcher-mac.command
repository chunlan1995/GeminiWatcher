#!/usr/bin/env bash
set -euo pipefail

# Launch Gemini Web as a standalone macOS desktop app window.
# Note (Chrome 137+): Branded Google Chrome ignores --load-extension for security.
# - If unbranded Chromium is installed, this script auto-loads GeminiWatcher directly.
# - On Google Chrome / Edge, load GeminiWatcher once in chrome://extensions (Developer Mode -> Load unpacked),
#   or install gemini.google.com as a Chrome App/PWA (Menu -> Cast, save, and share -> Install page as app).

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [ -x "/Applications/Chromium.app/Contents/MacOS/Chromium" ]; then
  PROFILE_DIR="${HOME}/.gemini-watcher-chromium-profile"
  mkdir -p "${PROFILE_DIR}"
  exec "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    --user-data-dir="${PROFILE_DIR}" \
    --app="https://gemini.google.com/app" \
    --load-extension="${EXT_DIR}" \
    --disable-extensions-except="${EXT_DIR}" \
    --no-first-run \
    "$@"
fi

if [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
  echo "启动独立 Gemini App 窗口（首次请在 Chrome 扩展页打开开发者模式并加载一次：${EXT_DIR}）"
  exec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --app="https://gemini.google.com/app" \
    "$@"
elif [ -x "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" ]; then
  echo "启动独立 Gemini App 窗口（首次请在 Edge 扩展页加载一次：${EXT_DIR}）"
  exec "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
    --app="https://gemini.google.com/app" \
    "$@"
else
  echo "未找到 Chromium / Google Chrome / Microsoft Edge，请先安装浏览器。"
  exit 1
fi
