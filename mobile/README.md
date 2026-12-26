# The phone app

A Capacitor shell for iOS and Android around the work surface. It runs the desktop bundle (`web/dist-desktop`); what differs on a phone is in `web/src/surface/host-mobile.ts`.

```sh
(cd web && npm ci && npm run build:desktop)   # VITE_OC_DEMO=1 shows recorded data, without an account
cd mobile && npm ci && npm run sync           # then open ios/ in Xcode or android/ in Android Studio
```

`scripts/ios-cloud.sh` and `scripts/android-cloud.sh` build in a thread's cloud sandbox (the `device` tool), after `npm run bundle`.
`scripts/icon.mjs` draws the icons.
