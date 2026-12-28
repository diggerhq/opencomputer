// The look of the self-hosted gateway's own sign-in pages (selfhost.ts): a minimal copy of
// services/managed-agents/src/selfhost/setup-style.ts, which api-edge cannot import (another
// package). Keep the tokens in step with that file; both take theirs from web/src/index.css.
//
// Self-contained under the pages' CSP (style-src 'unsafe-inline', nothing else): no @font-face or
// url(). Dark follows prefers-color-scheme.

/** The OpenComputer O mark (web/public/favicon.svg), drawn in the page's colors. */
export const LOGO_SVG = `<svg class="mark" viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false">
<rect x="1" y="1" width="30" height="30" rx="6.5" fill="var(--card)" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5"/>
<path fill="currentColor" fill-rule="evenodd" d="M16 5.7c-5.3 0-9.4 4.6-9.4 10.3S10.7 26.3 16 26.3s9.4-4.6 9.4-10.3S21.3 5.7 16 5.7Zm0 2.5c-2.3 0-3.9 3.5-3.9 7.8s1.6 7.8 3.9 7.8 3.9-3.5 3.9-7.8S18.3 8.2 16 8.2Z"/></svg>`;

/** web/public/favicon.svg as a tab icon; the page's CSP must allow `img-src data:`. */
export const FAVICON_LINK = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' role='img' aria-label='OpenComputer'%3E%3Crect x='1' y='1' width='30' height='30' rx='6.5' fill='%23FAF8F5' stroke='%23161513' stroke-opacity='0.45' stroke-width='1.5' /%3E%3Cpath fill='%23161513' fill-rule='evenodd' d='M16 5.7c-5.3 0-9.4 4.6-9.4 10.3S10.7 26.3 16 26.3s9.4-4.6 9.4-10.3S21.3 5.7 16 5.7Zm0 2.5c-2.3 0-3.9 3.5-3.9 7.8s1.6 7.8 3.9 7.8 3.9-3.5 3.9-7.8S18.3 8.2 16 8.2Z' /%3E%3C/svg%3E">`;

export const STYLE = `:root{color-scheme:light;
--bg:hsl(40 33% 97%);--fg:hsl(45 8% 8%);--strong:hsl(45 10% 6%);--card:hsl(40 40% 99%);
--muted:hsl(40 5% 38%);--border:hsl(40 14% 87%);--input:hsl(40 14% 82%);--ring:hsl(45 5% 48%);
--primary:hsl(45 8% 8%);--primary-fg:hsl(40 33% 97%);--radius:.3125rem;
--sans:'Geist Variable','Geist',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
--mono:'Geist Mono Variable','Geist Mono',ui-monospace,'SF Mono',Menlo,Consolas,monospace;
--raised:0 1px 1px rgb(20 19 17/.02),0 4px 12px -6px rgb(20 19 17/.06);--control:0 1px 1px rgb(20 19 17/.04);
--primary-shadow:inset 0 1px 0 rgb(255 255 255/.08),0 1px 1.5px rgb(20 19 17/.14)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;
--bg:hsl(36 5% 7.5%);--fg:hsl(38 13% 84%);--strong:hsl(38 17% 91%);--card:hsl(40 6% 10%);
--muted:hsl(40 6% 60%);--border:hsl(40 5% 15.7%);--input:hsl(40 6% 21%);--ring:hsl(40 5% 52%);
--primary:hsl(38 17% 91%);--primary-fg:hsl(36 5% 7.5%);
--raised:inset 0 1px 0 rgb(255 255 255/.025),0 1px 2px rgb(0 0 0/.3),0 6px 18px -10px rgb(0 0 0/.4);
--control:inset 0 1px 0 rgb(255 255 255/.03),0 1px 1px rgb(0 0 0/.25);--primary-shadow:0 1px 1.5px rgb(0 0 0/.3)}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 var(--sans)}
.wrap{max-width:30rem;margin:0 auto;padding:3rem 1rem 4rem}
.top{display:flex;align-items:center;gap:.6rem;margin-bottom:1.5rem;color:var(--strong)}
.wordmark{font:600 17px/1 var(--mono);letter-spacing:-.01em}
h1{font-size:1.3rem;line-height:1.3;font-weight:600;letter-spacing:-.015em;color:var(--strong);margin:0 0 .5rem}
p{margin:.5rem 0}a{color:var(--strong);text-underline-offset:3px}.muted{color:var(--muted);font-size:14px}
.card{background:var(--card);border:1px solid var(--border);border-radius:calc(var(--radius) + 4px);box-shadow:var(--raised);padding:1.25rem 1.25rem 1rem}
.actions{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem}form{margin:0}
button,.button{display:inline-flex;align-items:center;justify-content:center;height:2.1rem;padding:0 .8rem;font:500 14px/1 var(--sans);border-radius:var(--radius);border:1px solid transparent;cursor:pointer;text-decoration:none;background:var(--primary);color:var(--primary-fg);box-shadow:var(--primary-shadow)}
button:hover,.button:hover{background:color-mix(in oklab,var(--primary) 90%,var(--bg))}
button.outline,.button.outline{background:var(--card);color:var(--fg);border-color:var(--input);box-shadow:var(--control)}
button.outline:hover,.button.outline:hover{background:color-mix(in oklab,var(--card),var(--fg) 4%)}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}`;
