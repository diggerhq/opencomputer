// The look of /setup (setup.ts, setup-github.ts): the dashboard's design tokens, inlined. Values are taken from
// web/src/index.css (paper/ink palette, the warm dark theme, status colors, radius, shadows, the
// Geist stacks), the button and input from web/src/components/ui/button.tsx and input.tsx, the mark
// from web/src/components/rail-layout.tsx (OpenComputerMark) and the wordmark from
// web/src/components/app-shell.tsx (Brand).
//
// Self-contained under /setup's CSP (style-src 'unsafe-inline', nothing else): no @font-face or
// url(), so Geist is used only where it is installed and the system stack covers the rest. Dark
// follows prefers-color-scheme, since /setup has no theme toggle.

/** The O mark (OpenComputerMark, favicon.svg), drawn in currentColor on the page's own surface. */
export const LOGO_SVG = `<svg class="mark" viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false">
<rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7" fill="var(--card)" stroke="currentColor" stroke-opacity="0.3" stroke-width="1.5"/>
<path fill="currentColor" fill-rule="evenodd" d="M16 5.7c-5.3 0-9.4 4.6-9.4 10.3S10.7 26.3 16 26.3s9.4-4.6 9.4-10.3S21.3 5.7 16 5.7Zm0 1c-2.6 0-4.2 4.1-4.2 9.3s1.6 9.3 4.2 9.3 4.2-4.1 4.2-9.3S18.6 6.7 16 6.7Z"/></svg>`;

export const STYLE = `:root{color-scheme:light;
--bg:hsl(40 33% 97%);--fg:hsl(45 8% 8%);--strong:hsl(45 10% 6%);--card:hsl(40 40% 99%);--inset:hsl(40 22% 94%);
--muted:hsl(40 5% 38%);--border:hsl(40 14% 87%);--input:hsl(40 14% 82%);--ring:hsl(45 5% 48%);
--primary:hsl(45 8% 8%);--primary-fg:hsl(40 33% 97%);
--ok:hsl(142 68% 27%);--ok-bg:hsl(142 44% 92%);--warn:hsl(34 80% 31%);--warn-bg:hsl(42 88% 90%);
--neutral:hsl(40 5% 38%);--neutral-bg:hsl(40 16% 92%);--err:hsl(0 65% 42%);--err-bg:hsl(0 66% 95%);
--code:hsl(36 9% 10%);--code-fg:hsl(40 12% 88%);--radius:.3125rem;
--sans:'Geist Variable','Geist',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
--mono:'Geist Mono Variable','Geist Mono',ui-monospace,'SF Mono',Menlo,Consolas,monospace;
--raised:0 1px 1px rgb(20 19 17/.02),0 4px 12px -6px rgb(20 19 17/.06);--control:0 1px 1px rgb(20 19 17/.04);
--primary-shadow:inset 0 1px 0 rgb(255 255 255/.08),0 1px 1.5px rgb(20 19 17/.14)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;
--bg:hsl(36 5% 7.5%);--fg:hsl(38 13% 84%);--strong:hsl(38 17% 91%);--card:hsl(40 6% 10%);--inset:hsl(40 5% 12.7%);
--muted:hsl(40 6% 60%);--border:hsl(40 5% 15.7%);--input:hsl(40 6% 21%);--ring:hsl(40 5% 52%);
--primary:hsl(38 17% 91%);--primary-fg:hsl(36 5% 7.5%);
--ok:hsl(142 55% 50%);--ok-bg:hsl(142 25% 10%);--warn:hsl(36 77% 60%);--warn-bg:hsl(37 25% 10%);
--neutral:hsl(40 6% 65%);--neutral-bg:hsl(40 5% 12.7%);--err:hsl(0 70% 65%);--err-bg:hsl(0 30% 11%);
--code:hsl(40 4% 5.7%);--code-fg:hsl(40 12% 88%);
--raised:inset 0 1px 0 rgb(255 255 255/.025),0 1px 2px rgb(0 0 0/.3),0 6px 18px -10px rgb(0 0 0/.4);
--control:inset 0 1px 0 rgb(255 255 255/.03),0 1px 1px rgb(0 0 0/.25);--primary-shadow:0 1px 1.5px rgb(0 0 0/.3)}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 var(--sans)}
.wrap{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 4rem}
.top{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;padding-bottom:1rem;margin-bottom:1.5rem;border-bottom:1px solid var(--border);color:var(--strong)}
.wordmark{font:600 17px/1 var(--mono);letter-spacing:-.01em}.crumb{color:var(--muted)}.crumb b{color:var(--strong);font-weight:500}
.top .org{margin-left:auto}.top form{margin:0}
h1{font-size:1.5rem;line-height:1.3;font-weight:600;letter-spacing:-.015em;color:var(--strong);margin:0 0 1rem}
h2{font-size:1rem;font-weight:600;color:var(--strong);margin:0}
p{margin:.5rem 0}a{color:var(--strong);text-underline-offset:3px}
code{font:13px/1.5 var(--mono);background:var(--inset);border:1px solid var(--border);padding:.05rem .3rem;border-radius:calc(var(--radius) - 1px);word-break:break-word}
pre{font:13px/1.6 var(--mono);background:var(--code);color:var(--code-fg);border:1px solid var(--border);padding:.75rem;border-radius:var(--radius);overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:.6rem 0}
.card{background:var(--card);border:1px solid var(--border);border-radius:calc(var(--radius) + 4px);box-shadow:var(--raised);padding:1rem 1.15rem;margin:0 0 1rem}
.card-head{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;margin-bottom:.35rem}
.num{display:inline-flex;align-items:center;justify-content:center;width:1.6rem;height:1.6rem;border-radius:999px;background:var(--inset);border:1px solid var(--border);font:600 12px/1 var(--mono);color:var(--strong)}
.card-head .pill{margin-left:auto}
.pill{display:inline-flex;align-items:center;gap:.35rem;padding:.1rem .55rem;border-radius:999px;font-size:12px;font-weight:500;line-height:1.5;white-space:nowrap;border:1px solid transparent}
.pill::before{content:"";width:.4rem;height:.4rem;border-radius:999px;background:currentColor}
.pill.ok{color:var(--ok);background:var(--ok-bg)}.pill.warn{color:var(--warn);background:var(--warn-bg)}
.pill.neutral{color:var(--neutral);background:var(--neutral-bg);border-color:var(--border)}.pill.err{color:var(--err);background:var(--err-bg)}
.summary{display:flex;gap:.5rem 1.25rem;flex-wrap:wrap;align-items:center}.summary span{display:inline-flex;gap:.4rem;align-items:center}
.muted{color:var(--muted);font-size:14px}.note{color:var(--muted);font-size:14px}
.alert{border-radius:var(--radius);padding:.6rem .8rem;margin:0 0 1rem;border:1px solid}
.alert.ok{color:var(--ok);background:var(--ok-bg);border-color:color-mix(in oklab,var(--ok) 25%,transparent)}
.alert.err{color:var(--err);background:var(--err-bg);border-color:color-mix(in oklab,var(--err) 25%,transparent)}
form{margin:.75rem 0 0}form.inline{display:inline-block;margin:.5rem .5rem 0 0}
label{display:block;margin:.65rem 0;font-size:14px;font-weight:500;color:var(--strong)}
label .pill{margin-left:.35rem;vertical-align:1px}
input[type=text],input[type=password],input[type=url],input[type=email],textarea{display:block;width:100%;margin-top:.3rem;padding:.4rem .6rem;font:14px/1.4 var(--sans);color:var(--fg);background:transparent;border:1px solid var(--input);border-radius:var(--radius);transition:border-color .15s}
textarea{font-family:var(--mono);font-size:13px;resize:vertical}
input::placeholder,textarea::placeholder{color:var(--muted)}
input:focus,textarea:focus{border-color:var(--ring)}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:.4rem;height:2.1rem;padding:0 .8rem;font:500 14px/1 var(--sans);border-radius:var(--radius);border:1px solid transparent;cursor:pointer;text-decoration:none;transition:background-color .15s,border-color .15s,scale .15s;background:var(--primary);color:var(--primary-fg);box-shadow:var(--primary-shadow)}
button:hover,.button:hover{background:color-mix(in oklab,var(--primary) 90%,var(--bg))}
button:active{scale:.98}
button.outline,.button.outline{background:var(--card);color:var(--fg);border-color:var(--input);box-shadow:var(--control)}
button.outline:hover,.button.outline:hover{background:color-mix(in oklab,var(--card),var(--fg) 4%)}
button.danger{background:var(--card);color:var(--err);border-color:color-mix(in oklab,var(--err) 35%,var(--border));box-shadow:none}
button.danger:hover{background:var(--err-bg)}
button.big{height:2.6rem;padding:0 1.4rem;font-size:15px}
button:disabled{cursor:not-allowed;background:var(--inset);color:var(--muted);border-color:var(--border);box-shadow:none;scale:1}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
input:focus-visible,textarea:focus-visible{outline-offset:0}
.finish{border-color:var(--input)}
ol{padding-left:1.25rem;margin:.5rem 0}li{margin:.2rem 0}
::selection{background:color-mix(in oklab,var(--fg) 14%,transparent)}
@media (max-width:540px){.wrap{padding:1rem .75rem 3rem}.card{padding:.85rem}.top .org{margin-left:0;width:100%}h1{font-size:1.3rem}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;

// ------------------------------------------------------------------ pages

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function headers(extra: Record<string, string> = {}): Headers {
  return new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    // No script at all; forms post here, the Slack install redirects to slack.com, and the GitHub
    // step's "Create the app on GitHub" posts its manifest to github.com.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://slack.com https://github.com; frame-ancestors 'none'; base-uri 'none'",
    ...extra,
  });
}

/** A page: the header (mark, wordmark, "Setup", the organization and `aside`), the title and the body. */
export function page(status: number, title: string, body: string, opts: { org?: string; aside?: string } = {}): Response {
  const org = opts.org ? `<span class="org pill neutral" title="Organization">${esc(opts.org)}</span>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · OpenComputer</title><style>${STYLE}</style></head><body><div class="wrap">
<header class="top">${LOGO_SVG}<span class="wordmark">opencomputer</span><span class="crumb">/ <b>Setup</b></span>${org}${opts.aside ?? ""}</header>
<main><h1>${esc(title)}</h1>${body}</main></div></body></html>`;
  return new Response(html, { status, headers: headers() });
}

export type Tone = "ok" | "warn" | "neutral" | "err";
export const pill = (tone: Tone, label: string) => `<span class="pill ${tone}">${esc(label)}</span>`;
export const alert = (tone: "ok" | "err", text: string) => `<p class="alert ${tone}" role="${tone === "err" ? "alert" : "status"}">${esc(text)}</p>`;

/** A step: a numbered card with its title and status pill. */
export const card = (id: string, num: string, title: string, status: string, inner: string, cls = "") =>
  `<section class="card${cls ? ` ${cls}` : ""}" aria-labelledby="${id}"><div class="card-head"><span class="num" aria-hidden="true">${num}</span><h2 id="${id}">${title}</h2>${status}</div>${inner}</section>`;

export function redirect(location: string, extra: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "same-origin", ...extra } });
}

export const notFound = () => new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });

export const back = '<p><a class="button outline" href="/setup">Back to setup</a></p>';
