import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { runnerImport, type HtmlTagDescriptor, type Plugin } from 'vite'

// What the built page does before its script is here (work 178): it draws the
// loading outline, and asks for the work page's code beside the entry script
// rather than after it has run. The outline is WorkSkeleton itself, rendered at
// build time, so the two cannot differ.

const at = (path: string) =>
  fileURLToPath(new URL(`../${path}`, import.meta.url))

// The code `warmWork` (surface/boot.ts) asks for.
const WORK = [at('src/surface/web.tsx'), at('src/surface/host-web.ts')]

// Both only choose what to show or fetch early; the app decides for itself. A
// page that is neither work nor `/` is left as it was.
const IS_WORK = String.raw`/^\/computer\/work(\/|$)/.test(location.pathname)`

const preload = (files: string[]) => `
if (${IS_WORK} || (location.pathname === '/' && /"used":true/.test(localStorage.getItem('oc:held-session') || '')))
  for (const href of ${JSON.stringify(files)}) {
    const link = document.createElement('link')
    link.rel = 'modulepreload'
    link.crossOrigin = ''
    link.href = href
    document.head.append(link)
  }
`

const DRAW = `
if (${IS_WORK} || location.pathname === '/') {
  const outline = document.getElementById('first-paint').content.cloneNode(true)
  outline.firstElementChild.dataset.since = performance.now()
  document.getElementById('root').append(outline)
}
`

async function outline() {
  const { module } = await runnerImport<{ html: string }>(
    at('src/components/work-skeleton.static.tsx'),
    {
      configFile: false,
      root: at(''),
      logLevel: 'error',
      plugins: [react()],
      resolve: { alias: { '@': at('src') } },
    },
  )
  return module.html
}

export function firstPaint(): Plugin {
  let base = '/'
  return {
    name: 'first-paint',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html, { bundle = {} }) {
        const chunks = Object.values(bundle).filter((c) => c.type === 'chunk')
        const byFile = new Map(chunks.map((c) => [c.fileName, c]))
        const files = new Set<string>()
        const add = (file: string) => {
          if (files.has(file)) return
          files.add(file)
          byFile.get(file)?.imports.forEach(add)
        }
        for (const id of WORK) {
          const chunk = chunks.find((c) => c.facadeModuleId === id)
          if (!chunk) throw new Error(`first-paint: no chunk for ${id}`)
          add(chunk.fileName)
        }
        // What the page already asks for in its own tags.
        const wanted = [...files]
          .map((file) => base + file)
          .filter((href) => !html.includes(`"${href}"`))
        // Before the stylesheet: a script after one waits for it to load.
        const css = '<link rel="stylesheet"'
        if (!html.includes(css)) throw new Error('first-paint: no stylesheet')
        // Each script is a block, so its names stay its own.
        const early = html.replace(
          css,
          () => `<script>{${preload(wanted)}}</script>\n    ${css}`,
        )
        const tags: HtmlTagDescriptor[] = [
          {
            tag: 'template',
            attrs: { id: 'first-paint' },
            children: await outline(),
            injectTo: 'body',
          },
          { tag: 'script', children: `{${DRAW}}`, injectTo: 'body' },
        ]
        return { html: early, tags }
      },
    },
  }
}
