---
name: test-case-design
description: The team test case design standard, how a test case is actually built. Load this whenever drafting, reviewing, or reformatting test cases. Covers the Requirement Traceability Matrix structure, the formal test design techniques to apply, coverage tiers, category prefixes, required fields, and verification rules. The test-craft agent reads it when it starts drafting.
---

# Test Case Design Standard

What a test case must contain and how to derive it. The `test-craft` agent supplies the workflow; `node scripts/qmetry-api.ts write-draft` turns its draft into the CSVs and `validate` checks every rule that can be checked by machine.

## Coverage tiers

Default to Critical and say so.

| Tier | Covers |
|---|---|
| Smoke | The golden path only, plus the baseline's Smoke checks on a web frontend ticket |
| Critical | Golden path, main error paths, key boundaries, permission rules: roughly 80% of real risk |
| Full | Every equivalence class, boundary and rule combination, and every applicable non-functional check |

## Requirement Traceability Matrix

Every distinct requirement in the ticket, PRD section and Tech Spec is one row: `R1`, `R2`, ... in the order met.

- **Requirement**: one line stating it. A row is a distinct behavior, rule or condition; never split one to inflate the count or merge two to save space.
- **Type**: `Functional`, `Non-functional` (optionally with the kind: `Non-functional (security)`), or `Technical` (data model, integration contract).
- **Source**: traceable: `Ticket AC 3`, the PRD or Tech Spec section, the Figma frame, `Confirmed by <name> before drafting` for behavior the user confirmed, `Team standard: web frontend baseline` for baseline rows.
- **Covered By**: the case IDs that validate it, or `GAP` for a requirement deliberately left without a case and listed under Gaps Flagged.

## Test design techniques

Derive every case from a technique, never improvise one, and name the technique on the case.

| Technique | Use when | Derive |
|---|---|---|
| Equivalence Partitioning | A range or set of inputs | One case per valid class and per invalid class |
| Boundary Value Analysis | Numeric ranges, limits, dates, sizes | On, just below and just above each boundary, at both ends |
| Decision Table | Two or more conditions decide the outcome | One case per meaningful combination, not just the obvious one |
| State Transition | Statuses or stages | Each valid transition, plus attempts at invalid ones |
| Pairwise | Many parameters would explode combinations | Every pair of values covered once |
| Error Guessing | A failure experience says is likely | Targeted cases for it |

**Every listed outcome gets a case.** Each error code, message, status or rule the sources name is checked by at least one case. When several share a flow (field-level validation codes), one case may check several, one step each, but none is left unnamed.

**Nested data** (lists inside lists): none, one and several items at every level, plus a stated maximum, and the whole record empty where the sources say empty lists are hidden.

There is no target number of cases: a criterion with seven distinct scenarios gets seven cases. Two cases are one when they differ only in bookkeeping, not in what they check.

## Category prefixes

IDs are `TC-<PREFIX>-<nn>`, numbered by the script. Use a prefix when its trigger is met, and don't skip one that is.

| Prefix | Use when |
|---|---|
| POS | Always: the golden path of each functional requirement |
| NEG | Input, an external call, a URL, or a failure mode |
| BND | Ranges, limits, thresholds, dates, pagination |
| RULE | A calculation, decision logic, or configurable rule |
| ROLE | Behavior gated by role, plan or user status |
| DATA | Behavior changes with data state (empty, partial, bulk, stale), at every level of nested data |
| FAIL | Multi-step processes, integrations, async work, any network load |
| SEC | Authentication, authorization, input reaching a query, stored text shown on screen, a direct URL, sensitive data. A read-only screen still qualifies |
| PERF | A stated response time, throughput or concurrency |
| A11Y | Added or changed user-facing UI |
| COMPAT | Behavior that could differ by browser, device, screen size or OS |

SEC, FAIL, PERF, A11Y and COMPAT are the ones most often missed; include them whenever triggered, even at Critical.

## Modules

Testers work one flow at a time, so cases are grouped by module: a screen area or flow a tester finishes in one sitting, named in the ticket's words, two to six per ticket (one for a small ticket). Every case belongs to one module; its Name is `<Module>: <scenario>`. Modules run in the order a tester meets them; within a module the order is POS, RULE, BND, DATA, NEG, FAIL, ROLE, SEC, PERF. Responsive layout and accessibility form the last module, `Layout and accessibility`.

## Case fields

- **Name**: `<Module>: <scenario>`, specific (`Bucket table: group with 3 rules shows 3 rows`).
- **Objective**: one sentence: what the case proves and why it matters.
- **Precondition**: what must be true before step 1 of this case alone: the account or role, the record and its exact state, any flag or configuration. A negative case states the setup that makes it negative. No two cases share one, none names another case, and "User is logged in" alone is never enough. A module's shared setup is written once and joined in by the script. It is a numbered list, one condition per line. Records are named as the sources name them (the Acceptance Criteria's "run R", the example's "R1") or by their state, never with an invented code like `RUN-J` or `SP-1`, and words are written out in full ("salesperson", not "SP") unless the sources abbreviate them.
- **Priority**: `High` (golden path, main error path, one record's data on another's screen, money, authentication, data loss), `Normal` (core business logic), `Low` (UI or cosmetic). At least one High per ticket.
- **Covers**: at most three requirement IDs. A case covering more than one starts each expected result with the requirement it checks: `(R3) Status shows "Aktif"`.
- **Level**: `UI`, `API`, `Integration`, `Database` or `E2E`, matching what the steps exercise.
- **Steps**: one action per step, executable by someone who didn't write it; each with the exact data it uses and an observable expected result. The last result settles the case. A check of values already on screen belongs in the previous step's result, not in a "Read the X field" step.
- **Status** is always `Draft` and **Owner** empty: the push into QMetry is the approval, under the reviewer's name. **Coverage** is the ticket key.

Every case runs alone, in any order. One case checks one thing.

**API cases**: never a real host or credential. Host `{{baseUrl}}`, auth `{{authToken}}`, paths only. The request step states method and path (body in its test data); its result states the status code and the fields asserted.

## When the sources don't state the outcome

An expected result must be markable Pass or Fail. Where the ticket, PRD, Tech Spec and design don't say what happens:

- Assert only what holds whatever the answer (no crash, no blank page, no other record's data), and list the open point under Gaps Flagged. If nothing holds either way, write no case.
- Never drive the system outside its stated contract and then assert what it does.
- Never defer the answer in a result ("whichever the backend returns", "not specified", "requires clarification"); `validate` rejects these.
- Name contradictions between sources under Gaps Flagged instead of picking one.

## Web frontend baseline

A ticket whose summary contains "frontend" and that adds or changes a browser page gets the team's baseline checks, whatever the sources mention. They are generated by `scripts/draft-baseline.ts` from a few facts about the page (the agent's `# Baseline` block), with one RTM row per group.

| Group | Check | Applies when | Tier |
|---|---|---|---|
| URL handling | `malformed-id`, `unknown-id` | The page URL carries an ID | Smoke: malformed-id only; Critical, Full |
| | `unknown-path` | Always | Smoke when the URL has no ID; Critical, Full |
| | `invalid-query` | The page reads a query parameter | Critical, Full |
| Loading and navigation | `switch-records`, `second-record` | The page shows one record of several | Critical, Full |
| | `loading`, `network-retry`, `refresh` | The page loads data from the server | Critical, Full |
| | `back` | The page is reached from another page | Critical, Full |
| Safe display and access | `session` | The page needs a login | Critical, Full |
| | `stored-text` | The page shows text a user typed | Critical, Full |
| | `no-access` | The page is limited to some roles | Critical, Full |
| | `view-only` | The page only shows data | Critical, Full |
| Responsive layout | `responsive` (laptop at 150% scale, iPad Air portrait and landscape, one case with a step per size) | Always | Smoke: iPad Air portrait; Critical, Full |
| | `resize` (free resizing from 1280 to 820 wide) | Always | Critical, Full |

Build the page's URL from the ticket's page URL or menu path, never from an API path. Where the sources state a behavior for these checks (an error message, a login redirect), give its exact text as `errorState`; where they don't, the generated cases assert only what holds either way. Full tier adds checks for incomplete responses and repeated clicks, written by hand. A native mobile screen is not a web frontend ticket.

## Verification and the report

Reported in the agent's response, not in the CSVs:

- **Coverage**: every requirement covered or marked GAP.
- **Duplication**: drafted cases resembling existing QMetry cases, both keys named, or that the search couldn't run.
- **Regression impact**: existing cases this ticket makes wrong, or that it couldn't be checked.
- **Gaps flagged**, **automation candidates** (by ID, and the ones better kept manual), and an **audit trail** (tier, sources read, counts, date).

`checklist.md` in this folder is the review checklist QA and Developers use at the review gate.

## CSV files

`write-draft` writes `docs/test-cases/<ticket>-test-cases.csv` (`ID,Name,Objective,Precondition,Priority,Status,Owner,Coverage,Covers,Technique,Level,Steps,Step Test Data,Step Expected Results`, one row per case, steps as numbered lines in three aligned cells, `None` for a step without data) and `<ticket>-rtm.csv` (`Requirement ID,Requirement,Type,Source,Covered By`). A reviewer editing a step by hand keeps the three step cells' numbering aligned and runs `validate`. How the columns become QMetry fields is owned by the `qmetry-push` skill.

## House style

No em-dashes or en-dashes as mid-sentence punctuation. No unexplained jargon or acronym codes. "Developers", not "Development".
