import { coupon, featureGrant, referralProgram } from "atmn";

export const rewards = [
	coupon({
		id: "max_first_month",
		name: "Max first month $20",
		duration: {
			type: "one_off",
			length: null,
		},
		planIds: [
			"max",
		],
		promoCodes: [],
		internalId: "rew_3NMC0x8bwXwAmXDEOsGYAJqeFfa",
		type: "fixed_discount",
		value: 180,
	}),
];
export const referralPrograms = [];
