# desktop-blood

An experimental native OpenComputer client written in [Blood](https://blood-lang.org/) 0.0.22.
It is not a port of `desktop/`: Blood has no webview, so this draws its own UI with Blood's
`ui` package and talks to the edge directly.

It covers the core flows:

- browser sign-in (PKCE over a loopback redirect), with the refresh token saved in `session.json`
- the thread list, from `/feed`, kept current over the `/live` socket
- opening a thread (`/sessions/{id}/events`) and following its events and streamed deltas
- sending a message, and starting a new thread
- signing out, which revokes the device

> **Never point this at production with a real account.** Blood is pre-alpha, and its TLS and
> crypto are unaudited. Use `test/fake-edge.mjs` or a dev edge.

## Layout

| File | What |
|---|---|
| `wire.blood` | Edge contract: PKCE, ids, and the JSON for feed, events and socket frames |
| `model.blood` | App state, messages and the pure update functions |
| `net.blood` | HTTP worker: auth, token refresh, feed paging, writes |
| `live.blood` | `/live` socket worker: subscriptions, backoff, frames |
| `view.blood` | The UI |
| `main.blood` | Config from env, wiring, window loop |
| `test/fake-edge.mjs` | A dependency-free fake edge (HTTP and WebSocket) with a fake streaming agent |

## Build

Needs Blood 0.0.22 and, on Linux, wgpu-native plus the usual windowing dev packages
(wayland, xcb, xkbcommon, freetype, harfbuzz, fontconfig).

Blood will not read headers outside the package root and passes clang flags that break
`pkg/ui`'s inline asm on Linux. The workaround: install wgpu-native's headers into `/usr/local/include/webgpu`
and its library into `/usr/local/lib`, then use a compiler wrapper:

```sh
cat > ~/.local/bin/wgpu-cc <<'EOF'
#!/bin/bash
# Blood passes -fno-gnu-inline-asm to external packages, but pkg/ui's
# UI_LINUX_DEP_LIB uses inline asm for ELF deplibs. Drop those flags.
args=()
for a in "$@"; do case "$a" in -fno-gnu-inline-asm|-fno-asm-blocks) ;; *) args+=("$a");; esac; done
exec clang -DUI_LINUX_HAS_WGPU=1 "${args[@]}"
EOF
chmod +x ~/.local/bin/wgpu-cc

export BLOOD_CC=~/.local/bin/wgpu-cc
blood check
blood test            # wire_tests.blood
blood build -o ocdesk
```

## Run against the fake edge

```sh
node test/fake-edge.mjs 8787 &
OC_EDGE=http://127.0.0.1:8787 OCDESK_STATE_DIR=/tmp/ocdesk ./ocdesk
```

Click Sign in: the app opens the authorize URL with `xdg-open` and prints it to stderr. The
fake edge approves right away. Set `OC_API_KEY=osb_test` to skip sign-in.

| Variable | Default |
|---|---|
| `OC_EDGE` | `https://app.opencomputer.dev` |
| `OC_API_KEY` | unset: browser sign-in |
| `OCDESK_STATE_DIR` | `$XDG_CONFIG_HOME/ocdesk`, else `~/.config/ocdesk` |

## Known gaps

- `ui` has no call to set a scroll offset, so the transcript is kept at its end by sending
  the scene a long synthetic wheel scroll (`follow_end` in `main.blood`).
- Messages are plain text. There is no markdown, and no tool calls, attachments or approvals.
- Only verified on Linux (X11 under Xvfb, wgpu on lavapipe).
