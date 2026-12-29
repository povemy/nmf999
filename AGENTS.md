# AGENTS.md — Standing Rules for AI Agents Working in This Repo

> Persistent policy layer for any AI agent (Z.ai, Claude Code, etc.) operating
> in this repository. Read this BEFORE touching git. Mandated by the user.

## Rule 1 — GIT PUSH POLICY (HARD RULE, user-mandated 2026-12-03)

**NEVER run `git push` (to any remote, any branch, at any time) unless the
user has EXPLICITLY requested a push in the current conversation.**

- "Push it", "push to git", "sync to GitHub" = explicit request → allowed, once, for that request.
- Assumed/implied intent ("keep the repo updated", "when done, push") = NOT a request.
- Local commits are fine — the prohibition applies to PUSH only.
- Technical enforcement: `.git/hooks/pre-push` blocks every push unless the
  single command is run as `NMF_ALLOW_PUSH=1 git push ...`. If that hook is
  ever missing, treat this rule as if the hook were still in place.
- When the user explicitly requests a push, run:
  `NMF_ALLOW_PUSH=1 git push origin main`

## Rule 2 — SECRETS (NEVER COMMIT / NEVER PUSH)

- Never commit or push: `.env*`, `credentials.md`, `upload/.env.vault`,
  `ENV-CREDENTIALS.md`, `.staging-mfa-key`, agent transcripts/screenshots.
- All are gitignored — keep them that way.
- `credentials.md` (gitignored) holds the GitHub PAT record — see §6 there.

## Rule 3 — Repo context

- Live repo: https://github.com/povemy/nmf999 (private, branch `main`).
- `legacy` remote (nomofeev22, public) and `legacy-main` branch hold OLD
  history that contains previously leaked secrets — never push there, and
  never resurrect files from that history without a secrets review.
- Feature specs & session journals: `docs/<feature>/`. Workplan rule 5
  applies repo-wide: any done-marked task in a doc must cite its pushed
  commit SHA.

## Rule 4 — Post-reboot resurrection (2026-12-22 incident, user-facing)

The sandbox platform reboots periodically (observed 2026-11-19, 2026-12-07,
2026-12-22). A reboot restores FILES but kills every user-space process —
nothing auto-starts the stack (no crontab/systemd; PID 1 only restores the
project tree). If ALL app ports are dark (:3000 preview, :3002 dev, :3003
chat hub, :3005 scheduler, :3006 image-worker), the fix is ONE command:

    bun run dev

It self-heals the whole stack: secrets → preview rebuild if wiped → preview
server + supervisor → mini services → dev :3002. The rebuild is memory-shaped
(tsc gate in its own process, then compile-only build — see
scripts/lib/preview-build.ts) and the chain WAITS for an in-flight rebuild
(scripts/wait-preview-build.ts) so the cold build is never OOM-killed by the
dev tier again. Run it detached (setsid/nohup); it is idempotent — safe to
run even when parts of the stack are already up. Do not start pieces manually
unless diagnosis shows a specific failure.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
