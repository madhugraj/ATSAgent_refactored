import "@tanstack/react-start/server-only";

// @ats/matching/server — L3 domain package (map §4 L3; phase6-runbook): the
// match and screening cores (matching, screening kit and grading, screening
// prep and logistics, autoscore, bias, claim verification) and the 9b
// shadow hook the app registers (ruling 31).
export * from "./matching.server";
export * from "./screening.server";
export * from "./screening-kit.server";
export * from "./screening-logistics.server";
export * from "./screening-prep.server";
export * from "./autoscore.server";
export * from "./bias.server";
export * from "./verification.server";
export * from "./match-shadow-hook";
export * from "./scoring-lease.server";
