# Test Case Review Checklist

The list a drafted set of test cases is checked against before anyone acts on it. Every item is verifiable by looking at the two output files, so a reviewer never has to work out what the cases should have contained before judging what they do contain.

## Who runs this and when

| Who | When | What they focus on |
|---|---|---|
| `write-draft` and `validate` | Every time a draft is rendered or a CSV is checked | The items a machine can decide: C, F, T2 to T5, D1, H3, H4, H6, W2, W4 (dashes), W5 and X3. A failing file is never written or pushed. |
| The `test-craft` agent | While planning its draft | The coverage and honesty items it is most often sent back on (D2 to D7, S1 to S10, H1, H2, X3), checked against its plan before writing. It does not read this file. |
| QA reviewer | At the review gate, before any case is marked Approved | Every item, with most attention on coverage, scenario categories, and whether a step is actually executable by someone who didn't write it. |
| Developer reviewer | On complex or high-risk features | Technical accuracy: sections D, F4 to F8, H3 to H7, S3 and S10, where knowing the real system behavior is what makes the judgement possible. |

## How to record a result

Each item gets one of four outcomes, never a silent skip:

- **Pass**, verified against the files.
- **Fail**, with what's wrong. A reviewer sends it back.
- **Not applicable**, with the reason it doesn't apply to this ticket.
- **Could not check**, with what was missing. Never report Pass on something that wasn't actually verified.

Anything that fails and can't be fixed from the available sources belongs in Gaps Flagged, not in a passing result.

## T. Traceability

- [ ] **T1** Every Acceptance Criteria point in the ticket, and every relevant PRD or Tech Spec statement, appears as its own RTM row. Nothing in the sources is missing from the matrix.
- [ ] **T2** No RTM row restates another, and no row merges two distinct behaviors to save space.
- [ ] **T3** Every RTM row has a Type of Functional, Non-functional, or Technical, and a Source specific enough to trace back to a named ticket AC item, PRD section, Tech Spec section, or Figma frame, or `Team standard: web frontend baseline` for the rows that baseline adds, or `Confirmed by <name> before drafting` for behavior the user confirmed.
- [ ] **T4** Every RTM row's Covered By column names at least one test case ID, or holds `GAP` for a requirement deliberately left uncovered and listed under Gaps Flagged. No Covered By cell is empty.
- [ ] **T5** Every ID in Covered By exists in the test case file and lists that requirement in its Covers, and every value in a case's Covers column exists in the RTM and lists that case in Covered By. No orphan or one-sided link on either side.

## D. Derivation

- [ ] **D1** Every case names the technique that produced it, and it is one of the six in the standard.
- [ ] **D2** Every requirement accepting a range or set of inputs has at least one valid class case and one invalid class case.
- [ ] **D3** Every numeric range, limit, date, or size has cases at the boundary, one below, and one above, at both ends where both ends exist.
- [ ] **D4** Every requirement where two or more conditions combine has cases beyond the obvious combination.
- [ ] **D5** Every status or stage change has a case for each valid transition, plus at least one attempt at an invalid one.
- [ ] **D6** No case exists that no technique produced. Nothing was improvised in to pad the count.
- [ ] **D7** Nested data (lists inside lists) has none, one, and several items at every level, not only the innermost, including the whole record having nothing to show where the sources say empty lists are hidden.

## S. Scenario coverage

- [ ] **S1** Every functional requirement has a positive case for its golden path.
- [ ] **S2** Every input, external system call, and known failure mode has a negative case.
- [ ] **S3** Security considered: authentication, authorization, user input reaching a query, stored text shown on screen, a page reachable by direct URL, sensitive data. Covered by a TC-SEC case, or ruled out with a stated reason. "The page is read-only" is not a reason on its own.
- [ ] **S4** Performance considered: any stated response time, throughput, or concurrency expectation. Covered or ruled out with a reason.
- [ ] **S5** Accessibility considered: any added or changed user-facing UI. Covered or ruled out with a reason.
- [ ] **S6** Compatibility considered: behavior that could differ across browsers, devices, screen sizes, or operating systems. Covered or ruled out with a reason.
- [ ] **S7** No prefix is used whose trigger isn't actually met by this ticket.
- [ ] **S8** Depth matches the tier requested. Smoke stops at the golden path, plus the web frontend baseline's Smoke checks on a web frontend ticket. Critical adds main error paths, key boundaries, and permission rules. Full covers every class, every boundary, every rule combination, and all applicable non-functional checks.
- [ ] **S9** Web frontend baseline, on a web frontend ticket: an RTM row each for URL handling and responsive layout, with the URL variants the standard sets for this tier, built from the real page (the description's page URL, path only with the host as `{{baseUrl}}`, or else its menu path with the tester noting the URL), never from a guessed route or an API path, and the screen sizes for this tier, including the free resizing case at Critical and Full. A page that can't be located is under Gaps Flagged. Any URL behavior the sources don't state is under Gaps Flagged, not invented. Ruled out with a reason when the ticket isn't a web page.
- [ ] **S10** Web frontend baseline, robustness and safety, on a web frontend ticket at Critical or Full: an RTM row each for loading and navigation robustness and for safe display and access, with a case for every check the standard sets for this tier whose "applies when" is met (switching records, opening a second record, loading state, network failure and retry, refresh, browser Back, stored text, session ended, no access, view only), and each check that doesn't apply named with its reason. Responsive layout uses one fixed sizes case with a step per size, not a case per size.

## F. Fields, every case

- [ ] **F1** ID is unique and follows `TC-<PREFIX>-<sequence>`, sequence starting at 01 per prefix.
- [ ] **F2** Name names the specific scenario, not a number or a category, and `<ID> <Name>` fits in 255 characters.
- [ ] **F3** Covers names at least one valid requirement ID.
- [ ] **F4** Level is one of UI, API, Integration, Database, or E2E, and matches what the steps actually exercise.
- [ ] **F5** Objective states what the case proves in one or two sentences. Precondition states what must be true before step 1 of this case: the specific role or account, the record and its state, and the feature flag or configuration where it matters, or "None". It is specific to this case, not a generic line like "User is logged in", and no other case in the file has the same Precondition. It is a numbered list, one condition per line, and names records as the sources do or by their state, with no invented codes such as `RUN-J` or `SP-1`, and no abbreviation the sources don't use (such as "SP" for salesperson).
- [ ] **F6** Step Test Data names the specific accounts, records, payloads, or values each step uses, or `None` for a step that uses none. No step leaves a tester inventing data.
- [ ] **F7** Each case is one row. In `Steps`, `Step Test Data`, and `Step Expected Results`, every line starts with `1. `, `2. `, and so on without gaps, the three cells have the same number of lines, each step line is a single action, and the steps are executable by a tester who didn't write them.
- [ ] **F8** Every step has an expected result line that is an observable outcome, never `None`, and the last step's result settles pass or fail. Not "works correctly", not "no errors".
- [ ] **F9** Priority is exactly `High`, `Normal`, or `Low` and follows the risk definitions. High means the golden path, the main error path, one record's data showing on another record's screen, or money, authentication, or data loss. Normal means core business logic. Low means UI or cosmetic. At least one case is High.
- [ ] **F10** Status is `Draft`, Coverage holds the Jira ticket key, Owner is empty, and there is no Folder column.
- [ ] **F11** No step line in the three step cells contains a line break of its own, and no case is split across more than one row.

## W. Writing quality

- [ ] **W1** One case checks one thing. No case folds several requirements together because they happen to be related. Covers names at most three requirements, and a case covering more than one starts each expected result line with the requirement it checks.
- [ ] **W2** No case depends on another case having run first. Every Precondition states its own setup in full and never names another case.
- [ ] **W3** Steps describes what the tester does, Step Expected Results describes what the system does. The two are not mixed into one column. No step is a bare "Read the X field" with `None` as data when X appeared on the screen the previous step opened.
- [ ] **W4** House style holds: no dashes used as mid-sentence punctuation, no unexplained jargon or acronym codes, "Developers" rather than "Development".
- [ ] **W5** Cases are grouped by module as the standard sets: every Name starts with `<Module>: `, each module's rows sit together in the order a tester meets them, positive cases come first within a module, and responsive layout and accessibility cases form the last module.

## X. Cross-checks

- [ ] **X1** Duplication was checked against the existing repository, with any resembling pair named by both IDs, or reported plainly as not performed because existing cases weren't accessible.
- [ ] **X2** Regression impact was checked, naming existing cases this ticket's behavior change makes wrong, or reported plainly as not performed.
- [ ] **X3** No two cases drafted in this run duplicate each other, and no case's only check is one another case already asserts with the same equivalence class.

## H. Honesty and safety

- [ ] **H1** Nothing asserts behavior the sources didn't state. Anything inferred sits in Gaps Flagged rather than being written as fact.
- [ ] **H2** Contradictions and ambiguities between ticket, PRD, Tech Spec, and design are named specifically in Gaps Flagged, not silently resolved by picking one.
- [ ] **H3** No API case contains a real hostname or a real credential. Host is `{{baseUrl}}`, auth is `{{authToken}}`, paths only.
- [ ] **H4** Every API case has a request step stating the method and path (body in Step Test Data), with an expected result stating the status code and the response fields being asserted.
- [ ] **H5** No real customer data, personal data, or production identifier appears in Test Data.
- [ ] **H6** Every expected result can be marked Pass or Fail. None defers the answer ("whichever status the backend returns", "note which page opens", "not specified", "requires clarification").
- [ ] **H7** No case drives the system outside its stated contract (data in an order or shape the sources say it never returns) and then asserts what it does. Where the outcome is unstated, the case asserts only what must hold either way, or there is no case and the point is in Gaps Flagged.

## C. File format

- [ ] **C1** Both files exist at the expected paths, with the ticket ID lowercased.
- [ ] **C2** The header row is exactly the one in the standard, on the first line, with nothing above it.
- [ ] **C3** Every field containing a comma, double quote, or line break is wrapped in double quotes, with inner quotes doubled.
- [ ] **C4** The test case file has one row per case, its row count matches the number of cases drafted, and every ID appears once. The RTM row count matches the requirements. No blank rows, no summary row, no trailing separator.
- [ ] **C5** `node scripts/qmetry-api.ts validate --ticket <ticket-id>` reports `"ok": true`.

## G. Handoff

- [ ] **G1** No case is marked Approved. Everything is `Draft` until a human reviews it.
- [ ] **G2** Automation candidates are named by ID, with the cases better kept manual identified too.
- [ ] **G3** Gaps Flagged lists every uncovered RTM row and every source point too unclear to draft a confident case from.
- [ ] **G4** The audit trail reports the coverage tier used, which sources were actually read, the requirement and case counts, and the date.
- [ ] **G5** Overview, automation candidates, gaps, and audit trail are in the response, not written into the CSV files.
