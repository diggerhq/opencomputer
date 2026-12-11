// The oc-ci service's log (work 168): one JSON object per line on stdout, so
// journald keeps it and `journalctl -u oc-ci -o cat | jq` reads it.
//
//   {"ts":"2026-12-11T10:00:00.000Z","level":"info","event":"clone.running","jobId":"123","index":0}
//
// Invariant: no JIT config is ever a field (clone.ts and control.ts pass job
// ids, sizes, indexes, timings and errors only).

export type Level = 'info' | 'warn' | 'error';
export type Fields = Record<string, unknown>;
export type Logger = (level: Level, event: string, fields?: Fields) => void;

export const jsonLine = (level: Level, event: string, fields: Fields = {}, now = new Date()) =>
  JSON.stringify({ ts: now.toISOString(), level, event, ...fields });

export const ciLog: Logger = (level, event, fields) => {
  const line = jsonLine(level, event, fields);
  if (level === 'info') console.log(line);
  else console.error(line);
};

export const errMsg = (e: unknown) => String((e as Error)?.message ?? e);
