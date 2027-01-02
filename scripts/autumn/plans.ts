import { plan } from "atmn";

export const plans = [
	plan({
		planId: "base",
		internalId: "prod_3LILuC7bVjSwvKmyk8QyfUbYn4F",
		name: "base",
		active: true,
		items: [
			{
				featureId: "credits",
				included: 10,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v4",
	}),
	plan({
		planId: "base",
		internalId: "prod_3KnbWlacHGzjp7gzYeYCG8tJv1e",
		name: "base",
		active: false,
		items: [
			{
				featureId: "credits",
				included: 10,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v3",
	}),
	plan({
		planId: "base",
		internalId: "prod_3IL4WLYtCkvXvoTx25HdGw09krI",
		name: "base",
		active: false,
		items: [
			{
				featureId: "credits",
				included: 5,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v2",
	}),
	plan({
		planId: "base",
		internalId: "prod_3FYH0BuYQRowzHICeeta87cxT9i",
		name: "base",
		active: false,
		items: [
			{
				featureId: "credits",
				included: 5,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v1",
	}),
	plan({
		planId: "concurrency_plus",
		internalId: "prod_3FYH07MySGusMDgeOeHoZXjvwwn",
		name: "concurrency_plus",
		addOn: true,
		active: true,
		price: {
			amount: 500,
			interval: "month",
		},
		items: [],
		versionSlug: "v1",
	}),
	plan({
		planId: "concurrency_plus_plus",
		internalId: "prod_3FYH066Mm02FU4NajgkM3EeuPuj",
		name: "concurrency_plus_plus",
		addOn: true,
		active: true,
		price: {
			amount: 1000,
			interval: "month",
		},
		items: [],
		versionSlug: "v1",
	}),
	plan({
		planId: "concurrency_pro",
		internalId: "prod_3IL4WYjfkiXglRclkutOrP26DQF",
		name: "concurrency_pro",
		addOn: true,
		active: true,
		price: {
			amount: 150,
			interval: "month",
		},
		items: [],
		versionSlug: "v2",
	}),
	plan({
		planId: "concurrency_pro",
		internalId: "prod_3FYH05tO2Prijgr60jeRN4Yyr38",
		name: "concurrency_pro",
		addOn: true,
		active: false,
		price: {
			amount: 150,
			interval: "month",
		},
		items: [],
		versionSlug: "v1",
	}),
	plan({
		planId: "max",
		internalId: "prod_3NM1fRwjkTleeuIWta1PZyiXrXb",
		name: "Max",
		description: "$200 per month with 25,000 work minutes.",
		group: "usage_plan",
		active: true,
		price: {
			amount: 200,
			interval: "month",
		},
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "work_minutes",
				included: 25000,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v3",
	}),
	plan({
		planId: "max",
		internalId: "prod_3LILuOmxx6UtLF07QR4SSZqdGTH",
		name: "Max",
		description: "$200 per month with 25,000 work minutes.",
		group: "usage_plan",
		active: false,
		price: {
			amount: 200,
			interval: "month",
		},
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "work_minutes",
				included: 25000,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v2",
	}),
	plan({
		planId: "max",
		internalId: "prod_3IL4WVKwHGitozOuzVMFFPJQvBx",
		name: "Max",
		description: "$200 per month with 25,000 work minutes.",
		group: "usage_plan",
		active: false,
		price: {
			amount: 200,
			interval: "month",
		},
		items: [
			{
				featureId: "credits",
				included: 2000,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v1",
	}),
	plan({
		planId: "pro",
		internalId: "prod_3NM1fS7VqISjOj5EZRV8NUwhBeJ",
		name: "Pro",
		description: "$20 per month with 2,000 work minutes.",
		group: "usage_plan",
		active: true,
		price: {
			amount: 20,
			interval: "month",
		},
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "work_minutes",
				included: 2000,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v3",
	}),
	plan({
		planId: "pro",
		internalId: "prod_3LILuKj082eKYVOegYRnTMAjZ7A",
		name: "Pro",
		description: "$20 per month with 2,000 work minutes.",
		group: "usage_plan",
		active: false,
		price: {
			amount: 20,
			interval: "month",
		},
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "work_minutes",
				included: 2000,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v2",
	}),
	plan({
		planId: "pro",
		internalId: "prod_3IL4WVJyaHNdfrQ10uU0UsbnWoR",
		name: "Pro",
		description: "$20 per month with 2,000 work minutes.",
		group: "usage_plan",
		active: false,
		price: {
			amount: 20,
			interval: "month",
		},
		items: [
			{
				featureId: "credits",
				included: 200,
				reset: {
					interval: "month",
				},
			},
		],
		versionSlug: "v1",
	}),
	plan({
		planId: "top_up",
		internalId: "prod_3LILuO1UqQA9IH4hbsp5nGzWzmC",
		name: "top_up",
		active: true,
		items: [
			{
				featureId: "credits",
				included: 0,
				reset: {
					interval: "one_off",
				},
				price: {
					amount: 1,
					interval: "one_off",
					billingMethod: "prepaid",
				},
			},
		],
		versionSlug: "v3",
	}),
	plan({
		planId: "top_up",
		internalId: "prod_3IL4WTcJAxzjP0FFVAXiMsHzC8e",
		name: "top_up",
		active: false,
		items: [
			{
				featureId: "credits",
				included: 0,
				reset: {
					interval: "one_off",
				},
				price: {
					amount: 1,
					interval: "one_off",
					billingMethod: "prepaid",
				},
			},
		],
		versionSlug: "v2",
	}),
	plan({
		planId: "top_up",
		internalId: "prod_3FYH0CkQC105TYvrKtJbhsXx0Y9",
		name: "top_up",
		active: false,
		items: [
			{
				featureId: "credits",
				included: 0,
				reset: {
					interval: "one_off",
				},
				price: {
					amount: 1,
					interval: "one_off",
					billingMethod: "prepaid",
				},
			},
		],
		versionSlug: "v1",
	}),
	plan({
		planId: "trial",
		internalId: "prod_3NMOoXPsEViYEtxjR4I6vmXJ9vz",
		name: "Trial",
		description: "3 days, 600 work minutes and $10 of model credits.",
		group: "usage_plan",
		active: true,
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "credits",
				included: 10,
				reset: {
					interval: "one_off",
				},
			},
			{
				featureId: "work_minutes",
				included: 600,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v3",
	}),
	plan({
		planId: "trial",
		internalId: "prod_3NM1fZqeYYZjNeM7BDAhlcuvvXw",
		name: "Trial",
		description: "3 days, 600 work minutes and $10 of model credits.",
		group: "usage_plan",
		active: false,
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "credits",
				included: 10,
				reset: {
					interval: "one_off",
				},
			},
			{
				featureId: "work_minutes",
				included: 600,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v2",
	}),
	plan({
		planId: "trial",
		internalId: "prod_3LILuUXnFv1ZQSGOA2tka7xPped",
		name: "Trial",
		description: "3 days, 600 work minutes and $10 of model credits.",
		group: "usage_plan",
		active: false,
		items: [
			{
				featureId: "byo_model_subscriptions",
			},
			{
				featureId: "credits",
				included: 10,
				reset: {
					interval: "one_off",
				},
			},
			{
				featureId: "work_minutes",
				included: 600,
				reset: {
					interval: "one_off",
				},
			},
		],
		versionSlug: "v1",
	}),
	// $600 per always-on machine per month, on the plan's invoice (work 224).
	plan({
		internalId: "prod_3OJEUp646b7iPYY6nvHkJrIHPrJ",
		planId: "always_on_machine",
		name: "always_on_machine",
		addOn: true,
		active: true,
		items: [
			{
				featureId: "always_on_machines",
				price: {
					amount: 600,
					interval: "month",
					billingUnits: 1,
					billingMethod: "prepaid",
				},
			},
		],
		versionSlug: "v1",
	}),
];
