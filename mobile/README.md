# The phone app

A Capacitor shell for iOS and Android around the work surface. It runs the desktop bundle (`web/dist-desktop`); what differs on a phone is in `web/src/surface/host-mobile.ts`. Capacitor's CLI needs Node 24.

```sh
(cd web && npm ci && npm run build:desktop)   # VITE_OC_DEMO=1 shows recorded data, without an account
cd mobile && npm ci && npm run sync           # then open ios/ in Xcode or android/ in Android Studio
```

`scripts/ios-cloud.sh` and `scripts/android-cloud.sh` build in a thread's cloud sandbox (the `device` tool), after `npm run bundle`.
`scripts/icon.mjs` draws the icons.

## The UI updates itself

An installed app follows `main` without a new install, as the Mac app does and from the same bundle: every api-edge deploy publishes it once, signed, at `<edge>/desktop/ui/` ([desktop/README.md](../desktop/README.md), "The UI"). The app looks at launch, every 15 minutes while it runs and when it comes back to the front, fetches the files it lacks, and changes to the new UI at the next launch or once it has been out of sight for 5 minutes. "UI of …" in the drawer says which one is showing.

- The rules are native, in `UiBundle` and `UiUpdates` (Java for Android, `ios/UiBundles` in Swift for iOS, with the same tests). A page cannot change them, so a broken page still gets its fix.
- The key is compiled in from `desktop/ui-bundle-key.pub`. A bundle whose signature or files do not match, or that is older, is never served. The web view only ever loads files on the phone.
- A new page has 30 seconds in front to say `ready`. If it does not, or the app is closed on it 3 times, the app goes back to the one before and does not try it again. The built-in copy always stays.
- The phone has its own number, `UiUpdates.shell` in `capacitor.config.ts`, and the manifest says as `phone` which one the UI needs (`web/desktop-shell.json`). The Mac's number counts its bridge, which a phone does not have; with one number, a change to either app would cut off the other.
- A new plugin, or a change to `UiUpdates` that pages see, raises `shell`. Raise `phone` only when the UI cannot do without it, once the app that has it is out: older apps then keep the UI they have and say that they are out of date.

To try it without the edge, build with `VITE_OC_EDGE_URL` and `OC_UI_KEY_FILE` (a test key's public half), and serve a bundle signed with that key.

```sh
npm run sync && (cd android && ./gradlew :app:testDebugUnitTest)
(cd ios/UiBundles && swift test)              # on a Mac
```

## TestFlight

`.github/workflows/mobile.yml` archives the iPhone app on every pull request that touches `mobile/`. On `main` (a push to `mobile/`, or a manual run) it also signs the archive and uploads it to TestFlight.

The test app is `dev.opencomputer.app.beta`, on the Apple account that signs the Mac app. `dev.opencomputer.app` stays free for the App Store; it is only the sign-in return scheme here.

The upload needs, in the GitHub environment `mobile-release` (limited to `main`), an App Store Connect team key with the Admin role, which signing without a stored certificate requires:

| Secret | |
|---|---|
| `ASC_API_KEY_P8` | the contents of the `.p8` file |
| `ASC_API_KEY_ID` | the key's id |
| `ASC_API_ISSUER_ID` | the issuer id, above the list of keys |

`APPLE_TEAM_ID` is the repository secret the Mac app uses. Without the key the upload is skipped with a warning.
