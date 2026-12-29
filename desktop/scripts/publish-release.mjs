// Publishes a release's files to the edge's bucket (README, "Releases"):
// installers, zips and blockmaps first, then the channel's feed files, and
// last, for a stable release, downloads.json, which the edge's
// /desktop/download/<target> links read. A client never sees a feed file
// that names a file not yet uploaded. With them goes releases.json, every
// version published, oldest first, read back from the feed and added to: the
// app counts from it how many releases it has missed.
//
//   node scripts/publish-release.mjs <version> <dir> [--prefix updates] [--platforms mac,windows,linux] [--releases <url>] [--dry-run]
//
// <dir> holds every platform's release/ output. Uploads go to s3://$R2_BUCKET
// at https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com with the aws CLI
// (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY: an R2 token for that bucket).
// OC_PUBLISH_CMD replaces the aws CLI (tests): it runs with KEY, FILE and
// CONTENT_TYPE set.
import { execFileSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args.splice(i, 2)[1]
}
const dryRun = args.includes('--dry-run') && args.splice(args.indexOf('--dry-run'), 1)
const prefix = (flag('--prefix') ?? 'updates').replace(/\/+$/, '')
const releasesUrl = flag('--releases') ?? 'https://app.opencomputer.dev/desktop/updates/releases.json'
const platforms = (flag('--platforms') ?? 'mac,windows,linux').split(',')
const [version, dir] = args
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '') || !dir) {
  console.error('usage: publish-release.mjs <version> <dir> [--prefix updates] [--platforms mac,windows,linux] [--dry-run]')
  process.exit(2)
}
const prerelease = version.includes('-')
const channel = prerelease ? version.split('-')[1].split('.')[0].toLowerCase() : 'latest'

const all = readdirSync(dir).filter((f) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f))
const ofVersion = all.filter((f) => f.includes(version) && /\.(dmg|zip|exe|AppImage|deb|blockmap)$/.test(f))
const feeds = all.filter((f) => /^[a-z]+(-mac|-linux)?\.yml$/.test(f))
if (prerelease && feeds.some((f) => f.startsWith('latest'))) {
  console.error(`a prerelease must not write the stable feed: ${feeds.join(', ')}`)
  process.exit(1)
}
const feedOf = { mac: `${channel}-mac.yml`, windows: `${channel}.yml`, linux: `${channel}-linux.yml` }
for (const want of platforms.map((p) => feedOf[p])) {
  if (!feeds.includes(want)) {
    console.error(`missing ${want} in ${dir}: build every platform first`)
    process.exit(1)
  }
}

const pick = (re, what) => {
  const f = ofVersion.find((n) => re.test(n))
  if (!f) {
    console.error(`no ${what} for ${version} in ${dir}`)
    process.exit(1)
  }
  return f
}
const downloads = () => ({
  ...(platforms.includes('mac') && { mac: pick(/-universal\.dmg$/, 'universal .dmg') }),
  ...(platforms.includes('windows') && { windows: pick(/Setup-.*\.exe$/, 'Windows installer') }),
  ...(platforms.includes('linux') && { 'linux-appimage': pick(/\.AppImage$/, 'AppImage'), 'linux-deb': pick(/\.deb$/, '.deb') }),
})

const types = { yml: 'text/yaml; charset=utf-8', json: 'application/json; charset=utf-8', dmg: 'application/x-apple-diskimage', zip: 'application/zip', exe: 'application/vnd.microsoft.portable-executable', deb: 'application/vnd.debian.binary-package', AppImage: 'application/vnd.appimage' }
const typeOf = (f) => types[f.split('.').pop()] ?? 'application/octet-stream'

function put(file, path = join(dir, file)) {
  const key = `${prefix}/${file}`
  const contentType = typeOf(file)
  console.log(`${dryRun ? 'would put' : 'put'} ${key} (${contentType})`)
  if (dryRun) return
  if (process.env.OC_PUBLISH_CMD) {
    execFileSync('sh', ['-c', process.env.OC_PUBLISH_CMD], { stdio: 'inherit', env: { ...process.env, KEY: key, FILE: path, CONTENT_TYPE: contentType } })
    return
  }
  const { R2_ACCOUNT_ID, R2_BUCKET } = process.env
  if (!R2_ACCOUNT_ID || !R2_BUCKET) throw new Error('R2_ACCOUNT_ID and R2_BUCKET must be set')
  execFileSync('aws', ['s3', 'cp', path, `s3://${R2_BUCKET}/${key}`, '--endpoint-url', `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, '--content-type', contentType, '--no-progress'], { stdio: 'inherit', env: { AWS_DEFAULT_REGION: 'auto', ...process.env } })
}

// None yet is a 404; anything else unexpected stops the release, since going on would lose the list.
async function releases() {
  const res = await fetch(releasesUrl, { cache: 'no-store' })
  if (!res.ok && res.status !== 404) throw new Error(`${releasesUrl}: ${res.status}`)
  const list = res.ok ? await res.json() : []
  if (!Array.isArray(list)) throw new Error(`${releasesUrl} is not a list`)
  // A run repeated for the same tag.
  return list.some((r) => r.version === version) ? list : [...list, { version, date: new Date().toISOString() }]
}

const list = await releases()
// A stable release must have every download before anything is uploaded.
const links = prerelease ? null : downloads()
for (const f of ofVersion) put(f)
for (const f of feeds) put(f)
writeFileSync(join(dir, 'releases.json'), JSON.stringify(list, null, 2) + '\n')
put('releases.json')
if (!prerelease) {
  const path = join(dir, 'downloads.json')
  writeFileSync(path, JSON.stringify({ version, files: links }, null, 2) + '\n')
  put('downloads.json', path)
}
console.log(`published ${version} to the ${channel} channel`)
