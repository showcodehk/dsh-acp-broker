import { execFileSync, spawn } from "node:child_process";

// The two places where an operating system is actually visible to this project.
// Everything else — paths, processes, the ACP protocol — is platform-neutral,
// and keeping the exceptions in one file is what makes that claim checkable.

const PS_ARGS = ["-Ao", "pid=,ppid="];

/**
 * Kill a process and everything it started.
 *
 * One contract, two mechanisms: after this returns, nothing in that tree is
 * expected to keep running. Windows has no process groups to signal, so taskkill
 * walks the tree; elsewhere the child was spawned detached, which makes the
 * negative pid address its group — and a ppid sweep then covers the helpers a
 * CLI may start in process groups of their own.
 *
 * Failures are swallowed on purpose: this runs on the shutdown and cancel paths,
 * where a process that is already gone is the normal case.
 */
export function killTree(pid, platform = process.platform) {
  if (!pid) return;
  if (platform === "win32") {
    // The single-process fallback has to be reachable: a missing taskkill surfaces
    // as an asynchronous 'error' event, not as a throw, so the try/catch below
    // alone would leave an unhandled event and kill the broker on its way out.
    let child;
    try {
      child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      killOne(pid);
      return;
    }
    child.on("error", () => killOne(pid));
    return;
  }
  killPosixTree(pid);
}

/**
 * POSIX teardown in two layers: the process group first, then the ppid tree.
 *
 * The group signal is the fast path. It covers the CLI itself and everything
 * that stayed in its group, but not everything a CLI starts: some helpers run
 * in a group of their own, and a tool shell (`sleep 60`) can sit in another, so
 * those survive a group-only kill.
 *
 * The tree layer walks `ps -Ao pid=,ppid=` and kills every descendant of `pid`
 * deepest-first. Its snapshot is taken *before* the group signal on purpose:
 * once the CLI dies, its children are reparented to init/launchd and ppid no
 * longer leads back to it. Killing is idempotent and best-effort; after two
 * rounds a survivor is logged rather than thrown, because cancelling a task
 * must not fail on a process that is merely slow to disappear.
 */
function killPosixTree(pid) {
  const table = readProcessTable();
  const descendants = table ? descendantsOf(pid, table) : [];

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Not a group leader (or the group is already gone); try the process alone.
    killOne(pid);
  }

  if (!descendants.length) return;

  // BFS order is shallow to deep; reverse it so leaves die before their parents.
  let alive = descendants;
  for (let round = 0; round < 2 && alive.length; round += 1) {
    for (let i = alive.length - 1; i >= 0; i -= 1) killOne(alive[i]);
    const next = readProcessTable();
    // `ps` itself failed: the tree layer cannot verify anything, so stop here.
    if (!next) return;
    const present = new Set(next.map(([child]) => child));
    alive = alive.filter((child) => present.has(child));
  }
  if (alive.length) {
    console.error(
      `killTree: ${alive.length} descendant(s) of pid ${pid} survived two SIGKILL rounds: ${alive.join(", ")}`,
    );
  }
}

/** The pid/ppid table, or null when `ps` is unavailable. */
function readProcessTable() {
  try {
    const text = execFileSync("ps", PS_ARGS, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const table = [];
    for (const line of text.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (match) table.push([Number(match[1]), Number(match[2])]);
    }
    return table;
  } catch {
    return null;
  }
}

/** Every descendant of `pid`, breadth-first (shallow to deep), cycles guarded. */
function descendantsOf(pid, table) {
  const children = new Map();
  for (const [child, parent] of table) {
    const list = children.get(parent);
    if (list) list.push(child);
    else children.set(parent, [child]);
  }
  const found = [];
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift();
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

/** Best-effort kill of one pid, for when the platform mechanism is unavailable. */
function killOne(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/**
 * True for a Windows .cmd/.bat shim.
 *
 * Node refuses to spawn one directly since the shell-injection fix (EINVAL), so
 * callers have to go through cmd.exe. The CLI is usually installed as such a
 * shim on Windows, which is why this matters at all.
 */
export function isBatchShim(command, platform = process.platform) {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}
