---
description: Draft test cases for a Jira ticket using the test-craft agent
argument-hint: <ticket-id>[,<ticket-id>...] [smoke|critical|full] [--prd path] [--spec path] [--figma link-or-path]
---

# Test Craft

Gather the inputs with the `ticket-brief` agent, settle any questions, then launch the `test-craft` agent to draft test cases.

Input: $ARGUMENTS

## Parse the arguments

- **Ticket ID**: required. Ask for it if missing. Several IDs, comma or space separated, draft each ticket in its own agents, in parallel (see "Several tickets" below).
- **Coverage tier**: `smoke`, `critical`, or `full`. Defaults to `testCases.defaultTier` in `qa.config.json` (`critical` unless the team changed it). Say which tier you used.
- **`--prd <path or link>`**: the PRD document, optional.
- **`--spec <path or link>`**: the Tech Spec document, optional.
- **`--figma <link or path>`**: a Figma design link, or a local PDF or image exported from Figma, optional. Only needed when the ticket doesn't already link the design, or the link can't be opened. Giving it also makes the design be read on a ticket that isn't a frontend ticket.

Use the flags rather than guessing from position, so a single document reference isn't ambiguous between the PRD, the Tech Spec, and the design.

## Gather the inputs before launching the agent

The `test-craft` agent runs autonomously and can't hold a back-and-forth, so anything needing a question is settled here first. The reading itself is done by the `ticket-brief` agent, so the raw Jira issue, documents and Figma screenshots stay out of this conversation, which resends its whole context on every turn.

Keep the round trips down: issue independent calls in the same turn, and ask every question the run needs in one message instead of one at a time.

1. **Checks, in one turn.** Read `qa.config.json` for `jira.site`. Read `docs/test-cases/<ticket-id>-qmetry-push.json`: if it exists and its state isn't `"rolled_back"`, stop: the ticket's test cases are already in QMetry. Name the push log and don't launch anything. Check with `ls docs/test-cases/<ticket-id>-test-cases.csv* docs/test-cases/<ticket-id>-rtm.csv*` whether the CSVs exist, under their own names or locked (`.csv.locked`, waiting for review); if any exists, the user's consent to overwrite is one of the questions in step 3, since a previous draft may have been reviewed or edited.
2. **Read the sources.** Launch `ticket-brief` (Agent tool, subagent_type `ticket-brief`) with the ticket key, `jira.site` as the cloud ID (or "unknown" if unset or still `your-site.atlassian.net`), any `--prd`, `--spec` and `--figma` values, and the brief path: `<scratchpad>/<ticket-id>-brief.md`, using the scratchpad directory from the system prompt, or the system temporary directory if there is none. It returns a short summary, a "Needs a decision" list and the "Unstated behavior" questions; it doesn't paste the brief back, and you don't need to read it.
3. **Ask, once.** Put everything that needs the user into one message (AskUserQuestion, a few questions per call):
   - overwrite consent, when step 1 found existing CSVs;
   - each "Needs a decision" item (missing or unclear Acceptance Criteria, a document that couldn't be read, a design that is missing or couldn't be read). For a design, offer: fix access and retry, give an exported PDF path, or continue without it;
   - each "Unstated behavior" question, with its likely answers as options and a "leave open" option. Suggest that the answers also go into the ticket's Acceptance Criteria, so Developers build against the same behavior.

   If the Atlassian tools weren't available, ask the user to paste the ticket content, and write it to the brief path yourself. If nothing needs the user, skip this and say so.
4. **Follow up.** If the user gives a new design link or PDF, launch `ticket-brief` again with "design only", the design and the same brief path. If they continue without a design, tell the `test-craft` agent the design was skipped by the user. If they decline overwriting, or the Acceptance Criteria can't be turned into pass or fail checks and they have nothing more to give, stop.

## Launch the agent

Launch `test-craft` (Agent tool, subagent_type `test-craft`) with a short prompt: the brief path (it reads the documents and design notes from there, and fetches the ticket from Jira itself), `jira.site` as the cloud ID, the numeric Jira issue ID, the coverage tier, whether it may overwrite existing CSVs, the design status (as in the brief, or that the user skipped it), and the answers to the unstated behavior questions as confirmed behavior with the name of the person who answered, plus the points left open as open. Don't copy the brief into the prompt; writing it out again only costs time. Never describe a design that was read as optional.

Never pass `effort` on the Agent call: the agent always runs at the `high` set in its frontmatter, whatever the tier or ticket size, because test case quality comes first.

It searches QMetry for existing cases, reads the `test-case-design` standard, writes a compact draft (`docs/test-cases/<ticket-id>-draft.md`), and runs `write-draft`, which renders and validates the two CSV files in `docs/test-cases/`: the test cases (one row per case with numbered steps, mapped to QMetry fields) and the traceability matrix.

## Several tickets

Do step 1 for every ticket in one turn, then launch one `ticket-brief` agent per ticket in a single message, so they read in parallel. Ask the questions for all tickets in one message. Then launch one `test-craft` agent per ticket in a single message; each writes only its own ticket's files. Report each ticket's results as its agent returns. Every agent still runs the full workflow, so parallel runs cost more tokens, not quality.

## Report back

Pass on what it returns without rewriting or expanding it; the details are in the CSVs. It covers both file paths, the requirements and cases counts, the coverage tier used, the duplication and regression results (including any check it couldn't perform), `validate` warnings, automation candidates, and any flagged gaps.

End with the next step: the CSVs are locked until review starts. The reviewer runs `/qa-review <ticket-id>` to unlock them and start the review clock, reviews them (QA, and Developers for technical accuracy), runs `/qa-review <ticket-id> done`, and then `/qmetry-push <ticket-id>` pushes them, the same day or later.

## Run report

Hooks in `.claude/settings.json` time every step of the agent's run and sample CPU and memory. When the agent finishes they write `docs/run-reports/<ticket-id>-<yyyymmdd-hhmmss>/report.md` (ticket lowercased). Find the newest one with `ls -td docs/run-reports/<ticket-id>-*/ | head -1`.

- If it exists, launch the `test-craft-reporter` agent **in the background** (Agent tool, subagent_type `test-craft-reporter`, `run_in_background: true`), passing the report folder, the ticket ID, and the test-craft agent's closing summary as text. Don't wait for it. Tell the user the report path and that the assessment is being added. When the reporter finishes, relay its verdict and biggest problem in one or two lines.
- If it doesn't exist, say so in one line (the hooks may be turned off with `QA_RUN_MONITOR=off`, or the project's hooks weren't loaded) and don't launch the reporter.

If the agent stopped early (a missing input, an existing push log), the report is still written; launch the reporter anyway, since the run report explains where it stopped.
