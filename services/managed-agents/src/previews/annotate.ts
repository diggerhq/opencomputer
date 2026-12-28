// Commenting on a preview from the app (work 074, preview tab): a page the
// app shows in a frame gets one script, served from the preview's own origin
// so an app's `script-src 'self'` allows it. It does nothing until the app's
// window, and only an origin named here, asks; then the person points at an
// element or drags over an area, and the script answers that origin alone
// with what was picked (its URL, a selector, its text, where it is). Pages
// not in a frame never get it (`Sec-Fetch-Dest: iframe`, worker.ts).

export const ANNOTATE_PATH = "/__opencomputer/annotate.js";

/**
 * The app's origins, unless PREVIEW_APP_ORIGINS names others (a staging app, a
 * local one). Only the web app frames previews so far: the desktop shell's
 * CSP allows no frames and the phone opens previews in the browser.
 */
export const APP_ORIGINS = ["https://app.opencomputer.dev"];

export function appOrigins(configured: string | undefined): string[] {
  const named = (configured ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter((o) => /^https?:\/\/[^/\s]+$/.test(o));
  return named.length ? named : APP_ORIGINS;
}

/** The tag added at the end of a framed HTML document. */
export const ANNOTATE_TAG = `<script src="${ANNOTATE_PATH}" async></script>`;

/** A framed HTML page's body with the script's tag after it; a parser puts a trailing script into the body. */
export function withAnnotateTag(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const tag = new TextEncoder().encode(ANNOTATE_TAG);
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush(controller) {
        controller.enqueue(tag);
      },
    }),
  );
}

export function annotateResponse(origins: string[]): Response {
  return new Response(annotateScript(origins), {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  });
}

/**
 * The script. Messages, all `{ oc: … }`:
 * to the app: `ready` and `moved` ({ url }) on load and navigation, `picked`
 * ({ pick }) once something is chosen, `off` when the person pressed Escape;
 * from the app: `comment` ({ on }) to start or stop picking, `ping`.
 */
export function annotateScript(origins: string[]): string {
  return `(() => {
  "use strict";
  if (window.parent === window || window.__ocAnnotate) return;
  window.__ocAnnotate = true;
  const ORIGINS = ${JSON.stringify(origins)};
  let app = null;
  const tell = (m) => {
    const msg = Object.assign({ oc: "" }, m);
    if (app) return window.parent.postMessage(msg, app);
    for (const o of ORIGINS) try { window.parent.postMessage(msg, o); } catch (e) {}
  };
  const here = () => ({ url: location.href, title: document.title });
  tell(Object.assign({ oc: "ready" }, here()));
  let last = location.href;
  setInterval(() => { if (location.href !== last) { last = location.href; tell(Object.assign({ oc: "moved" }, here())); } }, 400);

  let on = false, box = null, hint = null, hovered = null, drag = null;
  const style = (el, css) => { el.setAttribute("style", css); return el; };
  const layer = (css) => {
    const el = style(document.createElement("div"), "all:initial;position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;" + css);
    el.setAttribute("data-oc-annotate", "");
    document.documentElement.appendChild(el);
    return el;
  };
  const place = (el, r) => { el.style.left = r.x + "px"; el.style.top = r.y + "px"; el.style.width = r.width + "px"; el.style.height = r.height + "px"; el.style.display = "block"; };
  const mine = (el) => el && el.closest && el.closest("[data-oc-annotate]");

  const selector = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement && parts.length < 6; n = n.parentElement) {
      if (n.id && /^[A-Za-z][\\w-]*$/.test(n.id)) { parts.unshift("#" + n.id); break; }
      let s = n.localName;
      const test = n.getAttribute("data-testid");
      if (test) { parts.unshift(s + '[data-testid="' + test.replace(/"/g, "") + '"]'); break; }
      else {
        const cls = [...n.classList].filter((c) => /^[A-Za-z][\\w-]*$/.test(c) && c.length < 32).slice(0, 2);
        if (cls.length) s += "." + cls.join(".");
        const p = n.parentElement;
        if (p) { const same = [...p.children].filter((c) => c.localName === n.localName); if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(n) + 1) + ")"; }
      }
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  const words = (t, n) => (t || "").replace(/\\s+/g, " ").trim().slice(0, n);
  const rectOf = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
  const about = (el) => ({
    selector: selector(el),
    tag: el.localName,
    text: words(el.innerText || el.textContent, 200),
    html: words(el.outerHTML, 400),
    rect: rectOf(el.getBoundingClientRect()),
  });
  const view = () => ({ width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), dpr: devicePixelRatio });
  const pick = (p) => { tell({ oc: "picked", pick: Object.assign({ url: location.href, title: document.title, viewport: view() }, p) }); stop(); };

  const target = (x, y) => { const el = document.elementFromPoint(x, y); return el && !mine(el) ? el : null; };
  const move = (e) => {
    if (drag) {
      const r = { x: Math.min(drag.x, e.clientX), y: Math.min(drag.y, e.clientY), width: Math.abs(e.clientX - drag.x), height: Math.abs(e.clientY - drag.y) };
      drag.r = r; place(box, r); box.style.borderStyle = "dashed"; return;
    }
    hovered = target(e.clientX, e.clientY);
    if (hovered) { place(box, hovered.getBoundingClientRect()); box.style.borderStyle = "solid"; } else box.style.display = "none";
  };
  const down = (e) => { if (e.button !== 0) return; e.preventDefault(); e.stopPropagation(); drag = { x: e.clientX, y: e.clientY, r: null }; };
  const up = (e) => {
    if (!drag) return;
    e.preventDefault(); e.stopPropagation();
    const d = drag; drag = null;
    if (d.r && d.r.width > 8 && d.r.height > 8) {
      const inside = [];
      for (const el of document.body ? document.body.querySelectorAll("*") : []) {
        if (mine(el)) continue;
        const b = el.getBoundingClientRect();
        if (b.width && b.height && b.left >= d.r.x - 2 && b.top >= d.r.y - 2 && b.right <= d.r.x + d.r.width + 2 && b.bottom <= d.r.y + d.r.height + 2 && !(el.parentElement && inside.includes(el.parentElement))) inside.push(el);
      }
      const top = inside.filter((el) => !inside.some((o) => o !== el && o.contains(el))).slice(0, 8);
      return pick({ kind: "area", rect: rectOf(d.r), text: words(top.map((el) => el.innerText || el.textContent).join(" | "), 400), elements: top.map(about) });
    }
    const el = target(e.clientX, e.clientY);
    if (el) pick(Object.assign({ kind: "element" }, about(el)));
  };
  const swallow = (e) => { if (on) { e.preventDefault(); e.stopPropagation(); } };
  const key = (e) => { if (e.key === "Escape") { stop(); tell({ oc: "off" }); } };
  const opts = { capture: true };
  const start = () => {
    if (on) return; on = true;
    box = layer("display:none;border:2px solid #3b82f6;background:rgba(59,130,246,.12);border-radius:3px;");
    hint = layer("left:50%;top:8px;transform:translateX(-50%);padding:4px 10px;border-radius:6px;background:#111;color:#fff;font:12px/1.4 system-ui,sans-serif;");
    hint.textContent = "Click an element or drag over an area \\u00b7 Esc to cancel";
    document.documentElement.style.cursor = "crosshair";
    addEventListener("mousemove", move, opts); addEventListener("mousedown", down, opts); addEventListener("mouseup", up, opts);
    addEventListener("click", swallow, opts); addEventListener("keydown", key, opts);
  };
  const stop = () => {
    if (!on) return; on = false; drag = null;
    box && box.remove(); hint && hint.remove(); box = hint = null;
    document.documentElement.style.cursor = "";
    removeEventListener("mousemove", move, opts); removeEventListener("mousedown", down, opts); removeEventListener("mouseup", up, opts);
    setTimeout(() => removeEventListener("click", swallow, opts), 0); removeEventListener("keydown", key, opts);
  };
  addEventListener("message", (e) => {
    if (e.source !== window.parent || !ORIGINS.includes(e.origin) || !e.data || typeof e.data.oc !== "string") return;
    app = e.origin;
    if (e.data.oc === "comment") e.data.on ? start() : stop();
    else if (e.data.oc === "ping") tell(Object.assign({ oc: "ready" }, here()));
  });
})();
`;
}
