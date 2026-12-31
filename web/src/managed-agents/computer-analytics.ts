import posthog from 'posthog-js'
import { reportAgentConnected } from '@/api/client'
import { metaAgentConnected } from '@/lib/meta-pixel'
import type {
  AgentChoice,
  ComputerAgentConnect,
  SubscriptionProvider,
} from './computer-api'
import type { SetupStep } from './computer-state'

// Setup step 1 funnel on /computer (serverless-agents-ws work 081,
// "Telemetry"). Same shape as `lib/billing-onramp.ts`: one named helper per
// event. The organization is the person's PostHog group
// (`posthog.group` in `hooks/auth-provider.tsx`), so the payloads don't
// repeat it. Nothing here ever receives a token.

/** The code of a failed connect: the edge's `computer_agent_*` code, the
 * client-side format check, or `unknown` when the server was not reached. */
export type AgentFailureCode =
  | 'computer_agent_token_format'
  | (string & {})
  | 'unknown'

export function trackAgentStepShown(): void {
  posthog.capture('computer.setup.agent_shown')
}

/** Which setup step is on screen. `agent_shown` stays for the existing funnel. */
export function trackSetupStepShown(step: SetupStep): void {
  posthog.capture('computer.setup.step_shown', { step })
}

/**
 * Step 1 on a phone or tablet (handheld.ts): the handoff shown, its email
 * sent, or skipped for the usual step. Sent over shown is the handoff's
 * funnel; a later agent_connected from the same person is it working.
 */
export function trackDesktopLink(
  action: 'shown' | 'sent' | 'failed' | 'skipped',
): void {
  posthog.capture('computer.setup.desktop_link', { action })
}

export function trackGithubSkipped(): void {
  posthog.capture('computer.setup.github_skipped')
}

/** A suggested first task was put into the composer. */
export function trackSuggestionUsed(repoConnected: boolean): void {
  posthog.capture('computer.work.suggestion_used', { repoConnected })
}

/**
 * The link card (work 083): shown to someone not linked to Slack, and the
 * link landing while it is open. Linked over shown is the card's funnel.
 */
export function trackLinkShown(): void {
  posthog.capture('computer.agent.link_shown')
}

export function trackLinked(): void {
  posthog.capture('computer.agent.linked')
}

/** Fired once the server has recorded the choice, never on the click. */
export function trackAgentChosen(choice: AgentChoice): void {
  posthog.capture('computer.setup.agent_chosen', { choice })
}

/**
 * `via: 'command'`: connected with the one-command CLI (work 082);
 * `'browser'`: signed in to ChatGPT from the page.
 */
export function trackAgentConnected(props: {
  provider: SubscriptionProvider
  verified: boolean
  via: ComputerAgentConnect['via'] | 'command' | 'browser'
}): void {
  posthog.capture('computer.setup.agent_connected', props)
  // Meta too, from the browser and from the edge with the signup's click
  // ids, so a setup finished on a laptop credits the ad clicked on a phone.
  metaAgentConnected()
  void reportAgentConnected().catch(() => {})
}

export function trackAgentFailed(code: AgentFailureCode): void {
  posthog.capture('computer.setup.agent_failed', { code })
}

/**
 * The last setup step, before Slack is in: starting the first session on the
 * web is the call to action, adding Slack the quiet alternative. Clicks, not
 * outcomes: the first session landing is what finishes setup.
 */
export function trackFirstSessionStartClicked(): void {
  posthog.capture('computer.setup.start_session_clicked', { via: 'web' })
}

export function trackSetupSlackClicked(): void {
  posthog.capture('computer.setup.slack_clicked')
}
