// Lays out the surface's desktop build (web/dist-desktop) as a UI bundle (spec
// section 24.1, "Updates"; work 186), for the Mac app, the phone app and the edge.
//
//   node scripts/ui-bundle.mjs <surface build> <out dir>
//
// writes what the edge serves under /desktop/ui/, but for the signature:
// manifest.json and files/<sha256>.txt. The names are hashes, so that an app
// fetches only what it lacks, and .txt whatever the file is, so that the edge
// compresses them and does not redirect index.html. Signing (manifest.sig,
// Ed25519 over manifest.json's bytes) is the deploy's, which holds the key.
// Needs no packages: the deploy runs it from a bare checkout.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** The commit's time, in seconds: main only moves forward, and an app and a deploy of one commit agree. */
function commitTime() {
  const v = Number(execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: here, encoding: 'utf8' }).trim())
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error('no commit time')
  return v
}

/** Copy the build to `dir` with its document as index.html, and write its manifest. */
export function layOut(surface, dir) {
  rmSync(dir, { recursive: true, force: true })
  cpSync(surface, dir, { recursive: true })
  renameSync(join(dir, 'desktop.html'), join(dir, 'index.html'))
  const files = {}
  const walk = (at) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(dir, path).split(sep).join('/')] = createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  }
  walk(dir)
  // Each shell counts its own bridge: `shell` is the Mac app's number, `phone` the phone app's.
  const { needs, phone } = JSON.parse(readFileSync(join(here, '../../web/desktop-shell.json'), 'utf8'))
  const manifest = { version: commitTime(), shell: needs, phone, files }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [surface, out] = process.argv.slice(2)
  if (!surface || !out) {
    console.error('usage: ui-bundle.mjs <surface build> <out dir>')
    process.exit(2)
  }
  const tmp = `${out}.tmp`
  const m = layOut(surface, tmp)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, 'files'), { recursive: true })
  for (const [path, hash] of Object.entries(m.files)) cpSync(join(tmp, path), join(out, 'files', `${hash}.txt`))
  cpSync(join(tmp, 'manifest.json'), join(out, 'manifest.json'))
  rmSync(tmp, { recursive: true, force: true })
  console.log(`UI bundle ${m.version}: ${Object.keys(m.files).length} files, for shell API ${m.shell} and up, on a phone ${m.phone}`)
}
