// The CodeBuddy CLI adapter.
//
// One module per Agent CLI: everything that differs between two CLIs that both
// speak ACP over stdio lives here — how the binary is found, how the permission
// flag is spelled, what must not leak into its environment, how a version is
// read, and how a person logs in. lib/agents/index.mjs is the registry.
//
// findCli() is the broker's old inline locator moved here unchanged in
// behaviour: CB_CLI_PATH_CODEBUDDY, the PATH scan with the WSL /mnt guard, and
// the same documented install locations.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isBatchShim } from "../platform.mjs";

export const id = "codebuddy";
export const label = "CodeBuddy";

/** This CLI's spelling of "run without asking"; whether it is passed is per CLI. */
export const permissionMode = "bypassPermissions";

/**
 * Which inherited variables make this CLI non-standalone.
 *
 * The host marks itself with two variable families — CODEBUDDY_* and
 * WORKBUDDY_* — and a CLI that inherits either behaves as part of the host
 * rather than as a standalone install. The four kept names are the ones the CLI
 * needs to reach a working shell on Windows; everything else with those prefixes
 * is removed.
 */
export const envPolicy = {
  stripPrefixes: ["CODEBUDDY_", "WORKBUDDY_"],
  keep: [
    "CODEBUDDY_CODE_GIT_BASH_PATH",
    "CODEBUDDY_NODE_BIN",
    "CODEBUDDY_SKIP_GIT_BASH_CHECK",
    "CODEBUDDY_POWERSHELL_USE_PTY",
  ],
};

/** Documented install routes, reported verbatim when no CLI is found. */
export const install = {
  windows: "npm i -g @tencent-ai/codebuddy-code",
  linux: "curl -fsSL https://www.codebuddy.cn/cli/install.sh | bash",
  macos: "见 https://www.codebuddy.cn/docs/cli",
};
export const docs = "https://www.codebuddy.cn/docs/cli";

/**
 * The flags one ACP process is started with.
 *
 * `bypass: false` drops the permission flag entirely: the CLI then follows its
 * own settings.json, which is what a user choosing "don't pass it through"
 * asked for. True (the default) is the old fixed behaviour.
 */
export function spawnArgs({ bypass = true } = {}) {
  return bypass ? ["--acp", "--permission-mode", permissionMode] : ["--acp"];
}

/**
 * Locate the CLI the broker is going to drive.
 *
 * An explicit path wins and is never second-guessed: silently falling back to
 * another install would make a typo look like a working setup. Without one only
 * documented locations are checked — searching the disk would turn "not
 * installed" into a guess.
 *
 * Returns `{ path, source, searched, explicit }`; `path` is null when nothing
 * was found, and `searched` says where to look next time.
 */
export function findCli({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const name = "CB_CLI_PATH_CODEBUDDY";
  const explicit = env[name];
  if (explicit) {
    return fs.existsSync(explicit)
      ? { path: explicit, source: name }
      : { path: null, source: name, searched: [`${explicit}（${name} 指定，不存在）`], explicit: true };
  }

  const names = platform === "win32" ? ["codebuddy.cmd", "codebuddy.exe", "codebuddy"] : ["codebuddy"];
  const searched = [];
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    // On WSL the Windows PATH is appended to the Linux one, so a PATH scan can
    // reach a Windows shim of the CLI before the native install — and that shim
    // runs on Windows node, which does not exist inside the distribution. Those
    // mounts are interop, never a real Linux installation, so skip them.
    if (platform !== "win32" && /^\/mnt\/[a-z]\//i.test(dir)) {
      searched.push(`${dir}/codebuddy（WSL 的 Windows 挂载，跳过）`);
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!searched.includes(candidate)) searched.push(candidate);
      if (fs.existsSync(candidate)) return { path: candidate, source: "PATH" };
    }
  }

  const known = [
    path.join(homedir, ".codebuddy", "bin", platform === "win32" ? "codebuddy.cmd" : "codebuddy"),
    platform === "win32" && env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, "Programs", "codebuddy", "codebuddy.cmd")
      : null,
    path.join(homedir, ".local", "bin", "codebuddy"),
    "/usr/local/bin/codebuddy",
    "/opt/homebrew/bin/codebuddy",
  ].filter(Boolean);
  for (const candidate of known) {
    searched.push(candidate);
    if (fs.existsSync(candidate)) return { path: candidate, source: "known path" };
  }
  return { path: null, source: null, searched };
}

/**
 * Is this CLI installed, and which version?
 *
 * `--version` is the whole probe: it answers in well under a second and has no
 * side effects. A missing binary, a non-zero exit and a hang all resolve to
 * `installed: false` instead of throwing — the caller reports the miss, it does
 * not fail the broker over it.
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
 * This CLI has no cheap way to ask whether it is signed in: `whoami` opens an
 * interactive session instead of printing an answer. `null` means exactly that
 * — "cannot be decided from here", never "logged out".
 */
export async function probeLogin() {
  return { loggedIn: null, reason: "CodeBuddy 没有廉价的登录探测命令" };
}

/** How to open this CLI so a person can log in. */
export function loginCommand(cliPath) {
  return { command: cliPath, args: [] };
}

/**
 * Run one short-lived command and collect its output.
 *
 * Deliberately swallow-and-resolve: a probe runs because something is unknown,
 * so a missing binary, a hang or a non-zero exit is an answer, not an exception.
 * The timeout kills the process so a wedged CLI cannot pin a probe forever.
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
