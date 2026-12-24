/**
 * The HR copilot's turn: a short tool-calling loop through the AI gateway
 * (`aiAgentStep`, feature "copilot"). Its tools only read, each filtered on
 * the server by the person's scope (src/lib/copilot-scope.ts); tools a scope
 * does not allow are never offered to the model. Doing work (opening a
 * requisition, shortlisting) is proposed as a hand-off the person confirms,
 * which then starts the agent Copilot (also shown as Aditi) — the copilot never acts on its own.
 */
import { z } from "zod";

import { describeScope, type CopilotScope } from "@/lib/copilot-scope";
import type { AgentMessage, AgentToolSpec } from "@/lib/ai-gateway.server";
import { log } from "../log";
import { loadOntology } from "../org-ontology.server";
import { talentAvailability } from "../agents/tools-ontology";
import { cvKeywordSearch, cvLanguageSearch } from "../candidates/cv-language.server";
import { candidateProfiles, MAX_PROFILES } from "../candidates/candidate-profiles.server";
import { poolSearchPage } from "../thesaurus/pool-search.server";
import type { CopilotReview } from "@/lib/match-review";
import {
  canReviewMatching,
  matchQuality,
  MatchQualityInput,
  matchReviewForm,
  proposeMatchReview,
  ProposeReviewInput,
  ReviewFormInput,
  shortlistTargets,
} from "./match-review-tools";
import {
  FollowUpInput,
  followUpProblem,
  followUpRules,
  followUpText,
  MAX_FOLLOW_UPS,
  type FollowUp,
} from "./follow-up";
import {
  agentHealthSummary,
  budgetSummary,
  demandOutlook,
  findRequisitions,
  governanceSummary,
  ontologyOverview,
  pendingApprovals,
  pipelineSummary,
  poolCoverage,
  rankedShortlist,
  requisitionStatus,
  roleProfile,
  type CopilotCtx,
} from "./data.server";

export const COPILOT_MAX_STEPS = 6;
/**
 * Output cap per step — a backstop; the prompt's word budget sets the visible
 * length. Reasoning models count their thinking against it (measured: about
 * 1,200 thinking tokens for a 200-token answer, and 2,048 cut answers off), so
 * it sits well above the visible budget.
 */
export const COPILOT_MAX_OUTPUT_TOKENS = 4096;

export type CopilotHandoff = { goal: string; summary: string };

type CopilotTool = {
  name: string;
  description: string;
  input: z.ZodType;
  allowed: (s: CopilotScope) => boolean;
  /** Output carries third-party text (candidate names, CV-derived reasons). */
  untrusted?: boolean;
  run: (ctx: CopilotCtx, input: never, state: TurnState) => Promise<unknown>;
};

type TurnState = {
  handoff: CopilotHandoff | null;
  followUp: FollowUp | null;
  /** Match reviews on this answer: results to rate in chat, a review Aditi filled in. */
  review: CopilotReview;
};

/** Tools that end the turn: the person answers before anything else runs. */
const ASK_FOLLOW_UP = "ask_follow_up";

const always = () => true;
const NoInput = z.object({});

export const COPILOT_TOOLS: CopilotTool[] = [
  {
    name: "find_requisitions",
    description:
      "List requisitions the person can see, newest first, with counts by status. Optional free-text query (title, code or department) and status filter (draft, pending_dh, pending_hr, pending_cbo, approved, rejected, on_hold, closed).",
    input: z.object({
      query: z.string().max(120).optional(),
      status: z
        .enum([
          "draft",
          "pending_dh",
          "pending_hr",
          "pending_cbo",
          "approved",
          "rejected",
          "on_hold",
          "closed",
        ])
        .optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    allowed: always,
    run: (ctx, i: { query?: string; status?: string; limit?: number }) => findRequisitions(ctx, i),
  },
  {
    name: "requisition_status",
    description:
      "One requisition by its code: status, who it is waiting on and for how many days, the full approval trail (who decided what and when, with comments) and its pipeline by stage. Returns its canonical page path.",
    input: z.object({ code: z.string().min(1).max(40) }),
    allowed: always,
    run: (ctx, i: { code: string }) => requisitionStatus(ctx, i.code),
  },
  {
    name: "ranked_shortlist",
    description:
      "A role's ranked shortlist from talent-pool matching (the Shortlists page), by requisition code: pool size, then the top candidates (default 10, at most 25) with canonical candidate page path, score out of 100, experience, location, whether the evidence was reviewed, the person's decision (shortlisted, rejected, or held — on hold, with its reason), knock-outs, and each requirement's verdict (met, partial, missing) with one cited CV passage. The score is the one every page shows: the pipeline score once the person is in the role's pipeline and scored, otherwise the pool ranking (scoreSource says which; a recruiter override is named). Optional decision filter: all, shortlisted, rejected, held, open. Use it for 'who are the best candidates for …', 'why is X ranked first', 'how many are shortlisted', 'who is on hold'.",
    input: z.object({
      code: z.string().min(1).max(40),
      limit: z.number().int().min(1).max(25).optional(),
      decision: z.enum(["all", "shortlisted", "rejected", "held", "open"]).optional(),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: async (
      ctx,
      i: {
        code: string;
        limit?: number;
        decision?: "all" | "shortlisted" | "rejected" | "held" | "open";
      },
      state,
    ) => {
      const out = await rankedShortlist(ctx, i);
      // The people who review matching can rate each listed result in chat.
      if (canReviewMatching(ctx.scope)) {
        const targets = shortlistTargets(out);
        if (targets.length) state.review.targets = targets;
      }
      return out;
    },
  },
  {
    name: "pending_approvals",
    description:
      "Approvals waiting on this person (requisitions at their approval stage, and offers for HR head / CBO), with how long each has waited; leadership also sees every other requisition in approval.",
    input: NoInput,
    allowed: always,
    run: (ctx) => pendingApprovals(ctx),
  },
  {
    name: "pipeline_summary",
    description:
      "Applications by stage, applications stalled for over 7 days, interviews in the next 14 days and offers by status — for everything the person can see, or one requisition by code.",
    input: z.object({ code: z.string().max(40).optional() }),
    allowed: always,
    run: (ctx, i: { code?: string }) => pipelineSummary(ctx, i.code),
  },
  {
    name: "budget_summary",
    description:
      "Department budgets (headcount and cost for the period) against openings and budget already open or in approval.",
    input: NoInput,
    allowed: (s) => s.orgMoney,
    run: (ctx) => budgetSummary(ctx),
  },
  {
    name: "ontology_overview",
    description:
      "The organisation's skill and role ontology: domain, skill families with demand and supply, established roles with how often they were asked for and how many people fit, and emerging roles (signal / emerging / established) with what they grew out of.",
    input: NoInput,
    allowed: always,
    run: async (ctx) => ontologyOverview(await loadOntology(ctx.orgId)),
  },
  {
    name: "role_profile",
    description:
      'A role from the ontology by how the person described it ("forward deployment engineer"): must-have and good-to-have skills, what it grew out of, the titles used, requisitions raised and people in the pool who fit.',
    input: z.object({ request: z.string().min(2).max(300) }),
    allowed: always,
    run: async (ctx, i: { request: string }) =>
      roleProfile(await loadOntology(ctx.orgId), i.request),
  },
  {
    name: "talent_availability",
    description:
      'How many people in the talent pool fit a role by skill coverage: strong (at least 80% of the skills), partial (50–79%), how many of them are internal, and the best five by name. Counts the whole pool; the title is only a label. Give the must-have skills in the person\'s own words, and minimum/maximum years and location as filters. For the full list, use cv_keyword_search with match "most" (the same people as strong + partial).',
    input: z.object({
      title: z.string().min(2).max(120),
      skills: z.array(z.string().min(1).max(80)).min(1).max(12),
      experienceMin: z.number().min(0).max(60).optional(),
      experienceMax: z.number().min(0).max(60).optional(),
      location: z.string().max(120).optional(),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: (
      ctx,
      i: {
        title: string;
        skills: string[];
        experienceMin?: number;
        experienceMax?: number;
        location?: string;
      },
    ) => talentAvailability(ctx.orgId, i),
  },
  {
    name: "pool_search",
    description:
      'Find people in the talent pool from the person\'s own description, exactly as the Talent pool search box does: skills, roles, tools, spoken languages ("Deutsch speaker", "speaking Spanish"), places and years in one query, e.g. "site design engineer speaking in Spanish". It reads the description into criteria, applies places, years and spoken languages as filters first, and requires every skill or role. A spoken language counts people who speak it (their CV\'s language section, or a CV written in it), never a CV that merely has the word. Returns the exact count, what it understood, and one page of up to 25 people by relevance; pass nextOffset as offset for the next page.',
    input: z.object({
      query: z.string().trim().min(2).max(200),
      offset: z.number().int().min(0).max(5000).optional(),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: (ctx, i: { query: string; offset?: number }) =>
      poolSearchPage(ctx.orgId, i.query, i.offset ?? 0),
  },
  {
    name: ASK_FOLLOW_UP,
    description:
      "Ask the person ONE short follow-up question about a talent search, with 2–4 replies they can click, and wait for the answer. Only when the search cannot be run well without it: reason ambiguous_term (a word with clearly different meanings that changes who is found, e.g. a bare \"Deutsch\": the German language, or the word in company names such as Deutsche Bank), no_results (the search found no one and a sensible broadening exists — offer it), or missing_criteria (the person asked for 'the right people' for something the search cannot read without a skill, place or language). Never for anything else, never when their words already answer it, never to make conversation. Plain text only.",
    input: FollowUpInput,
    allowed: (s) => s.pool,
    run: async (_ctx, i: FollowUp, state) => {
      const problem = followUpProblem(i);
      if (problem) throw new Error(problem);
      state.followUp = i;
      return { asked: true, note: "The person sees the question and the replies as buttons." };
    },
  },
  {
    name: "cv_keyword_search",
    description:
      'CVs in the talent pool that mention skills, technologies, certifications or terms, in any language, read through the organisation\'s glossary — so an abbreviation also finds its full name (RAN → Radio Access Network) and vice versa. match: "all" (default) every keyword, "most" at least half (the strong + partial fits of talent_availability), "any" at least one. Minimum/maximum years and location are filters applied to the whole pool. Returns the exact count, how the CVs split by the language they are written in, what each keyword was searched as, and one page of up to 25 CVs (most keywords shown, then most years) with the keywords each shows; pass nextOffset as offset for the next page.',
    input: z.object({
      keywords: z.array(z.string().min(1).max(60)).min(1).max(12),
      match: z.enum(["all", "most", "any"]).optional(),
      experienceMin: z.number().min(0).max(60).optional(),
      experienceMax: z.number().min(0).max(60).optional(),
      location: z.string().max(120).optional(),
      offset: z.number().int().min(0).optional(),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: (
      ctx,
      i: {
        keywords: string[];
        match?: "all" | "most" | "any";
        experienceMin?: number;
        experienceMax?: number;
        location?: string;
        offset?: number;
      },
    ) => cvKeywordSearch(ctx.orgId, i),
  },
  {
    name: "candidate_profiles",
    description:
      "Profiles of named candidates (up to 5, by name or CV number, e.g. MGCV 1156 or 1156) side by side: years of experience, location, CV language, spoken languages, recent roles, and skills the CV shows (strongest first, through the glossary). Use to compare or describe specific candidates — one call for all of them.",
    input: z.object({
      candidates: z.array(z.string().min(1).max(60)).min(1).max(MAX_PROFILES),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: (ctx, i: { candidates: string[] }) => candidateProfiles(ctx.orgId, i.candidates),
  },
  {
    name: "cv_document_language",
    description:
      "CVs in the talent pool that are WRITTEN IN a language (the document's own language, detected from its text — not the languages the candidate speaks), optionally narrowed by keywords (e.g. RAN), with how the whole pool splits by CV language. Use for any question about the language a CV is written in.",
    input: z.object({
      language: z.string().min(2).max(40),
      keywords: z.array(z.string().min(1).max(60)).max(6).optional(),
    }),
    allowed: (s) => s.pool,
    untrusted: true,
    run: (ctx, i: { language: string; keywords?: string[] }) => cvLanguageSearch(ctx.orgId, i),
  },
  {
    name: "pool_coverage",
    description:
      "Whether the talent pool is enough: for every open requisition and every role in the ontology, strong fits per opening (green 3+, amber 1–3, red under 1), how many fits are internal, how fresh their profiles are, and the must-have skills almost nobody in the pool has.",
    input: NoInput,
    allowed: (s) => s.pool,
    run: (ctx) => poolCoverage(ctx),
  },
  {
    name: "demand_outlook",
    description:
      "Roles likely to be in higher demand over the next two quarters: the organisation's own requisition trend per role (last two quarters against the two before), the market outlook from live research, emerging roles and pool coverage, each with a confidence and its evidence. Says when history is too thin. Set refresh only when the person asks for an up-to-date outlook.",
    input: z.object({ refresh: z.boolean().optional() }),
    allowed: (s) => s.pool,
    run: (ctx, i: { refresh?: boolean }) =>
      demandOutlook(ctx, Boolean(i.refresh) && ctx.scope.tier === "leadership"),
  },
  {
    name: "governance_summary",
    description:
      "Governance for leadership: audit-log actions of the last 30 days and the latest events, open agent health issues, and AI usage this month (requests, tokens, errors, top features).",
    input: NoInput,
    allowed: (s) => s.governance,
    run: (ctx) => governanceSummary(ctx),
  },
  {
    name: "agent_health",
    description:
      "How the hiring agents are doing (Agent observability): AI latency by feature and day over 7 days (live phone calls excluded), live calls by voice agent and day over 14 days (answered, minutes, audio gaps), and open health issues. Use for 'why is X slow / failing' questions.",
    input: NoInput,
    allowed: (s) => s.governance,
    run: (ctx) => agentHealthSummary(ctx),
  },
  {
    name: "match_quality",
    description:
      "How good JD ↔ CV matching is, from recruiters' reviews (thumbs up/down, the 'What's wrong?' answers, missed CVs reported, overrides and shortlist decisions). With a requisition code: that role's reviews, up and down, where people say the AI goes wrong (wrong CVs brought, score, ranking, CV misread), the questions they dispute most and what the AI said, missed CVs with why, answers that do not count (no CV line) or count half (rushed), and how many of Aditi's filled-in answers people kept. Without a code: the roles with the most reviews, most thumbs down first. Use for 'is matching any good for X', 'what do recruiters say is wrong', 'where is matching weakest'.",
    input: MatchQualityInput,
    allowed: canReviewMatching,
    untrusted: true,
    run: (ctx, i: { code?: string }) => matchQuality(ctx, i),
  },
  {
    name: "match_review_form",
    description:
      "The review questions for one candidate on one role, exactly as the review sheet asks them: each question's layer and key, what the AI said, the allowed choices and reasons, which answers need a CV line, and the candidate's CV lines (id and text). Pass the requisition code and the candidate's page path as a tool returned it (/candidates/…). Call it before propose_match_review.",
    input: ReviewFormInput,
    allowed: canReviewMatching,
    untrusted: true,
    run: (ctx, i: { code: string; candidatePage: string }) => matchReviewForm(ctx, i),
  },
  {
    name: "propose_match_review",
    description:
      "When the person tells you a matching result is wrong (a CV that should not be there, a score or requirement rated wrong, a skill marked missing that is in the CV, a CV misread, a good CV the agents missed), fill in the review for them: answers only for what they said, each with a key and a choice from match_review_form (and a reason code where it takes one). When an answer needs a CV line, pass the cvLineId of the line that shows it, only if the person's words or the CV line plainly support it; otherwise leave it out. The person sees a button that opens the review with your answers; nothing is saved until they check it and press Save.",
    input: ProposeReviewInput,
    allowed: canReviewMatching,
    run: async (ctx, i: z.infer<typeof ProposeReviewInput>, state) => {
      const { result, draft } = await proposeMatchReview(ctx, i);
      if (draft) state.review.draft = draft;
      return result;
    },
  },
  {
    name: "propose_agent_handoff",
    description:
      "Propose handing work to the hiring agents when the person asks for something to be DONE (open a requisition, draft a JD, shortlist people, advertise a role). The person sees a button and the agents start only if they click it. Give a precise goal with every detail the person gave, and a one-line summary for the button.",
    input: z.object({
      goal: z.string().min(10).max(2000),
      summary: z.string().min(3).max(140),
    }),
    allowed: always,
    run: async (_ctx, i: CopilotHandoff, state) => {
      state.handoff = { goal: i.goal.trim(), summary: i.summary.trim() };
      return { proposed: true, note: "The person will see a button to start the agents." };
    },
  },
];

/**
 * Tools offered for this turn: by the person's scope, and without the
 * follow-up question once MAX_FOLLOW_UPS were asked in a row.
 */
export function toolsFor(scope: CopilotScope, followUpsInARow = 0): CopilotTool[] {
  return COPILOT_TOOLS.filter(
    (t) => t.allowed(scope) && (t.name !== ASK_FOLLOW_UP || followUpsInARow < MAX_FOLLOW_UPS),
  );
}

export function copilotSystem(base: string, injectionRules: string, scope: CopilotScope): string {
  return [
    injectionRules,
    "",
    base,
    "",
    "WHO YOU ARE TALKING TO:",
    describeScope(scope),
    "Answer only within that access. If they ask for something outside it, say plainly that their role does not cover it and who can see it (HR head or CBO).",
    "",
    "HOW TO ANSWER:",
    "- Use the tools for every question about live data (requisitions, approvals, pipeline, ontology, pool, demand, governance). Never answer data questions from memory.",
    "- For 'how do I ...' questions use the USER MANUAL only; no tool is needed.",
    "- For future demand, always use demand_outlook and say how confident it is and why; separate the organisation's own trend from the market signal; if history is thin, say so.",
    "- For 'do we have enough people', use pool_coverage (and talent_availability for one role).",
    "- To compare or describe specific candidates, call candidate_profiles once with all of them and answer with a small table (candidate, experience, location, key skills).",
    '- To find people from a description ("who can do X", "site design engineers speaking Spanish", "Deutsch speakers in Germany", "5+ years of RAN in Spain"), use pool_search with the person\'s own words as the query — the same search as the Talent pool box. Say its exact total and, in a few words, what it understood (terms, speaks, in, years). When it lists other wordings it also searched for a term, say so.',
    "- A follow-up question (ask_follow_up) is for a talent search only, at most one per turn and two in a row: when a word changes who is found depending on its meaning, when a search found no one and a sensible broadening exists (offer it as a reply), or when there is nothing to search for yet. Never ask what the person's words already say, never ask about anything else, and never use a follow-up to chat. If you can search with a reasonable reading, search and state the reading instead of asking.",
    "- For how many CVs mention a skill or term, use cv_keyword_search (it already covers abbreviations and full names; never search them separately) and say in a few words what it searched as, e.g. RAN (Radio Access Network). When roleOnlyCvs is above 0, add that many more CVs also mention it but a job portal limits them to the role they came for, so they are on the Talent pool page (marked Role only) and are not counted or offered for other roles. Use cv_document_language only when the person asks about the language a CV is written in.",
    "- Same question, same answer. Pass the person's own terms as the keywords — never add, swap or drop terms by your own reading (\"3G\" stays 3G; the glossary expands it). Years of experience and location always go into the tool's filters, never judged from the names shown. Report the tool's count exactly and say which test it is: every keyword (match all), most of them (strong + partial), or any.",
    "- A follow-up about a candidate set already discussed (including exact experience, location or shortlist criteria) must continue from that same tool result: retain its requisition, search terms and every prior filter, then apply the new filter to those returned rows and count them. State the result-set size (for example, '7 of the top 10 shortlist rows'). If the tool result did not include enough rows or fields, call the same tool again with a larger limit where supported; otherwise say you cannot verify a total. Never present a count from a partial result as a count of the whole pool, or invent a person or wider-pool result.",
    "- Keep result sets distinct. A requisition's saved shortlist, talent_availability skill-coverage results, and cv_keyword_search CV term results are different populations. Never combine their counts or names. Label which population each answer describes; for an exact count across all candidates, run one search that actually applies all requested filters.",
    "- When the person wants to see everyone, list them from cv_keyword_search page by page (offset = nextOffset) with the same keywords, match and filters; never run a different search to show 'the rest'.",
    "- A CV 'written in' a language is about the document, not the candidate's spoken languages: use cv_document_language. talent_availability matches spoken languages and keywords only — never present its results as CVs written in a language. If cv_document_language finds none, say so plainly.",
    "- When the person wants work done, describe what you would hand over and call propose_agent_handoff; never claim the work has started.",
    "- When the person says a matching result is wrong or good (a candidate who should not be on a shortlist, a score that is off, a skill marked missing that is in the CV, a CV the agents missed), call match_review_form, then propose_match_review with only what they said, and tell them to check the answers and press Save. Never say the review is saved. For a plain 'this one is right', tell them to use the thumbs up beside the candidate. For how good matching is, use match_quality and quote its numbers.",
    "- Say a cause only when a tool returned data that shows it. If the data shows the symptom but not the cause, say the cause is unknown and name the one page or record that would show it. Never present a guess as a finding.",
    "",
    "FORMAT AND LENGTH:",
    "- Lead with the answer in one sentence. Then at most 3–5 bullets of one line each. Stay under about 120 words unless the person asks for detail.",
    "- When comparing several items (requisitions, roles, agents, months), use a small markdown table (up to 5 rows and 4 columns) instead of bullets.",
    "- Never write HTML tags (no <br>, <b>, <p>): the chat renders markdown only. In a table, keep each cell on one line; separate items with commas or a middle dot.",
    "- Markdown allowed: **bold** for the key number or action, `-` bullets, numbered steps, tables, and links to pages as [Page name](/path) using only the page list. No headings, no code blocks.",
    "- Links: use only canonical `page` paths returned by a tool for candidate and requisition records. Never construct an ID, route, query URL, absolute URL or external host yourself. If a tool did not return a page path, name the record without linking it. For aggregate counts, link only to a page path explicitly returned by a tool; otherwise name the page without a link.",
    "- One list only: when the bullets already say what to do, do not repeat them as a separate recommendations list. At most 3 actions, most important first, each one line: the action and the page — no background explanation.",
    "- Name only settings the USER MANUAL or a tool result names; if you are unsure a setting exists, name just the page.",
  ].join("\n");
}

/** Page names that rightly link to the whole Talent pool. */
const POOL_PAGE = /^(the )?talent ?pool$|^candidates$/i;

/**
 * A link to the bare Talent pool whose text names something specific (a
 * candidate, a skill, a count of CVs) opens the pool on that search instead.
 */
export function poolLinks(text: string): string {
  return text.replace(/\[([^\]\n]{1,80})\]\(\/candidates\/?\)/g, (all, label: string) => {
    const term = label
      .replace(/\*\*/g, "")
      .replace(/^\d+\s+(cvs?|candidates?|people|profiles?)\s+(with|for|in|mentioning)\s+/i, "")
      .trim();
    // a bare count ("12 CVs") names no search: keep the page link
    if (!term || POOL_PAGE.test(term) || /^\d+\s+\w+$/.test(term)) return all;
    return `[${label}](/candidates?q=${encodeURIComponent(term)})`;
  });
}

/** Prior turns as agent messages, oldest first, starting with the person. */
/**
 * The chat renders markdown only: turn stray HTML line breaks into a middle
 * dot (keeps table rows on one line) and drop other simple tags.
 */
export function plainMarkdown(text: string): string {
  return poolLinks(text)
    .replace(/\s*<br\s*\/?>\s*/gi, " · ")
    .replace(/<\/?(?:b|strong|i|em|p|span|div)\b[^>]*>/gi, "")
    .trim();
}

export function historyMessages(prior: { role: string; content: string }[]): AgentMessage[] {
  const msgs: AgentMessage[] = prior.map((m) =>
    m.role === "user"
      ? { role: "user", content: m.content }
      : { role: "assistant", content: m.content },
  );
  while (msgs[0] && msgs[0].role !== "user") msgs.shift();
  return msgs;
}

export type CopilotTurn = {
  answer: string;
  handoff: CopilotHandoff | null;
  /** The answer is a follow-up question; its replies are offered as buttons. */
  followUp?: { options: string[] } | null;
  failed?: string;
  /** Match reviews on this answer (results to rate, a review to check and save). */
  review?: CopilotReview | null;
};

export async function runCopilotTurn(input: {
  ctx: CopilotCtx;
  system: string;
  history: AgentMessage[];
  /** Follow-up questions asked in a row just before this turn (follow-up.ts). */
  followUpsInARow?: number;
  /** Observes each tool call the model makes (scripts/aditi-search-eval.ts). */
  onToolCall?: (name: string, args: unknown) => void;
}): Promise<CopilotTurn> {
  const { aiAgentStep, toolParameters, untrusted, INJECTION_RULES, INVALID_TOOL_ARGS } =
    await import("@/lib/ai-gateway.server");
  const inARow = input.followUpsInARow ?? 0;
  const tools = toolsFor(input.ctx.scope, inARow);
  const specs: AgentToolSpec[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toolParameters(t.input),
  }));
  const rules = followUpRules(inARow);
  const system = [copilotSystem(input.system, INJECTION_RULES, input.ctx.scope), ...rules].join(
    "\n",
  );
  const messages: AgentMessage[] = [...input.history];
  const state: TurnState = { handoff: null, followUp: null, review: {} };
  const review = () => (state.review.targets || state.review.draft ? state.review : null);

  for (let step = 0; step < COPILOT_MAX_STEPS; step++) {
    const last = step === COPILOT_MAX_STEPS - 1;
    const res = await aiAgentStep({
      orgId: input.ctx.orgId,
      feature: "copilot",
      system: last ? `${system}\n\nAnswer now from what you have; do not call tools.` : system,
      messages,
      tools: last ? [] : specs,
      maxOutputTokens: COPILOT_MAX_OUTPUT_TOKENS,
      // A person is waiting on the reply: keep the model's reasoning short.
      thinking: "low",
    });
    if (!res.ok) return { answer: "", handoff: null, failed: res.message };
    if (!res.toolCalls.length || last) {
      const answer = plainMarkdown(res.text);
      if (!answer)
        return {
          answer: "",
          handoff: state.handoff,
          failed: "The copilot could not finish that answer. Try asking for fewer items at once.",
        };
      const cut = res.stopReason === "max_tokens" && answer;
      return {
        answer: cut ? `${answer}…\n\n_(Answer cut short — ask for the rest.)_` : answer,
        handoff: state.handoff,
        review: review(),
      };
    }
    messages.push({ role: "assistant", content: res.text, toolCalls: res.toolCalls });
    // A follow-up question is asked alone: the other calls of this step do not run.
    const asking = res.toolCalls.find((c) => c.name === ASK_FOLLOW_UP);
    for (const call of asking ? [asking] : res.toolCalls) {
      input.onToolCall?.(call.name, call.args);
      const tool = tools.find((t) => t.name === call.name);
      let content: string;
      let isError = false;
      try {
        if (!tool) throw new Error(`No tool named ${call.name} is available to this person.`);
        if (call.args === INVALID_TOOL_ARGS) throw new Error("The arguments were not valid JSON.");
        const parsed = tool.input.safeParse(call.args ?? {});
        if (!parsed.success) throw new Error(`Invalid arguments: ${parsed.error.message}`);
        const out = await tool.run(input.ctx, parsed.data as never, state);
        const json = JSON.stringify(out).slice(0, 20_000);
        content = tool.untrusted ? untrusted(call.name, json) : json;
      } catch (e) {
        isError = true;
        content = e instanceof Error ? e.message : String(e);
        log.warn("copilot.tool_failed", {
          org_id: input.ctx.orgId,
          tool: call.name,
          error: e as Error,
        });
      }
      messages.push({ role: "tool", toolCallId: call.id, name: call.name, content, isError });
    }
    // Asked: the turn ends on the question; the person's reply starts the next one.
    if (state.followUp)
      return {
        answer: followUpText(state.followUp),
        handoff: null,
        followUp: { options: state.followUp.options },
      };
  }
  return { answer: "", handoff: state.handoff, failed: "The copilot ran out of steps." };
}
