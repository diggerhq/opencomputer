# The phone app

A Capacitor shell for iOS and Android around the work surface. It runs the desktop bundle (`web/dist-desktop`); what differs on a phone is in `web/src/surface/host-mobile.ts`. Capacitor's CLI needs Node 24.

```sh
(cd web && npm ci && npm run build:desktop)   # VITE_OC_DEMO=1 shows recorded data, without an account
cd mobile && npm ci && npm run sync           # then open ios/ in Xcode or android/ in Android Studio
```

`scripts/ios-cloud.sh` and `scripts/android-cloud.sh` build in a thread's cloud sandbox (the `device` tool), after `npm run bundle`.
`scripts/icon.mjs` draws the icons.

## TestFlight

`.github/workflows/mobile.yml` archives the iPhone app on every pull request that touches `mobile/`. On `main` (a push to `mobile/`, or a manual run to ship a change made only in `web/`) it also signs the archive and uploads it to TestFlight.

The test app is `dev.opencomputer.app.beta`, on the Apple account that signs the Mac app. `dev.opencomputer.app` stays free for the App Store; it is only the sign-in return scheme here.

The upload needs, in the GitHub environment `mobile-release` (limited to `main`), an App Store Connect team key with the Admin role, which signing without a stored certificate requires:

| Secret | |
|---|---|
| `ASC_API_KEY_P8` | the contents of the `.p8` file |
| `ASC_API_KEY_ID` | the key's id |
| `ASC_API_ISSUER_ID` | the issuer id, above the list of keys |

`APPLE_TEAM_ID` is the repository secret the Mac app uses. Without the key the upload is skipped with a warning.
