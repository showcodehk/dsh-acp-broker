# dsh-acp-broker

**English** | [中文](./README.md)

**dsh-acp-broker** is a plugin (bundle) for DeepSeek Harness (DSH). It delegates tasks to a local Agent CLI: the main agent (Router) only dispatches tasks and collects reports, while complex, heavy and long-running work is handed over ACP to a child agent (Worker).

## Target users: who this project is for

Most people do not need this project.

### The end goal is to lower the cost of paid memory assets

Before discussing cost, I need to introduce another open-source tool: [TencentDB Agent Memory (TDAI)](https://github.com/TencentCloud/TencentDB-Agent-Memory).

TDAI is a team-level memory hub for AI agents. It turns conversations, documents and code into four reusable memory assets (Chat Memory, Skill, LLM-Wiki, Code-Graph), and governs, shares and assembles them across agents and frameworks. But it comes with a prerequisite: **you must use a custom model connection**, which means every memory asset has to be paid for in tokens.

```text
more memory assets  →  more detailed context injected into the model  →  more tokens per task  →  a bigger bill
```

The most visible effect of **dsh-acp-broker** is to push that bill down: **complex, heavy, long-running tasks are delegated over ACP to a worker**, where the worker is a third-party Agent CLI (**it comes with a fixed amount of free quota; the quota rules are the vendor's, and this project promises no specific numbers**), so that compute never reaches the token-billed ledger.

### Two kinds of people can stop reading

| If you are | Suggestion |
|---|---|
| Wealthy, indifferent to cost, willing to pay directly for memory assets | You do not need this project. Connect a custom model and let TDAI run on its own. |
| Not using TDAI, not interested in memory assets or governance, and want zero cost | You do not need this project. Just use CodeBuddy / WorkBuddy / another agent tool. |

The reverse also holds: if you are using TDAI (or a similar token-billed memory setup) and context size and bills are already pushing you around, this project was written for you.

### Relationship with TDAI: it runs standalone, but TDAI is the point

Without TDAI the broker still runs by itself — it only depends on a local Agent CLI that supports ACP. But then it is merely a "task delegator": it saves the main agent's context, not the memory-asset bill. **Without that token-metered cost there would be no reason to subcontract the work**, and that one fact shapes almost every trade-off here: structured reports, truncating reports to disk, how high concurrency may go.

The coupling is optional and lives in exactly one place: the read-only TDAI entry points injected into task packages (see [TencentDB Agent Memory (TDAI)](#tencentdb-agent-memory-tdai) below).

## Measured data

**With TDAI disabled**, groups A and B each started a fresh session and ran the same test task:

```text
Read the three files under ./src —
connection.ts, index.ts and transport.ts — and answer three questions:

1. Which function implements the environment-variable scrubbing rules for the stdio child process, which names does it remove, and give the line numbers
2. What is the default cwd of the child process, and where does it come from
3. Which options configure the reconnect strategy after a disconnect, and what is each default

Every answer must give the file path and line numbers. Do not modify any file.
```

The only difference was an extra sentence at the end of group B's prompt (agworker is the plugin's service name):

```text
The whole task above must be delegated to agworker; do not handle it yourself.
```

| | Group A (DSH does it) | Group B (delegated to worker) |
|---|---|---|
| DS tokens | 602,809 | **44,618** |
| DS (off-peak) cost | ¥0.13 | **¥0.02** |
| Total time | about 100 s | **about 88 s** |


## Prerequisites

```text
1. DeepSeek Harness Desktop >= dsh-v0.1.5-rc.1 (Windows / macOS / Linux)
2. Node >= 20.11 (uses the Node that ships with DSH in plugin mode — no separate install)
3. An Agent CLI that supports ACP (currently CodeBuddy and QoderCN, already signed in)
```

Sign-in state is kept on disk by each Agent CLI itself; they do not share sessions.

## Install

**Fully quit** DSH first (including the tray). The install command for each platform:

Windows CMD:

```bat
curl -fsSL https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.cmd -o install.cmd && install.cmd
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.ps1 | iex
```

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/showcodehk/dsh-acp-broker/main/setup/install.sh | bash
```

**These three commands never change between versions.** The script finds the latest release itself; you do not need to know the version number or care where the `.tgz` lands. Running it again performs an overwrite install, and it is also how you upgrade.

**If the script does not work**, install by hand (run it in the directory holding the `.tgz`):

```sh
dsh plugin --profile desktop add ./dsh-acp-broker.tgz
```

**Restart DSH after installing.**

## Uninstall

The uninstall command, identical on every platform:

```sh
dsh plugin --profile desktop remove dsh-acp-broker
```

Uninstalling removes only the plugin package; the user data directory (tasks, logs, `broker.config.json`) is kept. To wipe it completely, delete that directory by hand; the path is in [Data directory](#data-directory) below.

## How to use

For the dsh-acp-broker plugin to load and run properly, <font color="red">**DSH must use standard mode (standard) or creation mode (cordis)**</font>, then **explicitly** request delegation — append this sentence to the end of the task prompt:

```text
Delegate the entire task above to agworker; you are only responsible for dispatching and reporting.
```

That one sentence is enough.

**For advanced usage, see [Best Practices](https://github.com/showcodehk/dsh-acp-broker/blob/main/docs/BEST-PRACTICES_EN.md).**

### When the Agent CLI is not installed / not signed in

Both cases **fail immediately and tell you the next step** — no dialog, no idle waiting:

```text
CLI missing   error_kind: runtime_missing
              runtime.agents[].searched         paths checked for each CLI
              runtime.agents[].install_command  install command for this platform (broker does not run it)
              next_action: install

not signed in error_kind: auth
              next_action: worker_login
              next_action_hint: first acknowledge this failure with worker_end({ task_ids: [<TASK_IDS>] });
                                 then open the window with worker_login({ agents: [<AGENT_IDS>] }) and dispatch again after the user replies
              summary: Agent CLI (<AGENT>) is not signed in (or its sign-in has expired).
```

When sign-in is needed, call `worker_login({ agents: [<AGENT_IDS>] })` (`agents` is required and names the CLI to open; `cwd` is optional and makes the window match your current working directory). **Signing in must be done by a person**; the broker does not do it for you. On first use the CLI may first ask which directory to trust (its own safety confirmation) and then which site to sign in to. The broker neither chooses a site nor trusts a directory for the user; on a freshly installed machine even the trusted directory has not been decided yet, and those questions can only be answered by a person in the terminal window. **The broker never touches any credential, it does not read `settings.json`, and neither holds nor refreshes tokens. Sign-in state stays in the CLI's own process and on disk the whole time.**

Note: `worker_login`'s `cwd` only decides where the window opens; **it does not create trust**. Whether the Agent CLI asks "do you trust this directory" depends on its own `settings.json` `trustedDirectories`.

## New-user promotion

dsh-acp-broker supports the CodeBuddy and QoderCN Agent CLIs. Both platforms currently offer a **new-user** sign-up promotion with free credits; click the invite links below to join and share the credit benefit:

|Platform|Invite link|
|:---:|:---:|
|CodeBuddy / WorkBuddy|[https://www.codebuddy.cn/events/invite?inviteCode=r88n4bhrywf](https://www.codebuddy.cn/events/invite?inviteCode=r88n4bhrywf)|
|QoderCN|[https://qoder.cn/activities?referral_code=90QNNftsu96WRZLPKfpcKpC5GqIBAoJj](https://qoder.cn/activities?referral_code=90QNNftsu96WRZLPKfpcKpC5GqIBAoJj)|

CodeBuddy and WorkBuddy share one account system. **The duration and content of the new-user promotion are set by the vendor; this project promises no specific terms.**

## Architecture

![dsh-acp-broker architecture](./assets/images/DSH-ACP-BROKER_EN.webp)

The core chain is two **stdio** communication legs; by default the broker listens on no port:

- **DSH ↔ dsh-acp-broker**: MCP — dispatching, status checks and approvals all go this way, and results come back along the same path.
- **dsh-acp-broker ↔ Agent CLI**: ACP — task packages go down, reports and `session/request_permission` come back.

TDAI and AnySearch are two optional external capabilities, both off by default and both over HTTP; they do not use the stdio legs above:

- **TDAI (optional)**: when dispatching, the broker reads the L3 operating doctrine and L2 scenario paths directly and writes them into the task package; it writes the read-only addresses and common request headers for L0/L1 memory retrieval, Skill, Wiki and Code Graph into the task package, and the worker curls them to verify things itself. The switch and connection parameters are on the settings page; see [TencentDB Agent Memory (TDAI)](#tencentdb-agent-memory-tdai) below.
- **AnySearch (optional)**: when dispatching, the broker listens on a random port on `127.0.0.1` and issues a separate credential for each turn; the broker holds the real API key and forwards to the configured HTTPS upstream, so the real key never enters the task package, and the credential is revoked at turn end. If the local entry fails to start, the task package states that AnySearch is temporarily unavailable and records it under open questions; the task keeps running. See [AnySearch](#anysearch) below.

## Runtime

The broker keeps no long-running instance. When `worker_start` reaches execution it launches an Agent CLI process itself, and the process exits when the task ends. So in daily use there is no "open the Agent CLI first" step and no window to close: the Agent CLI runs with `windowsHide` and never creates a console.

**Exit**: when DSH closes, the broker receives the MCP pipe-close signal and shuts down every Agent CLI process still alive.

## Data directory

Runtime data (tasks, logs, `broker.config.json`) **is not inside the package directory**; it lives in the platform-conventional user data directory. Builds, clean rebuilds, deleting and reinstalling the package, and upgrading versions never touch this data.

| Platform | Default path |
|---|---|
| Windows | `%LOCALAPPDATA%\dsh-acp-broker` (`%USERPROFILE%\AppData\Local\dsh-acp-broker` when `LOCALAPPDATA` is missing) |
| macOS | `~/Library/Application Support/dsh-acp-broker` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/dsh-acp-broker` |

The directory contains `state/` (`tasks/` and `logs/`) and `broker.config.json`.

- **Backup**: copy the whole data directory (stopping the broker is optional; stop it first if you want consistency). Restore by copying it back to the same path.
- **Uninstall**: `dsh plugin remove` deletes only the package and leaves the data directory; to wipe it, delete the directory by hand.

`state/tasks/` has a three-level layout, one directory per task:

```text
state/tasks/<ag_session_id>/produced/<task_id>/    not acknowledged: output waits for worker_end
state/tasks/<ag_session_id>/consumed/<task_id>/    acknowledged: moved here after worker_end
```

## Settings page

| Setting | Effect | Values |
|---|---|---|
| Concurrent tasks | How many tasks run at once | 1–8, default 3 |
| Approval timeout | Seconds a high-risk command waits for approval | 30–1800, default 180 |
| Agent CLI | Which Agent CLIs may take tasks, and whether pass-through bypass is on for each | `{ "enabled": ["codebuddy"], "bypass": { "codebuddy": true } }`; a missing bypass means `true` |
| TDAI · Skill/Memory URL | TDAI skill and memory service URL | `http://127.0.0.1:8420/v3` |
| TDAI · Knowledge URL | TDAI knowledge-base service URL (optional) | `http://127.0.0.1:8424/v3` |
| TDAI · ApiKey | `authorization: Bearer <apiKey>`; when core has no apiKey configured the value is not checked, but the header is still required | `local` |
| TDAI · ServiceID | `x-tdai-service-id`, also core's instance id | `default` |
| TDAI · UserID / TeamID / AgentID | The three identity headers; core uses them to fetch L3 / L2 / L1 / L0 | -- |
| AnySearch · API URL | Search API address, HTTPS only | `https://api.anysearch.com` |
| AnySearch · API Key | Upstream API key, kept only in the broker | -- |
| AnySearch · Max results per search | Upper limit on results per search | 1–10, default 5 |
| AnySearch · Max calls per turn | Call limit per task per turn | 1–20, default 5 |

### Agent CLI

Which CLI a task goes to is decided by `agents`. CodeBuddy (`codebuddy`) and QoderCN (`qodercn`) are currently supported; all differences are contained in `lib/agents/`, one file per CLI. Adding a third CLI means adding an adapter module and registering it once — task scheduling does not change.

- **Only checked CLIs are dispatched to.** An unchecked CLI receives no tasks, even if it is installed and signed in.
- **With several checked, assignment follows idleness.** First compare the number of `running + waiting_approval` tasks, then `queued`; if still tied, pick at random — when both are idle, work is spread across them instead of piling onto the first.
- **A task remembers its CLI.** Both `meta.agent` and the `agent` field of `describe()` / `worker_list` say which one; a follow-up (`worker_send`) only returns to the same CLI, because the two CLIs' sessions do not interoperate.
- **No automatic failover.** If a CLI is not installed or not signed in, the task fails with `runtime_missing` / `auth` and points the way; it never quietly retries on an unchecked CLI.
- **Sign-in**: `worker_login({ agents: [<AGENT_IDS>] })`; `agents` is required.

The pass-through switch is on by default: when on, the broker passes `--permission-mode <that CLI's spelling>` when launching the CLI (overriding its own `settings.json`); when off it passes nothing and the CLI's own `settings.json` applies in full. When the CLI is unchecked the switch is disabled and greyed out. The broker records the value in `meta.bypassPermissions` at acceptance time and writes an `agent=… bypass=…` line to the log; it reads it again when actually starting the process, so settings saved while a task is queued take effect at process start.

### TencentDB Agent Memory (TDAI)

What TDAI hands the worker is **entry points**, not conclusions: the operating doctrine, scenario index, memory retrieval and skills, and knowledge-base tools are all written as read-only endpoints the worker can curl directly, so it verifies things itself instead of relying on a parent's retelling.

Three deliberate choices:

- **Off by default.** No section in the config file means off; every task package's context grows once injection is on.
- **If on, it must be complete.** A half-configured state equals "nothing injected" while the UI looks on, so saving is rejected outright rather than silently doing nothing.
- **Knowledge URL may be empty.** The "## Knowledge base" section is rendered only when it is filled in.

With TDAI off, the worker has no contextual memory, and task packages can only be self-contained through `context` — that is the only cost of turning it off. The switch and addresses are hot-read: after saving, **the next task** builds its package from the new values; no DSH restart needed. The profile (L3 + L2) has a separate 5-minute cache, but the cache key includes address and identity, so changing an address invalidates it immediately.

### AnySearch

AnySearch is an optional, off-by-default tool capability. When enabled, the broker issues a separate loopback credential for each turn and writes curl entry points for four endpoints (general/vertical `search`, `domains`, `sub-domains`, and `extract`) into the task package. The credential is revoked when the turn ends; a follow-up (`worker_send`) gets a fresh credential and a note to use only the newest one, and the old one stops working.

- **HTTPS-only API address**; saving settings performs no network probe.
- **The key never reaches the worker**: the task package, `meta.json`, `events.jsonl`, logs and worker environment contain no real key — only this round's loopback address and credential.
- **Quota and failures**: default 5 calls per task per turn and at most 5 results per search; local quota is reserved before forwarding and invalid local requests are not counted; upstream failures are not retried automatically and upstream error messages are not passed back to the worker.
- **Entry failure**: if the loopback entry fails to start while AnySearch is enabled, the task package explicitly says AnySearch is temporarily unavailable and tells the worker to record it under open questions; the task still runs.

## Permissions

Routine calls are executed by the CLI under its own rules and do not go through the broker; high-risk commands are the exception — even with everything allowed, the CLI sends a `session/request_permission` over ACP. The broker answers only these command-level questions and takes no part in mode-level waits.

### High-risk commands

Pass-through bypass removes routine confirmations, not high-risk commands. For HIGH / CRITICAL calls such as `rm -rf`, the CLI still asks — it sends ACP's `session/request_permission` and stops there waiting for a reply (the CLI has no timeout of its own). The broker catches the request, suspends the task, and waits for you:

- the task enters `waiting_approval` (process and session both alive), and `worker_status` returns `pending_approval`: `tool`, `command` (the literal command), `options` (the choices the CLI offered), `expires_in_sec` (seconds left);
- answer with `worker_approve`: `allow` permits this one time, `allow_always` remembers it for this task (later requests in the same task are allowed automatically, each recorded as a single `permission_auto` event and no longer suspended), `reject` denies just this command. Whether the turn ends because of it is up to the CLI: CodeBuddy ends it, reporting `failed` + `error_kind: permission_denied`; QoderCN treats it as a tool-level error and keeps running, finishing the task normally. In both cases the denied commands are recorded in `report.denied_items`;
- the wait is capped by the approval timeout (`approval.timeoutSec`, overridable with the `CB_APPROVAL_TIMEOUT_MS` environment variable; default 180 seconds, i.e. 3 minutes): with no answer it auto-`reject`s, recording the event as `permission_decided` / `reason: timeout`. This cap is not optional — with nobody watching, without it a request would hold a slot and a ~400 MB process forever;
- `worker_stop` first replies `reject` to unblock the CLI, then closes the process and clears the timer;
- while approval is pending, `worker_send` is refused (approve or stop first); `worker_status` returns immediately, and `worker_result` returns at once when it meets a pending approval, without holding the wait window.

Each session task has at most one pending request: if another arrives before the previous is answered, the new one is answered with `reject` (`reason: already_pending`) rather than queued.

## Tool surface

Only 9 tools are exposed:

| Tool | Purpose | Blocking behavior |
|---|---|---|
| `worker_start` | Create a task, create a session, deliver the first task package | Returns `task_id` immediately; also carries `queue_position` when queued |
| `worker_result` | Wait for results: returns when any given task finishes or any enters pending approval | Blocks up to 30 minutes by default; once that elapses it returns an empty `tasks` with `waited_ms` and a `pending` count of tasks still unfinished |
| `worker_status` | Check state, progress and report; returns `pending_approval` when a command is suspended | Returns immediately, non-blocking; use `worker_result` for polling |
| `worker_end` | Acknowledge a task: only terminal tasks can be acknowledged; moves the directory from `produced` to `consumed` | Returns immediately; refuses non-terminal tasks |
| `worker_send` | Append input to the same task, keeping the session continuous; only accepts `idle` / `completed` tasks; automatically moves an acknowledged (`consumed`) task back to `produced` | Usually returns `state: running` at once; with no free slot it waits up to 5 minutes |
| `worker_approve` | Approve/reject a suspended high-risk command: `allow` / `allow_always` / `reject` | Returns immediately |
| `worker_stop` | Cancel tasks (1–20 ids; first settle pending approvals with reject, then send `session/cancel` and close the process) | Returns immediately; gives `stopped` / `skipped` / `errors` per id |
| `worker_list` | In-process tasks + on-disk history, grouped by session; `stage` filter, `limit` truncation (default 20) | Returns `total` / `returned` / `sessions` immediately |
| `worker_login` | Open the sign-in window for the given Agent CLI (`agents` required); returns `opened` / `errors` showing which windows opened; an optional `cwd` makes the window share the task's working directory | Returns immediately |

`worker_start`'s required fields are `ag_session_id` / `title` / `ask` / `objective`; optional are `context` / `acceptance` / `cwd` / `report_format` (`structured` is the default; `plain` injects no three-part template). `ask` is **the user's own words, pasted verbatim** — the worker cannot see the parent session, and this is its only channel to the user's intent. `ag_session_id` is generated by the caller in the form `ag-session-<UUID>`: create one on the first dispatch and reuse it for every call in that conversation. It does not come from DSH's session id; the plugin cannot obtain the host session id. A different id means a different session: earlier tasks are still on disk, but cannot be found by session.

`worker_end` means "I have accepted this round's result"; it only affects the directory location (`produced` → `consumed`) and does not change the task state in `meta.json`. To continue the session later, `worker_send` moves the directory back to `produced`. Acknowledging is not deleting — deletion still happens only through the settings page's cleanup.

`queue_position` is **the number of tasks still queued ahead plus one**, not counting tasks already running or waiting for approval: `1` means you are next; it is also `1` when the queue is empty (a new task may get a slot immediately). It appears only in `worker_start`'s response.

### Why poll with `worker_result`, not `worker_status`

`worker_status` is now an immediate snapshot query; **`worker_result` itself is blocking (30 minutes by default), so one call is one meaningful wait;** `random_id` is a required six-character random code in the schema — the broker does not read its value; it exists only to make each call's arguments different, so DeepSeek Harness's repeat-tool-reminder plugin does not interrupt.

## States and reports

Task states:

| State | Meaning | Process | Session |
|---|---|---|---|
| `queued` | Accepted, waiting for a slot | none | none |
| `running` | A prompt turn is currently running | alive | valid |
| `waiting_approval` | A high-risk command is suspended, waiting for a person (`pending_approval`) | alive | valid |
| `idle` | The turn ended, waiting for more input | none (closed when the turn ends) | kept (rejoined via `session/load`) |
| `completed` | A success report was received | none (closed when the turn ends) | kept (`worker_send` available) |
| `failed` | Process error, handshake failure, timeout | cleaned up | invalid |
| `cancelled` | Stopped deliberately | cleaned up | invalid |
| `interrupted` | Found non-terminal on read, with no live owner | none | invalid |

`unknown` appears only on historical records that have neither `persisted_state` nor `report.json`.

`idle` is the core difference between this design and a one-shot child process: **the task is not over; this turn has simply finished speaking.** The process has already closed at the end of the turn, but the session id to reconnect next turn (`meta.acp_session_id`) is stored in `meta.json`; the next `worker_send` starts a new process and reconnects to the same session with `session/load`, with no need to restate the background.

`end_turn` is a prerequisite for success, but `end_turn` does not guarantee it — the final state is in the report itself:

```text
report.stop_reason       refusal / max_tokens / max_turn_requests / cancelled / unknown / exception
report.error_kind        quota / auth / permission_denied / bad_cwd / runtime_missing / other
report.next_action       machine-readable next step: install / retry_with_existing_cwd / worker_login
report.next_action_hint  natural-language guidance for the agent: which tool to call, with which ids, in what order
report.denied_items      commands denied this turn: [{ tool, command, reason: rejected | timeout }]; absent if none
```

Judge **only by the structured fields; do not parse `summary`**. `summary` is human-readable prose; `error_kind` is the machine criterion.

- `error_kind` and `denied_items` are two different things: the former records **why it failed**, the latter **what happened**. On QoderCN, for example, a denial lets the turn continue, so `error_kind` is empty while `denied_items` has values — the only signal of "denied but finished".

- Neither `auth` nor `quota` is retried: for a missing sign-in call `worker_login` or run `/login` yourself in a terminal; a quota problem recovers once the quota resets.

- `worker_start` does not throw when no checked CLI is usable; it creates a `failed` task and returns it (with a `task_id` and directory), with `error_kind: runtime_missing` in its `report`. Only parameter validation failures (invalid `ag_session_id`, the cap on unfinished tasks reached, etc.) throw, and no task is created.

## Known behavior

- **Concurrency is slot-based.** By default 3 tasks run at once (`CB_BROKER_MAX_SLOTS`); the rest queue. The total number of unfinished tasks (queued + running + waiting for approval) is capped at `maxSlots × 10` (i.e. 10–80); beyond that a new `worker_start` is rejected outright.
- **No windows.** The CLI runs with `--acp` over pipes, `windowsHide`, and creates no console; the process exits when the task ends.
- **Multiple DSH windows can share one `state/` directory.** Each broker process generates an instance id at startup and records `instance / pid / host / since` in `meta.json`'s `owner`. A task owned by another instance cannot be `worker_stop`ped or `worker_send` from this one; the call returns an explicit error.
- **Tool calls have an internal timeout.** Except `worker_result` (30 minutes by default) and `worker_send` (5 minutes), a tool that has not answered in 30 seconds returns `timed_out`, with a note to confirm via `worker_status`.
- **Disk is the single source of truth for task state.** After `worker_end` acknowledges or `worker_stop` cancels, the task is removed from broker memory; later `worker_status` / `worker_list` / `worker_send` work from the on-disk record.

## License

MIT © 2026 dsh-acp-broker contributors
