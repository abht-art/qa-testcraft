# CLAUDE.md

Guidance for Claude Code in this repository. Read it before changing anything here.

## What this is

A Claude Code workflow for QA teams on **QMetry Test Management for Jira (QTM4J) Cloud**: it drafts test cases from Jira tickets, gates them through human review, pushes them into QMetry, and records automated results against them. It is a configuration repository with a few dependency-free TypeScript scripts, not an application.

The workflow itself is generic: nothing in `scripts/` or `.claude/` may name a company, Jira site, or project. Use `PROJ-123`, `PROJ-TC-3` and `your-site.atlassian.net` in docs and examples. Team values live in `qa.config.json`, which is gitignored and created per clone with `/qa-setup`.

## Commands

```bash
npm run doctor                                  # setup check: Node, config, token, the project's real priorities/statuses
npm run typecheck                               # run after any script change
node scripts/qmetry-api.ts validate --ticket PROJ-123    # lint drafted CSVs against the standard (no network)
node scripts/qmetry-api.ts write-draft --ticket PROJ-123 --draft docs/test-cases/proj-123-draft.md [--brief <brief>]   # the agent's draft to both CSVs, written locked and only if they pass
npm test                                        # regression tests for the CSV parser, validate, push helpers and run monitor
node scripts/run-monitor.ts report <agent-transcript.jsonl>   # rebuild a run report by hand
node scripts/qmetry-api.ts search-testcases --text "login" --text "logout"   # existing QMetry cases, one search per --text (read-only)
node scripts/qmetry-api.ts metrics [--week 2026-10-12]       # weekly creation time and scenarios per feature, from QMetry (read-only)
node scripts/qmetry-api.ts review-status --ticket PROJ-123    # the review gate's state and rounds (review-start and review-done record them)
```

Slash commands: `/qa-setup [sample ticket]` (builds `qa.config.json` from the Atlassian MCP and QMetry), `/test-craft <ticket>[,<ticket>...] [smoke|critical|full] [--prd] [--spec] [--figma]`, `/test-craft-manual <ticket> [tier] [--issue-id]` (the same drafting from pasted ticket content, without the Jira MCP), `/qa-review <ticket> [done|status]` (starts and finishes the review, recording its times), `/qmetry-push <ticket> [rollback]`.

Node 22.18+ runs the `.ts` scripts directly. `npm install` only adds type definitions for `tsc`.

## Architecture

Each concern has one owner. Change a thing where it is owned, and don't copy its details elsewhere.

| Concern | Owner |
|---|---|
| Gathering inputs that need a conversation (questions, overwrite consent, design access) | `.claude/commands/test-craft.md` |
| Reading the Jira ticket, PRD and Tech Spec sections and Figma design, writing a brief file (the documents and design, and only an index of the ticket, which the `test-craft` agent fetches itself), and listing unstated behavior to ask about | `.claude/agents/ticket-brief.md` |
| Gathering pasted ticket content without the Jira MCP; everything after that defers to `/test-craft` | `.claude/commands/test-craft-manual.md` |
| Drafting workflow (search, draft, render and validate, report) and the draft format's documentation | `.claude/agents/test-craft.md` |
| The draft format: parsing, numbering, ordering, module setups, Covered By, rendering to CSV | `scripts/draft.ts` (run by `write-draft`) |
| Web frontend baseline cases, generated from the draft's `# Baseline` facts | `scripts/draft-baseline.ts` (follows "Web frontend baseline" in `test-case-design/SKILL.md`) |
| The test case standard: tiers, CSV headers, prefixes, fields, rules | `.claude/skills/test-case-design/SKILL.md` |
| Review checklist (humans; `validate` checks the machine-decidable items) | `.claude/skills/test-case-design/checklist.md` |
| The ticket's timeline (`<ticket>-timeline.json`: drafting runs and review rounds) and the review gate: locked drafts, their times and the checks the push makes on them | `scripts/review.ts`, run by `write-draft`, `run-monitor.ts` (drafting runs), `review-start`, `review-done` and `push` |
| Review conversation: who reviews, when it ended, active minutes | `.claude/commands/qa-review.md` |
| Push conversation: questions, dry run, confirmation | `.claude/commands/qmetry-push.md` |
| CSV to QMetry mapping, pre-push checks, push log, resume, rollback | `.claude/skills/qmetry-push/SKILL.md` |
| QMetry Open API calls: one typed function per endpoint, auth, retries | `scripts/qmetry-endpoints.ts` |
| CLI: doctor, lookups, search, validate/lint, write-draft, review-start/done/status, push, verify, rollback | `scripts/qmetry-api.ts` |
| Per-team settings: template, definition, loader | `qa.config.example.json` (copied to `qa.config.json`), `qa.config.schema.json` (allowed keys, types, descriptions; the loader reads its key lists), `scripts/config.ts` |
| Creating those settings from live Jira and QMetry values | `.claude/commands/qa-setup.md` |
| Automated results into QMetry (CI) | `scripts/qmetry-import-results.ts` (guide in `README.md`) |
| Run reports: step timing, CPU and memory sampling, tokens, rule-based findings, and the ticket-brief run folded into the ticket's report | `scripts/run-monitor.ts`, started and stopped by the `SubagentStart`/`SubagentStop` hooks in `.claude/settings.json` (for `test-craft` and `ticket-brief`); step markers listed in `.claude/agents/test-craft.md` |
| Run report Assessment (what went right and wrong, recommendations) | `.claude/agents/test-craft-reporter.md`, launched in the background by `.claude/commands/test-craft.md` |
| Sprint QA plan (self-contained template) | `.claude/skills/sprint-qa-plan/SKILL.md` |
| `.env` loading for scripts | `scripts/config.ts` (`loadEnvFiles`) |
| Weekly metrics: draft and review times from the ticket's timeline (draft times from run reports for tickets drafted before it recorded them), the test matrix comment on the test cycle that carries them (with the matrix creation time, drafting plus review), and reading them back | `draftSummary` in `scripts/review.ts`; `draftTimes`, `matrixComment`, `parseMatrixComment`, `metricsRow` and `metrics` in `scripts/qmetry-api.ts` |

Each test-craft run also gets `docs/run-reports/<ticket>-<time>/report.md` (timings per step, CPU, memory, tokens, findings), written by the hooks; the `test-craft-reporter` agent then fills in its Assessment. Renaming or adding a test-craft step means updating the marker table in the agent; the report follows the markers.

Flow: `/test-craft` has the `ticket-brief` agent read the ticket and its sources into a brief file, asks every question in one message, then the `test-craft` agent reads the ticket from Jira and the brief, and writes a compact draft (`docs/test-cases/<ticket>-draft.md`) and `write-draft` renders it into `docs/test-cases/<ticket>-test-cases.csv.locked` and `<ticket>-rtm.csv.locked` (ticket lowercased, written only when they pass `validate`, locked until review starts), and when the run ends the run monitor adds its start and end to the ticket's timeline `<ticket>-timeline.json` → `/qa-review` unlocks them and records the review's start → QA and Developers review the CSVs → `/qa-review <ticket> done` records the end and makes them read-only → `/qmetry-push` dry runs, gets a yes, pushes, and verifies, the same day or later → the push log `<ticket>-qmetry-push.json` records it, and the test cycle comment carries the draft and review times.

`docs/` is gitignored: drafts and push logs stay on the machine that made them, so resume and rollback run from that machine. The push also asks QMetry whether the ticket already has linked cases, which is what stops a second push from another machine. All user-facing documentation lives in `README.md`; don't add documents under `docs/`. `docs/audit/` is left over from an earlier version: nothing writes or reads it any more.

## Hard rules

- **Secrets.** Never read, print, source or edit `.env`. The scripts load it themselves. `.claude/settings.json` denies it.
- **What Claude can't read is set in `.claude/settings.json`**, not a `.claudeignore` (Claude Code doesn't read one). Add `Read(./path/**)` to `permissions.deny` to hide a path. Never deny `docs/test-cases/`: the agent writes there and the push reads it.
- **The agent is read-only against QMetry.** Only `/qmetry-push` creates or deletes anything there, and only after a dry run and the user's explicit yes. Push, rollback and create-folder are under `ask` in `.claude/settings.json`, so they always need the user's approval.
- **Every Open API call goes through `scripts/qmetry-endpoints.ts`.** Never call `fetch` for QMetry anywhere else in `scripts/qmetry-api.ts`. Writes are never retried except on 429. The one exception is `scripts/qmetry-import-results.ts`: it uses the separate Automation API and must stay a single dependency-free file that teams copy into their application repository.
- **Nothing is Approved in a CSV.** Drafts are `Draft`; the push is the approval, under the reviewer's name.
- **Timelines (`<ticket>-timeline.json`, drafting runs and review rounds) are never deleted or hand-edited**, and the locked CSVs are never renamed by hand: unlocking through `review-start` is what records the review's start. `review-start` and `review-done` are under `ask` in `.claude/settings.json`, since they record times under the reviewer's name; never run them for a reviewer who didn't ask.
- **Push logs are never deleted or hand-edited.** They block a double push, and resume and rollback read them. Undo a push with `rollback` (state becomes `rolled_back`); push again with `--after-rollback`, which archives the old log as `<ticket>-qmetry-push.rolled-back-<time>.json`.
- **The subfolder name starts with the ticket key.** The push adds it when missing: the cross-machine guard finds any push of a ticket by that folder.
- **Never assume QMetry values.** Priorities and statuses differ per project: read them (`doctor`, `meta`) and map through `qmetry.priorityMap`. Many projects have no `Approved` status and no `Normal` priority.
- **Requirement links use the numeric Jira issue ID** (`13227`), not the key. Resolve it with `getJiraIssue`.
- **Ask before overwriting** a ticket's existing CSVs.
- **Monitoring never blocks a run.** `scripts/run-monitor.ts hook` always exits 0 and only writes under `docs/run-reports/`, apart from adding a test-craft run that wrote a ticket's CSVs to its timeline. The reporter agent edits only the Assessment section of a report.

## Change checklists

- **CSV columns change:** update the header in `test-case-design/SKILL.md`, the mapping in `qmetry-push/SKILL.md`, `CSV_HEADER` and `lintDraft` in `scripts/qmetry-api.ts`, `renderDraft` in `scripts/draft.ts` (and the draft format in `.claude/agents/test-craft.md` if the agent supplies the field), and the checklist's F items, in one change.
- **Draft format change:** `scripts/draft.ts`, the format section of `.claude/agents/test-craft.md`, and a test in `scripts/draft.test.ts`, in one change.
- **Web frontend baseline change:** "Web frontend baseline" in `test-case-design/SKILL.md` and `scripts/draft-baseline.ts` together, then `npm test`.
- **New QMetry endpoint:** add a function to `scripts/qmetry-endpoints.ts` with its method and path from the [specification](https://app.swaggerhub.com/apis-docs/qmetry-ada/qtm4j_cloud/restapi).
- **New setting:** `qa.config.schema.json`, `scripts/config.ts` (type, default, validation), `qa.config.example.json`, the proposal table in `.claude/commands/qa-setup.md`, and the settings table in `README.md`.
- **Push log fields:** keep them optional, so older logs still resume and roll back.
- **Review gate or the test matrix comment change:** `scripts/review.ts` (or `matrixComment` and `parseMatrixComment` together, keeping older comments parseable), `.claude/commands/qa-review.md`, check 0 and the comment format in `qmetry-push/SKILL.md`, and a test in `scripts/push.test.ts`, in one change.
- **Any script change:** run `npm run typecheck` before committing; it must pass. A change to `parseCsv`, `splitNumbered` or `lintDraft` also needs `npm test` to pass, with a test for the new rule in `scripts/lint.test.ts`; a change to `scripts/draft.ts` or `scripts/draft-baseline.ts` needs one in `scripts/draft.test.ts`.

## Choosing the model

The `ticket-brief` agent uses `claude-sonnet-5` at `effort: low`, since it transcribes rather than reasons; the `test-craft-reporter` uses `claude-sonnet-5-5` at `effort: low`, since it only reads measured numbers (Haiku was too slow in practice).

The `test-craft` agent is pinned to `claude-opus-5-5` at `effort: high`. Test design is reasoning-heavy (decision tables, boundaries, contradictions across sources), so `high` is set explicitly and used for every run, whatever the tier or ticket size; `/test-craft` never lowers it. Run time follows how much the agent writes, which is why it writes a compact draft and leaves numbering, ordering, Covered By and the baseline cases to `write-draft`. Opus 5.5 gives stronger drafts with fewer checklist items coming back to the reviewer, at twice the cost of Sonnet 5.5. The model is pinned rather than aliased, so every teammate's drafts come from the same model. Change it in the agent's frontmatter as a reviewed change:

- `claude-sonnet-5-5`: half the cost of Opus 5.5 and faster, but expect more checklist items to come back to the reviewer.
- `claude-fable-5-1`: the most capable model, for very large or ambiguous tickets. Costs 2.5 times as much per token as Opus 5.5 and takes longer.

## House style (all generated documents)

- No em-dashes or en-dashes as mid-sentence punctuation.
- No unexplained jargon or acronym codes.
- "Developers" as the role name, not "Development".
- No mention of Product or BA in QA or Developer-level documents.
