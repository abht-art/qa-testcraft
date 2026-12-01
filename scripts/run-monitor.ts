/**
 * Run monitor for subagents (test-craft by default): times every step, samples CPU and RAM, and
 * writes a Markdown run report. No dependencies. Started and stopped by hooks in
 * .claude/settings.json, so the agent itself does nothing but drop step markers.
 * A ticket-brief run gets no report of its own: it is kept under docs/run-reports/.briefs/ and
 * folded into the ticket's next test-craft report, so the report covers reading the ticket too.
 *
 *   node scripts/run-monitor.ts hook <agent-type>...    SubagentStart / SubagentStop hook (stdin: hook JSON)
 *   node scripts/run-monitor.ts mark "<step label>"     step marker the agent runs at each step (prints "ok")
 *   node scripts/run-monitor.ts report <transcript.jsonl> [samples.jsonl]   rebuild a report by hand
 *   node scripts/run-monitor.ts sample <live-dir> <pid> (internal: the background sampler)
 *
 * Output: docs/run-reports/<ticket>-<yyyymmdd-hhmmss>/report.md plus samples.jsonl and run.json. A test-craft
 * run that wrote the ticket's CSVs is also added to its timeline (docs/test-cases/<ticket>-timeline.json).
 * What is measured: wall time per step and per tool call, model wait time, tokens (from the
 * agent's transcript), and the CPU and RAM of the local Claude Code process tree. Model inference
 * runs on Anthropic's servers, so its compute never shows up in local CPU or RAM.
 * Set QA_RUN_MONITOR=off to turn it off.
 */
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordDraft, wroteCsv } from "./review.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORTS = path.join(ROOT, "docs", "run-reports");
const LIVE = path.join(REPORTS, ".live");
const BRIEFS = path.join(REPORTS, ".briefs");
export const BRIEF_AGENT = "ticket-brief";
/** A brief belongs to the test-craft run that starts within this long after it ends (the questions sit between). */
const BRIEF_MAX_GAP_MS = 12 * 60 * 60 * 1000;
const SAMPLE_MS = 1000;
const SAMPLER_MAX_MS = 4 * 60 * 60 * 1000;
export const ASSESSMENT_PLACEHOLDER = "<!-- assessment:pending -->";

// ---------- types ----------

export interface Sample { t: number; rssMb: number; cpuPct: number; cpuSec: number; procs: number }

export interface ToolCall {
  id: string; name: string; summary: string; start: number; end: number | null;
  isError: boolean; resultExcerpt: string; messageId: string;
  /** The full command of a Bash call; the summary is often only its description. */
  command?: string;
}

export interface Step { label: string; start: number; end: number }

export interface ModelTurn { id: string; start: number; end: number; inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number; model: string; stopReason: string | null }

export interface Run {
  agentId: string; agentType: string; ticket: string; model: string; start: number; end: number;
  prompt: string; finalMessage: string; tools: ToolCall[]; turns: ModelTurn[]; steps: Step[];
}

/** One ticket-brief run, with the CPU and RAM samples taken while it ran. */
export interface BriefRun { run: Run; samples: Sample[] }

// ---------- transcript parsing ----------

const MARK_RE = /run-monitor\.ts["']?\s+mark\s+(?:"([^"]*)"|'([^']*)'|(\S+))/;
const TICKET_RE = /\b([A-Z][A-Z0-9]+-\d+)\b/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : c?.text ?? (c?.type === "tool_result" ? textOf(c.content) : ""))).join("\n");
  return "";
}

function relPath(p: string): string {
  return p.startsWith(ROOT + path.sep) ? path.relative(ROOT, p) : p;
}

function summarizeInput(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  if (name === "Bash") return String(input.description || input.command || "");
  if (input.file_path) return relPath(String(input.file_path));
  if (input.pattern) return String(input.pattern);
  if (input.skill) return String(input.skill);
  if (name === "SubagentHandback") return "hand the report back to the caller";
  return JSON.stringify(input).slice(0, 120);
}

/** Parses an agent transcript (one JSON object per line) into tool calls, model turns and step markers. */
export function parseTranscript(jsonl: string, agentId = "", agentType = ""): Run {
  const rows = jsonl.split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const tools = new Map<string, ToolCall>();
  const turns = new Map<string, ModelTurn>();
  const marks: { label: string; t: number }[] = [];
  const outChars = new Map<string, number>();
  let prompt = "";
  let finalMessage = "";
  let lastEventEnd = 0;
  let start = 0;
  let end = 0;

  for (const row of rows) {
    const t = Date.parse(row.timestamp ?? "");
    if (Number.isNaN(t)) continue;
    if (!start) start = t;
    end = Math.max(end, t);
    agentId ||= row.agentId ?? "";
    const msg = row.message ?? {};
    if (row.type === "user") {
      if (!prompt && typeof msg.content === "string") prompt = msg.content;
      if (Array.isArray(msg.content)) {
        for (const c of msg.content) {
          if (c?.type !== "tool_result") continue;
          const call = tools.get(c.tool_use_id);
          if (!call) continue;
          call.end = t;
          call.isError = c.is_error === true;
          call.resultExcerpt = textOf(c.content).slice(0, 600);
        }
        if (msg.content.some((c: any) => c?.type === "tool_result")) lastEventEnd = t;
      }
      if (!lastEventEnd) lastEventEnd = t;
    } else if (row.type === "assistant" && msg.id) {
      const u = msg.usage ?? {};
      const turn = turns.get(msg.id) ?? { id: msg.id, start: lastEventEnd || t, end: t, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, model: msg.model ?? "", stopReason: null };
      turn.end = t;
      // Streamed messages repeat usage on every line; the largest value is the final one.
      turn.inputTokens = Math.max(turn.inputTokens, u.input_tokens ?? 0);
      turn.outputTokens = Math.max(turn.outputTokens, u.output_tokens ?? 0);
      turn.cacheRead = Math.max(turn.cacheRead, u.cache_read_input_tokens ?? 0);
      turn.cacheWrite = Math.max(turn.cacheWrite, u.cache_creation_input_tokens ?? 0);
      turn.stopReason = msg.stop_reason ?? turn.stopReason;
      turns.set(msg.id, turn);
      for (const c of Array.isArray(msg.content) ? msg.content : []) {
        const written = c?.type === "text" ? c.text : c?.type === "thinking" ? c.thinking : c?.type === "tool_use" ? JSON.stringify(c.input ?? {}) : "";
        outChars.set(msg.id, (outChars.get(msg.id) ?? 0) + String(written ?? "").length);
        if (c?.type === "text" && c.text?.trim()) finalMessage = c.text;
        if (c?.type !== "tool_use") continue;
        if (c.name === "SubagentHandback" && c.input?.message) finalMessage = String(c.input.message);
        tools.set(c.id, { id: c.id, name: c.name, summary: summarizeInput(c.name, c.input), start: t, end: null, isError: false, resultExcerpt: "", messageId: msg.id, ...(c.name === "Bash" ? { command: String(c.input?.command ?? "") } : {}) });
        const m = c.name === "Bash" ? MARK_RE.exec(String(c.input?.command ?? "")) : null;
        if (m) marks.push({ label: m[1] ?? m[2] ?? m[3] ?? "step", t });
      }
    }
  }

  const steps: Step[] = [];
  if (marks.length && marks[0].t > start) steps.push({ label: "Start (before the first marker)", start, end: marks[0].t });
  marks.forEach((m, i) => steps.push({ label: m.label, start: m.t, end: marks[i + 1]?.t ?? end }));
  if (!steps.length) steps.push({ label: "Whole run (the agent dropped no step markers)", start, end });

  // Claude Code logs the usage of a streamed reply before it finishes, so the logged output count
  // is often a handful of tokens. Estimate from the visible text instead (about 4 characters a token).
  const turnList = [...turns.values()];
  for (const turn of turnList) turn.outputTokens = Math.max(turn.outputTokens, Math.round((outChars.get(turn.id) ?? 0) / 4));
  return {
    agentId, agentType, ticket: TICKET_RE.exec(prompt)?.[1] ?? "UNKNOWN",
    model: turnList.find((x) => x.model)?.model ?? "", start, end, prompt, finalMessage,
    tools: [...tools.values()], turns: turnList, steps,
  };
}

// ---------- resource sampling ----------

/** ps "time" column: [[dd-]hh:]mm:ss[.cc] to seconds. */
export function parseCpuTime(s: string): number {
  const [days, rest] = s.includes("-") ? [Number(s.split("-")[0]), s.split("-")[1]] : [0, s];
  const parts = rest.split(":").map(Number);
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return days * 86400 + secs;
}

interface Proc { pid: number; ppid: number; rssKb: number; cpuSec: number; command: string }

const IS_WINDOWS = process.platform === "win32";
const WIN_BLOCK_END = "--END--";
/** Windows has no ps: one line per process (pid, parent, working set bytes, CPU in 100 ns ticks, command), tab separated. */
const WIN_PROCS = "Get-CimInstance Win32_Process | ForEach-Object { \"{0}`t{1}`t{2}`t{3}`t{4}\" -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,($_.UserModeTime+$_.KernelModeTime),($_.CommandLine -replace '[\\r\\n]',' ') }";
const POWERSHELL = ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"]] as const;

/** The Win32_Process lines WIN_PROCS prints. */
export function parseWinProcs(out: string): Proc[] {
  return out.split(/\r?\n/).map((line) => line.split("\t")).filter((f) => f.length >= 4 && /^\d+$/.test(f[0])).map((f) => ({
    pid: Number(f[0]), ppid: Number(f[1]), rssKb: Number(f[2]) / 1024, cpuSec: Number(f[3]) / 1e7, command: f.slice(4).join("\t"),
  }));
}

function listProcs(): Proc[] {
  if (IS_WINDOWS) {
    const [exe, args] = POWERSHELL;
    return parseWinProcs(execFileSync(exe, [...args, WIN_PROCS], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }));
  }
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return out.split("\n").map((line) => line.trim().split(/\s+/)).filter((f) => f.length >= 5).map((f) => ({
    pid: Number(f[0]), ppid: Number(f[1]), rssKb: Number(f[2]), cpuSec: parseCpuTime(f[3]), command: f.slice(4).join(" "),
  }));
}

/** Windows: PowerShell takes a second or two to start, so one long-lived loop prints a process list per tick. */
function streamWinProcs(onList: (procs: Proc[]) => void): void {
  const [exe, args] = POWERSHELL;
  const loop = `while ($true) { ${WIN_PROCS}; '${WIN_BLOCK_END}'; Start-Sleep -Milliseconds ${SAMPLE_MS} }`;
  const ps = spawn(exe, [...args, loop], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  process.on("exit", () => ps.kill());
  ps.on("exit", () => process.exit(0));
  let buf = "";
  ps.stdout.setEncoding("utf8");
  ps.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let end: number;
    while ((end = buf.indexOf(WIN_BLOCK_END)) >= 0) {
      onList(parseWinProcs(buf.slice(0, end)));
      buf = buf.slice(end + WIN_BLOCK_END.length);
    }
  });
}

function processTree(procs: Proc[], rootPid: number): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const root = procs.find((p) => p.pid === rootPid);
  if (!root) return [];
  const out: Proc[] = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.shift()!;
    if (p.pid === process.pid) continue;
    out.push(p);
    queue.push(...(kids.get(p.pid) ?? []));
  }
  return out;
}

/** The Claude Code process this hook runs under: the nearest ancestor that looks like Claude, else the grandparent. */
function findClaudePid(): number {
  const procs = listProcs();
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  let pid = process.ppid;
  for (let i = 0; i < 10 && pid > 1; i++) {
    const p = byPid.get(pid);
    if (!p) break;
    if (/(^|[\\/"])claude(\.exe)?("|\s|$)|claude-code/i.test(p.command)) return pid;
    pid = p.ppid;
  }
  return byPid.get(process.ppid)?.ppid ?? process.ppid;
}

function runSampler(liveDir: string, rootPid: number): void {
  const file = path.join(liveDir, "samples.jsonl");
  const stopFile = path.join(liveDir, "stop");
  const began = Date.now();
  let prev = new Map<number, number>();
  let prevT = 0;
  const tick = (procs?: Proc[]) => {
    if (existsSync(stopFile) || Date.now() - began > SAMPLER_MAX_MS) process.exit(0);
    let tree: Proc[];
    try { tree = processTree(procs ?? listProcs(), rootPid); } catch { process.exit(0); }
    if (!tree.length) process.exit(0); // Claude Code has exited
    const now = Date.now();
    let cpuDelta = 0;
    const next = new Map<number, number>();
    for (const p of tree) {
      next.set(p.pid, p.cpuSec);
      const before = prev.get(p.pid);
      if (prevT) cpuDelta += Math.max(0, p.cpuSec - (before ?? 0));
    }
    const sample: Sample = {
      t: now,
      rssMb: Math.round(tree.reduce((a, p) => a + p.rssKb, 0) / 102.4) / 10,
      cpuPct: prevT ? Math.round((cpuDelta / ((now - prevT) / 1000)) * 1000) / 10 : 0,
      cpuSec: Math.round(cpuDelta * 100) / 100,
      procs: tree.length,
    };
    try { appendFileSync(file, JSON.stringify(sample) + "\n"); } catch { process.exit(0); }
    prev = next;
    prevT = now;
  };
  if (IS_WINDOWS) {
    streamWinProcs(tick);
    setInterval(() => { if (existsSync(stopFile) || Date.now() - began > SAMPLER_MAX_MS) process.exit(0); }, SAMPLE_MS);
    return;
  }
  tick();
  setInterval(() => tick(), SAMPLE_MS);
}

export function readSamples(file: string): Sample[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ---------- report ----------

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "n/a";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

const num = (n: number) => n.toLocaleString("en-US");
const cell = (s: string, max = 90) => {
  const one = s.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
};

/** Time covered by at least one interval (parallel tool calls overlap). */
export function unionMs(intervals: [number, number][]): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curA = -1;
  let curB = -1;
  for (const [a, b] of sorted) {
    if (a > curB) { if (curB > curA) total += curB - curA; curA = a; curB = b; }
    else curB = Math.max(curB, b);
  }
  if (curB > curA) total += curB - curA;
  return total;
}

export function sparkline(values: number[], width = 60): string {
  if (!values.length) return "";
  const blocks = "▁▂▃▄▅▆▇█";
  const bucket = Math.max(1, Math.ceil(values.length / width));
  const pts: number[] = [];
  for (let i = 0; i < values.length; i += bucket) pts.push(Math.max(...values.slice(i, i + bucket)));
  const max = Math.max(...pts) || 1;
  return pts.map((v) => blocks[Math.min(7, Math.floor((v / max) * 7.999))]).join("");
}

function resourceStats(samples: Sample[], a: number, b: number) {
  const s = samples.filter((x) => x.t >= a && x.t <= b);
  if (!s.length) return null;
  return {
    avgCpu: s.reduce((x, y) => x + y.cpuPct, 0) / s.length,
    peakCpu: Math.max(...s.map((x) => x.cpuPct)),
    cpuSec: s.reduce((x, y) => x + y.cpuSec, 0),
    avgRam: s.reduce((x, y) => x + y.rssMb, 0) / s.length,
    peakRam: Math.max(...s.map((x) => x.rssMb)),
    startRam: s[0].rssMb,
    endRam: s[s.length - 1].rssMb,
  };
}

function readMaxTurns(agentType: string): number | null {
  const file = path.join(ROOT, ".claude", "agents", `${agentType}.md`);
  if (!existsSync(file)) return null;
  const m = /^maxTurns:\s*(\d+)/m.exec(readFileSync(file, "utf8"));
  return m ? Number(m[1]) : null;
}

export interface Finding { ok: boolean; text: string }

/** Rule-based checks. The reporter subagent adds judgement on top of these. */
export function findings(run: Run, samples: Sample[], maxTurns: number | null, root = ROOT, briefs: BriefRun[] = [], briefMaxTurns: number | null = null): Finding[] {
  const out: Finding[] = [];
  const t = run.ticket.toLowerCase();
  const toolTurns = new Set(run.tools.map((x) => x.messageId)).size;

  for (const csv of [`docs/test-cases/${t}-test-cases.csv`, `docs/test-cases/${t}-rtm.csv`]) {
    // write-draft writes them locked until review starts (scripts/review.ts).
    const f = existsSync(path.join(root, `${csv}.locked`)) ? `${csv}.locked` : csv;
    const p = path.join(root, f);
    if (!existsSync(p)) out.push({ ok: false, text: `\`${f}\` is not on disk (never written, or removed since).` });
    else if (statSync(p).mtimeMs < run.start - 1000) out.push({ ok: false, text: `\`${f}\` was not written during this run (it is older than the run).` });
    else out.push({ ok: true, text: `Wrote \`${f}\`${statSync(p).mtimeMs > run.end + 60_000 ? " (it has been changed again since the run)" : ""}.` });
  }

  // Found by the command: a failing write-draft prints every case before its JSON, so the excerpt
  // may stop before "ok". Older runs have no command, so they fall back to the result's JSON.
  const isValidate = (x: ToolCall) => x.command !== undefined ? /qmetry-api\.ts["']?\s+(write-draft|validate)\b/.test(x.command) : /"ok":\s*(true|false)/.test(x.resultExcerpt) && /"problems"/.test(x.resultExcerpt);
  const failedValidate = (x: ToolCall) => x.isError || /"ok":\s*false/.test(x.resultExcerpt);
  const validateRuns = run.tools.filter((x) => x.name === "Bash" && x.end !== null && isValidate(x));
  if (!validateRuns.length) out.push({ ok: false, text: "`validate` never ran, so the CSV format was not machine-checked." });
  else {
    const last = validateRuns[validateRuns.length - 1];
    const failed = validateRuns.filter(failedValidate).length;
    if (last && !failedValidate(last)) out.push({ ok: true, text: failed ? `\`validate\` passed after ${failed} failing attempt(s).` : "`validate` passed on the first attempt." });
    else out.push({ ok: false, text: "The last `validate` run did not report `\"ok\": true`." });
    if (failed) out.push({ ok: false, text: `\`validate\` failed ${failed} time(s) before passing; see the tool calls table for what it rejected.` });
  }

  const searches = run.tools.filter((x) => /search-testcases|qmetry-api\.ts\s+testcase/.test(x.summary) || (x.name === "Bash" && /"testCases"/.test(x.resultExcerpt)));
  if (!searches.length) out.push({ ok: false, text: "No QMetry search ran, so the duplication and regression checks had no data." });
  else if (searches.some((x) => x.isError || /error|unauthori[sz]ed|ECONN|ENOTFOUND/i.test(x.resultExcerpt) && !/"testCases"/.test(x.resultExcerpt))) out.push({ ok: false, text: "At least one QMetry search failed; check the duplication and regression results in the agent's summary." });
  else out.push({ ok: true, text: `QMetry searches ran (${searches.length} call(s)) without errors.` });

  const errors = run.tools.filter((x) => x.isError);
  if (errors.length) for (const e of errors) out.push({ ok: false, text: `Tool error in ${e.name} (${cell(e.summary, 60)}): ${cell(e.resultExcerpt, 160)}` });
  else out.push({ ok: true, text: `All ${run.tools.length} tool calls succeeded.` });

  const unfinished = run.tools.filter((x) => x.end === null);
  if (unfinished.length) out.push({ ok: false, text: `${unfinished.length} tool call(s) never returned a result (interrupted or still running at stop).` });

  if (maxTurns) {
    if (toolTurns >= maxTurns) out.push({ ok: false, text: `Hit the turn limit (${toolTurns} of ${maxTurns}); the run was probably cut short.` });
    else if (toolTurns >= maxTurns * 0.85) out.push({ ok: false, text: `Used ${toolTurns} of ${maxTurns} turns, close to the limit.` });
    else out.push({ ok: true, text: `Used ${toolTurns} of ${maxTurns} turns.` });
  }

  if (run.steps.length === 1 && run.steps[0].label.startsWith("Whole run")) out.push({ ok: false, text: "The agent dropped no step markers, so time per step could not be split." });

  for (const turn of run.turns) {
    const wait = turn.end - turn.start;
    if (wait > 5 * 60 * 1000) out.push({ ok: false, text: `One model turn took ${fmtDuration(wait)} (started ${fmtDuration(turn.start - run.start)} into the run).` });
  }

  if (!samples.length) out.push({ ok: false, text: "No CPU or RAM samples were recorded (sampler not started, or the hook could not find the Claude Code process)." });

  for (const { run: b } of briefs) {
    const errs = b.tools.filter((x) => x.isError);
    for (const e of errs) out.push({ ok: false, text: `Tool error in the ticket brief, ${e.name} (${cell(e.summary, 60)}): ${cell(e.resultExcerpt, 160)}` });
    const bTurns = new Set(b.tools.map((x) => x.messageId)).size;
    if (briefMaxTurns && bTurns >= briefMaxTurns * 0.85) out.push({ ok: false, text: `The ticket brief used ${bTurns} of ${briefMaxTurns} turns${bTurns >= briefMaxTurns ? "; it was probably cut short" : ", close to the limit"}.` });
    else if (!errs.length) out.push({ ok: true, text: `The ticket brief ran in ${fmtDuration(b.end - b.start)} with all ${b.tools.length} tool calls succeeding.` });
  }
  return out;
}

export function buildReport(run: Run, samples: Sample[], maxTurns: number | null, root = ROOT, briefs: BriefRun[] = [], briefMaxTurns: number | null = null): string {
  const total = run.end - run.start;
  const toolMs = unionMs(run.tools.filter((x) => x.end !== null).map((x) => [x.start, x.end!]));
  const sum = (f: (x: ModelTurn) => number) => run.turns.reduce((a, x) => a + f(x), 0);
  const res = resourceStats(samples, run.start - 2000, run.end + 2000);
  const toolTurns = new Set(run.tools.map((x) => x.messageId)).size;
  const errors = run.tools.filter((x) => x.isError).length;
  const fs = findings(run, samples, maxTurns, root, briefs, briefMaxTurns);
  const briefStart = briefs.length ? Math.min(...briefs.map((b) => b.run.start)) : 0;
  const briefEnd = briefs.length ? Math.max(...briefs.map((b) => b.run.end)) : 0;
  const stepOf = (t: number) => run.steps.findIndex((s, i) => t >= s.start && (t < s.end || i === run.steps.length - 1));
  const at = (ms: number) => {
    const off = -new Date(ms).getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    return `${stamp(ms).replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3 $4:$5:$6")} (UTC${sign}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")})`;
  };
  const L: string[] = [];

  L.push(`# Run report: ${run.agentType || "agent"} for ${run.ticket}`, "");
  L.push(`Started ${at(run.start)}, finished ${at(run.end)}. Model \`${run.model || "unknown"}\`, agent id \`${run.agentId}\`.`, "");

  L.push("## Summary", "", "| Measure | Value |", "|---|---|");
  L.push(`| Total time (test-craft agent) | **${fmtDuration(total)}** |`);
  if (briefs.length) {
    L.push(`| Reading the ticket (ticket-brief agent) | ${fmtDuration(briefs.reduce((a, b) => a + b.run.end - b.run.start, 0))}${briefs.length > 1 ? ` in ${briefs.length} runs` : ""} |`);
    L.push(`| Between the brief and the draft (questions and answers) | ${fmtDuration(Math.max(0, run.start - briefEnd))} |`);
    L.push(`| End to end, brief start to draft end | **${fmtDuration(run.end - briefStart)}** |`);
  }
  L.push(`| Waiting on the model | ${fmtDuration(total - toolMs)} (${total ? Math.round(((total - toolMs) / total) * 100) : 0}%) |`);
  L.push(`| Running tools | ${fmtDuration(toolMs)} (${total ? Math.round((toolMs / total) * 100) : 0}%) |`);
  L.push(`| Turns used | ${toolTurns}${maxTurns ? ` of ${maxTurns}` : ""} |`);
  L.push(`| Tool calls | ${run.tools.length} (${errors} failed) |`);
  L.push(`| Tokens | ${num(sum((x) => x.inputTokens))} input, ${num(sum((x) => x.cacheRead))} cache read, ${num(sum((x) => x.cacheWrite))} cache write, about ${num(sum((x) => x.outputTokens))} output |`);
  if (res) {
    L.push(`| CPU time used | ${res.cpuSec.toFixed(1)} s |`);
    L.push(`| CPU load | average ${res.avgCpu.toFixed(1)}%, peak ${res.peakCpu.toFixed(1)}% (100% is one full core) |`);
    L.push(`| Memory (RSS) | average ${res.avgRam.toFixed(0)} MB, peak ${res.peakRam.toFixed(0)} MB, ${res.startRam.toFixed(0)} MB at start, ${res.endRam.toFixed(0)} MB at end |`);
  } else L.push("| CPU and memory | not recorded |");
  L.push(`| Machine | ${os.cpus().length} cores, ${(os.totalmem() / 1024 ** 3).toFixed(0)} GB RAM, ${os.platform()} ${os.arch()} |`, "");

  L.push("## What went right", "");
  const good = fs.filter((f) => f.ok);
  L.push(...(good.length ? good.map((f) => `- ${f.text}`) : ["- Nothing the automatic checks could confirm."]), "");
  L.push("## What went wrong", "");
  const bad = fs.filter((f) => !f.ok);
  L.push(...(bad.length ? bad.map((f) => `- ${f.text}`) : ["- Nothing the automatic checks flagged."]), "");

  L.push("## Assessment", "", ASSESSMENT_PLACEHOLDER, "_The `test-craft-reporter` agent fills this section in. If it is still empty, the reporter has not run yet._", "");

  L.push("## Time per step", "");
  L.push("| # | Step | Started at | Duration | Share | Model wait | Tool calls | Output tokens (approx.) | Avg CPU | Peak CPU | Peak RAM |", "|---|---|---|---|---|---|---|---|---|---|---|");
  run.steps.forEach((s, i) => {
    const dur = s.end - s.start;
    const calls = run.tools.filter((x) => stepOf(x.start) === i);
    const tMs = unionMs(calls.filter((x) => x.end !== null).map((x) => [Math.max(x.start, s.start), Math.min(x.end!, s.end)]));
    const out = run.turns.filter((x) => stepOf(x.start) === i).reduce((a, x) => a + x.outputTokens, 0);
    const r = resourceStats(samples, s.start, s.end);
    const fails = calls.filter((x) => x.isError).length;
    L.push(`| ${i + 1} | ${cell(s.label, 60)} | +${fmtDuration(s.start - run.start)} | **${fmtDuration(dur)}** | ${total ? Math.round((dur / total) * 100) : 0}% | ${fmtDuration(Math.max(0, dur - tMs))} | ${calls.length}${fails ? ` (${fails} failed)` : ""} | ${num(out)} | ${r ? r.avgCpu.toFixed(1) + "%" : "n/a"} | ${r ? r.peakCpu.toFixed(1) + "%" : "n/a"} | ${r ? r.peakRam.toFixed(0) + " MB" : "n/a"} |`);
  });
  L.push("");

  L.push("## Ticket brief", "");
  if (briefs.length) {
    L.push("The `ticket-brief` agent's runs for this ticket before the draft (a second run is a design re-read).", "");
    L.push("| Started at | Duration | Model wait | Turns | Tool calls | Tokens | Avg CPU | Peak RAM | Model |", "|---|---|---|---|---|---|---|---|---|");
    for (const { run: b, samples: bs } of briefs) {
      const dur = b.end - b.start;
      const bTool = unionMs(b.tools.filter((x) => x.end !== null).map((x) => [x.start, x.end!]));
      const bSum = (f: (x: ModelTurn) => number) => b.turns.reduce((a, x) => a + f(x), 0);
      const r = resourceStats(bs, b.start - 2000, b.end + 2000);
      const fails = b.tools.filter((x) => x.isError).length;
      L.push(`| ${at(b.start)} | **${fmtDuration(dur)}** | ${fmtDuration(Math.max(0, dur - bTool))} | ${new Set(b.tools.map((x) => x.messageId)).size}${briefMaxTurns ? ` of ${briefMaxTurns}` : ""} | ${b.tools.length}${fails ? ` (${fails} failed)` : ""} | ${num(bSum((x) => x.inputTokens + x.cacheRead + x.cacheWrite))} input, about ${num(bSum((x) => x.outputTokens))} output | ${r ? r.avgCpu.toFixed(1) + "%" : "n/a"} | ${r ? r.peakRam.toFixed(0) + " MB" : "n/a"} | \`${b.model || "unknown"}\` |`);
    }
    L.push("");
    const bSlow = briefs.flatMap((b) => b.run.tools).filter((x) => x.end !== null).sort((a, b) => (b.end! - b.start) - (a.end! - a.start)).slice(0, 5);
    if (bSlow.length) {
      L.push("Slowest tool calls in the brief:", "", "| Tool | What | Duration | Result |", "|---|---|---|---|");
      for (const x of bSlow) L.push(`| ${x.name} | ${cell(x.summary, 70)} | ${fmtDuration(x.end! - x.start)} | ${x.isError ? `failed: ${cell(x.resultExcerpt, 60)}` : "ok"} |`);
      L.push("");
    }
  } else L.push("No `ticket-brief` run was recorded for this ticket: drafted with `/test-craft-manual`, briefed in another session, or the monitor was off when the brief ran.", "");

  if (samples.length) {
    const inRun = samples.filter((x) => x.t >= run.start - 2000 && x.t <= run.end + 2000);
    L.push("## Resource timeline", "", "Left to right is the whole run; each bar is the peak in its slice.", "", "```");
    L.push(`CPU %  ${sparkline(inRun.map((x) => x.cpuPct))}  peak ${Math.max(...inRun.map((x) => x.cpuPct)).toFixed(0)}%`);
    L.push(`RAM MB ${sparkline(inRun.map((x) => x.rssMb))}  peak ${Math.max(...inRun.map((x) => x.rssMb)).toFixed(0)} MB`);
    L.push("```", "");
  }

  const slow = [...run.tools].filter((x) => x.end !== null).sort((a, b) => (b.end! - b.start) - (a.end! - a.start)).slice(0, 5);
  if (slow.length) {
    L.push("## Slowest tool calls", "", "| Tool | What | Duration | Step |", "|---|---|---|---|");
    for (const x of slow) L.push(`| ${x.name} | ${cell(x.summary, 70)} | ${fmtDuration(x.end! - x.start)} | ${cell(run.steps[stepOf(x.start)]?.label ?? "", 40)} |`);
    L.push("");
  }
  const longTurns = [...run.turns].sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 5);
  if (longTurns.length) {
    L.push("## Longest model turns", "", "Time from the previous tool result to the end of the model's reply (thinking plus writing).", "", "| Started at | Duration | Output tokens (approx.) | Step |", "|---|---|---|---|");
    for (const x of longTurns) L.push(`| +${fmtDuration(x.start - run.start)} | ${fmtDuration(x.end - x.start)} | ${num(x.outputTokens)} | ${cell(run.steps[stepOf(x.start)]?.label ?? "", 40)} |`);
    L.push("");
  }

  L.push("## Every tool call", "", "| # | At | Step | Tool | What | Duration | Result |", "|---|---|---|---|---|---|---|");
  run.tools.forEach((x, i) => {
    const result = x.end === null ? "no result" : x.isError ? `failed: ${cell(x.resultExcerpt, 80)}` : "ok";
    L.push(`| ${i + 1} | +${fmtDuration(x.start - run.start)} | ${stepOf(x.start) + 1} | ${x.name} | ${cell(x.summary, 70)} | ${x.end === null ? "n/a" : fmtDuration(x.end - x.start)} | ${result} |`);
  });
  L.push("");

  L.push("## Agent's final summary", "", "<details><summary>Show</summary>", "", run.finalMessage.trim() || "_The agent returned no summary._", "", "</details>", "");

  L.push("## How this was measured", "");
  L.push("- Times and input tokens come from the agent's own transcript, so they are exact. Model wait is total time minus time spent inside tool calls.");
  L.push("- Output tokens are approximate: Claude Code logs a reply's usage before it finishes streaming, so the report takes the larger of the logged count and the visible output length divided by 4. Hidden thinking is not counted.");
  L.push(`- CPU and memory are sampled every ${SAMPLE_MS / 1000} s from the local Claude Code process and its child processes (scripts the agent ran, MCP servers). That includes anything the main conversation did at the same time, for example while the agent ran in the background.`);
  L.push("- Model inference runs on Anthropic's servers; its compute is not in these numbers. Token counts are the measure of model work.");
  L.push("- Steps come from the markers the agent drops with `node scripts/run-monitor.ts mark`. A step runs until the next marker.");
  L.push("- The ticket brief is measured the same way from the `ticket-brief` agent's transcript; its raw data is in `brief.json`. Time between the brief and the draft is the conversation asking you questions.");
  L.push("- Raw data: `samples.jsonl` (one CPU and memory sample per line) and `run.json` (parsed transcript) in this folder.");
  L.push("");
  return L.join("\n");
}

// ---------- hook handling ----------

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function agentTranscript(input: any): string {
  if (input.agent_transcript_path) return input.agent_transcript_path;
  const main = String(input.transcript_path ?? "");
  return path.join(main.replace(/\.jsonl$/, ""), "subagents", `agent-${input.agent_id}.jsonl`);
}

/**
 * The ticket-brief runs that belong to a test-craft run: those already in its report folder (a
 * rebuild), else the waiting ones for the same ticket that ended before it started, which are moved
 * into the folder so a later draft doesn't claim them too.
 */
export function claimBriefs(run: Run, dir: string, briefsDir = BRIEFS): BriefRun[] {
  const own = path.join(dir, "brief.json");
  if (existsSync(own)) { try { return JSON.parse(readFileSync(own, "utf8")); } catch { return []; } }
  if (!existsSync(briefsDir)) return [];
  const prefix = `${run.ticket.toLowerCase()}-`;
  const claimed: BriefRun[] = [];
  for (const name of readdirSync(briefsDir).filter((n) => n.startsWith(prefix) && n.endsWith(".json")).sort()) {
    const file = path.join(briefsDir, name);
    let b: BriefRun;
    try { b = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    if (b.run.end > run.start + 5000 || run.start - b.run.end > BRIEF_MAX_GAP_MS) continue;
    claimed.push(b);
    rmSync(file, { force: true });
  }
  if (claimed.length) writeFileSync(own, JSON.stringify(claimed, null, 2));
  return claimed;
}

/** Writes the report folder for one agent run and returns its path; a ticket-brief run is only kept for the next report. */
export function writeReport(transcriptFile: string, samples: Sample[], agentId = "", agentType = ""): string {
  const run = parseTranscript(readFileSync(transcriptFile, "utf8"), agentId, agentType);
  run.agentType ||= agentType || "agent";
  if (run.agentType === BRIEF_AGENT) {
    mkdirSync(BRIEFS, { recursive: true });
    const file = path.join(BRIEFS, `${run.ticket.toLowerCase()}-${stamp(run.start)}.json`);
    writeFileSync(file, JSON.stringify({ run: { ...run, transcript: transcriptFile }, samples }, null, 2));
    return file;
  }
  const dir = path.join(REPORTS, `${run.ticket.toLowerCase()}-${stamp(run.start)}`);
  mkdirSync(dir, { recursive: true });
  const samplesFile = path.join(dir, "samples.jsonl");
  if (samples.length) appendFileSync(samplesFile, samples.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const allSamples = readSamples(samplesFile);
  writeFileSync(path.join(dir, "run.json"), JSON.stringify({ ...run, transcript: transcriptFile }, null, 2));
  const briefs = claimBriefs(run, dir);
  writeFileSync(path.join(dir, "report.md"), buildReport(run, allSamples, readMaxTurns(run.agentType), ROOT, briefs, readMaxTurns(BRIEF_AGENT)));
  recordDraftRun(run, briefs, path.basename(dir));
  return dir;
}

/**
 * A test-craft run that wrote the ticket's CSVs goes into the ticket's timeline, which the push reads the
 * drafting time from: the test-craft agent's start and end, and its ticket brief's. Reading the ticket is
 * drafting; the time between the brief and the draft is the user answering questions, and isn't. Never fails the hook.
 */
function recordDraftRun(run: Run, briefs: BriefRun[], report: string): void {
  if (run.agentType !== "test-craft" || !run.ticket || !run.tools.some((t) => wroteCsv(t, run.ticket))) return;
  try {
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const brief = briefs.length
      ? { startedAt: iso(Math.min(...briefs.map((b) => b.run.start))), endedAt: iso(Math.min(run.start, Math.max(...briefs.map((b) => b.run.end)))) }
      : undefined;
    recordDraft(run.ticket, { startedAt: iso(run.start), endedAt: iso(run.end), report, ...(brief ? { brief } : {}) });
  } catch (err) {
    process.stderr.write(`run-monitor: drafting time not recorded in the ticket's timeline: ${(err as Error).message}\n`);
  }
}

function handleHook(watched: string[]): void {
  if (process.env.QA_RUN_MONITOR === "off") return;
  let input: any;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  if (!watched.includes(input.agent_type) || !input.agent_id) return;
  const liveDir = path.join(LIVE, String(input.agent_id).replace(/[^\w-]/g, ""));

  if (input.hook_event_name === "SubagentStart") {
    mkdirSync(liveDir, { recursive: true });
    rmSync(path.join(liveDir, "stop"), { force: true });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "sample", liveDir, String(findClaudePid())], { detached: true, stdio: "ignore" });
    child.unref();
    return;
  }

  if (input.hook_event_name === "SubagentStop") {
    let samples: Sample[] = [];
    if (existsSync(liveDir)) {
      writeFileSync(path.join(liveDir, "stop"), "");
      samples = readSamples(path.join(liveDir, "samples.jsonl"));
      rmSync(liveDir, { recursive: true, force: true });
    }
    const transcript = agentTranscript(input);
    if (!existsSync(transcript)) { process.stderr.write(`run-monitor: transcript not found at ${transcript}\n`); return; }
    const out = writeReport(transcript, samples, input.agent_id, input.agent_type);
    process.stderr.write(input.agent_type === BRIEF_AGENT ? `run-monitor: brief run kept at ${path.relative(ROOT, out)} for the next test-craft report\n` : `run-monitor: report written to ${path.relative(ROOT, out)}/report.md\n`);
  }
}

/** Live folders whose sampler died without a SubagentStop (crash, Ctrl-C) are cleaned up on the next start. */
function cleanStaleLive(): void {
  if (!existsSync(LIVE)) return;
  for (const d of readdirSync(LIVE)) {
    const p = path.join(LIVE, d);
    try { if (Date.now() - statSync(p).mtimeMs > SAMPLER_MAX_MS) rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------- CLI ----------

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "hook":
      try { cleanStaleLive(); handleHook(rest.length ? rest : ["test-craft", BRIEF_AGENT]); }
      catch (e) { process.stderr.write(`run-monitor: ${(e as Error).message}\n`); }
      return; // a monitoring failure never blocks the agent
    case "mark":
      console.log("ok");
      return;
    case "sample":
      runSampler(rest[0], Number(rest[1]));
      return;
    case "report": {
      if (!rest[0]) { console.error("usage: run-monitor.ts report <agent-transcript.jsonl> [samples.jsonl]"); process.exit(2); }
      const meta = rest[0].replace(/\.jsonl$/, ".meta.json");
      const type = existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")).agentType ?? "" : "";
      const out = writeReport(rest[0], rest[1] ? readSamples(rest[1]) : [], "", type);
      console.log(type === BRIEF_AGENT ? path.relative(ROOT, out) : path.join(path.relative(ROOT, out), "report.md"));
      return;
    }
    default:
      console.error("usage: run-monitor.ts hook <agent-type>... | mark <label> | report <transcript> [samples]");
      process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

