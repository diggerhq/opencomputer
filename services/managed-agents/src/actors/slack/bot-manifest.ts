// The Slack app a published bot is made with (design 031, 6.1 to 6.3): what it may read and hear is fixed here, as
// changing an app's scopes later takes its owner's token and another click.

const NAME_MAX = 35;

/** Why each is asked for is in design 031, 6.3. One that is added needs a click of every owner whose bot is in Slack. */
export const BOT_SCOPES = ["app_mentions:read", "channels:history", "channels:read", "chat:write", "files:read", "files:write", "im:history", "im:read", "im:write", "reactions:write", "users:read"] as const;
const EVENTS = ["app_mention", "app_uninstalled", "message.channels", "message.im", "tokens_revoked"] as const;

/** What turns text around, breaks it or hides in it. The joiners U+200C and U+200D stay: emoji and whole scripts are written with them. */
const HIDDEN = /[\p{Bidi_Control}\u00ad\u200b\u2060-\u206f\ufeff]|(?!\s)\p{Cc}/gu;
/** A letter, a digit or an emoji, and not one of the letters that show as nothing (U+3164). */
const SEEN = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

/** A bot's name as Slack takes one: on one line, at most 35 characters, and never one that shows as nothing. */
export function slackAppName(name: string): string {
  let line = name.replace(HIDDEN, "").trim().replace(/\s+/g, " ");
  if (line.length > NAME_MAX) {
    let kept = "";
    // By what a reader sees as one character: half of a joined emoji is another emoji.
    for (const { segment } of new Intl.Segmenter().segment(line)) {
      if (kept.length + segment.length > NAME_MAX - 1) break;
      kept += segment;
    }
    line = `${kept.trimEnd()}…`;
  }
  return SEEN.test(line) ? line : "Bot";
}

export function botManifest(name: string, at: { events: string; interactivity: string; redirect: string }): Record<string, unknown> {
  return {
    _metadata: { major_version: 1, minor_version: 1 },
    display_information: { name, description: "A bot your team made in OpenComputer.", background_color: "#0B1220" },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: true },
    },
    oauth_config: { redirect_urls: [at.redirect], scopes: { bot: [...BOT_SCOPES] } },
    settings: {
      event_subscriptions: { request_url: at.events, bot_events: [...EVENTS] },
      interactivity: { is_enabled: true, request_url: at.interactivity },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}
