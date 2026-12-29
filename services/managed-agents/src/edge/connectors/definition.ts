/**
 * What identifies a tool's definition (design 032 §4, §6): the digest a person's approval and a
 * grant to others name, and the alias a model calls it by. Both are kept for good, so neither the
 * canonical form nor the alias's shape can change under what is stored.
 */

import type { ToolDefinition } from "./contract.js";

/** The harness puts `mcp__<server>__` before it and cuts at 128. */
export const ALIAS_MAX = 96;
const SUFFIX_MIN = 6;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** JSON with every object's keys in code-unit order, so a server's key order is not a change. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const fields = Object.keys(object).filter((key) => object[key] !== undefined).sort();
    return `{${fields.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** `sha256:<hex>` of the whole definition. */
export async function definitionDigest(definition: ToolDefinition): Promise<string> {
  const bytes = await sha256(canonicalJson(definition));
  return `sha256:${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** ASCII letters, digits and single underscores; two in a row would read as the harness's separator. */
export function nameStem(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** The aliases to try for a definition, in order: the first one free is its own for good. */
export async function aliasCandidates(input: {
  connectionId: string;
  machineName: string;
  tool: string;
  digest: string;
}): Promise<string[]> {
  const bytes = await sha256([input.connectionId, input.tool, input.digest].join("\n"));
  const suffix = [...bytes].map((byte) => BASE32[byte & 31]).join("");
  const stem = nameStem(`${input.machineName}_${input.tool}`);
  return Array.from({ length: suffix.length - SUFFIX_MIN + 1 }, (_, extra) => {
    const length = SUFFIX_MIN + extra;
    return `${stem.slice(0, ALIAS_MAX - length - 1).replace(/_+$/, "")}_${suffix.slice(0, length)}`;
  });
}
