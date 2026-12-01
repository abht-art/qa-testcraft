---
description: Draft test cases from ticket content you paste, without the Jira MCP, using the test-craft agent
argument-hint: <ticket-id> [smoke|critical|full] [--issue-id <number>] [--prd path] [--spec path] [--figma exported-file]
---

# Test Craft (manual input)

The same drafting as `/test-craft`, for teams without Jira MCP access: the user pastes the ticket, and that text is the only source of truth. Everything after the ticket is read follows `.claude/commands/test-craft.md`, so the two commands produce the same drafts.

Input: $ARGUMENTS

## Parse the arguments

- **Ticket ID**: required. Ask for it if missing.
- **Coverage tier**: `smoke`, `critical`, or `full`. Defaults to `testCases.defaultTier` in `qa.config.json`. Say which tier you used.
- **`--issue-id <number>`**: the ticket's numeric Jira issue ID, optional. It lets the agent find the cases QMetry already links to the ticket, and `/qmetry-push` needs it later.
- **`--prd <path>`** and **`--spec <path>`**: local files, optional. A link can't be opened without the MCP, so ask for the text instead.
- **`--figma <path>`**: a PDF or image exported from Figma, optional.

## Never fetch the ticket

Don't use the Atlassian MCP (Jira or Confluence), the Figma MCP, or any other tool to read the ticket or its linked documents, even if one is connected. The pasted content is the single source of truth: don't add requirements from anywhere else.

## Gather the input

1. Run step 1 of "Gather the inputs" in `.claude/commands/test-craft.md`: stop on an existing push log, and ask before overwriting existing CSVs.
2. Unless the user's message already has them, ask for these in one message and wait for the answer:
   - **Ticket title**, exactly as in Jira.
   - **Description**, in full. The Acceptance Criteria are part of it; treat every point there as a requirement.
   - **Numeric issue ID**, if not given with `--issue-id`. It is optional: if the user doesn't know it, say how to find it (open `https://<site>/rest/api/3/issue/<ticket-id>?fields=id` in a browser logged into Jira and copy `"id"`) and carry on without it.

   Don't launch the agent with an empty description. If the description has no testable Acceptance Criteria, say so and ask the user to add them.
3. Read a `--prd` or `--spec` file with Read, and keep only the part for this ticket.
4. Write the brief file the `test-craft` agent reads: `<scratchpad>/<ticket-id>-brief.md`, in the shape the `ticket-brief` agent uses (`.claude/agents/ticket-brief.md`, "Write the brief"), except that the Ticket section holds the pasted title, description and Acceptance Criteria word for word instead of "In Jira" (keep its Acceptance Criteria, Codes and Labels lines), the PRD and Tech Spec parts, and design notes from a `--figma` export. Don't launch `ticket-brief`; it reads Jira.

## Design

The design is needed when the title contains "frontend" or `--figma` was given (section 3 of `.claude/agents/ticket-brief.md`), with two differences: only a local export from `--figma` is read, and a Figma link is never opened. For a frontend ticket without `--figma`, ask once for an exported PDF or image, or whether to skip; skipping puts it under Gaps Flagged.

## Then, as in `/test-craft`

Ask the unstated behavior questions as `.claude/agents/ticket-brief.md` ("Unstated behavior") describes, in one message, then follow these sections of `.claude/commands/test-craft.md` unchanged: "Launch the agent", "Report back" and "Run report". When launching the agent, also tell it:

- The ticket content was pasted by the user and is in the brief, the only source; there is no Jira access and no cloud ID.
- The numeric issue ID, or that there is none, in which case it finds existing QMetry cases with `search-testcases --label <ticket-id>` and `--text` searches instead of `--issue-id`.

End with the next step: after review, run `/qmetry-push <ticket-id>`. Without the Jira MCP it asks for the numeric issue ID and the ticket title, so keep them at hand.
