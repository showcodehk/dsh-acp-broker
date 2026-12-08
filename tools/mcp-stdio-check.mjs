import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

// Simulates how DSH launches an MCP server: stdio, scrubbed env, no shell.
// Paths are derived from this file's location so the check works from a copy of
// the project, not only from the author's machine.
const ROOT = path.resolve(import.meta.dirname, "..");
const NODE = process.execPath;
const BROKER = path.join(ROOT, "broker.mjs");

const child = spawn(NODE, [BROKER], {
  cwd: ROOT,
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/KEY|PASSWORD|SECRET|TOKEN/i.test(k)),
    ),
    // Throwaway state dir: a smoke test must not write into the real task store.
    CB_BROKER_HOME: path.join(os.tmpdir(), "cb-broker-smoke"),
  },
  windowsHide: true,
});

const out = { stderr: [], messages: [] };
const pending = new Map();
let nextId = 1;

const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    out.messages.push({ unparsed: line.slice(0, 120) });
    return;
  }
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  } else {
    out.messages.push(msg);
  }
});

child.stderr.on("data", (b) => out.stderr.push(b.toString().trim()));

function request(method, params, timeoutMs = 20000) {
  const id = nextId++;
  const payload = { jsonrpc: "2.0", id, method, params };
  child.stdin.write(`${JSON.stringify(payload)}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timeout`)), timeoutMs);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "dsh-sim", version: "0.0.0" },
  });
  out.initialize = init;
  notify("notifications/initialized", {});

  const tools = await request("tools/list", {});
  out.toolCount = tools.result?.tools?.length ?? 0;
  out.toolNames = (tools.result?.tools ?? []).map((t) => t.name);
} catch (err) {
  out.error = err.message;
} finally {
  child.stdin.end();
  setTimeout(() => child.kill(), 1500);
}

console.log(JSON.stringify(out, null, 2));
