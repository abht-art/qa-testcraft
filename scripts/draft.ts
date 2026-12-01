/**
 * The test-craft agent's draft format, and its rendering into the two CSVs of the test-case-design
 * standard. The agent writes each fact once (a requirement per line, a module's setup once, a case as a
 * header line and one line per step); this file numbers the IDs, orders the rows, joins setups into
 * Preconditions, fills None, computes the RTM's Covered By and adds the web frontend baseline cases.
 * Used by `write-draft` in scripts/qmetry-api.ts, which then lints the result like any other draft.
 *
 *   # Requirements
 *   R1 | Functional | Ticket AC 1 | The form opens pre-filled with the loaded period
 *   R2 | Functional | Ticket AC 2 | A 404 shows "this config no longer exists" | GAP
 *
 *   # Module: Loading and prefill
 *   Setup: Logged in as admin ADM-1 on the Tipe Insentif list.
 *
 *   ## POS High EP UI R1 | active config opens with every channel
 *   Objective: Proves the form shows the loaded config, so the admin edits what is saved.
 *   Pre: Config CFG-A is active with CATERING and HOREKA.
 *   - Choose Edit on the CFG-A row | CFG-A | The form shows period Juni 2026 to Juni 2026
 *   - Check the CATERING block | The block shows rows 1 to 5 with 0, 0, 10, 15, 20
 *
 *   # Baseline
 *   page: Edit Config screen
 *   checks: malformed-id, refresh
 */

import { BASELINE_REQUIREMENTS, BASELINE_SOURCE, baselineCases, type BaselineGroup, type BaselineSpec } from "./draft-baseline.ts";

export const TECHNIQUE_CODES: Record<string, string> = {
  EP: "Equivalence Partitioning", BVA: "Boundary Value Analysis", DT: "Decision Table",
  ST: "State Transition", PW: "Pairwise", EG: "Error Guessing",
};
/** Row order inside a module, from the standard's "Grouping by module". */
export const PREFIX_ORDER = ["POS", "RULE", "BND", "DATA", "NEG", "FAIL", "ROLE", "SEC", "PERF", "A11Y", "COMPAT"];
export const LAYOUT_MODULE = "Layout and accessibility";

export interface DraftRequirement { id: string; text: string; type: string; source: string; gap: boolean }
export interface DraftStep { step: string; testData: string; expected: string }
export interface DraftCase {
  prefix: string; priority: string; technique: string; level: string; covers: string[];
  module: string; scenario: string; objective: string; precondition: string; steps: DraftStep[];
  line: number;
}
export interface Draft { requirements: DraftRequirement[]; modules: { name: string; setup: string }[]; cases: DraftCase[]; baseline: BaselineSpec | null }

/** Parses the draft text. Every line it can't read is a problem, with its line number; nothing is guessed. */
export function parseDraft(text: string): { draft: Draft; problems: string[] } {
  const draft: Draft = { requirements: [], modules: [], cases: [], baseline: null };
  const problems: string[] = [];
  const baseline: Record<string, string> = {};
  let section: "none" | "requirements" | "module" | "baseline" = "none";
  let current: DraftCase | null = null;
  const at = (n: number, msg: string) => problems.push(`draft line ${n}: ${msg}`);

  text.replace(/^﻿/, "").split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1;
    const line = raw.trim();
    if (!line || line.startsWith("<!--")) return;
    let m: RegExpExecArray | null;
    if (/^#\s+Requirements$/i.test(line)) { section = "requirements"; current = null; return; }
    if (/^#\s+Baseline$/i.test(line)) { section = "baseline"; current = null; return; }
    if ((m = /^#\s+Module:\s*(.+)$/i.exec(line))) {
      section = "module"; current = null;
      const name = m[1].trim();
      if (draft.modules.some((x) => x.name === name)) at(n, `module "${name}" is declared twice; keep its cases under one heading`);
      else draft.modules.push({ name, setup: "" });
      return;
    }
    if (line.startsWith("# ")) return at(n, `unknown section "${line}"; use "# Requirements", "# Module: <name>" or "# Baseline"`);

    if (section === "requirements") {
      const parts = line.split(" | ").map((x) => x.trim());
      const gap = parts.length === 5 && parts[4].toUpperCase() === "GAP";
      if (!(parts.length === 4 || gap)) return at(n, "a requirement is: R<n> | <Type> | <Source> | <Requirement> [| GAP]");
      const [id, type, source, req] = parts;
      draft.requirements.push({ id, type, source, text: req, gap });
      return;
    }
    if (section === "baseline") {
      if (!(m = /^([a-zA-Z]+):\s*(.*)$/.exec(line))) return at(n, "a baseline line is <key>: <value>");
      baseline[m[1]] = m[2].trim();
      return;
    }
    if (section !== "module") return at(n, "text before the first section");

    const mod = draft.modules[draft.modules.length - 1];
    if ((m = /^##\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+\|\s+(.+)$/.exec(line))) {
      const [, prefix, priority, tech, level, covers, scenario] = m;
      if (!TECHNIQUE_CODES[tech]) at(n, `technique "${tech}" is not one of ${Object.keys(TECHNIQUE_CODES).join(", ")}`);
      current = {
        prefix, priority, technique: TECHNIQUE_CODES[tech] ?? tech, level,
        covers: covers.split(",").map((x) => x.trim()).filter(Boolean),
        module: mod.name, scenario: scenario.trim(), objective: "", precondition: "", steps: [], line: n,
      };
      draft.cases.push(current);
      return;
    }
    if (line.startsWith("##")) return at(n, "a case header is: ## <PREFIX> <Priority> <Technique> <Level> <Covers> | <scenario>");
    if (!current) {
      if ((m = /^Setup:\s*(.+)$/i.exec(line))) { mod.setup = m[1].trim(); return; }
      return at(n, `module "${mod.name}" takes only "Setup:" before its first case`);
    }
    if ((m = /^Objective:\s*(.+)$/i.exec(line))) { current.objective = m[1].trim(); return; }
    if ((m = /^Pre:\s*(.+)$/i.exec(line))) { current.precondition = m[1].trim(); return; }
    if (line.startsWith("- ")) {
      const parts = line.slice(2).split(" | ").map((x) => x.trim());
      if (parts.length === 2) current.steps.push({ step: parts[0], testData: "", expected: parts[1] });
      else if (parts.length === 3) current.steps.push({ step: parts[0], testData: parts[1], expected: parts[2] });
      else return at(n, "a step is: - <action> | <expected>, or - <action> | <test data> | <expected>; no other \" | \" in the text");
      return;
    }
    at(n, "expected Objective:, Pre:, a step line (- ...) or the next ## case");
  });

  for (const c of draft.cases) {
    if (!c.objective) problems.push(`draft line ${c.line}: case has no Objective:`);
    if (!c.steps.length) problems.push(`draft line ${c.line}: case has no steps`);
  }
  if (Object.keys(baseline).length) {
    const spec = { ...baseline, checks: (baseline.checks ?? "").split(",").map((x) => x.trim()).filter(Boolean) } as unknown as BaselineSpec;
    draft.baseline = spec;
  }
  return { draft, problems };
}

const sentence = (s: string) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);
const csvField = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = (rows: string[][]) => rows.map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n";
const numbered = (items: string[]) => items.map((x, i) => `${i + 1}. ${x}`).join("\n");

/**
 * The Precondition as a numbered list, one condition per line: the module's Setup first, then the case's own
 * Pre. A condition ends at a semicolon or at the end of a sentence, so "Logged in as admin; the config is open."
 * becomes two lines.
 */
export function preconditionList(...parts: string[]): string {
  const items = parts
    .flatMap((p) => p.split(/;\s+|(?<=[.!?])\s+(?=[A-Z])/))
    .map((x) => x.trim().replace(/[;.]+$/, "").trim())
    .filter(Boolean)
    .map((x) => sentence(x[0].toUpperCase() + x.slice(1)));
  return numbered(items);
}

export interface Rendered { cases: string; rtm: string; ids: { id: string; name: string }[]; problems: string[] }

/** Renders a parsed draft into the test case and RTM CSVs. Problems here are about the draft's shape; the CSV rules are checked by lintDraft. */
export function renderDraft(ticket: string, draft: Draft, header: { cases: string[]; rtm: string[] }): Rendered {
  const problems: string[] = [];
  const requirements = [...draft.requirements];
  const cases = draft.cases.map((c) => ({ ...c, precondition: preconditionList(draft.modules.find((m) => m.name === c.module)?.setup ?? "", c.precondition) }));
  const moduleOrder = draft.modules.map((m) => m.name).filter((m) => m !== LAYOUT_MODULE);

  if (draft.baseline) {
    const spec = draft.baseline;
    const mod = draft.modules.find((m) => m.name === spec.module);
    if (!mod) problems.push(`baseline module "${spec.module ?? ""}" is not a declared module`);
    try {
      const generated = baselineCases({ ...spec, setup: spec.setup || mod?.setup || "" });
      const groups = [...new Set(generated.map((g) => g.group))];
      const reqOf = new Map<BaselineGroup, string>();
      let next = Math.max(0, ...requirements.map((r) => Number(r.id.slice(1)) || 0));
      for (const g of groups) {
        const id = `R${++next}`;
        reqOf.set(g, id);
        requirements.push({ id, text: BASELINE_REQUIREMENTS[g].requirement, type: BASELINE_REQUIREMENTS[g].type, source: BASELINE_SOURCE, gap: false });
      }
      for (const g of generated) {
        cases.push({ ...g, precondition: preconditionList(g.precondition), covers: [reqOf.get(g.group)!], steps: g.steps.map((s) => ({ step: s.step, testData: s.testData === "None" ? "" : s.testData ?? "", expected: s.expected })), line: 0 });
      }
    } catch (err) {
      problems.push(`baseline: ${(err as Error).message}`);
    }
  }

  if (cases.some((c) => c.module === LAYOUT_MODULE)) moduleOrder.push(LAYOUT_MODULE);
  for (const c of cases) if (!moduleOrder.includes(c.module)) problems.push(`case "${c.scenario}" is in module "${c.module}", which is not declared`);
  const rank = (c: { module: string; prefix: string }) => moduleOrder.indexOf(c.module) * 100 + (PREFIX_ORDER.indexOf(c.prefix) + 1 || 99);
  const ordered = cases.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);

  // Two digits, or more only when a prefix passes 99, so every ID of a prefix has the same width.
  const totals = new Map<string, number>();
  for (const c of ordered) totals.set(c.prefix, (totals.get(c.prefix) ?? 0) + 1);
  const counters = new Map<string, number>();
  const ids: { id: string; name: string }[] = [];
  const coveredBy = new Map<string, string[]>();
  const rows = ordered.map((c) => {
    const n = (counters.get(c.prefix) ?? 0) + 1;
    counters.set(c.prefix, n);
    const id = `TC-${c.prefix}-${String(n).padStart(Math.max(2, String(totals.get(c.prefix)).length), "0")}`;
    const name = `${c.module}: ${c.scenario}`;
    ids.push({ id, name });
    for (const r of c.covers) coveredBy.set(r, [...(coveredBy.get(r) ?? []), id]);
    return [
      id, name, sentence(c.objective), c.precondition || "None", c.priority, "Draft", "", ticket.toUpperCase(), c.covers.join(", "),
      c.technique, c.level, numbered(c.steps.map((s) => s.step)), numbered(c.steps.map((s) => s.testData || "None")), numbered(c.steps.map((s) => s.expected)),
    ];
  });

  const rtmRows = requirements.map((r) => [r.id, r.text, r.type, r.source, r.gap ? "GAP" : (coveredBy.get(r.id) ?? []).join(", ")]);
  for (const r of requirements) if (r.gap && coveredBy.has(r.id)) problems.push(`${r.id} is marked GAP but is covered by ${coveredBy.get(r.id)!.join(", ")}; drop GAP`);
  return { cases: csv([header.cases, ...rows]), rtm: csv([header.rtm, ...rtmRows]), ids, problems };
}

/**
 * What the brief names that the draft never mentions, so the agent needn't audit it in its head before
 * writing: each Acceptance Criteria number no requirement cites as its source, and each code
 * (UPPER_SNAKE, like an error code or a bucket code) no requirement or case mentions, and each label
 * (like RUN-J or SP-1) the cases use but the brief never does, since a made-up label is an assumption the
 * reviewer has to undo. Warnings, not problems: a code can be out of scope, and then it belongs under Gaps Flagged.
 */
/** Capitalised words a tester knows without the ticket explaining them: web and HTTP terms, SQL keywords, units. */
const COMMON_TERMS = new Set(`
API UI UX URL URI ID IDS HTTP HTTPS GET POST PUT PATCH DELETE HEAD JSON XML CSV PDF PNG JPG SVG HTML CSS JS TS SQL DB
UUID NULL TRUE FALSE OK AND OR NOT IN IS ON AS BY SET FROM WHERE INTO VALUES SELECT INSERT UPDATE ALTER DROP CREATE TABLE
INDEX CHECK KEY JOIN LEFT ORDER GROUP LIMIT COUNT MAX MIN SUM AVG ASC DESC LIKE ILIKE EXISTS UNIQUE BEGIN COMMIT ROLLBACK
CASCADE RESTRICT DEFAULT ALL ANY NOW JSONB TEXT INT DATE TIME UTC GMT WIB KB MB GB MS QA CI OTP PIN SMS FAQ PDF TAB ESC
`.trim().split(/\s+/));

export function briefCoverage(brief: string, draft: Draft): string[] {
  const acs = new Set([...brief.matchAll(/\bAC\s*(\d+)\b/g)].map((m) => Number(m[1])));
  const cited = new Set<number>();
  for (const r of draft.requirements) {
    for (const m of r.source.matchAll(/\bAC\s*(\d+(?:\s*(?:,|and|to|-)\s*\d+)*)/g)) {
      const parts = m[1].split(/\s*(,|and|to|-)\s*/);
      for (let i = 0; i < parts.length; i += 2) {
        const n = Number(parts[i]);
        if (parts[i - 1] === "to" || parts[i - 1] === "-") for (let k = Number(parts[i - 2]) + 1; k < n; k++) cited.add(k);
        cited.add(n);
      }
    }
  }
  const caseText = [
    ...draft.modules.map((m) => m.setup),
    ...draft.cases.flatMap((c) => [c.scenario, c.objective, c.precondition, ...c.steps.flatMap((s) => [s.step, s.testData, s.expected])]),
    ...(draft.baseline ? [draft.baseline.record, draft.baseline.otherRecord, draft.baseline.longRecord, draft.baseline.noAccessUser] : []),
  ].filter(Boolean).join("\n");
  const text = [...draft.requirements.map((r) => r.text), caseText].join("\n");
  // Labels like RUN-J, SNAP-E2 or SP-1 that the sources never use: the draft made them up to tell records apart.
  const labels = new Set((caseText.match(/\b[A-Z][A-Z0-9]*-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g) ?? []).filter((l) => !/^TC-/.test(l) && !brief.includes(l)));
  // Abbreviations like SP for salesperson that the sources never use: a tester reading the case can't tell what they mean.
  const inBrief = (w: string) => new RegExp(`(^|[^A-Za-z0-9_])${w}([^A-Za-z0-9_]|$)`).test(brief);
  const caseWords = caseText.replace(/\b[A-Z][A-Z0-9]*-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g, " ").replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, " ");
  const abbreviations = new Set((caseWords.match(/\b[A-Z]{2,5}s?\b/g) ?? []).map((w) => w.replace(/(?<=[A-Z])s$/, "")).filter((w) => !COMMON_TERMS.has(w) && !inBrief(w)));
  const codes = new Set(brief.match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g) ?? []);
  return [
    ...[...acs].sort((a, b) => a - b).filter((n) => !cited.has(n)).map((n) => `AC ${n} is in the brief but no requirement cites it as its source; add one or list it under Gaps Flagged`),
    ...[...codes].sort().filter((c) => !new RegExp(`\\b${c}\\b`).test(text)).map((c) => `${c} is in the brief but in no requirement or case; cover it or list it under Gaps Flagged`),
    ...[...labels].sort().map((l) => `${l} is in the draft but not in the brief; name records as the sources do (the ticket's "run R", "salesperson S", its examples) or by their state, never with a made-up code`),
    ...[...abbreviations].sort().map((w) => `${w} is in the draft but not in the brief; write the word out in full (salesperson, not SP), or use the sources' own term`),
  ];
}
