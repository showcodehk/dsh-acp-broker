// The bundle's Host half.
//
// A configuration-only bundle has to bake absolute paths into its patch, because
// a patch row cannot compute where it lives — that made every artifact specific
// to the machine that built it. This plugin does the opposite: it locates its own
// directory at runtime and mounts the built-in MCP client against
// `<this package>/broker.mjs`, so the same tarball works anywhere.
//
// Data does not live in the package. It sits in the platform's own user-data
// directory (see lib/data-dir.mjs) so that a rebuild, an upgrade or a reinstall
// never has to carry it, and every profile reads the same copy. Only the code is
// part of the artifact; `state/` and `broker.config.json` are the user's.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENTS, AGENT_IDS } from "./lib/agents/index.mjs";
import {
  APPROVAL_TIMEOUT,
  DEFAULT_AGENTS,
  LIMITS,
  normalizeAgents,
  normalizeAnySearch,
  normalizeTdai,
  validateAnySearchInput,
  validateTdaiInput,
} from "./lib/config-schema.mjs";
import { SERVER_NAME } from "./lib/constants.mjs";
import { configPath, resolveDataDir, stateDir } from "./lib/data-dir.mjs";

const HERE = import.meta.dirname;
const BROKER = path.join(HERE, "broker.mjs");
// A relative CB_BROKER_DATA_DIR is resolved once, here: the broker runs with the
// profile directory as its cwd, so nothing downstream may depend on ours.
const DATA_DIR = path.resolve(resolveDataDir());
const STATE = stateDir(DATA_DIR);
const CONFIG = configPath(DATA_DIR);
const LOG_DIR = path.join(STATE, "logs");

// The settings page is the only consumer of these routes. The paths are fixed:
// a second path would be a second contract, and the page has nothing else to say.
const ROUTE = "/dsh-acp-broker/config";
// Probing lives on its own route: the page renders from /config at once and
// fills the status column in afterwards, so a slow CLI cannot hold up the form.
const AGENTS_ROUTE = "/dsh-acp-broker/agents";
const STORAGE_ROUTE = "/dsh-acp-broker/storage";
const CLEANUP_ROUTE = "/dsh-acp-broker/cleanup";

// A task is only discardable once it can no longer be driving anything: the
// broker's record says it is finished, and no process on this host owns it.
// "unknown" is deliberately absent — a record whose state cannot be read is
// abandoned rather than finished, and only a human should delete it.
const TERMINAL_STATES = ["completed", "failed", "cancelled", "idle", "interrupted"];
// The newest records stay no matter how finished they are: they are what the
// caller is still likely to look at, and their size is bounded.
const KEEP_NEWEST_TASKS = 30;
// "Keep today only" is expressed as a rule so the page and README can quote it.
const KEEP_LOG_DAYS = 0;
const DEFAULT_LIMITS = {
  maxSlots: LIMITS.defaultSlots,
  agents: { enabled: [...DEFAULT_AGENTS], bypass: {} },
  approvalTimeoutSec: APPROVAL_TIMEOUT.defaultSec,
};
// Seconds. Matches the broker's clamp range: out-of-range values are refused
// here rather than written, so the page never stores a number it would change.
const APPROVAL_TIMEOUT_RANGE = { min: APPROVAL_TIMEOUT.minSec, max: APPROVAL_TIMEOUT.maxSec };
// A settings page posts three small fields; anything larger is not that page.
const MAX_BODY_BYTES = 64 * 1024;
// Probing runs `--version` (and, for CLIs that have one, a status query) on the
// user's machine. Five seconds is long enough for a cold CLI and short enough
// that opening the settings page never turns into a hang.
const PROBE_TIMEOUT_MS = 5000;
// Statuses are deliberately stale-friendly: the page shows them next to a
// "重新检测" button, and a fresh probe spawns processes. Ten seconds keeps a
// page reload from doing that again without making the data look live.
const PROBE_CACHE_MS = 10_000;

export const name = "dsh-acp-broker";

/**
 * One line per mount attempt.
 *
 * The Host drops plugin console output, and resolving the MCP client is the one
 * step that has more than one possible path; without this file a failure to
 * mount is indistinguishable from a failure to connect.
 *
 * One file per local day, appended and never renamed or truncated: a long-lived
 * Host keeps writing while the date rolls over, and a rotating "current" file
 * would need a rename that two instances could race. The date in the name is
 * the local one, because "today" in the cleanup rules means the user's today.
 */
function localDateStamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function logFileFor(date = new Date()) {
  return path.join(LOG_DIR, `plugin-${localDateStamp(date)}.log`);
}

function log(message) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(logFileFor(), `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    // Diagnostics only: a log that cannot be written must never fail the plugin.
  }
}

// ---------------------------------------------------------------------------
// Settings route
//
// The page edits three fields of broker.config.json and nothing else. The broker
// process reads the same file on its next task, so no restart is involved; this
// half only has to write the file safely and report the effective values.
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/**
 * Read the config as it is on disk.
 *
 * A missing file is the normal "not configured" state and reads as an empty
 * object; everything else throws, because a page that silently showed defaults
 * over a broken file would invite a save that overwrote whatever was there.
 */
function readConfigDocument() {
  let stat;
  try {
    stat = fs.statSync(CONFIG);
  } catch (err) {
    if (err.code === "ENOENT") return { config: {}, stat: null };
    throw err;
  }
  const config = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  if (!isPlainObject(config)) throw new Error("顶层必须是一个 JSON 对象");
  return { config, stat };
}

/**
 * Which CLIs the config ticks, and each one's bypass flag, resolved the way
 * broker.mjs resolves them.
 *
 * An unknown id is not quietly dropped or clamped: the broker would refuse the
 * whole value and fall back to its default, so the page shows the same thing
 * the broker would actually use. `fromFile` is false only when the field is
 * absent, because a file that names nobody is a file the user saved.
 */
function resolveAgentSettings(raw) {
  if (raw === undefined) return { ids: [...DEFAULT_AGENTS], bypass: {}, fromFile: false };
  const normalized = normalizeAgents(raw);
  if (!normalized || normalized.error) {
    return { ids: [...DEFAULT_AGENTS], bypass: {}, fromFile: true };
  }
  return { ids: normalized.enabled, bypass: normalized.bypass, fromFile: true };
}

/** Resolve with `fallback` if `promise` has not settled within `ms`. */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(done, () => done(fallback));
  });
}

/** One CLI, reported as "unknown" rather than as an error. */
function agentUnknown(adapter, reason) {
  return {
    id: adapter.id,
    label: adapter.label,
    installed: null,
    version: null,
    loggedIn: null,
    reason,
  };
}

/**
 * Ask one CLI whether it is installed and signed in.
 *
 * The two probes run together rather than in sequence: each re-runs findCli()
 * on its own, so waiting for the first answer would only add latency to the
 * second, and five seconds per CLI is the budget for both. A probe that throws
 * or overruns is reported as `null` — "cannot be decided from here" — never as
 * a false or a zero. The reason stays in the log, not in the page's payload.
 */
async function probeAdapter(adapter) {
  const [installedResult, loginResult] = await Promise.allSettled([
    withTimeout(adapter.probeInstalled({ timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 1000, null),
    withTimeout(adapter.probeLogin({ timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 1000, null),
  ]);
  const installed = installedResult.status === "fulfilled" ? installedResult.value : null;
  const login = loginResult.status === "fulfilled" ? loginResult.value : null;
  if (!installed) {
    return agentUnknown(adapter, installedResult.status === "rejected" ? installedResult.reason?.message : "installed probe timed out");
  }
  return {
    id: adapter.id,
    label: adapter.label,
    installed: Boolean(installed.installed),
    version: installed.version ?? null,
    loggedIn: login ? (login.loggedIn ?? null) : null,
    ...(installed.reason ? { reason: installed.reason } : {}),
  };
}

// The last probe result and when it was taken. Only one probe runs at a time:
// two page loads at once must not spawn four CLI processes to answer the same
// question, so callers join the probe already in flight.
let agentProbeCache = { at: 0, entries: null };
let agentProbeInflight = null;

async function probeAgents({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && agentProbeCache.entries && now - agentProbeCache.at < PROBE_CACHE_MS) {
    return agentProbeCache;
  }
  if (agentProbeInflight) return agentProbeInflight;
  agentProbeInflight = (async () => {
    // allSettled, not all: one broken CLI must not erase the status of the
    // other, and the page has to keep working with whatever answered.
    const results = await Promise.allSettled(AGENTS.map((adapter) => probeAdapter(adapter)));
    const entries = results.map((result, index) =>
      result.status === "fulfilled" ? result.value : agentUnknown(AGENTS[index], "probe failed"),
    );
    for (const entry of entries) {
      if (entry.reason) log(`agents: ${entry.id} probe note: ${entry.reason}`);
    }
    agentProbeCache = { at: Date.now(), entries };
    return agentProbeCache;
  })();
  try {
    return await agentProbeInflight;
  } finally {
    agentProbeInflight = null;
  }
}

/**
 * The effective values, resolved the same way broker.mjs resolves them: a
 * non-integer or out-of-range slot count falls back or clamps instead of being
 * shown verbatim, so the page never promises a value the broker would not use.
 *
 * Deliberately never probes. The page needs this answer to render at all, so it
 * only reads the last probe result (the cache `probeAgents` fills); an empty
 * cache leaves every status null and `probedAt` null, which the page shows as
 * "检测中…" until the separate /agents answer arrives.
 */
function viewOf(config, stat) {
  const rawSlots = config?.limits?.maxSlots;
  const rawTimeout = config?.approval?.timeoutSec;
  const slotNumber = rawSlots === undefined || rawSlots === null ? NaN : Number(rawSlots);
  const maxSlots = Number.isFinite(slotNumber)
    ? Math.min(LIMITS.maxSlots, Math.max(LIMITS.minSlots, Math.trunc(slotNumber)))
    : DEFAULT_LIMITS.maxSlots;
  const timeoutNumber = rawTimeout === undefined || rawTimeout === null ? NaN : Number(rawTimeout);
  const approvalTimeoutSec = Number.isFinite(timeoutNumber)
    ? Math.min(APPROVAL_TIMEOUT_RANGE.max, Math.max(APPROVAL_TIMEOUT_RANGE.min, Math.trunc(timeoutNumber)))
    : DEFAULT_LIMITS.approvalTimeoutSec;
  const selection = resolveAgentSettings(config?.agents);
  const cached = agentProbeCache.entries
    ? new Map(agentProbeCache.entries.map((entry) => [entry.id, entry]))
    : null;
  // "file" only when the file is what supplied one of these values; a file that
  // exists but is empty still leaves everything at its default.
  const fromFile =
    Boolean(stat) &&
    (rawSlots !== undefined ||
      selection.fromFile ||
      rawTimeout !== undefined ||
      config?.tdai !== undefined ||
      config?.anysearch !== undefined);
  return {
    path: CONFIG,
    maxSlots,
    approvalTimeoutSec,
    approvalTimeoutRange: { ...APPROVAL_TIMEOUT_RANGE },
    // TDAI is the one section the page writes in full, so it answers with every
    // value — including the apiKey, which is a shared secret for a local service
    // rather than a user credential. `missing` names what a switch-on would
    // still need, so the page can explain itself instead of just refusing.
    tdai: (() => {
      const { missing, ...settings } = normalizeTdai(config?.tdai);
      return { ...settings, missing };
    })(),
    // AnySearch mirrors TDAI: the page owns the full section, the apiKey comes
    // back in plaintext for the masked field with a reveal toggle, and `missing`
    // tells the page what switching it on would still need.
    anysearch: (() => {
      const { missing, ...settings } = normalizeAnySearch(config?.anysearch);
      return { ...settings, missing };
    })(),
    agents: {
      selected: selection.ids,
      bypass: selection.bypass,
      known: AGENTS.map((adapter) => {
        const entry = cached?.get(adapter.id);
        return {
          id: adapter.id,
          label: adapter.label,
          installed: entry ? entry.installed : null,
          version: entry?.version ?? null,
          loggedIn: entry ? entry.loggedIn : null,
          ...(entry?.reason ? { reason: entry.reason } : {}),
        };
      }),
      probedAt: agentProbeCache.entries ? new Date(agentProbeCache.at).toISOString() : null,
    },
    defaults: { ...DEFAULT_LIMITS, agents: { enabled: [...DEFAULT_AGENTS], bypass: {} } },
    source: fromFile ? "file" : "default",
    mtime: stat ? stat.mtime.toISOString() : null,
  };
}

/**
 * Collect one JSON body, refusing anything larger than a settings page sends.
 *
 * `allowEmpty` exists for the cleanup route: it takes an optional `dryRun`, and
 * a POST with no body is the documented way to ask for the safe default.
 */
function readJsonBody(req, { allowEmpty = false } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settle({ error: `请求体超过 ${MAX_BODY_BYTES} 字节` });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        settle(allowEmpty ? { body: {} } : { error: "请求体为空" });
        return;
      }
      try {
        settle({ body: JSON.parse(text) });
      } catch (err) {
        settle({ error: `请求体不是合法 JSON：${err.message}` });
      }
    });
    req.on("aborted", () => settle({ error: "请求被中断" }));
    req.on("error", (err) => settle({ error: `读取请求体失败：${err.message}` }));
  });
}

/**
 * Validate one posted `agents` value.
 *
 * Whatever a page sends is checked here rather than left to broker.mjs, which
 * can only fall back to its default: a list the broker would ignore must never
 * be written, or the page would claim a selection that never took effect.
 */
function parseAgentList(value) {
  if (!Array.isArray(value)) return { error: "agents 必须是字符串数组，例如 [\"codebuddy\"]" };
  const ids = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      return { error: "agents 里的每一项都必须是非空字符串" };
    }
    const id = item.trim().toLowerCase();
    if (!AGENT_IDS.includes(id)) {
      return { error: `未知的 Agent ${JSON.stringify(item)}；可选值：${AGENT_IDS.join("、")}` };
    }
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) return { error: "至少选择一个 Agent CLI（agents 不能为空）" };
  return { ids };
}

/**
 * Validate a posted `agents` value.
 *
 * `{ enabled, bypass }` is the only accepted shape: the bare-array form is
 * gone, so a caller that still sends one gets a 400 saying so instead of
 * having its bypass flags guessed. The result is `{ enabled, bypass }`, or
 * `{ error }` with the reason the request is refused — nothing invalid is ever
 * written, because broker.mjs would only fall back to its default and the page
 * would then show a selection that never took effect.
 */
function parseAgentSettings(value) {
  if (Array.isArray(value)) {
    return { error: "agents 必须是 { enabled, bypass } 对象（旧的字符串数组写法已不再支持）" };
  }
  if (!isPlainObject(value)) {
    return { error: "agents 必须是 { enabled, bypass } 对象" };
  }
  const list = parseAgentList(value.enabled);
  if (list.error) {
    return { error: list.error.replace(/^agents/, "agents.enabled") };
  }
  const bypass = {};
  if (value.bypass !== undefined && value.bypass !== null) {
    if (!isPlainObject(value.bypass)) {
      return { error: "agents.bypass 必须是对象，例如 {\"codebuddy\": false}" };
    }
    for (const [rawId, flag] of Object.entries(value.bypass)) {
      const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
      if (!AGENT_IDS.includes(id)) {
        return { error: `未知的 Agent ${JSON.stringify(rawId)}（agents.bypass）；可选值：${AGENT_IDS.join("、")}` };
      }
      if (typeof flag !== "boolean") return { error: `agents.bypass.${id} 必须是布尔值` };
      bypass[id] = flag;
    }
  }
  return { enabled: list.ids, bypass };
}

async function handleConfigGet(req, res) {
  try {
    const { config, stat } = readConfigDocument();
    sendJson(res, 200, viewOf(config, stat));
  } catch (err) {
    sendJson(res, 500, { error: `读取 ${CONFIG} 失败：${err.message}` });
  }
}

/**
 * GET /dsh-acp-broker/agents: the status probe, on its own route.
 *
 * Runs the same probe /config used to wait for — parallel per CLI, five seconds
 * each, ten-second cache, one in flight at a time — and answers with the current
 * selection so the page can render from one payload. `?refresh=1` is the
 * "重新检测" button and bypasses the cache.
 */
async function handleAgentsGet(req, res) {
  try {
    const flag = new URL(req.url ?? "/", "http://localhost").searchParams.get("refresh");
    const { config } = readConfigDocument();
    const selection = resolveAgentSettings(config?.agents);
    const probe = await probeAgents({ refresh: flag === "1" || flag === "true" });
    sendJson(res, 200, {
      enabled: selection.ids,
      bypass: selection.bypass,
      known: probe.entries,
      probedAt: new Date(probe.at).toISOString(),
    });
  } catch (err) {
    sendJson(res, 500, { error: `读取 ${CONFIG} 失败：${err.message}` });
  }
}

export async function handleAgentsRoute(req, res) {
  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET") {
    res.writeHead(405, {
      allow: "GET",
      "content-type": "application/json; charset=utf-8",
    });
    res.end(`${JSON.stringify({ error: "只支持 GET" })}\n`);
    return;
  }
  await handleAgentsGet(req, res);
}

// Saves are read-modify-write: two windows posting at once would each merge into
// the snapshot they read, and the later rename would drop the other one's field.
// Saves are chained rather than interleaved, and the merge re-reads the file so
// the snapshot is as late as the queue allows. The chain never rejects, because
// one failed save must not stall the ones behind it.
let saveQueue = Promise.resolve();

function serialSave(work) {
  const run = saveQueue.then(work).catch((err) => {
    log(`config save failed: ${err.message}`);
  });
  saveQueue = run;
  return run;
}

async function handleConfigPost(req, res) {
  const parsed = await readJsonBody(req);
  if (parsed.error !== undefined) {
    sendJson(res, 400, { error: parsed.error });
    return;
  }
  const body = parsed.body;
  if (!isPlainObject(body)) {
    sendJson(res, 400, { error: "请求体必须是 JSON 对象" });
    return;
  }

  const hasSlots = Object.prototype.hasOwnProperty.call(body, "maxSlots");
  const hasAgents = Object.prototype.hasOwnProperty.call(body, "agents");
  const hasTimeout = Object.prototype.hasOwnProperty.call(body, "approvalTimeoutSec");
  const hasTdai = Object.prototype.hasOwnProperty.call(body, "tdai");
  const hasAnysearch = Object.prototype.hasOwnProperty.call(body, "anysearch");
  if (!hasSlots && !hasAgents && !hasTimeout && !hasTdai && !hasAnysearch) {
    sendJson(res, 400, { error: "没有可保存的字段：maxSlots、agents、approvalTimeoutSec、tdai 或 anysearch" });
    return;
  }
  if (hasSlots && !(Number.isInteger(body.maxSlots) && body.maxSlots >= LIMITS.minSlots && body.maxSlots <= LIMITS.maxSlots)) {
    sendJson(res, 400, { error: `maxSlots 必须是 ${LIMITS.minSlots}–${LIMITS.maxSlots} 之间的整数` });
    return;
  }
  const agentSettings = hasAgents ? parseAgentSettings(body.agents) : null;
  if (agentSettings?.error) {
    sendJson(res, 400, { error: agentSettings.error });
    return;
  }
  if (
    hasTimeout &&
    !(
      Number.isInteger(body.approvalTimeoutSec) &&
      body.approvalTimeoutSec >= APPROVAL_TIMEOUT_RANGE.min &&
      body.approvalTimeoutSec <= APPROVAL_TIMEOUT_RANGE.max
    )
  ) {
    sendJson(res, 400, {
      error: `approvalTimeoutSec 必须是 ${APPROVAL_TIMEOUT_RANGE.min}–${APPROVAL_TIMEOUT_RANGE.max} 之间的整数（秒）`,
    });
    return;
  }
  // Refused before the file is touched: "enabled but half filled" would leave the
  // broker silently injecting nothing, which looks like a broken feature rather
  // than an unfinished form.
  const tdaiInput = hasTdai ? validateTdaiInput(body.tdai) : null;
  if (tdaiInput?.error) {
    sendJson(res, 400, { error: tdaiInput.error });
    return;
  }
  // No network probe here: saving only validates and writes. Brokers pick the
  // new section up by re-reading the file on the next task/request.
  const anysearchInput = hasAnysearch ? validateAnySearchInput(body.anysearch) : null;
  if (anysearchInput?.error) {
    sendJson(res, 400, { error: anysearchInput.error });
    return;
  }

  // Everything from here on is one critical section: re-read, merge, write,
  // answer. Reading at request time instead would merge into a stale snapshot.
  await serialSave(async () => {
    // Read before validating the file's own content: a config that is not an
    // object cannot be merged, and writing anyway would discard tdai and friends.
    let existing;
    try {
      existing = readConfigDocument().config;
    } catch (err) {
      sendJson(res, 400, { error: `现有 broker.config.json 无法读取，未写入：${err.message}` });
      return;
    }

    const next = { ...existing };
    // `permissions.mode` was a setting until the mode became fixed; saving from
    // the page is the one moment the file is rewritten, so drop the dead key here
    // rather than carrying it forward forever.
    delete next.permissions;
    if (hasSlots) {
      next.limits = {
        ...(isPlainObject(existing.limits) ? existing.limits : {}),
        maxSlots: body.maxSlots,
      };
    }
    if (hasAgents) {
      // Two cleanups on the way out: only known ids survive, and a true flag is
      // omitted because a missing entry already means true.
      const bypass = {};
      for (const [rawId, flag] of Object.entries(agentSettings.bypass)) {
        const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
        if (AGENT_IDS.includes(id) && flag === false) bypass[id] = false;
      }
      next.agents = { enabled: [...agentSettings.enabled], bypass };
    }
    if (hasTimeout) {
      next.approval = {
        ...(isPlainObject(existing.approval) ? existing.approval : {}),
        timeoutSec: body.approvalTimeoutSec,
      };
    }
    if (hasTdai) {
      // The page owns this section, so it is replaced rather than merged: a
      // field the page no longer sends must disappear, not linger as a value
      // nobody can see or clear.
      next.tdai = tdaiInput.value;
    }
    if (hasAnysearch) {
      next.anysearch = anysearchInput.value;
    }

    // Temp file plus rename in the same directory: a crash mid-write leaves the
    // previous complete config in place, never a truncated one. The name carries
    // the pid and a random suffix so concurrent writers cannot share one temp
    // file — a fixed `.tmp` let one save rename another save's half-written file.
    const tmp = `${CONFIG}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, CONFIG);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // The temp file may not exist; nothing else to clean up.
      }
      sendJson(res, 500, { error: `写入 ${CONFIG} 失败：${err.message}` });
      return;
    }

    try {
      const { config, stat } = readConfigDocument();
      sendJson(res, 200, { ...viewOf(config, stat), saved: true });
    } catch (err) {
      sendJson(res, 500, { error: `已写入，但重新读取失败：${err.message}` });
    }
  });
}

export async function handleConfigRoute(req, res) {
  const method = (req.method || "GET").toUpperCase();
  if (method === "GET") {
    await handleConfigGet(req, res);
    return;
  }
  if (method === "POST") {
    await handleConfigPost(req, res);
    return;
  }
  res.writeHead(405, {
    allow: "GET, POST",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(`${JSON.stringify({ error: "只支持 GET 与 POST" })}\n`);
}

// ---------------------------------------------------------------------------
// Storage route
//
// state/ accumulates one directory per delegated task —
// tasks/<session>/{produced,consumed}/<task_id>/ — plus one log file per day.
// Nothing in the broker expires either of them: a finished task is data the
// caller may still want, and a log from yesterday is still readable. The page
// therefore shows what is there and offers a cleanup that is a preview first.
//
// Cleanup is deliberately conservative. Three independent facts must all hold
// before a task directory is removed — the record says it is finished, no
// process on this host owns it, and it is outside the newest N — and every path
// is re-derived and checked against the state root before it is touched. A
// deletion that fails is logged and skipped; the rest of the sweep continues.
// ---------------------------------------------------------------------------

function byteSizeOfFile(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Recursive size, counting files only. Vanished entries count as zero. */
function byteSizeOfDir(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) total += byteSizeOfFile(child);
    }
  }
  return total;
}

// Task directories have exactly one shape on disk:
//
//   state/tasks/<dsh_session_id>/produced/<task_id>/   not signed for yet
//   state/tasks/<dsh_session_id>/consumed/<task_id>/   signed for by worker_end
//
// A top-level child of tasks/ that holds neither bucket is not this layout; it
// is ignored by every count and never becomes a cleanup candidate.
const TASK_BUCKETS = ["produced", "consumed"];

function readTaskMeta(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    if (isPlainObject(raw)) return raw;
  } catch {
    // Unreadable or not an object: undecidable, never a deletion candidate.
  }
  return null;
}

/**
 * One record per task directory, whatever the layout.
 *
 * A directory whose meta.json cannot be read is kept with `meta: null` instead
 * of being skipped outright: the page has to be able to say "there are N of
 * these" and cleanup has to refuse to touch them. Its sort key falls back to the
 * directory mtime, which is the same fallback the cleanup rule names.
 */
function taskRecordOf(dir, { id, session, bucket }) {
  const meta = readTaskMeta(dir);
  let time = 0;
  const createdAt = meta && typeof meta.created_at === "string" ? Date.parse(meta.created_at) : NaN;
  if (Number.isFinite(createdAt)) time = createdAt;
  else {
    try {
      time = fs.statSync(dir).mtimeMs;
    } catch {
      time = 0;
    }
  }
  return { id, session, bucket, dir, meta, time, bytes: byteSizeOfDir(dir) };
}

/** Which bucket directories a top-level tasks/ child contains. */
function bucketsIn(dir) {
  const found = [];
  for (const bucket of TASK_BUCKETS) {
    try {
      if (fs.statSync(path.join(dir, bucket)).isDirectory()) found.push(bucket);
    } catch {
      // Absent bucket: not this layout.
    }
  }
  return found;
}

/**
 * Every task record under `tasks/`, plus the set of session ids seen.
 *
 * Only a top-level child with a produced/ or consumed/ subdirectory is a
 * session; anything else is not this layout and is quietly ignored. The test is
 * on the layout, not on meta.json, so an unreadable session is still counted as
 * a session, and a task directory whose meta.json cannot be read still gets a
 * record (with `meta: null`) so it can be counted and skipped.
 */
function scanTasks(root) {
  const tasksDir = path.join(root, "tasks");
  let entries;
  try {
    entries = fs.readdirSync(tasksDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return { records: [], sessions: new Set() };
    throw err;
  }
  const records = [];
  const sessions = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(tasksDir, entry.name);
    const buckets = bucketsIn(sessionDir);
    if (buckets.length === 0) continue;
    sessions.add(entry.name);
    for (const bucket of buckets) {
      const bucketDir = path.join(sessionDir, bucket);
      let taskEntries;
      try {
        taskEntries = fs.readdirSync(bucketDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const taskEntry of taskEntries) {
        if (!taskEntry.isDirectory()) continue;
        records.push(
          taskRecordOf(path.join(bucketDir, taskEntry.name), {
            id: taskEntry.name,
            session: entry.name,
            bucket,
          }),
        );
      }
    }
  }
  return { records, sessions };
}

/** The plugin log files in state/logs, names sorted so the page is stable. */
function readLogFiles(root) {
  const logsDir = path.join(root, "logs");
  let names;
  try {
    names = fs.readdirSync(logsDir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const files = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".log")) continue;
    const file = path.join(logsDir, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    files.push({ name, path: file, size: stat.size });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

function isoOrNull(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

/** What the settings page shows: how much is there, not what could go. */
export function storageView(root = STATE) {
  const { records, sessions } = scanTasks(root);
  const logFiles = readLogFiles(root);
  let totalBytes = 0;
  let newest = null;
  let oldest = null;
  let unreadable = 0;
  for (const record of records) {
    totalBytes += record.bytes;
    if (!record.meta) unreadable += 1;
    if (record.time > 0) {
      if (newest === null || record.time > newest) newest = record.time;
      if (oldest === null || record.time < oldest) oldest = record.time;
    }
  }
  return {
    root: path.resolve(root),
    tasks: {
      count: records.length,
      totalBytes,
      newest: isoOrNull(newest),
      oldest: isoOrNull(oldest),
      unreadable,
      sessions: sessions.size,
    },
    logs: {
      count: logFiles.length,
      totalBytes: logFiles.reduce((sum, file) => sum + file.size, 0),
      files: logFiles.map((file) => file.name),
    },
    cleanupRules: {
      keepNewestTasks: KEEP_NEWEST_TASKS,
      terminalStates: [...TERMINAL_STATES],
      keepLogDays: KEEP_LOG_DAYS,
    },
  };
}

// process.kill(pid, 0) only probes existence; EPERM means it exists but belongs
// to someone else, which is still alive. Same rule broker.mjs applies before it
// relabels a record, so the two halves agree on what "abandoned" means.
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** A live owner is one on this host whose pid still exists. */
function ownerIsLive(owner) {
  if (!isPlainObject(owner)) return false;
  if (owner.host !== os.hostname()) return false;
  return pidAlive(owner.pid);
}

/** True when `target` resolves to a direct child of `parent`. */
function isDirectChildOf(parent, target) {
  return path.dirname(path.resolve(target)) === path.resolve(parent);
}

/** True when `target` resolves to something strictly under `root`. */
function isInsideRoot(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * True when `record.dir` is one of the two deletable shapes,
 * `tasks/<session>/{produced,consumed}/<task_id>`.
 *
 * A session directory is never a target: the target's parent must be the
 * bucket, the bucket must sit directly under `tasks/`, and the bucket's name
 * must be the one the record says it came from. That is one check more than the
 * traversal gives, on purpose — this is the last line of defence before a
 * recursive remove.
 */
function isSafeTaskTarget(stateRoot, tasksDir, record) {
  const target = path.resolve(record.dir);
  if (!isInsideRoot(stateRoot, target)) return false;
  if (!TASK_BUCKETS.includes(record.bucket)) return false;
  const bucketDir = path.dirname(target);
  if (path.basename(bucketDir) !== record.bucket) return false;
  if (!isDirectChildOf(tasksDir, path.dirname(bucketDir))) return false;
  return isDirectChildOf(bucketDir, target);
}

/**
 * Sweep task directories and old log files.
 *
 * With `dryRun` (the default) nothing is removed: candidates are counted and
 * their sizes summed, which is what the page's preview shows. The 30 newest
 * records are ranked across both buckets — one ranking over produced and
 * consumed alike, not one per session — because the rule is "keep the newest
 * 30" rather than "keep the newest 30 candidates".
 */
export function cleanupStorage({ dryRun = true, root = STATE } = {}) {
  const stateRoot = path.resolve(root);
  const tasksDir = path.join(stateRoot, "tasks");
  const logsDir = path.join(stateRoot, "logs");
  const { records } = scanTasks(stateRoot);
  const ranked = [...records].sort((a, b) => b.time - a.time || a.dir.localeCompare(b.dir));
  // Ranked by directory, not by id: task ids are unique inside a directory but
  // two sessions may each hold a `t1`, and protecting only one of them is wrong.
  const protectedDirs = new Set(
    ranked.slice(0, KEEP_NEWEST_TASKS).map((record) => path.resolve(record.dir)),
  );

  const tasks = {
    candidates: 0,
    deleted: 0,
    freedBytes: 0,
    failed: 0,
    skipped: { nonTerminal: 0, liveOwner: 0, recent: 0, unreadable: 0, unsafe: 0 },
  };

  for (const record of records) {
    if (!record.meta) {
      tasks.skipped.unreadable += 1;
      continue;
    }
    // A record with no state at all predates the field: the broker that wrote it
    // is long gone, and a live task always records its state at creation. Reading
    // it as interrupted is what lets those old directories ever be cleaned; the
    // owner check below still protects anything that is somehow still running.
    const state = record.meta.persisted_state ?? "interrupted";
    if (!TERMINAL_STATES.includes(state)) {
      tasks.skipped.nonTerminal += 1;
      continue;
    }
    if (ownerIsLive(record.meta.owner)) {
      tasks.skipped.liveOwner += 1;
      continue;
    }
    if (protectedDirs.has(path.resolve(record.dir))) {
      tasks.skipped.recent += 1;
      continue;
    }
    // Re-derive the path rather than trusting the id: the check is the last
    // line of defence against deleting a session directory, or anything
    // outside state/tasks.
    const target = path.resolve(record.dir);
    if (!isSafeTaskTarget(stateRoot, tasksDir, record)) {
      tasks.skipped.unsafe += 1;
      log(`cleanup: refusing to remove ${target} (not a task directory under ${tasksDir})`);
      continue;
    }
    tasks.candidates += 1;
    if (dryRun) {
      tasks.freedBytes += record.bytes;
      continue;
    }
    try {
      fs.rmSync(target, { recursive: true, force: true });
      tasks.deleted += 1;
      tasks.freedBytes += record.bytes;
    } catch (err) {
      tasks.failed += 1;
      log(`cleanup: cannot remove ${target}: ${err.message}`);
    }
  }

  const today = localDateStamp();
  const logs = { candidates: 0, deleted: 0, freedBytes: 0, failed: 0 };
  for (const file of readLogFiles(stateRoot)) {
    // Both halves write dates into their own file names: plugin-2026-11-17.log
    // here, broker-2026-11-17.log from broker.mjs. Match the shape, not one role,
    // or half the logs would live forever.
    const dated = /^[a-z][a-z0-9_-]*-(\d{4}-\d{2}-\d{2})\.log$/i.exec(file.name);
    // Files this plugin did not name are left alone even when they are old.
    if (!dated) continue;
    if (dated[1] === today) continue;
    const target = path.resolve(file.path);
    if (!isDirectChildOf(logsDir, target) || !isInsideRoot(stateRoot, target)) {
      logs.failed += 1;
      log(`cleanup: refusing to remove ${target} (outside ${logsDir})`);
      continue;
    }
    logs.candidates += 1;
    if (dryRun) {
      logs.freedBytes += file.size;
      continue;
    }
    try {
      fs.rmSync(target, { force: true });
      logs.deleted += 1;
      logs.freedBytes += file.size;
    } catch (err) {
      logs.failed += 1;
      log(`cleanup: cannot remove ${target}: ${err.message}`);
    }
  }

  return { dryRun, tasks, logs };
}

function writeMethodNotAllowed(res) {
  res.writeHead(405, {
    allow: "GET, POST",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(`${JSON.stringify({ error: "只支持 GET 与 POST" })}\n`);
}

export async function handleStorageRoute(req, res) {
  const method = (req.method || "GET").toUpperCase();
  if (method !== "GET") {
    writeMethodNotAllowed(res);
    return;
  }
  try {
    sendJson(res, 200, storageView(STATE));
  } catch (err) {
    sendJson(res, 500, { error: `统计 ${STATE} 失败：${err.message}` });
  }
}

export async function handleCleanupRoute(req, res) {
  const method = (req.method || "GET").toUpperCase();
  if (method !== "POST") {
    writeMethodNotAllowed(res);
    return;
  }
  const parsed = await readJsonBody(req, { allowEmpty: true });
  if (parsed.error !== undefined) {
    sendJson(res, 400, { error: parsed.error });
    return;
  }
  const body = parsed.body;
  if (!isPlainObject(body)) {
    sendJson(res, 400, { error: "请求体必须是 JSON 对象" });
    return;
  }
  if (Object.prototype.hasOwnProperty.call(body, "dryRun") && typeof body.dryRun !== "boolean") {
    sendJson(res, 400, { error: "dryRun 必须是布尔值" });
    return;
  }
  // Preview is the default on purpose: a request that forgets the flag must not
  // be the one that deletes data.
  const dryRun = body.dryRun !== false;
  try {
    sendJson(res, 200, cleanupStorage({ dryRun, root: STATE }));
  } catch (err) {
    sendJson(res, 500, { error: `清理 ${STATE} 失败：${err.message}` });
  }
}

/**
 * Obtain the built-in MCP client plugin.
 *
 * A profile's `node_modules` holds only installed bundles, so the framework
 * packages are not resolvable from this package by plain import. Host builds may
 * still expose them through the loader's own importer, which resolves against the
 * dsh installation; try that when the direct import fails.
 */
async function loadMcpClient(ctx) {
  try {
    const mod = await import("@deepseek-ai/dsh-mcp-client");
    log("mcp-client: direct import ok");
    return mod;
  } catch (err) {
    log(`mcp-client: direct import failed (${err.code ?? err.message})`);
  }

  const internal = ctx.loader?.internal;
  if (!internal?.import) {
    log(`mcp-client: loader.internal missing (loader=${Boolean(ctx.loader)})`);
    return null;
  }
  try {
    const mod = await internal.import("@deepseek-ai/dsh-mcp-client", ctx.baseUrl, {});
    log("mcp-client: loader.internal.import ok");
    return mod;
  } catch (err) {
    log(`mcp-client: loader.internal.import failed (${err.message})`);
    return null;
  }
}

export async function apply(ctx) {
  log(`mount: baseUrl=${ctx.baseUrl} here=${HERE}`);

  // Which CLIs this build knows and which the config currently ticks. Logged
  // before the MCP half is resolved so it is on record even when the mount
  // gives up: a page that silently drives a CLI nobody ticked (or none at all)
  // is otherwise only visible in the task error.
  try {
    const { ids } = resolveAgentSettings(readConfigDocument().config?.agents);
    log(`agents = ${AGENT_IDS.join(",")} (selected: ${ids.join(",")})`);
  } catch (err) {
    log(`agents = ${AGENT_IDS.join(",")} (selected: unreadable: ${err.message})`);
  }

  // The settings page lives in the Host's web client. A headless run has no
  // webServer, and the MCP half must still mount there, so the route is a child
  // fiber that starts when the service appears instead of a hard requirement.
  ctx.inject(["webServer"], (ctx) => {
    ctx.effect(
      () => ctx.webServer.register({ kind: "exact", path: ROUTE, handler: handleConfigRoute }),
      `dsh-acp-broker: ${ROUTE}`,
    );
    ctx.effect(
      () => ctx.webServer.register({ kind: "exact", path: AGENTS_ROUTE, handler: handleAgentsRoute }),
      `dsh-acp-broker: ${AGENTS_ROUTE}`,
    );
    ctx.effect(
      () => ctx.webServer.register({ kind: "exact", path: STORAGE_ROUTE, handler: handleStorageRoute }),
      `dsh-acp-broker: ${STORAGE_ROUTE}`,
    );
    ctx.effect(
      () => ctx.webServer.register({ kind: "exact", path: CLEANUP_ROUTE, handler: handleCleanupRoute }),
      `dsh-acp-broker: ${CLEANUP_ROUTE}`,
    );
    log(`route: ${ROUTE} registered`);
    log(`route: ${AGENTS_ROUTE} registered`);
    log(`route: ${STORAGE_ROUTE} registered`);
    log(`route: ${CLEANUP_ROUTE} registered`);
  });

  const mod = await loadMcpClient(ctx);
  if (!mod?.apply) {
    log("mount: giving up, the mcp-client module is unavailable");
    throw new Error(
      `dsh-acp-broker: 无法加载内置的 @deepseek-ai/dsh-mcp-client。见 ${LOG_DIR} 里的当天插件日志。`,
    );
  }

  // Directories only, never a migration: moving an existing package's data here
  // is a decision for the user, not something mounting a plugin should do behind
  // their back. A missing config file is the normal "not configured" state.
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(STATE, { recursive: true });
  } catch (err) {
    log(`mount: cannot create ${DATA_DIR} (${err.message})`);
  }
  log(`data dir = ${DATA_DIR}`);

  // ELECTRON_RUN_AS_NODE turns the Host's own binary into a plain node for the
  // child, which is how the broker gets a real Node runtime without assuming one
  // is installed on PATH.
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    CB_BROKER_HOME: STATE,
    CB_BROKER_CONFIG: CONFIG,
  };

  ctx.plugin(
    { name: "mcp-client", apply: mod.apply, inject: mod.inject, Config: mod.Config },
    {
      serverName: SERVER_NAME,
      transport: "stdio",
      command: process.execPath,
      args: [BROKER],
      env,
      // Effectively no timeout: every tool carries its own bound inside the
      // broker (30 s, or 30 min / 5 min for the two that block), so a single
      // client-side number could only disagree with them. It still has to be a
      // finite positive integer — the SDK turns it into a setTimeout, and a
      // value above 2^31-1 overflows into "fire immediately".
      toolCallTimeoutMs: 24 * 60 * 60 * 1000,
      failOnStartupError: true,
    },
  );
  log(`mount: mcp-client mounted for ${BROKER}`);
}
