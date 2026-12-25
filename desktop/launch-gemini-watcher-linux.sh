#!/usr/bin/env bash
set -euo pipefail

# Launch Gemini Web as a standalone Linux desktop app window.
# Note (Chrome 137+): Branded Google Chrome ignores --load-extension.
# - Unbranded chromium auto-loads GeminiWatcher directly.
# - Branded google-chrome / microsoft-edge opens --app using your profile (load unpacked once).

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

for bin in chromium chromium-browser; do
  if command -v "$bin" >/dev/null 2>&1; then
    PROFILE_DIR="${HOME}/.gemini-watcher-chromium-profile"
    mkdir -p "${PROFILE_DIR}"
    exec "$(command -v "$bin")" \
      --user-data-dir="${PROFILE_DIR}" \
      --app="https://gemini.google.com/app" \
      --load-extension="${EXT_DIR}" \
      --disable-extensions-except="${EXT_DIR}" \
      --no-first-run \
      "$@"
  fi
done

for bin in google-chrome microsoft-edge; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "启动独立 Gemini App 窗口（首次请在浏览器扩展页打开开发者模式并加载一次：${EXT_DIR}）"
    exec "$(command -v "$bin")" --app="https://gemini.google.com/app" "$@"
  fi
done

echo "Chromium / Chrome / Edge not found in PATH."
exit 1
