// The registry of Agent CLIs this broker can drive.
//
// The broker never names a CLI directly: it looks one up here by the id stored
// in a task's meta.agent, so adding a third CLI means adding a module and one
// line below — not another branch in the task manager.

import * as codebuddy from "./codebuddy.mjs";
import * as qodercn from "./qodercn.mjs";

/** Every adapter, in the order the settings page lists them. */
export const AGENTS = [codebuddy, qodercn];

/** Legal values for `agents` in broker.config.json and CB_AGENTS. */
export const AGENT_IDS = AGENTS.map((agent) => agent.id);

/** What a configuration that names no agents gets. */
export const DEFAULT_AGENT_IDS = ["codebuddy"];

const BY_ID = new Map(AGENTS.map((agent) => [agent.id, agent]));

/** The adapter for one id, or null. Ids are matched case-insensitively. */
export function byId(id) {
  if (typeof id !== "string") return null;
  return BY_ID.get(id.trim().toLowerCase()) ?? null;
}
