// The ranges and defaults both halves of the bundle agree on.
//
// broker.mjs clamps what it reads (environment, config file) with these values;
// index.js refuses to write a value the settings page should never produce.
// Keeping one copy means the two cannot drift into "the page says 1-8, the
// broker accepts 1-4".
//
// client.js is a browser script shipped to the Host and cannot import this
// module, so its own copy of the same numbers (MAX_SLOTS, APPROVAL_TIMEOUT)
// has to be kept in step by hand.

import { AGENT_IDS as REGISTERED_AGENT_IDS, DEFAULT_AGENT_IDS } from "./agents/index.mjs";

/** Slot count: how many tasks (each one CLI process) may run at once. */
export const LIMITS = { minSlots: 1, maxSlots: 8, defaultSlots: 3 };

/**
 * The Agent CLIs this build can drive, and what `agents` defaults to.
 *
 * The list is the registry's, not a copy: a CLI that is not in lib/agents/ must
 * not be accepted by the config either, or a task would be dispatched to an
 * adapter that does not exist.
 */
export const AGENT_IDS = [...REGISTERED_AGENT_IDS];
export const DEFAULT_AGENTS = [...DEFAULT_AGENT_IDS];

/** Approval timeout in seconds: how long a parked command waits for a person. */
export const APPROVAL_TIMEOUT = { minSec: 30, maxSec: 1800, defaultSec: 180 };

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// AnySearch: the optional external search entrance handed to a worker.
//
// Like TDAI, this section is written in full by the settings page and re-read on
// every delegation/request. Its API address is HTTPS-only on purpose: the real
// key is sent to that address, so a plain-HTTP endpoint would leak it on the
// wire. Tests that need a fake upstream still use a local HTTPS stub.
// ---------------------------------------------------------------------------

/** Editable AnySearch keys, in the order the settings page shows them. */
export const ANYSEARCH_FIELDS = ["apiUrl", "apiKey", "maxResults", "maxSearchesPerTask"];

export const ANYSEARCH_LIMITS = {
  maxResults: { min: 1, max: 10, default: 5 },
  maxSearchesPerTask: { min: 1, max: 20, default: 5 },
};

/**
 * Defaults for a section that has never been written.
 *
 * `enabled` starts false and `apiKey` is empty: turning search on is a deliberate
 * choice, and the page must not invent a credential. The call/result caps match
 * the approved defaults (5 searches per task per round, 5 results per search).
 */
export const ANYSEARCH_DEFAULTS = {
  enabled: false,
  apiUrl: "https://api.anysearch.com",
  apiKey: "",
  maxResults: 5,
  maxSearchesPerTask: 5,
};

export const ANYSEARCH_REQUIRED = ["apiUrl", "apiKey"];

/** Parse an https:// URL that does not carry credentials. */
export function isHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return (
      parsed.protocol === "https:" &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function normalizeCount(raw, range) {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isInteger(value)) return range.default;
  return Math.min(range.max, Math.max(range.min, value));
}

/**
 * Resolve an `anysearch` section into the values the broker uses.
 *
 * Never throws: this runs on task/request paths, and a broken section must
 * degrade to "not ready" rather than fail a delegation. `missing` names the
 * blank required fields; callers must also check `isHttpsUrl(apiUrl)` because a
 * hand-edited non-HTTPS address is unusable even though it is not blank.
 */
export function normalizeAnySearch(raw) {
  const value = { ...ANYSEARCH_DEFAULTS };
  if (isPlainObject(raw)) {
    value.enabled = raw.enabled === true;
    if (typeof raw.apiUrl === "string") {
      value.apiUrl = raw.apiUrl.trim().replace(/\/+$/, "");
    }
    if (typeof raw.apiKey === "string") value.apiKey = raw.apiKey.trim();
    value.maxResults = normalizeCount(raw.maxResults, ANYSEARCH_LIMITS.maxResults);
    value.maxSearchesPerTask = normalizeCount(raw.maxSearchesPerTask, ANYSEARCH_LIMITS.maxSearchesPerTask);
  }
  const missing = ANYSEARCH_REQUIRED.filter((key) => !value[key]);
  return { ...value, missing };
}

/**
 * Validate what the settings page posts as `anysearch`.
 *
 * Types/ranges are refused even while the switch is off, so a bad value can
 * never sit in the file waiting for a later toggle. HTTPS is the only accepted
 * scheme for `apiUrl`. A refused request leaves the file untouched because the
 * caller writes only after this returns `value`.
 */
export function validateAnySearchInput(raw) {
  if (!isPlainObject(raw)) return { error: "anysearch 必须是对象" };
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return { error: "anysearch.enabled 必须是布尔值" };
  }
  if (raw.apiUrl !== undefined && typeof raw.apiUrl !== "string") {
    return { error: "anysearch.apiUrl 必须是字符串" };
  }
  if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") {
    return { error: "anysearch.apiKey 必须是字符串" };
  }
  for (const [key, range] of [
    ["maxResults", ANYSEARCH_LIMITS.maxResults],
    ["maxSearchesPerTask", ANYSEARCH_LIMITS.maxSearchesPerTask],
  ]) {
    if (raw[key] === undefined) continue;
    if (!(Number.isInteger(raw[key]) && raw[key] >= range.min && raw[key] <= range.max)) {
      return { error: `anysearch.${key} 必须是 ${range.min}–${range.max} 之间的整数` };
    }
  }
  const apiUrl = typeof raw.apiUrl === "string" ? raw.apiUrl.trim().replace(/\/+$/, "") : "";
  if (apiUrl && !isHttpsUrl(apiUrl)) {
    return { error: "anysearch.apiUrl 必须是 https:// 地址" };
  }
  const value = normalizeAnySearch(raw);
  if (value.enabled) {
    if (!value.apiUrl) return { error: "启用 AnySearch 前必须填写：apiUrl" };
    if (!isHttpsUrl(value.apiUrl)) return { error: "anysearch.apiUrl 必须是 https:// 地址" };
    if (!value.apiKey) return { error: "启用 AnySearch 前必须填写：apiKey" };
  }
  const { missing, ...settings } = value;
  return { value: settings };
}

function normalizeEnabled(list) {
  if (!Array.isArray(list)) return { error: "agents.enabled 必须是字符串数组，例如 [\"codebuddy\"]" };
  const enabled = [];
  for (const item of list) {
    const id = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!id) return { error: "agents.enabled 里的每一项都必须是非空字符串" };
    if (!AGENT_IDS.includes(id)) {
      return { error: `未知的 Agent ${JSON.stringify(item)}；可选值：${AGENT_IDS.join("、")}` };
    }
    if (!enabled.includes(id)) enabled.push(id);
  }
  if (!enabled.length) return { error: "至少选择一个 Agent CLI（agents.enabled 不能为空）" };
  return { enabled };
}

// ---------------------------------------------------------------------------
// TDAI: memory, skills and the knowledge entry points handed to a worker.
//
// Unlike `agents`, this section is written by the settings page in full — every
// value below has an input there except `enabled`, which is a switch. The
// broker only reads it, and re-reads it per delegation (see liveTdai), because
// the page writes while the broker keeps running.
// ---------------------------------------------------------------------------

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** The editable TDAI keys, in the order the settings page shows them. */
export const TDAI_FIELDS = [
  "knowledgeUrl",
  "memoryUrl",
  "apiKey",
  "serviceId",
  "userId",
  "teamId",
  "agentId",
];

/**
 * Defaults for a TDAI section that has never been written.
 *
 * The two addresses point at the local install because that is what every
 * deployment of this bundle talks to; the three identity ids stay empty, because
 * they name one person's team and cannot be guessed. An explicitly cleared
 * field stays cleared — the defaults only fill what was never set.
 *
 * `enabled` is false on purpose: injection changes every delegation envelope, so
 * it is something a person turns on after checking the addresses — not a side
 * effect of upgrading.
 */
export const TDAI_DEFAULTS = {
  enabled: false,
  knowledgeUrl: "http://127.0.0.1:8424/v3",
  memoryUrl: "http://127.0.0.1:8420/v3",
  apiKey: "local",
  serviceId: "default",
  userId: "",
  teamId: "",
  agentId: "",
};

/**
 * What must be filled before TDAI may be switched on.
 *
 * `knowledgeUrl` is deliberately absent: a deployment that only uses memory and
 * skills is legitimate, and then the knowledge sections simply do not render.
 * `apiKey` and `serviceId` are listed too even though they have defaults — the
 * page lets them be edited, and an emptied field falls back to the default
 * rather than reaching the broker blank.
 */
export const TDAI_REQUIRED = ["memoryUrl", "apiKey", "serviceId", "userId", "teamId", "agentId"];

/**
 * Resolve a `tdai` section into the values the broker uses.
 *
 * Never throws: this runs on the task path, and a broken section must degrade to
 * "not injected" rather than fail a delegation. `missing` names what is still
 * blank, so the caller can decide between "off" and "half configured".
 */
export function normalizeTdai(raw) {
  const value = { ...TDAI_DEFAULTS };
  if (isPlainObject(raw)) {
    for (const key of TDAI_FIELDS) {
      const field = raw[key];
      if (typeof field !== "string") continue;
      const text = field.trim();
      value[key] = key.endsWith("Url") ? text.replace(/\/+$/, "") : text;
    }
    value.enabled = raw.enabled === true;
  }
  if (!value.apiKey) value.apiKey = TDAI_DEFAULTS.apiKey;
  if (!value.serviceId) value.serviceId = TDAI_DEFAULTS.serviceId;
  const missing = TDAI_REQUIRED.filter((key) => !value[key]);
  return { ...value, missing };
}

/**
 * Validate what the settings page posts as `tdai`.
 *
 * The page owns the whole section now, so this accepts the full shape and
 * refuses anything the broker would have to guess about. A refused request must
 * leave the file untouched — the caller writes only after this returns `value`.
 */
export function validateTdaiInput(raw) {
  if (!isPlainObject(raw)) return { error: "tdai 必须是对象" };
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return { error: "tdai.enabled 必须是布尔值" };
  }
  for (const key of TDAI_FIELDS) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") {
      return { error: `tdai.${key} 必须是字符串` };
    }
  }
  for (const key of ["knowledgeUrl", "memoryUrl"]) {
    const text = typeof raw[key] === "string" ? raw[key].trim().replace(/\/+$/, "") : "";
    if (text && !isHttpUrl(text)) {
      return { error: `tdai.${key} 必须是 http:// 或 https:// 地址` };
    }
  }
  const value = normalizeTdai(raw);
  if (value.enabled && value.missing.length) {
    return { error: `启用 TDAI 前必须填写：${value.missing.join("、")}` };
  }
  const { missing, ...settings } = value;
  return { value: settings };
}

/**
 * The `agents` config: `{ enabled, bypass }`.
 *
 * The old shape was a bare array of ids. It is no longer accepted: two shapes
 * for one value meant every reader had to know both, and a page saving the old
 * shape could silently drop a bypass choice. A file that still carries the
 * array falls back to the default, exactly like any other unusable value.
 *
 * `bypass[id] === false` is the only way to switch the flag off — a missing
 * entry means true, so a config that never mentioned the field keeps behaving
 * as it did.
 *
 * Returns `null` when nothing is configured, `{ enabled, bypass }` otherwise,
 * or `{ error }` when the value cannot be used. Both halves share this so the
 * page cannot write a shape the broker would refuse.
 */
export function normalizeAgents(raw) {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    return { error: "agents 必须是 { enabled, bypass } 对象" };
  }
  if (!isPlainObject(raw)) return { error: "agents 必须是 { enabled, bypass } 对象" };
  const list = normalizeEnabled(raw.enabled);
  if (list.error) return list;
  const bypass = {};
  if (raw.bypass !== undefined && raw.bypass !== null) {
    if (!isPlainObject(raw.bypass)) {
      return { error: "agents.bypass 必须是对象，例如 {\"codebuddy\": false}" };
    }
    for (const [rawId, value] of Object.entries(raw.bypass)) {
      const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
      if (!AGENT_IDS.includes(id)) {
        return { error: `未知的 Agent ${JSON.stringify(rawId)}（agents.bypass）；可选值：${AGENT_IDS.join("、")}` };
      }
      if (typeof value !== "boolean") return { error: `agents.bypass.${id} 必须是布尔值` };
      bypass[id] = value;
    }
  }
  return { enabled: list.enabled, bypass };
}
