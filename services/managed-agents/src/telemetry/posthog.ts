// Product analytics (PostHog). Tinybird keeps the operational traces; this is the
// funnel: one capture per product event, ids and scalars only. Off unless
// POSTHOG_PROJECT_TOKEN is set. Never throws into the caller.

const DEFAULT_HOST = "https://us.i.posthog.com";
const TIMEOUT_MS = 2_000;

export interface PostHogCapture {
  event: string;
  distinctId: string;
  orgId: string;
  /** False for an org-scoped event (no person): PostHog will not open a profile. */
  person: boolean;
  properties: Record<string, string | number | boolean>;
}

/** The capture body. `$groups.organization` is the org, so group funnels work
 * even when `distinct_id` is a person or `org:<id>`. */
export function postHogCapture(token: string, input: PostHogCapture, now = Date.now()): Record<string, unknown> {
  return {
    api_key: token,
    event: input.event,
    distinct_id: input.distinctId,
    timestamp: new Date(now).toISOString(),
    properties: {
      ...input.properties,
      org_id: input.orgId,
      $groups: { organization: input.orgId },
      ...(input.person ? {} : { $process_person_profile: false }),
    },
  };
}

function setting(env: object, key: string): string {
  const value = (env as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
}

export async function capturePostHog(env: object, input: PostHogCapture, now = Date.now()): Promise<void> {
  const token = setting(env, "POSTHOG_PROJECT_TOKEN");
  if (!token || !input.orgId || !input.distinctId) return;
  const host = setting(env, "POSTHOG_HOST") || DEFAULT_HOST;
  try {
    const res = await fetch(`${host.replace(/\/+$/, "")}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(postHogCapture(token, input, now)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
  } catch {
    // Telemetry never fails the action it describes.
  }
}
