import "@tanstack/react-start/server-only";

// @ats/offers/server — L3 domain package (map §4 L3; phase6-runbook): the offer
// cores (offer check and response, negotiation, compensation, market and
// salary benchmarks, pay settings, the offer half of the pay context) and the
// labour law & policy checks.
export * from "./comp-knowledge.server";
export * from "./compensation.server";
export * from "./labour-policy.server";
export * from "./market.server";
export * from "./negotiation.server";
export * from "./offer-check.server";
export * from "./offer-response.server";
export * from "./pay-context.server";
export * from "./pay-settings.server";
export * from "./salary-benchmark.server";
