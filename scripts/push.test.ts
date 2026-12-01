/**
 * End-to-end tests of `push` and `rollback` against an in-process mock of the QMetry Open API.
 * No network, no real QMetry: the script is run as a child process with QTM_API_BASE_URL pointing at the mock.
 *   npm test
 * Writes docs/test-cases/zztest-1-* (gitignored) and removes them afterwards.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { archivedLogName, cycleDescription, draftMinutes, draftTimes, folderPathPlan, matrixComment, metricsRow, parseCycleDescription, parseMatrixComment, pushName, summarizeMetrics, ticketFolders, weekRange } from "./qmetry-api.ts";
import { draftSummary, readReview, recordDraft } from "./review.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CASES_DIR = join(ROOT, "docs", "test-cases");
const TICKET = "ZZTEST-1";
const ISSUE_ID = 101;

// ───────────────────────────── mock QMetry ─────────────────────────────

interface MockCase { id: string; key: string; summary: string; folderId: number; labels: number[]; steps: unknown[]; issues: Set<number> }
interface MockState {
  next: number;
  folders: { id: number; name: string; parentId: number }[];
  labels: { id: number; name: string }[];
  cases: MockCase[];
  cycles: { id: string; key: string; summary: string; description: string; folderId: number | null; comments: string[]; caseIds: Set<string> }[];
  cycleFolders: { id: number; name: string; parentId: number }[];
  failLink: boolean;
  onFolderCreate?: (name: string) => void;
}

let state: MockState;
const reset = () => {
  state = {
    next: 1000,
    // Two main folders: pushes from "another machine" may use a different one.
    folders: [{ id: 1, name: "Sprint_98", parentId: -1 }, { id: 2, name: "Sprint_99", parentId: -1 }],
    labels: [],
    cases: [],
    cycles: [],
    // The test cycle tree already has one of the two main folders.
    cycleFolders: [{ id: 50, name: "Sprint_99", parentId: -1 }],
    failLink: false,
  };
};

const page = <T>(rows: T[], url: URL) => {
  const start = Number(url.searchParams.get("startAt") ?? 0);
  const max = Number(url.searchParams.get("maxResults") ?? 100);
  return { data: rows.slice(start, start + max), total: rows.length };
};

const caseView = (c: MockCase) => ({
  id: c.id, key: c.key, summary: c.summary, version: { versionNo: 1 },
  folder: { id: c.folderId, name: state.folders.find((f) => f.id === c.folderId)?.name ?? "" },
  labels: c.labels.map((id) => ({ id, name: state.labels.find((l) => l.id === id)?.name ?? "" })),
});

function tree(parentId: number, folders = state.folders): unknown[] {
  return folders.filter((f) => f.parentId === parentId).map((f) => ({ id: f.id, name: f.name, children: tree(f.id, folders) }));
}

function handle(method: string, url: URL, body: any): [number, unknown] {
  const p = url.pathname;
  let m: RegExpExecArray | null;
  if (method === "POST" && p === "/projects") return [200, { data: [{ id: 1, key: "ZZTEST", name: "Mock" }], total: 1 }];
  if (method === "GET" && p === "/projects/1/priorities") return [200, [{ id: 1, name: "High" }, { id: 2, name: "Medium" }, { id: 3, name: "Low" }]];
  if (method === "GET" && p === "/projects/1/testcase-statuses") return [200, [{ id: 1, name: "Done" }]];
  if (method === "GET" && p === "/projects/1/labels") return [200, state.labels];
  if (method === "POST" && p === "/projects/1/labels") {
    const label = { id: state.next++, name: body.name };
    state.labels.push(label);
    return [200, { id: label.id }];
  }
  if (method === "GET" && p === "/projects/1/testcase-folders") return [200, tree(-1)];
  if (method === "POST" && p === "/projects/1/testcase-folders") {
    if (state.folders.some((f) => f.parentId === body.parentId && f.name === body.folderName)) return [400, { message: "Folder already exists" }];
    const folder = { id: state.next++, name: body.folderName, parentId: body.parentId };
    state.folders.push(folder);
    state.onFolderCreate?.(folder.name);
    return [200, { id: folder.id, name: folder.name }];
  }
  if (method === "DELETE" && (m = /^\/projects\/1\/testcase-folders\/(\d+)$/.exec(p))) {
    state.folders = state.folders.filter((f) => f.id !== Number(m![1]));
    return [200, {}];
  }
  if (method === "GET" && p === "/projects/1/testcycle-folders") return [200, tree(-1, state.cycleFolders)];
  if (method === "POST" && p === "/projects/1/testcycle-folders") {
    if (state.cycleFolders.some((f) => f.parentId === body.parentId && f.name === body.folderName)) return [400, { message: "Folder already exists" }];
    const folder = { id: state.next++, name: body.folderName, parentId: body.parentId };
    state.cycleFolders.push(folder);
    return [200, { id: folder.id, name: folder.name }];
  }
  if (method === "DELETE" && (m = /^\/projects\/1\/testcycle-folders\/(\d+)$/.exec(p))) {
    state.cycleFolders = state.cycleFolders.filter((f) => f.id !== Number(m![1]));
    return [200, {}];
  }
  if (method === "POST" && p === "/testcases/search") {
    const f = body.filter ?? {};
    const rows = state.cases.filter((c) =>
      (f.folderId === undefined || c.folderId === f.folderId)
      && (f.key === undefined || c.key === f.key)
      && (f.summary === undefined || c.summary.includes(f.summary))
      && (f.labels === undefined || f.labels.every((l: number) => c.labels.includes(l)))
      && (f.requirementIds === undefined || f.requirementIds.every((r: number) => c.issues.has(r))));
    return [200, page(rows.map(caseView), url)];
  }
  if (method === "POST" && p === "/testcases") {
    const id = String(state.next++);
    const c: MockCase = { id, key: `ZZTEST-TC-${id}`, summary: body.summary, folderId: body.folderId, labels: body.labels ?? [], steps: body.steps ?? [], issues: new Set() };
    state.cases.push(c);
    return [200, { id, key: c.key, versionNo: 1 }];
  }
  if (method === "GET" && (m = /^\/testcases\/([^/]+)\/versions\/\d+$/.exec(p))) {
    const c = state.cases.find((x) => x.id === m![1]);
    return c ? [200, { key: c.key, summary: c.summary, precondition: "User U is logged in.", priority: { name: "High" } }] : [404, { message: "no such case" }];
  }
  if (method === "POST" && (m = /^\/testcases\/([^/]+)\/versions\/\d+\/teststeps\/search$/.exec(p))) {
    return [200, page(state.cases.find((c) => c.id === m![1])?.steps ?? [], url)];
  }
  if (method === "DELETE" && (m = /^\/testcases\/([^/]+)$/.exec(p))) {
    state.cases = state.cases.filter((c) => c.id !== m![1]);
    return [200, {}];
  }
  if (method === "POST" && (m = /^\/requirements\/(\d+)\/testcases\/link$/.exec(p))) {
    if (state.failLink) return [500, { message: "simulated failure while linking" }];
    for (const ref of body.testcases) state.cases.find((c) => c.id === ref.id)?.issues.add(Number(m[1]));
    return [200, {}];
  }
  if (method === "POST" && p === "/testcycles/search") {
    const f = body.filter ?? {};
    const rows = state.cycles.filter((c) => (!f.summary || c.summary === f.summary) && (!f.description || c.description.includes(f.description)) && (f.folderId === undefined || c.folderId === f.folderId));
    return [200, page(rows.map(({ id, key, summary, description }) => ({ id, key, summary, description })), url)];
  }
  if (method === "POST" && p === "/testcycles") {
    const id = String(state.next++);
    state.cycles.push({ id, key: `ZZTEST-TR-${id}`, summary: body.summary, description: body.description ?? "", folderId: body.folderId ?? null, comments: [], caseIds: new Set((body.testCasesToLink?.testCases ?? []).map((r: { id: string }) => r.id)) });
    return [200, { id, key: `ZZTEST-TR-${id}` }];
  }
  if (method === "POST" && (m = /^\/testcycles\/([^/]+)\/testcases\/search$/.exec(p))) {
    return [200, page([...(state.cycles.find((c) => c.id === m![1])?.caseIds ?? [])].map((id) => ({ id })), url)];
  }
  if (method === "POST" && (m = /^\/testcycles\/([^/]+)\/testcases$/.exec(p))) {
    for (const r of body.testCases) state.cycles.find((c) => c.id === m![1])?.caseIds.add(r.id);
    return [200, {}];
  }
  if (method === "POST" && /^\/testcycles\/[^/]+\/requirements\/link$/.test(p)) return [200, {}];
  if ((m = /^\/testcycles\/([^/]+)\/comments$/.exec(p))) {
    const cycle = state.cycles.find((c) => c.id === m![1]);
    if (!cycle) return [404, { message: "no such cycle" }];
    if (method === "POST") cycle.comments.push(...body.comments);
    // QMetry may hand comments back as HTML.
    return [200, page(cycle.comments.map((comment, i) => ({ id: i + 1, comment: `<p>${comment}</p>` })), url)];
  }
  if (method === "DELETE" && (m = /^\/testcycles\/([^/]+)$/.exec(p))) {
    state.cycles = state.cycles.filter((c) => c.id !== m![1]);
    return [200, {}];
  }
  return [404, { message: `mock has no route for ${method} ${p}` }];
}

let server: Server;
let baseUrl = "";

// ───────────────────────────── fixture and runner ─────────────────────────────

const HEADER = "ID,Name,Objective,Precondition,Priority,Status,Owner,Coverage,Covers,Technique,Level,Steps,Step Test Data,Step Expected Results";
const CSV = [
  HEADER,
  `TC-POS-01,Detail load: active config shows its header,Proves the header renders.,"User U of partner P is logged in, config C1 is active.",High,Draft,,${TICKET},R1,Equivalence Partitioning,API,"1. Send GET {{baseUrl}}/v1/configs/{id}","1. id = C1","1. HTTP 200 with status success"`,
  `TC-NEG-01,Detail load: unknown id is rejected,Proves an unknown id returns 404.,"User U of partner P is logged in, no config has id X.",Normal,Draft,,${TICKET},R2,Error Guessing,API,"1. Send GET {{baseUrl}}/v1/configs/{id}","1. id = X","1. HTTP 404 with error_code NOT_FOUND"`,
].join("\n");
const RTM = ["Requirement ID,Requirement,Type,Source,Covered By", "R1,Header is shown,Functional,Ticket AC1,TC-POS-01", "R2,Unknown id returns 404,Functional,Ticket AC2,TC-NEG-01"].join("\n");
const LOG = join(CASES_DIR, `${TICKET.toLowerCase()}-qmetry-push.json`);

const ourFiles = () => (existsSync(CASES_DIR) ? readdirSync(CASES_DIR).filter((f) => f.startsWith(TICKET.toLowerCase())) : []);
// Reviewed CSVs are read-only, which Windows won't delete.
const cleanFiles = () => ourFiles().forEach((f) => (chmodSync(join(CASES_DIR, f), 0o644), rmSync(join(CASES_DIR, f))));
const REVIEW = join(CASES_DIR, `${TICKET.toLowerCase()}-timeline.json`);
const CASES_CSV = join(CASES_DIR, `${TICKET.toLowerCase()}-test-cases.csv`);
/** A timeline as run-monitor, review-start and review-done leave it. */
const writeReview = (state: "locked" | "in_review" | "done", rounds = [{ reviewer: "QA Reviewer", startedAt: "2026-10-13T03:00:00Z", endedAt: "2026-10-13T03:25:00Z", endedBy: "done", activeMinutes: 20 }], drafts: { startedAt: string; endedAt: string; report: string }[] = []) =>
  writeFileSync(REVIEW, JSON.stringify({ ticket: TICKET, state, draftedAt: "2026-10-13T02:30:00Z", drafts, rounds, casesSha256: state === "done" ? createHash("sha256").update(readFileSync(CASES_CSV)).digest("hex") : null }));

function run(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "scripts", "qmetry-api.ts"), ...args], {
      cwd: ROOT,
      env: { ...process.env, QTM_API_TOKEN: "mock-token", QTM_API_BASE_URL: baseUrl, QTM_DEBUG: "" },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

// The status and priorities are the mock's, so the push never depends on this machine's qa.config.json.
const pushArgs = (folderId: number, name: string, ...extra: string[]) =>
  ["push", "--project", "ZZTEST", "--ticket", TICKET, "--issue-id", String(ISSUE_ID), "--reviewer", "QA Reviewer", "--name", name, "--folder-id", String(folderId), "--no-plan",
    "--case-status", "Done", "--priority-map", "High=High,Normal=Medium,Low=Low", ...extra];

const readLogFile = () => JSON.parse(readFileSync(LOG, "utf8"));

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const [status, payload] = handle(req.method ?? "GET", new URL(req.url ?? "/", "http://mock"), raw ? JSON.parse(raw) : undefined);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(CASES_DIR, { recursive: true });
});

const FEATURE_DIR = join(ROOT, "api-automation", "features", TICKET.toLowerCase());
const REPORT_DIR = join(ROOT, "docs", "run-reports", `${TICKET.toLowerCase()}-test`);

/** A test-craft run report, as run-monitor writes it, for a run that wrote (or didn't write) the CSV. */
function writeRunReport(dir: string, start: string, end: string, wroteCsv = true, briefStart: string | null = null) {
  mkdirSync(dir, { recursive: true });
  const draft = `docs/test-cases/${TICKET.toLowerCase()}-draft.md`;
  const tools = wroteCsv
    ? [
      { name: "Bash", summary: "Render and validate the draft", command: `node scripts/qmetry-api.ts write-draft --ticket ${TICKET.toLowerCase()} --draft ${draft}`, isError: true, resultExcerpt: '{ "ok": false, "written": false }' },
      { name: "Bash", summary: "Render and validate the draft", command: `node scripts/qmetry-api.ts write-draft --ticket ${TICKET.toLowerCase()} --draft ${draft}`, isError: false, resultExcerpt: '{ "ok": true }' },
    ]
    : [{ name: "Bash", summary: "Render and validate the draft", command: `node scripts/qmetry-api.ts write-draft --ticket ${TICKET.toLowerCase()} --draft ${draft}`, isError: true, resultExcerpt: '{ "ok": false, "written": false }' }];
  writeFileSync(join(dir, "run.json"), JSON.stringify({ agentType: "test-craft", ticket: TICKET, start: Date.parse(start), end: Date.parse(end), tools }));
  if (briefStart) writeFileSync(join(dir, "brief.json"), JSON.stringify([{ run: { start: Date.parse(briefStart), end: Date.parse(start) - 60_000 }, samples: [] }]));
}

after(() => {
  server.close();
  cleanFiles();
  rmSync(FEATURE_DIR, { recursive: true, force: true });
  rmSync(REPORT_DIR, { recursive: true, force: true });
});

beforeEach(() => {
  reset();
  cleanFiles();
  writeFileSync(join(CASES_DIR, `${TICKET.toLowerCase()}-test-cases.csv`), CSV);
  writeFileSync(join(CASES_DIR, `${TICKET.toLowerCase()}-rtm.csv`), RTM);
  writeReview("done");
});

// ───────────────────────────── tests ─────────────────────────────

describe("push helpers", () => {
  test("the push name always starts with the ticket key", () => {
    assert.equal(pushName("PROJ-12", "PROJ-12 Export orders"), "PROJ-12 Export orders");
    assert.equal(pushName("PROJ-12", "Export orders / CSV"), "PROJ-12 Export orders - CSV");
    assert.equal(pushName("PROJ-12", "proj-12"), "proj-12");
    assert.equal(pushName("PROJ-1", "PROJ-12 other ticket"), "PROJ-1 PROJ-12 other ticket");
  });

  test("ticket folders match the key exactly, not a longer key", () => {
    const folders = [
      { id: 1, name: "PROJ-1 First", parentId: null, path: "S/PROJ-1 First" },
      { id: 2, name: "PROJ-12 Other", parentId: null, path: "S/PROJ-12 Other" },
      { id: 3, name: "PROJ-1", parentId: null, path: "T/PROJ-1" },
    ];
    assert.deepEqual(ticketFolders(folders, "PROJ-1").map((f) => f.id), [1, 3]);
  });

  test("archived log names are stable and file-system safe", () => {
    assert.equal(archivedLogName("PROJ-1", "2026-10-16T08:30:00Z"), "proj-1-qmetry-push.rolled-back-2026-10-16T083000Z.json");
  });
});

describe("weekly metrics helpers", () => {
  const scratch = join(ROOT, "docs", "run-reports", ".zztest-metrics");
  after(() => rmSync(scratch, { recursive: true, force: true }));

  test("draft times span every run that wrote the CSV, and skip runs that didn't or came before a rollback", () => {
    rmSync(scratch, { recursive: true, force: true });
    writeRunReport(join(scratch, "a"), "2026-10-13T02:00:00Z", "2026-10-13T02:20:00Z");
    writeRunReport(join(scratch, "b"), "2026-10-14T03:00:00Z", "2026-10-14T03:25:00Z");
    writeRunReport(join(scratch, "c"), "2026-10-15T01:00:00Z", "2026-10-15T01:05:00Z", false);
    assert.deepEqual(draftTimes(TICKET, null, scratch), { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-14T03:25:00Z", runs: 2, minutes: 45 }, "20 + 25 minutes: the day between the runs doesn't count");
    assert.deepEqual(draftTimes(TICKET, "2026-10-14T00:00:00Z", scratch), { startedAt: "2026-10-14T03:00:00Z", endedAt: "2026-10-14T03:25:00Z", runs: 1, minutes: 25 });
    assert.equal(draftTimes("ZZTEST-2", null, scratch), null);
  });

  test("the timeline records each drafting run once, and drafting time adds up the runs, not the gap between them", () => {
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });
    recordDraft(TICKET, { startedAt: "2026-10-14T03:00:00Z", endedAt: "2026-10-14T03:25:00Z", report: "b" }, scratch);
    recordDraft(TICKET, { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:20:00Z", report: "a" }, scratch);
    recordDraft(TICKET, { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:20:00Z", report: "a" }, scratch);
    const log = readReview(TICKET, scratch);
    assert.deepEqual(log?.drafts?.map((d) => d.report), ["a", "b"], "a report rebuilt by hand isn't counted twice");
    assert.equal(log?.state, "locked");
    assert.deepEqual(draftSummary(log), { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-14T03:25:00Z", runs: 2, minutes: 45 }, "a re-draft the next day adds its 25 minutes, not the 25 hours in between");
    assert.equal(draftMinutes(draftSummary(log)!), 45);
    assert.equal(draftMinutes({ startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-14T03:25:00Z", runs: 2 }), 1525, "a push log from before minutes were recorded: first start to last end");
    assert.deepEqual(draftSummary(log, "2026-10-14T00:00:00Z"), { startedAt: "2026-10-14T03:00:00Z", endedAt: "2026-10-14T03:25:00Z", runs: 1, minutes: 25 }, "runs before a rollback belong to that push");
    assert.equal(draftSummary({ ...log!, drafts: undefined }), null, "a timeline from before drafting runs were recorded");
    recordDraft(TICKET, { startedAt: "2026-10-15T02:10:00Z", endedAt: "2026-10-15T02:20:00Z", report: "c", brief: { startedAt: "2026-10-15T02:00:00Z", endedAt: "2026-10-15T02:04:00Z" } }, scratch);
    assert.deepEqual(draftSummary(readReview(TICKET, scratch), "2026-10-15T00:00:00Z"), { startedAt: "2026-10-15T02:00:00Z", endedAt: "2026-10-15T02:20:00Z", runs: 1, minutes: 14 }, "reading the ticket (4 minutes) counts, the 6 minutes of questions don't");
  });

  test("draft times add the ticket brief to the test-craft run but not the questions between them, and still read runs that wrote the CSV with Write", () => {
    rmSync(scratch, { recursive: true, force: true });
    writeRunReport(join(scratch, "a"), "2026-10-13T02:10:00Z", "2026-10-13T02:20:00Z", true, "2026-10-13T02:00:00Z");
    assert.deepEqual(draftTimes(TICKET, null, scratch), { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:20:00Z", runs: 1, minutes: 19 }, "the brief 02:00 to 02:09 counts, the questions until 02:10 don't");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(join(scratch, "old"), { recursive: true });
    writeFileSync(join(scratch, "old", "run.json"), JSON.stringify({ agentType: "test-craft", ticket: TICKET, start: Date.parse("2026-10-12T01:00:00Z"), end: Date.parse("2026-10-12T01:30:00Z"), tools: [{ name: "Write", summary: `docs/test-cases/${TICKET.toLowerCase()}-test-cases.csv`, isError: false }] }));
    assert.deepEqual(draftTimes(TICKET, null, scratch), { startedAt: "2026-10-12T01:00:00Z", endedAt: "2026-10-12T01:30:00Z", runs: 1, minutes: 30 });
  });

  test("the cycle description and the test matrix comment round-trip", () => {
    assert.deepEqual(parseCycleDescription(cycleDescription("PROJ-1", "J. Doe")), { ticket: "PROJ-1", reviewer: "J. Doe" });
    assert.equal(parseCycleDescription("Regression for sprint 26"), null);
    const draft = { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:30:00Z", runs: 1, minutes: 30 };
    assert.deepEqual(parseMatrixComment(`<p>${matrixComment("PROJ-1", draft, "2026-10-13T08:00:00Z", 41)}</p>`),
      { draftStartedAt: "2026-10-13T02:00:00Z", draftEndedAt: "2026-10-13T02:30:00Z", draftMinutes: 30, pushedAt: "2026-10-13T08:00:00Z", review: null });
    assert.deepEqual(parseMatrixComment(matrixComment("PROJ-1", null, "2026-10-13T08:00:00Z", 41)),
      { draftStartedAt: null, draftEndedAt: null, draftMinutes: null, pushedAt: "2026-10-13T08:00:00Z", review: null });
    assert.equal(parseMatrixComment("Looks good to me"), null);
    // A comment written before the review sentences existed still reads.
    assert.deepEqual(parseMatrixComment("Test matrix for PROJ-1: drafted 2026-10-13T02:00:00Z to 2026-10-13T02:30:00Z, pushed 2026-10-13T08:00:00Z, 41 scenarios."),
      { draftStartedAt: "2026-10-13T02:00:00Z", draftEndedAt: "2026-10-13T02:30:00Z", draftMinutes: null, pushedAt: "2026-10-13T08:00:00Z", review: null });
  });

  test("a ticket drafted twice counts both runs' minutes, not the gap, in the comment and the weekly metrics", () => {
    const draft = { startedAt: "2026-11-09T04:30:00Z", endedAt: "2026-11-10T07:37:00Z", runs: 2, minutes: 27 };
    const review = { reviewers: "QA", rounds: 2, startedAt: "2026-11-09T06:46:00Z", endedAt: "2026-11-10T07:46:00Z", minutes: 44, activeMinutes: null, source: "measured" as const };
    const text = matrixComment("PROJ-1", draft, "2026-11-10T07:47:00Z", 35, review);
    assert.match(text, /^Test matrix for PROJ-1: drafted 2026-11-09T04:30:00Z to 2026-11-10T07:37:00Z, 27 minutes of drafting in 2 runs, pushed 2026-11-10T07:47:00Z, 35 scenarios\. /);
    assert.match(text, /Matrix creation time: 71 minutes \(drafting 27 \+ review 44\)\.$/);
    const times = parseMatrixComment(text)!;
    assert.equal(times.draftMinutes, 27);
    assert.equal(metricsRow("T-1", { ticket: "PROJ-1", reviewer: "QA", ...times }, 35).draftingHours, 0.45, "27 minutes, not the 27 hours from first start to last end");
    // An older comment has no minutes: metrics falls back to first start to last end.
    const old = parseMatrixComment("Test matrix for PROJ-1: drafted 2026-10-13T02:00:00Z to 2026-10-13T02:30:00Z, pushed 2026-10-13T08:00:00Z, 41 scenarios.")!;
    assert.equal(metricsRow("T-2", { ticket: "PROJ-1", reviewer: "QA", ...old }, 41).draftingHours, 0.5);
  });

  test("the comment carries the review and the matrix creation time, drafting plus review", () => {
    const draft = { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:05:00Z", runs: 1, minutes: 5 };
    const review = { reviewers: "Ana, QA and Budi", rounds: 2, startedAt: "2026-10-13T09:00:00Z", endedAt: "2026-10-14T10:00:00Z", minutes: 27, activeMinutes: 20, source: "measured" as const };
    const text = matrixComment("PROJ-1", draft, "2026-10-15T08:00:00Z", 41, review);
    assert.match(text, /Reviewed by Ana, QA and Budi from 2026-10-13T09:00:00Z to 2026-10-14T10:00:00Z, 27 minutes in 2 rounds, 20 active minutes \(measured\)\. Matrix creation time: 32 minutes \(drafting 5 \+ review 27\)\.$/);
    assert.deepEqual(parseMatrixComment(`<p>${text}</p>`)!.review, review);
    const estimate = { reviewers: "QA", rounds: 1, startedAt: null, endedAt: null, minutes: 15, activeMinutes: null, source: "reported" as const };
    assert.deepEqual(parseMatrixComment(matrixComment("PROJ-1", null, "2026-10-15T08:00:00Z", 41, estimate))!.review, estimate);
    assert.match(matrixComment("PROJ-1", null, "2026-10-15T08:00:00Z", 41, estimate), /Matrix creation time: not known \(no draft times, review 15\)\.$/);
  });

  test("a folder path plan finds the deepest existing folder and what is left to create", () => {
    const folders = [
      { id: 1, name: "Sprint_27", parentId: null, path: "Sprint_27" },
      { id: 2, name: "PROJ-1 Login", parentId: 1, path: "Sprint_27/PROJ-1 Login" },
    ];
    assert.deepEqual(folderPathPlan(folders, "sprint_27/PROJ-1 Login"), { parentId: 2, parentPath: "Sprint_27/PROJ-1 Login", missing: [] });
    assert.deepEqual(folderPathPlan(folders, "Sprint_27/PROJ-2 Logout"), { parentId: 1, parentPath: "Sprint_27", missing: ["PROJ-2 Logout"] });
    assert.deepEqual(folderPathPlan(folders, "Sprint_28/PROJ-3"), { parentId: -1, parentPath: "", missing: ["Sprint_28", "PROJ-3"] });
  });

  test("weeks run Monday to Sunday, and the default is the last complete week", () => {
    assert.deepEqual(weekRange("2026-10-12"), { monday: "2026-10-12", sunday: "2026-10-18", createdOn: "12/Oct/2026,18/Oct/2026" });
    assert.equal(weekRange(null, new Date(2026, 9, 20)).monday, "2026-10-12");
    assert.equal(weekRange(null, new Date(2026, 9, 19)).monday, "2026-10-12");
    assert.throws(() => weekRange("2026-10-13"), /must be a Monday/);
  });

  test("creation time is drafting plus review, averaged over tickets with both; scenarios average all of them", () => {
    const review = (minutes: number, startedAt: string) => ({ reviewers: "QA", rounds: 1, startedAt, endedAt: "2026-10-13T12:00:00Z", minutes, activeMinutes: null, source: "measured" as const });
    const facts = (ticket: string, start: string | null, minutes: number | null) => ({
      ticket, reviewer: "QA", draftStartedAt: start, draftEndedAt: start && "2026-10-13T06:30:00Z", pushedAt: "2026-10-14T10:00:00Z", review: minutes === null ? null : review(minutes, "2026-10-13T09:30:00Z"),
    });
    const rows = [metricsRow("T-1", facts("P-1", "2026-10-13T06:00:00Z", 30), 40), metricsRow("T-2", facts("P-2", "2026-10-13T06:15:00Z", 90), 50), metricsRow("T-3", facts("P-3", null, 20), 60), metricsRow("T-4", facts("P-4", "2026-10-13T06:00:00Z", null), 70)];
    assert.deepEqual([rows[0].matrixHours, rows[0].draftingHours, rows[0].reviewHours, rows[0].waitingForReviewHours, rows[0].waitingForPushHours], [1, 0.5, 0.5, 3, 22]);
    const m = summarizeMetrics(rows);
    assert.equal(m.matrixHours.value, 1.38, "(1 + 1.75) / 2: only P-1 and P-2 have both times");
    assert.equal(m.matrixHours.basis, "drafting plus review; 2 of 4 tickets pushed had both draft and review times");
    assert.equal(m.scenariosPerFeature.value, 55);
  });
});

describe("push against a mock QMetry", () => {
  test("a push that stopped before linking blocks a second push from another machine", async () => {
    state.failLink = true;
    const first = await run(pushArgs(1, `${TICKET} Sample`, "--confirm"));
    assert.equal(first.code, 1, first.out);
    assert.equal(state.cases.length, 2, "the first push created its cases before failing");
    assert.ok(state.cases.every((c) => c.issues.size === 0), "and never linked them");

    // Another machine: no push log there, a different main folder and name.
    renameSync(LOG, `${LOG}.machine-a`);
    state.failLink = false;
    const second = await run(pushArgs(2, `${TICKET} Sample retry`));
    assert.equal(second.code, 3, second.out);
    assert.match(second.out, /already has a folder for ZZTEST-1/);
    assert.match(second.out, /carry the label ZZTEST-1 but are not linked/);
    assert.equal(state.cases.length, 2, "no duplicate was created");
  });

  test("two pushes at the same time: the one that sees the other backs off and creates nothing", async () => {
    // The moment this push creates its folder, "machine A" creates its own for the same ticket.
    state.onFolderCreate = (name) => {
      if (name.startsWith(TICKET) && !state.folders.some((f) => f.name === `${TICKET} Sample from A`)) {
        state.folders.push({ id: state.next++, name: `${TICKET} Sample from A`, parentId: 2 });
      }
    };
    const res = await run(pushArgs(1, `${TICKET} Sample`, "--confirm"));
    assert.equal(res.code, 3, res.out);
    assert.match(res.out, /started at the same time/);
    assert.equal(state.cases.length, 0, "no test case was created");
    assert.deepEqual(state.folders.filter((f) => f.name.startsWith(TICKET)).map((f) => f.name), [`${TICKET} Sample from A`], "its own empty folder was removed");
    assert.equal(readLogFile().state, "rolled_back");
  });

  test("a push name without the ticket key gets it, so the folder guard always works", async () => {
    const res = await run(pushArgs(1, "Sample without key"));
    assert.equal(res.code, 0, res.out);
    assert.match(res.out, /"subfolder": ?"Sprint_98\/ZZTEST-1 Sample without key"/);
  });

  test("re-pushing after a rollback archives the old log instead of deleting it", async () => {
    assert.equal((await run(pushArgs(1, `${TICKET} Sample`, "--confirm"))).code, 0);
    assert.equal(readLogFile().state, "complete");
    const rollback = await run(["rollback", "--ticket", TICKET, "--confirm"]);
    assert.equal(rollback.code, 0, rollback.out);
    assert.equal(state.cases.length, 0);

    const blocked = await run(pushArgs(1, `${TICKET} Sample`, "--confirm"));
    assert.equal(blocked.code, 3, blocked.out);
    assert.match(blocked.out, /--after-rollback/);

    const again = await run(pushArgs(1, `${TICKET} Sample`, "--confirm", "--after-rollback"));
    assert.equal(again.code, 0, again.out);
    const log = readLogFile();
    assert.equal(log.state, "complete");
    assert.equal(log.previousPushes.length, 1);
    assert.ok(existsSync(join(CASES_DIR, log.previousPushes[0])), "the rolled-back log still exists, archived");
    assert.equal(JSON.parse(readFileSync(join(CASES_DIR, log.previousPushes[0]), "utf8")).state, "rolled_back");
    assert.equal(state.cases.length, 2);
  });

  test("a resumed push refuses to adopt a folder that already holds someone else's cases", async () => {
    // Machine A's folder, same name and parent, already holding a case.
    state.folders.push({ id: 900, name: `${TICKET} Sample`, parentId: 1 });
    state.cases.push({ id: "901", key: "ZZTEST-TC-901", summary: "TC-POS-01 from A", folderId: 900, labels: [], steps: [], issues: new Set() });
    // This machine's log says it was creating that folder when it stopped.
    const dry = await run(pushArgs(1, `${TICKET} Sample`, "--allow-existing"));
    assert.equal(dry.code, 3, "same-name folder it did not create is refused on a new push");
    writeFileSync(LOG, JSON.stringify({
      tool: "qmetry", ticket: TICKET, issueId: ISSUE_ID, projectKey: "ZZTEST", projectId: 1, csvFile: "x",
      csvSha256: (await import("node:crypto")).createHash("sha256").update(readFileSync(join(CASES_DIR, `${TICKET.toLowerCase()}-test-cases.csv`))).digest("hex"),
      reviewer: "QA Reviewer", pushedBy: "test", name: `${TICKET} Sample`, startedAt: "2026-10-16T00:00:00Z", completedAt: null,
      state: "in_progress", mainFolder: { id: 1, path: "Sprint_98" }, subfolder: null,
      mapping: { priority: { High: "High", Normal: "Medium", Low: "Low" }, caseStatus: null, labels: true, aiGenerated: false },
      labels: {}, testCases: {}, requirementLinked: false, testCycle: null, testPlan: null,
      planRequest: { mode: "none", value: null }, planLinked: "none", pending: { type: "subfolder", name: `${TICKET} Sample` }, failures: [],
    }));
    const resume = await run(["push", "--project", "ZZTEST", "--ticket", TICKET, "--confirm"]);
    assert.equal(resume.code, 3, resume.out);
    assert.match(resume.out, /already holds test cases this push did not create/);
    assert.equal(state.cases.length, 1, "nothing was added to machine A's folder");
  });

  test("the cycle goes in a folder mirroring the test case folders, and a rollback removes only the ticket's folder", async () => {
    const dry = await run(pushArgs(1, `${TICKET} Sample`));
    assert.equal(dry.code, 0, dry.out);
    assert.match(dry.out, /"testCycleFolder": ?"Sprint_98\/ZZTEST-1 Sample"/);
    assert.match(dry.out, /"Sprint_98",\s*"Sprint_98\/ZZTEST-1 Sample"/, "both folders are listed to create");

    assert.equal((await run(pushArgs(1, `${TICKET} Sample`, "--confirm"))).code, 0);
    const main = state.cycleFolders.find((f) => f.name === "Sprint_98" && f.parentId === -1)!;
    const sub = state.cycleFolders.find((f) => f.parentId === main.id && f.name === `${TICKET} Sample`)!;
    assert.ok(sub, "the ticket's cycle folder sits under the same main folder name");
    assert.equal(state.cycles[0].folderId, sub.id);
    assert.deepEqual(readLogFile().cycleFolder, { id: sub.id, path: `Sprint_98/${TICKET} Sample`, created: true });

    assert.equal((await run(["rollback", "--ticket", TICKET, "--confirm"])).code, 0);
    assert.deepEqual(state.cycleFolders.map((f) => f.name).sort(), ["Sprint_98", "Sprint_99"], "the main folder stays, the ticket's folder goes");
  });

  test("the push adds the test matrix comment to the cycle, and metrics reads it back", async () => {
    writeReview("done", undefined, [{ startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:30:00Z", report: `${TICKET.toLowerCase()}-20261013-020000` }]);
    // The timeline wins over a run report on this machine.
    rmSync(REPORT_DIR, { recursive: true, force: true });
    writeRunReport(REPORT_DIR, "2026-10-13T01:00:00Z", "2026-10-13T01:10:00Z");
    const res = await run(pushArgs(2, `${TICKET} Sample`, "--confirm"));
    assert.equal(res.code, 0, res.out);
    const log = readLogFile();
    assert.deepEqual(log.draft, { startedAt: "2026-10-13T02:00:00Z", endedAt: "2026-10-13T02:30:00Z", runs: 1, minutes: 30 });
    assert.equal(state.cycles[0].description, `Test cases for ${TICKET}. Reviewed by QA Reviewer.`);
    assert.deepEqual(state.cycles[0].comments, [`Test matrix for ${TICKET}: drafted 2026-10-13T02:00:00Z to 2026-10-13T02:30:00Z, 30 minutes of drafting, pushed ${log.startedAt}, 2 scenarios. Reviewed by QA Reviewer from 2026-10-13T03:00:00Z to 2026-10-13T03:25:00Z, 25 minutes, 20 active minutes (measured). Matrix creation time: 55 minutes (drafting 30 + review 25).`]);
    const sub = state.cycleFolders.find((f) => f.id === state.cycles[0].folderId)!;
    assert.deepEqual([sub.name, sub.parentId], [`${TICKET} Sample`, 50], "an existing main folder in the cycle tree is reused");

    const out = await run(["metrics", "--project", "ZZTEST", "--week", "2026-10-12"]);
    assert.equal(out.code, 0, out.out);
    const report = JSON.parse(out.out);
    assert.equal(report.metrics.scenariosPerFeature.value, 2);
    assert.equal(report.tickets[0].ticket, TICKET);
    assert.equal(report.tickets[0].draftingHours, 0.5);
    assert.equal(report.tickets[0].reviewHours, 0.42);
    assert.equal(report.metrics.matrixHours.value, 0.92);
    rmSync(REPORT_DIR, { recursive: true, force: true });
  });

  test("export-testcases fetches the pushed API cases with steps, and --check reports drift", async () => {
    rmSync(FEATURE_DIR, { recursive: true, force: true });
    assert.equal((await run(pushArgs(1, `${TICKET} Sample`, "--confirm"))).code, 0);
    const exp = await run(["export-testcases", "--ticket", TICKET]);
    assert.equal(exp.code, 0, exp.out);
    const file = JSON.parse(readFileSync(join(FEATURE_DIR, "testcases.json"), "utf8"));
    assert.equal(file.source, "push-log");
    assert.deepEqual(file.cases.map((c: { csvId: string }) => c.csvId).sort(), ["TC-NEG-01", "TC-POS-01"]);
    assert.ok(file.cases.every((c: { steps: unknown[]; labels: string[] }) => c.steps.length === 1 && c.labels.includes("level-api")));

    const clean = await run(["export-testcases", "--ticket", TICKET, "--check"]);
    assert.equal(clean.code, 0, clean.out);

    state.cases[0].summary = "TC-POS-01 changed in QMetry";
    const drift = await run(["export-testcases", "--ticket", TICKET, "--check"]);
    assert.equal(drift.code, 4, drift.out);
    assert.match(drift.out, /changed in QMetry/);

    const uiOnly = await run(["export-testcases", "--ticket", TICKET, "--levels", "ui"]);
    assert.equal(uiOnly.code, 0, uiOnly.out);
    assert.equal(JSON.parse(readFileSync(join(FEATURE_DIR, "testcases.json"), "utf8")).cases.length, 0, "API cases are skipped when only UI is asked for");
  });
});

describe("the review gate", () => {
  const reviewArgs = (cmd: string, ...extra: string[]) => [cmd, "--ticket", TICKET, ...extra];
  const lockDrafts = () => {
    for (const f of [CASES_CSV, join(CASES_DIR, `${TICKET.toLowerCase()}-rtm.csv`)]) renameSync(f, `${f}.locked`);
    writeReview("locked", []);
  };

  test("write-draft writes the CSVs locked, and a re-draft ends the open review round but keeps it", async () => {
    const draft = join(CASES_DIR, `${TICKET.toLowerCase()}-draft.md`);
    writeFileSync(draft, [
      "# Requirements",
      "R1 | Functional | Ticket AC 1 | An active config's header is returned",
      "",
      "# Module: Detail load",
      "Setup: User U of partner P is logged in.",
      "",
      "## POS High EP API R1 | active config returns its header",
      "Objective: Proves the header is returned.",
      "Pre: Config C1 is active.",
      "- Send GET {{baseUrl}}/v1/configs/{id} | id = C1 | HTTP 200 with status success",
    ].join("\n"));
    const refused = await run(["write-draft", "--ticket", TICKET, "--draft", draft]);
    assert.notEqual(refused.code, 0, refused.out);
    assert.match(refused.out, /already exist; pass --overwrite/);

    writeReview("in_review", [{ reviewer: "QA Reviewer", startedAt: "2026-10-13T03:00:00Z", endedAt: null, endedBy: null, activeMinutes: null }] as never);
    const res = await run(["write-draft", "--ticket", TICKET, "--draft", draft, "--overwrite"]);
    assert.equal(res.code, 0, res.out);
    assert.ok(existsSync(`${CASES_CSV}.locked`) && !existsSync(CASES_CSV), "only the locked CSV is on disk");
    const log = JSON.parse(readFileSync(REVIEW, "utf8"));
    assert.equal(log.state, "locked");
    assert.equal(log.rounds[0].endedBy, "redraft", "the reviewer's time up to the re-draft still counts");
    const validate = await run(["validate", "--ticket", TICKET]);
    assert.equal(validate.code, 0, validate.out);
    assert.match(validate.out, /"files": ?"locked"/);
  });

  test("locked CSVs can't be pushed; review-start unlocks them and review-done makes them read-only", async () => {
    lockDrafts();
    const blocked = await run(pushArgs(1, `${TICKET} Sample`));
    assert.equal(blocked.code, 3, blocked.out);
    assert.match(blocked.out, /locked: nobody has started reviewing them/);

    const start = await run(reviewArgs("review-start", "--reviewer", "QA Reviewer"));
    assert.equal(start.code, 0, start.out);
    assert.ok(existsSync(CASES_CSV) && !existsSync(`${CASES_CSV}.locked`), "the CSV is back under its own name");
    const unfinished = await run(pushArgs(1, `${TICKET} Sample`));
    assert.equal(unfinished.code, 3, unfinished.out);
    assert.match(unfinished.out, /never marked it done/);

    const done = await run(reviewArgs("review-done", "--active-minutes", "0"));
    assert.equal(done.code, 0, done.out);
    const log = JSON.parse(readFileSync(REVIEW, "utf8"));
    assert.equal(log.state, "done");
    assert.equal(log.rounds.length, 1);
    if (process.platform !== "win32") assert.equal(statSync(CASES_CSV).mode & 0o222, 0, "the reviewed CSV is read-only");
    assert.equal((await run(pushArgs(1, `${TICKET} Sample`))).code, 0);
  });

  test("a CSV changed after review-done is refused until the review is reopened", async () => {
    chmodSync(CASES_CSV, 0o644);
    writeFileSync(CASES_CSV, CSV.replace("shows its header", "shows the header"));
    const res = await run(pushArgs(1, `${TICKET} Sample`));
    assert.equal(res.code, 3, res.out);
    assert.match(res.out, /changed after the review was marked done/);
  });

  test("a review never marked done ends at the time the reviewer gives at push time", async () => {
    writeReview("in_review", [{ reviewer: "QA Reviewer", startedAt: "2026-10-13T03:00:00Z", endedAt: null, endedBy: null, activeMinutes: null }] as never);
    const early = await run(pushArgs(1, `${TICKET} Sample`, "--review-ended", "2026-10-13T02:00:00Z"));
    assert.equal(early.code, 3, early.out);
    assert.match(early.out, /before its start/);

    const res = await run(pushArgs(1, `${TICKET} Sample`, "--review-ended", "2026-10-13T03:40:00Z", "--confirm"));
    assert.equal(res.code, 0, res.out);
    assert.deepEqual(readLogFile().review, { reviewers: "QA Reviewer", rounds: 1, startedAt: "2026-10-13T03:00:00Z", endedAt: "2026-10-13T03:40:00Z", minutes: 40, activeMinutes: null, source: "reported" });
    assert.equal(JSON.parse(readFileSync(REVIEW, "utf8")).rounds[0].endedBy, "reported");
    assert.match(state.cycles[0].comments[0], /Reviewed by QA Reviewer from 2026-10-13T03:00:00Z to 2026-10-13T03:40:00Z, 40 minutes \(reported\)\./);
  });

  test("CSVs from before the review gate push with the reviewer's estimate", async () => {
    rmSync(REVIEW);
    const res = await run(pushArgs(1, `${TICKET} Sample`));
    assert.equal(res.code, 3, res.out);
    assert.match(res.out, /pass --review-minutes/);
    assert.equal((await run(pushArgs(1, `${TICKET} Sample`, "--review-minutes", "15", "--confirm"))).code, 0);
    assert.match(state.cycles[0].comments[0], /Reviewed by QA Reviewer, 15 minutes \(reported\)\./);
  });

  test("an already pushed ticket can't be reopened for review", async () => {
    assert.equal((await run(pushArgs(1, `${TICKET} Sample`, "--confirm"))).code, 0);
    const res = await run(reviewArgs("review-start", "--reviewer", "QA Reviewer"));
    assert.equal(res.code, 3, res.out);
    assert.match(res.out, /already pushed/);
  });
});
