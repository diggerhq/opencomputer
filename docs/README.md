# OpenComputer docs

The public docs at docs.opencomputer.dev, built with [Fumadocs](https://fumadocs.dev) (Next.js, static export).

- Pages are the `.mdx` files under `getting-started/`, `slack/`, `self-hosting/`, `api/`, `reference/` and `ci/`.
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

`wrangler.jsonc` is the `opencomputer-docs` Cloudflare Worker, which serves `out/` as static assets (`_redirects` there holds the redirects). Cloudflare Workers Builds is connected to this repository with root directory `docs`: it builds and deploys every push to `main`, and uploads each pull request's branch as a preview version, linked from the pull request. No deploy secret lives in GitHub.

- Build command: `npm ci && npm run build`
- Deploy command: `npx wrangler deploy`
- Non-production branch deploy command: `npx wrangler versions upload`

By hand: `npm run build && npx wrangler deploy`.
