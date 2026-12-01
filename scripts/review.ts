/**
 * The review gate between drafting and pushing, and the ticket's timeline: one file per ticket,
 * `<ticket>-timeline.json`, with every drafting run and every review round.
 *
 *   write-draft    writes the two CSVs locked (`<ticket>-test-cases.csv.locked`, `<ticket>-rtm.csv.locked`)
 *   run-monitor    when the test-craft run that wrote them ends, records its start and end, and its ticket brief's
 *   review-start   unlocks them and records who started reviewing, and when
 *   review-done    records when the review ended and makes the CSVs read-only
 *   push           copies the times into its log and the test cycle comment the weekly metrics read
 *
 * A file can't report when someone opens it, so the lock is what makes the start time exist: the CSVs
 * can't be read under their normal names until `review-start` has run. The timeline travels with the
 * CSVs to whichever machine pushes, and is never hand-edited, like the push log.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CASES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "test-cases");
const LOCKED = ".locked";

export interface ReviewRound {
  reviewer: string;
  startedAt: string;
  endedAt: string | null;
  /** How the round ended: marked done, cut short by a re-draft, or an end time the reviewer gave at push time. */
  endedBy: "done" | "redraft" | "reported" | null;
  /** The reviewer's own estimate of hands-on minutes, without breaks. */
  activeMinutes: number | null;
}

/** One test-craft run that wrote the ticket's CSVs. */
export interface DraftRun {
  /** The test-craft agent's start. */
  startedAt: string;
  endedAt: string;
  /**
   * The ticket brief that read the ticket for this run, when there was one. Reading the ticket is drafting;
   * the time between the brief's end and the test-craft start is the user answering questions, and isn't.
   * Absent from runs recorded before it was kept.
   */
  brief?: { startedAt: string; endedAt: string };
  /** The run report folder under docs/run-reports/ with the step-by-step timings. */
  report: string;
}

/** When a ticket was drafted, as the push records it: the earliest start and the latest end of its drafting runs. */
export interface DraftTimes {
  startedAt: string;
  endedAt: string;
  runs: number;
  /** Each drafting run's own length, added up: the time between a draft and a re-draft doesn't count. Absent from older push logs. */
  minutes?: number;
}

/** The ticket's timeline: its drafting runs, the review gate's state and its review rounds. */
export interface ReviewLog {
  ticket: string;
  state: "locked" | "in_review" | "done";
  /** When the current CSVs were drafted (locked). */
  draftedAt: string;
  /** Absent from timelines written before drafting runs were recorded here. */
  drafts?: DraftRun[];
  rounds: ReviewRound[];
  /** SHA-256 of the test case CSV when the review was marked done; the push refuses a file changed since. */
  casesSha256: string | null;
}

/** What the push records: every round of review of the ticket, added up. */
export interface ReviewSummary {
  reviewers: string;
  rounds: number;
  startedAt: string | null;
  endedAt: string | null;
  minutes: number;
  activeMinutes: number | null;
  /** "reported" when the reviewer typed any of the times instead of the tool recording them. */
  source: "measured" | "reported";
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function caseFiles(ticket: string, dir = CASES_DIR): { cases: string; rtm: string } {
  const t = ticket.toLowerCase();
  return { cases: join(dir, `${t}-test-cases.csv`), rtm: join(dir, `${t}-rtm.csv`) };
}

export function lockedFiles(ticket: string, dir = CASES_DIR): { cases: string; rtm: string } {
  const f = caseFiles(ticket, dir);
  return { cases: f.cases + LOCKED, rtm: f.rtm + LOCKED };
}

/** Whether the ticket's CSVs are waiting for review (locked), open for review or reviewed (unlocked), or not drafted. */
export function fileState(ticket: string, dir = CASES_DIR): "locked" | "unlocked" | "missing" {
  if (existsSync(lockedFiles(ticket, dir).cases)) return "locked";
  return existsSync(caseFiles(ticket, dir).cases) ? "unlocked" : "missing";
}

/** The CSVs to read, locked or not: validate and lint read both states. */
export function currentFiles(ticket: string, dir = CASES_DIR): { cases: string; rtm: string } {
  return fileState(ticket, dir) === "locked" ? lockedFiles(ticket, dir) : caseFiles(ticket, dir);
}

export function timelinePath(ticket: string, dir = CASES_DIR): string {
  return join(dir, `${ticket.toLowerCase()}-timeline.json`);
}

export function readReview(ticket: string, dir = CASES_DIR): ReviewLog | null {
  const p = timelinePath(ticket, dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as ReviewLog) : null;
}

function writeReview(log: ReviewLog, dir: string): void {
  const p = timelinePath(log.ticket, dir);
  writeFileSync(p + ".tmp", JSON.stringify(log, null, 2) + "\n");
  renameSync(p + ".tmp", p);
}

/** Read-only after review-done, so an edit needs the review reopened. Windows maps this to the read-only attribute. */
function setWritable(files: string[], writable: boolean): void {
  for (const f of files) if (existsSync(f)) chmodSync(f, writable ? 0o644 : 0o444);
}

/**
 * Before write-draft replaces a ticket's CSVs: removes the old files, locked or not, and ends an open
 * review round, since the reviewer asked for a new draft.
 */
export function prepareRedraft(ticket: string, at: string, dir = CASES_DIR): void {
  const all = [...Object.values(caseFiles(ticket, dir)), ...Object.values(lockedFiles(ticket, dir))];
  setWritable(all, true);
  for (const f of all) if (existsSync(f)) unlinkSync(f);
  const log = readReview(ticket, dir);
  const open = log?.rounds.at(-1);
  if (log && open && !open.endedAt) {
    open.endedAt = at;
    open.endedBy = "redraft";
    writeReview(log, dir);
  }
}

/** After write-draft wrote the locked CSVs: the ticket waits for review. Earlier rounds are kept, so their time still counts. */
export function markDrafted(ticket: string, at: string, dir = CASES_DIR): ReviewLog {
  const log: ReviewLog = readReview(ticket, dir) ?? { ticket: ticket.toUpperCase(), state: "locked", draftedAt: at, drafts: [], rounds: [], casesSha256: null };
  log.state = "locked";
  log.draftedAt = at;
  log.casesSha256 = null;
  writeReview(log, dir);
  return log;
}

/** Whether a run report's tool call wrote the ticket's CSVs: a `write-draft` that passed, or (older runs) a Write of the CSV. */
export function wroteCsv(t: { name: string; summary: string; command?: string; isError?: boolean; resultExcerpt?: string }, ticket: string): boolean {
  if (t.isError) return false;
  if (t.name === "Write") return t.summary.replaceAll("\\", "/").endsWith(`docs/test-cases/${ticket.toLowerCase()}-test-cases.csv`);
  const cmd = t.name === "Bash" ? t.command ?? t.summary : "";
  return /\bwrite-draft\b/.test(cmd) && new RegExp(`--ticket[= ]+["']?${ticket}\\b`, "i").test(cmd) && !/"written":\s*false/.test(t.resultExcerpt ?? "");
}

/**
 * Adds a test-craft run that wrote the ticket's CSVs to its timeline. run-monitor calls it when the run
 * ends; a report rebuilt by hand is recorded once, by its folder name.
 */
export function recordDraft(ticket: string, run: DraftRun, dir = CASES_DIR): ReviewLog {
  const log: ReviewLog = readReview(ticket, dir) ?? { ticket: ticket.toUpperCase(), state: "locked", draftedAt: run.endedAt, drafts: [], rounds: [], casesSha256: null };
  log.drafts = (log.drafts ?? []).filter((d) => d.report !== run.report);
  log.drafts.push(run);
  log.drafts.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  writeReview(log, dir);
  return log;
}

/** One drafting run's length: its ticket brief's plus the test-craft agent's, without the questions between them. */
export function draftRunMs(d: DraftRun): number {
  const own = Date.parse(d.endedAt) - Date.parse(d.startedAt);
  return d.brief ? own + Math.max(0, Date.parse(d.brief.endedAt) - Date.parse(d.brief.startedAt)) : own;
}

/**
 * The drafting runs added up, like review rounds: their lengths, not the time between them. A run starts when
 * its ticket brief started reading the ticket. Runs that started before `since` (the start of a rolled-back
 * push) belong to that push.
 */
export function draftSummary(log: ReviewLog | null, since: string | null = null): DraftTimes | null {
  const after = since ? Date.parse(since) : 0;
  const runs = (log?.drafts ?? []).filter((d) => Date.parse(d.startedAt) >= after);
  if (!runs.length) return null;
  return {
    startedAt: iso(Math.min(...runs.map((d) => Date.parse(d.brief?.startedAt ?? d.startedAt)))),
    endedAt: iso(Math.max(...runs.map((d) => Date.parse(d.endedAt)))),
    runs: runs.length,
    minutes: Math.round(runs.reduce((n, d) => n + draftRunMs(d), 0) / 60_000),
  };
}

/** Starts a review round: unlocks drafted CSVs, or reopens reviewed ones for changes. */
export function startReview(ticket: string, reviewer: string, at: string, dir = CASES_DIR): ReviewLog {
  if (!reviewer.trim()) throw new Error("--reviewer is required: the review time is recorded under that name");
  const state = fileState(ticket, dir);
  if (state === "missing") throw new Error(`No drafted CSVs for ${ticket}. Run /test-craft ${ticket} first.`);
  // CSVs drafted before the review gate have no log yet; their review starts being timed now.
  const log = readReview(ticket, dir) ?? { ticket: ticket.toUpperCase(), state: "locked", draftedAt: iso(statSync(caseFiles(ticket, dir).cases).mtimeMs), drafts: [], rounds: [], casesSha256: null };
  if (log.state === "in_review") {
    const open = log.rounds.at(-1)!;
    throw new Error(`${ticket} is already in review by ${open.reviewer} since ${open.startedAt}. Run review-done when it is finished.`);
  }
  if (state === "locked") {
    for (const [locked, open] of [[lockedFiles(ticket, dir).cases, caseFiles(ticket, dir).cases], [lockedFiles(ticket, dir).rtm, caseFiles(ticket, dir).rtm]]) {
      if (existsSync(locked)) renameSync(locked, open);
    }
  }
  setWritable(Object.values(caseFiles(ticket, dir)), true);
  log.rounds.push({ reviewer: reviewer.trim(), startedAt: at, endedAt: null, endedBy: null, activeMinutes: null });
  log.state = "in_review";
  log.casesSha256 = null;
  writeReview(log, dir);
  return log;
}

/**
 * The log with its open review round ended at `at`, checked but not written, so the push's dry run can
 * show the result. `reported` marks an end time the reviewer gave later rather than one recorded on the spot.
 */
export function endRound(log: ReviewLog | null, opts: { at: string; activeMinutes: number | null; reported?: boolean; now?: string }): ReviewLog {
  if (!log || log.state !== "in_review") throw new Error(`No review is in progress${log ? ` (state ${log.state})` : ""}. Start one with review-start.`);
  const ended: ReviewLog = structuredClone(log);
  const open = ended.rounds.at(-1)!;
  const end = Date.parse(opts.at);
  if (Number.isNaN(end)) throw new Error(`"${opts.at}" is not a date and time`);
  if (end < Date.parse(open.startedAt)) throw new Error(`The review end (${iso(end)}) is before its start (${open.startedAt})`);
  if (end > Date.parse(opts.now ?? new Date().toISOString()) + 60_000) throw new Error(`The review end (${iso(end)}) is in the future`);
  if (opts.activeMinutes !== null && (!Number.isInteger(opts.activeMinutes) || opts.activeMinutes < 0)) throw new Error("Active minutes must be a whole number of 0 or more");
  const spanMinutes = (end - Date.parse(open.startedAt)) / 60_000;
  if (opts.activeMinutes !== null && opts.activeMinutes > Math.ceil(spanMinutes)) {
    throw new Error(`${opts.activeMinutes} active minutes is more than the ${Math.round(spanMinutes)} minutes between the review's start and end`);
  }
  open.endedAt = iso(end);
  open.endedBy = opts.reported ? "reported" : "done";
  open.activeMinutes = opts.activeMinutes;
  ended.state = "done";
  return ended;
}

/** Ends the open review round (see endRound), records the CSV's checksum and makes both CSVs read-only. */
export function finishReview(ticket: string, opts: { at: string; activeMinutes: number | null; reported?: boolean; now?: string }, dir = CASES_DIR): ReviewLog {
  const log = endRound(readReview(ticket, dir), opts);
  const files = caseFiles(ticket, dir);
  log.casesSha256 = sha256(files.cases);
  setWritable(Object.values(files), false);
  writeReview(log, dir);
  return log;
}

/** Every finished round added up; null when no round has finished. The gaps between rounds don't count. */
export function summarizeReview(log: ReviewLog | null): ReviewSummary | null {
  const done = (log?.rounds ?? []).filter((r) => r.endedAt);
  if (!done.length) return null;
  const ms = done.reduce((n, r) => n + Date.parse(r.endedAt!) - Date.parse(r.startedAt), 0);
  const active = done.filter((r) => r.activeMinutes !== null);
  return {
    reviewers: [...new Set(done.map((r) => r.reviewer))].join(" and "),
    rounds: done.length,
    startedAt: done[0].startedAt,
    endedAt: done.at(-1)!.endedAt,
    minutes: Math.round(ms / 60_000),
    activeMinutes: active.length ? active.reduce((n, r) => n + r.activeMinutes!, 0) : null,
    source: done.some((r) => r.endedBy === "reported") ? "reported" : "measured",
  };
}

/** A review the push can't measure (CSVs from before the review gate): the reviewer's estimate only. */
export function reportedReview(reviewer: string, minutes: number): ReviewSummary {
  if (!Number.isInteger(minutes) || minutes < 1) throw new Error("--review-minutes must be a whole number of 1 or more");
  return { reviewers: reviewer, rounds: 1, startedAt: null, endedAt: null, minutes, activeMinutes: null, source: "reported" };
}

/**
 * Why the push can't use the review as it stands, or null when it can. `reviewEnded` is an end time the
 * reviewer gave because they forgot review-done; `reviewMinutes` stands in for a review never recorded.
 */
export function reviewProblem(ticket: string, csvSha256: string, given: { reviewEnded: boolean; reviewMinutes: boolean }, dir = CASES_DIR): string | null {
  const state = fileState(ticket, dir);
  const log = readReview(ticket, dir);
  if (state === "locked") return `${ticket}'s CSVs are locked: nobody has started reviewing them. The reviewer runs /qa-review ${ticket} (review-start) first.`;
  if (!log || !log.rounds.length) {
    return given.reviewMinutes ? null : `No review is recorded for ${ticket} (${basename(timelinePath(ticket, dir))} has no rounds). Ask the reviewer roughly how many minutes the review took and pass --review-minutes.`;
  }
  if (log.state === "in_review") {
    const open = log.rounds.at(-1)!;
    return given.reviewEnded ? null : `${open.reviewer} started reviewing ${ticket} at ${open.startedAt} but never marked it done. Ask when they finished and pass --review-ended.`;
  }
  if (log.state === "done" && log.casesSha256 !== csvSha256) {
    return `${basename(caseFiles(ticket, dir).cases)} changed after the review was marked done. The reviewer reopens it with /qa-review ${ticket} (review-start), checks the change, and marks it done again.`;
  }
  return null;
}

/** "27m" or "1h 05m": a duration in whole minutes, for people. */
export function minutesText(minutes: number): string {
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
