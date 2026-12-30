// After `next build`: static hosts can't run Next redirects, so write the docs.json
// redirects (and / to the first page) as a `_redirects` file (Cloudflare Pages,
// Netlify) plus meta-refresh pages for any other static host.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const config = JSON.parse(readFileSync('docs.json', 'utf8'));
const home = '/' + config.navigation.groups[0].pages[0];
const redirects = [{ source: '/', destination: home }, ...(config.redirects ?? [])];

const page = (to) =>
  `<!doctype html><meta charset="utf-8"><title>Redirecting</title>` +
  `<meta http-equiv="refresh" content="0; url=${to}"><link rel="canonical" href="${to}">` +
  `<script>location.replace(${JSON.stringify(to)} + location.hash)</script>`;

for (const { source, destination } of redirects) {
  const file = source === '/' ? 'out/index.html' : join('out', `${source}.html`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, page(destination));
}
writeFileSync('out/_redirects', redirects.map((r) => `${r.source} ${r.destination} 301`).join('\n') + '\n');
console.log(`wrote ${redirects.length} redirects`);
