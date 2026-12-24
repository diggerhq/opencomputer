# OpenComputer desktop

The desktop app for macOS, Windows and Linux: an Electron shell around the work surface (`web/src/surface`). The
design is section 24 of the tracks-and-threads spec (in the knowledge
repository, `product/tracks-and-threads/spec.md`); the bridge is section 42.3.

The shell owns what a page must not: the token, the one socket, the windows
and the notifications. The UI is the surface's desktop bundle (`web/`'s second
Vite entry), served on `oc://app/`. Until that bundle is built, the app serves
a placeholder page that exercises every message of the bridge.

## Layout

| Path | What |
|---|---|
| `src/shared/bridge.ts` | Every message between a page and the main process |
| `src/preload.ts` | Exposes `window.oc`, and nothing else |
| `src/host/` | The desktop `Host` (spec section 25), for the surface's desktop entry: `createDesktopHost()` |
| `src/main/index.ts` | Windows, the fence, notifications, the hotkey, the bridge's other end |
| `src/main/auth.ts` | Sign-in (authorization code with PKCE, loopback redirect) and the token |
| `src/main/scheme.ts` | `oc://app/`: the UI's files, and `/api/*` proxied to the edge with the token |
| `src/main/socket.ts`, `router.ts` | The one socket and its fan-out to windows |
| `src/main/bundle.ts` | UI bundles on disk: which one to serve (built-in, or a fetched one whose signature verifies), and fetching the edge's |
| `src/main/ui-updates.ts` | When to look for a newer UI, when to change to it, and when to go back |
| `src/main/updates.ts`, `releases.ts` | The app's own updates: when to check, when to restart by itself, and how many releases it has missed |
| `scripts/ui-bundle.mjs` | Lays out the surface's build as a UI bundle, for the app and for the edge |
| `src/placeholder/` | The stand-in page |
| `test/fake-edge.ts` | The edge's sign-in routes, one API route and the socket, for tests |
| `build/icon.svg`, `icon-small.svg` | The app icon's masters; `node scripts/icon.mjs` renders `icon.png`, `.icns` and `.ico`, which electron-builder picks up |

## Run

```sh
npm install
OC_EDGE_URL=https://<an edge> npm start      # unpackaged; the edge can be chosen at run time
npm run typecheck && npm test                # unit tests
xvfb-run -a npm run test:e2e                 # the app end to end against the fake edge (no xvfb-run on a Mac)
```

A packaged app reads no environment: its edge is compiled in at build
(`OC_EDGE_URL=… npm run dist`), since whoever could set it would receive the
token.

## The surface's bundle

`build.mjs` copies the surface's desktop build into `ui/` when it finds one
(`OC_UI_DIR` or `../web/dist-desktop`, the output of `npm run build:desktop` in `web`), and the app
serves that in place of the placeholder. What the bundle can rely on:

- It is one document at `oc://app/`. What is open is not in the URL: the
  surface mirrors it with `location` (`/t/<thread>`, `/new`; a `/k/<track>` from
  an older build opens the thread that track became),
  and the shell answers with an `open` message after the page's first
  `hello`: a waiting deep link or notification, or else the mirrored place.
- The hotkey (Option-Space on a Mac, Ctrl+Alt+Space elsewhere) and File > New Thread send `open` with
  `{ new: true }`.
- Scripts and styles must be files (the content security policy allows no
  inline script, no foreign origin and no frames).
- API calls are `/api/<route>` paths (`/api/feed`, `/api/sessions/…`); the
  main process sends them to the edge's public routes with the token.
- A channel is the main process's socket: on `open`, send `hello` and the
  `sub` frames as section 38.3 says.

`test/e2e/surface.test.ts` runs the bundle in the shell against the SDK's fake
server. `OC_UI=placeholder` (unpackaged only) serves the placeholder page,
which the shell's own tests drive.

## Windows and Linux

`npm run dist:win` makes an NSIS installer (x64, per-user, no prompts);
`npm run dist:linux` an AppImage and a .deb (x64). CI builds both. Building
the Windows installer on Linux needs `wine`.

- Windows builds are unsigned: SmartScreen warns on first run. To sign, set
  `CSC_LINK` (or `WIN_CSC_LINK`) and `CSC_KEY_PASSWORD`; the Windows job in
  the workflow has the lines commented out.
- Deep links: the installer registers `opencomputer://`; on Linux the
  .desktop entry carries `x-scheme-handler/opencomputer` (an AppImage gets it
  once integrated, e.g. by AppImageLauncher).
- On Linux without a keyring (no Secret Service, no KWallet) the app keeps no
  credential, and asks to sign in at each launch.
- Closing the window quits the app on Windows and Linux (there is no tray yet),
  so notifications stop with it.
- Updates: the NSIS install and the AppImage update themselves; a .deb shows a
  card with the download.

## Signing and notarisation

CI (`.github/workflows/desktop.yml`) builds on a Mac runner. With no
certificate the build is **ad-hoc signed**: it runs after
`xattr -dr com.apple.quarantine /Applications/OpenComputer.app`, and it cannot
auto-update. For a build anyone can open, add these repository secrets:

| Secret | What |
|---|---|
| `MAC_CERTIFICATE_P12_BASE64`, `MAC_CERTIFICATE_PASSWORD` | A "Developer ID Application" certificate with its private key, exported as `.p12`, base64 |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Apple Account email, app-specific password, and Apple Developer Team ID for `notarytool` |

Both need a paid Apple Developer Program membership for the organization;
the Account Holder creates the certificate.

With the certificate, every Mac build is signed with the Developer ID, but
only a `desktop-v*` tag (plain `v*` tags are the CLI's) or a manual run of the workflow (its `notarize` input,
default on) notarises it: notarisation adds minutes, and only those builds
are meant to ship.

## Updates

- **The app**: `electron-updater` against the feed on the edge,
  `<edge>/desktop/updates/` (`UPDATE_URL`, compiled in; `OC_UPDATE_URL` at
  build overrides it). The channel is the version's: `0.2.0-beta.1` reads
  `beta*.yml`, `0.2.0` reads `latest*.yml`, and a stable release writes both,
  so a beta install moves on to the next stable release. Nobody has to act on
  it. The app checks at launch and every hour, downloads in the background, and
  restarts into the new version by itself once it is away: its window closed,
  hidden or minimised, or 5 minutes in the background, or in front of a
  computer nobody has touched for 15. Not during an upload or a sign-in, nor on
  a computer that keeps no credential (it would sign the person out), and once
  per version, so an install that fails does not restart it again and again.
  The window comes back as it was. Quitting installs it too.
  - Until then the page shows a card, "Update ready", with how many releases
    the app has missed (counted from `releases.json`) and "Restart to update".
  - "Check for Updates…" (the app menu on a Mac, Help elsewhere) answers every
    outcome in a message box.
  - The Mac zip, the NSIS install and the AppImage update. A .deb cannot: its
    card offers the download. An unpackaged run does not update, and says so.
- **The UI**: follows `main` by itself, with no app release (work 186). Every
  api-edge deploy publishes the surface's build at `<edge>/desktop/ui/`: a
  manifest (version, shell API needed, a SHA-256 per file), its Ed25519
  signature in base64, and the files by hash. The app looks at launch, every 15 minutes and
  on focus, fetches the files it lacks, and changes to the new one at the
  next launch, on View > Reload, or once the window is hidden, minimised or
  is away as above (never during an upload).
  - It uses a bundle only if the signature verifies against the key compiled
    in (`ui-bundle-key.pub`) and every file matches. With no key it never
    fetches one. The private half is in the deploy's secrets, not here.
  - A page says `ready` once it has drawn. One that breaks before that is
    dropped for the one before, and not tried again.
  - Going back is a revert on `main`: apps only take a newer version, so
    rolling the Worker back does not change them.

### Changing the bridge

Installed shells are older than the UI they show, for as long as people keep
them. So the UI must work on every shell its number admits:

- Only add to the bridge: never change or remove a message a shipped shell or
  page uses.
- When the shell gains something, raise `SHELL_API` in `src/shared/bridge.ts`.
  In the surface, feature-detect with `oc.host.api` and keep a fallback.
- If the surface cannot work without it, raise `needs` in
  `web/desktop-shell.json`. Older shells then keep their last UI until the app
  updates, so this is the last resort.

## Releases

A `desktop-v<version>` tag (never `v*`, which the CLI's releases use) builds
every platform at that version, and `scripts/publish-release.mjs` uploads
the output to the edge's R2 bucket under `updates/`: installers, zips and
blockmaps first, then the feed files, then `releases.json` (every version
published, read back from the feed and added to) and, for a stable release,
`downloads.json`. A tag with a prerelease (`desktop-v0.2.0-beta.1`) goes to
the beta channel only. The api-edge Worker serves it
(`cloudflare-workers/api-edge/src/desktop_releases.ts`):

| URL | What |
|---|---|
| `/desktop/updates/<file>` | The feed and its files; `*.yml` revalidated on every request, installers cached for a year; single byte ranges for differential downloads |
| `/desktop/download/mac`, `windows`, `linux-appimage`, `linux-deb` | 302 to the latest stable installer (the Mac's is universal) |
