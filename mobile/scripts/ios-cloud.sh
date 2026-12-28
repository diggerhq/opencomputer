#!/bin/sh
# Builds the app for the simulator in the thread's cloud Xcode sandbox (the `device` tool).
# Git ignores the plugins and the web files, so they are named here.
set -e
cd "$(dirname "$0")/.."
npx cap sync ios
lim xcode build . --sdk iphonesimulator --no-create --project ios/App/App.xcodeproj --scheme App \
  --include '^node_modules' \
  --ignore '^node_modules/(?!(@capacitor|@aparajita))' \
  --ignore '^node_modules/@capacitor/(cli|android)' \
  --ignore '^android' \
  --include '^ios/App/App/public' \
  --include '^ios/App/App/capacitor.config.json' \
  --include '^ios/App/App/config.xml'
