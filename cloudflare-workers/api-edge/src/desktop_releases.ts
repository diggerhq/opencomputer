// The desktop app's releases (desktop/README.md, "Releases"), from the
// DESKTOP_RELEASES bucket, which the desktop release workflow fills:
//
//   GET /desktop/updates/<file>     — electron-updater's feed: latest*.yml and
//                                     beta*.yml, installers, zips, blockmaps
//   GET /desktop/download/<target>  — 302 to the latest stable installer, for
//                                     the download page: mac, windows,
//                                     linux-appimage, linux-deb
//
// Objects are `updates/<file>`, plus `updates/downloads.json`, which a stable
// release writes last: `{ "version": "0.2.0", "files": { "mac": "<file>", … } }`.
// Installers are named with their version and never change, so they cache for
// a year; the feed files and the redirects change with every release, so they
// are revalidated on every request.
//
// Both paths are public and anonymous, ahead of the SPA fallthrough.

export interface DesktopReleasesEnv {
  DESKTOP_RELEASES?: R2Bucket;
}

export const DESKTOP_PREFIX = "/desktop/";
const UPDATES = "/desktop/updates/";
const DOWNLOAD = "/desktop/download/";

export const DOWNLOAD_TARGETS = ["mac", "windows", "linux-appimage", "linux-deb"] as const;
export type DownloadTarget = (typeof DOWNLOAD_TARGETS)[number];

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const NO_STORE = "no-cache, max-age=0, must-revalidate";
const IMMUTABLE = "public, max-age=31536000, immutable";

const TYPES: [RegExp, string][] = [
  [/\.ya?ml$/, "text/yaml; charset=utf-8"],
  [/\.json$/, "application/json; charset=utf-8"],
  [/\.dmg$/, "application/x-apple-diskimage"],
  [/\.zip$/, "application/zip"],
  [/\.exe$/, "application/vnd.microsoft.portable-executable"],
  [/\.deb$/, "application/vnd.debian.binary-package"],
  [/\.AppImage$/, "application/vnd.appimage"],
];

export function contentType(name: string): string {
  return TYPES.find(([re]) => re.test(name))?.[1] ?? "application/octet-stream";
}

/** Feed files change in place; everything else carries its version in its name. */
export function cacheControl(name: string): string {
  return /\.(ya?ml|json)$/.test(name) ? NO_STORE : IMMUTABLE;
}

const notFound = () =>
  new Response("not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export function isDesktopReleasePath(path: string): boolean {
  return path.startsWith(UPDATES) || path.startsWith(DOWNLOAD);
}

export async function handleDesktopRelease(req: Request, env: DesktopReleasesEnv, path: string): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const bucket = env.DESKTOP_RELEASES;
  if (!bucket) return notFound();
  if (path.startsWith(UPDATES)) return serveFile(req, bucket, path.slice(UPDATES.length));
  return redirectToLatest(req, bucket, path.slice(DOWNLOAD.length));
}

async function serveFile(req: Request, bucket: R2Bucket, name: string): Promise<Response> {
  if (!FILE_NAME.test(name) || name.includes("..")) return notFound();
  const key = `updates/${name}`;
  const head = req.method === "HEAD";
  const range = parseRange(req.headers.get("range"));
  if (range === "invalid") {
    const obj = await bucket.head(key);
    if (!obj) return notFound();
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${obj.size}` } });
  }
  let obj: R2Object | R2ObjectBody | null;
  try {
    obj = head
      ? await bucket.head(key)
      : await bucket.get(key, {
          ...(range ? { range } : {}),
          onlyIf: req.headers.has("if-none-match") ? { etagDoesNotMatch: unquote(req.headers.get("if-none-match")!) } : undefined,
        });
  } catch {
    // A range past the end.
    const size = (await bucket.head(key))?.size;
    if (size === undefined) return notFound();
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  if (!obj) return notFound();

  const headers = new Headers({
    "content-type": contentType(name),
    "cache-control": cacheControl(name),
    "accept-ranges": "bytes",
    etag: obj.httpEtag,
    "last-modified": obj.uploaded.toUTCString(),
    "x-content-type-options": "nosniff",
  });
  if (/\.(dmg|exe|deb|AppImage)$/.test(name)) headers.set("content-disposition", `attachment; filename="${name}"`);

  // onlyIf failed: the client's copy is current.
  if (!head && !("body" in obj)) return new Response(null, { status: 304, headers });

  if (!head && range) {
    const { offset, length } = resolveRange(range, obj.size);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response((obj as R2ObjectBody).body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(head ? null : (obj as R2ObjectBody).body, { status: 200, headers });
}

/** One byte range, as electron-updater's differential download asks for (it is told not to send several). */
export function parseRange(h: string | null): R2Range | "invalid" | null {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  if (m[1] === "") return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  if (m[2] === "") return { offset };
  const end = Number(m[2]);
  if (end < offset) return "invalid";
  return { offset, length: end - offset + 1 };
}

/** The bytes a range covers in an object of `size` bytes, as R2 returns them. */
export function resolveRange(r: R2Range, size: number): { offset: number; length: number } {
  if ("suffix" in r && r.suffix !== undefined) {
    const length = Math.min(r.suffix, size);
    return { offset: size - length, length };
  }
  const offset = Math.min((r as { offset: number }).offset, size);
  const length = Math.min((r as { length?: number }).length ?? size - offset, size - offset);
  return { offset, length };
}

function unquote(etag: string): string {
  return etag.replace(/^W\//, "").replace(/^"|"$/g, "");
}

async function redirectToLatest(req: Request, bucket: R2Bucket, target: string): Promise<Response> {
  if (!(DOWNLOAD_TARGETS as readonly string[]).includes(target)) return notFound();
  const obj = await bucket.get("updates/downloads.json");
  if (!obj) return notFound();
  let file: unknown;
  try {
    file = ((await obj.json()) as { files?: Record<string, unknown> }).files?.[target];
  } catch {
    return notFound();
  }
  if (typeof file !== "string" || !FILE_NAME.test(file)) return notFound();
  return new Response(null, {
    status: 302,
    headers: { location: new URL(`${UPDATES}${encodeURIComponent(file)}`, req.url).toString(), "cache-control": NO_STORE },
  });
}
