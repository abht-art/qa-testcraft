/**
 * Regression tests for the CSV parser and `validate` (lintDraft). No dependencies:
 *   npm test
 * Each test starts from a valid two-case draft and applies one mistake.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { lintDraft, parseCsv, splitNumbered } from "./qmetry-api.ts";

const HEADER = ["ID", "Name", "Objective", "Precondition", "Priority", "Status", "Owner", "Coverage", "Covers", "Technique", "Level", "Steps", "Step Test Data", "Step Expected Results"];
type Case = Record<string, string>;

const quote = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function baseCases(): Case[] {
  return [
    {
      ID: "TC-POS-01", Name: "Detail load: active config shows its header", Objective: "Proves the header renders.",
      Precondition: "User U of partner P is logged in; config C1 is active.", Priority: "High", Status: "Draft", Owner: "",
      Coverage: "PROJ-1", Covers: "R1", Technique: "Equivalence Partitioning", Level: "API",
      Steps: "1. Send GET {{baseUrl}}/v1/configs/{id}\n2. Check data.config", "Step Test Data": "1. id = C1\n2. None",
      "Step Expected Results": "1. HTTP 200 with status success\n2. data.config.status is \"active\"",
    },
    {
      ID: "TC-NEG-01", Name: "Detail load: unknown id is rejected", Objective: "Proves an unknown id returns 404.",
      Precondition: "User U of partner P is logged in; no config has id X.", Priority: "Normal", Status: "Draft", Owner: "",
      Coverage: "PROJ-1", Covers: "R2", Technique: "Error Guessing", Level: "API",
      Steps: "1. Send GET {{baseUrl}}/v1/configs/{id}", "Step Test Data": "1. id = X", "Step Expected Results": "1. HTTP 404 with error_code NOT_FOUND",
    },
  ];
}

const RTM = [
  "Requirement ID,Requirement,Type,Source,Covered By",
  "R1,Header is shown,Functional,Ticket AC1,TC-POS-01",
  "R2,Unknown id returns 404,Functional,Ticket AC2,TC-NEG-01",
];

function lint(mutate: (cases: Case[]) => void = () => {}, rtm: string[] = RTM) {
  const cases = baseCases();
  mutate(cases);
  const csv = [HEADER.join(","), ...cases.map((c) => HEADER.map((h) => quote(c[h] ?? "")).join(","))].join("\n");
  return lintDraft("PROJ-1", csv, rtm.join("\n"));
}

const has = (list: string[], code: string, text?: string) => list.some((p) => p.startsWith(`${code}:`) && (!text || p.includes(text)));

describe("validate", () => {
  test("the baseline draft passes with no warnings", () => {
    const r = lint();
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.warnings, []);
  });

  test("F5: preconditions that differ only by case or punctuation are the same", () => {
    const r = lint((c) => { c[1].Precondition = c[0].Precondition.toUpperCase().replace(";", ",").replace(/\.$/, ""); });
    assert.ok(has(r.problems, "F5", "share the same Precondition"));
  });

  test("X3: two cases with identical steps, data and results", () => {
    const r = lint((c) => { c.push({ ...c[0], ID: "TC-POS-02", Precondition: "User U2 of partner P is logged in; config C1 is active." }); },
      [RTM[0], 'R1,Header is shown,Functional,Ticket AC1,"TC-POS-01, TC-POS-02"', RTM[2]]);
    assert.ok(has(r.problems, "X3", "TC-POS-01, TC-POS-02"));
  });

  test("T2: the same requirement written twice", () => {
    const r = lint((c) => { c[0].Covers = "R1, R3"; }, [...RTM, "R3,header IS shown.,Functional,Ticket AC1,TC-POS-01"]);
    assert.ok(has(r.problems, "T2", "R3 restates R1"));
  });

  test("T4: an uncovered requirement blocks; GAP records it deliberately", () => {
    assert.ok(has(lint(() => {}, [...RTM, "R3,Sort order,Functional,Ticket AC3,"]).problems, "T4"));
    const gap = lint(() => {}, [...RTM, "R3,Sort order,Functional,Ticket AC3,GAP"]);
    assert.ok(!has(gap.problems, "T4"));
    assert.ok(has(gap.warnings, "T4", "marked GAP"));
  });

  test("T5: both directions of traceability must agree", () => {
    assert.ok(has(lint(() => {}, [RTM[0], RTM[1], 'R2,Unknown id returns 404,Functional,Ticket AC2,"TC-NEG-01, TC-POS-01"']).problems, "T5", "does not list R2"));
    assert.ok(has(lint((c) => { c[0].Covers = "R1, R2"; }).problems, "T5", "does not list TC-POS-01"));
  });

  test("H4: an API case needs a method and path, and a status code", () => {
    assert.ok(has(lint((c) => { c[0].Steps = "1. Click the Detail button\n2. Look at the header"; }).problems, "H4", "method and path"));
    assert.ok(has(lint((c) => { c[1]["Step Expected Results"] = "1. An error message is shown"; }).problems, "H4", "status code"));
    assert.ok(!has(lint((c) => { c[1].Level = "UI"; c[1]["Step Expected Results"] = "1. An error message is shown"; }).problems, "H4"));
  });

  test("H3: hosts without a scheme are caught; field paths and placeholders are not", () => {
    assert.ok(has(lint((c) => { c[0].Steps = "1. Send GET dev-api.example-corp.co.id/v1/configs/1\n2. Check data.config"; }).problems, "H3", "dev-api.example-corp.co.id"));
    assert.ok(has(lint((c) => { c[0].Steps = "1. Send GET localhost:8080/v1/configs/1\n2. Check data.config"; }).problems, "H3", "localhost"));
    const fine = lint((c) => { c[0]["Step Expected Results"] = "1. HTTP 200 with status success\n2. data.config.id equals user.id and res.data.items[0].name is set"; });
    assert.ok(!has(fine.problems, "H3"), fine.problems.join("\n"));
  });

  test("H3: a written-out password is caught; placeholders and clearly fake values are not", () => {
    assert.ok(has(lint((c) => { c[0]["Step Test Data"] = "1. user=u1 password=Secret123!\n2. None"; }).problems, "H3", "password"));
    for (const value of ["{{password}}", "wrong-password", "invalid", "<password>", "\"\""]) {
      assert.ok(!has(lint((c) => { c[0]["Step Test Data"] = `1. password=${value}\n2. None`; }).problems, "H3"), value);
    }
  });

  test("H5: phone numbers and real-looking emails warn; example.com does not", () => {
    assert.ok(has(lint((c) => { c[0]["Step Test Data"] = "1. phone +62 812 3456 7890\n2. None"; }).warnings, "H5", "phone"));
    assert.ok(has(lint((c) => { c[0]["Step Test Data"] = "1. email budi@gmail.com\n2. None"; }).warnings, "H5", "email"));
    assert.ok(!has(lint((c) => { c[0]["Step Test Data"] = "1. email qa@example.com\n2. None"; }).warnings, "H5"));
  });

  test("F8: vague expected results are blocked", () => {
    for (const vague of ["Works correctly", "No errors", "The page behaves as expected", "Success."]) {
      assert.ok(has(lint((c) => { c[0]["Step Expected Results"] = `1. HTTP 200 with status success\n2. ${vague}`; }).problems, "F8"), vague);
    }
    assert.ok(!has(lint((c) => { c[0]["Step Expected Results"] = "1. HTTP 200 with status success\n2. No error message is shown and 3 rows are listed"; }).problems, "F8"));
  });

  test("H6: deferring phrases block, but not inside quoted on-screen text", () => {
    assert.ok(has(lint((c) => { c[0]["Step Expected Results"] = "1. HTTP 200\n2. Status is whichever the backend returns"; }).problems, "H6"));
    assert.ok(!has(lint((c) => { c[0]["Step Expected Results"] = "1. HTTP 200\n2. The Notes field shows \"Not specified\""; }).problems, "H6"));
  });

  test("F9: a draft with no High case is blocked", () => {
    assert.ok(has(lint((c) => { c[0].Priority = "Normal"; }).problems, "F9"));
  });

  test("F1: one prefix may not mix ID widths", () => {
    const r = lint((c) => { c.push({ ...c[0], ID: "TC-POS-002", Precondition: "User U3 of partner P is logged in.", Steps: "1. Send GET {{baseUrl}}/v1/configs/{id}\n2. Check data.config.channels" }); },
      [RTM[0], 'R1,Header is shown,Functional,Ticket AC1,"TC-POS-01, TC-POS-002"', RTM[2]]);
    assert.ok(has(r.problems, "F1", "mix 2 and 3 digit"));
  });

  test("W5: one module written two ways", () => {
    assert.ok(has(lint((c) => { c[1].Name = "Detail-load: unknown id is rejected"; }).problems, "W5", "use one spelling"));
  });
});

describe("parser", () => {
  test("a quote inside an unquoted field is an error, not dropped", () => {
    assert.throws(() => parseCsv('A,B\nab"c"d,e\n'), /quote inside an unquoted field/);
  });

  test("text after a closing quote is an error, not merged", () => {
    assert.throws(() => parseCsv('A,B\n"x"y,z\n'), /text after a closing quote/);
  });

  test("valid quoting still parses, including doubled quotes and line breaks", () => {
    assert.deepEqual(parseCsv('A,B\r\n"say ""hi""","1. a\n2. b"\r\n'), [["A", "B"], ['say "hi"', "1. a\n2. b"]]);
  });

  test("a trailing line break in a step cell is not an extra step", () => {
    assert.deepEqual(splitNumbered("TC-POS-01", "Steps", "1. a\n2. b\n"), ["a", "b"]);
    assert.throws(() => splitNumbered("TC-POS-01", "Steps", "1. a\n\n2. b"), /line 2/);
  });
});
