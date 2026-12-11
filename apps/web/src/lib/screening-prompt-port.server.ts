/**
 * Registers the production phone-screen grader prompt for @ats/ai's model
 * safety check (V4, map §11 ruling 20: packages never import the app).
 * Registers at load; imported by boot.ts, the composition root of the only
 * process that runs the check. screening.server is loaded lazily on first
 * call, exactly as the old dynamic import did.
 */
import { registerScreeningGradePromptPort } from "@ats/ai/server";

registerScreeningGradePromptPort(async (input) => {
  const { gradeScreeningPrompt } = await import("@ats/matching/server");
  return gradeScreeningPrompt({
    ...input,
    questions: input.questions as Parameters<typeof gradeScreeningPrompt>[0]["questions"],
  });
});
