/** The headers MCP 2026-07-28 repeats a call's name and marked arguments in. */

import type { ToolDefinition } from "./contract.js";

type Schema = Record<string, unknown>;

const isObject = (value: unknown): value is Schema => !!value && typeof value === "object" && !Array.isArray(value);
const MARK = "x-mcp-header";
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** For one call's marked arguments together: servers and proxies refuse a request with more. */
const MAX_PARAMETER_HEADERS = 8 * 1024;

export class HeadersTooLarge extends Error {}

export function headerValue(value: string): string {
  const plain = /^[\x20-\x7e\t]*$/.test(value) && value === value.trim() && !/^=\?base64\?.*\?=$/.test(value);
  if (plain) return value;
  return `=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode(value)))}?=`;
}

export function readHeaderValue(value: string): string | null {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  if (encoded === undefined) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Marked parameters by the chain of `properties` that leads to each; null when a mark breaks the rules. */
function markedParameters(definition: ToolDefinition): Array<{ header: string; path: string[] }> | null {
  const found: Array<{ header: string; path: string[] }> = [];
  const names = new Set<string>();
  const reachable = new Set<unknown>();
  const visit = (schema: unknown, path: string[]) => {
    if (!isObject(schema)) return;
    reachable.add(schema);
    if (MARK in schema) found.push({ header: String(schema[MARK]), path });
    if (isObject(schema.properties)) for (const [name, child] of Object.entries(schema.properties)) visit(child, [...path, name]);
  };
  visit(definition.inputSchema, []);

  let valid = true;
  // `isSchema` tells a property named like the mark from the mark.
  const check = (value: unknown, isSchema: boolean) => {
    if (Array.isArray(value)) return value.forEach((item) => check(item, true));
    if (!isObject(value)) return;
    if (isSchema && MARK in value) {
      const name = value[MARK];
      if (
        !reachable.has(value) || value === definition.inputSchema || typeof name !== "string" || !TOKEN.test(name) ||
        names.has(name.toLowerCase()) || !["string", "integer", "boolean"].includes(value.type as string)
      ) {
        valid = false;
      } else names.add(name.toLowerCase());
    }
    for (const [key, child] of Object.entries(value)) {
      if (isSchema && ["default", "const", "enum", "examples"].includes(key)) continue;
      check(child, !(isSchema && ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key)));
    }
  };
  check(definition.inputSchema, true);
  return valid ? found : null;
}

/** A client must leave out a tool that marks its parameters wrongly. */
export function hasValidMarks(definition: ToolDefinition): boolean {
  return markedParameters(definition) !== null;
}

export function parameterHeaders(definition: ToolDefinition, args: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {};
  let left = MAX_PARAMETER_HEADERS;
  for (const { header, path } of markedParameters(definition) ?? []) {
    const value = path.reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), args);
    if (value === undefined || value === null || typeof value === "object") continue;
    const text = String(value);
    // Before it is encoded, which a long one would not survive.
    if (text.length <= left) headers[`Mcp-Param-${header}`] = headerValue(text);
    left -= headers[`Mcp-Param-${header}`]?.length ?? Infinity;
    if (left < 0) throw new HeadersTooLarge(`The argument ${path.join(".")} is too long for this tool`);
  }
  return headers;
}

/** The input schema as a session is given it: the platform does the mirroring, so the marks are noise. */
export function withoutMarks(schema: unknown, isSchema = true): unknown {
  if (Array.isArray(schema)) return schema.map((item) => withoutMarks(item));
  if (!isObject(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !(isSchema && key === MARK))
      .map(([key, child]) => [key, withoutMarks(child, !(isSchema && key === "properties"))]),
  );
}
