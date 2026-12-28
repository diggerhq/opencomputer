// Where a request's change was made: the runner's headers.

/** Where the agent's tool call is in its log (design 026 5.1): the runner's headers. Org believes them only of an agent, about its own session. */
export function anchorOf(request: Request): { anchor: { turn?: string; call?: string; seq?: number } } | null {
  const text = (name: string) => {
    const v = request.headers.get(name)?.trim();
    return v && v.length <= 128 ? v : undefined;
  };
  const turn = text("x-oc-turn");
  const call = text("x-oc-call");
  // An empty header is an absent one: Number("") is 0, and seq 0 is a place in the log.
  const raw = request.headers.get("x-oc-seq")?.trim();
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const seq = Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  if (turn === undefined && call === undefined && seq === undefined) return null;
  return { anchor: { ...(turn !== undefined ? { turn } : {}), ...(call !== undefined ? { call } : {}), ...(seq !== undefined ? { seq } : {}) } };
}
