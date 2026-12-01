---
description: Start or finish the review of a ticket's drafted test cases, recording when it happened
argument-hint: <ticket-id> [done|status]
---

# QA Review

Records the review between drafting and pushing, so the weekly metrics can report review time on its own: not the time the CSVs waited for a reviewer, and not the time between the review and the push.

Input: $ARGUMENTS

`write-draft` leaves a ticket's CSVs locked (`docs/test-cases/<ticket-id>-test-cases.csv.locked` and `<ticket-id>-rtm.csv.locked`, ticket ID lowercased). Starting the review unlocks them, and that moment is the review's start. The scripts own the ticket's timeline (`<ticket-id>-timeline.json`: the drafting runs and the review rounds); never edit or delete it.

The ticket ID is required; ask for it if missing. Then follow the section for the second argument.

## No second argument: start the review

1. Run `node scripts/qmetry-api.ts review-status --ticket <ticket-id>` and act on `state`:
   - `null` with `files: "missing"`: nothing is drafted. Stop and say to run `/test-craft <ticket-id>` first.
   - `"in_review"`: someone already started. Say who and since when (the last entry in `rounds`), and stop. Finishing it is `/qa-review <ticket-id> done`.
   - `"locked"`, or `"done"` (reopening a finished review to change the CSVs), or `null` with `files: "unlocked"` (CSVs drafted before the review gate): go on.
2. Ask who is reviewing, unless the user already said. Never default the name.
3. Run `node scripts/qmetry-api.ts review-start --ticket <ticket-id> --reviewer "<name>"`. Claude Code asks permission first, since the start time is recorded under the reviewer's name. Exit code 3 means the ticket is already pushed: changes go into QMetry instead.
4. Tell the user the review started at the recorded time, give both CSV paths, and point them to the checklist in `.claude/skills/test-case-design/checklist.md`. Say that when they finish, they run `/qa-review <ticket-id> done`, even if the push happens another day.

## `done`: finish the review

1. Run `review-status` as above. If `state` isn't `"in_review"`, say what it is and stop.
2. Ask, in one message:
   - **Did you finish just now?** If not, when (for example "today 17:30" or "yesterday 16:00"). The end can't be before the start or in the future.
   - **About how many minutes did you spend on it, not counting breaks?** Optional; it is shown next to the measured time, not instead of it.
3. Run `node scripts/qmetry-api.ts review-done --ticket <ticket-id>`, adding `--at "<YYYY-MM-DD HH:MM>"` (this machine's time zone) when the review ended earlier and `--active-minutes <n>` when they gave one. Claude Code asks permission first.
4. Report the review time (`reviewTime`) and the active minutes. Say the CSVs are now read-only: if anything needs changing before the push, reopen the review with `/qa-review <ticket-id>`, which starts a new round. Then the next step: `/qmetry-push <ticket-id>`, whenever convenient.

## `status`

Run `review-status` and report `state`, the drafting time (`draftTime`, from `drafts`), each review round (reviewer, start, end), the review time so far, and `next`.

## How the time is counted

- **Review time** is start to done, for every round, added up. A ticket reviewed, re-drafted and reviewed again counts both rounds; the time between them doesn't count.
- **Drafting time** is each test-craft run that wrote the CSVs, added up the same way: a re-draft adds its own run, not the time since the first draft. A run counts its ticket brief (reading the ticket) and the drafting itself, not the time spent answering the brief's questions in between.
- **A re-draft** (`/test-craft` with consent to overwrite) ends an open round at the time the new CSVs are written, and locks them again.
- **Forgot to mark it done?** `/qmetry-push` asks when the review ended and records that as reported, not measured.
- **Matrix creation time**, the weekly figure, is drafting time plus review time. The push writes both onto the QMetry test cycle, where `metrics` reads them.

## House style

No em-dashes or en-dashes as mid-sentence punctuation. No unexplained jargon or acronym codes. Use "Developers", not "Development", for the role name.
