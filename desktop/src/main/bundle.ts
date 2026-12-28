// Which UI bundle the app serves (spec section 24.1, "Updates"; work 186). The
// built-in copy inside the app is the fallback. A copy fetched from the edge
// is code with the page's reach, so it is used only if, whenever it is taken,
// its manifest's signature verifies against the key compiled into the app,
// every file matches the manifest's hash, and its version is not lower than
// the last one that worked. It is on trial until its page has said it is up.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'

/** `shell`: the lowest shell API (SHELL_API in shared/bridge.ts) the bundle works with. */
export type Manifest = { version: number; shell: number; files: Record<string, string> }

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** `sig` is manifest.sig as the deploy writes it: the signature in base64 (opencomputer-deploy's sign-desktop-ui.sh). */
export function parseManifest(bytes: Buffer, sig: Buffer, keyPem: string): Manifest | null {
  if (!keyPem) return null
  try {
    if (!verify(null, bytes, createPublicKey(keyPem), Buffer.from(sig.toString('latin1'), 'base64'))) return null
    const m = JSON.parse(bytes.toString('utf8')) as Manifest
    if (!Number.isSafeInteger(m.version) || m.version < 0 || !Number.isSafeInteger(m.shell) || typeof m.files !== 'object' || !m.files['index.html']) return null
    for (const [path, hash] of Object.entries(m.files)) {
      const n = normalize(path).replaceAll('\\', '/')
      if (n !== path || path.startsWith('/') || path.split('/').includes('..') || !/^[0-9a-f]{64}$/.test(hash)) return null
    }
    return m
  } catch {
    return null
  }
}

/** The verified manifest of the bundle in `dir`, or null if anything about it does not hold. */
export function verifyBundle(dir: string, keyPem: string, minVersion: number): Manifest | null {
  try {
    const m = parseManifest(readFileSync(join(dir, 'manifest.json')), readFileSync(join(dir, 'manifest.sig')), keyPem)
    if (!m || m.version < minVersion) return null
    for (const [path, hash] of Object.entries(m.files)) {
      if (sha256(readFileSync(join(dir, path))) !== hash) return null
    }
    return m
  } catch {
    return null
  }
}

/**
 * What is kept in `state.json` under the bundles' root. `current` is the
 * fetched bundle that worked, `next` one that has yet to; `tries` counts the
 * times the page of `next` was loaded, `last` is the highest version that
 * worked and `bad` the highest that did not.
 */
export type State = { last: number; bad: number; current: string | null; next: string | null; tries: number }

/** Page loads without a word from it before a bundle is given up. */
export const MAX_TRIES = 3

export function readState(root: string): State {
  const none: State = { last: 0, bad: 0, current: null, next: null, tries: 0 }
  try {
    return { ...none, ...(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as Partial<State>) }
  } catch {
    return none
  }
}

function writeState(root: string, state: State): void {
  const file = join(root, 'state.json')
  writeFileSync(`${file}.tmp`, JSON.stringify(state))
  renameSync(`${file}.tmp`, file)
}

/** Remove every bundle the state does not name, and what an interrupted fetch left. */
function sweep(root: string, state: State): void {
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== state.current && e.name !== state.next) rmSync(join(root, e.name), { recursive: true, force: true })
  }
}

export type Chosen = { dir: string; version: number; trial: boolean }

/** The bundle to serve from now on: the one waiting, else the last that worked, else the built-in. */
export function chooseBundle(o: { root: string; builtin: string; builtinVersion: number; keyPem: string; shell: number }): Chosen {
  const state = readState(o.root)
  const floor = Math.max(state.last, o.builtinVersion)
  const usable = (name: string) => {
    const m = verifyBundle(join(o.root, name), o.keyPem, floor)
    return m && m.shell <= o.shell ? m : null
  }
  if (state.next) {
    const m = usable(state.next)
    if (m && state.tries < MAX_TRIES) return { dir: join(o.root, state.next), version: m.version, trial: true }
    if (m) condemn(o.root, m.version)
    // Damaged, or older than the app's own by now: not kept, so that it can be fetched again.
    else writeState(o.root, { ...state, next: null, tries: 0 })
  }
  if (state.current) {
    const m = usable(state.current)
    if (m) return { dir: join(o.root, state.current), version: m.version, trial: false }
  }
  return { dir: o.builtin, version: o.builtinVersion, trial: false }
}

/** The page of the bundle on trial is being loaded. Counted first, for a person who quits a blank window. */
export function tried(root: string): void {
  const state = readState(root)
  writeState(root, { ...state, tries: state.tries + 1 })
}

/** The bundle on trial works: it is the current one, and nothing older may replace it. */
export function settle(root: string, version: number): void {
  const state = readState(root)
  const now = { ...state, last: Math.max(state.last, version), current: state.next, next: null, tries: 0 }
  writeState(root, now)
  sweep(root, now)
}

/** The bundle on trial does not work: never take it again. */
export function condemn(root: string, version: number): void {
  const state = readState(root)
  const now = { ...state, bad: Math.max(state.bad, version), next: null, tries: 0 }
  writeState(root, now)
  sweep(root, now)
}

/** The built-in bundle's version: its manifest's, unverified (the app's own signature covers it), or 0. */
export function builtinVersion(builtin: string): number {
  try {
    const v = (JSON.parse(readFileSync(join(builtin, 'manifest.json'), 'utf8')) as Manifest).version
    return Number.isSafeInteger(v) ? v : 0
  } catch {
    return 0
  }
}

/** The files of the bundle in `dir` by hash, as its manifest has them: a hint, since what is read is hashed again. */
function held(dir: string): [string, string][] {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest
    return Object.entries(m.files).map(([path, hash]) => [hash, join(dir, path)])
  } catch {
    return []
  }
}

const PARALLEL = 8
/** For one file. A connection that hangs must not hold up every later look. */
const FETCH_MS = 60_000

export type Fetched = { kind: 'none' } | { kind: 'fetched'; version: number } | { kind: 'shell-too-old'; needs: number }

/**
 * Fetch a newer bundle from the edge into `root` as `next`. Files the app
 * already holds in one of `have` are copied. Nothing is named in the state
 * unless the whole of it verified.
 */
export async function fetchBundle(o: { root: string; base: string; keyPem: string; newerThan: number; shell: number; have: string[]; fetch: typeof fetch }): Promise<Fetched> {
  if (!o.keyPem) return { kind: 'none' }
  const get = async (path: string) => {
    const res = await o.fetch(`${o.base}/${path}`, { redirect: 'error', cache: 'no-cache', signal: AbortSignal.timeout(FETCH_MS) })
    if (!res.ok) throw new Error(`${path}: ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  const bytes = await get('manifest.json')
  const sig = await get('manifest.sig')
  const m = parseManifest(bytes, sig, o.keyPem)
  if (!m || m.version <= o.newerThan) return { kind: 'none' }
  if (m.shell > o.shell) return { kind: 'shell-too-old', needs: m.shell }

  const name = `v${m.version}`
  const tmp = join(o.root, `${name}.tmp`)
  rmSync(tmp, { recursive: true, force: true })
  const local = new Map(o.have.flatMap(held))
  const file = async (hash: string) => {
    const at = local.get(hash)
    const mine = at ? await readFile(at).catch(() => null) : null
    if (mine && sha256(mine) === hash) return mine
    const data = await get(`files/${hash}.txt`)
    if (sha256(data) !== hash) throw new Error(`${hash}: hash mismatch`)
    return data
  }
  const left = Object.entries(m.files)
  let failed = false
  const done = await Promise.allSettled(
    Array.from({ length: PARALLEL }, async () => {
      for (let e = left.pop(); e && !failed; e = left.pop()) {
        const to = join(tmp, e[0])
        try {
          const data = await file(e[1])
          await mkdir(dirname(to), { recursive: true })
          await writeFile(to, data)
        } catch (err) {
          failed = true
          throw err
        }
      }
    }),
  )
  // Told only once every worker has stopped writing.
  for (const r of done) if (r.status === 'rejected') throw r.reason
  mkdirSync(tmp, { recursive: true })
  writeFileSync(join(tmp, 'manifest.json'), bytes)
  writeFileSync(join(tmp, 'manifest.sig'), sig)
  const dir = join(o.root, name)
  rmSync(dir, { recursive: true, force: true })
  renameSync(tmp, dir)
  const now = { ...readState(o.root), next: name, tries: 0 }
  writeState(o.root, now)
  sweep(o.root, now)
  return { kind: 'fetched', version: m.version }
}
