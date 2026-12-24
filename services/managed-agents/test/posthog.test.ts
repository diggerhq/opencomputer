import { afterEach, describe, expect, it, vi } from "vitest";
import { capturePostHog, postHogCapture } from "../src/telemetry/posthog.js";

describe("PostHog capture", () => {
  afterEach(() => vi.restoreAllMocks());

  it("groups the event by organization and skips a person profile when asked", () => {
    expect(postHogCapture("phc_test", {
      event: "session.created",
      distinctId: "user_1",
      orgId: "org_1",
      person: true,
      properties: { surface: "web" },
    }, 1_700_000_000_000)).toMatchObject({
      api_key: "phc_test",
      event: "session.created",
      distinct_id: "user_1",
      properties: { surface: "web", org_id: "org_1", $groups: { organization: "org_1" } },
    });
    const org = postHogCapture("phc_test", {
      event: "session.created",
      distinctId: "org:org_1",
      orgId: "org_1",
      person: false,
      properties: { surface: "automation" },
    });
    expect(org.properties).toMatchObject({ $process_person_profile: false, $groups: { organization: "org_1" } });
  });

  it("sends one capture when configured and nothing otherwise, and never throws", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    await capturePostHog({}, { event: "slack.installed", distinctId: "user_1", orgId: "org_1", person: true, properties: {} });
    expect(fetchMock).not.toHaveBeenCalled();

    await capturePostHog(
      { POSTHOG_PROJECT_TOKEN: "phc_test", POSTHOG_HOST: "https://ph.test/" },
      { event: "slack.installed", distinctId: "user_1", orgId: "org_1", person: true, properties: { workspace: "T1" } },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://ph.test/i/v0/e/");
    expect(JSON.parse(String(init?.body))).toMatchObject({ event: "slack.installed", properties: { workspace: "T1", org_id: "org_1" } });

    fetchMock.mockRejectedValue(new Error("down"));
    await expect(capturePostHog(
      { POSTHOG_PROJECT_TOKEN: "phc_test" },
      { event: "slack.installed", distinctId: "user_1", orgId: "org_1", person: true, properties: {} },
    )).resolves.toBeUndefined();
  });
});
