# Product analytics events

Internal catalog of the PostHog events that measure the OpenComputer funnel.
This page is not part of the public docs.

Tinybird still receives operational traces (`session_create.*`, billing lines).
PostHog is the funnel: one named event per step, ids and low-cardinality
tokens only. Prompts, emails, tokens, amounts tied to a card, channel names,
and repository names are not properties.

The web app calls `posthog.identify` with the user id and `posthog.group('organization', orgId)`
after `/me` resolves. Server captures set `org_id` and `$groups.organization`
to the same org id. Usage events that have no user keep `distinct_id` `org:<org_id>`
and `$process_person_profile: false`, and still carry the organization group, so
a group funnel and a person funnel can both be built.

`distinct_id` on a server event is the dashboard user id when the edge has one
(the same id the web app identifies). A Slack caller who is not linked stays
`slack:<team>:<user>` or their member id. An agent-started thread is
`org:<org_id>` with no person profile. Group funnels do not depend on that id.

## Acquisition and billing

| Event                                                                                          | When it fires                                                    | Properties                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signed_up`                                                                                    | Once, when a new user finishes browser or CLI signup.            | `channel`, `client` (`web` \| `cli`), `work_email` (true when the domain is not a mailbox provider; the address is not sent), `org_id`, UTM fields and `auth_method` / `plan_intent` when present, booleans for click ids. |
| `billing.checkout_opened`                                                                      | A Pro or Max checkout is created.                                | `plan` (`pro` \| `max`), `from` (`paywall` \| `warning` \| `billing_page` \| `signup`), `promo` when a deal is attached, `campaign` from the request or the signup's `utm_campaign`.                                       |
| `billing.plan_changed`                                                                         | The org's usage plan actually moves.                             | `from`, `to`, `kind` (`trial_converted` \| `upgrade` \| `downgrade` \| `cancel` \| `lapsed`), `campaign` from the org owner's signup, `promo` when a pending or active claim exists and the new plan is paid.              |
| `billing.work_minutes_recorded`, `billing.first_work_minute`, and the other `billing.*` events | Unchanged. Each one carries `org_id` and the organization group. | Existing scalars (`minutes`, `surface`, `plan`, …).                                                                                                                                                                        |

`work_email` answers whether signups are company accounts. `promo` and `campaign`
answer whether a deal or an acquisition campaign reaches paid Pro.

## Sessions

| Event                     | When it fires                                                                                                                                                                                                                                                                                                 | Properties                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.created`         | Org inserts a session that is not an idempotent replay. Web, Slack, CLI, API, and agent-started threads all pass through this create.                                                                                                                                                                         | `surface` (`web` \| `slack` \| `cli` \| `api` \| `automation`), `session_id`, `org_id`, `is_first_session_for_user`, `is_first_session_for_org`, `session_index_for_user` (1-based, includes this row), `has_repo` (the org has a knowledge repository), `prompt_source`, `template` when the create named a short template token. |
| `first_session_completed` | The first time this browser shows one of the signed-in user's completed sessions. The post-session upsell card is not required: a trial, a paid plan, a halted org, and a hidden card all count. The computer thread fires it for the owner's thread; the session page fires it whenever `completed` is true. | `sessionId`, `usagePlan` when the page knows it.                                                                                                                                                                                                                                                                                   |
| `onboarding.completed`    | Setup on `/computer` finishes in this visit (`web`, or `slack` when a Slack thread already exists), or the person chooses a project-onboarding path (`prompt` or `commands`). Once per path per browser.                                                                                                      | `path`, `org_id` when signed in.                                                                                                                                                                                                                                                                                                   |

`prompt_source` is `metadata.prompt_source` or `metadata.template` when that value is a short token. Otherwise it is `composer` (a start session), `slack`, `agent`, `prompt`, or `none`. The prompt text is never a property.

`surface: automation` is a thread an agent started. Repeat-session funnels that mean "the person came back" should filter to `web` and `slack`.

## Slack

| Event                 | When it fires                                                                                                 | Properties                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `slack.installed`     | Slack OAuth commit returns `connected`.                                                                       | `workspace` (Slack team id), `installer` (dashboard user id when the setup recorded one), `org_id`. |
| `slack.first_message` | The session just created is the org's first Slack-started thread (a real Slack origin, not an agent's child). | `workspace` (team id), `session_id`, `is_first_session_for_user`, `org_id`.                         |

`computer.setup.slack_clicked` remains the click. `computer.agent.linked` remains the person linking their Slack user. Neither of those is a successful install.

## Setup

These are the steps of `/computer` setup. They are not `onboarding.completed`: that event fires once when setup leaves the page. `computer.setup.agent_shown` remains the existing step-1 view; `computer.setup.step_shown` records every step, including agent.

| Event                           | When it fires                                                     | Properties                               |
| ------------------------------- | ----------------------------------------------------------------- | ---------------------------------------- |
| `computer.setup.step_shown`     | A setup step is the one on screen.                                | `step` (`agent` \| `github` \| `start`). |
| `computer.setup.github_skipped` | The person skips connecting GitHub.                               | None.                                    |
| `computer.work.suggestion_used` | A suggested first task is placed in the composer. It is not sent. | `repoConnected` (GitHub is connected).   |

## Sharing and membership

| Event                   | When it fires                                                                        | Properties                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `session.link_copied`   | Copy link on a thread or track succeeds.                                             | `target` (`thread` \| `track`), `target_id`, `org_id`.                                                               |
| `session.shared`        | Access on a session changes (`PATCH` access, or Slack `!access` / `thread.writers`). | `session_id`, `mode` (`owner` \| `org` \| `people`), `people_count`, `surface`, `org_id`. People ids are not sent.   |
| `share.opened_by_other` | Someone other than the owner opens a thread. Once per session per tab.               | `session_id`, `org_id`, `new_to_org` when `/me` has `memberSince` (true if that membership is under a day old).      |
| `member.invited`        | An invitation row is stored.                                                         | `role`, `work_email` (the invite address's domain; the address is not sent), `org_id`. `distinct_id` is the inviter. |
| `member.joined`         | A pending invitation becomes a new membership at login.                              | `role`, `new_to_org: true`, `org_id`. `distinct_id` is the person who joined.                                        |

## What each funnel question uses

- Signup to paid Pro ($20): `signed_up` → `billing.checkout_opened` (`plan = pro`) → `billing.plan_changed` (`to = pro`, `kind = trial_converted`). Break down by `work_email`, `campaign`, and `promo`.
- Repeat sessions on web and Slack: `session.created` where `surface` is `web` or `slack`, with `session_index_for_user` and `is_first_session_for_user`. `slack.first_message` is the first Slack thread; `slack.installed` is the install that makes it possible.
- Sharing with colleagues: `session.link_copied`, `session.shared`, `share.opened_by_other` (`new_to_org`), `member.invited`, `member.joined`.
