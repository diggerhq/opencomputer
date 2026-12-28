// What the deploy puts under /desktop/ui/ (work 186), made by hand: small signed bundles.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
export const UI_KEY = publicKey.export({ type: 'spki', format: 'pem' }) as string
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')

export type Published = Map<string, Buffer>

export function publish(version: number, files: Record<string, string | Buffer>, o: { shell?: number; key?: KeyObject } = {}): Published {
  const hashes = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha(text)]))
  const manifest = Buffer.from(JSON.stringify({ version, shell: o.shell ?? 1, files: hashes }))
  return new Map([
    ['manifest.json', manifest],
    // In base64, as opencomputer-deploy's sign-desktop-ui.sh writes it.
    ['manifest.sig', Buffer.from(sign(null, manifest, o.key ?? privateKey).toString('base64'))],
    ...Object.values(files).map((text) => [`files/${sha(text)}.txt`, Buffer.from(text)] as const),
  ])
}
