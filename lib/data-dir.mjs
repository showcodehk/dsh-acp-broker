import os from "node:os";
import path from "node:path";

// Where the runtime data directory lives.
//
// It used to be `<package>/state/` plus `<package>/broker.config.json`, on the
// theory that an install directory without a version in its name keeps them
// across upgrades. That only held for one install path: rebuilding the package
// directory has to clear it, so the build had to carry the data out and back in
// again, and a rebuild interrupted halfway risked it. Data belongs to the user,
// not to the artifact, so it lives outside the package:
//
//   - a build never touches it, so rebuilding while a broker runs is ordinary;
//   - deleting or reinstalling the package loses no history;
//   - every profile shares one copy, which is what the disk-wide task list and
//     the cleanup rules already assume.
//
// One directory per platform, following that platform's convention:
//
//   Windows  %LOCALAPPDATA%\dsh-acp-broker      (~\AppData\Local\... when unset)
//   macOS    ~/Library/Application Support/dsh-acp-broker
//   Linux    ${XDG_DATA_HOME:-~/.local/share}/dsh-acp-broker
//
// CB_BROKER_DATA_DIR overrides all three, for a portable install or a second,
// separate data set. A leading `~` in the value is expanded.

const APP_DIR = "dsh-acp-broker";

/** `~` and `~/x` (or `~\x`) expand against `homedir`; anything else is left alone. */
function expandHome(value, homedir, join) {
  if (value === "~") return homedir;
  if (/^~[\\/]/.test(value)) return join(homedir, value.slice(2));
  return value;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * The data directory for this platform, without creating anything.
 *
 * Pure on purpose — the platform, the environment and the home directory are all
 * parameters — so the platform rules can be tested on one machine.
 */
export function resolveDataDir({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  // Separators have to follow the platform being resolved, not the host running
  // this code, or a rule for one platform would produce a mixed-separator path
  // when tested on another.
  const join = platform === "win32" ? path.win32.join : path.posix.join;

  if (nonEmpty(env.CB_BROKER_DATA_DIR)) {
    return expandHome(env.CB_BROKER_DATA_DIR.trim(), homedir, join);
  }

  if (platform === "win32") {
    const base = nonEmpty(env.LOCALAPPDATA)
      ? env.LOCALAPPDATA.trim()
      : join(homedir, "AppData", "Local");
    return join(base, APP_DIR);
  }

  if (platform === "darwin") {
    return join(homedir, "Library", "Application Support", APP_DIR);
  }

  const base = nonEmpty(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME.trim()
    : join(homedir, ".local", "share");
  return join(base, APP_DIR);
}

/** The broker's own home: tasks and logs. Matches CB_BROKER_HOME. */
export const stateDir = (dataDir) => path.join(dataDir, "state");

/** The settings page and the broker share this file. Matches CB_BROKER_CONFIG. */
export const configPath = (dataDir) => path.join(dataDir, "broker.config.json");
