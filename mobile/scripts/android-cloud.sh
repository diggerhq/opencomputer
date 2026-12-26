#!/bin/sh
# Builds the debug APK in the thread's cloud Gradle sandbox (the `device` tool), which has no
# node_modules or synced web files of its own: git ignores both, so they are named here.
set -e
cd "$(dirname "$0")/.."
npx cap sync android
lim gradle use java@temurin-21 --no-create
lim gradle build --no-create --project-path android --task assembleDebug \
  --include '^node_modules' \
  --ignore '^node_modules/(?!(@capacitor|@aparajita))' \
  --ignore '^node_modules/@capacitor/(cli|ios)' \
  --include '^android/app/src/main/assets' \
  --include '^android/app/src/main/res/xml/config.xml' \
  --include '^android/capacitor-cordova-android-plugins'
