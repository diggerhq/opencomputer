/**
 * A published bot's turn is refused for lack of a plan: what had nothing for it. `admission`: billing admits no turn;
 * `route`: no route was found; `provider`: the model's provider refused it for credits. Its owner's plan could not serve either.
 */
export function logBotTurnRefused(accountId: string, leg: "admission" | "route" | "provider"): void {
  console.log(JSON.stringify({ level: "info", event: "computer.bot_turn_refused", accountId, leg }));
}
