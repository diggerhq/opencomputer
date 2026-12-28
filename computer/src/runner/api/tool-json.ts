// How much of a tool's input or output an event carries inline.

export const TOOL_JSON_MAX = 64 * 1024;

/** `v` as an event carries it: as it is, or the start of its JSON when that is past the limit. */
export const clip = (v: unknown): { value: unknown; truncated: boolean } => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  return s.length <= TOOL_JSON_MAX ? { value: v ?? null, truncated: false } : { value: s.slice(0, TOOL_JSON_MAX), truncated: true };
};
