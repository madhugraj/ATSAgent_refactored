# Refactor restart plan (2026-12-09)

**Decision (product owner, 2026-12-09):** the refactor stays in this repo (`madhugraj/ATSAgent_refactored`) ONLY. The live repo `madhugraj/ATSAgent` is never edited for refactor work. It's read from, as the source of truth for syncs.

## Where we are

- **This repo:** paused since 2026-11-27. Phases 0–4 are signed off. Phase 5 is about 70% done (all the pipeline cores and #54's guards; the std/distribution/candidates/requisitions moves; erase → kernel; 5 of 9 stage writers re-pointed).
- **`SOURCE_SHA` = `bca8574` (2026-11-24).** The live repo has since moved 767 commits: 352 `src/` files changed (104 new) and 34 new migrations. The feature freeze didn't hold.
- **Open PRs to keep and rebase after the sync:** #70 (bulk moveStages), #63/#67/#68 (9b Python services), #58 (extension move), #66 (CNPG backup plan).

## The catch-up: a path-mapped sync, not a replay

Replaying 767 commits onto moved files isn't workable. Instead, a script does this:

1. Computes the net diff per file, `bca8574` → live `main` HEAD.
2. **Rewrites each path to the file's current home** in this repo, using the move map: `scripts/refactor/domains.mjs` plus the `move(...)` commits (`git log --follow` / rename detection).
3. Applies each patch with a 3-way merge. The only conflicts expected are files the refactor itself changed (pipeline writers, extracted cores, shims).
4. Places new files per `domains.mjs` (app-side by default, unless their domain package already exists). The 34 migrations go to `packages/db/drizzle/pg-migrations/`. Ownership for any new table goes into `table-owners.mjs`.
5. Moves `SOURCE_SHA` to the synced live SHA, recorded in `phase-log.md` with the list of conflicted files and how each was resolved.

The sync script is committed as `scripts/refactor/sync.mjs`, so it can be re-run.

## Steps and owners

| Step | Owner         | Work                                                                                                                                                                             | Estimate         |
| ---- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 1    | Dev 1         | Build `sync.mjs` and run `bca8574` → live HEAD                                                                                                                                   | 2–3 days         |
| 2    | Dev 2         | Resolve conflicts in the domain files; refresh `KNOWN_STAGE_WRITERS` / stage-writers.md for writers added since; re-check the domain suites against the new code                 | alongside step 1 |
| 3    | All           | **Sync gate:** typecheck, lint, prettier, owners, depcruise ratchet, alias ratchet, full per-file suite, agents:lock, build, worker and dev-server boot. Then a reviewer verdict | 1 day            |
| 4    | Dev 3         | Rebase #70, #63, #67, #68, #58, #66 on the synced main                                                                                                                           | after step 3     |
| 5    | Dev 1 + Dev 2 | Finish Phase 5 (remaining writers + `@ats/pipeline`, map §11 R1), then Phases 6 and 7                                                                                            | about 2 weeks    |
| 6    | Dev 3         | Phase 8 (apps/deploy), 9b shadow services                                                                                                                                        | alongside step 5 |
| 7    | All           | Final sync, then cut-over (Phase 10)                                                                                                                                             | last days        |

## Staying in step from now on

- **Sync every 2–3 days** with `sync.mjs`, so each catch-up stays small.
- **Freeze briefly at the end:** a live-repo freeze of about 2–3 days before cut-over, for the final sync only. No weeks-long freeze.

## Rules (unchanged)

- Never merge with red CI. Branch protection is enforced for admins.
- Invariant-touching PRs (auth, tenancy, erasure, AI gateway, audit, agents, stage/pipeline logic) need the reviewer's verdict BEFORE merge.
- One owner per package. Dev 1 owns the shared files and `SOURCE_SHA`.
- Every worktree gets its own `bun install` and its own `*_test` database. Never the shared dev DB.

## To confirm with the product owner

- The production target for cut-over: GKE `ats-agent-prod` (live from `dev/combined` since 2026-11-27), not the old `atsiq` namespace.
