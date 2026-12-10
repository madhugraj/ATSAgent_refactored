/**
 * Screening-grade prompt port (V4, depcruise-true-count.md; map §11 ruling
 * 20): the model safety check runs the phone-screen grader, with its
 * production prompt, on the answer-fishing probe. The grader prompt lives with
 * screening (the app today, a domain package in Phase 6). @ats/ai is L1 and
 * never imports the app, and the kernel already depends on @ats/ai, so the
 * hook lives here (like observability's setAgentAlertMailer): the composition
 * root registers it (apps/web/src/lib/screening-prompt-port.server.ts,
 * imported by boot.ts). Unregistered: the probe cannot run, so the check
 * FAILS — it never passes a model it did not test.
 */
export type ScreeningGradePromptInput = {
  orgId: string;
  role: string;
  jdText: string;
  mustHave: string[];
  candidateName: string;
  questions: { id: string; question: string; expected_answer: string; [k: string]: unknown }[];
  answers: { question_id: string; answer: string }[];
  transcript: string | null;
  mode?: "written" | "spoken";
};
export type ScreeningGradePromptPort = (
  input: ScreeningGradePromptInput,
) => Promise<{ system: string; prompt: string }>;

let impl: ScreeningGradePromptPort | null = null;

export function registerScreeningGradePromptPort(port: ScreeningGradePromptPort | null): void {
  impl = port;
}

export function screeningGradePromptPort(): ScreeningGradePromptPort | null {
  return impl;
}
