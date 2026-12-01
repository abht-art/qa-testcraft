/**
 * Regression tests for the draft format (scripts/draft.ts): parsing, rendering, and that what it renders
 * passes `validate` (lintDraft). No dependencies:
 *   npm test
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { briefCoverage, parseDraft, renderDraft } from "./draft.ts";
import { CHECKS } from "./draft-baseline.ts";
import { lintDraft, parseCsv } from "./qmetry-api.ts";

const HEADER = {
  cases: ["ID", "Name", "Objective", "Precondition", "Priority", "Status", "Owner", "Coverage", "Covers", "Technique", "Level", "Steps", "Step Test Data", "Step Expected Results"],
  rtm: ["Requirement ID", "Requirement", "Type", "Source", "Covered By"],
};

const DRAFT = `# Requirements
R1 | Functional | Ticket AC 1 | The form opens pre-filled with the loaded period
R2 | Functional | Ticket AC 2 | A failed load shows an error state
R3 | Functional | Ticket AC 3 | The end month can't be before the start month

# Module: Period editing
Setup: Logged in as admin ADM-1; config CFG-A is open on the Edit screen.

## NEG Normal EP UI R3 | end month before the start month is refused
Objective: Proves the order check stops an end month before the start month.
Pre: CFG-A runs Juni 2026 to Juni 2026.
- Set Berlaku sampai to Mei 2026 | Mei 2026 | The month is refused or the field shows the order message
- Check Simpan | Simpan is disabled

## POS High EP UI R3 | later end month is accepted
Objective: Proves a valid end month is accepted.
Pre: CFG-A runs Juni 2026 to Juni 2026 with nothing changed yet.
- Set Berlaku sampai to Juli 2026 | Juli 2026 | The field shows Juli 2026 with no message

# Module: Loading and prefill
Setup: Logged in as admin ADM-1 on the Tipe Insentif list.

## POS High EP UI R1 | active config opens pre-filled
Objective: Proves the form shows the loaded config.
Pre: Config CFG-A is active, Juni 2026 to Juni 2026.
- Choose Edit on the CFG-A row | CFG-A | The form shows Juni 2026 to Juni 2026

## FAIL High EG UI R2 | failed load shows an error state
Objective: Proves a failed load shows an error state instead of the form.
Pre: The detail request for CFG-A is blocked in the browser developer tools.
- Choose Edit on the CFG-A row | CFG-A | An error state shows with a way back to the list; no form renders
`;

function render(text: string) {
  const { draft, problems } = parseDraft(text);
  assert.deepEqual(problems, []);
  return renderDraft("PROJ-1", draft, HEADER);
}

describe("parseDraft", () => {
  test("reads requirements, modules, setups and cases", () => {
    const { draft, problems } = parseDraft(DRAFT);
    assert.deepEqual(problems, []);
    assert.equal(draft.requirements.length, 3);
    assert.deepEqual(draft.modules.map((m) => m.name), ["Period editing", "Loading and prefill"]);
    assert.equal(draft.cases[0].technique, "Equivalence Partitioning");
    assert.deepEqual(draft.cases[0].steps[1], { step: "Check Simpan", testData: "", expected: "Simpan is disabled" });
  });

  test("reports unreadable lines with their line numbers", () => {
    const bad = DRAFT.replace("## NEG Normal EP UI R3 |", "## NEG Normal XX UI R3 |").replace("- Check Simpan | Simpan is disabled", "- Check Simpan | a | b | c");
    const { problems } = parseDraft(bad);
    assert.ok(problems.some((p) => /line 9: technique "XX"/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /line 13: a step is/.test(p)), problems.join("\n"));
  });

  test("a case needs an Objective and steps", () => {
    const { problems } = parseDraft(DRAFT.replace("Objective: Proves a valid end month is accepted.\n", ""));
    assert.ok(problems.some((p) => /no Objective/.test(p)));
  });
});

describe("renderDraft", () => {
  test("renders CSVs that pass validate", () => {
    const r = render(DRAFT);
    assert.deepEqual(r.problems, []);
    const lint = lintDraft("PROJ-1", r.cases, r.rtm);
    assert.deepEqual(lint.problems, []);
    assert.equal(lint.cases, 4);
  });

  test("orders rows by module, positive cases first, and numbers each prefix in file order", () => {
    const r = render(DRAFT);
    assert.deepEqual(r.ids.map((x) => x.id), ["TC-POS-01", "TC-NEG-01", "TC-POS-02", "TC-FAIL-01"]);
    assert.equal(r.ids[1].name, "Period editing: end month before the start month is refused");
  });

  test("joins the module setup into each Precondition and fills None for empty test data", () => {
    const [, row] = parseCsv(render(DRAFT).cases);
    assert.equal(row[3], "1. Logged in as admin ADM-1.\n2. Config CFG-A is open on the Edit screen.\n3. CFG-A runs Juni 2026 to Juni 2026 with nothing changed yet.");
    const neg = parseCsv(render(DRAFT).cases)[2];
    assert.equal(neg[12], "1. Mei 2026\n2. None");
  });

  test("computes Covered By, and keeps GAP rows uncovered", () => {
    const text = DRAFT.replace("R2 | Functional | Ticket AC 2 | A failed load shows an error state", "R2 | Functional | Ticket AC 2 | A failed load shows an error state\nR4 | Functional | Ticket AC 4 | Rows are sorted by level | GAP");
    const rtm = parseCsv(render(text).rtm);
    assert.deepEqual(rtm[4], ["R3", "The end month can't be before the start month", "Functional", "Ticket AC 3", "TC-POS-01, TC-NEG-01"]);
    assert.equal(rtm[3][4], "GAP");
  });

  test("a covered requirement marked GAP is a problem", () => {
    const r = render(DRAFT.replace("A failed load shows an error state", "A failed load shows an error state | GAP"));
    assert.ok(r.problems.some((p) => /R2 is marked GAP but is covered/.test(p)));
  });

  test("generates the baseline cases and their requirements after the ticket's own", () => {
    const text = `${DRAFT}
# Baseline
page: Edit Config screen
module: Loading and prefill
reach: Choose Edit on the {record} row
record: config CFG-A
otherRecord: config CFG-B
idName: configId
request: GET /api/configs/{id}
mainAction: change the end month and open the Simpan dialog
noAccessUser: viewer account VIEW-1
storedTextField: the config note
checks: ${Object.keys(CHECKS).filter((c) => c !== "invalid-query" && c !== "view-only").join(", ")}
`;
    const r = render(text);
    assert.deepEqual(r.problems, []);
    const lint = lintDraft("PROJ-1", r.cases, r.rtm);
    assert.deepEqual(lint.problems, []);
    assert.equal(lint.requirements, 7);
    assert.equal(r.ids.at(-1)!.name, "Layout and accessibility: Edit Config screen while the screen is freely resized");
    // Baseline cases carry their own setup (the module's, by default), not a second copy of it.
    const rows = parseCsv(r.cases);
    const malformed = rows.find((x) => /malformed/.test(x[1]))!;
    assert.equal(malformed[3].split("Logged in as admin ADM-1").length, 2);
  });

  test("a baseline module that is not declared is a problem", () => {
    const r = render(`${DRAFT}\n# Baseline\npage: P\nmodule: Nowhere\nsetup: S\nreach: Open {record}\nrecord: A\notherRecord: B\nrequest: GET /x\nmainAction: save\nchecks: refresh\n`);
    assert.ok(r.problems.some((p) => /baseline module "Nowhere"/.test(p)));
  });
});

describe("briefCoverage", () => {
  const BRIEF = "Admin ADM-1 edits config CFG-A. AC 1 loads. AC 2 fails with AGEING_CONFIG_NOT_FOUND. AC 3 orders the period. AC 4 refuses DUPLICATE_AGEING_CHANNEL.";

  test("names each Acceptance Criteria number no requirement cites, and each code no case mentions", () => {
    const { draft } = parseDraft(DRAFT);
    const w = briefCoverage(BRIEF, draft);
    assert.ok(w.some((x) => x.startsWith("AC 4 ")));
    assert.ok(!w.some((x) => /^AC [123] /.test(x)));
    assert.ok(w.some((x) => x.startsWith("AGEING_CONFIG_NOT_FOUND ")));
    assert.ok(w.some((x) => x.startsWith("DUPLICATE_AGEING_CHANNEL ")));
  });

  test("names each label the cases use that the brief never does", () => {
    const { draft } = parseDraft(DRAFT.replace("Pre: CFG-A runs Juni 2026 to Juni 2026.", "Pre: Run RUN-J holds snapshot SNAP-E2 for CFG-A."));
    const w = briefCoverage(BRIEF, draft).filter((x) => /not in the brief/.test(x));
    assert.deepEqual(w.map((x) => x.split(" ")[0]), ["RUN-J", "SNAP-E2"]);
  });

  test("names each abbreviation the cases use that the brief never does", () => {
    const { draft } = parseDraft(DRAFT.replace("Pre: CFG-A runs Juni 2026 to Juni 2026.", "Pre: CFG-A runs Juni 2026 to Juni 2026 for the SP and its RSO; GET returns NULL."));
    const w = briefCoverage(BRIEF.replace("AC 1 loads.", "AC 1 loads for the RSO."), draft).filter((x) => /not in the brief/.test(x));
    assert.deepEqual(w.map((x) => x.split(" ")[0]), ["SP"]);
  });

  test("a source citing a list or range of criteria counts for each of them", () => {
    const { draft } = parseDraft(DRAFT.replace("Ticket AC 3 |", "Ticket AC 2 to 4 |").replace("shows an error state", "shows AGEING_CONFIG_NOT_FOUND as an error state"));
    const w = briefCoverage(BRIEF, draft);
    assert.ok(!w.some((x) => /^AC \d/.test(x)));
    assert.ok(!w.some((x) => x.startsWith("AGEING_CONFIG_NOT_FOUND ")));
    assert.deepEqual(w.length, 1);
  });
});
