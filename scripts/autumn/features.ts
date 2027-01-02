import { feature } from "atmn";

export const features = [
	feature({
		name: "compute_4gb",
		type: "metered",
		consumable: true,
		featureId: "compute_4gb",
		internalId: "fe_3FYH0BxHVr552vrbIwG1qz5Lh3P",
	}),
	feature({
		name: "browser_runtime",
		type: "metered",
		consumable: true,
		featureId: "browser_runtime",
		internalId: "fe_3GRLOOiEPBsomBOyDRBlGOT6jXq",
	}),
	feature({
		name: "compute_8gb",
		type: "metered",
		consumable: true,
		featureId: "compute_8gb",
		internalId: "fe_3FYH07h4gqIgGOG6pS3YgPP1WBo",
	}),
	feature({
		name: "compute_1gb",
		type: "metered",
		consumable: true,
		featureId: "compute_1gb",
		internalId: "fe_3FYH08LuaRYyh2DaVrv3LDj9vX8",
	}),
	feature({
		name: "model_spend",
		type: "metered",
		consumable: true,
		featureId: "model_spend",
		internalId: "fe_3FopjyAsMT4rIm7FxqQUphsZuxa",
	}),
	feature({
		name: "CI overflow minutes (per 2 vCPU)",
		type: "metered",
		consumable: true,
		featureId: "ci_overflow_minutes",
		internalId: "fe_3NM1fIvMRPYDJy8NjgOIZxGIW5u",
	}),
	feature({
		name: "disk_overage_gb_seconds",
		type: "metered",
		consumable: true,
		featureId: "disk_overage_gb_seconds",
		internalId: "fe_3HEbCjvQmys21cykztHa0gKBuTN",
	}),
	feature({
		name: "compute_64gb",
		type: "metered",
		consumable: true,
		featureId: "compute_64gb",
		internalId: "fe_3FYH05KISVajFv9hSZmENV7fZgU",
	}),
	feature({
		name: "Agent runtime (2 GB / 1 vCPU)",
		type: "metered",
		consumable: true,
		featureId: "agent_runtime_2gb_1vcpu",
		internalId: "fe_3IL4WKwTQWhF8ZbwrSDSVfG0GQ8",
	}),
	feature({
		name: "byo_model_subscriptions",
		type: "boolean",
		consumable: false,
		featureId: "byo_model_subscriptions",
		internalId: "fe_3LILuHVSzF7j8JRLzNQ2l1JLpe3",
	}),
	feature({
		name: "compute_16gb",
		type: "metered",
		consumable: true,
		featureId: "compute_16gb",
		internalId: "fe_3FYH070Uho1ooDu2JLDe4dsFtL7",
	}),
	feature({
		name: "compute_32gb",
		type: "metered",
		consumable: true,
		featureId: "compute_32gb",
		internalId: "fe_3FYH09DRdHNFSEi3X1jIqssjYKH",
	}),
	feature({
		name: "Work minutes",
		type: "metered",
		consumable: true,
		featureId: "work_minutes",
		internalId: "fe_3LILuH2TIAjQjeuqiCix8YNdSgP",
	}),
	// Burst machines (serverless-agents-ws work 224): billed per machine-minute
	// while awake, from prepaid credits. Tracked in micro-dollars (api-edge
	// machine_usage.ts holds the $0.03 rate), so the rate changes without a push.
	feature({
		internalId: "fe_3OJEUnI3hMAmvPY8zsaobBWTqFC",
		name: "Burst machine minutes (micro-dollars)",
		type: "metered",
		consumable: true,
		featureId: "machine_spend",
	}),
	// Always-on machines (work 224, design 036): allocated, not consumed. The
	// balance is how many the org pays for, set by the always_on_machine
	// add-on's prepaid quantity.
	feature({
		internalId: "fe_3OJEUq32UaBiCKRZakP5qTEmQ3J",
		name: "Always-on machines",
		type: "metered",
		consumable: false,
		featureId: "always_on_machines",
	}),
	feature({
		name: "credits",
		type: "credit_system",
		consumable: true,
		creditSchema: [
			{
				meteredFeatureId: "compute_1gb",
				creditCost: 0.00001666666666,
			},
			{
				meteredFeatureId: "compute_4gb",
				creditCost: 0.00006666666664,
			},
			{
				meteredFeatureId: "compute_8gb",
				creditCost: 0.00013333333328,
			},
			{
				meteredFeatureId: "compute_16gb",
				creditCost: 0.00026666666656,
			},
			{
				meteredFeatureId: "compute_32gb",
				creditCost: 0.00053333333312,
			},
			{
				meteredFeatureId: "compute_64gb",
				creditCost: 0.00106666666624,
			},
			{
				meteredFeatureId: "model_spend",
				creditCost: 0.000001,
			},
			{
				meteredFeatureId: "browser_runtime",
				creditCost: 0.000133333333,
			},
			{
				meteredFeatureId: "disk_overage_gb_seconds",
				creditCost: 1e-7,
			},
			{
				meteredFeatureId: "agent_runtime_2gb_1vcpu",
				creditCost: 0.0000525,
			},
			{
				meteredFeatureId: "work_minutes",
				creditCost: 0.01,
			},
			{
				// Micro-dollars: $0.03 a burst machine-minute is 30000 tracked.
				meteredFeatureId: "machine_spend",
				creditCost: 0.000001,
			},
			{
				meteredFeatureId: "ci_overflow_minutes",
				creditCost: 0.0012,
			},
		],
		featureId: "credits",
		internalId: "fe_3FYH06kDvaUEXqPfyJ7hl99UPgw",
	}),
];
