import { spawn } from "node:child_process";
import readline from "node:readline";
import { isBatchShim, killTree } from "./platform.mjs";

// ACP over stdio.
//
// The CLI speaks newline-delimited JSON-RPC on its own stdin/stdout, so a task
// owns a process instead of borrowing a long-lived HTTP server: no port pool, no
// SSE parsing, no console window, and the same code on every platform. Login
// state lives in the CLI's own store, so a fresh process is already signed in.
//
// Each instance is one process and one session. Concurrency comes from running
// several, which the CLI supports (multitaskSupport: true).

const KILL_TIMEOUT_MS = 4000;

/**
 * The option that refuses one call, or the first option when the CLI offered no
 * refusal at all. Never guesses an allow: a missing reject option must not turn
 * "we could not decide" into "run it anyway".
 */
function rejectOptionId(options) {
  const list = Array.isArray(options) ? options : [];
  const hit =
    list.find((o) => o?.optionId === "reject") ??
    list.find((o) => String(o?.kind ?? "").startsWith("reject")) ??
    list.find((o) => /reject/i.test(String(o?.optionId ?? "")));
  return hit?.optionId ?? list[0]?.optionId;
}

/** Human-facing name of the tool a permission request is about. */
function permissionTool(params) {
  const call = params?.toolCall ?? {};
  // The tool name may arrive in the call's `_meta`; check that first, then fall
  // back to the structured fields before "unknown".
  return call._meta?.["codebuddy.ai/toolName"] ?? call.title ?? call.kind ?? call.toolName ?? "unknown";
}

/** The command the CLI wants to run, verbatim, when it gave one. */
function permissionCommand(params) {
  const command = params?.toolCall?.rawInput?.command;
  return typeof command === "string" && command.trim() ? command : null;
}

export class RuntimeClient {
  constructor(child, { onPermissionRequest } = {}) {
    this.child = child;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.stderr = [];
    // Set by the owner that can answer for the user. Without it a permission
    // request is refused rather than ignored — the CLI has no timeout of its
    // own, so silence parks the turn forever.
    this.onPermissionRequest = typeof onPermissionRequest === "function" ? onPermissionRequest : null;

    // A failed spawn (ENOENT, EINVAL) emits 'error' and never 'exit', so both
    // paths end the pipe and settle the waiters: otherwise a request made right
    // after start() would sit out its full timeout on a process that never ran.
    child.on("exit", () => this.#shutdown());
    child.on("error", (err) => {
      if (err?.message) this.stderr.push(`spawn error: ${err.message}`);
      this.#shutdown();
    });
    // Writing into a pipe whose process never started raises EPIPE on this
    // stream; without a listener that error becomes an uncaught exception.
    child.stdin?.on("error", (err) => {
      if (err?.message) this.stderr.push(`stdin error: ${err.message}`);
      this.#shutdown();
    });

    readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      this.handle(msg);
    });

    readline.createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      if (this.stderr.length < 40) this.stderr.push(line);
    });
  }

  /**
   * Mark the pipe dead and settle every waiter.
   *
   * Callers await a request for up to a minute, so a process that cannot be
   * written to has to answer them now — with the CLI's last words attached,
   * because "the CLI exited" alone hides the reason (bad cwd, broken install).
   */
  #shutdown() {
    this.closed = true;
    const stderr = this.stderr.slice(-5);
    for (const [, waiter] of this.pending) waiter({ exit: true, stderr });
    this.pending.clear();
  }

  /** True while the stdin pipe can still take a frame. */
  #writable() {
    const stdin = this.child?.stdin;
    return !this.closed && Boolean(stdin) && !stdin.destroyed && !stdin.writableEnded && stdin.writable !== false;
  }

  /** Write one frame, reporting whether it went out. Never throws. */
  #write(frame) {
    if (!this.#writable()) return false;
    try {
      this.child.stdin.write(frame);
      return true;
    } catch (err) {
      // A pipe can die between the check above and the write; treating that as
      // a closed runtime keeps the TypeError out of every caller.
      if (err?.message) this.stderr.push(`write failed: ${err.message}`);
      this.#shutdown();
      return false;
    }
  }

  /**
   * Start one CLI process in ACP mode.
   *
   * `windowsHide` is not a nicety: there is no console to hide, because the
   * process never owns one — that is what makes this portable.
   */
  static start({ command, args, cwd, env, platform = process.platform, onPermissionRequest }) {
    // A .cmd shim cannot be spawned directly on Windows; platform.mjs owns that
    // rule and the process-tree teardown, which are the only two OS differences.
    const batch = isBatchShim(command, platform);
    const child = spawn(batch ? "cmd.exe" : command, batch ? ["/c", command, ...args] : args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: platform !== "win32",
    });
    return new RuntimeClient(child, { onPermissionRequest });
  }

  handle(msg) {
    // Ids may legitimately be 0 — the CLI numbers its own server→client requests
    // from there — so presence, not truthiness, is the test. `if (msg.id)` threw
    // the first permission request away and left the CLI waiting forever.
    if (msg.id !== undefined && msg.id !== null && msg.method) {
      this.handleServerRequest(msg);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      this.pending.get(msg.id)(msg);
      this.pending.delete(msg.id);
      return;
    }
    if (msg.method === "session/update") this.onEvent?.(msg);
  }

  /**
   * Answer a request the CLI made of us.
   *
   * In ACP the CLI only asks when it has to: `session/request_permission` for a
   * command its own policy will not pre-approve. It waits for the reply without
   * a timeout, so every path here settles — an answer from the owner, a refusal,
   * or the owner's own deadline.
   */
  handleServerRequest(msg) {
    const params = msg.params ?? {};
    const options = Array.isArray(params.options) ? params.options : [];

    if (msg.method !== "session/request_permission") {
      // Some other server request: the first option is the old behaviour and
      // still beats leaving the CLI hanging.
      this.respond(msg.id, { outcome: { outcome: "selected", optionId: options[0]?.optionId } });
      return;
    }

    if (!this.onPermissionRequest) {
      this.respond(msg.id, { outcome: { outcome: "selected", optionId: rejectOptionId(options) } });
      return;
    }

    const request = {
      id: msg.id,
      options,
      tool: permissionTool(params),
      command: permissionCommand(params),
      raw: params,
    };
    Promise.resolve()
      .then(() => this.onPermissionRequest(request))
      .then((optionId) => {
        this.respond(msg.id, { outcome: { outcome: "selected", optionId: optionId ?? rejectOptionId(options) } });
      })
      .catch(() => {
        // A broker that fails while deciding must not become a hung turn.
        this.respond(msg.id, { outcome: { outcome: "selected", optionId: rejectOptionId(options) } });
      });
  }

  respond(id, result) {
    this.#write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  request(method, params, { timeoutMs = 60_000 } = {}) {
    const id = this.nextId++;
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    // A spawn that failed has no pipe to write to. Reporting it as an exit keeps
    // the three result shapes `unwrap()` already knows, instead of throwing.
    if (!this.#write(frame)) return Promise.resolve({ exit: true, stderr: this.stderr.slice(-5) });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ timeout: true });
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  /** Fire-and-forget notification: no id, no response expected. */
  notify(method, params) {
    this.#write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  initialize() {
    return this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 60_000 });
  }

  newSession(cwd) {
    return this.request("session/new", { cwd, mcpServers: [] }, { timeoutMs: 60_000 });
  }

  /** Continue a session created by an earlier process (capability loadSession). */
  loadSession(sessionId, cwd) {
    return this.request("session/load", { sessionId, cwd, mcpServers: [] }, { timeoutMs: 60_000 });
  }

  prompt(sessionId, text, { timeoutMs, onEvent } = {}) {
    this.onEvent = onEvent;
    return this.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text }] },
      { timeoutMs: timeoutMs ?? 60 * 60_000 },
    );
  }

  cancel(sessionId) {
    this.notify("session/cancel", { sessionId });
  }

  /**
   * Stop the process, and make sure it is really gone.
   *
   * A CLI that ignores stdin EOF would otherwise outlive its task, so the tree
   * teardown is delegated to platform.mjs, the one file that knows which OS it
   * is on.
   */
  close() {
    if (!this.child || this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {
      /* already gone */
    }
    killTree(this.child.pid);
    setTimeout(() => {
      try {
        this.child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, KILL_TIMEOUT_MS).unref?.();
  }
}

/** Pull assistant text out of one session/update notification. */
export function updateText(update) {
  if (!update || typeof update !== "object") return "";
  const content = update.content;
  if (typeof content?.text === "string") return content.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
  return "";
}
