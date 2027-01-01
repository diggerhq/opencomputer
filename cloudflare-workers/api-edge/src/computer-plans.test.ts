import { expect, it } from "vitest";
import { publicComputerAgent } from "./computer";

it("returns only safe Codex plan fields on both subscription views", () => {
  const display = { id: "initial", label: "Work", health: "ok", active: true };
  const codex = {
    provider: "codex", health: "ok", setAt: "2026-12-30T00:00:00Z",
    plans: [{ ...display, sealed: "private", accountId: "private", refreshToken: "private" }, { ...display, id: "bad" }],
  };
  const agent = publicComputerAgent({ choice: "codex", managedModel: "default", subscription: codex, subscriptions: { claude: null, codex } });
  const expected = { ...codex, plans: [display] };
  expect(agent?.subscription).toEqual(expected);
  expect(agent?.subscriptions).toEqual({ claude: null, codex: expected });
});
