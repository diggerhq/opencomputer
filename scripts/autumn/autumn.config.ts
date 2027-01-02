import { webhook, atmn } from "atmn";
import { features } from "./features";
import { plans } from "./plans";
import { rewards, referralPrograms } from "./rewards";

/**
 * Your catalog, as code. `atmn pull` fills the collection files from the
 * server; `atmn push` makes the server match them.
 */
export default atmn({
	features,
	plans,
	rewards,
	referralPrograms,
	settings: {},
	webhooks: [
		webhook({
			id: "ep_3FYWQbmuA0d85pjuA5UJvpNaOsq",
			env: "live",
			url: "https://app.opencomputer.dev/webhooks/autumn",
			events: [
				"balances.limit_reached",
				"balances.usage_alert_triggered",
				"billing.auto_topup_succeeded",
				"billing.updated",
			],
			description: "prod endpoint",
		}),
	],
});
