// Wrangler bundles this require as a synchronous first-use initializer. Keep
// json-render and its Zod schemas off the startup path without yielding mid-fold.
export function loadCatalog() {
  return require("@json-render/chat");
}
