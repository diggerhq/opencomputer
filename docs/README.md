# OpenComputer docs

The public docs at docs.opencomputer.dev, built with [Fumadocs](https://fumadocs.dev) (Next.js, static export).

- Pages are the `.mdx` files under `getting-started/`, `slack/`, `self-hosting/`, `api/` and `reference/`.
- `docs.json` is the navigation: a page appears in the sidebar only when it is listed there. Its `redirects` become `out/_redirects` and redirect pages at build time.
- The look (Newsreader headings, Inter body, Geist Mono code, the `#f8f6f1` / `#0f0f0f` backgrounds) is in `app/global.css` and `app/mintlify.css`. The Mintlify components the pages use (`Note`, `Warning`, `Steps`, `Frame`, `ParamField`, `Expandable`) are in `components/mintlify.tsx`.

```sh
npm ci
npm run dev     # http://localhost:3000
npm run build   # static site in out/
```

`out/` is a plain static site: deploy it to any static host. `_redirects` is read by Cloudflare Pages and Netlify; other hosts use the redirect pages.

`/llms.txt`, `/llms-full.txt` and a Markdown copy of each page (`/llms.mdx/<path>.md`, behind the Copy page button) are generated with the site.

## Deploying

`docs/wrangler.jsonc` is a Cloudflare Worker (`opencomputer-docs`) that serves `out/` as static assets; `_redirects` there holds the redirects. The Docs workflow uploads each same-repo pull request as a preview at `https://pr-<number>-opencomputer-docs.mo-b8f.workers.dev` (and comments the link) and deploys on every push to `main`. It needs the repository secret `CLOUDFLARE_DOCS_TOKEN` (Workers Scripts: Edit). By hand: `npm run build && npx wrangler deploy`.
