/**
 * The web frontend baseline from the test-case-design standard ("Web frontend baseline"), generated from
 * a few facts about the page instead of being written out by the agent on every ticket. The checks, their
 * prefixes, techniques and expected results follow the standard's tables; the agent only says which checks
 * apply and supplies the page-specific values. Used by scripts/draft.ts.
 */

export interface BaselineSpec {
  /** What the tester calls the page ("Edit Config screen"). */
  page: string;
  /** Module the URL, robustness and access cases join: the one that loads the record. */
  module: string;
  /** Module for the responsive cases. Default "Layout and accessibility". */
  layoutModule?: string;
  /** Who is logged in and where they start, shared by every baseline case. Defaults to the module's Setup. */
  setup: string;
  /** How the tester opens the page for one record, with {record} where the record goes ("Open the Orders list and choose Edit on order {record}"). */
  reach: string;
  /** A record that opens normally, with what makes it valid ("order ORD-1 with status Pending"). */
  record: string;
  /** A second record with different values, for the record-switching checks. */
  otherRecord: string;
  /** A record whose labels are the longest the data realistically holds, for the screen size checks. Defaults to `record`. */
  longRecord?: string;
  /** The ID part of the page URL the variants change ("configId"); leave out when the URL carries no ID. */
  idName?: string;
  /** A query parameter the page reads, for the invalid query variant. */
  queryName?: string;
  /** The request that loads the record, as the Network tab shows it ("GET /api/orders/{id}"). */
  request: string;
  /** The page's main interaction, for the screen size checks ("change the quantity in row 1 and open the Save dialog"). */
  mainAction: string;
  /** The error state the sources state for a page that can't load, word for word; leave out when they state none. */
  errorState?: string;
  /** A text field users type that the page shows, for the stored text check ("the order note"). */
  storedTextField?: string;
  /** An account without access to the page, for the no access check. */
  noAccessUser?: string;
  /** Which checks apply, by name; see CHECKS. */
  checks: string[];
}

export interface BaselineCase {
  prefix: string;
  module: string;
  scenario: string;
  objective: string;
  precondition: string;
  priority: string;
  technique: string;
  level: string;
  group: BaselineGroup;
  steps: { step: string; testData?: string; expected: string }[];
}

export type BaselineGroup = "url" | "layout" | "robustness" | "access";

/** The RTM row each group adds, as the standard words it. */
export const BASELINE_REQUIREMENTS: Record<BaselineGroup, { requirement: string; type: string }> = {
  url: { requirement: "The page copes with a URL it can't serve", type: "Functional" },
  layout: { requirement: "The page renders and works at each screen size the team tests on, and while the screen is freely resized", type: "Non-functional" },
  robustness: { requirement: "The page shows only the right record's data, whatever order its requests finish in, however the user arrives at it, and when a request fails", type: "Functional" },
  access: { requirement: "The page shows stored text as text, protects its data when the session has ended or the user lacks access, and changes nothing when it is a view-only page", type: "Non-functional (security)" },
};

export const BASELINE_SOURCE = "Team standard: web frontend baseline";

type Make = (s: Required<Pick<BaselineSpec, "layoutModule" | "longRecord">> & BaselineSpec) => Omit<BaselineCase, "level"> & { level?: string };

const fill = (template: string, record: string) => template.replace(/\{record\}/g, record);
// What must hold on a page that can't serve a URL when the sources state no behavior (standard, URL handling).
const cannotServe = (s: BaselineSpec) => s.errorState
  ? `The page shows ${s.errorState} instead of the form, with no values from ${s.record}`
  : `No blank page and no raw error text or stack trace; no values from ${s.record} are shown; a link or control leads back to a valid page`;

export const CHECKS: Record<string, Make> = {
  "malformed-id": (s) => ({
    prefix: "NEG", group: "url", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `${s.page} URL with a malformed ${s.idName ?? "ID"} is handled`,
    objective: `Proves the ${s.page} copes with a malformed ID in its URL instead of breaking or showing another record's data.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; the tester will note its ${s.page} URL from the address bar.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values; the address bar holds its URL` },
      { step: `Replace the ${s.idName ?? "ID"} in the address bar with abc123 and press Enter`, testData: `${s.idName ?? "ID"} = abc123`, expected: cannotServe(s) },
    ],
  }),
  "unknown-id": (s) => ({
    prefix: "NEG", group: "url", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `${s.page} URL with a well-formed but unknown ${s.idName ?? "ID"} is handled`,
    objective: `Proves the ${s.page} handles a valid-looking ID that matches no record.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; no record has the ID 00000000-0000-4000-8000-000000000000.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values; the address bar holds its URL` },
      { step: `Replace the ${s.idName ?? "ID"} in the address bar with a well-formed ID that matches no record and press Enter`, testData: `${s.idName ?? "ID"} = 00000000-0000-4000-8000-000000000000`, expected: cannotServe(s) },
    ],
  }),
  "unknown-path": (s) => ({
    prefix: "NEG", group: "url", module: s.module, technique: "Error Guessing", priority: "Low",
    scenario: `${s.page} URL with an unknown path segment is handled`,
    objective: `Proves a misspelled or extra path segment on the ${s.page} URL does not break the app.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; the tester changes only the last path segment of its URL.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values; the address bar holds its URL` },
      { step: "Add /xyz to the end of the URL in the address bar and press Enter", testData: "Path suffix /xyz", expected: cannotServe(s) },
    ],
  }),
  "invalid-query": (s) => ({
    prefix: "NEG", group: "url", module: s.module, technique: "Error Guessing", priority: "Low",
    scenario: `${s.page} URL with invalid ${s.queryName ?? "query"} values is handled`,
    objective: `Proves the ${s.page} copes with query values it can't use.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; its ${s.page} URL reads the ${s.queryName ?? "query"} parameter.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values` },
      { step: `Set ${s.queryName ?? "the query parameter"} to -1 in the address bar and press Enter`, testData: `${s.queryName ?? "query"}=-1`, expected: cannotServe(s) },
      { step: `Set ${s.queryName ?? "the query parameter"} to abc in the address bar and press Enter`, testData: `${s.queryName ?? "query"}=abc`, expected: cannotServe(s) },
    ],
  }),
  "switch-records": (s) => ({
    prefix: "FAIL", group: "robustness", module: s.module, technique: "Error Guessing", priority: "High",
    scenario: `Switching to another record before the first loads shows only the second`,
    objective: `Proves a slow response for one record never puts its data on another record's ${s.page}.`,
    precondition: `${s.setup}. ${cap(s.record)} and ${s.otherRecord} exist with different values; browser developer tools are open on the Network tab.`,
    steps: [
      { step: "Set network throttling to Slow 3G in the Network tab", testData: "Throttling: Slow 3G", expected: "The Network tab shows Slow 3G selected" },
      { step: fill(s.reach, s.record), testData: s.record, expected: `${s.request} for ${s.record} is pending; none of ${s.record}'s values are shown yet` },
      { step: `Before it finishes, go back and ${lower(fill(s.reach, s.otherRecord))}`, testData: s.otherRecord, expected: `A request for ${s.otherRecord} starts` },
      { step: "Wait until every request in the Network tab has finished, then set throttling back to No throttling", testData: "Throttling: No throttling", expected: `Only ${s.otherRecord}'s values, title and sections show; none of ${s.record}'s values appear, even after its response arrives` },
    ],
  }),
  "second-record": (s) => ({
    prefix: "FAIL", group: "robustness", module: s.module, technique: "State Transition", priority: "Normal",
    scenario: `Opening a second record after the first shows nothing left over`,
    objective: `Proves the ${s.page} clears the first record's data when a second record is opened.`,
    precondition: `${s.setup}. ${cap(s.record)} and ${s.otherRecord} exist with different values in every field.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values` },
      { step: `Go back, then ${lower(fill(s.reach, s.otherRecord))}`, testData: s.otherRecord, expected: `Only ${s.otherRecord}'s values show; no value, section or title from ${s.record} remains` },
    ],
  }),
  "loading": (s) => ({
    prefix: "FAIL", group: "robustness", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `Loading state shows no stale or partial data`,
    objective: `Proves the ${s.page} shows nothing that looks like record data while the record is still loading.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; browser developer tools are open on the Network tab with throttling set to Slow 3G.`,
    steps: [
      { step: fill(s.reach, s.record), testData: `${s.record}; throttling Slow 3G`, expected: `While ${s.request} is pending, a loading state shows and no empty, stale or partial values are shown as if they were the record` },
      { step: "Wait for the request to finish", testData: "None", expected: `The ${s.page} shows ${s.record}'s values` },
    ],
  }),
  "network-retry": (s) => ({
    prefix: "FAIL", group: "robustness", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `Network failure shows an error state and recovers once`,
    objective: `Proves a failed load shows an error state and that recovering shows the record once.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; browser developer tools are open on the Network tab.`,
    steps: [
      { step: "Set the Network tab to Offline", testData: "Network: Offline", expected: "The Network tab shows Offline selected" },
      { step: fill(s.reach, s.record), testData: s.record, expected: s.errorState ? `${cap(s.errorState)} shows instead of the content` : `An error state shows instead of the content; no blank page, no raw error text and no partial values` },
      { step: "Set the Network tab back to No throttling, then use the retry control, or reload the page if there is none", testData: "Network: No throttling", expected: `${cap(s.record)}'s values show once, with no duplicated sections or rows` },
    ],
  }),
  "refresh": (s) => ({
    prefix: "NEG", group: "robustness", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `Reloading the ${s.page} shows the same record`,
    objective: `Proves a browser reload on the ${s.page} keeps the tester on the same record.`,
    precondition: `${s.setup}. ${cap(s.record)} exists and has nothing unsaved on its ${s.page}.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values` },
      { step: "Reload the browser page", testData: "None", expected: `The ${s.page} shows ${s.record}'s values again` },
    ],
  }),
  "back": (s) => ({
    prefix: "NEG", group: "robustness", module: s.module, technique: "State Transition", priority: "Normal",
    scenario: `Browser Back from the ${s.page} returns to the previous page`,
    objective: `Proves the browser Back button leaves the ${s.page} for the page the tester came from.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; nothing is changed on its ${s.page} during this case.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values` },
      { step: "Press the browser Back button without changing anything", testData: "None", expected: "The page the tester came from shows, and no confirmation prompt appears" },
    ],
  }),
  "session": (s) => ({
    prefix: "SEC", group: "access", module: s.module, technique: "Error Guessing", priority: "High",
    scenario: `Ended session shows none of the record's data`,
    objective: `Proves the ${s.page} stops showing record data once the session has ended.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; the app is also open in a second browser tab with the same login.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: `The ${s.page} shows ${s.record}'s values` },
      { step: "Log out in the second tab", testData: "None", expected: "The second tab shows the login screen" },
      { step: "Return to the first tab and reload the page", testData: "None", expected: `None of ${s.record}'s values show, and the login screen or the app's session-ended state shows` },
    ],
  }),
  "stored-text": (s) => ({
    prefix: "SEC", group: "access", module: s.module, technique: "Error Guessing", priority: "High",
    scenario: `Stored markup in ${s.storedTextField ?? "a text field"} shows as plain text`,
    objective: `Proves text users typed is shown literally and never runs as markup or script.`,
    precondition: `${s.setup}. ${cap(s.record)} exists with ${s.storedTextField ?? "a stored text field"} set to the markup in Step Test Data.`,
    steps: [
      { step: fill(s.reach, s.record), testData: `${s.storedTextField ?? "Text"} = <b>bold</b><script>alert(1)</script>`, expected: "The characters <b>bold</b><script>alert(1)</script> show literally; nothing is bolded and no dialog appears" },
    ],
  }),
  "no-access": (s) => ({
    prefix: "SEC", group: "access", module: s.module, technique: "Decision Table", priority: "High",
    scenario: `${s.page} opened by URL without access shows no data`,
    objective: `Proves a user without access to the ${s.page} cannot see its data by opening the URL directly.`,
    precondition: `${s.noAccessUser ?? "An account without access to this page"} is available; ${s.record} exists and its ${s.page} URL was noted by a user with access.`,
    steps: [
      { step: `Log in as ${s.noAccessUser ?? "the account without access"} and open the noted ${s.page} URL`, testData: `URL of ${s.record}`, expected: `None of ${s.record}'s values show; an access denied state or a way back to a valid page shows` },
    ],
  }),
  "view-only": (s) => ({
    prefix: "SEC", group: "access", module: s.module, technique: "Error Guessing", priority: "Normal",
    scenario: `View-only ${s.page} sends no write request`,
    objective: `Proves the view-only ${s.page} changes nothing on the server.`,
    precondition: `${s.setup}. ${cap(s.record)} exists; browser developer tools are open on the Network tab, filtered to Fetch/XHR, with Preserve log on.`,
    steps: [
      { step: fill(s.reach, s.record), testData: s.record, expected: "No field can be edited and no save, delete or add control exists" },
      { step: "Use every control on the page, then leave it", testData: "None", expected: "The Network tab shows no POST, PUT, PATCH or DELETE request" },
    ],
  }),
  "responsive": (s) => ({
    prefix: "COMPAT", group: "layout", module: s.layoutModule, technique: "Equivalence Partitioning", priority: "Normal",
    scenario: `${s.page} at the team's laptop and iPad Air sizes`,
    objective: `Proves the ${s.page} renders and its main interaction completes at each screen size the team tests on.`,
    precondition: `${s.setup}. ${cap(s.longRecord)} exists, chosen because its labels are the longest the data holds.`,
    steps: [
      { step: `On the team laptop at 150% display scale with the browser maximized, ${lower(fill(s.reach, s.longRecord))} and ${s.mainAction}`, testData: "Laptop 1920 x 1200 at 150% scale (about 1280 x 800)", expected: layoutHolds },
      { step: `In the device toolbar choose iPad Air portrait, reload, and ${s.mainAction}`, testData: "iPad Air portrait 820 x 1180", expected: layoutHolds },
      { step: `Rotate to iPad Air landscape, reload, and ${s.mainAction}`, testData: "iPad Air landscape 1180 x 820", expected: layoutHolds },
    ],
  }),
  "resize": (s) => ({
    prefix: "COMPAT", group: "layout", module: s.layoutModule, technique: "Boundary Value Analysis", priority: "Low",
    scenario: `${s.page} while the screen is freely resized`,
    objective: `Proves the ${s.page} layout holds at every width between the laptop and iPad Air sizes, not only at the fixed sizes.`,
    precondition: `${s.setup}. ${cap(s.longRecord)} is open on the ${s.page}; the device toolbar is in Responsive mode at width 1280.`,
    steps: [
      { step: "Drag the width slowly from 1280 down to 820, pausing wherever the layout changes", testData: "Width 1280 to 820", expected: `${layoutHolds} at every width; the layout switches cleanly at each breakpoint without content jumping, overlapping or disappearing` },
      { step: "Drag the width back up from 820 to 1280", testData: "Width 820 to 1280", expected: "The layout returns to the laptop layout with every control visible and nothing overlapping" },
    ],
  }),
};

const layoutHolds = "No horizontal page scroll; wide tables scroll inside their own area with every column reachable; no overlapping or cut-off text; every control is visible and usable; dialogs fit the screen; the interaction completes";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** The baseline cases for a page, in the order the spec lists its checks. Unknown names and missing values throw. */
export function baselineCases(spec: BaselineSpec): BaselineCase[] {
  for (const key of ["page", "module", "setup", "reach", "record", "otherRecord", "request", "mainAction"] as const) {
    if (typeof spec?.[key] !== "string" || !spec[key].trim()) throw new Error(`baseline.${key} is required`);
  }
  if (!spec.reach.includes("{record}")) throw new Error("baseline.reach must contain {record}, where the record goes");
  if (!Array.isArray(spec.checks) || !spec.checks.length) throw new Error(`baseline.checks must list the checks that apply: ${Object.keys(CHECKS).join(", ")}`);
  const unknown = spec.checks.filter((c) => !CHECKS[c]);
  if (unknown.length) throw new Error(`Unknown baseline check(s): ${unknown.join(", ")}. Known: ${Object.keys(CHECKS).join(", ")}`);
  const needs: Record<string, keyof BaselineSpec> = { "malformed-id": "idName", "unknown-id": "idName", "invalid-query": "queryName", "stored-text": "storedTextField", "no-access": "noAccessUser" };
  for (const c of spec.checks) {
    const key = needs[c];
    if (key && !spec[key]) throw new Error(`baseline check "${c}" needs baseline.${key}`);
  }
  const full = { ...spec, setup: spec.setup.trim().replace(/[.;]\s*$/, ""), layoutModule: spec.layoutModule ?? "Layout and accessibility", longRecord: spec.longRecord ?? spec.record };
  return spec.checks.map((c) => ({ level: "UI", ...CHECKS[c](full) }));
}
