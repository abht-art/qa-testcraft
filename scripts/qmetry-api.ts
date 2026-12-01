#!/usr/bin/env node
/**
 * QMetry Test Management for Jira (QTM4J) Cloud REST API helper, used by /qmetry-push.
 *
 * No dependencies: Node 22.18+ runs this TypeScript file directly.
 *
 *   node scripts/qmetry-api.ts doctor
 *   node scripts/qmetry-api.ts check
 *   node scripts/qmetry-api.ts projects
 *   node scripts/qmetry-api.ts project --project PROJ
 *   node scripts/qmetry-api.ts meta --project PROJ
 *   node scripts/qmetry-api.ts folders --project PROJ [--type testcase|testcycle|testplan]
 *   node scripts/qmetry-api.ts create-folder --project PROJ --name Sprint_26 (--parent-id 123 | --root) [--type testcase]
 *   node scripts/qmetry-api.ts plans --project PROJ
 *   node scripts/qmetry-api.ts search-testcases [--text "login" --text "logout"] [--label PROJ-123] [--issue-id 13227] [--folder-id 123] [--limit 50]
 *   node scripts/qmetry-api.ts testcase --key PROJ-TC-3[,PROJ-TC-4] [--version 1]
 *   node scripts/qmetry-api.ts validate --ticket PROJ-123
 *   node scripts/qmetry-api.ts write-draft --ticket PROJ-123 --draft docs/test-cases/proj-123-draft.md [--brief <brief file>] [--overwrite]
 *   node scripts/qmetry-api.ts review-start --ticket PROJ-123 --reviewer "Name"
 *   node scripts/qmetry-api.ts review-done --ticket PROJ-123 [--active-minutes 20] [--at "2026-10-27 17:30"]
 *   node scripts/qmetry-api.ts review-status --ticket PROJ-123
 *   node scripts/qmetry-api.ts push --ticket PROJ-123 --issue-id 13227 --reviewer "Name" --name "PROJ-123 Ticket title"
 *        (--folder Sprint_26 | --folder-id 123) (--plan PROJ-TP-1 | --new-plan "Sprint 26" | --no-plan)
 *        [--priority-map Normal=Medium] [--case-status Done] [--no-labels] [--allow-existing] [--after-rollback]
 *        [--review-ended "2026-10-27 17:30" | --review-minutes 25] [--confirm]
 *   node scripts/qmetry-api.ts verify --ticket PROJ-123
 *   node scripts/qmetry-api.ts rollback --ticket PROJ-123 [--confirm]
 *   node scripts/qmetry-api.ts metrics [--week 2026-10-12]
 *   node scripts/qmetry-api.ts attach-evidence --ticket PROJ-123 [--report api-automation/reports/results.json] [--confirm]
 *
 * push, rollback and attach-evidence only change QMetry when --confirm is passed; without it they print what they would do.
 *
 * Auth: QTM_API_TOKEN (QMetry Open API key, sent as the `apiKey` header), read from the environment or
 * from `.env` at the repo root.
 *
 * Settings: qa.config.json supplies the project key, base URL, priority map, test case status, default
 * folder and whether labels are used. A flag overrides the file, and QTM_API_BASE_URL overrides both.
 *
 * Output is JSON on stdout, progress on stderr. Errors go to stderr with a non-zero exit code:
 * 2 = token missing or config unusable, 3 = a check failed, 1 = any other failure.
 * The token is never printed. QTM_DEBUG=1 traces each call (method, path, status, duration) to stderr.
 *
 * Every QMetry call goes through the typed endpoint functions in scripts/qmetry-endpoints.ts, which
 * follow the QTM4J Cloud Open API specification.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DEFAULT_QMETRY_BASE_URL, apiEnvRefs, loadConfig, loadEnvFiles } from "./config.ts";
import { briefCoverage, parseDraft, renderDraft } from "./draft.ts";
import {
  caseFiles, currentFiles, draftSummary, endRound, fileState, finishReview, lockedFiles, markDrafted, minutesText, prepareRedraft, readReview,
  reportedReview, reviewProblem, startReview, summarizeReview, timelinePath, wroteCsv, type DraftTimes, type ReviewSummary,
} from "./review.ts";
import {
  ApiError, createClient, endpoints, uploadToForm, type CreateTestCase, type FolderNode, type FolderType, type Named, type TestCaseFilter, type TestCaseSummary,
} from "./qmetry-endpoints.ts";

const SEARCH_PAGE = 100;
// The search response leaves these out unless they are asked for.
const SEARCH_FIELDS = "key,summary,version,folder,status,priority,labels,archived";
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CSV_HEADER = [
  "ID", "Name", "Objective", "Precondition", "Priority", "Status", "Owner", "Coverage", "Covers",
  "Technique", "Level", "Steps", "Step Test Data", "Step Expected Results",
];
const FOLDER_TYPES = ["testcase", "testcycle", "testplan"];
const RTM_HEADER = ["Requirement ID", "Requirement", "Type", "Source", "Covered By"];
const TECHNIQUES = ["Equivalence Partitioning", "Boundary Value Analysis", "Decision Table", "State Transition", "Pairwise", "Error Guessing"];
const LEVELS = ["UI", "API", "Integration", "Database", "E2E"];
const CSV_PRIORITIES = ["High", "Normal", "Low"];
// Expected results that defer the answer instead of stating it (checklist H6).
const DEFERRED_RESULT = /\b(whichever|note which|not specified|requires? clarification|needs? clarification|to be confirmed|TBD)\b/i;
// Expected results a tester can't mark Pass or Fail the same way twice (checklist F8).
const VAGUE_RESULT = /\b(works?|working|functions?|behaves?|performs?)\s+(correctly|properly|fine|as expected|as intended)\b|\bas expected\b/i;
const VAGUE_WHOLE_LINE = /^(no errors?|no issues?|success(ful)?|ok|okay|pass(ed)?|done|correct)\.?$/i;
// A real host without a scheme: host.name.tld followed by a path or port, www.*, or localhost:port (checklist H3).
const BARE_HOST = /(?<![\w{.\/@-])(?:www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:\/])|localhost(?=:\d))/gi;
// A credential written out (checklist H3). Placeholders and obviously fake values are fine.
const SECRET_ASSIGN = /\b(password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi;
const FAKE_SECRET = /^["']?(\{\{.+\}\}|<[^>]+>|(invalid|wrong|fake|dummy|incorrect|bad|expired|random|test)[\w-]*|none|empty|""|''|\*+)["']?[.,;]?$/i;
// Personal data that may be real (checklist H5): phone numbers and emails outside example domains.
const PHONE = /(?<![\w+])(?:\+?62[\s-]?|0)8\d{2}[\s-]?\d{3,4}[\s-]?\d{3,5}(?!\w)/;
const EMAIL = /\b[\w.+-]+@(?!example\.(?:com|org|net)\b)(?![\w-]+\.test\b)[\w-]+(?:\.[\w-]+)+\b/i;
// API cases (checklist H4): a request step names the method and path, a result names the status code.
const API_REQUEST = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S*\//;
const STATUS_CODE = /\b(?:HTTP\s*)?[1-5]\d\d\b/;
/** Text compared for sameness: case, spacing and punctuation don't make two values different. */
const sameness = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Text with quoted parts removed, so on-screen labels such as "Not specified" are not read as the author's words. */
const unquoted = (text: string) => text.replace(/"[^"]*"|“[^”]*”/g, " ");
const PREFIXES = ["POS", "NEG", "BND", "RULE", "ROLE", "DATA", "FAIL", "SEC", "PERF", "A11Y", "COMPAT"];

loadEnvFiles();

// Per-team settings. Flags always win over the file, and QTM_API_BASE_URL wins over both.
const { config: CONFIG, errors: CONFIG_ERRORS, warnings: CONFIG_WARNINGS, exists: CONFIG_EXISTS } = loadConfig();
// Lookups /qa-setup needs to write qa.config.json in the first place. Each takes --project.
const SETUP_COMMANDS = ["doctor", "check", "projects", "project", "meta", "folders", "plans"];
const CONFIG_UNSET = (key: string) => CONFIG_WARNINGS.some((w) => w.startsWith(`"${key}" is still the placeholder`));

// ---------------------------------------------------------------------------
// Plumbing

/** A command's stop with an error. Thrown, not process.exit: on Windows, exiting while fetch sockets close crashes Node. */
class CliError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

function fail(message: string, code = 1): never {
  throw new CliError(message, code);
}

// Indented for a person at a terminal; compact when piped or read by Claude, where the indentation
// is only extra tokens on every later turn.
const INDENT = process.stdout.isTTY ? 2 : undefined;

function progress(message: string): void {
  console.error(message);
}

function token(): string {
  const value = (process.env.QTM_API_TOKEN ?? "").trim();
  if (!value) {
    // Called from inside the request code, where a thrown error would read as a failed request.
    console.error(JSON.stringify({ error: "QTM_API_TOKEN is not set (add it to .env)" }));
    process.exit(2);
  }
  return value;
}

const qtm = endpoints(createClient({
  baseUrl: process.env.QTM_API_BASE_URL || CONFIG.qmetry.baseUrl || DEFAULT_QMETRY_BASE_URL,
  apiKey: token,
  debug: process.env.QTM_DEBUG === "1" ? progress : undefined,
}));

async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof CliError) throw err;
    fail((err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Lookups

export interface FlatFolder {
  id: number;
  name: string;
  parentId: number | null;
  path: string;
}

async function projectByKey(key: string): Promise<{ id: number; key: string; name: string }> {
  const resp = await qtm.projects.search(key);
  const match = (resp.data ?? []).find((p) => p.key.toUpperCase() === key.toUpperCase());
  if (!match) {
    throw new ApiError(`Project ${key} not found, or QMetry is not enabled for it`, 404);
  }
  return { id: match.id, key: match.key, name: match.name };
}

async function listFolders(projectId: number, type: FolderType): Promise<FlatFolder[]> {
  const roots = await qtm.folders.tree(projectId, type);
  const out: FlatFolder[] = [];
  const walk = (nodes: FolderNode[], parentId: number | null, prefix: string) => {
    for (const n of nodes) {
      const path = prefix ? `${prefix}/${n.name}` : n.name;
      out.push({ id: n.id, name: n.name, parentId, path });
      walk(n.children ?? [], n.id, path);
    }
  };
  walk(roots, null, "");
  return out;
}

// ---------------------------------------------------------------------------
// CSV (the format defined by the test-case-design skill)

/**
 * Strict RFC 4180 parsing: a quote may only open a field or be doubled inside a quoted one, and a
 * closing quote must be followed by a comma or a line break. Anything else is an error rather than
 * silently changed text, so what reaches QMetry is exactly what the reviewer read.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          const next = src[i + 1];
          if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") {
            throw new Error(`CSV line ${line}: text after a closing quote ("${field.slice(-20)}"${next}...); quote the whole field and double any quote inside it`);
          }
        }
      } else {
        if (c === "\n") line++;
        field += c;
      }
    } else if (c === '"') {
      if (field !== "") {
        throw new Error(`CSV line ${line}: a quote inside an unquoted field ("${field.slice(-20)}"...); quote the whole field and double any quote inside it`);
      }
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      line++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (quoted) throw new Error("CSV has an unterminated quoted field");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

interface Step {
  description: string;
  testData: string;
  expectedResult: string;
}

interface CsvCase {
  id: string;
  name: string;
  objective: string;
  precondition: string;
  priority: string;
  coverage: string;
  covers: string;
  technique: string;
  level: string;
  steps: Step[];
}

export function splitNumbered(caseId: string, column: string, cell: string): string[] {
  // A trailing line break (common after editing in a spreadsheet) is not an extra step.
  const lines = cell.replace(/(\r?\n)+\s*$/, "").split(/\r?\n/);
  return lines.map((line, i) => {
    const prefix = `${i + 1}. `;
    if (!line.startsWith(prefix)) {
      throw new Error(`${caseId}: line ${i + 1} of "${column}" does not start with "${prefix}"`);
    }
    return line.slice(prefix.length);
  });
}

/** The test case CSV under its normal name; while it waits for review it is locked (see scripts/review.ts). */
function csvPath(ticket: string): string {
  return caseFiles(ticket).cases;
}

function loadCsv(ticket: string): { cases: CsvCase[]; sha256: string; file: string } {
  const file = currentFiles(ticket).cases;
  if (!existsSync(file)) throw new Error(`CSV not found: ${file}. Run /test-craft ${ticket} first.`);
  const buf = readFileSync(file);
  const rows = parseCsv(buf.toString("utf8")).filter((r) => !(r.length === 1 && r[0] === ""));
  const [header, ...body] = rows;
  if (!header || header.join(",") !== CSV_HEADER.join(",")) {
    throw new Error(`CSV header does not match the test-case-design standard. Expected: ${CSV_HEADER.join(",")}`);
  }
  const col = (name: string) => CSV_HEADER.indexOf(name);
  const seen = new Set<string>();
  const cases: CsvCase[] = body.map((r, idx) => {
    if (r.length !== CSV_HEADER.length) throw new Error(`CSV row ${idx + 2} has ${r.length} columns, expected ${CSV_HEADER.length}`);
    const id = r[col("ID")].trim();
    if (!id) throw new Error(`CSV row ${idx + 2} has no ID`);
    if (seen.has(id)) throw new Error(`${id} appears on more than one row`);
    seen.add(id);
    for (const req of ["Name", "Priority", "Coverage"]) {
      if (!r[col(req)].trim()) throw new Error(`${id} has no ${req}`);
    }
    const s = splitNumbered(id, "Steps", r[col("Steps")]);
    const d = splitNumbered(id, "Step Test Data", r[col("Step Test Data")]);
    const e = splitNumbered(id, "Step Expected Results", r[col("Step Expected Results")]);
    if (s.length !== d.length || s.length !== e.length) {
      throw new Error(`${id}: step cells have different line counts (Steps ${s.length}, Step Test Data ${d.length}, Step Expected Results ${e.length})`);
    }
    e.forEach((x, i) => {
      if (x.trim() === "None" || !x.trim()) throw new Error(`${id}: expected result for step ${i + 1} is empty or None`);
    });
    return {
      id,
      name: r[col("Name")].trim(),
      objective: r[col("Objective")],
      precondition: r[col("Precondition")],
      priority: r[col("Priority")].trim(),
      coverage: r[col("Coverage")].trim(),
      covers: r[col("Covers")].trim(),
      technique: r[col("Technique")].trim(),
      level: r[col("Level")].trim(),
      steps: s.map((x, i) => ({ description: x, testData: d[i].trim() === "None" ? "" : d[i], expectedResult: e[i] })),
    };
  });
  if (!cases.length) throw new Error("CSV has no test cases");
  const wrongCoverage = cases.filter((c) => c.coverage.toUpperCase() !== ticket.toUpperCase());
  if (wrongCoverage.length) {
    throw new Error(`Coverage is not ${ticket} for: ${wrongCoverage.map((c) => c.id).join(", ")}`);
  }
  return { cases, sha256: createHash("sha256").update(buf).digest("hex"), file };
}

function caseSummary(c: CsvCase): string {
  return `${c.id} ${c.name}`.slice(0, 255);
}

// Subfolder and cycle name, usually "<KEY> <Jira title>". Titles can hold / or \, which QMetry
// folder names can't, so they become "-"; whitespace is collapsed and the result kept to 255.
function folderName(name: string): string {
  return name.replace(/[\\/]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 255).trim();
}

const startsWithTicket = (ticket: string, name: string) =>
  new RegExp(`^${ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "i").test(name.trim());

/**
 * The subfolder and cycle name always starts with the ticket key ("PROJ-123 Export orders"), so any
 * push of the ticket, from any machine and however far it got, can be found by its folder.
 */
export function pushName(ticket: string, name: string): string {
  const clean = folderName(name);
  return startsWithTicket(ticket, clean) ? clean : folderName(`${ticket.toUpperCase()} ${clean}`);
}

/** Test case folders anywhere in the project whose name starts with the ticket key. */
export function ticketFolders(folders: FlatFolder[], ticket: string): FlatFolder[] {
  return folders.filter((f) => startsWithTicket(ticket, f.name));
}

/** Where a rolled-back push log is kept when the ticket is pushed again: renamed, never deleted. */
export function archivedLogName(ticket: string, at: string): string {
  return `${ticket.toLowerCase()}-qmetry-push.rolled-back-${at.replace(/[:]/g, "").replace(/\.\d+Z$/, "Z")}.json`;
}

function caseDescription(c: CsvCase, ticket: string): string {
  const covers = c.covers ? `\n\nCovers: ${c.covers} (${ticket.toLowerCase()}-rtm.csv)` : "";
  return (c.objective + covers).trim();
}

export function caseLabels(c: CsvCase): string[] {
  const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = c.id.replace(/-\d+$/, "").toLowerCase();
  return [c.coverage.toUpperCase(), prefix, c.technique && `technique-${slug(c.technique)}`, c.level && `level-${slug(c.level)}`]
    .filter((x): x is string => Boolean(x));
}

export interface LintResult {
  ok: boolean;
  cases: number;
  requirements: number;
  steps: number;
  /** Breaks the test-case-design standard; a push refuses to run until fixed. */
  problems: string[];
  /** Worth a reviewer's look, but not blocking. */
  warnings: string[];
}

/**
 * Machine checks for the review checklist items that can be decided from the files alone (C, F, T5,
 * D1, H3, H6, parts of W1, W2, W4 and W5). The judgement items (coverage depth, technique choice, honesty) stay with the
 * agent and the human reviewer. Pure function so it can be tested without files or a network.
 */
export function lintDraft(ticket: string, casesText: string, rtmText: string | null): LintResult {
  const problems: string[] = [];
  const warnings: string[] = [];
  const clean = (rows: string[][]) => rows.filter((r) => !(r.length === 1 && r[0] === ""));
  const result = (cases: number, requirements: number, steps: number): LintResult =>
    ({ ok: problems.length === 0, cases, requirements, steps, problems, warnings });

  let caseRows: string[][];
  try {
    caseRows = clean(parseCsv(casesText));
  } catch (err) {
    problems.push(`Test case CSV does not parse: ${(err as Error).message}`);
    return result(0, 0, 0);
  }
  const [header, ...body] = caseRows;
  if (!header || header.join(",") !== CSV_HEADER.join(",")) {
    problems.push(`C2: test case header is not the standard one. Expected: ${CSV_HEADER.join(",")}`);
    return result(0, 0, 0);
  }
  if (!body.length) problems.push("C4: test case CSV has no rows");
  const col = (row: string[], name: string) => (row[CSV_HEADER.indexOf(name)] ?? "");

  // RTM first, so case Covers values can be checked against it.
  const reqIds = new Set<string>();
  const coveredBy = new Map<string, string[]>();
  const reqTexts = new Map<string, string>();
  if (rtmText === null) {
    problems.push(`C1: ${ticket.toLowerCase()}-rtm.csv is missing`);
  } else {
    try {
      const [rtmHeader, ...rtmBody] = clean(parseCsv(rtmText));
      if (!rtmHeader || rtmHeader.join(",") !== RTM_HEADER.join(",")) {
        problems.push(`C2: RTM header is not the standard one. Expected: ${RTM_HEADER.join(",")}`);
      } else {
        rtmBody.forEach((r, i) => {
          const [id, text, type, source, covered] = r.map((x) => x.trim());
          const where = `RTM row ${i + 2}`;
          if (r.length !== RTM_HEADER.length) problems.push(`${where} has ${r.length} columns, expected ${RTM_HEADER.length}`);
          if (!/^R\d+$/.test(id ?? "")) problems.push(`${where}: Requirement ID "${id}" is not R1, R2, ...`);
          else if (reqIds.has(id)) problems.push(`${where}: ${id} appears twice`);
          reqIds.add(id);
          if (!text) problems.push(`${where} (${id}): Requirement is empty`);
          else {
            const key = sameness(text);
            const twin = reqTexts.get(key);
            if (twin) problems.push(`T2: ${id} restates ${twin} ("${text.slice(0, 60)}"); merge the rows`);
            else reqTexts.set(key, id);
          }
          // "Non-functional (security)" is allowed: the standard names the kinds in brackets.
          if (!/^(Functional|Technical|Non-functional( \([^)]+\))?)$/.test(type ?? "")) problems.push(`T3: ${id} Type "${type}" is not Functional, Non-functional or Technical`);
          if (!source) problems.push(`T3: ${id} has no Source`);
          // "GAP" records a requirement deliberately left uncovered (and listed under Gaps Flagged).
          if ((covered ?? "").toUpperCase() === "GAP") {
            warnings.push(`T4: ${id} is marked GAP (no case covers it); the reviewer confirms it is listed under Gaps Flagged`);
            coveredBy.set(id, []);
          } else {
            const ids = (covered ?? "").split(",").map((x) => x.trim()).filter(Boolean);
            if (!ids.length) problems.push(`T4: ${id} is not covered by any case. Cover it, or write GAP in Covered By and list it under Gaps Flagged`);
            coveredBy.set(id, ids);
          }
        });
      }
    } catch (err) {
      problems.push(`RTM CSV does not parse: ${(err as Error).message}`);
    }
  }

  const seen = new Set<string>();
  const covers = new Map<string, string[]>();
  const sequences = new Map<string, number[]>();
  const preconditions = new Map<string, string[]>();
  const bodies = new Map<string, string[]>();
  const widths = new Map<string, Set<number>>();
  let steps = 0;
  body.forEach((r, idx) => {
    const id = col(r, "ID").trim() || `row ${idx + 2}`;
    if (r.length !== CSV_HEADER.length) {
      problems.push(`C4: ${id} has ${r.length} columns, expected ${CSV_HEADER.length}`);
      return;
    }
    const m = /^TC-([A-Z0-9]+)-(\d{2,})$/.exec(id);
    if (!m) problems.push(`F1: "${id}" is not TC-<PREFIX>-<nn>`);
    else if (!PREFIXES.includes(m[1])) problems.push(`F1: ${id} uses an unknown prefix TC-${m[1]}`);
    else {
      sequences.set(m[1], [...(sequences.get(m[1]) ?? []), Number(m[2])]);
      widths.set(m[1], (widths.get(m[1]) ?? new Set()).add(m[2].length));
    }
    if (seen.has(id)) problems.push(`F1: ${id} appears on more than one row`);
    seen.add(id);

    const name = col(r, "Name").trim();
    if (!name) problems.push(`F2: ${id} has no Name`);
    else if (`${id} ${name}`.length > 255) problems.push(`F2: "${id} ${name.slice(0, 40)}..." is longer than 255 characters`);
    if (!col(r, "Objective").trim()) problems.push(`F5: ${id} has no Objective`);
    const precondition = col(r, "Precondition").trim();
    if (!precondition) problems.push(`F5: ${id} has no Precondition (write "None" if there is none)`);
    else if (precondition !== "None") {
      const named = precondition.match(/\bTC-[A-Z0-9]+-\d{2,}\b/g);
      if (named) problems.push(`W2: ${id} Precondition refers to ${[...new Set(named)].join(", ")}; state this case's own setup in full`);
      const key = sameness(precondition);
      preconditions.set(key, [...(preconditions.get(key) ?? []), id]);
    }
    if (!CSV_PRIORITIES.includes(col(r, "Priority").trim())) problems.push(`F9: ${id} Priority "${col(r, "Priority")}" is not High, Normal or Low`);
    if (col(r, "Status").trim() !== "Draft") problems.push(`F10: ${id} Status is "${col(r, "Status")}", must be Draft`);
    if (col(r, "Owner").trim()) problems.push(`F10: ${id} Owner must be empty`);
    if (col(r, "Coverage").trim().toUpperCase() !== ticket.toUpperCase()) problems.push(`F10: ${id} Coverage is "${col(r, "Coverage")}", expected ${ticket.toUpperCase()}`);
    if (!TECHNIQUES.includes(col(r, "Technique").trim())) problems.push(`D1: ${id} Technique "${col(r, "Technique")}" is not one of the six in the standard`);
    if (!LEVELS.includes(col(r, "Level").trim())) problems.push(`F4: ${id} Level "${col(r, "Level")}" is not ${LEVELS.join(", ")}`);

    const caseCovers = col(r, "Covers").split(",").map((x) => x.trim()).filter(Boolean);
    if (!caseCovers.length) problems.push(`F3: ${id} Covers no requirement`);
    else if (caseCovers.length > 3) warnings.push(`W1: ${id} Covers ${caseCovers.length} requirements; split it so a failure names the requirement that broke`);
    covers.set(id, caseCovers);

    try {
      const s = splitNumbered(id, "Steps", col(r, "Steps"));
      const d = splitNumbered(id, "Step Test Data", col(r, "Step Test Data"));
      const e = splitNumbered(id, "Step Expected Results", col(r, "Step Expected Results"));
      steps += s.length;
      if (s.length !== d.length || s.length !== e.length) {
        problems.push(`F7: ${id} step cells have different line counts (${s.length}, ${d.length}, ${e.length})`);
      }
      s.forEach((x, i) => { if (!x.trim()) problems.push(`F7: ${id} step ${i + 1} is empty`); });
      d.forEach((x, i) => { if (!x.trim()) problems.push(`F6: ${id} test data for step ${i + 1} is empty (write None)`); });
      e.forEach((x, i) => {
        if (!x.trim() || x.trim() === "None") problems.push(`F8: ${id} expected result for step ${i + 1} is empty or None`);
        const own = unquoted(x);
        const vague = VAGUE_RESULT.exec(own) ?? VAGUE_WHOLE_LINE.exec(x.replace(/^\(R\d+(, ?R\d+)*\)\s*/, "").trim());
        if (vague) problems.push(`F8: ${id} expected result for step ${i + 1} is not observable ("${vague[0]}"); state the exact status, value, text or count`);
        const deferred = DEFERRED_RESULT.exec(own);
        if (deferred) problems.push(`H6: ${id} expected result for step ${i + 1} defers the answer ("${deferred[0]}"); assert what must hold either way and list the open point under Gaps Flagged`);
      });
      const bodyKey = sameness([...s, "|", ...d, "|", ...e].join("\n"));
      bodies.set(bodyKey, [...(bodies.get(bodyKey) ?? []), id]);
      if (col(r, "Level").trim() === "API") {
        if (!s.some((x) => API_REQUEST.test(x))) problems.push(`H4: ${id} is an API case but no step states the method and path (e.g. "Send GET {{baseUrl}}/v1/orders/{id}")`);
        if (!e.some((x) => STATUS_CODE.test(x))) problems.push(`H4: ${id} is an API case but no expected result states the HTTP status code`);
      }
    } catch (err) {
      problems.push(`F7: ${(err as Error).message}`);
    }

    const text = CSV_HEADER.map((h) => col(r, h)).join("\n");
    for (const url of text.match(/https?:\/\/[^\s"',)]+/g) ?? []) {
      problems.push(`H3: ${id} contains a real URL (${url}); use {{baseUrl}} and a path`);
    }
    const withoutUrls = text.replace(/https?:\/\/[^\s"',)]+/g, " ");
    for (const host of new Set(withoutUrls.match(BARE_HOST) ?? [])) {
      problems.push(`H3: ${id} contains a host (${host}); use {{baseUrl}} and a path`);
    }
    if (/\bBearer\s+(?!\{\{)[A-Za-z0-9._~+/-]{16,}/.test(text) || /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(text)) {
      problems.push(`H3: ${id} appears to contain a real credential; use {{authToken}}`);
    }
    for (const [, name, value] of text.matchAll(SECRET_ASSIGN)) {
      if (!FAKE_SECRET.test(value)) problems.push(`H3: ${id} writes out a ${name.toLowerCase()} value; use a placeholder such as {{password}}, or a clearly fake value such as wrong-password`);
    }
    const phone = PHONE.exec(text);
    if (phone) warnings.push(`H5: ${id} contains a phone number (${phone[0]}); make sure it is a test account, not a real person`);
    const email = EMAIL.exec(text);
    if (email) warnings.push(`H5: ${id} contains an email address (${email[0]}); use an example.com address unless it is a test account`);
    if (/[–—]/.test(text)) warnings.push(`W4: ${id} uses an en or em dash`);
  });

  // W5: cases are grouped by module, named "<Module>: <scenario>", each module's rows together.
  const modules: string[] = [];
  const moduleSpelling = new Map<string, string>();
  body.forEach((r, idx) => {
    if (r.length !== CSV_HEADER.length) return;
    const id = col(r, "ID").trim() || `row ${idx + 2}`;
    const m = /^([^:]{2,60}):\s+\S/.exec(col(r, "Name").trim());
    if (!m) {
      warnings.push(`W5: ${id} Name does not start with its module ("<Module>: <scenario>")`);
      return;
    }
    const mod = sameness(m[1]);
    const spelled = moduleSpelling.get(mod);
    if (spelled && spelled !== m[1].trim()) problems.push(`W5: ${id} writes module "${m[1].trim()}", elsewhere "${spelled}"; use one spelling`);
    moduleSpelling.set(mod, spelled ?? m[1].trim());
    if (modules.at(-1) !== mod) {
      if (modules.includes(mod)) warnings.push(`W5: ${id} is in module "${m[1].trim()}", whose other cases are earlier in the file; keep a module's rows together`);
      modules.push(mod);
    }
  });

  if (body.length && !body.some((r) => r.length === CSV_HEADER.length && col(r, "Priority").trim() === "High")) {
    problems.push("F9: no case is High; the golden path and the main error path must be");
  }

  for (const ids of preconditions.values()) {
    if (ids.length > 1) problems.push(`F5: ${ids.join(", ")} share the same Precondition (ignoring case and punctuation); write each case's own starting state`);
  }
  for (const ids of bodies.values()) {
    if (ids.length > 1) problems.push(`X3: ${ids.join(", ")} have the same steps, test data and expected results; keep one`);
  }
  for (const [prefix, w] of widths) {
    if (w.size > 1) problems.push(`F1: TC-${prefix} IDs mix ${[...w].sort().join(" and ")} digit numbers; use the same width (01, 02, ...)`);
  }

  for (const [prefix, nums] of sequences) {
    const sorted = [...nums].sort((a, b) => a - b);
    if (sorted.some((n, i) => n !== i + 1)) warnings.push(`F1: TC-${prefix} sequence is ${sorted.join(", ")}, expected to run 01, 02, ... without gaps`);
  }

  if (rtmText !== null && reqIds.size) {
    for (const [id, reqs] of covers) {
      for (const req of reqs) {
        if (!reqIds.has(req)) problems.push(`T5: ${id} Covers ${req}, which is not in the RTM`);
        else if (!(coveredBy.get(req) ?? []).includes(id)) problems.push(`T5: ${id} Covers ${req}, but the RTM's Covered By for ${req} does not list ${id}`);
      }
    }
    for (const [req, ids] of coveredBy) {
      for (const id of ids) {
        if (!seen.has(id)) problems.push(`T5: RTM ${req} is Covered By ${id}, which is not in the test case file`);
        else if (!(covers.get(id) ?? []).includes(req)) problems.push(`T5: RTM ${req} lists ${id}, but ${id} does not list ${req} in Covers`);
      }
    }
  }

  return result(body.length, reqIds.size, steps);
}

function rtmPath(ticket: string): string {
  return caseFiles(ticket).rtm;
}

/** Lints the CSVs whether they are still locked for review or not. */
function lintFiles(ticket: string): LintResult {
  const { cases: file, rtm } = currentFiles(ticket);
  if (!existsSync(file)) throw new Error(`CSV not found: ${file}. Run /test-craft ${ticket} first.`);
  return lintDraft(ticket, readFileSync(file, "utf8"), existsSync(rtm) ? readFileSync(rtm, "utf8") : null);
}

// ---------------------------------------------------------------------------
// Push log

interface PushLog {
  tool: "qmetry";
  ticket: string;
  issueId: number;
  projectKey: string;
  projectId: number;
  csvFile: string;
  csvSha256: string;
  reviewer: string;
  pushedBy: string;
  name: string;
  startedAt: string;
  completedAt: string | null;
  state: "in_progress" | "complete" | "rolled_back";
  mainFolder: { id: number; path: string };
  subfolder: { id: number; name: string } | null;
  // aiGenerated is absent from logs written before it existed; those pushes did not set it.
  mapping: { priority: Record<string, string>; caseStatus: string | null; labels: boolean; aiGenerated?: boolean };
  labels: Record<string, { id: number; created: boolean }>;
  testCases: Record<string, { id: string; key: string; versionNo: number; summary: string }>;
  requirementLinked: boolean;
  testCycle: { id: string; key: string; summary: string; linkedCases: number; requirementLinked: boolean } | null;
  testPlan: { id: string; key: string; summary: string; created: boolean } | null;
  planRequest: { mode: "existing" | "new" | "none"; value: string | null };
  planLinked: boolean | "none";
  pending: { type: string; name: string } | null;
  failures: { step: string; csvId: string | null; error: string; at: string }[];
  verification?: unknown;
  rollback?: unknown;
  /** Archived logs of earlier, rolled-back pushes of this ticket (file names in docs/test-cases/). */
  previousPushes?: string[];
  /** When the test matrix was drafted, from the ticket's timeline (or, for older drafts, this machine's run reports); null when none was found. Absent from older logs. */
  draft?: DraftTimes | null;
  /** The test cycle's folder, mirroring the test case folders; `created` when this push made the last folder. Absent from older logs. */
  cycleFolder?: { id: number; path: string; created: boolean } | null;
  /** Whether the test matrix comment (draft and push times) is on the test cycle. Absent from older logs. */
  matrixComment?: boolean;
  /** The review the push records (scripts/review.ts); null when none was recorded. Absent from older logs. */
  review?: ReviewSummary | null;
}

function logPath(ticket: string): string {
  return join(REPO_ROOT, "docs", "test-cases", `${ticket.toLowerCase()}-qmetry-push.json`);
}

function readLog(ticket: string): PushLog | null {
  const p = logPath(ticket);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as PushLog) : null;
}

function writeLog(log: PushLog): void {
  const p = logPath(log.ticket);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(log, null, INDENT) + "\n");
  renameSync(tmp, p);
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// ---------------------------------------------------------------------------
// Draft times and the test cycle description (read back by `metrics`)

const RUN_REPORTS = join(REPO_ROOT, "docs", "run-reports");

export type { DraftTimes };

/**
 * When the ticket's test matrix was drafted, from this machine's test-craft run reports, for tickets
 * drafted before the timeline recorded drafting runs (`draftSummary` reads those): the runs that
 * wrote its test case CSVs. The earliest start and the latest end, so a re-draft keeps the first start.
 * A run's time is its ticket brief's (`brief.json`, reading the ticket) plus the test-craft agent's own; the
 * questions between them don't count. `minutes` adds up each run's length, so the time between runs doesn't count.
 * Runs that started before `since` (the start of a rolled-back push) belong to that push and are left out.
 */
export function draftTimes(ticket: string, since: string | null = null, dir = RUN_REPORTS): DraftTimes | null {
  if (!existsSync(dir)) return null;
  const after = since ? Date.parse(since) : 0;
  let start = Infinity;
  let end = 0;
  let runs = 0;
  let ms = 0;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, "run.json");
    if (!existsSync(file)) continue;
    let run: { agentType?: string; ticket?: string; start?: number; end?: number; tools?: { name: string; summary: string; command?: string; isError?: boolean; resultExcerpt?: string }[] };
    try {
      run = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (run.agentType !== "test-craft" || String(run.ticket).toUpperCase() !== ticket.toUpperCase()) continue;
    if (typeof run.start !== "number" || typeof run.end !== "number" || run.start < after) continue;
    if (!(run.tools ?? []).some((t) => wroteCsv(t, ticket))) continue;
    const brief = briefSpan(join(dir, name, "brief.json"), after, run.start);
    start = Math.min(start, brief?.start ?? run.start);
    end = Math.max(end, run.end);
    ms += run.end - run.start + (brief ? brief.end - brief.start : 0);
    runs++;
  }
  return runs ? { startedAt: isoSeconds(start), endedAt: isoSeconds(end), runs, minutes: Math.round(ms / 60_000) } : null;
}

/** When the ticket brief runs in a report folder's `brief.json` started and ended, if any started after `after`; the end is never after the draft's start. */
function briefSpan(file: string, after: number, draftStart: number): { start: number; end: number } | null {
  if (!existsSync(file)) return null;
  try {
    const runs = (JSON.parse(readFileSync(file, "utf8")) as { run?: { start?: number; end?: number } }[])
      .map((b) => b.run)
      .filter((r): r is { start: number; end: number } => typeof r?.start === "number" && typeof r?.end === "number" && r.start >= after);
    if (!runs.length) return null;
    const start = Math.min(...runs.map((r) => r.start));
    return { start, end: Math.max(start, Math.min(draftStart, Math.max(...runs.map((r) => r.end)))) };
  } catch {
    return null;
  }
}

/** The test cycle description. `metrics` finds a push's cycles by it, so change `parseCycleDescription` with it. */
export function cycleDescription(ticket: string, reviewer: string): string {
  return `Test cases for ${ticket}. Reviewed by ${reviewer}.`;
}

/** Comment text as plain text: QMetry may store a comment as HTML. */
const plainText = (text: string | null | undefined) => (text ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** Reads the ticket and reviewer back from a description written by `cycleDescription`. */
export function parseCycleDescription(text: string | null | undefined): { ticket: string; reviewer: string } | null {
  const m = /^Test cases for ([A-Z][A-Z0-9_]*-\d+)\. Reviewed by (.+)\.$/.exec(plainText(text));
  return m ? { ticket: m[1], reviewer: m[2] } : null;
}

/** The comment each push adds to its test cycle. `metrics` parses it back, so change `parseMatrixComment` with it. */
/** Drafting time: the runs' lengths added up, or first start to last end for push logs from before they were. */
export const draftMinutes = (draft: DraftTimes) => draft.minutes ?? Math.round((Date.parse(draft.endedAt) - Date.parse(draft.startedAt)) / 60_000);

/**
 * The comment the weekly metrics read: draft, push and review times, and the matrix creation time
 * (drafting plus review; waiting for the review and for the push don't count). The review sentences
 * come after the first one, so comments written before them still parse.
 */
export function matrixComment(ticket: string, draft: DraftTimes | null | undefined, pushedAt: string, scenarios: number, review: ReviewSummary | null = null): string {
  const drafted = draft
    ? `drafted ${draft.startedAt} to ${draft.endedAt}, ${draftMinutes(draft)} minutes of drafting${draft.runs > 1 ? ` in ${draft.runs} runs` : ""}`
    : "no draft times (no drafting run recorded for the ticket)";
  const reviewed = review
    ? `Reviewed by ${review.reviewers}${review.startedAt ? ` from ${review.startedAt} to ${review.endedAt}` : ""}, ${review.minutes} minutes${review.rounds > 1 ? ` in ${review.rounds} rounds` : ""}${review.activeMinutes !== null ? `, ${review.activeMinutes} active minutes` : ""} (${review.source}).`
    : "No review times.";
  const d = draft ? draftMinutes(draft) : null;
  const total = d !== null && review
    ? `Matrix creation time: ${d + review.minutes} minutes (drafting ${d} + review ${review.minutes}).`
    : `Matrix creation time: not known (${d === null ? "no draft times" : `drafting ${d}`}, ${review ? `review ${review.minutes}` : "no review times"}).`;
  return `Test matrix for ${ticket}: ${drafted}, pushed ${pushedAt}, ${scenarios} scenarios. ${reviewed} ${total}`;
}

export interface MatrixTimes {
  draftStartedAt: string | null;
  draftEndedAt: string | null;
  /** The drafting runs' lengths added up; null in comments written before the push recorded it, which use end minus start. */
  draftMinutes?: number | null;
  pushedAt: string | null;
  /** Null for pushes made before the review gate, or with no review recorded. */
  review: ReviewSummary | null;
}

/** Reads the times back from a comment written by `matrixComment`; null for any other comment. */
export function parseMatrixComment(text: string | null | undefined): MatrixTimes | null {
  const plain = plainText(text);
  const m = /Test matrix for [A-Z][A-Z0-9_]*-\d+: (?:drafted (\S+) to (\S+?)(?:, (\d+) minutes of drafting(?: in \d+ runs)?)?|no draft times[^,]*), pushed (\S+?),/.exec(plain);
  if (!m) return null;
  const r = /Reviewed by (.+?)(?: from (\S+) to (\S+))?, (\d+) minutes(?: in (\d+) rounds)?(?:, (\d+) active minutes)? \((measured|reported)\)\./.exec(plain);
  const review: ReviewSummary | null = r
    ? { reviewers: r[1], rounds: r[5] ? Number(r[5]) : 1, startedAt: r[2] ?? null, endedAt: r[3] ?? null, minutes: Number(r[4]), activeMinutes: r[6] ? Number(r[6]) : null, source: r[7] as "measured" | "reported" }
    : null;
  return { draftStartedAt: m[1] ?? null, draftEndedAt: m[2] ?? null, draftMinutes: m[3] ? Number(m[3]) : null, pushedAt: m[4], review };
}

/**
 * Where `path` (a/b/c) stands in a folder tree: the deepest existing folder along it (-1 and "" for the
 * root) and the names still to create below it. Names match without regard to case.
 */
export function folderPathPlan(folders: FlatFolder[], path: string): { parentId: number; parentPath: string; missing: string[] } {
  const names = path.split("/").filter(Boolean);
  let parentId = -1;
  let parentPath = "";
  for (let i = 0; i < names.length; i++) {
    const hit = folders.find((f) => (parentId === -1 ? f.parentId === null : f.parentId === parentId) && f.name.toLowerCase() === names[i].toLowerCase());
    if (!hit) return { parentId, parentPath, missing: names.slice(i) };
    parentId = hit.id;
    parentPath = hit.path;
  }
  return { parentId, parentPath, missing: [] };
}

// ---------------------------------------------------------------------------
// Commands: read-only

async function check(): Promise<void> {
  const resp = await qtm.projects.search("", 0, 1);
  console.log(JSON.stringify({ ok: true, qmetryProjects: resp.total ?? null }));
}

/** QMetry-enabled projects the key can see, for choosing qmetry.projectKey. */
async function projects(): Promise<void> {
  const out: { id: number; key: string; name: string }[] = [];
  for (let startAt = 0; ; startAt += SEARCH_PAGE) {
    const resp = await qtm.projects.search("", startAt, SEARCH_PAGE);
    const data = resp.data ?? [];
    out.push(...data.filter((p) => p.qmetryEnabled !== false).map((p) => ({ id: p.id, key: p.key, name: p.name })));
    if (data.length < SEARCH_PAGE || startAt + data.length >= (resp.total ?? 0)) break;
  }
  console.log(JSON.stringify(out, null, INDENT));
}

async function project(key: string): Promise<void> {
  console.log(JSON.stringify(await projectByKey(key), null, INDENT));
}

async function meta(key: string): Promise<void> {
  const p = await projectByKey(key);
  const [priorities, testCaseStatuses, testCycleStatuses, testPlanStatuses, labels] = await Promise.all([
    qtm.projects.priorities(p.id),
    qtm.projects.testCaseStatuses(p.id),
    qtm.projects.testCycleStatuses(p.id),
    qtm.projects.testPlanStatuses(p.id),
    qtm.labels.list(p.id),
  ]);
  const slim = (xs: Named[]) => xs.map((x) => ({ id: x.id, name: x.name, archived: x.isArchive ?? false }));
  console.log(JSON.stringify({
    project: p,
    priorities: slim(priorities),
    testCaseStatuses: slim(testCaseStatuses),
    testCycleStatuses: slim(testCycleStatuses),
    testPlanStatuses: slim(testPlanStatuses),
    labelCount: labels.length,
  }, null, INDENT));
}

async function folders(key: string, type: FolderType): Promise<void> {
  const p = await projectByKey(key);
  const list = await listFolders(p.id, type);
  list.sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()));
  console.log(JSON.stringify(list, null, INDENT));
}

async function createFolder(key: string, name: string, parentId: number, type: FolderType): Promise<void> {
  if (/[\\/]/.test(name)) throw new Error("Folder name must not contain / or \\");
  const p = await projectByKey(key);
  const existing = (await listFolders(p.id, type)).find(
    (f) => (parentId === -1 ? f.parentId === null : f.parentId === parentId) && f.name.toLowerCase() === name.toLowerCase(),
  );
  if (existing) {
    console.log(JSON.stringify({ created: false, alreadyExists: true, ...existing }));
    return;
  }
  const resp = await qtm.folders.create(p.id, type, name, parentId);
  console.log(JSON.stringify({ created: true, id: resp.id, name: resp.name ?? name, parentId }));
}

async function plans(key: string): Promise<void> {
  const p = await projectByKey(key);
  const list = await qtm.testPlans.searchAll({ projectId: p.id });
  console.log(JSON.stringify(list.map((x) => ({ id: x.id, key: x.key, summary: x.summary, status: x.status?.name ?? null })), null, INDENT));
}

async function validate(ticket: string): Promise<void> {
  const lint = lintFiles(ticket);
  // loadCsv is the parser the push uses, so a file that lints clean but fails here still can't be pushed.
  let parsed: { sha256: string; file: string; priorities: string[] } | null = null;
  try {
    const { cases, sha256, file } = loadCsv(ticket);
    parsed = { sha256, file: file.slice(REPO_ROOT.length + 1), priorities: [...new Set(cases.map((c) => c.priority))] };
  } catch (err) {
    if (!lint.problems.length) lint.problems.push((err as Error).message);
    lint.ok = false;
  }
  const review = readReview(ticket);
  console.log(JSON.stringify({ ...lint, ...parsed, review: { files: fileState(ticket), state: review?.state ?? null, rounds: review?.rounds.length ?? 0 } }, null, INDENT));
  if (!lint.ok) process.exitCode = 3;
}

/**
 * The agent's draft (scripts/draft.ts format) rendered into both CSVs, linted, and written only when the
 * lint passes, so a failing draft never replaces a file. Then validate runs, as for a hand-written file.
 */
async function writeDraft(ticket: string, draftFile: string, overwrite: boolean, briefFile: string | null): Promise<void> {
  const log = readLog(ticket.toUpperCase());
  if (log && log.state !== "rolled_back") throw new Error(`${ticket} is already pushed (${basename(logPath(ticket.toUpperCase()))}, state ${log.state}); change the cases in QMetry instead`);
  const existing = [...Object.values(caseFiles(ticket)), ...Object.values(lockedFiles(ticket))].filter((f) => existsSync(f));
  if (!overwrite && existing.length) {
    throw new Error(`${existing.map((f) => basename(f)).join(" and ")} already exist; pass --overwrite only when the user agreed to replace them`);
  }
  const { draft, problems } = parseDraft(readFileSync(draftFile, "utf8"));
  const rendered = problems.length ? null : renderDraft(ticket, draft, { cases: CSV_HEADER, rtm: RTM_HEADER });
  const lint = rendered ? lintDraft(ticket, rendered.cases, rendered.rtm) : { ok: false, cases: 0, requirements: 0, steps: 0, problems: [], warnings: [] };
  lint.problems.unshift(...problems, ...(rendered?.problems ?? []));
  lint.ok = lint.problems.length === 0;
  if (rendered) {
    progress(rendered.ids.map((x) => `${x.id} ${x.name}`).join("\n"));
    // Names are "<Module>: <scenario>", so the agent's report can copy the counts instead of tallying them.
    const perModule = new Map<string, number>();
    for (const { name } of rendered.ids) {
      const module = name.split(": ")[0];
      perModule.set(module, (perModule.get(module) ?? 0) + 1);
    }
    progress(`Cases per module: ${[...perModule].map(([m, n]) => `${m} ${n}`).join("; ")}`);
  }
  if (!lint.ok || !rendered) {
    console.log(JSON.stringify({ ...lint, written: false }, null, INDENT));
    process.exitCode = 3;
    return;
  }
  // Written locked: the reviewer unlocks them with review-start, which is what records the review's start.
  const at = now();
  prepareRedraft(ticket, at);
  const locked = lockedFiles(ticket);
  writeFileSync(locked.cases, rendered.cases);
  writeFileSync(locked.rtm, rendered.rtm);
  markDrafted(ticket, at);
  progress(`Wrote ${basename(locked.cases)} and ${basename(locked.rtm)}, locked until the reviewer runs /qa-review ${ticket.toUpperCase()}`);
  // The brief check goes to stderr so validate's JSON stays the only thing on stdout.
  if (briefFile) for (const w of briefCoverage(readFileSync(briefFile, "utf8"), draft)) progress(`Brief check: ${w}`);
  await validate(ticket);
}

// ---------------------------------------------------------------------------
// Review: the times between the draft and the push (scripts/review.ts)

/** The review as people read it: who, when, how long, and what to do next. */
function reviewReport(ticket: string) {
  const log = readReview(ticket);
  const summary = summarizeReview(log);
  const drafting = draftSummary(log);
  const open = log?.state === "in_review" ? log.rounds.at(-1)! : null;
  return {
    ticket: ticket.toUpperCase(),
    files: fileState(ticket),
    state: log?.state ?? null,
    draftedAt: log?.draftedAt ?? null,
    drafts: log?.drafts ?? [],
    draftTime: drafting ? minutesText(draftMinutes(drafting)) : null,
    rounds: log?.rounds ?? [],
    reviewTime: summary ? minutesText(summary.minutes) : null,
    activeMinutes: summary?.activeMinutes ?? null,
    next: !log ? `Nothing drafted to review. Run /test-craft ${ticket.toUpperCase()}.`
      : log.state === "locked" ? `Waiting for review. The reviewer runs /qa-review ${ticket.toUpperCase()} to unlock the CSVs and start the clock.`
      : open ? `In review by ${open.reviewer} since ${open.startedAt}. Run /qa-review ${ticket.toUpperCase()} done when finished.`
      : `Reviewed. Push with /qmetry-push ${ticket.toUpperCase()}; to change the CSVs first, reopen the review with /qa-review ${ticket.toUpperCase()}.`,
  };
}

async function reviewStart(ticket: string, reviewer: string): Promise<void> {
  const pushed = readLog(ticket.toUpperCase());
  if (pushed && pushed.state !== "rolled_back") fail(`${ticket.toUpperCase()} is already pushed (state ${pushed.state}); review changes in QMetry instead`, 3);
  startReview(ticket, reviewer, now());
  progress(`Unlocked ${basename(csvPath(ticket))} and ${basename(rtmPath(ticket))}; the review clock started`);
  console.log(JSON.stringify(reviewReport(ticket), null, INDENT));
}

async function reviewDone(ticket: string, at: string, activeMinutes: number | null, reported: boolean): Promise<void> {
  finishReview(ticket, { at, activeMinutes, reported });
  progress(`Review recorded in ${basename(timelinePath(ticket))}; the CSVs are read-only until the review is reopened`);
  console.log(JSON.stringify(reviewReport(ticket), null, INDENT));
}

async function reviewStatus(ticket: string): Promise<void> {
  console.log(JSON.stringify(reviewReport(ticket), null, INDENT));
}

interface SearchOptions {
  projectKey: string;
  /** Each text is its own search, combined with the other filters; several run in parallel. */
  texts: string[];
  label: string | null;
  issueId: number | null;
  folderId: number | null;
  limit: number;
}

/** Existing QMetry test cases, for the duplicate and regression checks. Read-only. */
async function searchTestCases(opts: SearchOptions): Promise<void> {
  const p = await projectByKey(opts.projectKey);
  const filter: TestCaseFilter = { projectId: p.id };
  if (opts.issueId !== null) filter.requirementIds = [opts.issueId];
  if (opts.folderId !== null) {
    filter.folderId = opts.folderId;
    filter.withChild = true;
  }
  if (opts.label) {
    const hit = byName(await qtm.labels.list(p.id), opts.label);
    if (!hit) {
      console.log(JSON.stringify({ project: p.key, total: 0, returned: 0, testCases: [], note: `No label named "${opts.label}" in ${p.key}` }, null, INDENT));
      return;
    }
    filter.labels = [hit.id];
  }
  const searchOne = async (f: TestCaseFilter) => {
    const out: TestCaseSummary[] = [];
    let total = 0;
    for (let startAt = 0; out.length < opts.limit; startAt += SEARCH_PAGE) {
      const resp = await qtm.testCases.search(f, startAt, Math.min(SEARCH_PAGE, opts.limit - out.length), SEARCH_FIELDS);
      const data = resp.data ?? [];
      total = resp.total ?? data.length;
      out.push(...data);
      if (!data.length || out.length >= total) break;
    }
    return {
      total,
      returned: out.length,
      testCases: out.map((t) => ({
        key: t.key,
        summary: t.summary,
        version: t.version?.versionNo ?? null,
        folder: t.folder?.name ?? null,
        status: t.status?.name ?? null,
        priority: t.priority?.name ?? null,
        labels: (t.labels ?? []).map((l) => l.name),
        archived: t.archived ?? false,
      })),
    };
  };
  // The spec searches key and summary by default and doesn't list other searchInFields values.
  if (opts.texts.length > 1) {
    const searches = await Promise.all(opts.texts.map(async (text) => ({ text, ...(await searchOne({ ...filter, searchText: text })) })));
    console.log(JSON.stringify({ project: p.key, searches }, null, INDENT));
    return;
  }
  if (opts.texts.length) filter.searchText = opts.texts[0];
  console.log(JSON.stringify({ project: p.key, ...(await searchOne(filter)) }, null, INDENT));
}

/** Runs fn over items with at most `limit` in flight. For reads only: writes stay sequential. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const READ_CONCURRENCY = 5;

/**
 * Test cases with their steps, so existing cases can be compared with a draft. Read-only.
 * One key prints the case; several print { testCases, notFound, failed }, fetched in parallel in one
 * process. A key that errors in a batch is listed under failed, so the other keys' results still arrive.
 */
async function getTestCases(keys: string[], versionNo: number | null): Promise<void> {
  const projects = new Map<string, Promise<{ id: number; key: string; name: string }>>();
  const projectOf = (key: string) => {
    // A test case key carries its project: PROJ-TC-3 is in PROJ.
    const pk = key.replace(/-TC-\d+$/, "");
    if (!projects.has(pk)) projects.set(pk, projectByKey(pk));
    return projects.get(pk)!;
  };
  const results = await mapLimit(keys, READ_CONCURRENCY, async (key) => {
    try {
      return { key, tc: await fetchTestCase(await projectOf(key), key, versionNo) };
    } catch (err) {
      if (keys.length === 1) throw err;
      const notFound = err instanceof ApiError && err.status === 404;
      return { key, tc: null, error: notFound ? null : (err as Error).message };
    }
  });
  if (keys.length === 1) {
    console.log(JSON.stringify(results[0].tc, null, INDENT));
    return;
  }
  console.log(JSON.stringify({
    testCases: results.flatMap((r) => (r.tc ? [r.tc] : [])),
    notFound: results.filter((r) => !r.tc && !("error" in r && r.error)).map((r) => r.key),
    failed: results.flatMap((r) => ("error" in r && r.error ? [{ key: r.key, error: r.error }] : [])),
  }, null, INDENT));
}

async function fetchTestCase(p: { id: number; key: string }, key: string, versionNo: number | null) {
  const hit = (await qtm.testCases.search({ projectId: p.id, key }, 0, 1)).data?.find((t) => t.key.toUpperCase() === key.toUpperCase());
  if (!hit) throw new ApiError(`Test case ${key} not found in ${p.key}`, 404);
  const version = versionNo ?? hit.version?.versionNo ?? 1;
  const [tc, steps] = await Promise.all([qtm.testCases.getVersion(hit.id, version), qtm.testCases.steps(hit.id, version)]);
  const name = (v: unknown) => (v && typeof v === "object" && "name" in v ? (v as { name: string }).name : v ?? null);
  return {
    key: tc.key ?? key,
    version,
    summary: tc.summary ?? null,
    description: tc.description ?? null,
    precondition: tc.precondition ?? null,
    status: name(tc.status),
    priority: name(tc.priority),
    folder: name(tc.folder),
    labels: Array.isArray(tc.labels) ? (tc.labels as unknown[]).map(name) : [],
    steps: steps.map((s, i) => ({ n: i + 1, step: s.stepDetails ?? "", testData: s.testData ?? "", expected: s.expectedResult ?? "" })),
  };
}

// ---------------------------------------------------------------------------
// export-testcases (read-only): a ticket's pushed cases, with steps, for API automation

export interface ExportedCase {
  key: string;
  /** The draft's ID (TC-POS-01), from the push log; null when the case was found by label. */
  csvId: string | null;
  version: number;
  summary: string;
  precondition: string | null;
  priority: string | null;
  labels: string[];
  steps: { n: number; step: string; testData: string; expected: string }[];
}

export interface ExportFile {
  ticket: string;
  projectKey: string;
  exportedAt: string;
  source: "push-log" | "issue-link" | "label";
  levels: string[];
  cases: ExportedCase[];
  /** Cases of the ticket left out, with why (another level, archived). */
  skipped: { key: string; summary: string; reason: string }[];
}

export function featureDir(ticket: string): string {
  return join(REPO_ROOT, "api-automation", "features", ticket.toLowerCase());
}

/** The level from a case's `level-<x>` label (the push adds it from the CSV's Level column). */
export function levelOf(labels: string[]): string | null {
  return labels.find((l) => /^level-/i.test(l))?.slice(6).toLowerCase() ?? null;
}

/** What changed in QMetry since the cases were exported: the drift check behind /api-run. */
export function diffExports(old: ExportFile | null, fresh: ExportFile) {
  const before = new Map((old?.cases ?? []).map((c) => [c.key, c]));
  const now = new Map(fresh.cases.map((c) => [c.key, c]));
  const changed: { key: string; version: string; steps: string; summary: string | null }[] = [];
  for (const [key, c] of now) {
    const b = before.get(key);
    if (!b) continue;
    const stepsChanged = JSON.stringify(b.steps) !== JSON.stringify(c.steps);
    if (b.version !== c.version || stepsChanged || b.summary !== c.summary || b.precondition !== c.precondition) {
      changed.push({
        key,
        version: `${b.version} -> ${c.version}`,
        steps: stepsChanged ? `${b.steps.length} -> ${c.steps.length} steps, content changed` : "unchanged",
        summary: b.summary !== c.summary ? `"${b.summary}" -> "${c.summary}"` : null,
      });
    }
  }
  return {
    added: [...now.keys()].filter((k) => !before.has(k)),
    removed: [...before.keys()].filter((k) => !now.has(k)),
    changed,
  };
}

/**
 * The same cases as a compact table, written next to testcases.json: what the API agents read, since
 * the JSON costs several times the tokens. testcases.json stays the source for the drift check.
 */
export function renderCasesMarkdown(file: ExportFile): string {
  const cell = (s: string | null) => (s ?? "").replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|").trim();
  const out = [
    `# ${file.ticket} test cases`,
    "",
    `Exported ${file.exportedAt} from ${file.projectKey} (${file.source}, levels ${file.levels.join(", ")}): ${file.cases.length} cases. Generated from testcases.json; don't edit.`,
  ];
  for (const c of file.cases) {
    out.push("", `## ${c.key} v${c.version}${c.csvId ? ` · ${c.csvId}` : ""} · ${cell(c.summary)}`, "");
    out.push(`Priority ${c.priority ?? "none"} · labels ${c.labels.join(", ") || "none"}`);
    if (c.precondition) out.push(`Precondition: ${cell(c.precondition)}`);
    out.push("", "| # | Step | Test data | Expected |", "|---|---|---|---|");
    for (const s of c.steps) out.push(`| ${s.n} | ${cell(s.step)} | ${cell(s.testData)} | ${cell(s.expected)} |`);
  }
  if (file.skipped.length) out.push("", "## Left out", "", ...file.skipped.map((s) => `- ${s.key} ${cell(s.summary)}: ${s.reason}`));
  return out.join("\n") + "\n";
}

interface ExportOptions { ticket: string; projectKey: string | null; issueId: number | null; levels: string[]; check: boolean }

async function exportTestCases(opts: ExportOptions): Promise<void> {
  const ticket = opts.ticket.toUpperCase();
  const log = readLog(ticket);
  const pushed = log && log.state !== "rolled_back" ? log : null;
  const p = await projectByKey(pushed?.projectKey ?? opts.projectKey ?? CONFIG.qmetry.projectKey);

  // The push log knows exactly which cases belong to the ticket; without one, the cases linked to the
  // Jira issue (--issue-id), and failing that, the cases carrying the ticket's label.
  const csvIdOf = new Map<string, string>();
  let found: TestCaseSummary[] = [];
  const searchAll = async (filter: TestCaseFilter) => {
    for (let startAt = 0; ; startAt += SEARCH_PAGE) {
      const resp = await qtm.testCases.search(filter, startAt, SEARCH_PAGE);
      found.push(...(resp.data ?? []));
      if (!resp.data?.length || found.length >= (resp.total ?? 0)) break;
    }
  };
  let source: ExportFile["source"] = "push-log";
  if (pushed) {
    for (const [csvId, tc] of Object.entries(pushed.testCases)) csvIdOf.set(tc.key.toUpperCase(), csvId);
    for (const key of csvIdOf.keys()) {
      const hit = (await qtm.testCases.search({ projectId: p.id, key }, 0, 1)).data?.find((t) => t.key.toUpperCase() === key);
      if (hit) found.push(hit);
    }
  } else if (opts.issueId !== null) {
    source = "issue-link";
    await searchAll({ projectId: p.id, requirementIds: [opts.issueId] });
  } else {
    source = "label";
    const label = byName(await qtm.labels.list(p.id), ticket);
    if (label) await searchAll({ projectId: p.id, labels: [label.id] });
  }
  if (!found.length) {
    const tried = pushed ? "its push log" : opts.issueId !== null ? `cases linked to Jira issue ${opts.issueId}` : `the "${ticket}" label (pass --issue-id to look for cases linked to the Jira issue instead)`;
    throw new ApiError(`No test cases found for ${ticket} in ${p.key} through ${tried}`, 404);
  }

  const name = (v: unknown) => (v && typeof v === "object" && "name" in v ? (v as { name: string }).name : (v as string | null) ?? null);
  const cases: ExportedCase[] = [];
  const skipped: ExportFile["skipped"] = [];
  for (const hit of found) {
    const labels = (hit.labels ?? []).map((l) => l.name);
    const level = levelOf(labels);
    if (hit.archived) { skipped.push({ key: hit.key, summary: hit.summary, reason: "archived" }); continue; }
    if (level && !opts.levels.includes(level)) { skipped.push({ key: hit.key, summary: hit.summary, reason: `level ${level}` }); continue; }
    const version = hit.version?.versionNo ?? 1;
    const tc = await qtm.testCases.getVersion(hit.id, version);
    const steps = await qtm.testCases.steps(hit.id, version);
    cases.push({
      key: hit.key,
      csvId: csvIdOf.get(hit.key.toUpperCase()) ?? null,
      version,
      summary: String(tc.summary ?? hit.summary),
      precondition: (tc.precondition as string | undefined) ?? null,
      priority: name(tc.priority) ?? hit.priority?.name ?? null,
      labels,
      steps: steps.map((s, i) => ({ n: i + 1, step: s.stepDetails ?? "", testData: s.testData ?? "", expected: s.expectedResult ?? "" })),
    });
  }
  cases.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));

  const fresh: ExportFile = { ticket, projectKey: p.key, exportedAt: new Date().toISOString(), source, levels: opts.levels, cases, skipped };
  const file = join(featureDir(ticket), "testcases.json");
  const rel = file.slice(REPO_ROOT.length + 1);
  const old = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ExportFile) : null;
  const drift = diffExports(old, fresh);
  const drifted = Boolean(drift.added.length || drift.removed.length || drift.changed.length);

  if (opts.check) {
    console.log(JSON.stringify({ ok: Boolean(old) && !drifted, file: rel, exportedAt: old?.exportedAt ?? null, ...drift, note: !old ? "No export yet: run export-testcases first" : drifted ? "QMetry changed since the specs were generated: review the cases and regenerate the affected tests" : "Specs match QMetry" }, null, INDENT));
    if (!old || drifted) process.exitCode = 4;
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(fresh, null, INDENT) + "\n");
  writeFileSync(file.replace(/\.json$/, ".md"), renderCasesMarkdown(fresh));
  console.log(JSON.stringify({
    ok: true, file: rel, readable: rel.replace(/\.json$/, ".md"), project: p.key, source: fresh.source, levels: opts.levels,
    cases: cases.length, steps: cases.reduce((a, c) => a + c.steps.length, 0), skipped,
    ...(old ? { changedSinceLastExport: drift } : {}),
  }, null, INDENT));
}

// ---------------------------------------------------------------------------
// push

interface PushOptions {
  ticket: string;
  projectKey: string | null;
  issueId: number;
  reviewer: string;
  name: string;
  folderPath: string | null;
  folderId: number | null;
  plan: { mode: "existing" | "new" | "none"; value: string | null };
  priorityMap: Record<string, string>;
  caseStatus: string | null;
  labels: boolean;
  aiGenerated: boolean;
  allowExisting: boolean;
  /** Push again after a rollback: the rolled-back log is archived (renamed), never deleted. */
  afterRollback: boolean;
  /** When the reviewer says the review ended, for a review started but never marked done. */
  reviewEnded: string | null;
  /** The reviewer's estimate, for CSVs whose review was never recorded (drafted before the review gate). */
  reviewMinutes: number | null;
  confirm: boolean;
}

function parsePriorityMap(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!raw) return map;
  for (const pair of raw.split(",")) {
    const [from, to] = pair.split("=").map((s) => s.trim());
    if (!from || !to) throw new Error(`--priority-map entry "${pair}" must look like CsvName=QMetryName`);
    map[from] = to;
  }
  return map;
}

const byName = (xs: Named[], name: string) =>
  xs.find((x) => x.name.toLowerCase() === name.toLowerCase() && !x.isArchive) ?? xs.find((x) => x.name.toLowerCase() === name.toLowerCase());

async function push(opts: PushOptions): Promise<void> {
  const ticket = opts.ticket.toUpperCase();
  let existingLog = readLog(ticket);
  // A push after a rollback starts a fresh log; the old one is archived when the push is confirmed.
  let rolledBack: PushLog | null = null;
  if (existingLog?.state === "rolled_back" && opts.afterRollback) {
    rolledBack = existingLog;
    existingLog = null;
  }
  if (!existingLog) opts = { ...opts, name: pushName(ticket, opts.name) };
  // --project wins, then a configured project key, then the ticket's own prefix.
  const projectKey = (existingLog?.projectKey ?? opts.projectKey ?? (CONFIG_UNSET("qmetry.projectKey") ? null : CONFIG.qmetry.projectKey) ?? ticket.replace(/-\d+$/, "")).toUpperCase();
  const { cases, sha256, file } = loadCsv(ticket);

  // ---- Log state: new push, resume, or stop.
  if (existingLog?.state === "complete") {
    fail(`Already pushed: ${logPath(ticket)} is complete. Cases: ${Object.values(existingLog.testCases).map((c) => c.key).join(", ")}`, 3);
  }
  if (existingLog?.state === "rolled_back") {
    fail(`${logPath(ticket)} records a rollback. To push again, add --after-rollback: the old log is archived (renamed), not deleted.`, 3);
  }
  if (existingLog && existingLog.csvSha256 !== sha256) {
    fail(`The CSV changed after this push started (log sha ${existingLog.csvSha256}, now ${sha256}). Decide with the user before resuming.`, 3);
  }
  const resuming = Boolean(existingLog);
  const reviewLog = readReview(ticket);
  // The timeline first; the run reports only for tickets drafted before it recorded drafting runs.
  const since = rolledBack?.startedAt ?? null;
  const draft = resuming ? existingLog!.draft ?? null : draftSummary(reviewLog, since) ?? draftTimes(ticket, since);

  // ---- Pre-push checks (read-only).
  const proj = await projectByKey(projectKey);
  const [priorities, caseStatuses, allLabels, tcFolders, cycleFolders] = await Promise.all([
    qtm.projects.priorities(proj.id),
    qtm.projects.testCaseStatuses(proj.id),
    // A new push always reads the labels: the ticket's label finds cases an earlier push created.
    (resuming ? existingLog!.mapping.labels : true) ? qtm.labels.list(proj.id) : Promise.resolve([] as Named[]),
    listFolders(proj.id, "testcase"),
    listFolders(proj.id, "testcycle"),
  ]);

  const problems: string[] = [];
  let existingCases: { total: number; keys: string[] } | null = null;
  // The review the push records: the times review-start and review-done wrote, or what the reviewer reports.
  let review: ReviewSummary | null = resuming ? existingLog!.review ?? null : null;
  if (!resuming) {
    const why = reviewProblem(ticket, sha256, { reviewEnded: opts.reviewEnded !== null, reviewMinutes: opts.reviewMinutes !== null });
    if (why) problems.push(`Review: ${why}`);
    else {
      try {
        review = reviewLog?.state === "in_review"
          ? summarizeReview(endRound(reviewLog, { at: opts.reviewEnded!, activeMinutes: null, reported: true }))
          : reviewLog?.rounds.length ? summarizeReview(reviewLog) : reportedReview(opts.reviewer, opts.reviewMinutes!);
      } catch (err) {
        problems.push(`Review: ${(err as Error).message}`);
      }
    }

    // The same machine checks the agent and reviewers run, so a CSV that breaks the standard can't reach QMetry.
    problems.push(...lintFiles(ticket).problems.map((p) => `CSV standard: ${p}`));

    // The push log only guards the machine it lives on. QMetry itself is the shared record, so a
    // ticket that already has linked cases is stopped here, whoever pushed them.
    const linked = await qtm.testCases.search({ projectId: proj.id, requirementIds: [opts.issueId] }, 0, 20);
    existingCases = { total: linked.total ?? (linked.data ?? []).length, keys: (linked.data ?? []).map((t) => t.key) };
    if (existingCases.total > 0 && !opts.allowExisting) {
      problems.push(`${ticket} already has ${existingCases.total} test case(s) linked in QMetry (${existingCases.keys.join(", ")}). Another push may have happened elsewhere. Check them, then pass --allow-existing only if adding to them is intended.`);
    }
    // A push that stopped before linking leaves cases no link search finds. Its folder (named for the
    // ticket, created first) and the ticket label on its cases still give it away.
    const folders = ticketFolders(tcFolders, ticket);
    if (folders.length && !opts.allowExisting) {
      problems.push(`QMetry already has a folder for ${ticket}: ${folders.map((f) => `${f.path} (${f.id})`).join("; ")}. An earlier push, possibly from another machine or stopped before linking, may own it. Check it, then pass --allow-existing only if adding to it is intended.`);
    }
    const ticketLabel = allLabels.find((l) => l.name.toUpperCase() === ticket);
    if (ticketLabel) {
      const tagged = await qtm.testCases.search({ projectId: proj.id, labels: [ticketLabel.id] }, 0, 20);
      const total = tagged.total ?? (tagged.data ?? []).length;
      const keys = (tagged.data ?? []).map((t) => t.key).filter((k) => !existingCases!.keys.includes(k));
      if (keys.length && !opts.allowExisting) {
        problems.push(`${total} test case(s) in QMetry carry the label ${ticket} but are not linked to it (${keys.join(", ")}): probably a push that stopped before linking. Check them, then pass --allow-existing only if adding to them is intended.`);
      }
    }
  }
  const priorityMap = resuming ? existingLog!.mapping.priority : opts.priorityMap;
  const priorityIds: Record<string, number> = {};
  for (const csvName of new Set(cases.map((c) => c.priority))) {
    const target = priorityMap[csvName] ?? csvName;
    const found = byName(priorities, target);
    if (found) priorityIds[csvName] = found.id;
    else problems.push(`Priority "${target}" (CSV "${csvName}") not in QMetry. Available: ${priorities.filter((p) => !p.isArchive).map((p) => p.name).join(", ")}. Use --priority-map ${csvName}=<name>.`);
  }

  const caseStatusName = resuming ? existingLog!.mapping.caseStatus : opts.caseStatus;
  let caseStatusId: number | undefined;
  if (caseStatusName) {
    const found = byName(caseStatuses, caseStatusName);
    if (found) caseStatusId = found.id;
    else problems.push(`Test case status "${caseStatusName}" not in QMetry. Available: ${caseStatuses.filter((s) => !s.isArchive).map((s) => s.name).join(", ")}.`);
  }

  let mainFolder: FlatFolder | undefined;
  if (resuming) {
    mainFolder = tcFolders.find((f) => f.id === existingLog!.mainFolder.id);
  } else if (opts.folderId !== null) {
    mainFolder = tcFolders.find((f) => f.id === opts.folderId);
  } else if (opts.folderPath) {
    const want = opts.folderPath.replace(/^\/+|\/+$/g, "").toLowerCase();
    const matches = tcFolders.filter((f) => f.path.toLowerCase() === want || f.name.toLowerCase() === want);
    if (matches.length > 1) problems.push(`Folder "${opts.folderPath}" matches several folders: ${matches.map((m) => `${m.path} (${m.id})`).join("; ")}. Use --folder-id.`);
    mainFolder = matches.length === 1 ? matches[0] : undefined;
  }
  if (!mainFolder && !problems.some((p) => p.startsWith("Folder"))) {
    problems.push(`Main test case folder not found (${opts.folderId ?? opts.folderPath ?? existingLog?.mainFolder.path}). Create it first with create-folder.`);
  }

  const planReq = resuming ? existingLog!.planRequest : opts.plan;
  let existingPlan: { id: string; key: string; summary: string } | undefined;
  if (planReq.mode !== "none") {
    const allPlans = await qtm.testPlans.searchAll({ projectId: proj.id });
    if (planReq.mode === "existing") {
      existingPlan = allPlans.find((p) => p.key.toUpperCase() === (planReq.value ?? "").toUpperCase());
      if (!existingPlan) problems.push(`Test plan ${planReq.value} not found in ${projectKey}.`);
    } else if (!resuming && allPlans.some((p) => p.summary.toLowerCase() === (planReq.value ?? "").toLowerCase())) {
      problems.push(`A test plan named "${planReq.value}" already exists (${allPlans.find((p) => p.summary.toLowerCase() === (planReq.value ?? "").toLowerCase())!.key}). Use --plan <key> instead.`);
    }
  }

  const subfolderName = resuming ? existingLog!.name : opts.name;
  const existingSub = mainFolder
    ? tcFolders.find((f) => f.parentId === mainFolder!.id && f.name.toLowerCase() === subfolderName.toLowerCase())
    : undefined;
  if (existingSub && !(resuming && existingLog!.subfolder?.id === existingSub.id) && !(resuming && existingLog!.pending?.type === "subfolder")) {
    problems.push(`Folder "${mainFolder!.path}/${subfolderName}" already exists and this push did not create it. It may hold cases from an earlier push.`);
  }

  // Test cycles mirror the test case folders: <main folder path>/<subfolder> in the test cycle tree.
  const cycleFolderPath = resuming && existingLog!.cycleFolder ? existingLog!.cycleFolder.path : mainFolder ? `${mainFolder.path}/${subfolderName}` : null;
  const cyclePlan = cycleFolderPath ? folderPathPlan(cycleFolders, cycleFolderPath) : null;
  if (cyclePlan && !cyclePlan.missing.length && !resuming) {
    problems.push(`Test cycle folder "${cycleFolderPath}" already exists and this push did not create it. It may hold the cycle of an earlier push.`);
  }

  const useLabels = resuming ? existingLog!.mapping.labels : opts.labels;
  const labelNames = useLabels ? [...new Set(cases.flatMap(caseLabels))] : [];
  const labelsToCreate = labelNames.filter((n) => !allLabels.some((l) => l.name.toLowerCase() === n.toLowerCase()));

  const stepCount = cases.reduce((n, c) => n + c.steps.length, 0);
  const plan = {
    ticket,
    issueId: resuming ? existingLog!.issueId : opts.issueId,
    project: proj,
    csv: { file, sha256, cases: cases.length, steps: stepCount },
    reviewer: resuming ? existingLog!.reviewer : opts.reviewer,
    mainFolder: mainFolder ? { id: mainFolder.id, path: mainFolder.path } : null,
    subfolder: `${mainFolder?.path ?? "?"}/${subfolderName}`,
    testCycle: subfolderName,
    testCycleFolder: cycleFolderPath,
    testCycleFoldersToCreate: cyclePlan && !(resuming && existingLog!.cycleFolder)
      ? cyclePlan.missing.map((_, i) => [cyclePlan.parentPath, ...cyclePlan.missing.slice(0, i + 1)].filter(Boolean).join("/"))
      : [],
    priorities: Object.fromEntries(Object.entries(priorityIds).map(([k, id]) => [k, `${priorityMap[k] ?? k} (${id})`])),
    caseStatus: caseStatusName ? `${caseStatusName} (${caseStatusId ?? "?"})` : "project default",
    labels: useLabels ? { total: labelNames.length, toCreate: labelsToCreate } : "off",
    testPlan: planReq.mode === "existing" ? `link to ${existingPlan?.key ?? planReq.value}` : planReq.mode === "new" ? `create "${planReq.value}" and link` : "none",
    aiGenerated: resuming ? existingLog!.mapping.aiGenerated ?? false : opts.aiGenerated,
    draft: draft ?? `no drafting runs in ${basename(timelinePath(ticket))} or this machine's run reports, so the weekly metrics will show no creation time for it`,
    review: review
      ? { ...review, time: minutesText(review.minutes), matrixCreationTime: draft ? minutesText(draftMinutes(draft) + review.minutes) : "not known (no draft times)" }
      : "none recorded",
    existingCasesInQmetry: existingCases,
    resuming,
    ...(rolledBack ? { afterRollback: `the rolled-back log is archived as ${archivedLogName(ticket, rolledBack.rollback && typeof rolledBack.rollback === "object" && "at" in rolledBack.rollback ? String((rolledBack.rollback as { at: string }).at) : now())}` } : {}),
    estimatedCalls: 1 + labelsToCreate.length + cases.length + 1 + 2 + (cyclePlan?.missing.length ?? 0) + 2 + (planReq.mode === "none" ? 0 : planReq.mode === "new" ? 2 : 1),
  };

  if (problems.length) {
    console.log(JSON.stringify({ ok: false, problems, plan }, null, INDENT));
    process.exitCode = 3;
    return;
  }
  if (!opts.confirm) {
    console.log(JSON.stringify({ ok: true, dryRun: true, plan }, null, INDENT));
    return;
  }

  // ---- Push.
  // A review never marked done ends at the time the reviewer gave, which also makes the CSVs read-only.
  if (!resuming && reviewLog?.state === "in_review") finishReview(ticket, { at: opts.reviewEnded!, activeMinutes: null, reported: true });
  let previousPushes: string[] | undefined;
  if (rolledBack) {
    const at = rolledBack.rollback && typeof rolledBack.rollback === "object" && "at" in rolledBack.rollback ? String((rolledBack.rollback as { at: string }).at) : now();
    const archived = join(dirname(logPath(ticket)), archivedLogName(ticket, at));
    if (existsSync(archived)) fail(`${archived} already exists; refusing to overwrite an archived push log`, 3);
    renameSync(logPath(ticket), archived);
    previousPushes = [...(rolledBack.previousPushes ?? []), basename(archived)];
    progress(`rolled-back push log archived as ${basename(archived)}`);
  }
  const log: PushLog = existingLog ?? {
    tool: "qmetry",
    ticket,
    issueId: opts.issueId,
    projectKey,
    projectId: proj.id,
    csvFile: file.slice(REPO_ROOT.length + 1),
    csvSha256: sha256,
    reviewer: opts.reviewer,
    pushedBy: userInfo().username,
    name: opts.name,
    startedAt: now(),
    completedAt: null,
    state: "in_progress",
    mainFolder: { id: mainFolder!.id, path: mainFolder!.path },
    subfolder: null,
    mapping: { priority: opts.priorityMap, caseStatus: opts.caseStatus, labels: opts.labels, aiGenerated: opts.aiGenerated },
    labels: {},
    testCases: {},
    requirementLinked: false,
    testCycle: null,
    testPlan: null,
    planRequest: opts.plan,
    planLinked: opts.plan.mode === "none" ? "none" : false,
    pending: null,
    failures: [],
    ...(previousPushes ? { previousPushes } : {}),
    draft,
    review,
  };
  writeLog(log);

  const step = async <T>(name: string, csvId: string | null, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CliError) throw err;
      log.failures.push({ step: name, csvId, error: (err as Error).message, at: now() });
      writeLog(log);
      fail(`${name}${csvId ? ` (${csvId})` : ""} failed: ${(err as Error).message}. Nothing after this was attempted. Re-run the same push command to resume.`);
    }
  };
  const setPending = (type: string, name: string) => {
    log.pending = { type, name };
    writeLog(log);
  };
  const clearPending = () => {
    log.pending = null;
    writeLog(log);
  };

  // 1. Subfolder.
  if (!log.subfolder) {
    const found = existingSub && (log.pending?.type === "subfolder" || resuming) ? existingSub : undefined;
    if (found) {
      // An interrupted create may have made this folder, or another push may own it: adopt it only if empty.
      const inside = await qtm.testCases.search({ projectId: proj.id, folderId: found.id }, 0, 5);
      if ((inside.total ?? (inside.data ?? []).length) > 0) {
        log.failures.push({ step: "adopt subfolder", csvId: null, error: `folder ${found.id} already holds test cases`, at: now() });
        writeLog(log);
        fail(`Folder "${log.mainFolder.path}/${found.name}" already holds test cases this push did not create (${(inside.data ?? []).map((t) => t.key).join(", ")}). Another push of ${ticket} may own it; nothing was created. Check it before going on.`, 3);
      }
      log.subfolder = { id: found.id, name: found.name };
      clearPending();
    } else {
      setPending("subfolder", log.name);
      const created = await step("create subfolder", null, () =>
        qtm.folders.create(proj.id, "testcase", log.name, log.mainFolder.id));
      log.subfolder = { id: created.id, name: log.name };
      clearPending();

      // Two pushes of one ticket started together both pass the checks above. Each now looks for the
      // other's folder; a push that finds one removes its own still-empty folder and stops.
      if (!opts.allowExisting) {
        const rivals = ticketFolders(await listFolders(proj.id, "testcase"), ticket).filter((f) => f.id !== log.subfolder!.id);
        if (rivals.length) {
          const own = log.subfolder;
          await step("remove own empty subfolder", null, () => qtm.folders.delete(proj.id, "testcase", own.id));
          log.subfolder = null;
          log.state = "rolled_back";
          log.rollback = { at: now(), done: [`delete folder ${log.mainFolder.path}/${own.name}`], failed: [], labelsKept: [], reason: `another push of ${ticket} started at the same time: ${rivals.map((f) => f.path).join("; ")}` };
          writeLog(log);
          fail(`Another push of ${ticket} started at the same time (${rivals.map((f) => `${f.path} (${f.id})`).join("; ")}). This push removed its own empty folder and stopped; no test case was created. Check QMetry, then push again with --after-rollback if it is still needed.`, 3);
        }
      }
    }
    progress(`subfolder ${log.mainFolder.path}/${log.name} (${log.subfolder.id})`);
  }

  // 2. Labels.
  const labelIds: Record<string, number> = {};
  if (log.mapping.labels) {
    const current = await qtm.labels.list(proj.id);
    for (const name of labelNames) {
      const hit = current.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (hit) {
        labelIds[name] = hit.id;
        if (!log.labels[name]) log.labels[name] = { id: hit.id, created: log.pending?.type === "label" && log.pending.name === name };
        continue;
      }
      setPending("label", name);
      const created = await step("create label", null, () =>
        qtm.labels.create(proj.id, name));
      labelIds[name] = created.id;
      log.labels[name] = { id: created.id, created: true };
      clearPending();
    }
    if (log.pending?.type === "label") clearPending();
    writeLog(log);
  }

  // 3. Test cases, each created with its steps, folder, priority, status, and labels in one call.
  for (const c of cases) {
    if (log.testCases[c.id]) continue;
    const summary = caseSummary(c);
    if (log.pending?.type === "testcase" && log.pending.name === c.id) {
      const found = (await qtm.testCases.searchAll({ projectId: proj.id, folderId: log.subfolder!.id, summary }))
        .find((t) => t.summary === summary);
      if (found) {
        log.testCases[c.id] = { id: found.id, key: found.key, versionNo: found.version?.versionNo ?? 1, summary };
        clearPending();
        progress(`${c.id} -> ${found.key} (found after interrupted create)`);
        continue;
      }
    }
    setPending("testcase", c.id);
    const body: CreateTestCase = {
      projectId: proj.id,
      folderId: log.subfolder!.id,
      summary,
      description: caseDescription(c, ticket),
      precondition: c.precondition,
      priority: priorityIds[c.priority],
      steps: c.steps.map((s) => ({ stepDetails: s.description, expectedResult: s.expectedResult, ...(s.testData ? { testData: s.testData } : {}) })),
    };
    if (caseStatusId !== undefined) body.status = caseStatusId;
    // QMetry's own provenance flag, so AI-drafted cases can be filtered and reported on in QMetry.
    if (log.mapping.aiGenerated) body.aiGenerated = true;
    if (log.mapping.labels) body.labels = caseLabels(c).map((n) => labelIds[n]).filter((x): x is number => x !== undefined);
    const created = await step("create test case", c.id, () =>
      qtm.testCases.create(body));
    log.testCases[c.id] = { id: created.id, key: created.key, versionNo: created.versionNo ?? 1, summary };
    clearPending();
    progress(`${c.id} -> ${created.key} (${c.steps.length} steps)`);
  }
  const caseRefs = cases.map((c) => ({ id: log.testCases[c.id].id, versionNo: log.testCases[c.id].versionNo }));

  // 4. Link every case to the Jira ticket in one call.
  if (!log.requirementLinked) {
    await step("link test cases to Jira issue", null, () =>
      qtm.requirements.linkTestCases(log.issueId, caseRefs));
    log.requirementLinked = true;
    writeLog(log);
    progress(`linked ${caseRefs.length} test cases to ${ticket}`);
  }

  // 5. Test cycle folder, mirroring the test case folders. Logs from before cycle folders, whose cycle
  // already exists or was being created, keep the cycle where it is.
  if (!log.cycleFolder && !log.testCycle && log.pending?.type !== "testcycle") {
    const path = `${log.mainFolder.path}/${log.name}`;
    const plan = folderPathPlan(await step("read test cycle folders", null, () => listFolders(proj.id, "testcycle")), path);
    let id = plan.parentId;
    if (!plan.missing.length) {
      // The checks refuse a folder this push didn't make, so here an interrupted create made it: adopt it only if it holds no cycle.
      const inside = await step("check test cycle folder", null, () => qtm.testCycles.searchAll({ projectId: proj.id, folderId: id }));
      if (inside.length) {
        log.failures.push({ step: "adopt test cycle folder", csvId: null, error: `folder ${id} already holds test cycles`, at: now() });
        writeLog(log);
        fail(`Test cycle folder "${path}" already holds cycles this push did not create (${inside.map((c) => c.key).join(", ")}). Check it before going on.`, 3);
      }
    }
    for (const name of plan.missing) {
      const parentId = id;
      id = (await step("create test cycle folder", null, () => qtm.folders.create(proj.id, "testcycle", name, parentId))).id;
    }
    log.cycleFolder = { id, path, created: true };
    writeLog(log);
    progress(`test cycle folder ${path} (${id})`);
  }

  // 6. Test cycle, created with all cases linked (one execution each).
  if (!log.testCycle) {
    let cycle: { id: string; key: string } | undefined;
    if (log.pending?.type === "testcycle") {
      cycle = (await qtm.testCycles.searchAll({ projectId: proj.id, summary: log.name }))
        .find((t) => t.summary === log.name);
    }
    if (!cycle) {
      setPending("testcycle", log.name);
      cycle = await step("create test cycle", null, () =>
        qtm.testCycles.create({
          projectId: proj.id,
          summary: log.name,
          description: cycleDescription(ticket, log.reviewer),
          ...(log.cycleFolder ? { folderId: log.cycleFolder.id } : {}),
          testCasesToLink: { testCases: caseRefs },
        }));
    }
    log.testCycle = { id: cycle.id, key: cycle.key, summary: log.name, linkedCases: 0, requirementLinked: false };
    clearPending();
    progress(`test cycle ${cycle.key}`);
  }
  const linked = await step("count cycle test cases", null, () =>
    qtm.testCycles.testCases(log.testCycle!.id));
  if (linked.length < caseRefs.length) {
    const have = new Set(linked.map((x) => x.id));
    const missing = caseRefs.filter((r) => !have.has(r.id));
    await step("link test cases to test cycle", null, () =>
      qtm.testCycles.linkTestCases(log.testCycle!.id, missing));
  }
  log.testCycle.linkedCases = caseRefs.length;
  writeLog(log);

  // 7. Link the cycle to the Jira ticket.
  if (!log.testCycle.requirementLinked) {
    await step("link test cycle to Jira issue", null, () =>
      qtm.testCycles.linkRequirements(log.testCycle!.id, [log.issueId]));
    log.testCycle.requirementLinked = true;
    writeLog(log);
  }

  // 8. The test matrix comment the weekly metrics read. A resume first looks for one an interrupted call added.
  if (!log.matrixComment) {
    const comments = await step("read test cycle comments", null, () => qtm.testCycles.comments(log.testCycle!.id));
    if (!comments.some((c) => parseMatrixComment(c.comment))) {
      await step("add test cycle comment", null, () =>
        qtm.testCycles.addComment(log.testCycle!.id, matrixComment(ticket, log.draft, log.startedAt, caseRefs.length, log.review ?? null)));
    }
    log.matrixComment = true;
    writeLog(log);
  }

  // 9. Test plan.
  if (log.planRequest.mode !== "none" && log.planLinked !== true) {
    if (!log.testPlan) {
      if (log.planRequest.mode === "existing") {
        log.testPlan = { id: existingPlan!.id, key: existingPlan!.key, summary: existingPlan!.summary, created: false };
      } else {
        const summary = log.planRequest.value!;
        let planHit: { id: string; key: string } | undefined;
        if (log.pending?.type === "testplan") {
          planHit = (await qtm.testPlans.searchAll({ projectId: proj.id, summary }))
            .find((t) => t.summary === summary);
        }
        if (!planHit) {
          setPending("testplan", summary);
          planHit = await step("create test plan", null, () =>
            qtm.testPlans.create({ projectId: proj.id, summary }));
        }
        log.testPlan = { id: planHit.id, key: planHit.key, summary, created: true };
        clearPending();
      }
      writeLog(log);
    }
    await step("link test cycle to test plan", null, () =>
      qtm.testPlans.linkTestCycles(log.testPlan!.id, [log.testCycle!.id]));
    log.planLinked = true;
    writeLog(log);
    progress(`test cycle added to plan ${log.testPlan.key}`);
  }

  // 10. Verify, then mark complete.
  const verification = await verifyLog(log);
  log.verification = verification;
  if (verification.ok) {
    log.state = "complete";
    log.completedAt = now();
  }
  writeLog(log);
  console.log(JSON.stringify({ ok: verification.ok, log: logPath(ticket).slice(REPO_ROOT.length + 1), summary: summarize(log), verification }, null, INDENT));
  if (!verification.ok) process.exitCode = 1;
}

function summarize(log: PushLog) {
  return {
    ticket: log.ticket,
    reviewer: log.reviewer,
    folder: `${log.mainFolder.path}/${log.subfolder?.name ?? "?"}`,
    testCases: Object.fromEntries(Object.entries(log.testCases).map(([k, v]) => [k, v.key])),
    testCycle: log.testCycle?.key ?? null,
    testPlan: log.testPlan?.key ?? null,
    planLinked: log.planLinked,
    labelsCreated: Object.entries(log.labels).filter(([, v]) => v.created).map(([k]) => k),
    failures: log.failures,
  };
}

async function verifyLog(log: PushLog) {
  const issues: string[] = [];
  const { cases } = loadCsv(log.ticket);
  const inFolder = await qtm.testCases.searchAll({ projectId: log.projectId, folderId: log.subfolder!.id });
  const logged = new Set(Object.values(log.testCases).map((t) => t.id));
  const found = new Set(inFolder.map((t) => t.id));
  for (const id of logged) if (!found.has(id)) issues.push(`Logged test case ${id} not found in the subfolder`);
  for (const t of inFolder) if (!logged.has(t.id)) issues.push(`Subfolder holds ${t.key}, which this push did not log`);

  // Step counts are reads, so they are fetched in parallel; issues keep the CSV's order.
  const stepIssues = await mapLimit(cases, READ_CONCURRENCY, async (c) => {
    const t = log.testCases[c.id];
    if (!t) return `${c.id} was not created`;
    const steps = await qtm.testCases.steps(t.id, t.versionNo);
    return steps.length !== c.steps.length ? `${c.id} (${t.key}) has ${steps.length} steps in QMetry, CSV has ${c.steps.length}` : null;
  });
  issues.push(...stepIssues.filter((x): x is string => x !== null));

  let cycleCases = 0;
  if (log.testCycle) {
    cycleCases = (await qtm.testCycles.testCases(log.testCycle.id)).length;
    if (cycleCases !== cases.length) issues.push(`Test cycle ${log.testCycle.key} has ${cycleCases} test cases, expected ${cases.length}`);
  } else {
    issues.push("No test cycle logged");
  }
  if (log.testCycle && log.cycleFolder) {
    const inCycleFolder = await qtm.testCycles.searchAll({ projectId: log.projectId, folderId: log.cycleFolder.id });
    if (!inCycleFolder.some((c) => c.id === log.testCycle!.id)) issues.push(`Test cycle ${log.testCycle.key} is not in the folder ${log.cycleFolder.path}`);
  }

  let requirementCases: number | null = null;
  try {
    const linkedToIssue = await qtm.testCases.searchAll({ projectId: log.projectId, requirementIds: [log.issueId], folderId: log.subfolder!.id });
    requirementCases = linkedToIssue.length;
    if (requirementCases !== cases.length) issues.push(`${requirementCases} of ${cases.length} test cases are linked to ${log.ticket}`);
  } catch (err) {
    issues.push(`Could not check links to ${log.ticket}: ${(err as Error).message}`);
  }

  return { ok: issues.length === 0, casesInFolder: inFolder.length, cycleCases, casesLinkedToIssue: requirementCases, issues };
}

async function verify(ticket: string): Promise<void> {
  const log = readLog(ticket.toUpperCase());
  if (!log) throw new Error(`No push log at ${logPath(ticket)}`);
  // verifyLog compares QMetry against the CSV on disk, so an edited CSV would report false problems.
  const { sha256 } = loadCsv(log.ticket);
  const csvChanged = sha256 !== log.csvSha256;
  const result = await verifyLog(log);
  console.log(JSON.stringify({
    summary: summarize(log),
    csv: csvChanged
      ? { changedSincePush: true, note: "The CSV was edited after the push, so differences below may be edits rather than push problems." }
      : { changedSincePush: false },
    verification: result,
  }, null, INDENT));
  if (!result.ok) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// rollback: delete exactly what the push log says this push created.

async function rollback(ticket: string, confirm: boolean): Promise<void> {
  const log = readLog(ticket.toUpperCase());
  if (!log) throw new Error(`No push log at ${logPath(ticket)}`);
  if (log.state === "rolled_back") throw new Error("This push is already rolled back");

  const actions = [
    ...(log.testPlan?.created ? [`delete test plan ${log.testPlan.key}`] : log.testPlan && log.planLinked === true ? [`unlink test cycle from plan ${log.testPlan.key}`] : []),
    ...(log.testCycle ? [`delete test cycle ${log.testCycle.key}`] : []),
    ...(log.cycleFolder?.created ? [`delete test cycle folder ${log.cycleFolder.path}`] : []),
    ...Object.entries(log.testCases).map(([id, t]) => `delete test case ${t.key} (${id})`),
    ...(log.subfolder ? [`delete folder ${log.mainFolder.path}/${log.subfolder.name}`] : []),
  ];
  const keptLabels = Object.entries(log.labels).filter(([, v]) => v.created).map(([k]) => k);
  if (!confirm) {
    console.log(JSON.stringify({ dryRun: true, actions, labelsKept: keptLabels, note: "Labels are left in place; other test cases may use them." }, null, INDENT));
    return;
  }

  const done: string[] = [];
  const failed: string[] = [];
  const attempt = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      done.push(label);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) done.push(`${label} (already gone)`);
      else failed.push(`${label}: ${(err as Error).message}`);
    }
  };

  if (log.testPlan?.created) await attempt(`delete test plan ${log.testPlan.key}`, () => qtm.testPlans.delete(log.testPlan!.id));
  else if (log.testPlan && log.planLinked === true && log.testCycle) {
    await attempt(`unlink test cycle from plan ${log.testPlan.key}`, () =>
      qtm.testPlans.unlinkTestCycles(log.testPlan!.id, [log.testCycle!.id]));
  }
  if (log.testCycle) await attempt(`delete test cycle ${log.testCycle.key}`, () => qtm.testCycles.delete(log.testCycle!.id));
  // Only the ticket's own cycle folder goes; the main folders above it are shared with other tickets.
  if (log.cycleFolder?.created) {
    await attempt(`delete test cycle folder ${log.cycleFolder.path}`, () =>
      qtm.folders.delete(log.projectId, "testcycle", log.cycleFolder!.id));
  }
  for (const [id, t] of Object.entries(log.testCases)) {
    await attempt(`delete test case ${t.key} (${id})`, () => qtm.testCases.delete(t.id));
  }
  if (log.subfolder) {
    await attempt(`delete folder ${log.mainFolder.path}/${log.subfolder.name}`, () =>
      qtm.folders.delete(log.projectId, "testcase", log.subfolder!.id));
  }

  log.rollback = { at: now(), done, failed, labelsKept: keptLabels };
  if (!failed.length) log.state = "rolled_back";
  writeLog(log);
  console.log(JSON.stringify({ ok: failed.length === 0, done, failed, labelsKept: keptLabels }, null, INDENT));
  if (failed.length) process.exitCode = 1;
}

// ---------------------------------------------------------------------------

/** Setup check for a new clone: config, token, API reachability, and the project's own values. */
async function doctor(): Promise<void> {
  const problems: string[] = [];
  const notes: string[] = [...CONFIG_WARNINGS];
  problems.push(...CONFIG_ERRORS);

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) problems.push(`Node ${process.versions.node} is too old; these scripts need 22.18 or newer`);

  const hasToken = Boolean((process.env.QTM_API_TOKEN ?? "").trim());
  if (!hasToken) problems.push("QTM_API_TOKEN is not set (copy .env.example to .env and add your QMetry Open API key)");
  if (!(process.env.QTM_AUTOMATION_API_KEY ?? "").trim()) {
    notes.push("QTM_AUTOMATION_API_KEY is not set; importing automated results falls back to QTM_API_TOKEN");
  }

  const out: Record<string, unknown> = {
    node: process.versions.node,
    config: { file: "qa.config.json", jiraSite: CONFIG.jira.site, jiraProject: CONFIG.jira.projectKey, qmetryProject: CONFIG.qmetry.projectKey, baseUrl: CONFIG.qmetry.baseUrl },
  };

  // API automation: only names are reported, never values.
  if (CONFIG.api) {
    const api = CONFIG.api;
    const unset = (names: string[]) => names.filter((n) => !(process.env[n] ?? "").trim());
    const loginRefs = api.login
      ? apiEnvRefs({ ...api, db: null, layers: { [api.login.layer]: api.layers[api.login.layer] }, users: { default: api.users.default } })
      : [];
    const missingForLogin = unset(loginRefs);
    const missingOther = unset(apiEnvRefs(api)).filter((n) => !missingForLogin.includes(n));
    out.api = { env: process.env.ENV || "dev", layers: Object.keys(api.layers), users: Object.keys(api.users), writeEnvs: api.writeEnvs, db: api.db ? "configured" : "none" };
    if (missingForLogin.length) problems.push(`API tests cannot log in: ${missingForLogin.join(", ")} not set in .env (or .env.<ENV>)`);
    if (missingOther.length) notes.push(`API tests that need ${missingOther.join(", ")} are skipped until they are set in .env`);
  }

  if (hasToken && !problems.length) {
    try {
      const proj = await projectByKey(CONFIG.qmetry.projectKey);
      const [priorities, statuses] = await Promise.all([
        qtm.projects.priorities(proj.id),
        qtm.projects.testCaseStatuses(proj.id),
      ]);
      const names = (xs: Named[]) => xs.filter((x) => !x.isArchive).map((x) => x.name);
      out.project = { id: proj.id, key: proj.key, name: proj.name };
      out.priorities = names(priorities);
      out.testCaseStatuses = names(statuses);
      for (const [csvName, target] of Object.entries(CONFIG.qmetry.priorityMap)) {
        if (!byName(priorities, target)) problems.push(`qa.config.json maps CSV priority "${csvName}" to "${target}", which ${proj.key} does not have. Available: ${names(priorities).join(", ")}`);
      }
      if (CONFIG.qmetry.caseStatus && !byName(statuses, CONFIG.qmetry.caseStatus)) {
        problems.push(`qa.config.json sets the test case status "${CONFIG.qmetry.caseStatus}", which ${proj.key} does not have. Available: ${names(statuses).join(", ")}`);
      }
      if (CONFIG.qmetry.mainFolder) {
        const want = CONFIG.qmetry.mainFolder.replace(/^\/+|\/+$/g, "").toLowerCase();
        const folders = await listFolders(proj.id, "testcase");
        const hits = folders.filter((f) => f.path.toLowerCase() === want || f.name.toLowerCase() === want);
        if (!hits.length) notes.push(`The configured main folder "${CONFIG.qmetry.mainFolder}" does not exist yet; create it with create-folder before the first push`);
        else if (hits.length > 1) notes.push(`The configured main folder "${CONFIG.qmetry.mainFolder}" matches ${hits.length} folders; a push will need --folder-id`);
      }
    } catch (err) {
      problems.push(`Could not reach QMetry: ${(err as Error).message}`);
    }
  }

  out.ok = problems.length === 0;
  out.problems = problems;
  out.notes = notes;
  console.log(JSON.stringify(out, null, INDENT));
  if (problems.length) process.exitCode = 3;
}

// ---------------------------------------------------------------------------
// Weekly metrics (read-only)

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local date as YYYY-MM-DD. */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Monday to Sunday of the week starting `monday` (YYYY-MM-DD), or of the last complete week. */
export function weekRange(monday: string | null, today = new Date()): { monday: string; sunday: string; createdOn: string } {
  let start: Date;
  if (monday) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(monday);
    start = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(NaN);
    if (Number.isNaN(start.getTime()) || ymd(start) !== monday) throw new Error(`--week must be a date like 2026-10-12, not "${monday}"`);
    if (start.getDay() !== 1) throw new Error(`--week must be a Monday; ${monday} is not`);
  } else {
    start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7) - 7);
  }
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  const qm = (d: Date) => `${String(d.getDate()).padStart(2, "0")}/${MONTHS[d.getMonth()]}/${d.getFullYear()}`;
  return { monday: ymd(start), sunday: ymd(end), createdOn: `${qm(start)},${qm(end)}` };
}

export interface MetricsRow extends MatrixTimes {
  ticket: string;
  reviewer: string;
  cycle: string;
  scenarios: number;
  /** Drafting plus review: the test matrix creation time. Null unless both are known. */
  matrixHours: number | null;
  draftingHours: number | null;
  /** Review start to review done, every round added up. */
  reviewHours: number | null;
  /** The reviewer's own estimate of hands-on time, when they gave one. */
  activeReviewHours: number | null;
  /** Draft done to review start: the CSVs waited for a reviewer. */
  waitingForReviewHours: number | null;
  /** Review done to push. */
  waitingForPushHours: number | null;
  /** Draft start to push: elapsed time, waiting included. */
  requestToPushHours: number | null;
}

// Two decimals: drafting and review take minutes, which one decimal of an hour would blur.
const hours = (ms: number) => Math.round((ms / 3_600_000) * 100) / 100;
const hoursBetween = (from: string | null | undefined, to: string | null | undefined) => (from && to ? hours(Date.parse(to) - Date.parse(from)) : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const average = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
const known = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);

export function metricsRow(cycle: string, facts: { ticket: string; reviewer: string } & MatrixTimes, scenarios: number): MetricsRow {
  // Comments from before the push recorded the runs' lengths fall back to first start to last end.
  const drafting = facts.draftMinutes != null ? facts.draftMinutes * 60_000
    : facts.draftStartedAt && facts.draftEndedAt ? Date.parse(facts.draftEndedAt) - Date.parse(facts.draftStartedAt) : null;
  const review = facts.review ? facts.review.minutes * 60_000 : null;
  return {
    ...facts,
    cycle,
    scenarios,
    matrixHours: drafting !== null && review !== null ? hours(drafting + review) : null,
    draftingHours: drafting === null ? null : hours(drafting),
    reviewHours: review === null ? null : hours(review),
    activeReviewHours: facts.review?.activeMinutes != null ? hours(facts.review.activeMinutes * 60_000) : null,
    waitingForReviewHours: hoursBetween(facts.draftEndedAt, facts.review?.startedAt),
    waitingForPushHours: hoursBetween(facts.review?.endedAt, facts.pushedAt),
    requestToPushHours: hoursBetween(facts.draftStartedAt, facts.pushedAt),
  };
}

/** The two weekly numbers over a set of pushed tickets. One ticket is one feature. */
export function summarizeMetrics(rows: MetricsRow[]) {
  const timed = rows.filter((r) => r.matrixHours !== null);
  return {
    matrixHours: {
      name: "Avg. test matrix creation time (hrs)",
      value: average(timed.map((r) => r.matrixHours!)),
      basis: `drafting plus review; ${timed.length} of ${plural(rows.length, "ticket")} pushed had both draft and review times`,
      draftingHours: average(known(timed.map((r) => r.draftingHours))),
      reviewHours: average(known(timed.map((r) => r.reviewHours))),
      activeReviewHours: average(known(timed.map((r) => r.activeReviewHours))),
      waitingForReviewHours: average(known(rows.map((r) => r.waitingForReviewHours))),
      waitingForPushHours: average(known(rows.map((r) => r.waitingForPushHours))),
      requestToPushHours: average(known(rows.map((r) => r.requestToPushHours))),
    },
    scenariosPerFeature: {
      name: "Avg. test scenarios per feature",
      value: average(rows.map((r) => r.scenarios)),
      basis: `${plural(rows.length, "ticket")} pushed`,
    },
  };
}

/** The week's two QA metrics, from every push into the project, whichever machine made it. */
async function metrics(projectKey: string, week: string | null): Promise<void> {
  const range = weekRange(week);
  const p = await projectByKey(projectKey);
  const cycles = await qtm.testCycles.searchAll({ projectId: p.id, description: "Test cases for", createdOn: range.createdOn }, "id,key,summary,description");
  // A ticket pushed twice in one week (after a rollback) counts once, with its latest cycle.
  const byTicket = new Map<string, MetricsRow>();
  const ordered = [...cycles].sort((a, b) => Number(a.key.replace(/^.*-/, "")) - Number(b.key.replace(/^.*-/, "")));
  for (const c of ordered) {
    const facts = parseCycleDescription(c.description);
    if (!facts) continue;
    const [linked, comments] = await Promise.all([qtm.testCycles.testCases(c.id), qtm.testCycles.comments(c.id)]);
    const times = comments.map((x) => parseMatrixComment(x.comment)).find(Boolean) ?? { draftStartedAt: null, draftEndedAt: null, pushedAt: null, review: null };
    byTicket.set(facts.ticket, metricsRow(c.key, { ...facts, ...times }, linked.length));
  }
  const rows = [...byTicket.values()];
  const reviewers = [...new Set(rows.map((r) => r.reviewer))].sort();
  const noDraft = rows.filter((r) => r.draftingHours === null).map((r) => r.ticket);
  const noReview = rows.filter((r) => r.review === null).map((r) => r.ticket);
  const reported = rows.filter((r) => r.review?.source === "reported").map((r) => r.ticket);
  console.log(JSON.stringify({
    project: p.key,
    week: { monday: range.monday, sunday: range.sunday, label: `${range.monday} to ${range.sunday}` },
    metrics: summarizeMetrics(rows),
    byReviewer: reviewers.map((name) => ({ reviewer: name, ...summarizeMetrics(rows.filter((r) => r.reviewer === name)) })),
    tickets: rows,
    notes: [
      ...(noDraft.length ? [`No draft times for ${noDraft.join(", ")}: pushed before the push recorded them, or drafted without the run monitor, so no drafting run was recorded.`] : []),
      ...(noReview.length ? [`No review times for ${noReview.join(", ")}: pushed before the review was recorded, so they are left out of the test matrix creation time.`] : []),
      ...(reported.length ? [`Review times for ${reported.join(", ")} were given by the reviewer at push time, not recorded as the review happened.`] : []),
    ],
  }, null, INDENT));
}

// ---------------------------------------------------------------------------
// attach-evidence: the step screenshots of a published API run, onto its QMetry executions

const EVIDENCE_ATTACHMENT = /^evidence step (\d+)$/;
const CASE_KEY_TAG = /^@?([A-Z][A-Z0-9_]*-TC-\d+)$/;
const CSV_ID_TAG = /^@?(TC-[A-Z0-9]+-\d+)$/;

export interface RunEvidence {
  key: string;
  status: "passed" | "failed" | "skipped";
  /** Playwright tests tagged with this key. More than one makes step numbers ambiguous. */
  tests: number;
  shots: { step: number; png: Buffer }[];
}

interface PwNode {
  title?: string;
  specs?: { title: string; tags?: string[]; tests: { status?: string; results: { status: string; attachments?: { name: string; contentType: string; body?: string; path?: string }[] }[] }[] }[];
  suites?: PwNode[];
}

/**
 * Each QMetry case's final result and step screenshots, read from the Playwright JSON report the
 * fixture attached them to ("evidence step N"), so they belong to exactly the run that was published.
 */
export function evidenceByCase(report: { suites?: PwNode[] }, csvToKey: Map<string, string>): Map<string, RunEvidence> {
  const out = new Map<string, RunEvidence>();
  const walk = (nodes: PwNode[]) => {
    for (const node of nodes) {
      for (const spec of node.specs ?? []) {
        const tags = [...(spec.tags ?? []), ...(spec.title.match(/@[A-Z][A-Z0-9_-]*-\d+/g) ?? [])];
        const keys = new Set<string>();
        for (const t of tags) {
          const key = t.match(CASE_KEY_TAG)?.[1] ?? csvToKey.get(t.match(CSV_ID_TAG)?.[1] ?? "");
          if (key) keys.add(key);
        }
        for (const test of spec.tests ?? []) {
          // The last attempt is the one the import reported; earlier retries are not evidence of it.
          const last = test.results?.[test.results.length - 1];
          const status: RunEvidence["status"] = !last || test.status === "skipped" || last.status === "skipped" ? "skipped" : last.status === "passed" ? "passed" : "failed";
          const shots = (last?.attachments ?? []).flatMap((a) => {
            const n = a.name.match(EVIDENCE_ATTACHMENT);
            if (!n || a.contentType !== "image/png") return [];
            const png = a.body ? Buffer.from(a.body, "base64") : a.path && existsSync(a.path) ? readFileSync(a.path) : null;
            return png ? [{ step: Number(n[1]), png }] : [];
          }).sort((a, b) => a.step - b.step);
          for (const key of keys) {
            const prev = out.get(key);
            out.set(key, prev
              ? { key, status: prev.status === "failed" || status === "failed" ? "failed" : prev.status === "passed" || status === "passed" ? "passed" : "skipped", tests: prev.tests + 1, shots: [...prev.shots, ...shots] }
              : { key, status, tests: 1, shots });
          }
        }
      }
      walk(node.suites ?? []);
    }
  };
  walk(report.suites ?? []);
  return out;
}

/** Whether a QMetry execution result agrees with the run's result. Result names are per project, so by prefix. */
export function resultMatches(qmetryResult: string | undefined, run: RunEvidence["status"]): boolean {
  const name = (qmetryResult ?? "").trim().toLowerCase();
  return run === "passed" ? name.startsWith("pass") : run === "failed" ? name.startsWith("fail") : name.startsWith("not");
}

interface EvidenceUpload {
  reportSha256: string;
  cycle: string;
  key: string;
  testCaseExecutionId: string;
  level: "case" | "step";
  testStepExecutionId?: number;
  file: string;
  uploadedAt: string;
}

interface EvidenceLog {
  ticket: string;
  uploads: EvidenceUpload[];
}

function evidenceLogPath(ticket: string): string {
  return join(REPO_ROOT, "docs", "test-cases", `${ticket.toLowerCase()}-api-evidence.json`);
}

async function attachEvidence(ticket: string, reportPath: string, confirm: boolean): Promise<void> {
  ticket = ticket.toUpperCase();
  const pushLog = readLog(ticket);
  if (!pushLog || pushLog.state === "rolled_back") fail(`No active push log for ${ticket}: the cycle and project come from it`, 3);
  if (!existsSync(reportPath)) fail(`Report not found: ${reportPath}`, 3);

  // Only a published run is attached, and only while it is the newest import in its cycle: the
  // screenshots go on the newest automated execution of each case, which a later import would replace.
  const reportSha256 = createHash("sha256").update(readFileSync(reportPath, "utf8")).digest("hex");
  const publishLogPath = join(REPO_ROOT, "docs", "test-cases", `${ticket.toLowerCase()}-api-publish.json`);
  const imports = existsSync(publishLogPath)
    ? (JSON.parse(readFileSync(publishLogPath, "utf8")) as { imports: { reportSha256: string; cycle: string }[] }).imports
    : [];
  const published = imports.find((i) => i.reportSha256 === reportSha256);
  if (!published) fail(`This run is not in ${basename(publishLogPath)}: publish it with /api-publish first`, 3);
  const newest = imports.filter((i) => i.cycle === published.cycle).at(-1);
  if (newest?.reportSha256 !== reportSha256) fail(`A later run was published to ${published.cycle}, so this run's executions are no longer the newest; its screenshots can't be placed safely`, 3);

  const cycleKey = published.cycle;
  const cycleId = pushLog.testCycle?.key === cycleKey
    ? pushLog.testCycle.id
    : (await qtm.testCycles.searchAll({ projectId: pushLog.projectId, key: cycleKey })).find((c) => c.key === cycleKey)?.id;
  if (!cycleId) fail(`Test cycle ${cycleKey} not found in ${pushLog.projectKey}`, 3);

  const csvToKey = new Map(Object.entries(pushLog.testCases).map(([id, tc]) => [id, tc.key]));
  const evidence = evidenceByCase(JSON.parse(readFileSync(reportPath, "utf8")), csvToKey);
  const linked = new Map((await qtm.testCycles.testCases(cycleId)).filter((c) => c.key).map((c) => [c.key!.toUpperCase(), c]));

  const logFile = evidenceLogPath(ticket);
  const log: EvidenceLog = existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : { ticket, uploads: [] };
  const done = new Set(log.uploads.filter((u) => u.reportSha256 === reportSha256).map((u) => `${u.key}|${u.level}|${u.file}`));

  type Planned = { key: string; testCaseExecutionId: string; level: "case" | "step"; testStepExecutionId?: number; file: string; png: Buffer };
  const planned: Planned[] = [];
  const cases: Record<string, unknown>[] = [];
  const skipped: { key: string; reason: string }[] = [];
  for (const ev of [...evidence.values()].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))) {
    if (!ev.shots.length) continue;
    const link = linked.get(ev.key.toUpperCase());
    if (!link?.testCycleTestCaseMapId) { skipped.push({ key: ev.key, reason: `not linked to ${cycleKey}` }); continue; }
    const automated = (await qtm.testCycles.executions(cycleId, link.testCycleTestCaseMapId))
      .filter((e) => e.isAutomated)
      .sort((a, b) => Number(b.testCaseExecutionId) - Number(a.testCaseExecutionId));
    const execution = automated[0];
    if (!execution) { skipped.push({ key: ev.key, reason: "no automated execution in the cycle" }); continue; }
    if (!resultMatches(execution.executionResult?.name, ev.status)) {
      skipped.push({ key: ev.key, reason: `newest automated execution is "${execution.executionResult?.name ?? "none"}" but the run ${ev.status}` });
      continue;
    }
    const executionId = String(execution.testCaseExecutionId);
    const steps = (await qtm.testCycles.stepExecutions(cycleId, executionId)).sort((a, b) => a.testStepSeqNo - b.testStepSeqNo);
    // Screenshots follow the spec's test.step calls, not QMetry's steps; they match only when the counts do.
    const stepLevel = ev.tests === 1 && ev.shots.length === steps.length;
    const stepReason = stepLevel ? null
      : ev.tests > 1 ? `${ev.tests} tests carry this key`
      : `${ev.shots.length} screenshot(s) for ${steps.length} QMetry step(s)`;
    // QMetry lists a step's attachments on its test case execution too, so a step-level file is not
    // uploaded again at test case level.
    ev.shots.forEach((shot, i) => {
      const file = `${ev.key}-step-${String(shot.step).padStart(2, "0")}.png`;
      planned.push(stepLevel
        ? { key: ev.key, testCaseExecutionId: executionId, level: "step", testStepExecutionId: steps[i].testStepExecutionId, file, png: shot.png }
        : { key: ev.key, testCaseExecutionId: executionId, level: "case", file, png: shot.png });
    });
    cases.push({ key: ev.key, testCaseExecutionId: executionId, result: execution.executionResult?.name ?? null, screenshots: ev.shots.length, qmetrySteps: steps.length, stepLevel, ...(stepReason ? { caseLevelOnly: stepReason } : {}) });
  }
  const todo = planned.filter((p) => !done.has(`${p.key}|${p.level}|${p.file}`));
  const summary = {
    ticket, cycle: cycleKey, reportSha256, cases, skipped,
    uploads: { caseLevel: todo.filter((p) => p.level === "case").length, stepLevel: todo.filter((p) => p.level === "step").length, alreadyUploaded: planned.length - todo.length },
    log: logFile.slice(REPO_ROOT.length + 1),
  };
  if (!confirm) {
    console.log(JSON.stringify({ ok: true, dryRun: true, ...summary }, null, 2));
    return;
  }

  const failures: { key: string; level: string; file: string; error: string }[] = [];
  for (const p of todo) {
    progress(`${p.key} ${p.level} ${p.file}`);
    try {
      const form = p.level === "case"
        ? await qtm.testCycles.caseExecutionUploadForm(cycleId, pushLog.projectId, p.testCaseExecutionId, p.file)
        : await qtm.testCycles.stepExecutionUploadForm(cycleId, pushLog.projectId, p.testStepExecutionId!, p.file);
      await uploadToForm(form, p.file, p.png, "image/png");
    } catch (err) {
      failures.push({ key: p.key, level: p.level, file: p.file, error: (err as Error).message });
      continue;
    }
    // Logged after each upload, so a rerun after a failure uploads only what is missing.
    log.uploads.push({ reportSha256, cycle: cycleKey, key: p.key, testCaseExecutionId: p.testCaseExecutionId, level: p.level, ...(p.testStepExecutionId ? { testStepExecutionId: p.testStepExecutionId } : {}), file: p.file, uploadedAt: now() });
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(logFile + ".tmp", JSON.stringify(log, null, 2) + "\n");
    renameSync(logFile + ".tmp", logFile);
  }
  console.log(JSON.stringify({ ok: !failures.length, ...summary, uploaded: todo.length - failures.length, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}

const USAGE = `Usage:
  node scripts/qmetry-api.ts doctor
  node scripts/qmetry-api.ts check
  node scripts/qmetry-api.ts projects
  node scripts/qmetry-api.ts project [--project <KEY>]
  node scripts/qmetry-api.ts meta [--project <KEY>]
  node scripts/qmetry-api.ts folders [--project <KEY>] [--type testcase|testcycle|testplan]
  node scripts/qmetry-api.ts create-folder [--project <KEY>] --name <name> (--parent-id <id> | --root) [--type testcase|testcycle|testplan]
  node scripts/qmetry-api.ts plans [--project <KEY>]
  node scripts/qmetry-api.ts search-testcases [--project <KEY>] [--text <words> ...] [--label <name>] [--issue-id <numeric Jira id>] [--folder-id <id>] [--limit 50]
  node scripts/qmetry-api.ts testcase --key <PROJ-TC-3>[,<PROJ-TC-4>,...] [--version <n>]
  node scripts/qmetry-api.ts export-testcases --ticket <KEY-123> [--issue-id <numeric Jira id>] [--levels api,integration] [--check] [--project <KEY>]
  node scripts/qmetry-api.ts validate --ticket <KEY-123>
  node scripts/qmetry-api.ts write-draft --ticket <KEY-123> --draft <draft file> [--brief <brief file>] [--overwrite]
  node scripts/qmetry-api.ts review-start --ticket <KEY-123> --reviewer <name>
  node scripts/qmetry-api.ts review-done --ticket <KEY-123> [--active-minutes <n>] [--at <time the review ended, default now>]
  node scripts/qmetry-api.ts review-status --ticket <KEY-123>
  node scripts/qmetry-api.ts push --ticket <KEY-123> --issue-id <numeric Jira id> --reviewer <name> --name <folder and cycle name>
       (--folder <path> | --folder-id <id>) (--plan <plan key> | --new-plan <summary> | --no-plan)
       [--project <KEY>] [--priority-map CsvName=QMetryName,...] [--case-status <name>] [--no-labels] [--allow-existing] [--after-rollback]
       [--review-ended <time> | --review-minutes <n>] [--confirm]
  node scripts/qmetry-api.ts verify --ticket <KEY-123>
  node scripts/qmetry-api.ts rollback --ticket <KEY-123> [--confirm]
  node scripts/qmetry-api.ts metrics [--project <KEY>] [--week <Monday as YYYY-MM-DD, default last week>]
  node scripts/qmetry-api.ts attach-evidence --ticket <KEY-123> [--report api-automation/reports/results.json] [--confirm]

Defaults for --project, --folder, --priority-map, --case-status and labels come from qa.config.json.`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  // A config that can't be trusted would silently fall back to defaults, so only doctor runs on one.
  // With no config file yet, the setup lookups still run; everything else waits for a usable config.
  // The review commands only touch local files, so a reviewer is never blocked by the QMetry settings.
  if (CONFIG_ERRORS.length && command !== "doctor" && !command?.startsWith("review-") && !(!CONFIG_EXISTS && SETUP_COMMANDS.includes(command))) {
    console.error(JSON.stringify({ error: "qa.config.json is not usable, so settings cannot be trusted", problems: CONFIG_ERRORS, fix: "Correct the file, or run: node scripts/qmetry-api.ts doctor" }));
    process.exit(2);
  }
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        project: { type: "string" },
        type: { type: "string", default: "testcase" },
        name: { type: "string" },
        "parent-id": { type: "string" },
        root: { type: "boolean", default: false },
        ticket: { type: "string" },
        "issue-id": { type: "string" },
        reviewer: { type: "string" },
        folder: { type: "string" },
        "folder-id": { type: "string" },
        plan: { type: "string" },
        "new-plan": { type: "string" },
        "no-plan": { type: "boolean", default: false },
        "priority-map": { type: "string" },
        "case-status": { type: "string" },
        "no-labels": { type: "boolean", default: false },
        "allow-existing": { type: "boolean", default: false },
        "after-rollback": { type: "boolean", default: false },
        text: { type: "string", multiple: true },
        draft: { type: "string" },
        brief: { type: "string" },
        overwrite: { type: "boolean", default: false },
        label: { type: "string" },
        key: { type: "string" },
        version: { type: "string" },
        limit: { type: "string", default: "50" },
        confirm: { type: "boolean", default: false },
        levels: { type: "string", default: "api" },
        check: { type: "boolean", default: false },
        week: { type: "string" },
        report: { type: "string" },
        "active-minutes": { type: "string" },
        at: { type: "string" },
        "review-ended": { type: "string" },
        "review-minutes": { type: "string" },
      },
    }));
  } catch (err) {
    fail(`${(err as Error).message}\n${USAGE}`);
  }
  const need = (name: string): string => {
    const value = values[name];
    if (typeof value !== "string" || !value.trim()) fail(`--${name} is required\n${USAGE}`);
    return value.trim();
  };
  const intArg = (name: string): number => {
    const n = Number(need(name));
    if (!Number.isInteger(n)) fail(`--${name} must be a whole number`);
    return n;
  };
  // A time the reviewer gives: "now", ISO 8601, or "2026-10-27 17:30" in this machine's time zone.
  const when = (name: string): string => {
    const raw = need(name);
    if (raw.toLowerCase() === "now") return now();
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) fail(`--${name} must be a date and time like "2026-10-27 17:30" or "now", not "${raw}"`);
    return isoSeconds(ms);
  };
  const type = String(values.type) as FolderType;
  if (!FOLDER_TYPES.includes(type)) fail(`--type must be one of ${FOLDER_TYPES.join(", ")}`);

  // Read-only commands take the project from --project or the config; push resolves it separately.
  const projectKey = (): string => {
    const flag = values.project;
    if (typeof flag === "string" && flag.trim()) return flag.trim().toUpperCase();
    // Before qa.config.json exists there is no project to default to, so --project is required.
    if (CONFIG_EXISTS && !CONFIG_UNSET("qmetry.projectKey")) return CONFIG.qmetry.projectKey;
    return need("project");
  };

  switch (command) {
    case "doctor":
      return run(doctor);
    case "check":
      return run(check);
    case "projects":
      return run(projects);
    case "project":
      return run(() => project(projectKey()));
    case "meta":
      return run(() => meta(projectKey()));
    case "folders":
      return run(() => folders(projectKey(), type));
    case "create-folder": {
      if (!values.root && typeof values["parent-id"] !== "string") fail(`create-folder needs --parent-id or --root\n${USAGE}`);
      const parentId = values.root ? -1 : intArg("parent-id");
      return run(() => createFolder(projectKey(), need("name"), parentId, type));
    }
    case "plans":
      return run(() => plans(projectKey()));
    case "search-testcases": {
      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail("--limit must be a whole number from 1 to 500");
      return run(() => searchTestCases({
        projectKey: projectKey(),
        texts: ((values.text as string[] | undefined) ?? []).map((t) => t.trim()).filter(Boolean),
        label: typeof values.label === "string" && values.label.trim() ? values.label.trim() : null,
        issueId: typeof values["issue-id"] === "string" ? intArg("issue-id") : null,
        folderId: typeof values["folder-id"] === "string" ? intArg("folder-id") : null,
        limit,
      }));
    }
    case "testcase": {
      const keys = [...new Set(need("key").toUpperCase().split(",").map((k) => k.trim()).filter(Boolean))];
      const bad = keys.filter((k) => !/^[A-Z][A-Z0-9_]*-TC-\d+$/.test(k));
      if (!keys.length || bad.length) fail(`--key must be QMetry test case keys like PROJ-TC-3 or PROJ-TC-3,PROJ-TC-7${bad.length ? ` (bad: ${bad.join(", ")})` : ""}`);
      // One version number can't be right for several cases, and a wrong one would read as "not found".
      if (keys.length > 1 && typeof values.version === "string") fail("--version works with a single --key only");
      return run(() => getTestCases(keys, typeof values.version === "string" ? intArg("version") : null));
    }
    case "export-testcases":
      return run(() => exportTestCases({
        ticket: need("ticket"),
        projectKey: typeof values.project === "string" && values.project.trim() ? values.project.trim().toUpperCase() : null,
        issueId: typeof values["issue-id"] === "string" ? intArg("issue-id") : null,
        levels: String(values.levels).split(",").map((l) => l.trim().toLowerCase()).filter(Boolean),
        check: Boolean(values.check),
      }));
    case "validate":
      return run(() => validate(need("ticket")));
    case "write-draft":
      return run(() => writeDraft(need("ticket"), need("draft"), Boolean(values.overwrite), typeof values.brief === "string" ? values.brief : null));
    case "push": {
      const ticket = need("ticket");
      // Only an unfinished push resumes from its log; a rolled-back one (with --after-rollback) starts afresh.
      const resuming = readLog(ticket.toUpperCase())?.state === "in_progress";
      const planFlags = [values.plan, values["new-plan"], values["no-plan"] ? "x" : undefined].filter(Boolean).length;
      if (!resuming && planFlags !== 1) fail(`push needs exactly one of --plan, --new-plan, --no-plan\n${USAGE}`);
      // The folder can come from qa.config.json instead of a flag.
      const folderPath = typeof values.folder === "string" ? values.folder : CONFIG.qmetry.mainFolder;
      if (!resuming && !folderPath && !values["folder-id"]) {
        fail(`push needs --folder or --folder-id, or "qmetry.mainFolder" in qa.config.json\n${USAGE}`);
      }
      return run(() => push({
        ticket,
        projectKey: typeof values.project === "string" && values.project.trim() ? values.project.trim() : null,
        issueId: resuming ? 0 : intArg("issue-id"),
        reviewer: resuming ? "" : need("reviewer"),
        name: resuming ? "" : folderName(need("name")),
        folderPath: typeof values["folder-id"] === "string" ? null : folderPath,
        folderId: typeof values["folder-id"] === "string" ? intArg("folder-id") : null,
        plan: values["no-plan"] ? { mode: "none", value: null }
          : typeof values["new-plan"] === "string" ? { mode: "new", value: values["new-plan"] }
          : { mode: "existing", value: typeof values.plan === "string" ? values.plan : null },
        // Config supplies the defaults; --priority-map entries override them one by one.
        priorityMap: { ...CONFIG.qmetry.priorityMap, ...parsePriorityMap(values["priority-map"] as string | undefined) },
        caseStatus: typeof values["case-status"] === "string" ? values["case-status"] : CONFIG.qmetry.caseStatus,
        labels: values["no-labels"] ? false : CONFIG.qmetry.labels,
        aiGenerated: CONFIG.qmetry.markAiGenerated,
        allowExisting: Boolean(values["allow-existing"]),
        afterRollback: Boolean(values["after-rollback"]),
        reviewEnded: typeof values["review-ended"] === "string" ? when("review-ended") : null,
        reviewMinutes: typeof values["review-minutes"] === "string" ? intArg("review-minutes") : null,
        confirm: Boolean(values.confirm),
      }));
    }
    case "review-start":
      return run(() => reviewStart(need("ticket"), need("reviewer")));
    case "review-done":
      return run(() => reviewDone(need("ticket"), typeof values.at === "string" ? when("at") : now(), typeof values["active-minutes"] === "string" ? intArg("active-minutes") : null, typeof values.at === "string"));
    case "review-status":
      return run(() => reviewStatus(need("ticket")));
    case "verify":
      return run(() => verify(need("ticket")));
    case "rollback":
      return run(() => rollback(need("ticket"), Boolean(values.confirm)));
    case "metrics":
      return run(() => metrics(projectKey(), typeof values.week === "string" ? values.week.trim() : null));
    case "attach-evidence":
      return run(() => attachEvidence(
        need("ticket"),
        typeof values.report === "string" ? values.report : join(REPO_ROOT, "api-automation", "reports", "results.json"),
        Boolean(values.confirm),
      ));
    default:
      console.log(USAGE);
      process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    await main();
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    console.error(JSON.stringify({ error: err.message }));
    process.exitCode = err.code;
  }
}
