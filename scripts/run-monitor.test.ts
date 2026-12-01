/**
 * Tests for the run monitor's transcript parsing and report. No dependencies:
 *   npm test
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { ASSESSMENT_PLACEHOLDER, buildReport, claimBriefs, findings, fmtDuration, parseCpuTime, parseTranscript, parseWinProcs, unionMs, type BriefRun, type Sample } from "./run-monitor.ts";

const T0 = Date.parse("2026-01-01T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

function line(o: object): string { return JSON.stringify(o); }
function use(s: number, msgId: string, id: string, command: string, outTokens = 3) {
  return line({ type: "assistant", timestamp: at(s), agentId: "a1", message: { id: msgId, model: "claude-sonnet-5", usage: { input_tokens: 2, output_tokens: outTokens, cache_read_input_tokens: 100 }, content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
}
function result(s: number, id: string, text: string, isError = false) {
  return line({ type: "user", timestamp: at(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] } });
}

function transcript(): string {
  return [
    line({ type: "user", timestamp: at(0), agentId: "a1", message: { role: "user", content: "Draft test cases for Jira ticket PROJ-123." } }),
    use(5, "m1", "t1", 'node scripts/run-monitor.ts mark "Step 0: load the standard"'),
    result(6, "t1", "ok"),
    use(20, "m2", "t2", 'node scripts/run-monitor.ts mark "Phase 1: RTM"'),
    result(21, "t2", "ok"),
    use(60, "m3", "t3", "node scripts/qmetry-api.ts search-testcases --issue-id 1"),
    use(60, "m3", "t4", "ls missing"),
    result(68, "t3", '{ "project": "PROJ", "testCases": [] }'),
    result(62, "t4", "No such file", true),
    use(100, "m4", "t5", "node scripts/run-monitor.ts mark 'Output'"),
    result(101, "t5", "ok"),
    use(110, "m5", "t6", "node scripts/qmetry-api.ts validate --ticket proj-123"),
    result(111, "t6", '{ "ok": false, "problems": ["x"] }'),
    use(120, "m6", "t7", "node scripts/qmetry-api.ts validate --ticket proj-123"),
    result(121, "t7", '{ "ok": true, "problems": [] }'),
    line({ type: "assistant", timestamp: at(130), message: { id: "m7", model: "claude-sonnet-5", stop_reason: "end_turn", usage: { output_tokens: 1 }, content: [{ type: "text", text: "Drafting complete." }] } }),
  ].join("\n");
}

describe("parseTranscript", () => {
  const run = parseTranscript(transcript(), "", "test-craft");

  test("finds the ticket, model, agent id and final message", () => {
    assert.equal(run.ticket, "PROJ-123");
    assert.equal(run.model, "claude-sonnet-5");
    assert.equal(run.agentId, "a1");
    assert.equal(run.finalMessage, "Drafting complete.");
    assert.equal(run.end - run.start, 130_000);
  });

  test("splits steps at the markers, with a lead-in before the first one", () => {
    assert.deepEqual(run.steps.map((s) => s.label), ["Start (before the first marker)", "Step 0: load the standard", "Phase 1: RTM", "Output"]);
    assert.equal(run.steps[2].end - run.steps[2].start, 80_000);
    assert.equal(run.steps[3].end, run.end);
  });

  test("pairs tool calls with results, including failures and parallel calls", () => {
    assert.equal(run.tools.length, 7);
    const t3 = run.tools.find((x) => x.id === "t3")!;
    assert.equal(t3.end! - t3.start, 8000);
    assert.equal(run.tools.find((x) => x.id === "t4")!.isError, true);
  });

  test("estimates output tokens when the logged count is a streaming stub", () => {
    const m3 = run.turns.find((x) => x.id === "m3")!;
    assert.ok(m3.outputTokens > 3);
  });

  test("falls back to one whole-run step without markers", () => {
    const bare = parseTranscript([line({ type: "user", timestamp: at(0), message: { content: "PROJ-9" } }), use(10, "m1", "t1", "ls"), result(11, "t1", "ok")].join("\n"));
    assert.equal(bare.steps.length, 1);
    assert.match(bare.steps[0].label, /no step markers/);
  });
});

describe("findings and report", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "run-monitor-"));
  mkdirSync(path.join(root, "docs", "test-cases"), { recursive: true });
  const run = parseTranscript(transcript(), "", "test-craft");
  writeFileSync(path.join(root, "docs", "test-cases", "proj-123-test-cases.csv"), "ID\n");

  test("reports written and missing files, validate retries, tool errors and turn use", () => {
    const f = findings(run, [], 80, root);
    const good = f.filter((x) => x.ok).map((x) => x.text).join("\n");
    const bad = f.filter((x) => !x.ok).map((x) => x.text).join("\n");
    assert.match(good, /proj-123-test-cases\.csv/);
    assert.match(bad, /proj-123-rtm\.csv` is not on disk/);
    assert.match(good, /passed after 1 failing attempt/);
    assert.match(good, /QMetry searches ran/);
    assert.match(bad, /Tool error in Bash/);
    assert.match(good, /Used 6 of 80 turns/);
    assert.match(bad, /No CPU or RAM samples/);
  });

  test("warns near the turn limit", () => {
    assert.match(findings(run, [], 7, root).map((x) => x.text).join("\n"), /close to the limit/);
    assert.match(findings(run, [], 6, root).map((x) => x.text).join("\n"), /Hit the turn limit/);
  });

  test("report carries per-step resources and the assessment placeholder", () => {
    const samples: Sample[] = [0, 30, 60, 90, 120].map((s, i) => ({ t: T0 + s * 1000, rssMb: 400 + i * 10, cpuPct: i * 5, cpuSec: i, procs: 3 }));
    const md = buildReport(run, samples, 80, root);
    assert.ok(md.includes(ASSESSMENT_PLACEHOLDER));
    assert.match(md, /\| Total time \(test-craft agent\) \| \*\*2m 10s\*\* \|/);
    assert.match(md, /Phase 1: RTM \| \+20s \| \*\*1m 20s\*\*/);
    assert.match(md, /peak 440 MB/);
    assert.match(md, /CPU time used \| 10\.0 s/);
  });
});

describe("validate attempts", () => {
  test("a failing write-draft whose JSON was cut off still counts as a failed attempt", () => {
    const cases = Array.from({ length: 30 }, (_, i) => `TC-POS-${i + 1} Module: a long case name`).join("\n");
    const run = parseTranscript([
      line({ type: "user", timestamp: at(0), message: { content: "Draft PROJ-123." } }),
      use(10, "m1", "t1", "node scripts/qmetry-api.ts write-draft --ticket PROJ-123 --draft d.md"),
      result(20, "t1", `Exit code 3\n${cases}\n{ "ok": false, "problems": ["same Precondition"] }`, true),
      use(30, "m2", "t2", "node scripts/qmetry-api.ts write-draft --ticket PROJ-123 --draft d.md"),
      result(40, "t2", '{ "ok": true, "problems": [] }'),
    ].join("\n"), "", "test-craft");
    const text = findings(run, [], 30, os.tmpdir()).map((x) => x.text).join("\n");
    assert.match(text, /passed after 1 failing attempt/);
    assert.doesNotMatch(text, /first attempt/);
  });
});

describe("ticket brief", () => {
  // A brief that ran from -200s to -80s before the draft started at 0.
  function briefRun(fromS: number, toS: number, ticket = "PROJ-123"): BriefRun {
    const run = parseTranscript([
      line({ type: "user", timestamp: at(fromS), agentId: "b1", message: { role: "user", content: `Brief for ${ticket}.` } }),
      use(fromS + 5, "b-m1", "b-t1", "curl -o shot.png https://example.com/shot.png"),
      result(fromS + 35, "b-t1", "ok"),
      line({ type: "assistant", timestamp: at(toS), message: { id: "b-m2", model: "claude-sonnet-5", usage: { output_tokens: 1 }, content: [{ type: "text", text: "Brief written." }] } }),
    ].join("\n"), "", "ticket-brief");
    return { run, samples: [] };
  }
  const run = parseTranscript(transcript(), "", "test-craft");

  test("report shows the brief time, the gap and the end to end time", () => {
    const md = buildReport(run, [], 80, os.tmpdir(), [briefRun(-200, -80)], 30);
    assert.match(md, /Reading the ticket \(ticket-brief agent\) \| 2m 00s \|/);
    assert.match(md, /questions and answers\) \| 1m 20s \|/);
    assert.match(md, /End to end, brief start to draft end \| \*\*5m 30s\*\* \|/);
    assert.match(md, /## Ticket brief/);
    assert.match(md, /curl -o shot\.png/);
    assert.match(findings(run, [], 80, os.tmpdir(), [briefRun(-200, -80)], 30).filter((f) => f.ok).map((f) => f.text).join("\n"), /ticket brief ran in 2m 00s/);
  });

  test("report says when no brief was recorded", () => {
    const md = buildReport(run, [], 80, os.tmpdir());
    assert.match(md, /No `ticket-brief` run was recorded/);
    assert.doesNotMatch(md, /End to end/);
  });

  test("claims only the same ticket's briefs that ended before the draft, once", () => {
    const briefs = mkdtempSync(path.join(os.tmpdir(), "briefs-"));
    const dir = mkdtempSync(path.join(os.tmpdir(), "report-"));
    writeFileSync(path.join(briefs, "proj-123-a.json"), JSON.stringify(briefRun(-200, -80)));
    writeFileSync(path.join(briefs, "proj-123-b.json"), JSON.stringify(briefRun(200, 260)));
    writeFileSync(path.join(briefs, "proj-9-a.json"), JSON.stringify(briefRun(-200, -80, "PROJ-9")));
    assert.equal(claimBriefs(run, dir, briefs).length, 1);
    assert.deepEqual(readdirSync(briefs).sort(), ["proj-123-b.json", "proj-9-a.json"]);
    assert.ok(existsSync(path.join(dir, "brief.json")));
    assert.equal(claimBriefs(run, dir, briefs).length, 1, "a rebuild reads the folder's own brief.json");
  });
});

describe("helpers", () => {
  test("unionMs merges overlapping intervals", () => {
    assert.equal(unionMs([[0, 10], [5, 15], [20, 25]]), 20);
    assert.equal(unionMs([]), 0);
  });
  test("parseCpuTime reads macOS and Linux ps formats", () => {
    assert.equal(parseCpuTime("0:16.44"), 16.44);
    assert.equal(parseCpuTime("01:02:03"), 3723);
    assert.equal(parseCpuTime("1-00:00:01"), 86401);
  });
  test("parseWinProcs reads the Windows process list", () => {
    const out = "\r\n4120\t3900\t209715200\t163200000\t\"C:\\Users\\qa\\.local\\bin\\claude.exe\" --resume\r\n"
      + "5000\t4120\t1048576\t0\t\r\nnot a process line\r\n";
    assert.deepEqual(parseWinProcs(out), [
      { pid: 4120, ppid: 3900, rssKb: 204800, cpuSec: 16.32, command: "\"C:\\Users\\qa\\.local\\bin\\claude.exe\" --resume" },
      { pid: 5000, ppid: 4120, rssKb: 1024, cpuSec: 0, command: "" },
    ]);
  });
  test("fmtDuration", () => {
    assert.equal(fmtDuration(59_400), "59s");
    assert.equal(fmtDuration(130_000), "2m 10s");
    assert.equal(fmtDuration(3_723_000), "1h 02m");
  });
});
