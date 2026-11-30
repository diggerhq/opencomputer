// The envelope's `surface` of the computer API's events, from how the caller reached it.

export type ApiSurface = "slack" | "api" | "cli";

/** The surface of a principal's `via`, or of a session's origin type (the same values): opc is the CLI. */
export function surfaceOfVia(via: string | null | undefined): ApiSurface {
  return via === "slack" ? "slack" : via === "opc" ? "cli" : "api";
}
