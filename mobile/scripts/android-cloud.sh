#!/bin/sh
# Builds the debug APK in the thread's cloud Gradle sandbox (the `device` tool), which has no
# node_modules or synced web files of its own: git ignores both, so they are named here.
set -e
cd "$(dirname "$0")/.."
npx cap sync android
set -- --no-create \
  --include '^node_modules' \
  --ignore '^node_modules/(?!(@capacitor|@aparajita))' \
  --ignore '^node_modules/@capacitor/(cli|ios)' \
  --include '^android/app/src/main/assets' \
  --include '^android/app/src/main/res/xml/config.xml' \
  --include '^android/capacitor-cordova-android-plugins'
# A new sandbox takes its Java version only once it has the project.
lim gradle sync . "$@"
lim gradle use java@temurin-21 --no-create
lim gradle build "$@" --project-path android --task assembleDebug
