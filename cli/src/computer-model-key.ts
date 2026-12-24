/**
 * `opencomputer computer model-key`: the organization's model API keys on its
 * computer. Members without a subscription of their own run on them, Claude
 * Code threads on the Anthropic key and Codex threads on the OpenAI key. Only
 * an admin can set or remove one; only its last four characters come back.
 */

import { CLIError } from "./errors.js";

export const ORG_KEY_PROVIDERS = ["anthropic", "openai"] as const;
export type OrgKeyProvider = (typeof ORG_KEY_PROVIDERS)[number];

export type OrgModelKey =
  { set: false } | { set: true; last4: string; setAt: string };

export const COMPUTER_MODEL_KEY_USAGE =
  "Use `opencomputer computer model-key show` or `opencomputer computer model-key set|remove --provider anthropic|openai [--value-stdin]`.";

export function orgKeyProvider(value: string | undefined): OrgKeyProvider {
  if (value === undefined)
    throw new CLIError(
      "provider_required",
      "Name the key with --provider anthropic|openai.",
      COMPUTER_MODEL_KEY_USAGE,
    );
  if (!(ORG_KEY_PROVIDERS as readonly string[]).includes(value))
    throw new CLIError(
      "provider_invalid",
      `Unknown provider ${value}: use anthropic or openai.`,
      COMPUTER_MODEL_KEY_USAGE,
    );
  return value as OrgKeyProvider;
}

const NAMES: Record<OrgKeyProvider, string> = {
  anthropic: "Anthropic (Claude Code threads)",
  openai: "OpenAI (Codex threads)",
};

/** One line per provider; never more of a key than its last four. */
export function formatOrgModelKeys(
  keys: Record<OrgKeyProvider, OrgModelKey>,
): string {
  return ORG_KEY_PROVIDERS.map((provider) => {
    const key = keys[provider];
    return `${NAMES[provider]}: ${key.set ? `set, ending …${key.last4} (since ${key.setAt})` : "not set"}\n`;
  }).join("");
}
