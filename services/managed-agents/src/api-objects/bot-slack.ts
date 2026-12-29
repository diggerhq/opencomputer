// A published bot's own Slack app, as the API says it (design 031, sections 6.1 and 7).

export type BotSlackState = "none" | "creating" | "unknown" | "awaiting_consent" | "awaiting_approval" | "active" | "failed";

/**
 * Why an app is not made, not installed or no longer in Slack: a code, and the same in a person's words. Beside
 * `awaiting_consent` it is why the last click on Allow did not do it; another click may.
 */
export interface BotSlackFailure {
  code:
    | "app_limit_reached" | "token_expired" | "token_not_accepted" | "rate_limited" | "name_not_accepted" | "address_not_accepted" | "app_not_accepted"
    | "not_allowed" | "not_completed" | "permissions_missing" | "whole_enterprise" | "other_workspace"
    | "removed_from_slack" | "workspace_changed";
  message: string;
}

export interface BotSlack {
  attempt?: string;
  /** `unknown`: Slack did not answer, so the app may be there. No other is made until the attempt is deleted. */
  state: BotSlackState;
  /** When it came to this state. */
  since?: string;
  /** To the bot's owner, while a click in Slack is wanted: where Allow is. */
  installUrl?: string;
  failure?: BotSlackFailure;
  /** The organization's Slack workspace, where the app's token has to be from. Absent: none is connected, and no app can be made. */
  team?: { id: string; name: string };
  /** `name`: what Slack shows, which holds 35 characters. `url`: opens the app in Slack, once it is there. */
  app?: { id: string; name: string; url?: string };
}
