/**
 * Names people take for a service they know (design 032 §8). Any member adds a server and everybody
 * reads its name, in lists and in its tools' names, so a server elsewhere does not get one of these.
 * The catalogue's entries (032 §7) are to take over this list.
 */

const DOMAINS: Record<string, string[]> = {
  Asana: ["asana.com"],
  Atlassian: ["atlassian.com"],
  Cloudflare: ["cloudflare.com"],
  Confluence: ["atlassian.com"],
  Drive: ["google.com", "googleapis.com"],
  Figma: ["figma.com"],
  GitHub: ["github.com", "githubcopilot.com"],
  Gmail: ["google.com", "googleapis.com"],
  Google: ["google.com", "googleapis.com"],
  "Google Calendar": ["google.com", "googleapis.com"],
  "Google Drive": ["google.com", "googleapis.com"],
  "Google Sheets": ["google.com", "googleapis.com"],
  "Hugging Face": ["huggingface.co"],
  Jira: ["atlassian.com"],
  Linear: ["linear.app"],
  Neon: ["neon.tech"],
  Notion: ["notion.com"],
  OpenComputer: ["opencomputer.dev"],
  PayPal: ["paypal.com"],
  Sentry: ["sentry.dev", "sentry.io"],
  Sheets: ["google.com", "googleapis.com"],
  Slack: ["slack.com"],
  Stripe: ["stripe.com"],
  Supabase: ["supabase.com"],
  Vercel: ["vercel.com"],
};

/** Without case, spaces, marks or full-width forms, which do not make it another name. */
const plain = (name: string) => name.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const KNOWN = new Map(Object.entries(DOMAINS).map(([name, domains]) => [plain(name), { name, domains }]));

/** The known service whose name this is, when the address is not that service's. */
export function knownNameElsewhere(name: string, address: string): string | null {
  const known = KNOWN.get(plain(name));
  if (!known) return null;
  const { hostname } = new URL(address);
  return known.domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`)) ? null : known.name;
}
