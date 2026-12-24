/**
 * Why a run stopped, as the runtime writes it — fixed strings, so the screens
 * that show run errors can recognise them (anything else is provider text and
 * is never shown). No imports: safe for any module.
 */
export const LEG_LIMIT_MESSAGE =
  "The run reached its step or token budget for this stretch of work — raise the agent's run limits in Agent settings, then try again.";
export const CEILING_MESSAGE =
  "The run reached its overall step or token ceiling — it may be going round in circles; check its steps before trying again.";
/**
 * Written when a run keeps failing at the same tool or repeats the same call
 * (2026-12-16 RCA: screening runs looped on list_applications for 50 steps).
 */
export const LOOP_MESSAGE =
  "The run stopped because it kept repeating the same failing step — check its steps; the agent's tools or instructions may need a look.";
/**
 * Repetition the runtime stops on: a tool that has failed this many times in
 * one run, or one exact call (same tool, same arguments) made this many times.
 * Generous enough for a retry after a fix or a re-read after a person's
 * decision; far below the 30–50 steps a looping run burned.
 */
export const LOOP_LIMITS = { toolErrors: 4, sameCall: 4 } as const;
/** Written by runs stopped before per-leg limits existed. */
export const OLD_LIMIT_MESSAGE = "The run reached its step or token budget.";
