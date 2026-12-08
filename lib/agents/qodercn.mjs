// The QoderCN CLI adapter.
//
// Same ACP-over-stdio contract as CodeBuddy, with four notable differences:
//   * the permission flag is spelled `bypass_permissions` (underscore),
//   * `qodercn status -o json` prints `logged_in`, so login state is cheap to read,
//   * logging in is its own subcommand (`qodercn login`), not the bare CLI,
//   * it identifies itself through QODERCN_* / QODER_* variables.
//
// The command on PATH may be a shim that wraps the client, and the client also
// installs its own launcher under ~/.qoder-cn. Both are checked, because a
// broken shim must not hide a working install.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isBatchShim } from "../platform.mjs";

export const id = "qodercn";
export const label = "QoderCN";

/** This CLI's spelling of "run without asking"; whether it is passed is per CLI. */
export const permissionMode = "bypass_permissions";

/**
 * Which inherited variables make this CLI non-standalone.
 *
 * QODERCN_PERSONAL_ACCESS_TOKEN is the exception: it is the headless credential,
 * so stripping it would break the very login this policy is meant to protect.
 * Everything else with those prefixes is removed.
 */
export const envPolicy = {
  stripPrefixes: ["QODERCN_", "QODER_"],
  keep: ["QODERCN_PERSONAL_ACCESS_TOKEN"],
};

/**
 * Install routes. QoderCN ships with its own client, which owns the command
 * shim under ~/.qoder-cn — there is no package-manager one-liner to quote.
 */
export const install = {
  windows: "安装 QoderCN 客户端（命令位于 %USERPROFILE%\\.qoder-cn\\entry\\qodercn.cmd）",
  linux: "安装 QoderCN 客户端（命令位于 ~/.qoder-cn/entry/qodercn）",
  macos: "安装 QoderCN 客户端（命令位于 ~/.qoder-cn/entry/qodercn）",
};
export const docs = null;

/**
 * The flags one ACP process is started with. `--acp` selects ACP mode.
 *
 * `bypass: false` drops the permission flag so the CLI follows its own
 * settings.json instead of being forced to run without asking.
 */
export function spawnArgs({ bypass = true } = {}) {
  return bypass ? ["--acp", "--permission-mode", permissionMode] : ["--acp"];
}

/**
 * Locate the CLI the broker is going to drive.
 *
 * CB_CLI_PATH_QODERCN wins; otherwise the PATH is scanned and then the two
 * documented locations are tried. On WSL the Windows PATH is visible from
 * inside the distribution, so /mnt/<letter>/ entries are skipped: they are
 * interop shims that cannot run there.
 */
export function findCli({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const explicit = env.CB_CLI_PATH_QODERCN;
  if (explicit) {
    return fs.existsSync(explicit)
      ? { path: explicit, source: "CB_CLI_PATH_QODERCN" }
      : { path: null, source: "CB_CLI_PATH_QODERCN", searched: [`${explicit}（CB_CLI_PATH_QODERCN 指定，不存在）`], explicit: true };
  }

  const names = platform === "win32" ? ["qodercn.cmd", "qodercn.exe", "qodercn"] : ["qodercn"];
  const searched = [];
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    if (platform !== "win32" && /^\/mnt\/[a-z]\//i.test(dir)) {
      searched.push(`${dir}/qodercn（WSL 的 Windows 挂载，跳过）`);
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!searched.includes(candidate)) searched.push(candidate);
      if (fs.existsSync(candidate)) return { path: candidate, source: "PATH" };
    }
  }

  // The POSIX install puts its launcher in entry/ (a shell script), exactly like
  // the Windows .cmd — the bin/ path alone is wrong on a fresh Linux box, where
  // entry/ is not on PATH either. Both forms are checked, most specific first.
  const known = (
    platform === "win32"
      ? [
          path.join(homedir, ".qoder-cn", "entry", "qodercn.cmd"),
          path.join(homedir, ".qoder-cn", "bin", "qoderclicn", "qoderclicn.exe"),
        ]
      : [
          path.join(homedir, ".qoder-cn", "entry", "qodercn"),
          path.join(homedir, ".qoder-cn", "bin", "qoderclicn", "qoderclicn"),
          path.join(homedir, ".qoder-cn", "bin", "qodercn"),
        ]
  ).filter(Boolean);
  for (const candidate of known) {
    searched.push(candidate);
    if (fs.existsSync(candidate)) return { path: candidate, source: "known path" };
  }
  return { path: null, source: null, searched };
}

/**
 * Is this CLI installed, and which version?
 *
 * `--version` answers in well under a second and has no side effects. A missing
 * binary, a non-zero exit and a hang all resolve to `installed: false` instead
 * of throwing.
 */
export async function probeInstalled({ env = process.env, platform = process.platform, homedir = os.homedir(), timeoutMs = 8000 } = {}) {
  const cli = findCli({ env, platform, homedir });
  if (!cli.path) {
    return {
      installed: false,
      version: null,
      path: null,
      source: cli.source ?? null,
      reason: "not found",
      searched: cli.searched ?? [],
    };
  }
  const run = await capture(cli.path, ["--version"], { env, platform, timeoutMs });
  const version = /(\d+\.\d+\.\d+)/.exec(run.stdout)?.[1] ?? null;
  if (run.code !== 0) {
    const reason = run.timedOut ? `--version timed out after ${timeoutMs}ms` : `${(run.stderr || "").trim() || `--version exited ${run.code}`}`.slice(0, 300);
    return { installed: false, version: null, path: cli.path, source: cli.source ?? null, reason };
  }
  return { installed: true, version, path: cli.path, source: cli.source ?? null };
}

/**
 * Is this CLI signed in?
 *
 * `status -o json` is a local, read-only query: it prints `logged_in` and
 * returns. Anything unparsable is reported as `null` — "cannot be decided" —
 * never guessed into true or false.
 */
export async function probeLogin({ env = process.env, platform = process.platform, homedir = os.homedir(), timeoutMs = 10_000 } = {}) {
  const cli = findCli({ env, platform, homedir });
  if (!cli.path) return { loggedIn: null, reason: "cli not found" };
  const run = await capture(cli.path, ["status", "-o", "json"], { env, platform, timeoutMs });
  if (run.code !== 0) {
    const reason = run.timedOut ? "status timed out" : `${(run.stderr || run.stdout || "").trim() || `status exited ${run.code}`}`.slice(0, 300);
    return { loggedIn: null, reason };
  }
  const json = parseJsonObject(run.stdout);
  if (!json || typeof json.logged_in !== "boolean") {
    return { loggedIn: null, reason: "status output has no boolean logged_in" };
  }
  return {
    loggedIn: json.logged_in,
    ...(typeof json.version === "string" ? { version: json.version } : {}),
  };
}

/** How to open this CLI so a person can log in: its own `login` subcommand. */
export function loginCommand(cliPath) {
  return { command: cliPath, args: ["login"] };
}

/** First complete JSON object in the output, or null. */
function parseJsonObject(text) {
  const start = String(text ?? "").indexOf("{");
  const end = String(text ?? "").lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Run one short-lived command and collect its output.
 *
 * Same helper as codebuddy.mjs, kept beside the adapter that uses it: each
 * module stays self-contained, so a third CLI can be added by copying one file.
 */
function capture(command, args, { env = process.env, platform = process.platform, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const batch = isBatchShim(command, platform);
    let child;
    try {
      child = spawn(batch ? "cmd.exe" : command, batch ? ["/c", command, ...args] : args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: err.message, timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut: false, ...result });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (buffer) => {
      if (stdout.length < 64_000) stdout += buffer;
    });
    child.stderr?.on("data", (buffer) => {
      if (stderr.length < 16_000) stderr += buffer;
    });
    child.on("error", (err) => finish({ code: null, stderr: `${stderr}${err.message}` }));
    child.on("close", (code) => finish({ code }));
  });
}
