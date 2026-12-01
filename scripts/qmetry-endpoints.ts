/**
 * QMetry Test Management for Jira (QTM4J) Cloud Open API: the endpoints this repository uses, one typed
 * function each, grouped by resource as in the specification.
 *
 * Spec: https://app.swaggerhub.com/apis-docs/qmetry-ada/qtm4j_cloud/restapi (OpenAPI 3.0.1). Every
 * function names its method and path; request bodies use the spec's field names. Response types list
 * only the fields the scripts read, since the spec types most responses loosely.
 *
 * All calls go through one transport: `apiKey` header auth, a 60 second timeout, retries (reads on
 * network errors, 429 and 5xx; writes on 429 only, because the server did not process them), Retry-After,
 * and QTM_DEBUG=1 tracing that never prints the key. No dependencies: Node 22.18+ runs this directly.
 */

export const DEFAULT_BASE_URL = "https://qtmcloud.qmetry.com/rest/api/latest";
const PAGE = 100; // The spec's maximum for maxResults.
const PAGE_LIMIT = 500;
const MAX_ATTEMPTS = 4;

// ---------------------------------------------------------------------------
// Transport

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** Called per request, so a missing key fails at the first call rather than at import. */
  apiKey: () => string;
  debug?: (line: string) => void;
}

type Params = Record<string, string | number>;

export interface Client {
  request<T>(method: string, path: string, params?: Params, body?: unknown): Promise<T>;
}

export function createClient(opts: ClientOptions): Client {
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    async request<T>(method: string, path: string, params?: Params, body?: unknown): Promise<T> {
      const query = params ? "?" + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString() : "";
      const headers: Record<string, string> = { apiKey: opts.apiKey(), Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      // Search endpoints are POSTs that change nothing, so they retry like reads.
      const isRead = method === "GET" || path.endsWith("/search") || path === "/projects";

      for (let attempt = 1; ; attempt++) {
        const started = Date.now();
        let resp: Response;
        try {
          resp = await fetch(base + path + query, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(60_000),
          });
        } catch (err) {
          opts.debug?.(`[qtm] ${method} ${path} network error after ${Date.now() - started}ms (attempt ${attempt})`);
          if (isRead && attempt < MAX_ATTEMPTS) {
            await sleep(backoff(attempt));
            continue;
          }
          throw new ApiError(`${method} ${path} failed: ${(err as Error).message}`, 0);
        }
        opts.debug?.(`[qtm] ${method} ${path} ${resp.status} ${Date.now() - started}ms (attempt ${attempt})`);
        const raw = await resp.text();
        if (resp.ok) {
          if (!raw) return {} as T;
          try {
            return JSON.parse(raw) as T;
          } catch {
            return raw as unknown as T;
          }
        }
        // A write that failed any way other than 429 may have been applied, so it is never repeated
        // here; the push log's resume looks it up instead.
        const retryable = resp.status === 429 || (isRead && resp.status >= 500);
        if (retryable && attempt < MAX_ATTEMPTS) {
          await sleep(retryAfterMs(resp.headers.get("retry-after")) ?? backoff(attempt));
          continue;
        }
        throw new ApiError(`${method} ${path} returned HTTP ${resp.status}: ${raw.slice(0, 500)}`, resp.status);
      }
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with jitter, so several clients hitting the instance limit don't retry in step. */
function backoff(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}

/** Retry-After as seconds or an HTTP date, capped at a minute. */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 60_000) : undefined;
}

// ---------------------------------------------------------------------------
// Shapes

export interface Page<T> {
  data?: T[];
  total?: number;
}

export interface Named {
  id: number;
  name: string;
  isArchive?: boolean;
}

export interface FolderNode {
  id: number;
  name: string;
  children?: FolderNode[];
}

export type FolderType = "testcase" | "testcycle" | "testplan";

export interface Project {
  id: number;
  key: string;
  name: string;
  qmetryEnabled?: boolean;
}

/** `{ id, versionNo }`: how the spec refers to one version of a test case when linking. */
export interface CaseRef {
  id: string;
  versionNo: number;
}

export interface TestCaseSummary {
  id: string;
  key: string;
  summary: string;
  version?: { versionNo: number };
  folder?: { id: number; name: string } | null;
  status?: { name: string } | null;
  priority?: { name: string } | null;
  labels?: { id: number; name: string }[] | null;
  archived?: boolean;
}

export interface TestStep {
  id?: number;
  stepDetails?: string;
  testData?: string;
  expectedResult?: string;
}

/** Filter for POST /testcases/search (TestCaseFilterRequest). Only the fields the scripts use. */
export interface TestCaseFilter {
  projectId: number;
  key?: string;
  summary?: string;
  folderId?: number;
  withChild?: boolean;
  labels?: number[];
  requirementIds?: number[];
  searchText?: string;
  aiGenerated?: boolean;
}

/** Body for POST /testcases (Test Case Create Request Body). */
export interface CreateTestCase {
  projectId: number;
  folderId: number;
  summary: string;
  description?: string;
  precondition?: string;
  priority?: number;
  status?: number;
  labels?: number[];
  aiGenerated?: boolean;
  isAutomated?: boolean;
  steps?: { stepDetails: string; testData?: string; expectedResult: string }[];
}

export interface Created {
  id: string;
  key: string;
}

/** A case linked to a test cycle (POST /testcycles/{id}/testcases/search). */
export interface CycleCase {
  id: string;
  key?: string;
  testCycleTestCaseMapId?: number;
  testCaseExecutionId?: number | string;
}

/** One execution of a case in a cycle. Automated imports add their own, next to the manual one. */
export interface CaseExecution {
  testCaseExecutionId: number | string;
  isAutomated?: boolean;
  executionResult?: { name: string } | null;
  executed?: { executedOn?: string } | null;
}

export interface StepExecution {
  testStepExecutionId: number;
  testStepSeqNo: number;
  executionResult?: { name: string } | null;
}

/** A signed upload form from an attachments/url endpoint: POST `params` and the file to `endpoint_url`. */
export interface UploadForm {
  endpoint_url: string;
  params: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Paging

/** Pages through a search endpoint until it runs out. */
export async function pageAll<T>(client: Client, path: string, body: unknown, params: Params = {}): Promise<T[]> {
  const out: T[] = [];
  for (let page = 0; ; page++) {
    // A server that ignored startAt would otherwise return the same page forever.
    if (page >= PAGE_LIMIT) throw new ApiError(`${path} returned more than ${PAGE_LIMIT * PAGE} rows; paging looks broken`, 0);
    const resp = await client.request<Page<T>>("POST", path, { ...params, startAt: page * PAGE, maxResults: PAGE }, body);
    const data = resp.data ?? [];
    out.push(...data);
    if (data.length < PAGE || out.length >= (resp.total ?? 0)) break;
  }
  return out;
}

/** Pages through a GET list that takes startAt and maxResults as query parameters. */
async function pageAllGet<T>(client: Client, path: string, unwrap: (resp: any) => Page<T> = (r) => r): Promise<T[]> {
  const out: T[] = [];
  for (let page = 0; ; page++) {
    if (page >= PAGE_LIMIT) throw new ApiError(`${path} returned more than ${PAGE_LIMIT * PAGE} rows; paging looks broken`, 0);
    const resp = unwrap(await client.request<unknown>("GET", path, { startAt: page * PAGE, maxResults: PAGE }));
    const data = resp.data ?? [];
    out.push(...data);
    if (data.length < PAGE || out.length >= (resp.total ?? 0)) break;
  }
  return out;
}

/**
 * Posts a file to a signed upload form. The form points at QMetry's file store, not the Open API, so it
 * needs no apiKey; the signature in `params` authorizes this one file. Like every write, it is not retried.
 */
export async function uploadToForm(form: UploadForm, fileName: string, body: Uint8Array, contentType: string): Promise<void> {
  const data = new FormData();
  for (const [k, v] of Object.entries(form.params)) data.append(k, v);
  data.append("file", new Blob([new Uint8Array(body)], { type: contentType }), fileName);
  let resp: Response;
  try {
    resp = await fetch(form.endpoint_url, { method: "POST", body: data, signal: AbortSignal.timeout(120_000) });
  } catch (err) {
    throw new ApiError(`upload of ${fileName} failed: ${(err as Error).message}`, 0);
  }
  if (!resp.ok) throw new ApiError(`upload of ${fileName} returned HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`, resp.status);
}

/** Some list endpoints return a bare array, others `{ data: [...] }`. */
async function list<T>(client: Client, path: string): Promise<T[]> {
  const resp = await client.request<T[] | Page<T>>("GET", path);
  return Array.isArray(resp) ? resp : (resp.data ?? []);
}

// ---------------------------------------------------------------------------
// Endpoints

export function endpoints(client: Client) {
  const req = client.request.bind(client);
  const enc = encodeURIComponent;

  return {
    projects: {
      /** POST /projects: QMetry-enabled projects matching `search`. */
      search: (search: string, startAt = 0, maxResults = 100) =>
        req<Page<Project>>("POST", "/projects", { startAt, maxResults }, { search }),
      /** GET /projects/{projectId}/priorities */
      priorities: (projectId: number) => list<Named>(client, `/projects/${projectId}/priorities`),
      /** GET /projects/{projectId}/testcase-statuses */
      testCaseStatuses: (projectId: number) => list<Named>(client, `/projects/${projectId}/testcase-statuses`),
      /** GET /projects/{projectId}/testcycle-statuses */
      testCycleStatuses: (projectId: number) => list<Named>(client, `/projects/${projectId}/testcycle-statuses`),
      /** GET /projects/{projectId}/testplan-statuses */
      testPlanStatuses: (projectId: number) => list<Named>(client, `/projects/${projectId}/testplan-statuses`),
    },

    labels: {
      /** GET /projects/{projectId}/labels */
      list: (projectId: number) => list<Named>(client, `/projects/${projectId}/labels`),
      /** POST /projects/{projectId}/labels (CreateLabelRequest) */
      create: (projectId: number, name: string) => req<{ id: number }>("POST", `/projects/${projectId}/labels`, undefined, { name }),
    },

    folders: {
      /** GET /projects/{projectId}/{type}-folders: the folder tree. */
      tree: async (projectId: number, type: FolderType) => {
        const resp = await req<Page<FolderNode> | FolderNode[]>("GET", `/projects/${projectId}/${type}-folders`);
        return Array.isArray(resp) ? resp : (resp.data ?? []);
      },
      /** POST /projects/{projectId}/{type}-folders (FolderRequest). parentId -1 creates a root folder. */
      create: (projectId: number, type: FolderType, folderName: string, parentId: number) =>
        req<{ id: number; name?: string }>("POST", `/projects/${projectId}/${type}-folders`, undefined, { folderName, parentId }),
      /** DELETE /projects/{projectId}/{type}-folders/{folderId} */
      delete: (projectId: number, type: FolderType, folderId: number) =>
        req<unknown>("DELETE", `/projects/${projectId}/${type}-folders/${folderId}`),
    },

    testCases: {
      /** POST /testcases/search: one page. The response leaves out summary, folder and status unless `fields` names them. */
      search: (filter: TestCaseFilter, startAt = 0, maxResults = PAGE, fields?: string) =>
        req<Page<TestCaseSummary>>("POST", "/testcases/search", { startAt, maxResults, ...(fields ? { fields } : {}) }, { filter }),
      /** POST /testcases/search: every page. */
      searchAll: (filter: TestCaseFilter) => pageAll<TestCaseSummary>(client, "/testcases/search", { filter }),
      /** POST /testcases: creates a case with its steps in one call. */
      create: (body: CreateTestCase) =>
        req<Created & { versionNo?: number; warningMessage?: string[] }>("POST", "/testcases", undefined, body),
      /**
       * GET /testcases/{idOrKey}/versions/{no}. The case comes wrapped in `data`, and description,
       * precondition and labels are left out unless `fields` names them.
       */
      getVersion: async (idOrKey: string, versionNo: number) => {
        const resp = await req<{ data?: Record<string, unknown> } & Record<string, unknown>>("GET", `/testcases/${enc(idOrKey)}/versions/${versionNo}`,
          { fields: "key,summary,description,precondition,status,priority,folder,labels" });
        return resp.data ?? resp;
      },
      /** POST /testcases/{id}/versions/{no}/teststeps/search: every step. */
      steps: (id: string, versionNo: number) =>
        pageAll<TestStep>(client, `/testcases/${enc(id)}/versions/${versionNo}/teststeps/search`, {}),
      /** DELETE /testcases/{id} */
      delete: (id: string) => req<unknown>("DELETE", `/testcases/${enc(id)}`),
    },

    requirements: {
      /** POST /requirements/{id}/testcases/link: `issueId` is the numeric Jira issue ID, not the key. */
      linkTestCases: (issueId: number, testcases: CaseRef[]) =>
        req<unknown>("POST", `/requirements/${issueId}/testcases/link`, undefined, { testcases }),
    },

    testCycles: {
      /**
       * POST /testcycles/search: every page. `description` matches by "like"; `createdOn` is
       * "dd/MMM/yyyy,dd/MMM/yyyy". The response leaves out the description unless `fields` names it.
       */
      searchAll: (filter: { projectId: number; summary?: string; key?: string; description?: string; createdOn?: string; folderId?: number }, fields?: string) =>
        pageAll<Created & { summary: string; description?: string | null }>(client, "/testcycles/search", { filter }, fields ? { fields } : {}),
      /** POST /testcycles (CreateTestCycleRequest), linking cases in the same call. */
      create: (body: { projectId: number; summary: string; description?: string; folderId?: number; testCasesToLink?: { testCases: CaseRef[] } }) =>
        req<Created>("POST", "/testcycles", undefined, body),
      /** POST /testcycles/{id}/testcases/search: every linked case. */
      testCases: (cycleId: string) => pageAll<CycleCase>(client, `/testcycles/${enc(cycleId)}/testcases/search`, { filter: {} }),
      /** GET /testcycles/{id}/testcases/{testCycleTestCaseMapId}/executions: every execution of one linked case. */
      executions: (cycleId: string, mapId: number) =>
        pageAllGet<CaseExecution>(client, `/testcycles/${enc(cycleId)}/testcases/${mapId}/executions`, (r) => r.executions ?? {}),
      /** GET /testcycles/{id}/testcase-executions/{testCaseExecutionId}/teststeps: the step executions, in step order. */
      stepExecutions: (cycleId: string, testCaseExecutionId: number | string) =>
        pageAllGet<StepExecution>(client, `/testcycles/${enc(cycleId)}/testcase-executions/${testCaseExecutionId}/teststeps`),
      /** GET /testcycles/{id}/testcase-executions/attachments/url: a signed form for one file on a test case execution. */
      caseExecutionUploadForm: (cycleId: string, projectId: number, testcaseExecutionId: number | string, fileName: string) =>
        req<UploadForm>("GET", `/testcycles/${enc(cycleId)}/testcase-executions/attachments/url`, { projectId, fileName, testcaseExecutionId }),
      /** GET /testcycles/{id}/teststep-executions/attachments/url: a signed form for one file on a test step execution. */
      stepExecutionUploadForm: (cycleId: string, projectId: number, testStepExecutionId: number, fileName: string) =>
        req<UploadForm>("GET", `/testcycles/${enc(cycleId)}/teststep-executions/attachments/url`, { projectId, fileName, testStepExecutionId }),
      /** POST /testcycles/{id}/testcases (LinkTestCaseRequest) */
      linkTestCases: (cycleId: string, testCases: CaseRef[]) =>
        req<unknown>("POST", `/testcycles/${enc(cycleId)}/testcases`, undefined, { testCases }),
      /** POST /testcycles/{id}/requirements/link (LinkRequirementsRequest) */
      linkRequirements: (cycleId: string, requirementIds: number[]) =>
        req<unknown>("POST", `/testcycles/${enc(cycleId)}/requirements/link`, undefined, { requirementIds }),
      /** DELETE /testcycles/{id} */
      delete: (cycleId: string) => req<unknown>("DELETE", `/testcycles/${enc(cycleId)}`),
      /** GET /testcycles/{id}/comments: every page. */
      comments: async (cycleId: string) => {
        const out: { id: number; comment: string }[] = [];
        for (let startAt = 0; startAt < PAGE_LIMIT * PAGE; startAt += PAGE) {
          const resp = await req<Page<{ id: number; comment: string }>>("GET", `/testcycles/${enc(cycleId)}/comments`, { startAt, maxResults: PAGE });
          const data = resp.data ?? [];
          out.push(...data);
          if (data.length < PAGE || out.length >= (resp.total ?? 0)) break;
        }
        return out;
      },
      /** POST /testcycles/{id}/comments (TestCycleCommentsRequest) */
      addComment: (cycleId: string, comment: string) =>
        req<unknown>("POST", `/testcycles/${enc(cycleId)}/comments`, undefined, { comments: [comment] }),
    },

    testPlans: {
      /** POST /testplans/search: every page. */
      searchAll: (filter: { projectId: number; summary?: string }) =>
        pageAll<Created & { summary: string; status?: { name: string } }>(client, "/testplans/search", { filter }),
      /** POST /testplans (TestPlanRequest) */
      create: (body: { projectId: number; summary: string; description?: string }) => req<Created>("POST", "/testplans", undefined, body),
      /** PUT /testplans/{id}/testcycles (TestPlanLinkTestCyclesRequest) */
      linkTestCycles: (planId: string, testcycleIds: string[]) =>
        req<unknown>("PUT", `/testplans/${enc(planId)}/testcycles`, undefined, { testcycleIds }),
      /** DELETE /testplans/{id}/testcycles (TestPlanUnlinkTestCyclesRequest). There is no /unlink route. */
      unlinkTestCycles: (planId: string, testcycleIds: string[]) =>
        req<unknown>("DELETE", `/testplans/${enc(planId)}/testcycles`, undefined, { testcycleIds }),
      /** DELETE /testplans/{id} */
      delete: (planId: string) => req<unknown>("DELETE", `/testplans/${enc(planId)}`),
    },
  };
}

export type QMetry = ReturnType<typeof endpoints>;
