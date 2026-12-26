import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build, type Plugin, type Rolldown } from 'vite'
import { FROM_DEVICE } from '../src/from-device/on'

// Builds `/sw.js` (work 178, src/from-device/worker.ts): the worker, with this
// release's HTML and the names of its files. The HTML is inside the worker, so
// that the two are always of one release.

const source = (name: string) =>
  fileURLToPath(new URL(`../src/from-device/${name}.ts`, import.meta.url))

// The app's own code, so that no page a person turns to after a release asks
// for a file that is gone. Left out: the libraries' own parts (a language's
// colours, a diagram), and the device models, 2 MB.
const isHeld = (chunk: Rolldown.OutputChunk) =>
  !!chunk.facadeModuleId?.startsWith(
    fileURLToPath(new URL('../src/', import.meta.url)),
  ) && !chunk.facadeModuleId.endsWith('/DeviceScreen.tsx')

function filesOf(bundle: Rolldown.OutputBundle): string[] {
  const files = new Set<string>()
  const add = (name: string) => {
    const chunk = bundle[name]
    if (files.has(name) || chunk?.type !== 'chunk') return
    files.add(name)
    chunk.imports.forEach(add)
    for (const next of chunk.dynamicImports) {
      const part = bundle[next]
      if (part?.type === 'chunk' && isHeld(part)) add(next)
    }
  }
  for (const [name, file] of Object.entries(bundle)) {
    if (file.type === 'chunk' && file.isEntry) add(name)
    if (/\.(css|woff2)$/.test(name)) files.add(name)
  }
  return [...files].sort()
}

/** A worker and what it imports, as one script. */
export async function compiled(name: 'worker' | 'worker-off') {
  const built = await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      write: false,
      minify: false,
      rolldownOptions: { input: source(name), output: { format: 'iife' } },
    },
  })
  const [script] = (built as Rolldown.RolldownOutput).output
  return script.code
}

export function fromDevice(): Plugin {
  let base = '/'
  return {
    name: 'from-device',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    generateBundle: {
      // After the HTML is written.
      order: 'post',
      async handler(_, bundle) {
        const emit = (code: string) =>
          this.emitFile({ type: 'asset', fileName: 'sw.js', source: code })
        if (!FROM_DEVICE) return void emit(await compiled('worker-off'))

        const page = bundle['index.html']
        if (page?.type !== 'asset')
          throw new Error('from-device: no index.html')
        const html = String(page.source).replace(
          '<html ',
          '<html data-from="device" ',
        )
        const files = filesOf(bundle).map((name) => base + name)
        if (!html.includes('data-from') || !files.length)
          throw new Error('from-device: not the page this expects')
        const code = await compiled('worker')
        const id = createHash('sha256')
          .update(JSON.stringify([code, html, files]))
          .digest('hex')
          .slice(0, 16)
        emit(`const RELEASE = ${JSON.stringify({ id, html, files })};\n${code}`)
      },
    },
  }
}
