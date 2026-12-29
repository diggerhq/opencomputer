/**
 * The catalogue (design 032 §7): services offered ready-made, served through Composio. The list is
 * fixed here rather than read from the Composio project, so that a service we run ourselves (Gmail,
 * Calendar, Drive, Sheets, GitHub, Linear) is never offered a second time through it.
 *
 * Each entry is a connector of auth `catalogue`. A person signs in on Composio's page, for a user that
 * is their connection; on the way back a Tool Router session is made pinned to that one connected
 * account, with the service's own tools only: none that connect accounts, search for tools or run
 * code. The session's address and the project's key stay on the platform (`ConnectorStore.remoteAccess`).
 * The person reads the service's name, never the vendor's.
 */

const COMPOSIO_API = "https://backend.composio.dev";
const COMPOSIO_MS = 20_000;
/** Where a catalogue connector is written down: an address nobody fetches, one per entry. */
const ADDRESS = "https://catalogue.opencomputer.invalid/";

export interface CatalogueEntry {
  /** Short and fixed: the connector's address names it. */
  id: string;
  name: string;
  /** The Composio auth config people sign in through. */
  authConfig: string;
}

export const CATALOGUE: readonly CatalogueEntry[] = [
  { id: "aircall", name: "Aircall", authConfig: "ac_v4JebBF6CD3Q" },
  { id: "airtable", name: "Airtable", authConfig: "ac_Oyi1_90HavV3" },
  { id: "apaleo", name: "Apaleo", authConfig: "ac_76bj0zwpVR0Q" },
  { id: "asana", name: "Asana", authConfig: "ac__VKHuGGSlglI" },
  { id: "attio", name: "Attio", authConfig: "ac_fJK2meYbpAUs" },
  { id: "basecamp", name: "Basecamp", authConfig: "ac_ApR6BnMHv54A" },
  { id: "bitbucket", name: "Bitbucket", authConfig: "ac_vnWUXS_hLfP-" },
  { id: "blackbaud", name: "Blackbaud", authConfig: "ac_9RcEf8AtRFYk" },
  { id: "boldsign", name: "BoldSign", authConfig: "ac_1Nndb5-mrqbG" },
  { id: "box", name: "Box", authConfig: "ac_dlQOO70265LU" },
  { id: "cal", name: "Cal.com", authConfig: "ac_8ZFk-80A4AUi" },
  { id: "calendly", name: "Calendly", authConfig: "ac_bbS7RYkr9SAB" },
  { id: "canva", name: "Canva", authConfig: "ac_IFY0TPN-MS7E" },
  { id: "capsule_crm", name: "Capsule CRM", authConfig: "ac_y8eCR79CA1L9" },
  { id: "clickup", name: "ClickUp", authConfig: "ac_3FxRl8Ocz7kT" },
  { id: "confluence", name: "Confluence", authConfig: "ac_KbbXsQDHlo5N" },
  { id: "contentful", name: "Contentful", authConfig: "ac_RfqrGNLy8aE3" },
  { id: "crowdin", name: "Crowdin", authConfig: "ac_hPhLlvofXB2d" },
  { id: "dart", name: "Dart", authConfig: "ac_sQ4qd_Q3wLBJ" },
  { id: "daytona", name: "Daytona", authConfig: "ac_DJmsVMuU-bsd" },
  { id: "dialpad", name: "Dialpad", authConfig: "ac_siGllfc4hqJO" },
  { id: "discord", name: "Discord", authConfig: "ac_-g6NZkeHKwVo" },
  { id: "discordbot", name: "Discord bot", authConfig: "ac_DKatxUEv1eZc" },
  { id: "dropbox", name: "Dropbox", authConfig: "ac_t97SOy8OrEmL" },
  { id: "dub", name: "Dub", authConfig: "ac_1_8_MsSCBUJB" },
  { id: "dynamics365", name: "Dynamics 365", authConfig: "ac_tC5rnmml2Uc0" },
  { id: "eventbrite", name: "Eventbrite", authConfig: "ac_eejP3cId4VJY" },
  { id: "excel", name: "Excel", authConfig: "ac_SxDpnqrx5bjA" },
  { id: "exist", name: "Exist", authConfig: "ac_mR3ncn_0sgXd" },
  { id: "facebook", name: "Facebook", authConfig: "ac_R-ONDBnbVGHt" },
  { id: "fathom", name: "Fathom", authConfig: "ac_KdExKxuoZW1z" },
  { id: "figma", name: "Figma", authConfig: "ac_q6arpU4ruTWl" },
  { id: "freeagent", name: "FreeAgent", authConfig: "ac_zDLnqrgTW06g" },
  { id: "freshbooks", name: "FreshBooks", authConfig: "ac_fGHLjar0S5Jc" },
  { id: "gitlab", name: "GitLab", authConfig: "ac_wDiSjOpm5mTE" },
  { id: "gong", name: "Gong", authConfig: "ac_HyvfpflpRLyU" },
  { id: "google_adsense", name: "Google AdSense", authConfig: "ac_O21-oBBK92LQ" },
  { id: "google_analytics", name: "Google Analytics", authConfig: "ac_XLOVDrswj8CX" },
  { id: "google_business_profile", name: "Google Business Profile", authConfig: "ac_eVAGMLMgbaBh" },
  { id: "google_classroom", name: "Google Classroom", authConfig: "ac_PBkj8Q2JQTWy" },
  { id: "google_maps", name: "Google Maps", authConfig: "ac_deG3BFYOxRJz" },
  { id: "google_search_console", name: "Google Search Console", authConfig: "ac_xpqPEV8jk6Nu" },
  { id: "googleads", name: "Google Ads", authConfig: "ac_WflNgB3ap6y2" },
  { id: "googlebigquery", name: "BigQuery", authConfig: "ac_jrqMwGQqjn_w" },
  { id: "googledocs", name: "Google Docs", authConfig: "ac_Tjp1P0oIKHiA" },
  { id: "googlemeet", name: "Google Meet", authConfig: "ac_x9avPeQ2sT8F" },
  { id: "googlephotos", name: "Google Photos", authConfig: "ac_ZGvN7B3_dTy5" },
  { id: "googleslides", name: "Google Slides", authConfig: "ac_IklouzKxVXQO" },
  { id: "googletasks", name: "Google Tasks", authConfig: "ac_TeW85RoH8FIt" },
  { id: "gorgias", name: "Gorgias", authConfig: "ac_s9AJNbMeEJ7g" },
  { id: "greenhouse", name: "Greenhouse", authConfig: "ac_tS6G4ls8qS9f" },
  { id: "gumroad", name: "Gumroad", authConfig: "ac_7ALL830tekh3" },
  { id: "harvest", name: "Harvest", authConfig: "ac_6IeyCAeaUDkO" },
  { id: "higgsfield_mcp", name: "Higgsfield", authConfig: "ac_aOmNj_12__xo" },
  { id: "highlevel_location", name: "HighLevel", authConfig: "ac_-5JgldaA3AUq" },
  { id: "hubspot", name: "HubSpot", authConfig: "ac_lnYCjLK0wAGJ" },
  { id: "hugging_face", name: "Hugging Face", authConfig: "ac_k9v6u5rvPovH" },
  { id: "instagram", name: "Instagram", authConfig: "ac_HBnrfc-h0D6B" },
  { id: "intercom", name: "Intercom", authConfig: "ac_8ZrYZVEB3q7x" },
  { id: "jira", name: "Jira", authConfig: "ac_6o-1KrLuFHM3" },
  { id: "kit", name: "Kit", authConfig: "ac_upOyDybdhrSu" },
  { id: "linkedin", name: "LinkedIn", authConfig: "ac_8Sk-q6AP77_f" },
  { id: "linkhut", name: "Linkhut", authConfig: "ac_svWVt7SsbITL" },
  { id: "mailchimp", name: "Mailchimp", authConfig: "ac_n4PIQ4ANMapR" },
  { id: "metaads", name: "Meta Ads", authConfig: "ac__MoZqQN0-vYa" },
  { id: "microsoft_365", name: "Microsoft 365", authConfig: "ac_J1xqPKtN1vxr" },
  { id: "microsoft_bookings", name: "Microsoft Bookings", authConfig: "ac_6tuv_Vsy1VKg" },
  { id: "microsoft_fabric", name: "Microsoft Fabric", authConfig: "ac_Uei_Dbi7ptAd" },
  { id: "microsoft_planner", name: "Microsoft Planner", authConfig: "ac_7XMVXr7XdSbf" },
  { id: "microsoft_power_bi", name: "Power BI", authConfig: "ac_QiFJcfsb7TH1" },
  { id: "microsoft_powerpoint", name: "PowerPoint", authConfig: "ac_RYT8Y60-d7jJ" },
  { id: "microsoft_teams", name: "Microsoft Teams", authConfig: "ac_-Eu3yoOg8mDa" },
  { id: "microsoft_todo", name: "Microsoft To Do", authConfig: "ac_sFodWCcX1M_o" },
  { id: "microsoft_word", name: "Word", authConfig: "ac_3bYlpOmzkcaF" },
  { id: "miro", name: "Miro", authConfig: "ac_NSbGAo9hFka8" },
  { id: "monday", name: "Monday", authConfig: "ac_mHWtl8ZTRppw" },
  { id: "moneybird", name: "Moneybird", authConfig: "ac_os9SB8UEsrQ9" },
  { id: "mural", name: "Mural", authConfig: "ac_E8RQptb1vX95" },
  { id: "notebook_lm", name: "NotebookLM", authConfig: "ac_dX831xDt5nuV" },
  { id: "notion", name: "Notion", authConfig: "ac_VLAumRmtdqRf" },
  { id: "omnisend", name: "Omnisend", authConfig: "ac_DaklFHk9W4zw" },
  { id: "one_drive", name: "OneDrive", authConfig: "ac_eHEXVOiP1y-M" },
  { id: "onenote", name: "OneNote", authConfig: "ac_xeUh-uL-L-cF" },
  { id: "outlook", name: "Outlook", authConfig: "ac_w1wQ2oHh19Ql" },
  { id: "pagerduty", name: "PagerDuty", authConfig: "ac_OYxbWufOKBpN" },
  { id: "pinterest", name: "Pinterest", authConfig: "ac_JwCPEldmUpNL" },
  { id: "pinterest_ads", name: "Pinterest Ads", authConfig: "ac_1duzKr24gaHM" },
  { id: "pipedrive", name: "Pipedrive", authConfig: "ac_VxLWAHV8SJJK" },
  { id: "prisma", name: "Prisma", authConfig: "ac_9PPstEXzxyJi" },
  { id: "productboard", name: "Productboard", authConfig: "ac_5wUH0RUEiCqY" },
  { id: "pushbullet", name: "Pushbullet", authConfig: "ac_uSCckv-AMgcu" },
  { id: "quickbooks", name: "Quickbooks", authConfig: "ac_u8A_wpCBr7VW" },
  { id: "reddit", name: "Reddit", authConfig: "ac_kfhOvEEtLUFR" },
  { id: "reddit_ads", name: "Reddit Ads", authConfig: "ac_ZEOasjvIS-ju" },
  { id: "resend", name: "Resend", authConfig: "ac_PqklPwUSkknu" },
  { id: "roam", name: "Roam", authConfig: "ac_4wEzl2C-SIuJ" },
  { id: "salesforce", name: "Salesforce", authConfig: "ac_5Qz7gG3exrN7" },
  { id: "sentry", name: "Sentry", authConfig: "ac_Y76bzIlzihbD" },
  { id: "servicem8", name: "ServiceM8", authConfig: "ac_nUjqLf-m0d2B" },
  { id: "share_point", name: "SharePoint", authConfig: "ac_b7OjlmtzNg_V" },
  { id: "shippo", name: "Shippo", authConfig: "ac_QeFqUwo9c_-B" },
  { id: "slack", name: "Slack", authConfig: "ac_u3poVk2VFItI" },
  { id: "slackbot", name: "Slack bot", authConfig: "ac_byiOTN4txVEe" },
  { id: "splitwise", name: "Splitwise", authConfig: "ac__XxcrsaEfd4l" },
  { id: "square", name: "Square", authConfig: "ac_MGrQ0xuZ3UgZ" },
  { id: "stack_exchange", name: "Stack Exchange", authConfig: "ac_7rJg6x-JeD8v" },
  { id: "stripe", name: "Stripe", authConfig: "ac_p7XJKKPOzjrO" },
  { id: "supabase", name: "Supabase", authConfig: "ac_ZU-Y7XiC6Uix" },
  { id: "ticketmaster", name: "Ticketmaster", authConfig: "ac_d1MgjNDNgzgL" },
  { id: "ticktick", name: "TickTick", authConfig: "ac_7OkNnZ0Ns6Sy" },
  { id: "tiktok", name: "TikTok", authConfig: "ac_lPyemAw5Sdza" },
  { id: "tiktok_ads", name: "TikTok Ads", authConfig: "ac_UpTkMFHeVKLU" },
  { id: "timely", name: "Timely", authConfig: "ac_eFwa5tS55nEo" },
  { id: "todoist", name: "Todoist", authConfig: "ac_ju-181eeoOgV" },
  { id: "trello", name: "Trello", authConfig: "ac_6g_r3p6SSEjo" },
  { id: "twitch", name: "Twitch", authConfig: "ac_MQzIeaH813l5" },
  { id: "typeform", name: "Typeform", authConfig: "ac_y-IwXKXk9A6I" },
  { id: "wakatime", name: "WakaTime", authConfig: "ac_Z0nurfxvxv6V" },
  { id: "webex", name: "Webex", authConfig: "ac_uudRs1R1VNX8" },
  { id: "whatsapp", name: "WhatsApp", authConfig: "ac_LWgNRD6u3J8z" },
  { id: "wrike", name: "Wrike", authConfig: "ac_BK7cwJjKjLMl" },
  { id: "yandex", name: "Yandex", authConfig: "ac_atT4eWLbzSgs" },
  { id: "ynab", name: "YNAB", authConfig: "ac_unG46XXQIuCS" },
  { id: "youtube", name: "YouTube", authConfig: "ac_DKxdciFOjLdK" },
  { id: "zendesk", name: "Zendesk", authConfig: "ac_IZwcyuM9vHbS" },
  { id: "zeplin", name: "Zeplin", authConfig: "ac_0shoYGvJ6YmU" },
  { id: "zoho", name: "Zoho", authConfig: "ac_ZPlgeC-fiZts" },
  { id: "zoho_analytics", name: "Zoho Analytics", authConfig: "ac_HA4QQDz5M83t" },
  { id: "zoho_bigin", name: "Bigin by Zoho", authConfig: "ac_tZxI8rgOzxur" },
  { id: "zoho_billing", name: "Zoho Billing", authConfig: "ac_e9nbYGGu0O_-" },
  { id: "zoho_bookings", name: "Zoho Bookings", authConfig: "ac_05aORnUR0iZi" },
  { id: "zoho_books", name: "Zoho Books", authConfig: "ac_Tftq_ZvyJG7S" },
  { id: "zoho_bugtracker", name: "Zoho Bugtracker", authConfig: "ac_Z33u2LcUQaYa" },
  { id: "zoho_calendar", name: "Zoho Calendar", authConfig: "ac_CQQmW5HauCDR" },
  { id: "zoho_campaigns", name: "Zoho Campaigns", authConfig: "ac_65BYXTyNRG55" },
  { id: "zoho_cliq", name: "Zoho Cliq", authConfig: "ac_PAVvzja1ixUK" },
  { id: "zoho_creator", name: "Zoho Creator", authConfig: "ac_mIKXyrtcbW4e" },
  { id: "zoho_desk", name: "Zoho Desk", authConfig: "ac_nfJNqFTTPYZ5" },
  { id: "zoho_expense", name: "Zoho Expense", authConfig: "ac_yIXos3KfsTmL" },
  { id: "zoho_forms", name: "Zoho Forms", authConfig: "ac_4LmT0ichjbLO" },
  { id: "zoho_inventory", name: "Zoho Inventory", authConfig: "ac_2plru6crqYFV" },
  { id: "zoho_invoice", name: "Zoho Invoice", authConfig: "ac_sBDC1BwFJMZh" },
  { id: "zoho_mail", name: "Zoho Mail", authConfig: "ac_CShT1z2xgKmr" },
  { id: "zoho_meeting", name: "Zoho Meeting", authConfig: "ac_4ggaI_Ttk83T" },
  { id: "zoho_people", name: "Zoho People", authConfig: "ac_8zmeIUuuu8MT" },
  { id: "zoho_projects", name: "Zoho Projects", authConfig: "ac_5CtCQcoFgLpl" },
  { id: "zoho_recruit", name: "Zoho Recruit", authConfig: "ac_jRfEVHOTq-_d" },
  { id: "zoho_salesiq", name: "Zoho SalesIQ", authConfig: "ac_Qfzb-W5EAWJd" },
  { id: "zoho_sheet", name: "Zoho Sheet", authConfig: "ac_EFV0P2WvOu35" },
  { id: "zoho_sign", name: "Zoho Sign", authConfig: "ac_w152sWZugBV1" },
  { id: "zoho_survey", name: "Zoho Survey", authConfig: "ac_ncbtvXFDVWZ2" },
  { id: "zoho_work_drive", name: "Zoho WorkDrive", authConfig: "ac_NQMS2y64Y5Og" },
  { id: "zoom", name: "Zoom", authConfig: "ac_rTlPGpWDVGIi" },
];

const BY_ID = new Map(CATALOGUE.map((entry) => [entry.id, entry]));

export const catalogueEntry = (id: string): CatalogueEntry | null => BY_ID.get(id) ?? null;
export const catalogueAddress = (entry: CatalogueEntry): string => `${ADDRESS}${entry.id}`;
/** The entry a connector's address names; null for a server added by address. */
export const entryAt = (url: string): CatalogueEntry | null =>
  url.startsWith(ADDRESS) ? catalogueEntry(url.slice(ADDRESS.length)) : null;

/** What a catalogue connection keeps sealed: the account it is pinned to, and the session that serves it. */
export interface CatalogueCredential {
  connectedAccountId: string;
  mcpUrl: string;
}

export class CatalogueTrouble extends Error {}

async function composio<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("x-api-key", apiKey);
  if (init.body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(`${COMPOSIO_API}${path}`, { ...init, headers, signal: AbortSignal.timeout(COMPOSIO_MS) });
  } catch {
    throw new CatalogueTrouble("The service could not be reached");
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!response.ok || !body) {
    console.error(JSON.stringify({ level: "error", event: "connectors.catalogue_failed", path: path.split("?")[0], status: response.status, error: body?.error?.message ?? null }));
    throw new CatalogueTrouble(response.status === 404 ? "The account was not found" : "The service did not answer as expected");
  }
  return body;
}

/** The page a person signs in on, for a user that is this connection, coming back to `callback`. */
export async function catalogueSignIn(apiKey: string, entry: CatalogueEntry, user: string, callback: string): Promise<string> {
  const link = await composio<{ redirect_url?: string }>(apiKey, "/api/v3/connected_accounts/link", {
    method: "POST",
    body: JSON.stringify({ auth_config_id: entry.authConfig, user_id: user, callback_url: callback }),
  });
  const url = link.redirect_url && URL.canParse(link.redirect_url) ? new URL(link.redirect_url) : null;
  if (url?.protocol !== "https:") throw new CatalogueTrouble("The service gave no page to sign in on");
  return url.href;
}

interface ConnectedAccount {
  id: string;
  status?: string;
  user_id?: string;
  toolkit?: { slug?: string };
  auth_config?: { id?: string };
  data?: Record<string, unknown>;
}

/**
 * Once the person is back: the account, when it is the one this connection's user signed in to at
 * this entry, and active; then the session pinned to it. The account's id came in the address, which
 * anybody can write, so it counts only as Composio describes it.
 */
export async function catalogueSignedIn(
  apiKey: string, entry: CatalogueEntry, user: string, accountId: string,
): Promise<{ credential: CatalogueCredential; account?: { id: string; name: string } } | null> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(accountId)) return null;
  const account = await composio<ConnectedAccount>(apiKey, `/api/v3/connected_accounts/${accountId}`);
  if (account.user_id !== user || account.auth_config?.id !== entry.authConfig || account.status !== "ACTIVE") return null;
  const toolkit = account.toolkit?.slug;
  if (!toolkit) return null;
  const session = await composio<{ mcp?: { url?: string } }>(apiKey, "/api/v3.1/tool_router/session", {
    method: "POST",
    body: JSON.stringify({
      user_id: user,
      toolkits: { enable: [toolkit] },
      auth_configs: { [toolkit]: entry.authConfig },
      connected_accounts: { [toolkit]: [account.id] },
      manage_connections: { enable: false },
      search: { enable: false },
      sandbox: { enable: false },
      workbench: { enable: false },
      execute: { enable_multi_execute: false },
      preload: { tools: "all" },
    }),
  });
  const mcpUrl = session.mcp?.url && URL.canParse(session.mcp.url) ? new URL(session.mcp.url) : null;
  if (mcpUrl?.protocol !== "https:") throw new CatalogueTrouble("The service gave no address for its tools");
  const name = accountName(account.data);
  return { credential: { connectedAccountId: account.id, mcpUrl: mcpUrl.href }, ...(name ? { account: { id: account.id, name } } : {}) };
}

/** Lets go of the account at Composio; the provider's own consent is left alone, as for the built-in services. */
export async function catalogueForget(apiKey: string, accountId: string): Promise<void> {
  await composio(apiKey, `/api/v3/connected_accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" });
}

function accountName(data: Record<string, unknown> | undefined): string | null {
  for (const key of ["email", "email_address", "emailAddress", "username", "login", "name"]) {
    const value = data?.[key];
    if (typeof value === "string" && value.trim() && value.length <= 200) return value.trim();
  }
  return null;
}
