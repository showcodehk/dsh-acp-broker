import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import {
  APPROVAL_TIMEOUT,
  AGENT_IDS,
  DEFAULT_AGENTS,
  LIMITS,
  isHttpsUrl,
  normalizeAgents,
  normalizeAnySearch,
  normalizeTdai,
} from "./lib/config-schema.mjs";
import { byId } from "./lib/agents/index.mjs";
import {
  AnySearchProxy,
  prepareSearchTurn,
  renderAnysearchBlock,
  renderAnysearchUpdate,
} from "./lib/anysearch.mjs";
import { configPath, resolveDataDir, stateDir } from "./lib/data-dir.mjs";
import { SERVER_NAME } from "./lib/constants.mjs";
import { RuntimeClient, updateText } from "./lib/runtime.mjs";

const HERE = import.meta.dirname;

// One identity per broker process. Several DSH windows can share one state/
// directory, so every task record has to say which process owns it: without
// that, the second window's first worker_list would relabel the first window's
// running tasks as interrupted.
const INSTANCE_ID = crypto.randomBytes(6).toString("hex");
const INSTANCE_STARTED_AT = new Date().toISOString();
const OWNER = {
  instance: INSTANCE_ID,
  pid: process.pid,
  host: os.hostname(),
  since: INSTANCE_STARTED_AT,
};

// Reported in the MCP handshake. Read from the manifest so a version bump cannot
// leave the server advertising the previous release.
const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

// Relative to the broker's own directory, so a copy of this folder works
// anywhere instead of writing state into one developer's machine.
// No env means nobody told us where the data lives, so fall back to the same
// per-platform directory the plugin uses. Writing under HERE would put task data
// back inside the package, which is exactly what moving it out avoids.
const HOME = process.env.CB_BROKER_HOME || stateDir(path.resolve(resolveDataDir()));
// Daily log files live here. Declared next to HOME rather than beside log() so a
// log() call during config loading cannot hit the temporal dead zone.
const LOGS_DIR = path.join(HOME, "logs");
// Falls back to the directory DSH launched the broker from, so delegated work
// starts in the caller's project rather than a hardcoded path.
const DEFAULT_CWD = process.env.CB_BROKER_DEFAULT_CWD || process.cwd();
// Every duration below is read in the unit a person would say out loud and
// converted once, here. A missing or unusable value falls back to the default,
// never to zero: "no timeout" is how a wedged CLI keeps a slot forever.
function durationFromEnv(name, fallback, unitMs, { min = 0 } = {}) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= min ? Math.round(value * unitMs) : fallback * unitMs;
}

/** "30 分钟" / "5 秒" — the unit the value was configured in. */
function formatWait(ms) {
  if (ms >= 60_000) {
    const minutes = ms / 60_000;
    return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} 分钟`;
  }
  return `${Math.round(ms / 1000)} 秒`;
}

// One CLI turn. Hours, not minutes: a real task can run past two.
const TURN_TIMEOUT_MS = durationFromEnv("CB_BROKER_TIMEOUT_HOURS", 3, 3_600_000, { min: 0.01 });
const TURN_TIMEOUT_HOURS = TURN_TIMEOUT_MS / 3_600_000;
// A permission request parks the task until a person answers, and the CLI has no
// timeout of its own. This bound keeps a forgotten approval from pinning a slot
// (and a ~450 MB process) forever: after it, the command is refused and the
// worker carries on without it. The effective value is re-read on every use (see
// liveApprovalTimeoutMs): the settings page changes it while this process runs.
const DEFAULT_APPROVAL_TIMEOUT_SEC = APPROVAL_TIMEOUT.defaultSec;
const DEFAULT_APPROVAL_TIMEOUT_MS = DEFAULT_APPROVAL_TIMEOUT_SEC * 1000;
// worker_send starts a process of its own, so it has to take a slot like
// worker_start does. With every slot taken the call waits instead of quietly
// doubling the process count the limit exists to bound. Zero is legal: it means
// "refuse at once".
const SEND_SLOT_WAIT_MS = durationFromEnv("CB_SEND_SLOT_WAIT_MIN", 5, 60_000, { min: 0 });
// Every tool except the two blocking ones answers within this. It is a safety
// net, not a caller-facing knob: the value stays out of the tool schema, so a
// call cannot shorten or extend it.
const TOOL_TIMEOUT_MS = durationFromEnv("CB_TOOL_TIMEOUT_SEC", 30, 1000, { min: 1 });
// Two seconds, not a tight poll: the thing being waited for is a task finishing,
// so checking faster only burns wakeups without shortening the wait noticeably.
const SEND_SLOT_RETRY_MS = 2000;
// Machine-level TDAI settings live in a project config file rather than in the
// task store: `state/` holds task data, and identity is not data. The file sits
// beside the version directories so a rebuild cannot delete it. Environment
// wins, so a test run can override without editing the file.
const CONFIG_FILE = process.env.CB_BROKER_CONFIG || configPath(path.resolve(resolveDataDir()));

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch (err) {
    // A missing file is the normal "not configured" case; anything else is worth
    // one line, because a typo in there would otherwise look like "no entries".
    if (err.code !== "ENOENT") log(`config unreadable (${CONFIG_FILE}): ${err.message}`);
    return {};
  }
}

const CONFIG = readConfig();

// Where the TDAI knowledge service is and who is asking: both are stable per
// machine and per agent, so they belong in the config file above (environment
// still wins, for tests). *Which* knowledge bases to hand over is not stable —
// a task may target a different repo every day — so the targets travel with
// each worker_start call instead. A configured default would silently go stale,
// and a stale default is worse than none.
// Where the TDAI services are and who is asking. Both live in the config file,
// which the settings page writes in full — so this section is re-read on every
// delegation (see liveTdai) instead of being frozen at startup. Environment
// overrides stay available per field, so one test run can repoint an address
// without editing the file.
const TDAI_ENV_FIELDS = [
  ["CB_TDAI_KNOWLEDGE_URL", "knowledgeUrl"],
  ["CB_TDAI_MEMORY_URL", "memoryUrl"],
  ["CB_TDAI_API_KEY", "apiKey"],
  ["CB_TDAI_SERVICE_ID", "serviceId"],
  ["CB_TDAI_USER_ID", "userId"],
  ["CB_TDAI_TEAM_ID", "teamId"],
  ["CB_TDAI_AGENT_ID", "agentId"],
];

function tdaiEnvOverrides() {
  const raw = {};
  let any = false;
  for (const [env, field] of TDAI_ENV_FIELDS) {
    const value = process.env[env];
    if (value === undefined || value === "") continue;
    raw[field] = value;
    any = true;
  }
  // The switch itself has an environment form as well, for tests: without it a
  // suite would have to write a config file just to turn injection on.
  const flag = process.env.CB_TDAI_ENABLED;
  if (flag !== undefined && flag !== "") {
    raw.enabled = flag === "1" || flag.toLowerCase() === "true";
    any = true;
  }
  return any ? raw : null;
}

/** Merge environment over the file, field by field, then resolve defaults. */
function resolveTdai(raw) {
  const fromEnv = tdaiEnvOverrides();
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return normalizeTdai(fromEnv ? { ...base, ...fromEnv } : base);
}

// AnySearch mirrors TDAI: the real key and base URL live in the config file or
// (for tests only) in these environment variables, and both are stripped from
// every worker CLI environment by cliEnv().
const ANYSEARCH_ENV_FIELDS = [
  ["CB_ANYSEARCH_API_URL", "apiUrl"],
  ["CB_ANYSEARCH_API_KEY", "apiKey"],
  ["CB_ANYSEARCH_MAX_RESULTS", "maxResults"],
  ["CB_ANYSEARCH_MAX_SEARCHES_PER_TASK", "maxSearchesPerTask"],
];

function anysearchEnvOverrides() {
  const raw = {};
  let any = false;
  for (const [env, field] of ANYSEARCH_ENV_FIELDS) {
    const value = process.env[env];
    if (value === undefined || value === "") continue;
    raw[field] = value;
    any = true;
  }
  const flag = process.env.CB_ANYSEARCH_ENABLED;
  if (flag !== undefined && flag !== "") {
    raw.enabled = flag === "1" || flag.toLowerCase() === "true";
    any = true;
  }
  return any ? raw : null;
}

function resolveAnysearch(raw) {
  const fromEnv = anysearchEnvOverrides();
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return normalizeAnySearch(fromEnv ? { ...base, ...fromEnv } : base);
}
// Not a display limit: a guard against one tool result flooding the caller's
// context. Normal reports (a few KB) never reach it. Anything above it is
// returned as a short preview plus the path to the full text on disk.
const HARD_CAP_CHARS = 50_000;
const HARD_CAP_PREVIEW = 5000;
// Which document route an adapter quotes is its own business (lib/agents/*);
// the broker only needs the key that matches this host.
const INSTALL_KEY = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

// How many tasks may run at once. One task is one CLI process, and each costs
// roughly 450 MB, so the default stays small; raise it if the machine can pay.
//
// Out-of-range values are clamped, not rejected: refusing to start over a number
// would be worse than running with a safe one. The clamp is logged, though, so a
// typo cannot pass for a deliberate setting. `??` rather than `||` because 0 is a
// value someone might write, and it must mean the same thing from either source.
const DEFAULT_MAX_SLOTS = LIMITS.defaultSlots;

// An empty environment variable means "not set", not "zero": a launcher that
// exports the name with an empty value must not silently pin the broker to one
// slot.
function maxSlotsFromEnv() {
  const fromEnv = process.env.CB_BROKER_MAX_SLOTS;
  return fromEnv && fromEnv.trim() !== "" ? fromEnv : undefined;
}

function resolveMaxSlots(rawText) {
  const raw = Number(rawText ?? DEFAULT_MAX_SLOTS);
  if (!Number.isFinite(raw)) {
    log(`limits.maxSlots ${JSON.stringify(rawText)} is not a number; using ${DEFAULT_MAX_SLOTS}`);
    return DEFAULT_MAX_SLOTS;
  }
  const clamped = Math.min(LIMITS.maxSlots, Math.max(LIMITS.minSlots, Math.trunc(raw)));
  if (clamped !== raw) log(`limits.maxSlots ${rawText} clamped to ${clamped} (range ${LIMITS.minSlots}-${LIMITS.maxSlots})`);
  return clamped;
}

// Which Agent CLIs may take tasks, and for each one whether the broker passes
// its own "run without asking" flag. Unlike maxSlots this is not clamped: an
// unknown id would silently send work to a CLI nobody ticked, so a bad value
// falls back to the default and says so. Deduplicated because two spellings of
// the same id are one agent, not two candidates. A bare-array `agents` (the
// retired shape) is not accepted; a missing bypass entry means true.
function agentsFromEnv() {
  const raw = process.env.CB_AGENTS;
  if (!raw || raw.trim() === "") return undefined;
  // The variable is a comma-separated list, but the accepted `agents` shape is
  // the object one: handing normalizeAgents a bare array would now read as the
  // retired shape and fall back to the default.
  return { enabled: raw.split(",").map((item) => item.trim()).filter(Boolean) };
}

function resolveAgents(raw, source) {
  const fallback = { enabled: [...DEFAULT_AGENTS], bypass: {} };
  const label = source || "agents";
  if (raw == null) return fallback;
  const normalized = normalizeAgents(raw);
  if (!normalized || normalized.error) {
    log(
      `WARN ${label} ${normalized?.error ?? "无法识别"}，回落到默认 ${fallback.enabled.join(",")}（bypass 全部开启）`,
    );
    return fallback;
  }
  return normalized;
}

// Same shape as maxSlotsFromEnv: an empty environment variable means "not set".
// Unlike the slot count, a non-positive or non-numeric timeout is meaningless,
// so it is ignored and the config file (or the default) decides instead.
function approvalTimeoutMsFromEnv() {
  const fromEnv = process.env.CB_APPROVAL_TIMEOUT_MS;
  if (!fromEnv || fromEnv.trim() === "") return undefined;
  const raw = Number(fromEnv);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

// Out-of-range config values are clamped, not rejected, for the same reason as
// maxSlots: running with a safe bound beats refusing to start. A non-number
// falls back to the default. Both are logged once per distinct input, because
// the caller re-reads the file on every use and a warning per call is noise.
function resolveApprovalTimeoutMs(rawText) {
  const raw = Number(rawText ?? DEFAULT_APPROVAL_TIMEOUT_SEC);
  if (!Number.isFinite(raw)) {
    log(`approval.timeoutSec ${JSON.stringify(rawText)} is not a number; using ${DEFAULT_APPROVAL_TIMEOUT_SEC}`);
    return DEFAULT_APPROVAL_TIMEOUT_MS;
  }
  const clamped = Math.min(
    APPROVAL_TIMEOUT.maxSec,
    Math.max(APPROVAL_TIMEOUT.minSec, Math.trunc(raw)),
  );
  if (clamped !== raw) {
    log(`approval.timeoutSec ${rawText} clamped to ${clamped} (range ${APPROVAL_TIMEOUT.minSec}-${APPROVAL_TIMEOUT.maxSec})`);
  }
  return clamped * 1000;
}

// The values as of process start. They seed the live reader below and stay in
// the startup log, which records what was actually in effect at boot.
const MAX_SLOTS = resolveMaxSlots(maxSlotsFromEnv() ?? CONFIG?.limits?.maxSlots ?? DEFAULT_MAX_SLOTS);
const STARTUP_AGENTS_RAW = agentsFromEnv() ?? CONFIG?.agents ?? null;
const AGENTS = resolveAgents(STARTUP_AGENTS_RAW, agentsFromEnv() ? "CB_AGENTS" : "agents");
const APPROVAL_TIMEOUT_MS =
  approvalTimeoutMsFromEnv() ?? resolveApprovalTimeoutMs(CONFIG?.approval?.timeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC);

// The settings page writes broker.config.json while this process keeps running,
// so a value read only at startup would need a DSH restart to take effect. The
// file is a few hundred bytes, so it is simply read on every call: a stat-based
// cache keyed on mtime plus size can miss a rewrite that lands in the same
// millisecond with the same length. A failed read keeps the last good values and
// logs once, because a broken edit must not break tasks that are already running.
const live = {
  maxSlots: MAX_SLOTS,
  agents: AGENTS,
  approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
  tdai: resolveTdai(CONFIG?.tdai),
  anysearch: resolveAnysearch(CONFIG?.anysearch),
};
let configReadFailureLogged = false;
// The raw inputs behind `live`. The file is re-read every call, but only changed
// input is resolved again — otherwise a clamped value would repeat its warning
// on every scheduling decision.
let liveSource = JSON.stringify([
  maxSlotsFromEnv() ?? CONFIG?.limits?.maxSlots ?? null,
  agentsFromEnv() ?? CONFIG?.agents ?? null,
  approvalTimeoutMsFromEnv() ?? null,
  CONFIG?.approval?.timeoutSec ?? null,
  CONFIG?.tdai ?? null,
  CONFIG?.anysearch ?? null,
]);

function liveSettings() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch (err) {
    // No file is the normal "not configured" state; anything else is worth one
    // line, not one per task.
    if (err.code !== "ENOENT" && !configReadFailureLogged) {
      log(`config unreadable (${CONFIG_FILE}): ${err.message}`);
      configReadFailureLogged = true;
    }
    return live;
  }
  configReadFailureLogged = false;

  const rawSlots = maxSlotsFromEnv() ?? parsed?.limits?.maxSlots ?? null;
  const fromEnv = agentsFromEnv();
  const rawAgents = fromEnv ?? parsed?.agents ?? null;
  // Two different units on purpose: the environment is already milliseconds,
  // the file is seconds. Only the file value goes through the range clamp.
  const rawTimeoutMs = approvalTimeoutMsFromEnv() ?? null;
  const rawTimeoutSec = parsed?.approval?.timeoutSec ?? null;
  const rawTdai = parsed?.tdai ?? null;
  const rawAnysearch = parsed?.anysearch ?? null;
  const source = JSON.stringify([rawSlots, rawAgents, rawTimeoutMs, rawTimeoutSec, rawTdai, rawAnysearch]);
  if (source === liveSource) return live;

  const maxSlots = resolveMaxSlots(rawSlots ?? DEFAULT_MAX_SLOTS);
  const agents = resolveAgents(rawAgents, fromEnv ? "CB_AGENTS" : "agents");
  const approvalTimeoutMs =
    rawTimeoutMs ?? resolveApprovalTimeoutMs(rawTimeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC);
  const tdai = resolveTdai(rawTdai);
  const anysearch = resolveAnysearch(rawAnysearch);
  liveSource = source;
  if (
    maxSlots !== live.maxSlots ||
    approvalTimeoutMs !== live.approvalTimeoutMs ||
    JSON.stringify(agents) !== JSON.stringify(live.agents) ||
    JSON.stringify(tdai) !== JSON.stringify(live.tdai) ||
    JSON.stringify(anysearch) !== JSON.stringify(live.anysearch)
  ) {
    live.maxSlots = maxSlots;
    live.agents = agents;
    live.approvalTimeoutMs = approvalTimeoutMs;
    live.tdai = tdai;
    live.anysearch = anysearch;
    log(
      `config reloaded: maxSlots=${maxSlots} agents=${agents.enabled.join(",")} bypass=${JSON.stringify(agents.bypass)} approvalTimeout=${Math.round(approvalTimeoutMs / 1000)}s tdai=${tdai.enabled ? "on" : "off"} anysearch=${anysearch.enabled ? (anysearchReady(anysearch) ? "on" : "incomplete") : "off"}`,
    );
  }
  return live;
}

/**
 * The TDAI section as it stands right now.
 *
 * Called on the delegation path, so it never throws and never probes: an
 * incomplete section is simply "not ready", which the envelope reads as "render
 * nothing".
 */
function liveTdai() {
  return liveSettings().tdai;
}

/** Switched on *and* everything the memory service needs is filled in. */
function tdaiReady(tdai) {
  return Boolean(tdai?.enabled) && (tdai.missing?.length ?? 0) === 0;
}

/** Switched on, required fields filled and the API address is HTTPS. */
function anysearchReady(anysearch) {
  return (
    Boolean(anysearch?.enabled) &&
    (anysearch.missing?.length ?? 0) === 0 &&
    isHttpsUrl(anysearch.apiUrl)
  );
}

function liveAnysearch() {
  return liveSettings().anysearch;
}

// One proxy per broker process. It binds lazily inside prepareSearchTurn and
// closes itself when the last per-round credential is revoked. The handler
// re-reads liveAnysearch() on every request, so the real key can change while
// tasks are running without exposing it to workers.
const searchProxy = new AnySearchProxy({
  getConfig: () => liveAnysearch(),
  log: (message) => log(`anysearch: ${message}`),
});

function shutdownSearchProxy() {
  try {
    searchProxy.shutdown();
  } catch {
    // Shutdown is best-effort; the process is going away anyway.
  }
}

// Ten per slot: the queue is a waiting room, not storage. Every unfinished task
// already owns a directory and a promise of a ~450 MB process, so an unbounded
// queue is how one caller pins the machine before a single slot frees. Deriving
// the bound from maxSlots means there is no second setting to tune, and the
// supported slot range 1-8 puts the cap between 10 and 80. The literal clamp
// keeps that promise if a later release ever widens maxSlots.
const PENDING_PER_SLOT = 10;
const PENDING_CAP_MIN = 10;
const PENDING_CAP_MAX = 80;

function pendingCapFor(maxSlots) {
  return Math.max(PENDING_CAP_MIN, Math.min(PENDING_CAP_MAX, PENDING_PER_SLOT * maxSlots));
}

// What the scheduler and the admission check need from the live reader: how many
// tasks may run at once, and how many unfinished tasks may exist at all. Both
// come out of the same read, so a saved maxSlots moves the pair together.
function liveLimits() {
  const { maxSlots } = liveSettings();
  return { maxSlots, pendingCap: pendingCapFor(maxSlots) };
}

// Which Agent CLIs may take a new task: the ticked ones, read live so a saved
// setting applies to the next worker_start without a restart.
function liveAgents() {
  return liveSettings().agents.enabled;
}

// Whether the broker passes this CLI's own bypass flag. Read live at spawn
// time, so switching it off applies to the next process without a restart.
// Anything but an explicit false keeps the old always-bypass behaviour.
function liveBypass(agentId) {
  return liveSettings().agents.bypass[agentId] !== false;
}

// The approval bound, from the same live reader: a saved setting applies to the
// next command that parks, and to the remaining seconds the status reports.
function liveApprovalTimeoutMs() {
  return liveSettings().approvalTimeoutMs;
}

/**
 * Classify a failure by what it says, not by the number it carries.
 *
 * The CLIs do not agree on error codes, and none of them promises a stable one,
 * so codes cannot be the rule. What every failure does carry is a readable
 * message; the wording is the one thing they share, so it is the only rule that
 * can serve all of them.
 *
 * The order is deliberate:
 *
 *   1. "custom model" first. Both vendors phrase a custom-model credential
 *      failure as "Authentication … custom model …", and neither of them means
 *      "you are logged out" — answering that with worker_login sends the caller
 *      after the wrong fix. The whole custom-model family is left as `other`.
 *   2. quota before auth. CodeBuddy answers a login throttle with 429 and a
 *      message about authentication attempts; "limit" is the truer signal there.
 *   3. auth last, because `login` and `expired` are the loosest of the words.
 *
 * Fragments only, never whole sentences: the quota text differs per vendor and
 * per version ("Quota exceeded" / "quota has been exhausted" / "reached your
 * usage limit" / "request limit has been reached"), but every variant contains
 * one of the fragments below.
 */
function classifyFailureText(text) {
  const value = typeof text === "string" ? text : "";
  if (/custom model/i.test(value)) return { kind: "other" };
  if (/quota|limit|too many requests|配额|限制/i.test(value)) return { kind: "quota" };
  if (/authentication|expired|login|登录/i.test(value)) return { kind: "auth" };
  return { kind: "other" };
}

/** The thrown-error path: ACP puts the reason on the error object. */
function classifyRuntimeError(err) {
  const rpc = err?.rpc;
  return classifyFailureText(`${rpc?.message ?? ""} ${err?.message ?? ""}`);
}

/**
 * Open a terminal with the CLI so the user can log in.
 *
 * Deliberately only opens a window and explains what will happen there. The
 * broker could follow the login flow itself, but the CLI offers several login
 * options and choosing one is the user's decision, not ours. A fresh install
 * also has no trusted directory yet, so the CLI may ask
 * which directory to trust before it even offers the login screen. Both
 * questions can only be answered by a person in that window.
 *
 * The hints are the same for every CLI on purpose: whether a trust prompt shows
 * up is the CLI's own rule, and reading its settings file to predict it would
 * make the broker a reader of configuration it does not own.
 */
function loginHints(adapter) {
  return [
    `窗口会用 ${adapter.label} 自己的登录流程；如果它先问"信任哪个目录"，那是它自己的安全确认，请在那个窗口里回答。`,
    "然后按提示选择登录站点、完成授权。",
    "登录完成后可以关掉那个窗口，再重新委派任务。",
  ];
}

/** One adapter's login window. `started` says whether anything was opened. */
function openLoginFor(adapter, cwd) {
  const cli = adapter.findCli();
  if (!cli.path) {
    return {
      started: false,
      agent: adapter.id,
      searched: cli.searched,
      explicit: Boolean(cli.explicit),
      install_commands: adapter.install,
      docs: adapter.docs ?? null,
      note: `没有找到 ${adapter.label}（${adapter.id}），无法打开登录窗口。`,
    };
  }
  // The CLI asks whether it may trust its working directory when that directory
  // is not covered by its own trustedDirectories. Passing `cwd` does not grant
  // anything: it only makes the window open where the caller's session lives, so
  // the log-in window and the delegated tasks share one workspace.
  const dir = cwd || DEFAULT_CWD;
  if (!fs.existsSync(dir)) {
    return { started: false, agent: adapter.id, cli: cli.path, cwd: dir, note: `工作目录不存在：${dir}` };
  }
  const hints = loginHints(adapter);
  // CodeBuddy logs in from the CLI itself; QoderCN has a `login` subcommand.
  const login = adapter.loginCommand(cli.path);
  const command = [login.command, ...login.args].join(" ");
  if (process.platform !== "win32") {
    return {
      started: false,
      agent: adapter.id,
      cli: cli.path,
      cwd: dir,
      command,
      hints,
      note: "请在任意终端运行上面的命令并完成登录。",
    };
  }
  try {
    // `/D` is `start`'s own "start in" switch; passing the directory as the
    // process cwd would not survive the extra cmd.exe hop.
    const child = spawn("cmd.exe", ["/c", "start", "", "/D", dir, login.command, ...login.args], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return {
      started: true,
      agent: adapter.id,
      cli: cli.path,
      cwd: dir,
      command,
      hints,
      note: `已打开 ${adapter.label} 登录窗口，请在那个窗口里完成登录；登录后重新委派任务即可。`,
    };
  } catch (err) {
    return {
      started: false,
      agent: adapter.id,
      cli: cli.path,
      cwd: dir,
      command,
      hints,
      note: `打开窗口失败：${err.message}。请在终端手动运行上面的命令并完成登录。`,
    };
  }
}

/**
 * worker_login.agents: which CLIs to log in, named explicitly.
 *
 * Required rather than defaulted: opening a terminal window is visible on the
 * user's desktop, so the caller has to say what it wants opened instead of
 * inheriting a default that may no longer match the task's agent.
 */
function normalizeLoginAgents(value) {
  if (value == null) {
    throw new Error(`worker_login.agents 必填：请显式指定要登录的 Agent，例如 ["codebuddy"]；合法值：${AGENT_IDS.join(", ")}`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`worker_login.agents 必须是字符串数组；合法值：${AGENT_IDS.join(", ")}`);
  }
  if (value.length < 1 || value.length > AGENT_IDS.length) {
    throw new Error(`worker_login.agents 需要 1~${AGENT_IDS.length} 个 id，收到 ${value.length} 个`);
  }
  const out = [];
  for (const item of value) {
    const adapter = byId(item);
    if (!adapter) throw new Error(`未知的 Agent ${JSON.stringify(item)}；合法值：${AGENT_IDS.join(", ")}`);
    if (!out.includes(adapter.id)) out.push(adapter.id);
  }
  return out;
}

function openLogin(agentIds, cwd) {
  const requested = normalizeLoginAgents(agentIds);
  const opened = [];
  const errors = [];
  for (const id of requested) {
    const adapter = byId(id);
    let result;
    try {
      result = openLoginFor(adapter, cwd);
    } catch (err) {
      errors.push({ agent: id, error: err.message });
      continue;
    }
    if (result.started) {
      opened.push({ agent: id, command: result.command, cwd: result.cwd, hints: result.hints });
      continue;
    }
    // Not opened is not always an error the caller caused: on POSIX there is no
    // window to open, and a missing CLI needs its install route. Both go in
    // errors because `opened` promises a window that is now on screen.
    errors.push({
      agent: id,
      error: result.note,
      ...(result.command ? { command: result.command } : {}),
      ...(result.cwd ? { cwd: result.cwd } : {}),
      ...(result.searched
        ? {
            searched: result.searched,
            explicit: result.explicit,
            install_commands: result.install_commands,
            docs: result.docs,
          }
        : {}),
      ...(result.hints ? { hints: result.hints } : {}),
    });
  }
  return { opened, errors };
}


// Task layout: tasks/<ag_session_id>/<stage>/<task_id>/. `produced` holds what the
// caller has not signed off yet; `consumed` holds what it has. This is the only
// shape recognised: a directory that does not match it is ignored, never read
// and never reported.
const TASKS_DIR = path.join(HOME, "tasks");
fs.mkdirSync(TASKS_DIR, { recursive: true });

// An id this broker owns, not one DSH hands down. The model generates the first
// one and reuses it; the prefix is what keeps it apart from a DSH session id in
// a directory listing or a log line. Shape only — who generated it is not
// checkable, so the regex is the whole guarantee.
const AG_SESSION_ID_RE = /^ag-session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGES = ["produced", "consumed"];
// "This task is over, so it may be signed off." `idle` belongs here: the worker
// finished its turn and is waiting to be read, not still working.
const RECEIVABLE_STATES = new Set(["completed", "failed", "cancelled", "interrupted", "idle"]);
// What worker_result treats as "needs the caller's attention". `idle` must be in
// it — otherwise the result of a turn started by worker_send is invisible: the
// task never leaves idle, so a scan without it would wait out the full timeout.
const ATTENTION_STATES = new Set(["waiting_approval", ...RECEIVABLE_STATES]);
// A task that holds a process right now. A queued task has not started yet, so
// it weighs less when choosing an agent (see TaskManager.pickAgent).
const BUSY_STATES = new Set(["running", "waiting_approval"]);
// How long worker_result blocks when nothing needs the caller. Minutes, because
// a task that legitimately runs ten of them is the case this exists for.
const RESULT_WAIT_MS = durationFromEnv("CB_RESULT_WAIT_MIN", 30, 60_000, { min: 0 });
const RESULT_RETRY_MS = 2000;

/** Validate a session id before it becomes a path segment. */
function assertAgSessionId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new Error(
      "ag_session_id 必填：第一次派单时自己生成一个 ag-session-<UUID>，此后所有调用沿用同一个值。",
    );
  }
  // The UUID shape rules out "." and ".." on its own, and no other character
  // that could escape the tasks directory survives the class.
  if (!AG_SESSION_ID_RE.test(text)) {
    throw new Error(
      `ag_session_id 非法：${JSON.stringify(text)}；格式必须是 ag-session-<UUID>。换一个 ID 等于换了一个会话，之前派出的任务会查不到。`,
    );
  }
  return text;
}

function stageDir(agSessionId, stage) {
  return path.join(TASKS_DIR, agSessionId, stage);
}

function taskDirIn(agSessionId, stage, id) {
  return path.join(stageDir(agSessionId, stage), id);
}

function listDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

// A session root is a directory under tasks/ that holds at least one bucket;
// anything else is not this layout and is silently skipped.
function sessionIdsOnDisk() {
  return listDirs(TASKS_DIR).filter((name) =>
    listDirs(path.join(TASKS_DIR, name)).some((child) => STAGES.includes(child)),
  );
}

/**
 * Where a task lives on disk.
 *
 * Search order is produced before consumed because an id that somehow exists in
 * both is the live copy. Only `tasks/<ag_session_id>/<stage>/<task_id>/` counts;
 * the id is checked for separators first: status, end and send take it from the
 * caller, so it must never become a path of its own.
 */
function locateTaskDir(id) {
  if (typeof id !== "string" || !id || id === "." || id === ".." || /[\\/]/.test(id)) return null;
  for (const sid of sessionIdsOnDisk()) {
    for (const stage of STAGES) {
      const dir = taskDirIn(sid, stage, id);
      if (fs.existsSync(path.join(dir, "meta.json"))) return { dir, agSessionId: sid, stage };
    }
  }
  return null;
}

function taskIdTaken(id) {
  for (const sid of sessionIdsOnDisk()) {
    for (const stage of STAGES) {
      if (fs.existsSync(taskDirIn(sid, stage, id))) return true;
    }
  }
  return false;
}

/** Every task directory on disk: tasks/<ag_session_id>/<stage>/<task_id>/. */
function diskTaskEntries() {
  const out = [];
  for (const sid of sessionIdsOnDisk()) {
    for (const stage of STAGES) {
      for (const id of listDirs(path.join(TASKS_DIR, sid, stage))) {
        out.push({ id, agSessionId: sid, stage, dir: path.join(TASKS_DIR, sid, stage, id) });
      }
    }
  }
  return out;
}

/** 1~`max` task ids, deduplicated; also the shape every list-taking tool needs. */
function normalizeTaskIds(value, label, max = 20) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} 必须是 1~${max} 个 task_id 的数组`);
  }
  const ids = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  if (!ids.length) throw new Error(`${label} 中没有有效的 task_id`);
  if (ids.length > max) throw new Error(`${label} 最多 ${max} 个，收到 ${ids.length} 个`);
  return [...new Set(ids)];
}

/**
 * Move a task directory between produced/ and consumed/.
 *
 * `task.dir` is updated in the same step: every later write goes through it, so
 * a stale path would recreate the directory under produced/ and leave the task
 * looking unconsumed (and duplicated) after the next persist.
 */
function moveTaskStage(task, stage) {
  if (task.stage === stage) return false;
  if (!task.agSessionId) throw new Error(`任务 ${task.id} 没有 session 归属，无法在 produced/consumed 之间搬迁`);
  const target = taskDirIn(task.agSessionId, stage, task.id);
  if (path.resolve(target) === path.resolve(task.dir)) {
    task.stage = stage;
    return false;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) throw new Error(`目标目录已存在，未覆盖：${target}`);
  fs.renameSync(task.dir, target);
  task.dir = target;
  task.stage = stage;
  return true;
}

function log(...args) {
  const line = `[broker] ${args.join(" ")}\n`;
  process.stderr.write(line);
  // Keep a copy on disk so a broker started by DSH (whose stderr nobody reads)
  // still leaves a trail. The file name is recomputed per write, so a run that
  // crosses midnight rolls into the new day's file instead of renaming or
  // truncating anything. Logging must never break a task: any failure here is
  // swallowed and stderr above remains the source of truth.
  try {
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOGS_DIR, `broker-${stamp}.log`), `${d.toISOString()} ${line}`, "utf8");
  } catch {
    // ignore: a read-only or full disk must not take the broker down
  }
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * A task id no other task is using.
 *
 * Minute resolution gave 900 buckets shared by every task started in the same
 * minute, and `tasks.set(id, task)` silently replaced the earlier one — along
 * with the directory both would have written. Seconds widen the window and the
 * check below makes a collision impossible rather than unlikely: memory catches
 * the tasks of this process, the directory catches the ones from before a
 * restart.
 */
function taskId(taken = new Set()) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const seq = String(Math.floor(Math.random() * 900) + 100);
    const id = `wt-${stamp}-${seq}`;
    if (taken.has(id) || taskIdTaken(id)) continue;
    return id;
  }
  throw new Error(`无法生成唯一的 task id：wt-${stamp}-* 连续 20 次与已有任务冲突，请稍后重试`);
}

// Every CLI process a task owns, so shutdown can take them all down. There is no
// shared runtime to attach to any more: one task, one process.
const liveClients = new Set();

/**
 * Environment for a delegated CLI.
 *
 * Each adapter declares which inherited variables make its CLI non-standalone:
 * a CLI that sees the host's identity behaves as part of the host rather than as
 * a standalone install. The broker's own configuration is stripped for the same
 * reason it always was: a delegated task must not see where the live release and
 * the task store are.
 */
function cliEnv(adapter) {
  const keep = new Set((adapter.envPolicy?.keep ?? []).map((name) => name.toUpperCase()));
  const prefixes = (adapter.envPolicy?.stripPrefixes ?? []).map((prefix) => prefix.toUpperCase());
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const up = key.toUpperCase();
    if (prefixes.some((prefix) => up.startsWith(prefix)) && !keep.has(up)) {
      delete env[key];
      continue;
    }
  }
  delete env.SERVER__PORT;
  delete env.SERVER__HOST;
  for (const key of Object.keys(env)) {
    // CB_CLI_PATH_CODEBUDDY / CB_CLI_PATH_QODERCN and CB_AGENTS are how the
    // suite points the broker at a fake CLI; they are the broker's wiring, not
    // the task's. The prefix match covers both per-agent CLI path variables.
    if (
      key.startsWith("CB_BROKER_") ||
      key.startsWith("CB_TDAI_") ||
      key.startsWith("CB_ANYSEARCH_") ||
      key.startsWith("CB_CLI_PATH") ||
      key === "CB_AGENTS"
    ) {
      delete env[key];
    }
  }
  return env;
}

/** Spawn one ACP process for one task, with that task's Agent CLI adapter. */
function spawnCli(cliPath, cwd, onPermissionRequest, adapter, bypass = true) {
  const client = RuntimeClient.start({
    command: cliPath,
    args: adapter.spawnArgs({ bypass }),
    cwd,
    env: cliEnv(adapter),
    onPermissionRequest,
  });
  liveClients.add(client);
  // A spawn that fails (ENOENT, EINVAL) emits 'error' and never 'exit', so both
  // have to forget the client: one leaked entry means shutdown still tries to
  // close a process that was never born. Set#delete is idempotent, so a normal
  // exit that also surfaces an error removes it once.
  const forget = () => liveClients.delete(client);
  client.child.once("error", forget);
  client.child.once("exit", forget);
  return client;
}

function closeAllClients() {
  for (const client of [...liveClients]) client.close();
  liveClients.clear();
}

process.on("exit", () => {
  closeAllClients();
  shutdownSearchProxy();
});
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    closeAllClients();
    shutdownSearchProxy();
    process.exit(0);
  });
}
// DSH closes the MCP pipe when it quits; that is the signal to take children down.
process.stdin.on("close", () => {
  closeAllClients();
  shutdownSearchProxy();
  process.exit(0);
});

// Write through a temp file plus rename, so a crash mid-write leaves the old
// complete file intact instead of a truncated one. Same directory, so the
// rename is an atomic replace on both POSIX and Windows. The temp name carries
// the pid and a random suffix: two writers sharing one `.tmp` would let one
// rename the other's half-written file into place.
function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The temp file may not exist; the original file is untouched either way.
    }
    throw err;
  }
}

function persist(task) {
  try {
    // task.dir, never a freshly joined path: worker_end and worker_send move the
    // directory, and writing to the old location would recreate a stub under
    // produced/ that the next scan would report as a separate, unfinished task.
    if (!task.dir) throw new Error(`task ${task.id} has no dir`);
    const dir = task.dir;
    fs.mkdirSync(dir, { recursive: true });
    // persisted_state lets a later process tell whether this task was still
    // running when the broker died. owner says *which* process that was, so a
    // second broker sharing this directory can tell "abandoned" from "still
    // running in another window" instead of rewriting every record it sees.
    writeAtomic(
      path.join(dir, "meta.json"),
      JSON.stringify({ ...task.meta, owner: OWNER, persisted_state: task.state }, null, 2),
    );
    if (task.report) writeAtomic(path.join(dir, "report.json"), JSON.stringify(task.report, null, 2));
    // Full worker output, so a long answer is never lost to an inline limit.
    if (task.transcript) writeAtomic(path.join(dir, "output.md"), task.transcript);
  } catch (err) {
    log("persist failed:", err.message);
  }
}

// process.kill(pid, 0) is the portable "does this pid exist" probe: it sends no
// signal and raises ESRCH when nothing is there. EPERM means the process does
// exist but is not ours to signal — still alive.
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

// A record belongs to another *live* instance only when that instance runs on
// this host and its pid still exists. A different host cannot be probed, and a
// shared directory across machines is a copy rather than a live owner, so such
// a record is treated as abandoned.
function ownedByLiveOtherInstance(owner) {
  if (!owner || typeof owner !== "object") return false;
  if (owner.instance === INSTANCE_ID) return false;
  if (owner.host !== os.hostname()) return false;
  return pidAlive(owner.pid);
}

function readMetaJson(metaPath) {
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function appendEvent(task, event) {
  try {
    if (!task.dir) return;
    fs.mkdirSync(task.dir, { recursive: true });
    fs.appendFileSync(path.join(task.dir, "events.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  } catch {
    // logging failures must not break task execution
  }
}

// Thrown when the caller cancelled the task while it was still starting up.
// This is not a failure to report: the stop path already recorded the state, and
// turning it into "failed" would describe an error that never happened.
class Cancelled extends Error {
  constructor() {
    super("task cancelled");
    this.cancelled = true;
  }
}

/**
 * One JSON POST, with a hard timeout and no pooled socket.
 *
 * `node:http` rather than the global `fetch`: the broker runs under
 * ELECTRON_RUN_AS_NODE, and an Electron whose bundled Node predates fetch would
 * fail silently — TDAI would simply never inject, which is the hardest kind of
 * bug to notice. `agent: false` keeps the connection one-shot, so nothing stays
 * open after an envelope has been built.
 */
function postJson(url, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const payload = Buffer.from(JSON.stringify(body ?? {}), "utf8");
    const request = (target.protocol === "https:" ? https : http).request(
      target,
      {
        method: "POST",
        agent: false,
        headers: { ...headers, "content-length": payload.length },
        timeout: timeoutMs,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`HTTP ${response.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`response is not JSON: ${text.slice(0, 120)}`));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error(`timed out after ${timeoutMs}ms`)));
    request.on("error", reject);
    request.end(payload);
  });
}

const EMPTY_PROFILE = { l3: "", paths: [] };
// One delegation used to pull ~105 KB, and a single PR can dispatch ten tasks in
// a row. The backend refreshes the scenario index no faster than every 900 s, so
// a five-minute copy is always recent enough. Failures get a short TTL instead:
// retrying them every task would pay the timeout each time, while caching a blip
// for five minutes would hide L3 for five minutes.
const PROFILE_TTL_MS = 5 * 60_000;
const PROFILE_FAIL_TTL_MS = 60_000;
const PROFILE_TIMEOUT_MS = 5000;
const PROFILE_L3_MAX = 6000;
const PROFILE_L2_MAX = 20;
let profileCache = null;
let profilePending = null;

/** Identity travels in headers, per request; core wants all of them. */
function tdaiHeaders(tdai) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${tdai.apiKey}`,
    "x-tdai-service-id": tdai.serviceId,
    "x-tdai-user-id": tdai.userId,
    "x-tdai-team-id": tdai.teamId,
    "x-tdai-agent-id": tdai.agentId,
  };
}

/**
 * Shift markdown headings down two levels, leaving fenced code alone.
 *
 * L3 is a document of its own — `# Team Operating Doctrine`, then five `##`
 * sections. Injected under `## 团队工作准则`, its headings would sit level with
 * the envelope's own `# 任务` and `## 场景索引`, so a reader could not tell where
 * the doctrine ends and the index begins. Two levels put them at H3/H4, nested
 * where they belong. Fences are skipped so a `#` inside a command example keeps
 * meaning a comment.
 */
function demoteHeadings(text) {
  let fenced = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      const match = line.match(/^(#{1,6})(\s)/);
      if (!match) return line;
      return `${"#".repeat(Math.min(6, match[1].length + 2))}${line.slice(match[1].length)}`;
    })
    .join("\n");
}

function capText(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

/**
 * L3 without its scene navigation, demoted to fit under the envelope heading.
 *
 * The navigation block is 26 KB of the 27 KB document and duplicates the L2
 * index; keeping it would also bring back the `scene_blocks/` paths the read API
 * rejects. The heading is matched without its emoji, so a change to that glyph
 * cannot silently disable the trim.
 */
function trimL3(content) {
  const text = typeof content === "string" ? content : "";
  if (!text) return "";
  const lines = text.split("\n");
  const cut = lines.findIndex((line) => /^##\s+.*Scene Navigation/.test(line));
  const body = (cut >= 0 ? lines.slice(0, cut) : lines).join("\n").replace(/\s+$/, "");
  return capText(demoteHeadings(body), PROFILE_L3_MAX);
}

/** L2 as paths only: summaries average 1.7 KB each and never fit a task pack. */
function pickPaths(entries) {
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const value = typeof entry?.path === "string" ? entry.path.trim() : "";
    if (!value || value.endsWith("/")) continue;
    out.push(value);
    if (out.length >= PROFILE_L2_MAX) break;
  }
  return out;
}

async function fetchProfile(tdai) {
  const headers = tdaiHeaders(tdai);
  // The two reads are independent and each is useful on its own: a failed
  // scenario list must not cost the worker its doctrine, and vice versa.
  const [core, scenarios] = await Promise.allSettled([
    postJson(
      `${tdai.memoryUrl}/core/read`,
      { team_id: tdai.teamId, agent_id: tdai.agentId },
      headers,
      PROFILE_TIMEOUT_MS,
    ),
    postJson(`${tdai.memoryUrl}/scenario/ls`, { path_prefix: "" }, headers, PROFILE_TIMEOUT_MS),
  ]);
  const failures = [];
  let l3 = "";
  let paths = [];
  if (core.status === "fulfilled") l3 = trimL3(core.value?.data?.content);
  else failures.push(`core/read: ${core.reason?.message ?? core.reason}`);
  if (scenarios.status === "fulfilled") paths = pickPaths(scenarios.value?.data?.entries);
  else failures.push(`scenario/ls: ${scenarios.reason?.message ?? scenarios.reason}`);
  return { profile: { l3, paths }, failures };
}

/**
 * L3 text plus L2 paths, cached briefly and never fatal.
 *
 * A TDAI outage must not block a delegation: every failure path returns an empty
 * profile, and the envelope then renders the entry points alone. The cache is
 * keyed on the resolved addresses and identity, so editing any of them in the
 * settings page takes effect on the next task instead of after the TTL.
 */
async function loadProfile() {
  const tdai = liveTdai();
  if (!tdaiReady(tdai)) return EMPTY_PROFILE;
  const key = [tdai.memoryUrl, tdai.serviceId, tdai.userId, tdai.teamId, tdai.agentId].join("\n");
  if (profileCache && profileCache.key === key) {
    const ttl = profileCache.ok ? PROFILE_TTL_MS : PROFILE_FAIL_TTL_MS;
    if (Date.now() - profileCache.at < ttl) return profileCache.value;
  }
  // A burst of worker_starts shares one fetch instead of one per task.
  if (profilePending && profilePending.key === key) return profilePending.promise;

  const promise = fetchProfile(tdai)
    .then(({ profile, failures }) => {
      if (failures.length) log(`tdai profile incomplete (${tdai.memoryUrl}): ${failures.join("; ")}`);
      profileCache = { key, at: Date.now(), ok: failures.length === 0, value: profile };
      return profile;
    })
    .catch((err) => {
      log(`tdai profile unavailable (${tdai.memoryUrl}): ${err?.message ?? err}`);
      profileCache = { key, at: Date.now(), ok: false, value: EMPTY_PROFILE };
      return EMPTY_PROFILE;
    })
    .finally(() => {
      if (profilePending?.promise === promise) profilePending = null;
    });
  profilePending = { key, promise };
  return promise;
}

/**
 * The read-only entry block, or null when nothing should be injected.
 *
 * Off is the default: the block appears only after the settings page has both
 * switched TDAI on and filled everything `memoryUrl` needs. Knowledge is
 * optional — a deployment that only uses memory and skills keeps those sections
 * and simply has no knowledge one.
 */
function tdaiBlock(profile) {
  const tdai = liveTdai();
  if (!tdaiReady(tdai)) return null;

  const lines = ["# 可用资料（只读）", "", "以下服务都只读、都直连："];
  if (tdai.knowledgeUrl) lines.push(`  知识库     ${tdai.knowledgeUrl}`);
  lines.push(`  记忆与技能  ${tdai.memoryUrl}`, "");
  lines.push(
    "公共请求头（每条 curl 都要带，请求体必须按 UTF-8 字节发送：稳妥做法是 JSON 写入 UTF-8 文件后 curl --data-binary @文件，或用 node/python 发送。）：",
    "  content-type: application/json; charset=utf-8",
    `  authorization: Bearer ${tdai.apiKey}`,
    `  x-tdai-service-id: ${tdai.serviceId}`,
    `  x-tdai-user-id: ${tdai.userId}`,
    `  x-tdai-team-id: ${tdai.teamId}`,
    `  x-tdai-agent-id: ${tdai.agentId}`,
    "",
  );

  if (profile?.l3) {
    lines.push("## 工作准则（L3，必读）", profile.l3, "");
  }
  if (profile?.paths?.length) {
    lines.push(
      "## 场景索引（L2，只给路径）",
      ...profile.paths.map((path) => `- ${path}`),
      "",
      "需要正文时（一次只读一篇）：",
      `POST ${tdai.memoryUrl}/scenario/read  {"path": "<从上面原样复制>"}   → data.content`,
      "path 必须逐字复制，**不要加 scene_blocks/ 前缀**：带了前缀接口不报错，但返回空正文。",
      "返回空就是 path 错了，不是没有内容。同一 path 只读一次，要点写进报告。",
      `列表为空或要最新的：POST ${tdai.memoryUrl}/scenario/ls  {"path_prefix": ""}   → data.entries[]`,
      "",
    );
  }

  lines.push(
    "## 记忆检索（L1 / L0）",
    `  POST ${tdai.memoryUrl}/atomic/search        {"query": "...", "limit": 5}   → data.items[]     偏好 / 结论 / 规则`,
    `  POST ${tdai.memoryUrl}/conversation/search  {"query": "...", "limit": 5}   → data.messages[]  原话 / 时间线`,
    "每轮这两类检索合计不超过 3 次；查不到就写进「未决」，不要编。",
    "",
    "## Skill 技能",
    `  POST ${tdai.memoryUrl}/skill/search      {"query": "2-5 个关键词", "top_k": 5}                      → data.items[]`,
    `  POST ${tdai.memoryUrl}/skill/get         {"skill_id": "skl-...", "include_content": true, "include_manifest": true}`,
    `  POST ${tdai.memoryUrl}/skill/files/read  {"skill_id": "skl-...", "path": "scripts/x.sh"}`,
    "搜到且相关就必须加载，其中的 SOP / 命令 / 验收标准优先于你的通用做法。",
    "",
  );

  if (tdai.knowledgeUrl) {
    lines.push(
      "## 知识库",
      "先列出可用资源，再取 id（team_id 见上面的请求头）：",
      `  POST ${tdai.knowledgeUrl}/wiki/list        {"team_id": "${tdai.teamId}"}   → data.items[].wiki_id`,
      `  POST ${tdai.knowledgeUrl}/code-graph/list  {"team_id": "${tdai.teamId}"}   → data.items[].code_graph_id`,
      "判据：跨文件结构 / 调用链 / 影响面 → code-graph；为什么这么设计 / 历史决策 → wiki；某段代码此刻的精确内容 → 读源码。",
      `用法：POST ${tdai.knowledgeUrl}/tools/list  {"knowledge_id": "<id>"}  取工具名；`,
      `      POST ${tdai.knowledgeUrl}/tools/call  {"knowledge_id": "<id>", "tool_name": "<tool>", "params": {}}  执行。`,
      "",
    );
  }

  lines.push(
    "## 使用须知",
    "- 以上都是入口不是结论：关键结论用工具自己核对，不要只信任务里的转述。",
    "- 查不到或做不到的写进「未决」，不要猜。",
    "- 这些都是只读接口，不要尝试写记忆或改 skill。",
  );

  return lines.join("\n");
}

/**
 * The role frame plus the user's own words, rendered as the first thing a
 * worker reads.
 *
 * A raw request often carries delegation-shaped instructions ("hand this to a
 * worker", "let the sub agent split it"). Read without a frame, the worker
 * spends its first turns working out whether it is the delegator. So the frame
 * comes *before* the quote, and it splits the request's instructions in two:
 * who-should-do-it (already settled — that is you) and what-not-to-do (still
 * binding, and dropping these is the expensive mistake). The quote is
 * blockquoted so it reads as a citation rather than a command.
 */
function requestBlock(ask) {
  const text = typeof ask === "string" ? ask.trim() : "";
  if (!text) return null;
  return [
    "# 任务角色",
    `你是执行者 ${SERVER_NAME}，不是调度者。下面「原始请求」是用户对调度侧说的话，逐字转达。`,
    "原话里的指令分两类：",
    `- 组织类（「派给 ${SERVER_NAME}」「你去做」「让子 agent 分头做」）：指的就是本次执行，你已经是被派的那个。`,
    "  不要再委派，也不要另开 agent；认为该拆分的，写进「未决」。",
    "- 约束类（「别动 X」「先给方案别改代码」「只查不写」）：对本次执行同样有效，照做。",
    "",
    "# 原始请求",
    ...text.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")),
  ].join("\n");
}

async function buildEnvelope(input, search = null) {
  const request = requestBlock(input.ask);
  const lines = request ? [request, ""] : [];
  lines.push("# 任务", input.objective.trim(), "");
  if (input.context && input.context.trim()) {
    lines.push("# 现场", input.context.trim(), "");
  }
  const knowledge = tdaiBlock(await loadProfile());
  if (knowledge) lines.push(knowledge, "");
  const optionalTools = renderAnysearchBlock(search);
  if (optionalTools) lines.push(optionalTools, "");
  lines.push("# 边界");
  lines.push(`- 工作目录：${input.cwd}`);
  // Only meaningful when the block above actually rendered the rules it refers
  // to; without it the worker would be told to defer to a section that is absent.
  if (knowledge) {
    lines.push(
      "- 任务包定目标与范围，L3 准则与 skill SOP 定做法：两者冲突时按准则执行，并把冲突写进「未决」。",
    );
  }
  lines.push("");
  if (input.acceptance && input.acceptance.trim()) {
    lines.push("# 验收", input.acceptance.trim(), "");
  } else {
    // No criteria is not a licence to widen the change: state the default the
    // caller left implicit, so a worker cannot invent a bigger scope than the
    // request asked for.
    lines.push(
      "# 验收",
      "本次没有额外判据：按原始请求交付，改动范围保持最小；拿不准的写进「未决」，不要自行扩大范围。",
      "",
    );
  }
  // `plain` is for tasks whose whole answer is one word or one number: wrapping
  // that in three headings costs more than the answer itself. Everything else
  // keeps the structured report the parent's extraction understands.
  if (input.reportFormat !== "plain") {
    lines.push("# 输出");
    lines.push("完成这一轮后，最后一条消息用三个二级标题组织。不要寒暄，不要复述任务。");
    lines.push("");
    lines.push("## 结论");
    lines.push(
      "直接回答问题。涉及代码时给出文件路径与行号。若本轮只是确认性回答（例如只回一个词或一个数字），直接给那一句即可，不必套用三段式。",
    );
    lines.push("");
    lines.push("## 依据");
    lines.push("支撑结论的代码或数据，每条标注 `文件:行号`。");
    lines.push("");
    lines.push("## 未决");
    lines.push("没能确认的点、需要父级补充的信息；没有就写「无」。");
  }
  return lines.join("\n");
}

/**
 * Turn one ACP reply into a result or a thrown error.
 *
 * `request()` resolves in three shapes — a result, a JSON-RPC error, or a
 * transport failure — and every caller wants a plain "result or throw". ACP
 * carries the reason in `error.data` (a logged-out session is code -32000 with
 * category "auth"), so the structured error travels with the exception.
 */
function unwrap(msg, method) {
  if (msg?.error) {
    const failure = new Error(`${method} failed: ${JSON.stringify(msg.error)}`);
    failure.rpc = msg.error;
    throw failure;
  }
  if (msg?.timeout) throw new Error(`${method} timed out`);
  if (msg?.exit) {
    const tail = Array.isArray(msg.stderr) && msg.stderr.length ? ` (${msg.stderr.join(" | ")})` : "";
    throw new Error(`${method} failed: the CLI exited before answering${tail}`);
  }
  return msg?.result;
}

/**
 * The error the runtime attached to a refusal, if any.
 *
 * A refusal is a catch-all: missing login, quota exhausted, content filter all
 * arrive as `stopReason: refusal` and are only distinguishable by this text. It
 * has to reach the caller — otherwise a 429 becomes "produced no output".
 */
function resultErrorText(result) {
  const meta = result?._meta ?? {};
  const parts = Object.entries(meta)
    .filter(([key]) => /error|reason|message/i.test(key))
    .map(([, value]) => String(value).trim())
    .filter(Boolean);
  return parts.join(" | ") || null;
}

/**
 * Classify the error the runtime attached to a refusal.
 *
 * A refusal is a catch-all: quota, credentials and content filters all arrive as
 * `stopReason: refusal`, and the only thing separating them is the text the
 * runtime attached to the result. The wording is the sole input, through the
 * same rule the thrown path uses.
 *
 * Returns null when the runtime attached nothing — the caller then records no
 * `error_kind` at all rather than inventing one.
 */
function runtimeError(result) {
  const text = resultErrorText(result);
  if (!text) return null;
  return classifyFailureText(text);
}

/**
 * The sentence a text answer opens with.
 *
 * With the structured template the real answer sits under `## 结论`; the text
 * above it is preamble ("完成这一轮后…") that says nothing about the outcome.
 * So when that heading exists, judge by the first non-empty line after it, and
 * fall back to the head of the whole text only when there is no such section.
 */
function reportHeadline(text) {
  const heading = text.match(/^#{1,6}[ \t]*结论[ \t]*$/m);
  if (!heading) return text;
  const rest = text.slice(heading.index + heading[0].length);
  for (const line of rest.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate) return candidate;
  }
  return text;
}

function extractReport(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates = [];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
        return {
          status: parsed.status,
          summary: typeof parsed.summary === "string" ? parsed.summary : "",
          artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
          open_questions: Array.isArray(parsed.open_questions) ? parsed.open_questions : [],
          next_steps: Array.isArray(parsed.next_steps) ? parsed.next_steps : [],
          unstructured: false,
        };
      }
    } catch {
      // try next candidate
    }
  }
  // Text answer: keep it whole. Blocked is decided by the opening sentence of
  // the conclusion — not by any "无法" that happens to appear mid-report — so a
  // worker that cannot proceed still surfaces as blocked without a JSON
  // envelope, and a report that merely mentions a limitation does not.
  const headline = reportHeadline(trimmed);
  const blocked = /^(#+\s*)?(无法|不能|缺少|需要补充|blocked)/i.test(headline);
  return {
    status: blocked ? "blocked" : "done",
    summary: trimmed,
    artifacts: [],
    open_questions: blocked ? [headline.slice(0, 300)] : [],
    next_steps: [],
    unstructured: true,
  };
}

// --- observation helpers -----------------------------------------------------

/** Absolute (C:/x) and relative (a/b.ts) paths mentioned in the task text. */
function countReferencedPaths(text) {
  if (!text) return 0;
  const abs = text.match(/[A-Za-z]:[\\/][^\s"'`）)]+/g) ?? [];
  const rel = text.match(/\b[\w.-]+\/[\w./-]+\.[A-Za-z0-9]{1,5}\b/g) ?? [];
  return new Set([...abs, ...rel]).size;
}

/** `file.ts:123` style citations in the report, deduplicated. */
function countEvidenceRefs(text) {
  if (!text) return 0;
  const hits = text.match(/[\w./\\-]+\.[A-Za-z0-9]{1,5}:\d+/g) ?? [];
  return new Set(hits).size;
}

/** Coarse classification of a blocked report, three fixed buckets. */
function classifyBlocked(text) {
  if (!text) return null;
  if (/缺少|没有提供|需要.*信息|未给出|missing/i.test(text)) return "missing_context";
  if (/不明确|歧义|不清楚|哪个|ambiguous/i.test(text)) return "ambiguous_goal";
  if (/超出|不在|无法访问|权限|out of scope/i.test(text)) return "out_of_scope";
  return null;
}

// States a task has already been reported in. Nothing this process does after
// that should move it again: a second transition would rewrite a result the
// caller may already have read.
const FINISHED_STATES = new Set(["completed", "failed", "cancelled"]);

// What each `worker_approve` decision may be called in the CLI's option list.
// Matched by optionId first, then by kind, because the ids are the CLI's to
// choose and only the kinds are part of the protocol.
const DECISION_KINDS = {
  allow: ["allow", "allow_once"],
  allow_always: ["allow_always", "allow_always_once"],
  reject: ["reject", "reject_once"],
};

function optionIdForDecision(options, decision) {
  const list = Array.isArray(options) ? options : [];
  const kinds = DECISION_KINDS[decision] ?? [];
  const hit =
    list.find((o) => o?.optionId === decision) ??
    list.find((o) => kinds.includes(o?.kind)) ??
    list.find((o) => kinds.includes(o?.optionId));
  return hit?.optionId ?? decision;
}

/**
 * The command behind a permission request, as one line a person can judge.
 *
 * The CLI sends the raw tool input, which for a shell call is the command text.
 * Anything else is serialised and capped: the status answer is read in a
 * terminal, not a file viewer.
 */
function approvalCommand(request) {
  if (typeof request?.command === "string" && request.command.trim()) return request.command.trim();
  let text;
  try {
    text = JSON.stringify(request?.raw?.toolCall?.rawInput ?? request?.raw?.toolCall ?? null);
  } catch {
    text = null;
  }
  if (!text || text === "null") return "（CLI 未提供命令原文）";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/**
 * The agent a task was dispatched to.
 *
 * Records written before meta.agent existed have no value; they are treated as
 * the default agent rather than as an error, so an old task can still be sent to
 * and stopped.
 */
function agentOf(task) {
  return byId(task?.meta?.agent) ?? byId(DEFAULT_AGENTS[0]);
}

/**
 * What to do when a CLI is signed out — two steps, not one.
 *
 * They answer different questions: signing the failure off stops it from coming
 * back as pending on every later call, and the login window is what actually
 * fixes the cause. Both ids are spelled out instead of left to be inferred: a
 * hint that says "call worker_login" without saying which CLI gets reconstructed
 * wrongly, and re-dispatching is the one thing that cannot help.
 */
function authHint(taskId, adapter) {
  return (
    `先 worker_end({ task_ids: ["${taskId}"] }) 签收这条失败，免得它下次又作为「待处理」冒出来；` +
    `再 worker_login({ agents: ["${adapter.id}"] }) 打开登录窗口，把这件事告诉用户，` +
    `等用户回话后再派同一个任务——原任务已 failed，不能续。`
  );
}

/**
 * The report a task gets when none of the ticked CLIs can run.
 *
 * It names every ticked CLI, not only the broken ones: the caller's next move is
 * either installing one or ticking a different one, and quietly switching to an
 * unticked CLI is exactly what the dispatch rule forbids.
 */
function runtimeMissingReport(probes) {
  const lines = probes.map(({ adapter, probe }) => {
    const route = adapter.install?.[INSTALL_KEY] ?? "";
    const state = probe.installed ? `已安装${probe.version ? ` ${probe.version}` : ""}` : "未安装或无法运行";
    return `- ${adapter.label}（${adapter.id}）：${state}${route ? `；安装：${route}` : ""}`;
  });
  return {
    status: "failed",
    error_kind: "runtime_missing",
    next_action: "install",
    summary: `已勾选的 Agent CLI 都不可用：\n${lines.join("\n")}`,
    runtime: {
      state: "missing",
      agents: probes.map(({ adapter, probe }) => ({
        agent: adapter.id,
        installed: Boolean(probe.installed),
        version: probe.version ?? null,
        path: probe.path ?? null,
        searched: probe.searched ?? [],
        note: probe.reason ?? null,
        install_command: adapter.install?.[INSTALL_KEY] ?? null,
        docs: adapter.docs ?? null,
      })),
    },
    artifacts: [],
    open_questions: [],
    next_steps: [],
    unstructured: true,
  };
}

class TaskManager {
  constructor() {
    this.tasks = new Map();
    this.pending = [];
    this.running = 0;
  }

  /** Queue a task, and start it right away when a slot is free. */
  schedule(task, input) {
    this.pending.push({ task, input });
    this.pump();
  }

  pump() {
    const { maxSlots } = liveLimits();
    while (this.running < maxSlots && this.pending.length) {
      const { task, input } = this.pending.shift();
      this.running += 1;
      this.execute(task, input)
        .catch((err) => log(`task ${task.id} crashed: ${err.message}`))
        .finally(() => {
          this.running -= 1;
          this.pump();
        });
    }
  }

  /**
   * How busy one agent is: [tasks holding a process, tasks still queued].
   *
   * Memory only. A record on disk belongs to a finished run or to another
   * broker, so counting it here would make a dead task look like load.
   */
  agentScore(id) {
    let busy = 0;
    let queued = 0;
    for (const task of this.tasks.values()) {
      if (task.meta?.agent !== id) continue;
      if (BUSY_STATES.has(task.state)) busy += 1;
      else if (task.state === "queued") queued += 1;
    }
    return [busy, queued];
  }

  /**
   * Pick the Agent CLI for a new task.
   *
   * Candidates are the ticked CLIs that are installed *now*: a tick means "may
   * use", and a CLI that cannot start cannot run the task. Among them the least
   * busy wins, then the one with fewer queued tasks; a remaining tie is broken
   * at random so two idle CLIs share the work instead of the first one taking
   * all of it.
   */
  async pickAgent(ids) {
    // Probed together, not in turn: a CLI that hangs on `--version` costs its
    // own timeout instead of delaying every later candidate. Promise.all keeps
    // the array order, so the report lists CLIs in the configured order.
    const probed = await Promise.all(
      ids.map(async (id) => {
        const adapter = byId(id);
        if (!adapter) return null;
        return { adapter, probe: await adapter.probeInstalled() };
      }),
    );
    const probes = probed.filter(Boolean);
    const candidates = probes.filter(({ probe }) => probe.installed);
    if (!candidates.length) return { adapter: null, probes };
    const scored = candidates.map(({ adapter }) => ({ adapter, score: this.agentScore(adapter.id) }));
    scored.sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1]);
    const [busy, queued] = scored[0].score;
    const ties = scored.filter((entry) => entry.score[0] === busy && entry.score[1] === queued);
    return { adapter: ties[Math.floor(Math.random() * ties.length)].adapter, probes };
  }

  /**
   * Take one slot for a turn that is not a queued task, waiting for one to free.
   *
   * The limit is re-read every retry, so raising maxSlots while a caller waits
   * lets it in on the next tick instead of after the full wait.
   */
  async acquireSlot() {
    const deadline = Date.now() + SEND_SLOT_WAIT_MS;
    for (;;) {
      const { maxSlots } = liveLimits();
      if (this.running < maxSlots) {
        this.running += 1;
        return;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(
          `没有空闲槽位：当前 ${this.running}/${maxSlots} 个任务在运行，已等待 ${formatWait(SEND_SLOT_WAIT_MS)}仍未空出。等任务结束或调大 maxSlots 后重试（CB_BROKER_MAX_SLOTS，${LIMITS.minSlots}-${LIMITS.maxSlots}）。`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(SEND_SLOT_RETRY_MS, left)));
    }
  }

  // Returns the report verbatim unless it is pathologically large; in that case
  // the caller gets a preview and the path, never a silent cut.
  projectReport(task) {
    if (!task.report) return null;
    const summary = typeof task.report.summary === "string" ? task.report.summary : "";
    if (summary.length <= HARD_CAP_CHARS) return task.report;
    return {
      ...task.report,
      summary: summary.slice(0, HARD_CAP_PREVIEW),
      summary_total_chars: summary.length,
      summary_truncated: true,
      full_output_path: path.join(task.dir, "output.md"),
      note: "报告超出单次返回上限，已给前 5000 字符；完整内容请读 full_output_path。",
    };
  }

  describe(task) {
    return {
      task_id: task.id,
      ag_session_id: task.agSessionId ?? task.meta?.ag_session_id ?? null,
      stage: task.stage,
      state: task.state,
      // Which CLI this task belongs to. A follow-up turn can only go back to
      // this one, so the caller sees it before calling worker_send.
      agent: task.meta?.agent ?? null,
      // Set only when the record belongs to another live broker process: that
      // task is running in another DSH window, not in this one.
      ...(task.owned_by ? { owned_by: task.owned_by } : {}),
      title: task.meta.title,
      cwd: task.meta.cwd,
      created_at: task.meta.created_at,
      // For a finished task the useful number is how long it ran, not how long
      // ago it was created. Running tasks still measure against now.
      elapsed_sec: Math.round(
        (Date.parse(
          ["completed", "failed", "cancelled", "idle", "interrupted"].includes(task.state)
            ? task.meta.updated_at ?? task.meta.created_at
            : nowIso(),
        ) -
          Date.parse(task.meta.created_at)) /
          1000,
      ),
      turns: task.meta.turns,
      last_activity: task.lastActivity ?? null,
      progress_excerpt: task.transcript.slice(-300) || null,
      open_questions: task.report?.open_questions ?? [],
      // Present only while a command is actually parked: the field is what tells
      // the caller to call worker_approve, so it must not appear otherwise.
      pending_approval: task.pendingApproval
        ? {
            tool: task.pendingApproval.tool,
            command: task.pendingApproval.command,
            options: task.pendingApproval.options.map((o) => ({
              option_id: o?.optionId ?? null,
              kind: o?.kind ?? null,
              name: o?.name ?? null,
            })),
            expires_in_sec: Math.max(
              0,
              Math.round((task.pendingApproval.askedAt + liveApprovalTimeoutMs() - Date.now()) / 1000),
            ),
          }
        : undefined,
      // Failed tasks must carry their report too: without it the caller only
      // sees "failed" and has no idea whether it was quota, auth, or a crash.
      // A cancelled task gets one for the same reason: whatever the worker had
      // said before the stop is the only thing there is to report.
      report:
        task.state === "completed" || task.state === "idle" || task.state === "failed" || task.state === "cancelled"
          ? this.projectReport(task)
          : null,
    };
  }

  /**
   * Unfinished tasks by state: queued, running, waiting_approval.
   *
   * Process-wide on purpose. What the pending cap protects — one CLI process per
   * starting task, one task directory per task — is process-wide, so counting
   * per session would let ten sessions keep ten tasks each. Memory only, like
   * agentScore: a record on disk belongs to a finished run or to another broker.
   */
  unfinished() {
    const counts = { running: 0, waiting_approval: 0, queued: 0 };
    for (const task of this.tasks.values()) {
      if (task.state === "running") counts.running += 1;
      else if (task.state === "waiting_approval") counts.waiting_approval += 1;
      else if (task.state === "queued") counts.queued += 1;
    }
    return counts;
  }

  async prepareSearchRound(task) {
    // A new round always gets a fresh credential; anything left from an earlier
    // round is revoked first even though runTurn.finally should already have done it.
    this.revokeSearchRound(task);
    const config = liveAnysearch();
    const round = (task.meta.turns ?? 0) + 1;
    const state = await prepareSearchTurn({
      proxy: searchProxy,
      config,
      ready: anysearchReady(config),
      taskId: task.id,
      round,
      onAudit: (entry) => appendEvent(task, { ts: nowIso(), kind: "anysearch", ...entry }),
      log: (message) => log(message),
    });
    task.meta.anysearch_available = state.status === "ready";
    task.searchCredentialId = state.status === "ready" ? state.id : null;
    return state;
  }

  revokeSearchRound(task) {
    if (!task) return;
    if (task.searchCredentialId) {
      searchProxy.revoke(task.searchCredentialId);
      task.searchCredentialId = null;
    }
  }

  async start(input) {
    const agSessionId = assertAgSessionId(input.ag_session_id);
    // Required, and required to be non-blank: an empty string would satisfy a
    // schema check while carrying nothing, and the whole point of the field is
    // that the worker gets the user's words rather than a summary of them.
    if (typeof input.ask !== "string" || !input.ask.trim()) {
      throw new Error(
        "worker_start.ask 必填：把用户原话逐字粘贴进来，不要概括。worker 看不到本会话的对话，没有原话它只能照着父级的转述做。",
      );
    }
    // TDAI is no longer a per-task choice: the settings page owns the switch and
    // the addresses, so one delegation cannot behave differently from the next.
    const cwd = input.cwd || DEFAULT_CWD;
    // Only an explicit "plain" opts out of the three-part template. Anything
    // else — omitted, empty, misspelled — keeps structured, because a typo must
    // not silently remove the report format the parent relies on.
    const reportFormat = input.report_format === "plain" ? "plain" : "structured";
    // Which CLI runs this task is decided here, once, and stored on the task:
    // the agent must not be re-picked later, or a follow-up turn would land on a
    // CLI that has never heard of this session. Probing runs a short `--version`
    // per ticked CLI, so the id is chosen before the record exists.
    const agents = liveAgents();
    const { adapter, probes } = await this.pickAgent(agents);
    // The flag in effect at dispatch time, recorded with the task. The process
    // itself reads the live value again when it actually starts (see execute),
    // so a queued task follows a setting saved while it waited.
    const bypassPermissions = adapter ? liveBypass(adapter.id) : null;
    // Admission control, before anything is created: a refused call must leave
    // no task directory, no slot and no produced entry behind. It sits after the
    // awaited agent probe so that this check and the `tasks.set` below run in one
    // synchronous step — two calls arriving together cannot both slip past a full
    // queue. liveLimits re-reads the config here, so a raised maxSlots applies to
    // the very next worker_start without a restart.
    const { maxSlots, pendingCap } = liveLimits();
    const unfinished = this.unfinished();
    const unfinishedTotal = unfinished.running + unfinished.waiting_approval + unfinished.queued;
    if (unfinishedTotal >= pendingCap) {
      throw new Error(
        `未结束任务已达上限 ${pendingCap} 个（maxSlots(${maxSlots}) × 10 = ${pendingCap}，上限随 maxSlots 热读）：` +
          `当前 running ${unfinished.running} 个、waiting_approval ${unfinished.waiting_approval} 个、queued ${unfinished.queued} 个。` +
          "先收尾再提交：用 worker_end 签收已完成的任务，用 worker_stop 取消不需要的任务，或调大 maxSlots（上限随之变为 maxSlots × 10）。",
      );
    }
    // queue_position counts the tasks still waiting, before this one joins the
    // queue: 1 means "next to run". A task that already holds a slot — running,
    // or parked on an approval — is not queued and must not inflate the number,
    // which is why only `queued` is counted.
    const queuedAhead = [...this.tasks.values()].filter((t) => t.state === "queued").length;
    const id = taskId(this.tasks);
    const task = {
      id,
      agSessionId,
      stage: "produced",
      dir: taskDirIn(agSessionId, "produced", id),
      // A task nobody can run is failed from the start rather than queued: it
      // will never start, and a caller must not wait on it.
      state: adapter ? "queued" : "failed",
      transcript: "",
      report: null,
      lastActivity: null,
      // A live permission request: { id, tool, command, options, askedAt, timer,
      // resolve }. Not persisted — a broker restart cannot re-answer a CLI that
      // is gone, so an interrupted task is reported as such instead.
      pendingApproval: null,
      // In-memory handle of this turn's AnySearch credential (hash id, never the
      // token itself). Revoked when the turn ends or the task stops.
      searchCredentialId: null,
      meta: {
        title: input.title,
        objective: input.objective,
        // The CLI this task is bound to. worker_send reads it back: there is no
        // cross-CLI session continuity, so a follow-up must reach the same one.
        agent: adapter?.id ?? null,
        // Whether the broker passed this CLI's bypass flag when the task was
        // dispatched. Recorded so a later reader knows how the worker was
        // started without replaying the config file.
        ...(adapter ? { bypassPermissions } : {}),
        // Two different ids on purpose: meta.acp_session_id is the ACP session
        // id that execute() records and a restored task session/loads, while
        // this one is the ag-session bucket the task directory lives under. It
        // is generated by the caller, not by DSH, so it says nothing about the
        // host conversation — only about which tasks were sent together. Storing
        // it here means the ownership survives a directory move and needs no
        // path parsing to read.
        ag_session_id: agSessionId,
        cwd,
        report_format: reportFormat,
        created_at: nowIso(),
        updated_at: nowIso(),
        turns: 0,
        timeout_hours: TURN_TIMEOUT_HOURS,
        // Set by worker_approve(allow_always): this task stops asking for the
        // rest of its life. Deliberately per task — one "always" must not
        // become a machine-wide policy nobody remembers setting.
        approvalSession: false,
        // Observation fields. Recorded for every task so later
        // questions about delegation quality have data behind them.
        objective_chars: (input.objective ?? "").length,
        ask_chars: (input.ask ?? "").length,
        context_chars: (input.context ?? "").length,
        has_acceptance: Boolean(input.acceptance && input.acceptance.trim()),
        referenced_paths: countReferencedPaths(input.objective ?? ""),
        // Whether the envelope carried the TDAI block when this task was
        // dispatched. The switch lives in the settings page, so a task cannot
        // record which entry points it got — only whether it got any.
        tdai_enabled: tdaiReady(liveTdai()),
        // Whether AnySearch was switched on (and ready) when this task was
        // dispatched; availability can still differ if the loopback bind failed,
        // which the task pack states explicitly.
        anysearch_enabled: anysearchReady(liveAnysearch()),
        anysearch_available: false,
        send_count: 0,
        blocked_count: 0,
        blocked_reasons: [],
        evidence_refs: 0,
      },
    };
    this.tasks.set(task.id, task);

    if (!adapter) {
      log(`task ${task.id}: no usable Agent CLI among ${agents.join(",") || "(none)"}`);
      task.report = runtimeMissingReport(probes);
      task.meta.error_kind = "runtime_missing";
      persist(task);
      return {
        task_id: task.id,
        ag_session_id: agSessionId,
        state: "failed",
        agent: null,
        cwd,
        dir: task.dir,
        report: this.projectReport(task),
        note: "已勾选的 Agent CLI 都不可用；装好后重新委派即可（summary 里列出了每个 CLI 的安装状态与安装命令）。",
      };
    }

    persist(task);

    log(`task ${task.id}: agent=${adapter.id} bypass=${bypassPermissions}`);

    // Each task owns a process; the live slot limit decides how many may run at once.
    this.schedule(task, input);

    return {
      task_id: task.id,
      ag_session_id: agSessionId,
      state: "queued",
      agent: adapter.id,
      queue_position: queuedAhead + 1,
      cwd,
      dir: task.dir,
      note: "用 worker_result 等结果，处理完用 worker_end 签收",
    };
  }

  /**
   * Answer a `session/request_permission` from the worker.
   *
   * The CLI blocks the turn until this promise settles — it has no timeout of
   * its own — so the request becomes the task's state: `waiting_approval` with
   * the command on display, settled by worker_approve, by the deadline, by
   * worker_stop, or by the turn ending. `reject` refuses only that one command,
   * but what happens next is the CLI's call: CodeBuddy ends the turn as
   * `cancelled` (so the task fails as permission_denied), while QoderCN hands the
   * refusal back to the model as a tool error and the turn keeps running.
   */
  handlePermission(task, request) {
    const options = Array.isArray(request?.options) ? request.options : [];
    const tool = typeof request?.tool === "string" && request.tool.trim() ? request.tool.trim() : "unknown";
    const command = approvalCommand(request);

    // An earlier allow_always covers every later request in this task, so a
    // build that runs fifty commands asks once instead of fifty times.
    if (task.meta.approvalSession === true) {
      appendEvent(task, { ts: nowIso(), kind: "permission_auto", tool, command, option_id: "allow_always" });
      return Promise.resolve("allow_always");
    }

    // Nothing to ask when the task is already over, or when another command is
    // still parked: one answer can only settle one request, so the newcomer is
    // refused rather than queued behind an approval nobody is looking at.
    //
    // Neither refusal is a decision anyone made, so both records stay untouched:
    // no lastDecisionDenied, nothing appended to deniedItems. Only "rejected" and
    // "timeout" are denials.
    if (FINISHED_STATES.has(task.state) || task.pendingApproval) {
      appendEvent(task, {
        ts: nowIso(),
        kind: "permission_decided",
        decision: "reject",
        auto: true,
        reason: FINISHED_STATES.has(task.state) ? "task_finished" : "already_pending",
        tool,
        command,
      });
      return Promise.resolve(optionIdForDecision(options, "reject"));
    }

    let settle;
    const decision = new Promise((resolve) => {
      settle = resolve;
    });
    // The bound is read once per request: it is the deadline this command
    // actually gets, even if the setting changes while it is parked.
    const timeoutMs = liveApprovalTimeoutMs();
    // unref: an approval must never be the reason this process cannot exit.
    const timer = setTimeout(() => {
      if (task.pendingApproval?.id !== request.id) return;
      this.releaseApproval(task, optionIdForDecision(options, "reject"));
      if (task.state === "waiting_approval") task.state = "running";
      task.lastActivity = `批准超时（${Math.round(timeoutMs / 1000)}s），已自动拒绝：${command}`;
      task.meta.lastDecisionDenied = true;
      (task.meta.deniedItems ??= []).push({ tool, command: command ?? null, reason: "timeout" });
      task.meta.updated_at = nowIso();
      appendEvent(task, {
        ts: nowIso(),
        kind: "permission_decided",
        decision: "reject",
        auto: true,
        reason: "timeout",
        tool,
        command,
        timeout_ms: timeoutMs,
      });
      persist(task);
    }, timeoutMs);
    timer.unref?.();

    task.pendingApproval = { id: request.id, tool, command, options, askedAt: Date.now(), timer, resolve: settle };
    task.state = "waiting_approval";
    task.lastActivity = `等待批准：${command}`;
    task.meta.updated_at = nowIso();
    appendEvent(task, {
      ts: nowIso(),
      kind: "permission_requested",
      tool,
      command,
      request_id: request.id,
      options: options.map((o) => o?.optionId ?? null),
    });
    persist(task);
    return decision;
  }

  /** Clear a parked request and settle its promise. Returns it, or null. */
  releaseApproval(task, optionId) {
    const pending = task.pendingApproval;
    if (!pending) return null;
    clearTimeout(pending.timer);
    task.pendingApproval = null;
    pending.resolve(optionId);
    return pending;
  }

  async execute(task, input) {
    // A task stopped while it was still queued must not start later: by the time
    // the queue reaches it, the caller has already been told it was cancelled.
    if (task.state === "cancelled") {
      log(`task ${task.id} was cancelled while queued; skipping`);
      return;
    }

    // Without the task's own CLI there is nothing to attach to. Report where we
    // looked and how to install it, then stop — installing software is the
    // user's call, and switching CLIs would break the session this task owns.
    const adapter = agentOf(task);
    const cli = adapter.findCli();
    if (!cli.path) {
      log(`task ${task.id}: ${adapter.id} CLI not found (${(cli.searched ?? []).length} locations checked)`);
      task.state = "failed";
      task.report = runtimeMissingReport([
        {
          adapter,
          probe: { installed: false, version: null, path: null, reason: "not found", searched: cli.searched ?? [] },
        },
      ]);
      task.meta.error_kind = "runtime_missing";
      task.meta.updated_at = nowIso();
      persist(task);
      return;
    }

    // A cwd that does not exist makes the CLI die on startup, and the resulting
    // "exited before answering" says nothing about the real cause.
    let cwdOk = false;
    try {
      cwdOk = fs.statSync(task.meta.cwd).isDirectory();
    } catch {
      cwdOk = false;
    }
    if (!cwdOk) {
      log(`task ${task.id}: working directory does not exist: ${task.meta.cwd}`);
      task.state = "failed";
      task.report = {
        status: "failed",
        error_kind: "bad_cwd",
        next_action: "retry_with_existing_cwd",
        summary: `工作目录不存在：${task.meta.cwd}。请传一个已存在的目录后重新委派。`,
        cwd: task.meta.cwd,
        artifacts: [],
        open_questions: [],
        next_steps: [],
        unstructured: true,
      };
      task.meta.error_kind = "bad_cwd";
      task.meta.updated_at = nowIso();
      persist(task);
      return;
    }

    try {
      const rt = spawnCli(
        cli.path,
        task.meta.cwd,
        (request) => this.handlePermission(task, request),
        adapter,
        liveBypass(adapter.id),
      );
      task.client = rt;
      await unwrap(rt.initialize(), "initialize");

      const session = unwrap(await rt.newSession(task.meta.cwd), "session/new");
      task.acpSessionId = session?.sessionId;
      if (!task.acpSessionId) throw new Error("session/new returned no sessionId");
      task.meta.acp_session_id = task.acpSessionId;

      const search = await this.prepareSearchRound(task);
      const envelope = await buildEnvelope(
        {
          ...input,
          cwd: task.meta.cwd,
          reportFormat: task.meta.report_format,
        },
        search,
      );
      // The envelope is the broker's whole product; its size is the one number
      // that answers "how much context does a delegation cost".
      task.meta.delegation_chars = envelope.length;
      fs.mkdirSync(task.dir, { recursive: true });
      fs.writeFileSync(path.join(task.dir, "delegation.md"), envelope, "utf8");
      persist(task);

      if (task.state === "cancelled") throw new Cancelled();
      await this.runTurn(task, envelope, rt);
    } catch (err) {
      // A credential issued during startup must not survive a failure before the turn.
      this.revokeSearchRound(task);
      // A task that never reached its turn still owns a process: it has to go, or
      // a logged-out retry loop would leave one orphan per attempt.
      if (task.pendingApproval) {
        // The process is about to die under an unanswered request; settle it so
        // the waiting promise and its timer do not outlive the task.
        this.releaseApproval(task, optionIdForDecision(task.pendingApproval.options, "reject"));
      }
      if (task.client) {
        task.client.close();
        task.client = null;
      }
      // A stop can land inside a startup call (initialize, session/new) without
      // throwing Cancelled — the error that comes back describes a closed pipe,
      // not a failure. The state the stop path already recorded is the truth, so
      // a cancelled task is never rewritten as failed.
      if (err?.cancelled || task.state === "cancelled") {
        // The stop path owns the state; this only guarantees the caller can still
        // see *why* nothing ran.
        log(`task ${task.id} was cancelled before the turn started`);
        if (!task.report) {
          task.report = {
            status: "cancelled",
            stop_reason: "cancelled",
            summary: "任务已被 worker_stop 取消（启动阶段尚未进入本轮），没有产出。",
            artifacts: [],
            open_questions: [],
            next_steps: [],
            unstructured: true,
          };
        }
        task.state = "cancelled";
        task.meta.updated_at = nowIso();
        persist(task);
        return;
      }
      // Not logged in is not a mystery to report as a raw ACP error: the CLI
      // answers session/new within seconds with a message that says so, which is
      // exactly enough to tell the caller what to do next.
      const rtFailure = classifyRuntimeError(err);
      if (rtFailure.kind === "auth") {
        log(`task ${task.id} needs a login: ${err.message}`);
        task.state = "failed";
        task.report = {
          status: "failed",
          error_kind: "auth",
          next_action: "worker_login",
          next_action_hint: authHint(task.id, adapter),
          summary: `Agent CLI（${adapter.label}）未登录（或登录已失效）。`,
          artifacts: [],
          open_questions: [],
          next_steps: [],
          unstructured: true,
        };
        task.meta.error_kind = "auth";
        task.meta.updated_at = nowIso();
        persist(task);
        return;
      }

      // Anything thrown before the turn starts — attach failed, session/new timed
      // out — has to land here. Without this the task kept its initial `queued`
      // state forever, which reads as "still starting" to every caller: they poll
      // a task that will never move.
      log(`task ${task.id} failed before the turn: ${err.message}`);
      task.state = "failed";
      task.report = {
        status: "failed",
        summary: `Worker could not be started: ${err.message}`,
        artifacts: [],
        open_questions: [],
        next_steps: [],
        unstructured: true,
      };
      task.meta.updated_at = nowIso();
      persist(task);
    }
  }

  /**
   * Run one prompt turn on a runtime that is already attached.
   *
   * `resume` is for a follow-up turn: the process is brand new, so it has to
   * initialize and `session/load` the stored session before the prompt. The turn
   * streams message chunks into the transcript, records only tool-call edges in
   * events.jsonl, and turns the stop reason into a state plus a report.
   *
   * The turn owns its process: `finally` closes it and rejects an approval that
   * is still parked, so nothing outlives the turn. Transport failures are
   * rethrown; `execute` and `send` decide how to report them.
   */
  async runTurn(task, text, rt, resume = false) {
    task.state = "running";
    task.transcript = "";
    task.report = null;
    // The previous turn's classification does not describe this one. Left in
    // place, a later successful turn still carries the earlier error_kind.
    delete task.meta.error_kind;
    // Two records, both per turn, answering different questions:
    //   lastDecisionDenied — did a denial end this turn? An approval clears it.
    //   deniedItems        — every refusal that happened, for the report.
    delete task.meta.lastDecisionDenied;
    task.meta.deniedItems = [];
    task.meta.turns += 1;
    task.meta.updated_at = nowIso();
    persist(task);

    const timeoutMs = TURN_TIMEOUT_MS;

    try {
      const promptOptions = {
        timeoutMs,
        onEvent: (msg) => {
          const update = msg.params?.update;
          if (!update) return;
          if (update.sessionUpdate === "agent_message_chunk") {
            task.transcript += updateText(update);
          } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            // Intermediate updates carry no title, so writing one blindly
            // replaced the real activity with the bare literal "tool:".
            const title = typeof update.title === "string" ? update.title.trim() : "";
            if (title) task.lastActivity = `${update.kind ?? "tool"}: ${title}`;
            // Those same updates are the bulk of events.jsonl — thousands of
            // rows per task — so only the opening call and a terminal status are
            // recorded; the rest say nothing a later reader can use.
            const terminal =
              update.sessionUpdate === "tool_call" ||
              update.status === "completed" ||
              update.status === "failed" ||
              update.status === "cancelled";
            if (terminal) {
              appendEvent(task, { ts: nowIso(), kind: update.sessionUpdate, title: update.title, status: update.status });
            }
          }
        },
      };

      // A follow-up turn runs in a new process, so it has to re-attach to the
      // session the earlier process created before it can say anything.
      if (resume) {
        await unwrap(rt.initialize(), "initialize");
        unwrap(await rt.loadSession(task.acpSessionId, task.meta.cwd), "session/load");
      }

      // The CLI reports a logged-out session on session/new within seconds, so a
      // refusal here is a real stop, not something worth waiting out.
      const result = unwrap(await rt.prompt(task.acpSessionId, text, promptOptions), "session/prompt");

      const stopReason = result?.stopReason ?? "unknown";

      // Only `end_turn` means the worker finished its own turn normally.
      // Anything else — refusal, max_tokens, max_turn_requests, or no reason at
      // all — is an abnormal stop. The cause is investigated separately; it must
      // never be reported back as success. No text heuristics: a worker that
      // stopped early stopped early, whatever its last message says.
      const stoppedAbnormally = stopReason !== "end_turn" && stopReason !== "cancelled";

      task.report = extractReport(task.transcript);
      // A turn can end without a single message (auth refused before the model
      // ran, transport died early, or the turn was cancelled mid-run).
      // extractReport returns null for empty text, and every branch below reads
      // .summary — so give it a shell rather than letting the shape of the code
      // depend on the worker having spoken. A cancelled turn gets its own: saying
      // "produced no output" would describe a failure that never happened.
      if (!task.report) {
        if (stopReason === "cancelled") {
          task.report = {
            status: "cancelled",
            stop_reason: "cancelled",
            summary: "任务已被 worker_stop 取消，本轮没有产出。",
            artifacts: [],
            open_questions: [],
            next_steps: [],
            unstructured: true,
          };
        } else {
          const why = resultErrorText(result);
          task.report = {
            status: "failed",
            summary: why
              ? `Worker produced no output this turn. Runtime said: ${why}`
              : "Worker produced no output this turn, and the runtime reported no reason.",
            artifacts: [],
            open_questions: [],
            next_steps: [],
            unstructured: true,
          };
        }
      }
      if (stoppedAbnormally) {
        task.report = {
          ...task.report,
          status: "failed",
          stop_reason: stopReason,
          summary:
            task.report.summary ||
            resultErrorText(result) ||
            `Worker stopped before finishing (stop_reason=${stopReason}), and the runtime reported no reason.`,
        };
      }

      // A cancelled turn is not a failed one: it ended because someone asked it
      // to. Keep whatever the worker had already said, and say plainly that the
      // turn was cut short — otherwise the caller reads "failed" and starts
      // diagnosing a worker that behaved correctly.
      //
      // One exception: when the cancellation came from us denying a tool, saying
      // "worker_stop cancelled it" would be a lie. The command is the reason.
      if (stopReason === "cancelled" && task.meta.lastDecisionDenied) {
        const denials = task.meta.deniedItems ?? [];
        const denial = denials[denials.length - 1] ?? null;
        task.report = {
          ...task.report,
          status: "failed",
          stop_reason: "cancelled",
          error_kind: "permission_denied",
          summary: `Worker 试图执行高危命令，已被${denial?.reason === "timeout" ? "超时自动" : ""}拒绝，本轮因此结束：${denial?.command ?? denial?.tool ?? "未知命令"}`,
        };
        task.meta.error_kind = "permission_denied";
      } else if (stopReason === "cancelled") {
        task.report = {
          ...task.report,
          status: "cancelled",
          stop_reason: "cancelled",
          summary: task.report.summary || "任务已被 worker_stop 取消，本轮没有产出。",
        };
      }

      // A denial does not have to end the turn — CodeBuddy ends the turn there,
      // QoderCN treats it as a tool error and keeps going. Record every refusal
      // whatever the outcome: `events.jsonl` holds the full sequence, but it never
      // leaves disk, and the report is what a caller actually reads.
      if (task.meta.deniedItems?.length) {
        task.report.denied_items = task.meta.deniedItems;
      }

      // Structured cause, for callers that must branch on it. `summary` stays
      // human-facing prose; nothing downstream should parse it to decide what to
      // do next — that is what these fields are for.
      //
      // A self-reported refusal can be an auth failure too ("Authentication
      // required…" with nothing else produced), and it needs the same guidance
      // as a thrown one. The summary keeps the CLI's own words here: unlike an
      // ACP exception, that text is the only evidence of what happened.
      const rtError = runtimeError(result);
      if (rtError && stoppedAbnormally) {
        task.report.error_kind = rtError.kind;
        task.meta.error_kind = rtError.kind;
        if (rtError.kind === "auth") {
          task.report.next_action = "worker_login";
          task.report.next_action_hint = authHint(task.id, agentOf(task));
        }
      }

      task.meta.updated_at = nowIso();
      task.meta.stop_reason = stopReason;
      // The report is what a caller reads, so it must answer "why did this turn
      // end" for a normal finish too, not only for the abnormal ones. It used to
      // be written only on failure paths, which made a successful turn look like
      // it had no reason at all unless the caller went to meta.json.
      task.report.stop_reason = stopReason;
      task.meta.evidence_refs = countEvidenceRefs(task.report.summary);
      if (task.report.status === "blocked") {
        task.meta.blocked_count = (task.meta.blocked_count ?? 0) + 1;
        const reason = classifyBlocked(task.report.summary);
        const seen = task.meta.blocked_reasons ?? [];
        if (reason && !seen.includes(reason)) task.meta.blocked_reasons = [...seen, reason];
      }

      // The state follows the report, with one exception: a turn that ended
      // because it was stopped is cancelled even though the CLI reports that
      // stop as "cancelled" too. A denial is not a stop — it is a refusal, and
      // the report already says failed.
      if (stopReason === "cancelled" && !task.meta.lastDecisionDenied) {
        task.state = "cancelled";
      } else if (task.report.status === "blocked") {
        task.state = "idle";
      } else if (task.report.status === "failed") {
        task.state = "failed";
      } else {
        task.state = "completed";
      }
      persist(task);
    } catch (err) {
      // A stop closes the process, which makes the pending prompt fail too. That
      // is the cancel working, not a failure worth reporting as one.
      if (task.state === "cancelled") {
        task.report = {
          status: "cancelled",
          stop_reason: "cancelled",
          summary: task.transcript.trim() || "任务已被 worker_stop 取消，本轮没有产出。",
          artifacts: [],
          open_questions: [],
          next_steps: [],
          unstructured: true,
        };
        task.meta.updated_at = nowIso();
        persist(task);
        return;
      }
      const verdict = classifyRuntimeError(err);
      task.state = "failed";
      task.meta.stop_reason = "exception";
      task.report = {
        status: "failed",
        stop_reason: "exception",
        summary: err.message,
        artifacts: [],
        open_questions: [],
        next_steps: [],
        unstructured: true,
      };
      if (verdict.kind === "auth") {
        task.report.error_kind = "auth";
        task.report.next_action = "worker_login";
        task.report.next_action_hint = authHint(task.id, agentOf(task));
        task.report.summary = `Agent CLI（${agentOf(task).label}）未登录（或登录已失效）。`;
        task.meta.error_kind = "auth";
      } else if (verdict.kind === "quota") {
        task.report.error_kind = "quota";
        task.meta.error_kind = "quota";
      }
      task.meta.updated_at = nowIso();
      persist(task);
    } finally {
      // The round is over: revoke its AnySearch credential before the process
      // and its loopback entrance can be reused. A follow-up turn gets a new one.
      this.revokeSearchRound(task);
      // A turn that ended with a request still parked leaves nothing to approve:
      // settle it so a later worker_approve cannot resolve a dead turn.
      if (task.pendingApproval) {
        this.releaseApproval(task, optionIdForDecision(task.pendingApproval.options, "reject"));
      }
      // A turn owns its process; letting it outlive the turn would leak ~450 MB
      // per run and leave an orphan the shutdown hook no longer tracks.
      rt?.close();
      task.client = null;
    }
  }

  async send(taskIdValue, message) {
    let task = this.tasks.get(taskIdValue);
    if (!task) {
      const holder = this.foreignOwner(taskIdValue);
      if (holder) {
        throw new Error(
          `任务 ${taskIdValue} 由另一个 broker 实例持有（instance=${holder.instance}, pid=${holder.pid}, host=${holder.host}），本实例无法追加输入；请在启动它的那个 DSH 窗口操作。`,
        );
      }
      // A signed-off task may only exist on disk. Restoring it here is what makes
      // "send after worker_end" work across a broker restart; without it the
      // common case would be "unknown task" for a task the caller just read.
      const restored = this.loadFromDisk(taskIdValue);
      if (!restored) throw new Error(`unknown task: ${taskIdValue}`);
      task = restored;
      this.tasks.set(task.id, task);
    }
    if (task.state === "waiting_approval") {
      throw new Error(
        `任务 ${task.id} 正在等待批准：${task.pendingApproval?.command ?? "未知命令"}。请先 worker_approve（allow / allow_always / reject）或 worker_stop 取消，再追加输入。`,
      );
    }
    if (task.state !== "idle" && task.state !== "completed") {
      throw new Error(`task is ${task.state}; worker_send only accepts idle or completed`);
    }
    if (!task.acpSessionId) throw new Error(`task ${task.id} has no session to continue`);
    // The follow-up has to reach the CLI that created the session: session/load
    // is per-CLI, so another adapter's process would answer "unknown session".
    // Checked before a slot is taken, so a missing CLI fails fast.
    const adapter = agentOf(task);
    const cli = adapter.findCli();
    if (!cli.path) {
      throw new Error(
        `任务 ${task.id} 由 ${adapter.label}（${adapter.id}）执行，但这个 CLI 现在不可用（未找到可执行文件）。跨 Agent 没有会话连续性，不能换一个 CLI 续聊；请 worker_login 后重试，或重新委派任务。`,
      );
    }
    // A send is a turn, and a turn owns a ~450 MB process, so it needs a slot
    // just like a queued task. Taken before spawning and released when the turn
    // settles — releasing on return would let the next caller double the count.
    await this.acquireSlot();
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.running -= 1;
      this.pump();
    };
    try {
      // Only after the slot is ours: moving the directory while this call can
      // still fail (no free slot) would reopen a task that never gets its turn,
      // and worker_result would keep handing back a result nobody asked for.
      if (task.stage === "consumed") {
        moveTaskStage(task, "produced");
        delete task.meta.consumed_at;
        task.meta.updated_at = nowIso();
        persist(task);
      }
      // Every turn gets its own AnySearch credential; the previous round's was
      // revoked in runTurn.finally. The notice goes at the top of the follow-up
      // so the worker uses only the newest token and port.
      const search = await this.prepareSearchRound(task);
      const searchNotice = renderAnysearchUpdate(search);
      const messageWithSearch = searchNotice ? `${searchNotice}\n\n${message}` : message;
      // Continuity across processes: the session lives on disk, so a fresh CLI can
      // pick it up with session/load (verified against 2.184.0).
      const rt = spawnCli(
        cli.path,
        task.meta.cwd,
        (request) => this.handlePermission(task, request),
        adapter,
        liveBypass(adapter.id),
      );
      task.client = rt;
      this.runTurn(task, messageWithSearch, rt, true)
        .catch((err) => log(`turn failed: ${err.message}`))
        .finally(release);
      task.meta.send_count = (task.meta.send_count ?? 0) + 1;
      return { task_id: task.id, state: "running" };
    } catch (err) {
      this.revokeSearchRound(task);
      release();
      throw err;
    }
  }

  /**
   * Settle the command a task is parked on.
   *
   * `allow` and `reject` are one-shot; `allow_always` also marks the task so
   * later requests answer themselves. Rejecting does not end the turn — the CLI
   * treats it as "this command, not this task" — so the task goes back to
   * `running` and its report still arrives.
   */
  approve(taskIdValue, decision) {
    const task = this.tasks.get(taskIdValue);
    if (!task) throw new Error(`unknown task: ${taskIdValue}`);
    if (!Object.hasOwn(DECISION_KINDS, decision)) {
      throw new Error(
        `worker_approve.decision 只能是 allow / allow_always / reject，收到 ${JSON.stringify(decision)}`,
      );
    }
    const pending = task.pendingApproval;
    if (!pending) {
      throw new Error(
        `任务 ${task.id} 当前没有待批准的命令（state=${task.state}）。只有 waiting_approval 时有可批准项；用 worker_status 查看 pending_approval。`,
      );
    }

    const optionId = optionIdForDecision(pending.options, decision);
    this.releaseApproval(task, optionId);
    if (task.state === "waiting_approval") task.state = "running";
    if (decision === "allow_always") task.meta.approvalSession = true;
    // Two records with two jobs. `lastDecisionDenied` answers "did a denial end
    // this turn": CodeBuddy ends the turn as "cancelled", which reads exactly
    // like a worker_stop without it, and an approval has to clear it again.
    // `deniedItems` is the report's log — a refusal does not disappear because a
    // later command was allowed, and a QoderCN turn keeps running after one.
    if (decision === "reject") {
      task.meta.lastDecisionDenied = true;
      (task.meta.deniedItems ??= []).push({
        tool: pending.tool,
        command: pending.command ?? null,
        reason: "rejected",
      });
    } else {
      delete task.meta.lastDecisionDenied;
    }
    task.lastActivity =
      decision === "reject"
        ? `已拒绝：${pending.command}`
        : `${decision === "allow_always" ? "已批准（本任务内一直允许）" : "已批准"}：${pending.command}`;
    task.meta.updated_at = nowIso();
    appendEvent(task, {
      ts: nowIso(),
      kind: "permission_decided",
      decision,
      tool: pending.tool,
      command: pending.command,
      option_id: optionId,
    });
    persist(task);
    return { task_id: task.id, state: task.state, decision };
  }

  /**
   * worker_stop: cancel tasks by id, one at a time.
   *
   * A finished task has nothing to cancel. Relabelling it would erase the
   * completed / failed / cancelled result the caller is reading, so it is
   * reported in `skipped` and no process is touched. Errors are per id, so one
   * unknown or foreign-owned id cannot stop the others.
   */
  async stop(taskIds) {
    const ids = normalizeTaskIds(taskIds, "worker_stop.task_ids");
    const stopped = [];
    const skipped = [];
    const errors = [];
    for (const id of ids) {
      try {
        const task = this.tasks.get(id);
        if (!task) {
          const holder = this.foreignOwner(id);
          if (holder) {
            errors.push({
              task_id: id,
              error: `任务 ${id} 由另一个 broker 实例持有（instance=${holder.instance}, pid=${holder.pid}, host=${holder.host}），本实例无法停止；请在启动它的那个 DSH 窗口操作。`,
            });
            continue;
          }
          // A signed-off or cancelled task left memory (see end() and the
          // delete below), so its record on disk is what tells "already over"
          // apart from "never heard of it": a second worker_stop stays
          // idempotent instead of turning into unknown task.
          const restored = this.loadFromDisk(id);
          if (restored && FINISHED_STATES.has(restored.state)) {
            skipped.push({ task_id: id, state: restored.state, note: "任务已结束，未做改动" });
            continue;
          }
          errors.push({ task_id: id, error: `unknown task: ${id}` });
          continue;
        }
        if (FINISHED_STATES.has(task.state)) {
          skipped.push({ task_id: id, state: task.state, note: "任务已结束，未做改动" });
          continue;
        }
        this.revokeSearchRound(task);
        // Unblock the CLI before tearing the process down: a request left
        // unanswered keeps the child in its waiting state, and the timer would
        // outlive the task. Rejecting here is plumbing, not a denial — nobody
        // decided anything, so deniedItems stays as it was.
        if (task.pendingApproval) {
          const pending = this.releaseApproval(task, optionIdForDecision(task.pendingApproval.options, "reject"));
          appendEvent(task, {
            ts: nowIso(),
            kind: "permission_decided",
            decision: "reject",
            auto: true,
            reason: "stopped",
            tool: pending.tool,
            command: pending.command,
          });
        }
        try {
          if (task.client) {
            // Ask first, then take the process down: the notification lets the
            // CLI end the turn as "cancelled", and closing the process guarantees it.
            if (task.acpSessionId) task.client.cancel(task.acpSessionId);
            task.client.close();
            task.client = null;
          }
        } catch (err) {
          log(`cancel failed: ${err.message}`);
        }
        task.state = "cancelled";
        task.meta.updated_at = nowIso();
        persist(task);
        // Nothing else reads this object: a cancelled task is over, and its
        // directory under produced/ is the record every later call reads back.
        // Keeping it in the map would only grow it for the life of the process.
        this.tasks.delete(id);
        stopped.push(id);
      } catch (err) {
        errors.push({ task_id: id, error: err.message });
      }
    }
    return { stopped, skipped, errors };
  }

  // A task this process never held in memory: it finished before the last
  // restart, or the broker died while running it. A persisted non-terminal state
  // means nothing is driving it anymore, so it is reported as interrupted and
  // the state is corrected on disk once — unless the record names another live
  // instance as its owner. That task is still running in another DSH window, so
  // neither its state nor its file may be touched here.
  loadFromDisk(taskIdValue) {
    const loc = locateTaskDir(taskIdValue);
    if (!loc) return null;
    return this.loadFromDiskAt(loc.dir, taskIdValue, loc.agSessionId, loc.stage);
  }

  /** Same, for a directory the caller has already located. */
  loadFromDiskAt(dir, id, agSessionId, stage) {
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    const raw = readMetaJson(metaPath);
    if (!raw) return null;
    const { persisted_state: persistedState, ...rest } = raw;
    let report = null;
    try {
      report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    } catch {
      // No report is normal for an interrupted task.
    }

    // Records written before persisted_state existed have no state at all, so
    // fall back to what their report says rather than reporting "unknown".
    const reportToState = { done: "completed", failed: "failed", blocked: "idle" };
    let state = persistedState ?? (report ? reportToState[report.status] ?? "completed" : "unknown");

    const nonTerminal = new Set(["queued", "running", "waiting_approval"]);
    let ownedBy = null;
    if (nonTerminal.has(state)) {
      if (raw.owner && typeof raw.owner === "object" && raw.owner.instance) {
        if (ownedByLiveOtherInstance(raw.owner)) {
          // Another live instance owns it: report it as-is and write nothing.
          ownedBy = raw.owner.instance;
        } else {
          state = "interrupted";
          try {
            writeAtomic(metaPath, JSON.stringify({ ...rest, persisted_state: state }, null, 2));
          } catch {
            // A read-only state dir still yields the corrected in-memory state.
          }
        }
      } else {
        // A record from before owners existed: no live process can be proven,
        // so the old behaviour stands.
        state = "interrupted";
        try {
          writeAtomic(metaPath, JSON.stringify({ ...rest, persisted_state: state }, null, 2));
        } catch {
          // A read-only state dir still yields the corrected in-memory state.
        }
      }
    }
    return {
      id,
      agSessionId: agSessionId ?? null,
      stage,
      dir,
      state,
      // Needed by worker_send: a task read back from consumed/ has to be able to
      // session/load the conversation its original process created.
      acpSessionId:
        typeof rest.acp_session_id === "string" ? rest.acp_session_id : null,
      meta: rest,
      report,
      transcript: "",
      lastActivity: null,
      pendingApproval: null,
      client: null,
      owned_by: ownedBy,
    };
  }

  // A task this process never held but another live broker owns. Read-only: the
  // owner's record must not be touched from here.
  foreignOwner(taskIdValue) {
    const loc = locateTaskDir(taskIdValue);
    if (!loc) return null;
    const raw = readMetaJson(path.join(loc.dir, "meta.json"));
    if (!raw) return null;
    return ownedByLiveOtherInstance(raw.owner) ? raw.owner : null;
  }

  /**
   * Everything this session has under one stage, memory first.
   *
   * Memory wins for a task it knows: that state is live (it changes between two
   * reads), while the copy on disk only describes the last write. Tasks found on
   * disk are loaded — and a dead non-terminal record is corrected to interrupted
   * there — so a task whose broker died still becomes visible to worker_result.
   */
  sessionTasks(agSessionId, stage) {
    const out = [];
    const seen = new Set();
    for (const task of this.tasks.values()) {
      if (task.agSessionId === agSessionId && task.stage === stage) {
        out.push(task);
        seen.add(task.id);
      }
    }
    const dir = stageDir(agSessionId, stage);
    for (const id of listDirs(dir)) {
      if (seen.has(id)) continue;
      const restored = this.loadFromDiskAt(path.join(dir, id), id, agSessionId, stage);
      if (restored) out.push(restored);
    }
    return out;
  }

  /**
   * worker_result: block until something in this session needs the caller.
   *
   * Only produced tasks count — a consumed one has already been read and signed
   * off. The wait is bounded by RESULT_WAIT_MS (30 min by default) and re-scans every 2 s: the thing being
   * waited for is a task finishing, so polling harder only burns wakeups. The
   * `pending` counts are part of the answer because "nothing to read yet" and
   * "nothing is running either" call for different next steps.
   */
  async result(args) {
    const agSessionId = assertAgSessionId(args?.ag_session_id);
    const started = Date.now();
    const deadline = started + RESULT_WAIT_MS;
    for (;;) {
      const tasks = this.sessionTasks(agSessionId, "produced");
      const pending = { queued: 0, running: 0 };
      for (const task of tasks) {
        if (task.state === "queued") pending.queued += 1;
        else if (task.state === "running") pending.running += 1;
      }
      const attention = tasks.filter((task) => ATTENTION_STATES.has(task.state));
      const waited = Date.now() - started;
      if (attention.length) {
        return { ag_session_id: agSessionId, waited_ms: waited, tasks: attention.map((task) => this.describe(task)), pending };
      }
      if (waited >= RESULT_WAIT_MS) {
        return {
          ag_session_id: agSessionId,
          waited_ms: waited,
          tasks: [],
          pending,
          note: `等待 ${formatWait(RESULT_WAIT_MS)}仍没有需要处理的任务；要抽查具体任务用 worker_status。`,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(RESULT_RETRY_MS, deadline - Date.now())));
    }
  }

  /**
   * worker_end: sign tasks off by moving them produced → consumed.
   *
   * A running task is refused rather than moved: its process writes through
   * `task.dir`, and a directory that moves under it would leave the report in
   * the wrong stage. Errors are per task, so one busy id cannot block the rest.
   */
  end(taskIds) {
    const ids = normalizeTaskIds(taskIds, "worker_end.task_ids");
    const moved = [];
    const already = [];
    const errors = [];
    for (const id of ids) {
      try {
        let task = this.tasks.get(id);
        if (!task) {
          const restored = this.loadFromDisk(id);
          if (!restored) {
            errors.push({ task_id: id, error: `unknown task: ${id}` });
            continue;
          }
          task = restored;
        }
        if (task.stage === "consumed") {
          already.push(id);
          continue;
        }
        if (!RECEIVABLE_STATES.has(task.state)) {
          errors.push({ task_id: id, error: `任务仍在进行（state=${task.state}），不能签收；先等它结束或 worker_stop` });
          continue;
        }
        if (task.client || task.pendingApproval) {
          errors.push({ task_id: id, error: `任务仍有活跃进程或待批准命令（state=${task.state}），不能签收` });
          continue;
        }
        moveTaskStage(task, "consumed");
        task.meta.consumed_at = nowIso();
        task.meta.updated_at = nowIso();
        // persist() follows task.dir, which now points into consumed/: the
        // record and its report travel with the directory instead of being
        // rewritten under produced/.
        persist(task);
        appendEvent(task, { ts: nowIso(), kind: "consumed", ag_session_id: task.agSessionId });
        // Signed off is over: the consumed/ directory now holds everything
        // worker_status, worker_list and worker_send need, so the in-memory
        // record is dropped instead of living until the process exits.
        this.tasks.delete(id);
        moved.push(id);
      } catch (err) {
        errors.push({ task_id: id, error: err.message });
      }
    }
    return { moved, already, errors };
  }

  /** worker_status: every id checked immediately, in memory or on disk. */
  status(taskIds) {
    const ids = normalizeTaskIds(taskIds, "worker_status.task_ids");
    const tasks = [];
    const errors = [];
    for (const id of ids) {
      try {
        const live = this.tasks.get(id);
        if (live) {
          tasks.push(this.describe(live));
          continue;
        }
        const restored = this.loadFromDisk(id);
        if (!restored) {
          errors.push({ task_id: id, error: `unknown task: ${id}` });
          continue;
        }
        tasks.push({ ...this.describe(restored), restored_from_disk: true });
      } catch (err) {
        errors.push({ task_id: id, error: err.message });
      }
    }
    return { tasks, errors };
  }

  /**
   * Live tasks plus whatever history is on disk, grouped by session.
   *
   * Both sources are merged (a fresh process that fell back to disk only when
   * memory was empty hid every earlier task) and sorted newest first. `stage`
   * filters after the sort and before the cap; `limit` is clamped to 1–100.
   * `total` counts the filtered rows and `returned` the ones actually handed
   * back, so a capped answer is never mistaken for the whole store.
   */
  list({ stage = "all", limit = 20 } = {}) {
    const rows = [];
    const seen = new Set();
    const add = (task) => {
      // Group by the session the directory belongs to, not by whatever is in
      // memory: ag_session_id is the field that survives a move and a restart.
      const agSessionId = task.meta?.ag_session_id ?? task.agSessionId ?? null;
      seen.add(task.id);
      rows.push({
        ag_session_id: agSessionId,
        stage: task.stage,
        task_id: task.id,
        title: task.meta.title ?? null,
        state: task.state,
        agent: task.meta?.agent ?? null,
        created_at: task.meta.created_at ?? null,
        ...(task.owned_by ? { owned_by: task.owned_by } : {}),
        // Sort key only; stripped before returning.
        _at: Date.parse(task.meta.created_at ?? "") || 0,
      });
    };
    for (const task of this.tasks.values()) add(task);
    for (const entry of diskTaskEntries()) {
      if (seen.has(entry.id)) continue;
      const restored = this.loadFromDiskAt(entry.dir, entry.id, entry.agSessionId, entry.stage);
      if (restored) add(restored);
    }
    rows.sort((a, b) => b._at - a._at || String(b.task_id).localeCompare(String(a.task_id)));
    const wanted = stage === "produced" || stage === "consumed" ? stage : "all";
    const filtered = wanted === "all" ? rows : rows.filter((row) => row.stage === wanted);
    const rawLimit = Number(limit);
    const capped = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 20;
    const page = filtered.slice(0, Math.min(100, Math.max(1, capped)));
    const groups = new Map();
    for (const { _at, ...row } of page) {
      if (!groups.has(row.ag_session_id)) groups.set(row.ag_session_id, []);
      groups.get(row.ag_session_id).push(row);
    }
    return {
      total: filtered.length,
      returned: page.length,
      sessions: [...groups.entries()].map(([agSessionId, tasks]) => ({ ag_session_id: agSessionId, tasks })),
    };
  }
}

const manager = new TaskManager();

// A saved setting is meant to take effect now. Raising maxSlots while tasks are
// queued must start them, but pump() otherwise only runs when a task is
// scheduled or one ends — so the file is watched and pump() is called on change.
//
// The directory is watched, not the file: the settings page replaces the file by
// rename, and a watcher bound to the old inode stops firing after the first save
// on some platforms. The watcher is only a hint — every schedule and every spawn
// re-reads the file — so when watching is unavailable the broker keeps the old
// timing instead of failing.
const CONFIG_WATCH_DEBOUNCE_MS = 500;

function watchConfig() {
  const base = path.basename(CONFIG_FILE);
  let timer = null;
  let watcher;
  try {
    watcher = fs.watch(path.dirname(CONFIG_FILE), { persistent: false }, (_event, name) => {
      const changed = typeof name === "string" ? name : name ? String(name) : "";
      if (changed && changed !== base) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        try {
          // Switching AnySearch off (or breaking its config) closes the loopback
          // listener and clears outstanding credentials immediately.
          if (!anysearchReady(liveAnysearch())) shutdownSearchProxy();
          manager.pump();
        } catch (err) {
          log(`pump after config change failed: ${err.message}`);
        }
      }, CONFIG_WATCH_DEBOUNCE_MS);
      timer.unref?.();
    });
  } catch (err) {
    log(`config watch unavailable (${err.message}); re-reading per schedule instead`);
    return;
  }
  watcher.on("error", (err) => {
    log(`config watch stopped (${err.message}); re-reading per schedule instead`);
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  });
}

watchConfig();

const TOOLS = [
  {
    name: "worker_start",
    description:
      "把任务委派给本机 Agent CLI 运行时。立即返回 task_id，用 worker_result 查询进度。Worker 侧失败（额度耗尽、登录失效、上游被拒）会以 state=failed 返回并附原因，不会伪装成完成。",
    inputSchema: {
      type: "object",
      properties: {
        ag_session_id: {
          type: "string",
          description:
            "本对话的会话 id，必填，格式 ag-session-<UUID>。第一次派单时自行生成一个，此后本对话的所有调用都必须沿用同一个值。换一个 id 等于换了一个会话，之前派出的任务就查不到了。任务落到 state/tasks/<ag_session_id>/produced/<task_id>/，worker_result 按它聚合。",
        },
        title: { type: "string", description: "一句话标题" },
        ask: {
          type: "string",
          description:
            `用户原话，逐字粘贴，不要概括、不要改写。worker 看不到你的对话，这是它唯一能读到用户原意的通道；里面的「派给 ${SERVER_NAME} / 你去做」由任务包的角色段重定向到本次执行。用户给的是图片时，先把图存成文件，把绝对路径写进这段文字，不要把图片内容转成 base64。`,
        },
        objective: { type: "string", description: "这一轮要交付什么 + 完成判据，不写背景与团队知识。" },
        context: {
          type: "string",
          description:
            "现场，选填。只写这次对话里已经出现的具体事实：现在是什么状态、哪些东西不能碰、试过什么没成。不要为了填这一段去查资料或读代码，worker 会自己查。三行以内，没有就留空。",
        },
        acceptance: {
          type: "string",
          description:
            "验收标准：用户能观察到、可核对的完成条件，不写实现步骤。只写这次要求变的；没要求变的一律保持原样。用户没说清就不要编——留空，或先问用户。",
        },
        cwd: {
          type: "string",
          description:
            "任务的工作目录，必须显式传当前会话工作目录。不传就落到 Broker 进程启动时的目录。",
        },
        report_format: {
          type: "string",
          enum: ["structured", "plain"],
          description:
            "报告格式。structured（默认）要求 worker 用「结论 / 依据 / 未决」三段式回答；plain 不注入该模板，适合只回一个词/一个数字的快速任务。",
        },
      },
      required: ["ag_session_id", "title", "ask", "objective"],
    },
  },
  {
    name: "worker_send",
    description:
      "向同一任务追加输入，会话连续。任务正在运行时会被拒绝；已签收（consumed）的任务会先搬回 produced 再续聊。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        message: { type: "string" },
      },
      required: ["task_id", "message"],
    },
  },
  {
    name: "worker_end",
    description: "签收任务：把它从 produced 移到 consumed。只有已结束的任务可以签收；仍在运行的会被拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        task_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "要签收的 task_id 列表（1~20 个）",
        },
      },
      required: ["task_ids"],
    },
  },
  {
    name: "worker_result",
    description:
      "等待本会话中需要处理的任务：默认阻塞最多 30 分钟，任一任务结束或需要批准就立即返回；同时给出仍在推进的任务数量。处理完的任务（包括失败的）用 worker_end 签收，否则它会一直滞留在待处理 produced 里。",
    inputSchema: {
      type: "object",
      properties: {
        ag_session_id: {
          type: "string",
          description: "要等待的 ag_session_id，与 worker_start 传入的一致。",
        },
        // 值本身没有业务含义，broker 也不读它，它存在的唯一目的是让每次调用的参数不完全一致。
        // 因为多次重复调用相同参数方法时，DeepSeek Harness 客户端的 repeat-tool-reminder 插件会把连续等待当成"模型卡住了"，并会插一条提醒打断模型。
        random_id: {
          type: "string",
          description: "六位随机字符码，每次调用都要重新生成。没有业务含义，但是每次调用的参数不同，可以防止 repeat-tool-reminder 插件触发打断行为。",
        },
      },
      required: ["ag_session_id","random_id"],
    },
  },
  {
    name: "worker_status",
    description:
      "抽查指定任务的当前状态，立即返回，不等待。轮询请用 worker_result —— 反复调用本方法不会得到更多信息。",
    inputSchema: {
      type: "object",
      properties: {
        task_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "要抽查的 task_id 列表（1~20 个），produced 与 consumed 都会查。",
        },
      },
      required: ["task_ids"],
    },
  },
  {
    name: "worker_approve",
    description:
      "批准或拒绝任务里挂起的高危命令。worker_status 返回 pending_approval 时用它：allow 只放行这一次，allow_always 在本任务内记住（之后同类请求自动放行，不再挂起），reject 只拒绝这一条命令；是否因此结束本轮由 CLI 决定——CodeBuddy 会结束（报告为 failed + permission_denied），QoderCN 通常把它当工具级错误继续执行。被拒过的命令都记在报告的 denied_items 里。超过审批超时（approval.timeoutSec，或 CB_APPROVAL_TIMEOUT_MS；默认 180 秒）未决定会自动拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        decision: {
          type: "string",
          enum: ["allow", "allow_always", "reject"],
          description: "allow=只放行这一次；allow_always=本任务内一直放行；reject=只拒绝这一条命令",
        },
      },
      required: ["task_id", "decision"],
    },
  },
  {
    name: "worker_stop",
    description:
      "取消一个或多个任务。逐 id 处理，一个失败不影响其它：先按 reject 结清挂起的审批（事件 reason: stopped），再关闭进程，状态置 cancelled。已结束的任务不做改动，归入 skipped；未知或由另一个 broker 实例持有的 id 归入 errors。",
    inputSchema: {
      type: "object",
      properties: {
        task_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "要取消的 task_id 列表（1~20 个）",
        },
      },
      required: ["task_ids"],
    },
  },
  {
    name: "worker_list",
    description:
      "按会话分组列出任务，内存与磁盘合并后按 created_at 倒序。stage 可只看 produced 或 consumed（默认 all），limit 控制条数（默认 20，1–100，越界夹到边界）；total 是过滤后的总数，returned 是实际返回条数。",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: ["produced", "consumed", "all"],
          description: "只列出指定阶段的任务；默认 all",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "最多返回多少条，默认 20；越界夹到 1–100",
        },
      },
    },
  },
  {
    name: "worker_login",
    description:
      "在终端里打开一个或多个 Agent CLI 的登录窗口，立即返回、不等待登录结果。必须显式传 agents（1~2 个 id，见 enum）：CodeBuddy 跑 CLI 本身，QoderCN 跑 `qodercn login`。任务因为未登录失败（error_kind=auth）时用它，agents 传该任务的 agent。返回 {opened, errors}：opened 里每条带 agent 与实际执行的命令，errors 里说明没打开的原因（找不到 CLI、平台不支持开窗口等）。传 cwd 让窗口与委派任务处在同一工作目录。",
    inputSchema: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          items: { type: "string", enum: AGENT_IDS },
          minItems: 1,
          maxItems: 2,
          description: `要登录的 Agent id，1~2 个：${AGENT_IDS.join(" / ")}。必填，不传会报错。`,
        },
        cwd: {
          type: "string",
          description:
            "登录窗口的工作目录，通常是当前会话的工作目录。不传则用 CB_BROKER_DEFAULT_CWD（默认是 broker 进程的 cwd）。",
        },
      },
      required: ["agents"],
    },
  },
];

// The two tools that block on their own bound; everything else answers within
// TOOL_TIMEOUT_MS. The distinction lives here, not in the schema: a caller must
// not be able to shorten or extend the net.
const BLOCKING_TOOLS = new Set(["worker_result", "worker_send"]);
const TOOL_TIMED_OUT = Symbol("tool timed out");

async function dispatchTool(name, args) {
  switch (name) {
    case "worker_start":
      return manager.start(args);
    case "worker_send":
      return manager.send(args.task_id, args.message);
    case "worker_end":
      return manager.end(args.task_ids);
    case "worker_result":
      return manager.result(args);
    case "worker_status":
      return manager.status(args.task_ids);
    case "worker_approve":
      return manager.approve(args.task_id, args.decision);
    case "worker_stop":
      return manager.stop(args.task_ids);
    case "worker_list":
      return manager.list({ stage: args.stage, limit: args.limit });
    case "worker_login":
      return openLogin(args?.agents, args?.cwd);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

/**
 * Bound every non-blocking tool.
 *
 * A tool that has not answered in time is usually not stuck — it is doing
 * something that takes a while (killing a process tree, probing a cold CLI).
 * So the answer says that plainly and sends the caller to `worker_status`
 * instead of returning an error, because an error reads as "try again" and a
 * retry is exactly what would duplicate the work.
 */
async function callTool(name, args) {
  const work = dispatchTool(name, args);
  if (BLOCKING_TOOLS.has(name)) return work;
  // A late rejection would otherwise surface as an unhandled rejection.
  work.catch(() => {});
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TOOL_TIMED_OUT), TOOL_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([work, expired]);
    if (result !== TOOL_TIMED_OUT) return result;
    log(`tool timeout: ${name} after ${TOOL_TIMEOUT_MS}ms`);
    return {
      timed_out: true,
      tool: name,
      limit_sec: Math.round(TOOL_TIMEOUT_MS / 1000),
      note: `${name} 超过 ${formatWait(TOOL_TIMEOUT_MS)}未返回。broker 里的这一步可能仍在继续（例如进程正在退出），先不要重试；用 worker_status 或 worker_list 确认当前状态。`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  if (method === undefined) return;

  try {
    if (method === "initialize") {
      reply(id, {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "dsh-acp-broker", version: PKG_VERSION },
      });
      return;
    }
    if (method === "notifications/initialized") return;
    if (method === "ping") {
      reply(id, {});
      return;
    }
    if (method === "tools/list") {
      reply(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const result = await callTool(name, args);
      reply(id, { content: [{ type: "text", text: JSON.stringify(result) }] });
      return;
    }
    replyError(id, -32601, `unknown method: ${method}`);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    log(`tool error: ${message}`);
    if (method === "tools/call") {
      reply(id, { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true });
    } else {
      replyError(id, -32000, message);
    }
  }
});

// State the switch and the reason it is where it is: "off" because nobody turned
// it on, and "on but incomplete" are different things to debug, and a block that
// silently does not appear is otherwise invisible from the outside.
const STARTUP_TDAI = liveTdai();
log(
  tdaiReady(STARTUP_TDAI)
    ? `TDAI on (knowledge=${STARTUP_TDAI.knowledgeUrl ? "on" : "off"}, memory=${STARTUP_TDAI.memoryUrl}; config ${CONFIG_FILE})`
    : STARTUP_TDAI.enabled
      ? `TDAI on but incomplete (missing ${STARTUP_TDAI.missing.join(", ")}); nothing will be injected`
      : `TDAI off (enable it in the settings page; config ${CONFIG_FILE})`,
);
// The effective settings, in one line: the config file is easy to edit and hard
// to verify, so the startup log states what was actually applied.
const STARTUP_ANYSEARCH = liveAnysearch();
log(
  anysearchReady(STARTUP_ANYSEARCH)
    ? `AnySearch on (apiUrl=${STARTUP_ANYSEARCH.apiUrl}, maxResults=${STARTUP_ANYSEARCH.maxResults}, maxSearchesPerTask=${STARTUP_ANYSEARCH.maxSearchesPerTask}; config ${CONFIG_FILE})`
    : STARTUP_ANYSEARCH.enabled
      ? `AnySearch on but incomplete (missing ${STARTUP_ANYSEARCH.missing.join(", ") || "invalid apiUrl"}); search will stay unavailable`
      : `AnySearch off (enable it in the settings page; config ${CONFIG_FILE})`,
);
log(`limits: maxSlots=${MAX_SLOTS} pendingCap=${pendingCapFor(MAX_SLOTS)} agents=${AGENTS.enabled.join(",")} bypass=${JSON.stringify(AGENTS.bypass)} approvalTimeout=${Math.round(APPROVAL_TIMEOUT_MS / 1000)}s concurrency=per-process`);
log(`instance=${INSTANCE_ID} pid=${process.pid}`);
log("broker ready");
