// A session's title from its first input.

/** The first 80 characters of an input's first line, as today's `POST /sessions` titles a session; without the `Task:` label a runner before work 177 put on a thread it started. */
export function titleFrom(input: string): string {
  const line = (input.trim().split("\n")[0] ?? "").replace(/^Task:\s*/, "");
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || "Untitled";
}
