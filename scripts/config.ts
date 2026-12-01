/**
 * Reads qa.config.json, the per-team settings shared by the scripts, agent, commands and skills.
 *
 * The file is created from qa.config.example.json (by /qa-setup, or by copying it), and
 * qa.config.schema.json is the definition of what it may contain: the allowed keys and required
 * sections below are read from the schema, so the two can't drift apart. The value checks here
 * mirror the schema's types and patterns.
 *
 * Secrets never live here: the QMetry tokens come from .env. Every value has a default, so a
 * missing config file is not fatal for read-only commands, but `doctor` reports it.
 * No dependencies: Node 22.18+ runs this TypeScript file directly.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = join(REPO_ROOT, "qa.config.json");
export const SCHEMA_FILE = join(REPO_ROOT, "qa.config.schema.json");

/**
 * Loads .env.<ENV> then .env from the repo root into process.env and returns the ENV name.
 * A value already set (shell, CI, the first file) is never overridden, so .env.<ENV> wins over .env.
 * ENV itself comes from the shell, else from .env, else "dev". Values are never printed.
 */
export function loadEnvFiles(): string {
  const base = join(REPO_ROOT, ".env");
  const fromFile = existsSync(base) ? parseEnv(readFileSync(base, "utf8")).ENV : undefined;
  const env = (process.env.ENV || fromFile || "dev").trim();
  for (const file of [join(REPO_ROOT, `.env.${env}`), base]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
  process.env.ENV = env;
  return env;
}

export interface QaConfig {
  team: { name: string; documentRole: string };
  jira: { site: string; projectKey: string };
  qmetry: {
    baseUrl: string;
    projectKey: string;
    priorityMap: Record<string, string>;
    caseStatus: string | null;
    labels: boolean;
    mainFolder: string | null;
    /** Sets QMetry's aiGenerated flag on pushed cases, so AI-drafted cases stay identifiable. */
    markAiGenerated: boolean;
  };
  testCases: { defaultTier: "smoke" | "critical" | "full" };
  /** API test automation (api-automation/). null when the section is absent. */
  api: ApiConfig | null;
}

/**
 * String values in the api section may hold {{env.NAME}} (read from .env at run time) and, in the
 * login request, {{user.id}} / {{user.password}}. Hosts and secrets therefore stay in .env.
 */
export interface ApiLayer {
  baseUrl: string;
  headers: Record<string, string>;
  /** "session": calls carry the session from `login`; "none": headers only. */
  auth: "session" | "none";
}

export type ApiSession = { type: "cookie"; name: string } | { type: "bearer"; tokenPath: string };

export interface ApiLogin {
  layer: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  session: ApiSession;
  /** Dot path in the login response body to the user's id, or null. */
  userIdPath: string | null;
}

/** Field names of the response envelope, e.g. { status: "error", error_code, message, data, details }. */
export interface ApiEnvelope {
  status: string;
  success: string;
  error: string;
  errorCode: string;
  message: string;
  data: string;
  details: string;
}

/**
 * The PostgreSQL database tests read and seed (api-automation/core/db.ts). Values are usually
 * {{env.DB_*}}; the password must be. feature.json "database" overrides `database` for one ticket.
 */
export interface ApiDb {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  schema: string;
  /** "require": encrypted, certificate not checked; "verify": checked against `sslCa`; "off": plain. */
  ssl: "require" | "verify" | "off";
  /** Path of the CA bundle for "verify", usually {{env.DB_SSL_CA}}. */
  sslCa: string | null;
}

export interface ApiConfig {
  /** ENV names where tests may create or change data. Never include production. */
  writeEnvs: string[];
  layers: Record<string, ApiLayer>;
  login: ApiLogin | null;
  /** Test users by name; `default` is the one tests log in as. */
  users: Record<string, { id: string; password: string }>;
  envelope: ApiEnvelope;
  /** null when tests don't use a database. */
  db: ApiDb | null;
}

const DEFAULT_ENVELOPE: ApiEnvelope = {
  status: "status", success: "success", error: "error", errorCode: "error_code", message: "message", data: "data", details: "details",
};

export const DEFAULT_QMETRY_BASE_URL = "https://qtmcloud.qmetry.com/rest/api/latest";
const PLACEHOLDER_SITE = "your-site.atlassian.net";
const PLACEHOLDER_KEY = "PROJ";
const KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const TIERS = ["smoke", "critical", "full"];

const DEFAULTS: QaConfig = {
  team: { name: "Your team", documentRole: "Developers" },
  jira: { site: PLACEHOLDER_SITE, projectKey: PLACEHOLDER_KEY },
  qmetry: {
    baseUrl: DEFAULT_QMETRY_BASE_URL,
    projectKey: PLACEHOLDER_KEY,
    priorityMap: { High: "High", Normal: "Medium", Low: "Low" },
    caseStatus: null,
    labels: true,
    mainFolder: null,
    markAiGenerated: true,
  },
  testCases: { defaultTier: "critical" },
  api: null,
};

export interface ConfigResult {
  config: QaConfig;
  file: string;
  exists: boolean;
  /** Problems that make the file unusable as written. */
  errors: string[];
  /** Values still on their shipped placeholder, or worth a second look. */
  warnings: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readSection(raw: Record<string, unknown>, name: string, errors: string[]): Record<string, unknown> {
  const value = raw[name];
  if (value === undefined) return {};
  if (!isObject(value)) {
    errors.push(`"${name}" must be an object`);
    return {};
  }
  return value;
}

function str(section: Record<string, unknown>, key: string, path: string, fallback: string, errors: string[]): string {
  const v = section[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string" || !v.trim()) {
    errors.push(`"${path}" must be a non-empty string`);
    return fallback;
  }
  return v.trim();
}

function nullableStr(section: Record<string, unknown>, key: string, path: string, errors: string[]): string | null {
  const v = section[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v.trim()) {
    errors.push(`"${path}" must be a non-empty string or null`);
    return null;
  }
  return v.trim();
}

function bool(section: Record<string, unknown>, key: string, path: string, fallback: boolean, errors: string[]): boolean {
  const v = section[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") {
    errors.push(`"${path}" must be true or false`);
    return fallback;
  }
  return v;
}

function stringMap(v: unknown, path: string, errors: string[]): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) {
    errors.push(`"${path}" must be an object of name to string`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string") errors.push(`"${path}.${k}" must be a string`);
    else out[k] = x;
  }
  return out;
}

const ENV_REF = /\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\s*(?:number|boolean)\s*)?\}\}/g;

/** Every {{env.NAME}} the api section refers to, so doctor can check they are set. */
export function apiEnvRefs(api: ApiConfig): string[] {
  const names = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") for (const m of v.matchAll(ENV_REF)) names.add(m[1]);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) Object.values(v).forEach(walk);
  };
  walk(api);
  return [...names].sort();
}

function readApi(raw: unknown, errors: string[], warnings: string[]): ApiConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) {
    errors.push('"api" must be an object');
    return null;
  }

  const writeEnvs: string[] = [];
  if (raw.writeEnvs !== undefined) {
    if (!Array.isArray(raw.writeEnvs) || raw.writeEnvs.some((e) => typeof e !== "string" || !e.trim())) {
      errors.push('"api.writeEnvs" must be a list of ENV names, e.g. ["dev"]');
    } else {
      writeEnvs.push(...raw.writeEnvs.map((e: string) => e.trim()));
    }
  }
  if (writeEnvs.some((e) => /^prod/i.test(e))) errors.push('"api.writeEnvs" must never include production');

  const layers: Record<string, ApiLayer> = {};
  if (!isObject(raw.layers) || !Object.keys(raw.layers).length) {
    errors.push('"api.layers" must name at least one layer, e.g. { "main": { "baseUrl": "{{env.API_BASE_URL}}" } }');
  } else {
    for (const [name, def] of Object.entries(raw.layers)) {
      const path = `api.layers.${name}`;
      if (!isObject(def)) {
        errors.push(`"${path}" must be an object`);
        continue;
      }
      const auth = def.auth ?? "session";
      if (auth !== "session" && auth !== "none") errors.push(`"${path}.auth" must be "session" or "none"`);
      layers[name] = {
        baseUrl: str(def, "baseUrl", `${path}.baseUrl`, "", errors),
        headers: stringMap(def.headers, `${path}.headers`, errors),
        auth: auth === "none" ? "none" : "session",
      };
      if (!def.baseUrl) errors.push(`"${path}.baseUrl" is required`);
    }
  }

  let login: ApiLogin | null = null;
  if (isObject(raw.login)) {
    const l = raw.login;
    const layer = str(l, "layer", "api.login.layer", Object.keys(layers)[0] ?? "", errors);
    if (!layers[layer]) errors.push(`"api.login.layer" names "${layer}", which is not in api.layers`);
    const s = l.session;
    let session: ApiSession = { type: "cookie", name: "session" };
    if (!isObject(s) || (s.type !== "cookie" && s.type !== "bearer")) {
      errors.push('"api.login.session" must be { "type": "cookie", "name": "<cookie>" } or { "type": "bearer", "tokenPath": "data.token" }');
    } else if (s.type === "cookie") {
      session = { type: "cookie", name: str(s, "name", "api.login.session.name", "", errors) };
    } else {
      session = { type: "bearer", tokenPath: str(s, "tokenPath", "api.login.session.tokenPath", "", errors) };
    }
    if (l.body !== undefined && !isObject(l.body)) errors.push('"api.login.body" must be an object');
    login = {
      layer,
      method: str(l, "method", "api.login.method", "POST", errors).toUpperCase(),
      path: str(l, "path", "api.login.path", "", errors),
      headers: stringMap(l.headers, "api.login.headers", errors),
      body: isObject(l.body) ? l.body : {},
      session,
      userIdPath: nullableStr(l, "userIdPath", "api.login.userIdPath", errors),
    };
    if (!l.path) errors.push('"api.login.path" is required');
  } else if (raw.login !== undefined && raw.login !== null) {
    errors.push('"api.login" must be an object or null');
  }
  if (!login && Object.values(layers).some((x) => x.auth === "session")) {
    errors.push('"api.login" is required when a layer has "auth": "session"');
  }

  const users: Record<string, { id: string; password: string }> = {};
  if (raw.users !== undefined) {
    if (!isObject(raw.users)) errors.push('"api.users" must be an object of user name to { id, password }');
    else {
      for (const [name, u] of Object.entries(raw.users)) {
        if (!isObject(u)) {
          errors.push(`"api.users.${name}" must be { "id": ..., "password": ... }`);
          continue;
        }
        users[name] = { id: str(u, "id", `api.users.${name}.id`, "", errors), password: str(u, "password", `api.users.${name}.password`, "", errors) };
      }
    }
  }
  if (login && !users.default) errors.push('"api.users.default" is required when "api.login" is set');
  for (const [name, u] of Object.entries(users)) {
    if (!/\{\{\s*env\./.test(u.password)) errors.push(`"api.users.${name}.password" must be a {{env.NAME}} reference; passwords never go in qa.config.json`);
  }

  const envelope: ApiEnvelope = { ...DEFAULT_ENVELOPE };
  if (raw.envelope !== undefined) {
    const e = stringMap(raw.envelope, "api.envelope", errors);
    for (const key of Object.keys(e)) {
      if (key in DEFAULT_ENVELOPE) envelope[key as keyof ApiEnvelope] = e[key];
      else errors.push(`"api.envelope.${key}" is not a setting; use ${Object.keys(DEFAULT_ENVELOPE).join(", ")}`);
    }
  }

  let db: ApiDb | null = null;
  if (isObject(raw.db)) {
    const d = raw.db;
    const ssl = d.ssl ?? "require";
    if (ssl !== "require" && ssl !== "verify" && ssl !== "off") errors.push('"api.db.ssl" must be "require", "verify" or "off"');
    db = {
      host: str(d, "host", "api.db.host", "", errors),
      port: str(d, "port", "api.db.port", "5432", errors),
      user: str(d, "user", "api.db.user", "", errors),
      password: str(d, "password", "api.db.password", "", errors),
      database: str(d, "database", "api.db.database", "", errors),
      schema: str(d, "schema", "api.db.schema", "public", errors),
      ssl: ssl === "verify" || ssl === "off" ? ssl : "require",
      sslCa: nullableStr(d, "sslCa", "api.db.sslCa", errors),
    };
    for (const key of ["host", "user", "password", "database"] as const) {
      if (!d[key]) errors.push(`"api.db.${key}" is required`);
    }
    if (!/\{\{\s*env\./.test(db.password)) errors.push('"api.db.password" must be a {{env.NAME}} reference; passwords never go in qa.config.json');
    if (db.ssl === "verify" && !db.sslCa) errors.push('"api.db.sslCa" is required when "api.db.ssl" is "verify"');
  } else if (raw.db !== undefined && raw.db !== null) {
    errors.push('"api.db" must be an object or null');
  }

  if (!writeEnvs.length) warnings.push('"api.writeEnvs" is empty, so API tests that create or change data are skipped everywhere');
  return { writeEnvs, layers, login, users, envelope, db };
}

interface SchemaShape {
  properties: Record<string, unknown>;
  required: string[];
  sectionKeys: Record<string, string[]>;
}

/** The parts of qa.config.schema.json the loader enforces: top-level keys, required sections, keys per section. */
function readSchema(errors: string[]): SchemaShape {
  try {
    const s = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as { properties?: Record<string, { properties?: Record<string, unknown> }>; required?: string[] };
    const properties = s.properties ?? {};
    const sectionKeys: Record<string, string[]> = {};
    for (const [name, def] of Object.entries(properties)) {
      if (def && typeof def === "object" && def.properties) sectionKeys[name] = Object.keys(def.properties);
    }
    return { properties, required: s.required ?? [], sectionKeys };
  } catch (err) {
    errors.push(`qa.config.schema.json could not be read: ${(err as Error).message}`);
    return { properties: {}, required: [], sectionKeys: {} };
  }
}

/** Loads and validates the config, reporting problems instead of throwing. */
export function loadConfig(): ConfigResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(CONFIG_FILE)) {
    return {
      config: DEFAULTS,
      file: CONFIG_FILE,
      exists: false,
      errors: [`qa.config.json not found at ${CONFIG_FILE}. Run /qa-setup in Claude Code to create it, or copy qa.config.example.json and fill it in.`],
      warnings,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch (err) {
    return { config: DEFAULTS, file: CONFIG_FILE, exists: true, errors: [`qa.config.json is not valid JSON: ${(err as Error).message}`], warnings };
  }
  if (!isObject(raw)) {
    return { config: DEFAULTS, file: CONFIG_FILE, exists: true, errors: ["qa.config.json must contain a JSON object"], warnings };
  }

  // Allowed keys and required sections come from the schema, the one definition of the file.
  const schema = readSchema(errors);
  for (const key of Object.keys(raw)) {
    if (!(key in schema.properties)) errors.push(`"${key}" is not a setting in qa.config.schema.json`);
  }
  for (const key of schema.required) {
    if (raw[key] === undefined) errors.push(`"${key}" is required (see qa.config.example.json)`);
  }
  for (const [section, allowed] of Object.entries(schema.sectionKeys)) {
    const value = raw[section];
    if (!isObject(value)) continue;
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) errors.push(`"${section}.${key}" is not a setting in qa.config.schema.json; check the spelling`);
    }
  }

  const team = readSection(raw, "team", errors);
  const jira = readSection(raw, "jira", errors);
  const qmetry = readSection(raw, "qmetry", errors);
  const testCases = readSection(raw, "testCases", errors);

  const jiraKey = str(jira, "projectKey", "jira.projectKey", DEFAULTS.jira.projectKey, errors).toUpperCase();
  if (!KEY_RE.test(jiraKey)) errors.push(`"jira.projectKey" must look like a Jira project key (PROJ), got "${jiraKey}"`);
  const site = str(jira, "site", "jira.site", DEFAULTS.jira.site, errors).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9.-]+$/.test(site)) errors.push(`"jira.site" must be a host like your-site.atlassian.net, got "${site}"`);

  const qmetryKey = str(qmetry, "projectKey", "qmetry.projectKey", jiraKey, errors).toUpperCase();
  if (!KEY_RE.test(qmetryKey)) errors.push(`"qmetry.projectKey" must look like a project key (PROJ), got "${qmetryKey}"`);

  const baseUrl = str(qmetry, "baseUrl", "qmetry.baseUrl", DEFAULTS.qmetry.baseUrl, errors).replace(/\/+$/, "");
  if (!/^https:\/\/[^\s]+$/.test(baseUrl)) errors.push(`"qmetry.baseUrl" must be an https URL, got "${baseUrl}"`);

  const priorityMap: Record<string, string> = { ...DEFAULTS.qmetry.priorityMap };
  const rawMap = qmetry.priorityMap;
  if (rawMap !== undefined && rawMap !== null) {
    if (!isObject(rawMap)) {
      errors.push('"qmetry.priorityMap" must be an object of CSV name to QMetry name');
    } else {
      for (const [from, to] of Object.entries(rawMap)) {
        if (typeof to !== "string" || !to.trim()) errors.push(`"qmetry.priorityMap.${from}" must be a non-empty string`);
        else priorityMap[from] = to.trim();
      }
    }
  }
  for (const csvName of ["High", "Normal", "Low"]) {
    if (!priorityMap[csvName]) warnings.push(`"qmetry.priorityMap" has no entry for the CSV priority "${csvName}"; the name is used as is`);
  }

  const tier = str(testCases, "defaultTier", "testCases.defaultTier", DEFAULTS.testCases.defaultTier, errors).toLowerCase();
  if (!TIERS.includes(tier)) errors.push(`"testCases.defaultTier" must be one of ${TIERS.join(", ")}, got "${tier}"`);

  if (site === PLACEHOLDER_SITE) warnings.push(`"jira.site" is still the placeholder ${PLACEHOLDER_SITE}`);
  if (jiraKey === PLACEHOLDER_KEY) warnings.push(`"jira.projectKey" is still the placeholder ${PLACEHOLDER_KEY}`);
  if (qmetryKey === PLACEHOLDER_KEY) warnings.push(`"qmetry.projectKey" is still the placeholder ${PLACEHOLDER_KEY}`);

  const config: QaConfig = {
    team: {
      name: str(team, "name", "team.name", DEFAULTS.team.name, errors),
      documentRole: str(team, "documentRole", "team.documentRole", DEFAULTS.team.documentRole, errors),
    },
    jira: { site, projectKey: jiraKey },
    qmetry: {
      baseUrl,
      projectKey: qmetryKey,
      priorityMap,
      caseStatus: nullableStr(qmetry, "caseStatus", "qmetry.caseStatus", errors),
      labels: bool(qmetry, "labels", "qmetry.labels", DEFAULTS.qmetry.labels, errors),
      mainFolder: nullableStr(qmetry, "mainFolder", "qmetry.mainFolder", errors),
      markAiGenerated: bool(qmetry, "markAiGenerated", "qmetry.markAiGenerated", DEFAULTS.qmetry.markAiGenerated, errors),
    },
    testCases: { defaultTier: tier as QaConfig["testCases"]["defaultTier"] },
    api: readApi(raw.api, errors, warnings),
  };

  return { config, file: CONFIG_FILE, exists: true, errors, warnings };
}

/** The config for normal use: exits with a clear message when the file cannot be used. */
export function requireConfig(): QaConfig {
  const result = loadConfig();
  if (result.errors.length) {
    console.error(JSON.stringify({ error: "qa.config.json is not usable", problems: result.errors, file: result.file }));
    process.exit(2);
  }
  return result.config;
}
