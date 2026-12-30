# The phone app

A Capacitor shell for iOS and Android around the work surface. It runs the desktop bundle (`web/dist-desktop`); what differs on a phone is in `web/src/surface/host-mobile.ts`. Capacitor's CLI needs Node 24.

```sh
(cd web && npm ci && npm run build:desktop)   # VITE_OC_DEMO=1 shows recorded data, without an account
cd mobile && npm ci && npm run sync           # then open ios/ in Xcode or android/ in Android Studio
```

`scripts/ios-cloud.sh` and `scripts/android-cloud.sh` build in a thread's cloud sandbox (the `device` tool), after `npm run bundle`.
`scripts/icon.mjs` draws the icons.

## TestFlight

`.github/workflows/mobile.yml` archives the iPhone app, unsigned, on every pull request that touches `mobile/` and on `main`. Signing and the upload to TestFlight run in the private deploy repository (`Deploy mobile`), which fetches the App Store Connect key from its secret store; this repository holds no Apple key.

The test app is `dev.opencomputer.app.beta`, on the Apple account that signs the Mac app. `dev.opencomputer.app` stays free for the App Store; it is only the sign-in return scheme here.
