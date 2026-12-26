// Lays out the surface's desktop build (web/dist-desktop, `npm run build:desktop`
// in web) as the app's www/: desktop.html becomes index.html, and its content
// security policy lets the page reach the edge's Live socket, which on the Mac
// app the main process opens instead.
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const from = fileURLToPath(new URL(process.env.OC_UI_DIR ?? '../../web/dist-desktop', import.meta.url))
const to = fileURLToPath(new URL('../www', import.meta.url))
const edge = new URL(process.env.VITE_OC_EDGE_URL ?? 'https://app.opencomputer.dev')
if (!existsSync(`${from}/desktop.html`)) {
  console.error(`No surface build at ${from}: run \`npm run build:desktop\` in web first.`)
  process.exit(1)
}
rmSync(to, { recursive: true, force: true })
cpSync(from, to, { recursive: true })
renameSync(`${to}/desktop.html`, `${to}/index.html`)
const html = readFileSync(`${to}/index.html`, 'utf8')
const csp = html.replace(/connect-src 'self'/, `connect-src 'self' wss://${edge.host} ${edge.origin}`)
if (csp === html) throw new Error('desktop.html has no connect-src to widen')
writeFileSync(`${to}/index.html`, csp)
console.log(`www/ from ${from}`)
