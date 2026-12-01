#!/bin/sh
# Builds TimeMaster.app and installs it in /Applications (replacing any older
# copy). Signed for this Mac only; the Build Mac app workflow makes the
# Developer ID signed, notarised version for sharing.
set -e
cd "$(dirname "$0")/.."
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

if pgrep -xq timemaster; then
  echo "TimeMaster is open: quit it, then run this again." >&2
  exit 1
fi

APP=src-tauri/target/release/bundle/macos/TimeMaster.app
# Never leave the build copy behind, or Spotlight and Launchpad show two.
trap 'rm -rf "$APP"' EXIT

npx @tauri-apps/cli@2 build --bundles app
codesign --verify --strict "$APP"

rm -rf /Applications/TimeMaster.app
ditto "$APP" /Applications/TimeMaster.app
codesign --verify --strict /Applications/TimeMaster.app
echo "Installed /Applications/TimeMaster.app"
