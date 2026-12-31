import { SecureStorage } from '@aparajita/capacitor-secure-storage'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { Keyboard, KeyboardStyle } from '@capacitor/keyboard'
import type { Principal } from '@opencomputer/sdk/computer'
import type { Host, OrgChoice } from './host'
import { socketChannel, urlLink, urlLocation, xhrUpload } from './host-web'
import { VOICE_FLAG } from './voice/live'

// The phone app's host (work 195): a Capacitor shell around the desktop bundle.
// The page itself signs in, in the system browser (authorization code with PKCE,
// back on the app's own scheme), keeps the refresh token in the Keychain or the
// Keystore, and calls the edge with the access token. The shell's native HTTP
// (CapacitorHttp, on in capacitor.config) carries `fetch` and XHR, so the edge
// needs no CORS for the app's origin; Live is the page's own WebSocket with the
// token as a subprotocol, as the Mac app's main process sends it.

// Compiled in, as the Mac app's: whoever could change it would receive the token.
export const EDGE = (import.meta.env.VITE_OC_EDGE_URL as string | undefined)?.replace(/\/+$/, '') || 'https://app.opencomputer.dev'
const PREFIX = '/api/managed-agents/computer'
export const REDIRECT = 'dev.opencomputer.app:/callback'
const KEY = 'oc.signin'
// Renewed this long before it expires.
const EARLY_MS = 60_000

type Stored = { refreshToken: string; deviceId: string }
type Reply = { access_token: string; expires_in: number; refresh_token: string; device_id: string }

const ios = () => Capacitor.getPlatform() === 'ios'

// Calls and dictation (design 035) are on in the phone app, which has no `?voice=1` to set them.
try {
  localStorage.setItem(VOICE_FLAG, '1')
} catch {
  /* no storage */
}

const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))

/** What the shell needs of the page whoever is signed in: Android's back, and bars that can be read on the theme. */
export function fitShell() {
  // A listener takes over from Capacitor's own, which does nothing on the first screen.
  void App.addListener('backButton', ({ canGoBack }) => (canGoBack ? history.back() : void App.minimizeApp()))
  const html = document.documentElement
  const bars = () => {
    const dark = html.classList.contains('dark')
    void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {})
    if (ios()) void Keyboard.setStyle({ style: dark ? KeyboardStyle.Dark : KeyboardStyle.Light }).catch(() => {})
  }
  // A web page's form arrows over the keyboard.
  if (ios()) void Keyboard.setAccessoryBarVisible({ isVisible: false }).catch(() => {})
  bars()
  new MutationObserver(bars).observe(html, { attributes: true, attributeFilter: ['class'] })
}

async function load(): Promise<Stored | null> {
  try {
    const v = await SecureStorage.getItem(KEY)
    return v ? (JSON.parse(v) as Stored) : null
  } catch {
    return null
  }
}
const save = (s: Stored | null) => (s ? SecureStorage.setItem(KEY, JSON.stringify(s)) : SecureStorage.removeItem(KEY))

const post = (fields: Record<string, string>) =>
  fetch(`${EDGE}/auth/app/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })

let stored: Stored | null = null
let access: { token: string; expiresAt: number } | null = null
let refreshing: Promise<string | null> | null = null
// Where a tapped push goes.
export let opened: Parameters<Host['onOpen']>[0] = () => {}

function take(r: Reply) {
  stored = { refreshToken: r.refresh_token, deviceId: r.device_id }
  access = { token: r.access_token, expiresAt: Date.now() + r.expires_in * 1000 }
  return save(stored)
}

async function refresh(): Promise<string | null> {
  if (!stored) return null
  let res: Response
  try {
    res = await post({ grant_type: 'refresh_token', refresh_token: stored.refreshToken })
  } catch {
    return null // offline: still signed in
  }
  // Revoked, or no longer a member.
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    await signedOut()
    return null
  }
  if (!res.ok) return null
  try {
    await take((await res.json()) as Reply)
  } catch {
    return null // cut off: the edge takes the same refresh token again
  }
  return access!.token
}

async function token(): Promise<string | null> {
  if (!stored) return null
  if (access && access.expiresAt - EARLY_MS > Date.now()) return access.token
  return (refreshing ??= refresh().finally(() => (refreshing = null)))
}

async function signedOut() {
  stored = null
  access = null
  await save(null).catch(() => {})
  location.replace('/')
}

const deviceName = () => (ios() ? 'iPhone' : 'Android phone')

/**
 * Sign-in in the system browser. Resolves once the code is exchanged; rejects
 * when the person closes the browser or the edge refuses. Another app that took
 * the redirect would hold a code it cannot exchange: the verifier stays here.
 */
export async function signIn(): Promise<void> {
  const verifier = random()
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  const state = random(16)
  const url = new URL(`${EDGE}/auth/app/authorize`)
  url.search = new URLSearchParams({
    response_type: 'code',
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    device_name: deviceName(),
    // The in-app browser keeps its cookies past sign-out: without this, the person signed out comes straight back.
    prompt: 'login',
  }).toString()
  const back = await new Promise<URLSearchParams>((resolve, reject) => {
    const handles = [
      App.addListener('appUrlOpen', ({ url }) => {
        if (!url.startsWith(`${REDIRECT}?`)) return
        const q = new URLSearchParams(url.slice(REDIRECT.length + 1))
        if (q.get('state') !== state) return
        done()
        resolve(q)
      }),
      // Closed by hand. On iOS this also fires as the shell closes it below, after the code arrived.
      Browser.addListener('browserFinished', () => {
        setTimeout(() => {
          done()
          reject(new Error('closed'))
        }, 1500)
      }),
    ]
    const done = () => handles.forEach((h) => void h.then((l) => l.remove()))
    void Browser.open({ url: url.toString(), presentationStyle: 'popover' })
  })
  void Browser.close().catch(() => {})
  const code = back.get('code')
  if (!code) throw new Error(back.get('error_description') ?? back.get('error') ?? 'refused')
  const res = await post({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT })
  if (!res.ok) throw new Error(`token ${res.status}`)
  await take((await res.json()) as Reply)
}

/** The member's orgs, from the edge; null when signed out or unreachable. */
async function orgs(): Promise<OrgChoice[] | null> {
  const t = await token()
  if (!t) return null
  try {
    const res = await fetch(`${EDGE}/auth/app/orgs`, { headers: { authorization: `Bearer ${t}` } })
    if (!res.ok) return null
    return ((await res.json()) as { orgs: OrgChoice[] }).orgs
  } catch {
    return null
  }
}

/**
 * Moves this device to another of the member's orgs: new tokens for the same
 * device, then the page again as the new principal. Runs in the refresh's
 * slot, so the two never spend the same refresh token.
 */
async function switchOrg(org: string, current: string): Promise<void> {
  if (org === current) return
  await refreshing?.catch(() => null)
  let failure: Error | null = null
  const run = (async (): Promise<string | null> => {
    if (!stored) return null
    let res: Response
    try {
      res = await post({ grant_type: 'org_switch', refresh_token: stored.refreshToken, org_id: org })
    } catch {
      failure = new Error('Could not reach OpenComputer')
      return null
    }
    if (res.status === 403) failure = new Error('You are not a member of that organization')
    else if (!res.ok) failure = new Error(`Could not switch organization (${res.status})`)
    if (failure) return null
    try {
      await take((await res.json()) as Reply)
    } catch {
      // The edge has moved the device; the next refresh brings its tokens.
      access = null
      return null
    }
    return access!.token
  })()
  refreshing = run.finally(() => (refreshing = null))
  await refreshing
  // Set inside the closure, which narrowing does not see.
  const failed = failure as Error | null
  if (failed) throw failed
  location.replace('/')
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  const t = await token()
  if (!t) return new Response(JSON.stringify({ error: { code: 'offline' } }), { status: stored ? 503 : 401 })
  const headers = new Headers(init?.headers)
  headers.set('authorization', `Bearer ${t}`)
  const res = await fetch(`${EDGE}${PREFIX}${path}`, { ...init, headers })
  if (res.status === 401 && access?.token === t) access = null
  return res
}

/** The host when signed in; null when there is nobody to be. */
export async function mobileHost(): Promise<Host | null> {
  stored = await load()
  if (!stored) return null
  const feed = await call('/feed?kinds=pref&things=1')
  if (feed.status === 401) {
    if (!stored) return null
    // A token that verifies yet is refused: sign in again.
    await signedOut()
    return null
  }
  if (!feed.ok) throw new Error(`feed ${feed.status}`)
  const { org, subject } = (await feed.json()) as Principal
  return {
    platform: 'mobile',
    principal: { org, subject },
    account: {
      orgs,
      switchOrg: (to) => switchOrg(to, org),
      // The web app's pages take `?org=` to open on the app's org.
      web: (path) => `${EDGE}${path}?org=${encodeURIComponent(org)}`,
    },
    billing: `${EDGE}/billing`,
    connections: `${EDGE}/managed-agents/connections`,
    api: {
      fetch: call,
      uploadTo: (url, req) => xhrUpload(url, req, { credentials: false }),
    },
    connect() {
      // The token is asked for each time a channel is made: the surface makes a new one to reconnect.
      let inner: ReturnType<typeof socketChannel> | null = null
      let frame: Parameters<ReturnType<typeof socketChannel>['onFrame']>[0] = () => {}
      let state: Parameters<ReturnType<typeof socketChannel>['onState']>[0] = () => {}
      const queue: Parameters<ReturnType<typeof socketChannel>['send']>[0][] = []
      let closed = false
      void token().then((t) => {
        if (closed) return
        if (!t) return state('closed')
        const ws = `${EDGE.replace(/^http/, 'ws')}${PREFIX}/live`
        inner = socketChannel(ws, ['oc.live.v1', `oc.bearer.${t}`])
        inner.onFrame((f) => frame(f))
        inner.onState((s) => state(s))
        for (const f of queue.splice(0)) inner.send(f)
      })
      return {
        send: (f) => (inner ? inner.send(f) : void queue.push(f)),
        onFrame(cb) {
          frame = cb
        },
        onState(cb) {
          state = cb
        },
        close() {
          closed = true
          inner?.close()
          state('closed')
        },
      }
    },
    // Pushes come from the edge, not the page.
    notify() {},
    badge() {},
    openExternal: (url) => void Browser.open({ url }),
    signOut: () => {
      const id = stored?.deviceId
      void (async () => {
        const t = await token().catch(() => null)
        if (id && t)
          await fetch(`${EDGE}/auth/app/devices/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${t}` },
          }).catch(() => {})
        await signedOut()
      })()
    },
    onOpen(cb) {
      opened = cb
    },
    tick: () => void Haptics.impact({ style: ImpactStyle.Light }).catch(() => {}),
    // On iOS the web view's own (mobile/ios CapacitorView.swift); Android's back is a button to the page.
    backSwipe: ios(),
    link: (l) => urlLink('')(l).replace(location.origin, `${EDGE}/computer/work`),
    location: urlLocation(''),
  }
}
