// The modal behind a session's `Access` button (work 112): who drives the session, and for its owner the
// form that changes it. Pure: Block Kit out, a submission in; the Slack actor opens it and sets `thread.writers`.

import type { SubmittedView } from "../../slack-api/web-api.js";
import { joinPeople, mention, stateText } from "./access.js";

export const ACCESS_VIEW = "access";
/** Org takes 100 writers, the owner among them. */
const MAX_PEOPLE = 99;

const plain = (text: string) => ({ type: "plain_text", text });
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });
const isSlackId = (who: string) => /^[UW][A-Z0-9]+$/.test(who);

/** For someone who may not change it: the state line, nothing to submit. `writers` as `stateText` takes them. */
export function readOnlyView(owner: string, writers: "members" | string[]): Record<string, unknown> {
  return { type: "modal", callback_id: ACCESS_VIEW, title: plain("Session access"), close: plain("Close"), blocks: [section(stateText(owner, writers))] };
}

/** For the owner. Save sets what the form shows, so a writer the picker cannot show (no linked Slack account) is named above it. */
export function ownerView(sessionKey: string, owner: string, writers: "members" | string[]): Record<string, unknown> {
  const options = [
    { text: plain("Everyone in this thread"), value: "open" },
    { text: plain("Only me"), value: "owner" },
    { text: plain("Specific people"), value: "people" },
  ];
  const people = writers === "members" ? [] : writers.filter(isSlackId);
  const unshown = writers === "members" ? [] : writers.filter((who) => !isSlackId(who));
  return {
    type: "modal",
    callback_id: ACCESS_VIEW,
    private_metadata: JSON.stringify({ key: sessionKey }),
    title: plain("Session access"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      section(`This session runs as ${isSlackId(owner) ? mention(owner) : owner}: their repositories, secrets and credentials.`),
      ...(unshown.length ? [section(`${joinPeople(unshown)} can drive too, with no Slack account linked. Save removes them.`)] : []),
      {
        type: "input",
        block_id: "who",
        label: plain("Who can drive"),
        element: { type: "radio_buttons", action_id: "v", options, initial_option: options[writers === "members" ? 0 : writers.length ? 2 : 1] },
      },
      {
        type: "input",
        block_id: "people",
        optional: true,
        label: plain("People"),
        hint: plain("Used with “Specific people”. You can always drive."),
        element: { type: "multi_users_select", action_id: "v", max_selected_items: MAX_PEOPLE, ...(people.length ? { initial_users: people } : {}) },
      },
    ],
  };
}

/** The session key a submitted form carries. */
export function submittedKey(view: SubmittedView): string | undefined {
  try {
    const key: unknown = (JSON.parse(view.private_metadata ?? "") as { key?: unknown } | null)?.key;
    return typeof key === "string" ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Who the form names: everyone, or these Slack ids besides the owner; undefined when "Specific people" names nobody. */
export function submittedPeople(view: SubmittedView): "members" | string[] | undefined {
  const values = view.state?.values ?? {};
  const who = values.who?.v?.selected_option?.value;
  if (who === "open") return "members";
  if (who === "owner") return [];
  const people = values.people?.v?.selected_users ?? [];
  return who === "people" && people.length ? people : undefined;
}
