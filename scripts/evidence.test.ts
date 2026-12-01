/**
 * Tests of how attach-evidence reads step screenshots from a Playwright JSON report and checks
 * QMetry execution results. No network.
 *   npm test
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { evidenceByCase, resultMatches } from "./qmetry-api.ts";

const png = (text: string) => ({ name: "", contentType: "image/png", body: Buffer.from(text).toString("base64") });
const shot = (n: number, text = `step ${n}`) => ({ ...png(text), name: `evidence step ${n}` });

const report = (specs: any[]) => ({ suites: [{ title: "a.spec.ts", suites: [{ title: "group", specs }] }] });

describe("evidenceByCase", () => {
  test("reads each case's screenshots in step order, from the last attempt only", () => {
    const r = report([{
      title: "PROJ-TC-3 TC-NEG-01 rejected", tags: ["@PROJ-TC-3"],
      tests: [{ status: "flaky", results: [
        { status: "failed", attachments: [shot(1, "first try")] },
        { status: "passed", attachments: [shot(2), shot(1), { name: "trace", contentType: "application/zip", body: "" }] },
      ] }],
    }]);
    const ev = evidenceByCase(r, new Map()).get("PROJ-TC-3")!;
    assert.equal(ev.status, "passed");
    assert.equal(ev.tests, 1);
    assert.deepEqual(ev.shots.map((s) => [s.step, s.png.toString()]), [[1, "step 1"], [2, "step 2"]]);
  });

  test("maps a CSV ID tag through the push log", () => {
    const r = report([{ title: "x", tags: ["@TC-POS-01"], tests: [{ results: [{ status: "failed", attachments: [shot(1)] }] }] }]);
    const ev = evidenceByCase(r, new Map([["TC-POS-01", "PROJ-TC-9"]]));
    assert.equal(ev.get("PROJ-TC-9")?.status, "failed");
  });

  test("counts every test that carries the same key", () => {
    const one = { title: "x", tags: ["@PROJ-TC-3"], tests: [{ results: [{ status: "passed", attachments: [shot(1)] }] }] };
    const ev = evidenceByCase(report([one, one]), new Map()).get("PROJ-TC-3")!;
    assert.equal(ev.tests, 2);
    assert.equal(ev.shots.length, 2);
  });

  test("a skipped test is skipped and has no screenshots", () => {
    const r = report([{ title: "x", tags: ["@PROJ-TC-4"], tests: [{ status: "skipped", results: [{ status: "skipped" }] }] }]);
    const ev = evidenceByCase(r, new Map()).get("PROJ-TC-4")!;
    assert.equal(ev.status, "skipped");
    assert.equal(ev.shots.length, 0);
  });
});

describe("resultMatches", () => {
  test("compares by prefix, ignoring case", () => {
    assert.ok(resultMatches("Pass", "passed"));
    assert.ok(resultMatches("FAILED", "failed"));
    assert.ok(resultMatches("Not Executed", "skipped"));
    assert.ok(!resultMatches("Pass", "failed"));
    assert.ok(!resultMatches(undefined, "passed"));
  });
});
