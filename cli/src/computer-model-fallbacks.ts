/**
 * `opencomputer computer model-fallbacks` (work 164): the organization's
 * ordered model fallbacks per provider. Members without a subscription of
 * their own run on the first healthy one: an API key, or (anthropic only) a
 * Claude subscription's setup token. Admins change them; only the last four
 * characters of a value ever come back.
 */

import { CLIError } from "./errors.js";
import { ORG_KEY_PROVIDERS, type OrgKeyProvider } from "./computer-model-key.js";

export type OrgFallbackKind = "api_key" | "subscription";

export interface OrgFallback {
  id: string;
  kind: OrgFallbackKind;
  label: string;
  last4: string;
  addedBy?: string;
  setAt: string;
  health: "serving" | "standby" | "limited" | "invalid";
  limitedUntil?: string;
}

export type OrgFallbacks = Record<OrgKeyProvider, OrgFallback[]>;

export const COMPUTER_MODEL_FALLBACKS_USAGE =
  "Use `opencomputer computer model-fallbacks list`, `add --provider anthropic|openai [--kind api_key|subscription] [--label <name>] [--value-stdin]`, `move <id> --to <position>`, `rename <id> --label <name>` or `remove <id>`.";

export function orgFallbackKind(value: string | undefined): OrgFallbackKind {
  if (value === undefined || value === "api_key" || value === "key") return "api_key";
  if (value === "subscription" || value === "sub") return "subscription";
  throw new CLIError(
    "kind_invalid",
    `Unknown kind ${value}: use api_key or subscription.`,
    COMPUTER_MODEL_FALLBACKS_USAGE,
  );
}

/** `ids` with `id` moved to 1-based `to`, clamped to the list. */
export function movedOrder(ids: readonly string[], id: string, to: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0)
    throw new CLIError("fallback_unknown", `No fallback ${id}.`, COMPUTER_MODEL_FALLBACKS_USAGE);
  const next = ids.filter((other) => other !== id);
  next.splice(Math.min(Math.max(to, 1), ids.length) - 1, 0, id);
  return next;
}

const NAMES: Record<OrgKeyProvider, string> = {
  anthropic: "Claude Code (anthropic)",
  openai: "Codex (openai)",
};

const HEALTH: Record<OrgFallback["health"], string> = {
  serving: "serving now",
  standby: "standby",
  limited: "rate-limited",
  invalid: "rejected",
};

/** One block per provider, in order; never more of a value than its last four. */
export function formatOrgFallbacks(fallbacks: OrgFallbacks): string {
  return ORG_KEY_PROVIDERS.map((provider) => {
    const list = fallbacks[provider];
    const lines = list.length
      ? list.map((f, index) => {
          const what = f.kind === "subscription" ? "subscription" : "API key";
          const health =
            f.health === "limited" && f.limitedUntil
              ? `${HEALTH.limited} until ${f.limitedUntil}`
              : HEALTH[f.health];
          return `  ${index + 1}. ${f.label} (${what} …${f.last4}) ${health}  ${f.id}\n`;
        })
      : ["  none\n"];
    return `${NAMES[provider]}:\n${lines.join("")}`;
  }).join("");
}
