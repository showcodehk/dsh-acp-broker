// The bundle's Client half: one settings page for broker.config.json.
//
// The page owns four configuration groups — run limits, Agent CLIs, TDAI,
// AnySearch — and below them a read-only view of state/ with a two-step cleanup
// (preview, then execute). TDAI and AnySearch are written in full from here:
// their addresses, credentials and switches all live behind these inputs,
// because a per-task choice was removed (one broker has one memory / one search
// entrance). The page never reads the file itself, so a broken config cannot be
// papered over from this side.
//
// Styling stays on the theme's alias tokens with currentColor fallbacks: a
// plugin must follow the host palette, not bring one. No literal colour appears
// below — every value is a theme token lookup, so the dark theme is the host's job.

window.__ModuleLoader__.load({
  id: "dsh-acp-broker",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const API = "/dsh-acp-broker/config";
    const AGENTS_API = "/dsh-acp-broker/agents";
    const STORAGE_API = "/dsh-acp-broker/storage";
    const CLEANUP_API = "/dsh-acp-broker/cleanup";
    const MAX_SLOTS = { min: 1, max: 8, fallback: 3 };
    const APPROVAL_TIMEOUT = { min: 30, max: 1800, fallback: 180 };
    // Mirrors DEFAULT_AGENTS in lib/config-schema.mjs. Only used until the GET
    // answers, so a drifted copy cannot outlive the first load.
    const DEFAULT_AGENT_IDS = ["codebuddy"];
    // Mirrors TDAI_DEFAULTS / TDAI_REQUIRED in lib/config-schema.mjs. The copy
    // exists because this half is a browser script and cannot import the module;
    // the server re-checks every rule on save, so a drift can only make the page
    // stricter or more permissive in its own hints, never write a bad value.
    const TDAI_DEFAULTS = {
      enabled: false,
      knowledgeUrl: "http://127.0.0.1:8424/v3",
      memoryUrl: "http://127.0.0.1:8420/v3",
      apiKey: "local",
      serviceId: "default",
      userId: "",
      teamId: "",
      agentId: "",
    };
    const TDAI_REQUIRED = [
      { key: "memoryUrl", label: "Skill/Memory URL" },
      { key: "apiKey", label: "ApiKey" },
      { key: "serviceId", label: "ServiceID" },
      { key: "userId", label: "UserID" },
      { key: "teamId", label: "TeamID" },
      { key: "agentId", label: "AgentID" },
    ];
    // Mirrors ANYSEARCH_DEFAULTS / ANYSEARCH_LIMITS / ANYSEARCH_REQUIRED in
    // lib/config-schema.mjs; browser script, so kept in step by hand.
    const ANYSEARCH_DEFAULTS = {
      enabled: false,
      apiUrl: "https://api.anysearch.com",
      apiKey: "",
      maxResults: "5",
      maxSearchesPerTask: "5",
    };
    const ANYSEARCH_LIMITS = {
      maxResults: { min: 1, max: 10, fallback: 5 },
      maxSearchesPerTask: { min: 1, max: 20, fallback: 5 },
    };
    const ANYSEARCH_REQUIRED = [
      { key: "apiUrl", label: "API URL" },
      { key: "apiKey", label: "API Key" },
    ];

    const C = {
      primary: "var(--dsw-alias-label-primary, currentColor)",
      secondary: "var(--dsw-alias-label-secondary, currentColor)",
      tertiary: "var(--dsw-alias-state-idle-primary, currentColor)",
      line: "var(--dsw-alias-border-l1, currentColor)",
      control: "var(--dsw-alias-border-l2, currentColor)",
      surface: "var(--dsw-alias-bg-layer-1, transparent)",
      // Text drawn on a filled (error/brand) control: layer-1 is the surface
      // colour, i.e. the inverse of a solid fill.
      onSolid: "var(--dsw-alias-bg-layer-1, currentColor)",
      // A solid destructive button keeps the same red in both themes, so its
      // label is white in both; the layer token would turn dark-on-red here.
      onError: "#fff",
      error: "var(--dsw-alias-state-error-primary, currentColor)",
      success: "var(--dsw-alias-state-success-primary, currentColor)",
      brand: "var(--dsw-alias-brand-primary, currentColor)",
    };

    const styles = {
      section: {
        display: "flex",
        flexDirection: "column",
        color: C.primary,
        minWidth: 0,
      },
      // Blocks are separated by a 1px rule with 22px of air on each side: the
      // bottom padding of one block plus the top padding of the next.
      block: {
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "22px 0",
        borderTop: `1px solid ${C.line}`,
        minWidth: 0,
      },
      blockFirst: {
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "0 0 22px",
        minWidth: 0,
      },
      title: {
        margin: 0,
        fontSize: "15px",
        fontWeight: 600,
        lineHeight: "22px",
        color: C.primary,
      },
      hint: {
        margin: 0,
        fontSize: "13px",
        lineHeight: "20px",
        color: C.secondary,
      },
      invalid: {
        margin: 0,
        fontSize: "13px",
        lineHeight: "20px",
        color: C.error,
      },
      grid: {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        columnGap: "24px",
        rowGap: "12px",
      },
      col: {
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        minWidth: 0,
      },
      inputRow: {
        display: "flex",
        alignItems: "center",
        gap: "10px",
      },
      range: {
        fontSize: "12px",
        lineHeight: "18px",
        color: C.tertiary,
        whiteSpace: "nowrap",
      },
      input: {
        boxSizing: "border-box",
        width: "120px",
        height: "30px",
        padding: "0 10px",
        font: "inherit",
        fontSize: "13px",
        color: C.primary,
        background: C.surface,
        border: `1px solid ${C.line}`,
        borderRadius: "6px",
      },
      // A URL or an id needs the whole column, unlike the two numeric fields.
      textInput: {
        boxSizing: "border-box",
        width: "100%",
        height: "30px",
        padding: "0 10px",
        font: "inherit",
        fontSize: "13px",
        color: C.primary,
        background: C.surface,
        border: `1px solid ${C.line}`,
        borderRadius: "6px",
      },
      fieldLabel: {
        fontSize: "13px",
        lineHeight: "20px",
        color: C.primary,
      },
      // An icon button that sits *inside* the input, right-aligned. The wrapper
      // is the positioning context, so the input keeps its full width and the
      // layout cannot shift when the icon is added or the value changes length.
      inputWrap: {
        position: "relative",
        display: "flex",
        alignItems: "center",
        minWidth: 0,
      },
      inputAction: {
        position: "absolute",
        right: "3px",
        top: "50%",
        transform: "translateY(-50%)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        boxSizing: "border-box",
        width: "24px",
        height: "24px",
        padding: 0,
        margin: 0,
        border: "none",
        borderRadius: "4px",
        background: "transparent",
        // Secondary rather than tertiary: without a hover style the icon has to
        // read as an affordance on first sight, not as decoration.
        color: C.secondary,
        cursor: "pointer",
        // The icon never eats a click meant for the field around it, and it must
        // stay clickable itself — so no pointerEvents tricks here.
        lineHeight: 0,
      },
      headRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
      },
      smallButton: {
        boxSizing: "border-box",
        height: "30px",
        padding: "0 14px",
        font: "inherit",
        fontSize: "13px",
        color: C.primary,
        background: C.surface,
        border: `1px solid ${C.control}`,
        borderRadius: "6px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      wideButton: {
        boxSizing: "border-box",
        width: "100%",
        height: "32px",
        padding: "0 14px",
        font: "inherit",
        fontSize: "13px",
        color: C.primary,
        background: C.surface,
        border: `1px solid ${C.control}`,
        borderRadius: "6px",
        cursor: "pointer",
      },
      actionButton: {
        boxSizing: "border-box",
        height: "32px",
        padding: "0 16px",
        font: "inherit",
        fontSize: "13px",
        color: C.primary,
        background: C.surface,
        border: `1px solid ${C.control}`,
        borderRadius: "6px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      dangerButton: {
        boxSizing: "border-box",
        height: "32px",
        padding: "0 16px",
        font: "inherit",
        fontSize: "13px",
        color: C.onError,
        background: C.error,
        border: `1px solid ${C.error}`,
        borderRadius: "6px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      disabled: {
        opacity: 0.5,
        cursor: "not-allowed",
      },
      agentList: {
        display: "flex",
        flexDirection: "column",
        gap: "20px",
        marginTop: "4px",
      },
      agentRow: {
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "flex-start",
        gap: "24px",
        minWidth: 0,
      },
      agentLeft: {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        // Fixed width so the switch sits at the same x on every row, right after
        // the name column, instead of being pushed to the far edge.
        flex: "0 0 224px",
        minWidth: 0,
      },
      agentHead: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        cursor: "pointer",
        minWidth: 0,
      },
      checkbox: {
        flex: "0 0 auto",
        width: "16px",
        height: "16px",
        margin: 0,
        accentColor: C.brand,
        cursor: "pointer",
      },
      agentName: {
        fontSize: "13px",
        lineHeight: "20px",
        color: C.primary,
      },
      // 16px box + 8px gap: the status starts under the name, not the tick.
      statusLine: {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        marginLeft: "24px",
        fontSize: "12px",
        lineHeight: "18px",
      },
      dot: {
        color: C.tertiary,
      },
      statusOk: {
        color: C.success,
      },
      statusBad: {
        color: C.error,
      },
      statusUnknown: {
        color: C.tertiary,
      },
      switchWrap: {
        display: "flex",
        alignItems: "center",
        gap: "10px",
        flex: "0 0 auto",
        paddingTop: "1px",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      switchWrapOff: {
        opacity: 0.45,
        cursor: "not-allowed",
      },
      // The input *is* the pill (appearance:none), so it keeps native focus and
      // hit area; the knob is a sibling drawn on top and never takes a click.
      switch: {
        position: "relative",
        display: "inline-flex",
        flex: "0 0 auto",
        width: "32px",
        height: "18px",
      },
      switchInput: {
        appearance: "none",
        WebkitAppearance: "none",
        boxSizing: "border-box",
        display: "block",
        width: "32px",
        height: "18px",
        margin: 0,
        borderRadius: "9px",
        border: `1px solid ${C.control}`,
        background: C.control,
      },
      knob: {
        position: "absolute",
        top: "2px",
        left: "2px",
        width: "14px",
        height: "14px",
        borderRadius: "50%",
        background: C.onSolid,
        pointerEvents: "none",
        transition: "left 140ms ease",
      },
      switchText: {
        fontSize: "13px",
        lineHeight: "20px",
        color: C.primary,
      },
      notes: {
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      },
      metaBlock: {
        display: "flex",
        flexDirection: "column",
      },
      metaLine: {
        margin: 0,
        fontSize: "12px",
        lineHeight: "18px",
        color: C.secondary,
        overflowWrap: "anywhere",
      },
      saved: {
        margin: 0,
        fontSize: "13px",
        lineHeight: "20px",
        color: C.success,
      },
      saveError: {
        margin: 0,
        fontSize: "13px",
        lineHeight: "20px",
        color: C.error,
        overflowWrap: "anywhere",
      },
      buttonRow: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "12px",
      },
      panel: {
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        padding: "16px 18px",
        background: C.surface,
        border: `1px solid ${C.line}`,
        borderRadius: "8px",
        minWidth: 0,
      },
      rule: {
        height: 0,
        borderTop: `1px solid ${C.line}`,
      },
      cleanRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
      },
      cleanName: {
        fontSize: "13px",
        lineHeight: "20px",
        color: C.primary,
      },
      cleanCount: {
        fontSize: "12px",
        lineHeight: "18px",
        color: C.tertiary,
        whiteSpace: "nowrap",
      },
      panelFoot: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        flexWrap: "wrap",
      },
      panelActions: {
        display: "flex",
        alignItems: "center",
        gap: "10px",
      },
      freed: {
        fontSize: "13px",
        lineHeight: "20px",
        color: C.primary,
      },
    };

    async function requestJson(url, method, body) {
      const init = { method, cache: "no-store", headers: { accept: "application/json" } };
      if (body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const response = await fetch(url, init);
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      if (!response.ok) {
        const message =
          payload && typeof payload.error === "string"
            ? payload.error
            : `请求失败（HTTP ${response.status}）`;
        throw new Error(message);
      }
      if (!payload || typeof payload !== "object") {
        throw new Error("响应不是有效的 JSON");
      }
      return payload;
    }

    function requestConfig(method, body, query = "") {
      return requestJson(`${API}${query}`, method, body);
    }

    /**
     * One CLI's status as the parts of a single line: install, then login.
     *
     * `null` is not a failure to hide: the backend says "cannot be decided"
     * when a probe threw or overran, and painting that red would send the user
     * looking for a CLI that may well be installed and signed in. Before the
     * first probe has answered, `pending` replaces the line with one grey
     * "检测中…" — the page is usable while that runs. An uninstalled CLI is the
     * one case that stands alone: there is no login state to report.
     */
    function agentStatus(entry, pending) {
      if (pending) return [{ tone: "unknown", text: "检测中…" }];
      const install =
        entry.installed === true
          ? { tone: "ok", text: entry.version ? `已安装 v${entry.version}` : "已安装" }
          : entry.installed === false
            ? { tone: "bad", text: "未安装" }
            : { tone: "unknown", text: "安装状态未知" };
      if (entry.installed === false) return [install];
      const login =
        entry.loggedIn === true
          ? { tone: "ok", text: "已登录" }
          : entry.loggedIn === false
            ? { tone: "bad", text: "未登录" }
            : { tone: "unknown", text: "登录状态未知" };
      return [install, login];
    }

    function statusStyle(tone) {
      return tone === "ok" ? styles.statusOk : tone === "bad" ? styles.statusBad : styles.statusUnknown;
    }

    function formatBytes(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n <= 0) return "0 B";
      const units = ["B", "KB", "MB", "GB"];
      let value = n;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      return `${unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
    }

    // The settings nav row has no `icon` option on its section descriptor: the
    // slot `settings.section.icon` is a component seat, addressed by the section
    // id and rendered with `{ size, active }`. So the relay mark is inlined here
    // — assets/icons/icon.svg's geometry, redrawn in currentColor so the nav cell's own
    // colour (default or active) carries the theme, with no asset route, no
    // second HTTP request, and no dark-mode media query of its own.
    function BrokerIcon({ size }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 36 36",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
        },
        h(
          "g",
          { stroke: "currentColor", strokeWidth: "2.9", strokeLinecap: "round" },
          h("rect", { x: 2, y: 12, width: 8, height: 12, rx: 2 }),
          h("path", { d: "M10 18h3.5" }),
          h("circle", { cx: 18, cy: 18, r: 4.5 }),
          h("path", { d: "M22.5 18H26" }),
          h("rect", { x: 26, y: 12, width: 8, height: 12, rx: 2 }),
        ),
      );
    }

    // Eye / eye-off for the apiKey field. Drawn inline for the same reason as the
    // nav mark: no asset route, and currentColor follows the theme. `off` means
    // the value is currently visible, so the icon is the struck-through one —
    // the glyph describes the state, while the label describes the action.
    function EyeIcon({ off }) {
      const box = {
        width: 16,
        height: 16,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.8,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        focusable: "false",
      };
      return off
        ? h(
            "svg",
            box,
            h("path", { d: "M3 3l18 18" }),
            h("path", { d: "M10.7 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17.5 17.5 0 0 1-2.4 3.3" }),
            h("path", { d: "M6.2 6.3A17.7 17.7 0 0 0 2 12s3.5 7 10 7a10.4 10.4 0 0 0 4.1-.8" }),
            h("path", { d: "M9.9 9.9a3 3 0 0 0 4.2 4.2" }),
          )
        : h(
            "svg",
            box,
            h("path", { d: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" }),
            h("circle", { cx: 12, cy: 12, r: 3 }),
          );
    }

    function ConfigSection() {
      const [view, setView] = React.useState(null);
      const [phase, setPhase] = React.useState("loading");
      const [loadError, setLoadError] = React.useState("");
      const [slotsText, setSlotsText] = React.useState(String(MAX_SLOTS.fallback));
      const [selected, setSelected] = React.useState(DEFAULT_AGENT_IDS);
      // Per CLI: does the broker pass its own bypass flag? Missing means true.
      const [bypass, setBypass] = React.useState({});
      const [timeoutText, setTimeoutText] = React.useState(String(APPROVAL_TIMEOUT.fallback));
      const [tdai, setTdai] = React.useState({ ...TDAI_DEFAULTS });
      const [anysearch, setAnysearch] = React.useState({ ...ANYSEARCH_DEFAULTS });
      // The apiKey is a local shared secret, not a user password, but it is still
      // a credential: it starts masked and can be revealed when someone needs to
      // check what is actually configured.
      const [showToken, setShowToken] = React.useState(false);
      const [showSearchToken, setShowSearchToken] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [detecting, setDetecting] = React.useState(false);
      const [detectError, setDetectError] = React.useState("");
      const [saveError, setSaveError] = React.useState("");
      const [saved, setSaved] = React.useState(false);
      const fieldId = React.useId();

      const adopt = React.useCallback((data) => {
        setView(data);
        setSlotsText(String(data.maxSlots));
        const stored = Array.isArray(data.agents?.selected) ? data.agents.selected : DEFAULT_AGENT_IDS;
        setSelected(stored);
        const flags = {};
        for (const entry of Array.isArray(data.agents?.known) ? data.agents.known : []) {
          flags[entry.id] = data.agents?.bypass?.[entry.id] !== false;
        }
        for (const id of stored) {
          if (!(id in flags)) flags[id] = data.agents?.bypass?.[id] !== false;
        }
        setBypass(flags);
        setTimeoutText(String(data.approvalTimeoutSec ?? APPROVAL_TIMEOUT.fallback));
        const storedTdai = data.tdai ?? {};
        const nextTdai = { ...TDAI_DEFAULTS };
        for (const key of Object.keys(TDAI_DEFAULTS)) {
          if (key === "enabled") nextTdai.enabled = storedTdai.enabled === true;
          else if (typeof storedTdai[key] === "string") nextTdai[key] = storedTdai[key];
        }
        setTdai(nextTdai);
        const storedAnysearch = data.anysearch ?? {};
        const nextAnysearch = { ...ANYSEARCH_DEFAULTS };
        nextAnysearch.enabled = storedAnysearch.enabled === true;
        for (const key of ["apiUrl", "apiKey"]) {
          if (typeof storedAnysearch[key] === "string") nextAnysearch[key] = storedAnysearch[key];
        }
        for (const [key, range] of [
          ["maxResults", ANYSEARCH_LIMITS.maxResults],
          ["maxSearchesPerTask", ANYSEARCH_LIMITS.maxSearchesPerTask],
        ]) {
          const value = Number(storedAnysearch[key]);
          nextAnysearch[key] = Number.isInteger(value) ? String(value) : String(range.fallback);
        }
        setAnysearch(nextAnysearch);
      }, []);

      // The probe runs on its own route. It only ever replaces the status
      // lines: maxSlots, the ticks and the bypass flags the user is editing
      // stay exactly as they are.
      const detectAgents = React.useCallback(async ({ refresh = false } = {}) => {
        setDetecting(true);
        setDetectError("");
        try {
          const data = await requestJson(`${AGENTS_API}${refresh ? "?refresh=1" : ""}`, "GET");
          setView((current) =>
            current
              ? {
                  ...current,
                  agents: {
                    ...current.agents,
                    known: Array.isArray(data.known) ? data.known : current.agents.known,
                    probedAt: data.probedAt ?? null,
                  },
                }
              : current,
          );
        } catch (err) {
          setDetectError(err instanceof Error ? err.message : String(err));
        } finally {
          setDetecting(false);
        }
      }, []);

      const load = React.useCallback(async () => {
        setPhase("loading");
        setLoadError("");
        try {
          adopt(await requestConfig("GET"));
          setPhase("ready");
          // Deliberately not awaited: /config answers from the cache, so the
          // form is on screen before any CLI is probed.
          detectAgents();
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setPhase("error");
        }
      }, [adopt, detectAgents]);

      React.useEffect(() => {
        load();
      }, [load]);

      const slots = Number(slotsText);
      const slotsValid =
        Number.isInteger(slots) && slots >= MAX_SLOTS.min && slots <= MAX_SLOTS.max;
      const timeout = Number(timeoutText);
      const timeoutValid =
        Number.isInteger(timeout) &&
        timeout >= APPROVAL_TIMEOUT.min &&
        timeout <= APPROVAL_TIMEOUT.max;
      // Order-insensitive: ticking the same two CLIs in a different order is the
      // same configuration, and must not light up "unsaved changes".
      const sameSelection = (a, b) => a.length === b.length && a.every((id) => b.includes(id));
      // A missing entry and an explicit true are the same setting.
      const sameBypass = (a, b) => {
        const ids = new Set([...Object.keys(a), ...Object.keys(b ?? {})]);
        for (const id of ids) {
          if ((a[id] !== false) !== (b?.[id] !== false)) return false;
        }
        return true;
      };
      const agentsValid = selected.length > 0;
      // Rule for the TDAI block, mirrored from lib/config-schema.mjs: a switch
      // that is on must have everything memory needs, or the save is refused.
      // knowledgeUrl is optional on purpose — memory and skills work without a
      // knowledge service, and then those sections simply do not render.
      const tdaiMissing = TDAI_REQUIRED.filter(({ key }) => !String(tdai[key] ?? "").trim());
      const urlOk = (value) => {
        const text = String(value ?? "").trim();
        if (!text) return true;
        try {
          const parsed = new URL(text);
          return parsed.protocol === "http:" || parsed.protocol === "https:";
        } catch {
          return false;
        }
      };
      const tdaiUrlsValid = urlOk(tdai.knowledgeUrl) && urlOk(tdai.memoryUrl);
      const tdaiValid = !tdai.enabled || (tdaiMissing.length === 0 && tdaiUrlsValid);
      const sameTdai = (a, b) => Object.keys(TDAI_DEFAULTS).every((key) => {
        const left = key === "enabled" ? a.enabled === true : String(a[key] ?? "");
        const right = key === "enabled" ? b?.enabled === true : String(b?.[key] ?? "");
        return left === right;
      });
      // AnySearch mirrors the server rules: apiUrl must be https:// (and carry no
      // credentials), counts must be integers in range, and switching it on needs
      // both required fields. Counts/URL are checked even while off, because the
      // server refuses malformed values regardless of the switch.
      const anysearchMissing = ANYSEARCH_REQUIRED.filter(
        ({ key }) => !String(anysearch[key] ?? "").trim(),
      );
      const httpsUrlOk = (value) => {
        const text = String(value ?? "").trim();
        if (!text) return true;
        try {
          const parsed = new URL(text);
          return (
            parsed.protocol === "https:" &&
            Boolean(parsed.hostname) &&
            !parsed.username &&
            !parsed.password
          );
        } catch {
          return false;
        }
      };
      const parseSearchCount = (value, range) => {
        const text = String(value ?? "").trim();
        if (!/^\d+$/.test(text)) return null;
        const number = Number(text);
        return Number.isInteger(number) && number >= range.min && number <= range.max ? number : null;
      };
      const anysearchMaxResults = parseSearchCount(anysearch.maxResults, ANYSEARCH_LIMITS.maxResults);
      const anysearchMaxSearches = parseSearchCount(
        anysearch.maxSearchesPerTask,
        ANYSEARCH_LIMITS.maxSearchesPerTask,
      );
      const anysearchNumbersValid = anysearchMaxResults !== null && anysearchMaxSearches !== null;
      const anysearchUrlValid = httpsUrlOk(anysearch.apiUrl);
      const anysearchValid =
        anysearchUrlValid &&
        anysearchNumbersValid &&
        (!anysearch.enabled || anysearchMissing.length === 0);
      const sameAnysearch = (a, b) =>
        ["enabled", "apiUrl", "apiKey", "maxResults", "maxSearchesPerTask"].every((key) => {
          const left = key === "enabled" ? a.enabled === true : String(a[key] ?? "");
          const right = key === "enabled" ? b?.enabled === true : String(b?.[key] ?? "");
          return left === right;
        });
      const dirty =
        view !== null &&
        (slots !== view.maxSlots ||
          !sameSelection(selected, view.agents.selected) ||
          !sameBypass(bypass, view.agents.bypass) ||
          timeout !== view.approvalTimeoutSec ||
          !sameTdai(tdai, view.tdai) ||
          !sameAnysearch(anysearch, view.anysearch));
      const canSave =
        phase === "ready" &&
        dirty &&
        slotsValid &&
        timeoutValid &&
        agentsValid &&
        tdaiValid &&
        anysearchValid &&
        !saving;

      const edit = (fn) => {
        setSaved(false);
        setSaveError("");
        fn();
      };

      const toggleAgent = (id) =>
        edit(() => {
          if (selected.includes(id)) {
            setSelected(selected.filter((item) => item !== id));
            return;
          }
          setSelected([...selected, id]);
          // A newly ticked CLI starts with pass-through on; an earlier explicit
          // choice is kept.
          if (!Object.hasOwn(bypass, id)) setBypass({ ...bypass, [id]: true });
        });

      const setBypassFor = (id, value) =>
        edit(() => {
          setBypass((current) => ({ ...current, [id]: value }));
        });

      const setTdaiField = (key, value) =>
        edit(() => {
          setTdai((current) => ({ ...current, [key]: value }));
        });

      const setAnysearchField = (key, value) =>
        edit(() => {
          setAnysearch((current) => ({ ...current, [key]: value }));
        });

      const save = async () => {
        if (!canSave) return;
        setSaving(true);
        setSaveError("");
        setSaved(false);
        try {
          adopt(
            await requestConfig("POST", {
              maxSlots: slots,
              agents: { enabled: selected, bypass },
              approvalTimeoutSec: timeout,
              tdai,
              anysearch: {
                enabled: anysearch.enabled,
                apiUrl: anysearch.apiUrl,
                apiKey: anysearch.apiKey,
                maxResults: anysearchMaxResults,
                maxSearchesPerTask: anysearchMaxSearches,
              },
            }),
          );
          setSaved(true);
        } catch (err) {
          setSaveError(err instanceof Error ? err.message : String(err));
        } finally {
          setSaving(false);
        }
      };

      if (phase === "loading") {
        return h(
          "section",
          { style: styles.section, "aria-label": "dsh-acp-broker" },
          h("p", { style: styles.hint }, "正在读取配置…"),
        );
      }

      if (phase === "error") {
        return h(
          "section",
          { style: styles.section, "aria-label": "dsh-acp-broker" },
          h("p", { style: styles.saveError, role: "alert" }, loadError),
          h(
            "div",
            { style: styles.buttonRow },
            h("button", { type: "button", style: styles.actionButton, onClick: load }, "重试"),
          ),
        );
      }

      const slotHint =
        "同时运行的委派任务数（每个任务占用内存约 400 MB），超出并发数的任务排队等待。";
      // The backend always answers with the registry, so the list is complete
      // even when the config ticks nothing. Statuses come from the cache: until
      // the /agents answer arrives they are null and shown as "检测中…".
      const knownAgents = Array.isArray(view.agents?.known) ? view.agents.known : [];
      const probePending = !view.agents?.probedAt;
      const sourceText =
        view.source === "file" ? view.path : `${view.path}（尚未写入，当前显示默认值）`;
      const mtimeText = view.mtime ? new Date(view.mtime).toLocaleString() : "—";

      // One row per TDAI value. Kept as a helper rather than seven copies so the
      // disabled state and the id wiring cannot drift field by field.
      const tdaiField = (key, label, { type = "text", placeholder = "", action = null } = {}) => {
        const input = h("input", {
          id: `${fieldId}-tdai-${key}`,
          type,
          value: tdai[key],
          placeholder,
          // Room for the in-field button, so a long value never runs under it.
          style: action ? { ...styles.textInput, paddingRight: "34px" } : styles.textInput,
          disabled: saving,
          autoComplete: "off",
          spellCheck: false,
          onChange: (event) => setTdaiField(key, event.target.value),
        });
        return h(
          "div",
          { key, style: styles.col },
          h("label", { style: styles.fieldLabel, htmlFor: `${fieldId}-tdai-${key}` }, label),
          action ? h("div", { style: styles.inputWrap }, input, action) : input,
        );
      };

      const anysearchField = (
        key,
        label,
        { type = "text", placeholder = "", action = null, min = undefined, max = undefined, step = undefined } = {},
      ) => {
        const input = h("input", {
          id: `${fieldId}-anysearch-${key}`,
          type,
          value: anysearch[key],
          placeholder,
          min,
          max,
          step,
          style: action ? { ...styles.textInput, paddingRight: "34px" } : styles.textInput,
          disabled: saving,
          autoComplete: "off",
          spellCheck: false,
          onChange: (event) => setAnysearchField(key, event.target.value),
        });
        return h(
          "div",
          { key, style: styles.col },
          h("label", { style: styles.fieldLabel, htmlFor: `${fieldId}-anysearch-${key}` }, label),
          action ? h("div", { style: styles.inputWrap }, input, action) : input,
        );
      };

      return h(
        "section",
        { style: styles.section, "aria-label": "dsh-acp-broker" },
        // 区块一 · 运行参数
        h(
          "div",
          { style: styles.blockFirst },
          h(
            "div",
            { style: styles.grid },
            h(
              "div",
              { style: styles.col },
              h(
                "label",
                { style: styles.title, htmlFor: `${fieldId}-slots` },
                "并发任务数",
              ),
              h(
                "div",
                { style: styles.inputRow },
                h("input", {
                  id: `${fieldId}-slots`,
                  type: "number",
                  min: MAX_SLOTS.min,
                  max: MAX_SLOTS.max,
                  step: 1,
                  value: slotsText,
                  style: styles.input,
                  disabled: saving,
                  onChange: (event) => edit(() => setSlotsText(event.target.value)),
                }),
                h("span", { style: styles.range }, `（范围 ${MAX_SLOTS.min}-${MAX_SLOTS.max} 个）`),
              ),
              h("p", { style: styles.hint }, slotHint),
              slotsValid
                ? null
                : h(
                    "p",
                    { style: styles.invalid },
                    `请输入 ${MAX_SLOTS.min}–${MAX_SLOTS.max} 之间的整数。`,
                  ),
            ),
            h(
              "div",
              { style: styles.col },
              h(
                "label",
                { style: styles.title, htmlFor: `${fieldId}-approval-timeout` },
                "审批超时",
              ),
              h(
                "div",
                { style: styles.inputRow },
                h("input", {
                  id: `${fieldId}-approval-timeout`,
                  type: "number",
                  min: APPROVAL_TIMEOUT.min,
                  max: APPROVAL_TIMEOUT.max,
                  step: 1,
                  value: timeoutText,
                  style: styles.input,
                  disabled: saving,
                  onChange: (event) => edit(() => setTimeoutText(event.target.value)),
                }),
                h(
                  "span",
                  { style: styles.range },
                  `（范围 ${APPROVAL_TIMEOUT.min}-${APPROVAL_TIMEOUT.max} 秒）`,
                ),
              ),
              h("p", { style: styles.hint }, "高危命令（如 rm -rf）需要你批准时，最多等多少秒；超时自动拒绝。"),
              timeoutValid
                ? null
                : h(
                    "p",
                    { style: styles.invalid },
                    `请输入 ${APPROVAL_TIMEOUT.min}–${APPROVAL_TIMEOUT.max} 之间的整数。`,
                  ),
            ),
          ),
        ),
        // 区块二 · Agent CLI
        h(
          "div",
          { style: styles.block, role: "group", "aria-label": "Agent CLI" },
          h(
            "div",
            { style: styles.headRow },
            h("h3", { style: styles.title }, "Agent CLI"),
            h(
              "button",
              {
                type: "button",
                style:
                  detecting || saving
                    ? { ...styles.smallButton, ...styles.disabled }
                    : styles.smallButton,
                disabled: detecting || saving,
                onClick: () => detectAgents({ refresh: true }),
              },
              detecting ? "检测中…" : "重新检测",
            ),
          ),
          h(
            "div",
            { style: styles.agentList },
            ...knownAgents.map((entry) => {
              const on = selected.includes(entry.id);
              const bypassOn = bypass[entry.id] !== false;
              const parts = agentStatus(entry, probePending);
              return h(
                "div",
                { key: entry.id, style: styles.agentRow },
                h(
                  "div",
                  { style: styles.agentLeft },
                  h(
                    "label",
                    { style: styles.agentHead },
                    h("input", {
                      type: "checkbox",
                      checked: on,
                      disabled: saving,
                      style: styles.checkbox,
                      onChange: () => toggleAgent(entry.id),
                    }),
                    h("span", { style: styles.agentName }, `${entry.label}（${entry.id}）`),
                  ),
                  h(
                    "div",
                    { style: styles.statusLine },
                    ...parts.flatMap((part, index) =>
                      index === 0
                        ? [
                            h(
                              "span",
                              { key: `${entry.id}-status-0`, style: statusStyle(part.tone) },
                              part.text,
                            ),
                          ]
                        : [
                            h("span", { key: `${entry.id}-dot-${index}`, style: styles.dot }, "·"),
                            h(
                              "span",
                              { key: `${entry.id}-status-${index}`, style: statusStyle(part.tone) },
                              part.text,
                            ),
                          ],
                    ),
                  ),
                ),
                // Disabled and greyed while the CLI is unticked: the flag only
                // means something for a CLI that may receive tasks.
                h(
                  "label",
                  {
                    style: on
                      ? styles.switchWrap
                      : { ...styles.switchWrap, ...styles.switchWrapOff },
                    title: on ? "" : "先勾选这个 CLI，才能设置是否透传 bypassPermissions",
                  },
                  h(
                    "span",
                    { style: styles.switch },
                    h("input", {
                      type: "checkbox",
                      role: "switch",
                      "aria-label": `透传 bypassPermissions（${entry.id}）`,
                      checked: bypassOn,
                      disabled: !on || saving,
                      style: {
                        ...styles.switchInput,
                        borderColor: bypassOn ? C.brand : C.control,
                        background: bypassOn ? C.brand : C.control,
                        cursor: !on || saving ? "not-allowed" : "pointer",
                      },
                      onChange: (event) => setBypassFor(entry.id, event.target.checked),
                    }),
                    h("span", {
                      "aria-hidden": "true",
                      style: { ...styles.knob, left: bypassOn ? "16px" : "2px" },
                    }),
                  ),
                  h("span", { style: styles.switchText }, "透传 bypassPermissions"),
                ),
              );
            }),
          ),
          agentsValid ? null : h("p", { style: styles.invalid }, "至少选择一个 Agent CLI"),
          h(
            "div",
            { style: styles.notes },
            h(
              "p",
              { style: styles.hint },
              "任务只会委派给勾选的 CLI；勾选多个 CLI 时，按空闲度分配。",
            ),
            h(
              "p",
              { style: styles.hint },
              "透传 bypassPermissions——开启：通过 --permission-mode 参数传给 CLI 直接生效；关闭：不传，按该 CLI 自有的 settings.json 配置生效。",
            ),
          ),
          detectError ? h("p", { style: styles.saveError, role: "alert" }, detectError) : null,
        ),
        // 区块三 · TDAI
        h(
          "div",
          { style: styles.block, role: "group", "aria-label": "TDAI" },
          h(
            "div",
            { style: styles.headRow },
            h("h3", { style: styles.title }, "TencentDB Agent Memory (TDAI)"),
            h(
              "label",
              { style: styles.switchWrap },
              h(
                "span",
                { style: styles.switch },
                h("input", {
                  type: "checkbox",
                  role: "switch",
                  "aria-label": "启用 TDAI 注入",
                  checked: tdai.enabled,
                  disabled: saving,
                  style: {
                    ...styles.switchInput,
                    borderColor: tdai.enabled ? C.brand : C.control,
                    background: tdai.enabled ? C.brand : C.control,
                    cursor: saving ? "not-allowed" : "pointer",
                  },
                  onChange: (event) => setTdaiField("enabled", event.target.checked),
                }),
                h("span", {
                  "aria-hidden": "true",
                  style: { ...styles.knob, left: tdai.enabled ? "16px" : "2px" },
                }),
              ),
              h("span", { style: styles.switchText }, tdai.enabled ? "已开启" : "已关闭"),
            ),
          ),
          h(
            "p",
            { style: styles.hint },
            "开启后，每个委派任务包会多出「# 可用资料」段：L3 工作准则、L2 场景索引、L1/L0 记忆检索、Skill 和知识库入口；Knowledge URL 为空时，不注入知识库入口。关闭则完全不注入 TDAI 内容。",
          ),
          h(
            "div",
            { style: styles.grid },
            tdaiField("memoryUrl", "Skill/Memory URL"),
            tdaiField("knowledgeUrl", "Knowledge URL（可选）"),
            tdaiField("apiKey", "ApiKey", {
              // Masked by default: it is a shared secret rather than a personal
              // password, but a credential someone might paste should not sit in
              // plain sight while the page is open.
              type: showToken ? "text" : "password",
              action: h(
                "button",
                {
                  type: "button",
                  style: saving
                    ? { ...styles.inputAction, opacity: 0.5, cursor: "not-allowed" }
                    : styles.inputAction,
                  "aria-label": showToken ? "隐藏" : "显示",
                  "aria-pressed": showToken,
                  title: showToken ? "隐藏" : "显示",
                  disabled: saving,
                  // Keep the caret and focus in the field: without this the click
                  // moves focus to the button and the value looks abandoned.
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => edit(() => setShowToken((current) => !current)),
                },
                h(EyeIcon, { off: showToken }),
              ),
            }),
            tdaiField("serviceId", "ServiceID"),
            tdaiField("userId", "UserID"),
            tdaiField("teamId", "TeamID"),
            tdaiField("agentId", "AgentID"),
          ),
          tdai.enabled && tdaiMissing.length
            ? h(
                "p",
                { style: styles.invalid },
                `开启前还需填写：${tdaiMissing.map((item) => item.label).join("、")}`,
              )
            : null,
          tdaiUrlsValid
            ? null
            : h("p", { style: styles.invalid }, "地址必须以 http:// 或 https:// 开头。"),
        ),
        // 区块四 · AnySearch
        h(
          "div",
          { style: styles.block, role: "group", "aria-label": "AnySearch" },
          h(
            "div",
            { style: styles.headRow },
            h("h3", { style: styles.title }, "AnySearch"),
            h(
              "label",
              { style: styles.switchWrap },
              h(
                "span",
                { style: styles.switch },
                h("input", {
                  type: "checkbox",
                  role: "switch",
                  "aria-label": "启用 AnySearch",
                  checked: anysearch.enabled,
                  disabled: saving,
                  style: {
                    ...styles.switchInput,
                    borderColor: anysearch.enabled ? C.brand : C.control,
                    background: anysearch.enabled ? C.brand : C.control,
                    cursor: saving ? "not-allowed" : "pointer",
                  },
                  onChange: (event) => setAnysearchField("enabled", event.target.checked),
                }),
                h("span", {
                  "aria-hidden": "true",
                  style: { ...styles.knob, left: anysearch.enabled ? "16px" : "2px" },
                }),
              ),
              h("span", { style: styles.switchText }, anysearch.enabled ? "已开启" : "已关闭"),
            ),
          ),
          h(
            "p",
            { style: styles.hint },
            "开启后，委派任务时会打开本机 127.0.0.1 回环入口，并在任务包注入「# 可选工具」段；broker 持有真实 API Key，Agent CLI 只拿到每轮独立、轮次结束即撤销的本机凭证。",
          ),
          h(
            "div",
            { style: styles.grid },
            anysearchField("apiUrl", "API URL", {
              placeholder: "https://api.anysearch.com",
            }),
            anysearchField("apiKey", "API Key", {
              type: showSearchToken ? "text" : "password",
              action: h(
                "button",
                {
                  type: "button",
                  style: saving
                    ? { ...styles.inputAction, opacity: 0.5, cursor: "not-allowed" }
                    : styles.inputAction,
                  "aria-label": showSearchToken ? "隐藏" : "显示",
                  "aria-pressed": showSearchToken,
                  title: showSearchToken ? "隐藏" : "显示",
                  disabled: saving,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => edit(() => setShowSearchToken((current) => !current)),
                },
                h(EyeIcon, { off: showSearchToken }),
              ),
            }),
            anysearchField("maxResults", "单次搜索结果条数", {
              type: "number",
              min: ANYSEARCH_LIMITS.maxResults.min,
              max: ANYSEARCH_LIMITS.maxResults.max,
              step: 1,
              placeholder: String(ANYSEARCH_LIMITS.maxResults.fallback),
            }),
            anysearchField("maxSearchesPerTask", "每轮最多调用次数", {
              type: "number",
              min: ANYSEARCH_LIMITS.maxSearchesPerTask.min,
              max: ANYSEARCH_LIMITS.maxSearchesPerTask.max,
              step: 1,
              placeholder: String(ANYSEARCH_LIMITS.maxSearchesPerTask.fallback),
            }),
          ),
          anysearch.enabled && anysearchMissing.length
            ? h(
                "p",
                { style: styles.invalid },
                `开启前还需填写：${anysearchMissing.map((item) => item.label).join("、")}`,
              )
            : null,
          anysearchUrlValid
            ? null
            : h("p", { style: styles.invalid }, "API 地址仅允许 https://（且不能包含用户名或密码）。"),
          anysearchMaxResults === null
            ? h(
                "p",
                { style: styles.invalid },
                `单次搜索结果条数必须是 ${ANYSEARCH_LIMITS.maxResults.min}–${ANYSEARCH_LIMITS.maxResults.max} 之间的整数。`,
              )
            : null,
          anysearchMaxSearches === null
            ? h(
                "p",
                { style: styles.invalid },
                `每轮最多调用次数必须是 ${ANYSEARCH_LIMITS.maxSearchesPerTask.min}–${ANYSEARCH_LIMITS.maxSearchesPerTask.max} 之间的整数。`,
              )
            : null,
        ),
        // 区块五 · 保存
        h(
          "div",
          { style: styles.block },
          h(
            "button",
            {
              type: "button",
              style: canSave ? styles.wideButton : { ...styles.wideButton, ...styles.disabled },
              disabled: !canSave,
              onClick: save,
            },
            saving ? "保存中…" : "保存",
          ),
          saved ? h("p", { style: styles.saved, role: "status" }, "已保存，下一个任务生效") : null,
          saveError ? h("p", { style: styles.saveError, role: "alert" }, saveError) : null,
          h(
            "div",
            { style: styles.metaBlock },
            h("p", { style: styles.metaLine }, `配置文件：${sourceText}`),
            h("p", { style: styles.metaLine }, `上次修改：${mtimeText}`),
          ),
        ),
        // 区块五 · 数据清理
        h(StoragePanel, { key: "storage" }),
      );
    }

    // The storage block is its own component: it polls nothing and shares no
    // state with the three config fields, so a failed cleanup or a slow scan
    // cannot disturb what the form is editing.
    //
    // Cleanup is two steps on purpose. The first request is always dryRun, and
    // the destructive button only exists once a preview has said what it would
    // remove — a single click can never delete a task the user has not seen
    // listed.
    function StoragePanel() {
      const [stats, setStats] = React.useState(null);
      const [phase, setPhase] = React.useState("loading");
      const [loadError, setLoadError] = React.useState("");
      const [busy, setBusy] = React.useState("");
      const [preview, setPreview] = React.useState(null);
      const [message, setMessage] = React.useState("");
      const [error, setError] = React.useState("");

      const loadStats = React.useCallback(async () => {
        setPhase("loading");
        setLoadError("");
        try {
          setStats(await requestJson(STORAGE_API, "GET"));
          setPhase("ready");
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setPhase("error");
        }
      }, []);

      // Preview runs on its own, before the user asks: the panel is meant to open
      // with the numbers filled in. It is a scan, not a delete, so opening the page
      // stays harmless.
      const runPreview = React.useCallback(async () => {
        setBusy("preview");
        setPreview(null);
        setMessage("");
        setError("");
        try {
          setPreview(await requestJson(CLEANUP_API, "POST", { dryRun: true }));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy("");
        }
      }, []);

      React.useEffect(() => {
        void (async () => {
          await loadStats();
          await runPreview();
        })();
      }, [loadStats, runPreview]);

      const runCleanup = async () => {
        if (!preview) return;
        setBusy("clean");
        setMessage("");
        setError("");
        try {
          const result = await requestJson(CLEANUP_API, "POST", { dryRun: false });
          setPreview(null);
          setMessage(
            `已清理 ${result.tasks.deleted} 个任务、${result.logs.deleted} 个日志，释放 ${formatBytes(
              result.tasks.freedBytes + result.logs.freedBytes,
            )}`,
          );
          await loadStats();
          // Rescan after a cleanup: the panel should show what is left, not an
          // empty promise of "预计释放 —".
          await runPreview();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy("");
        }
      };

      const usage =
        phase === "ready" && stats
          ? `任务 ${stats.tasks.count} 个，占用 ${formatBytes(stats.tasks.totalBytes)}；日志 ${stats.logs.count} 个，占用 ${formatBytes(stats.logs.totalBytes)}。`
          : "";
      const unreadable =
        phase === "ready" && stats && stats.tasks.unreadable > 0
          ? `另有 ${stats.tasks.unreadable} 个任务目录的 meta.json 读不到，清理会跳过。`
          : "";

      const keepNewest = stats && stats.cleanupRules ? stats.cleanupRules.keepNewestTasks : 30;
      const taskCandidates = preview ? preview.tasks.candidates : 0;
      const logCandidates = preview ? preview.logs.candidates : 0;
      const totalCandidates = taskCandidates + logCandidates;
      const freedTotal = preview ? preview.tasks.freedBytes + preview.logs.freedBytes : 0;
      const kindCount = [taskCandidates, logCandidates].filter((count) => count > 0).length;
      const intro =
        busy === "preview"
          ? "正在扫描…"
          : preview
            ? totalCandidates === 0
              ? "暂无可清理数据。"
              : `发现以下可清理数据（共 ${kindCount} 类 ${totalCandidates} 项）：`
            : "尚未扫描，点「重新扫描」查看可清理数据。";
      const canClean = Boolean(preview) && totalCandidates > 0 && !busy;

      return h(
        "div",
        { style: styles.block, role: "group", "aria-label": "数据清理" },
        h("h3", { style: styles.title }, "数据清理"),
        phase === "loading"
          ? h("p", { style: styles.hint }, "正在读取存储统计…")
          : phase === "error"
            ? h("p", { style: styles.saveError, role: "alert" }, loadError)
            : h("p", { style: styles.hint }, usage),
        unreadable ? h("p", { style: styles.hint }, unreadable) : null,
        phase === "error"
          ? h(
              "div",
              { style: styles.buttonRow },
              h(
                "button",
                { type: "button", style: styles.actionButton, onClick: loadStats },
                "重试",
              ),
            )
          : null,
        h(
          "div",
          { style: styles.panel },
          h("p", { style: styles.hint }, intro),
          h("div", { style: styles.rule }),
          h(
            "div",
            { style: styles.cleanRow },
            h("span", { style: styles.cleanName }, `任务数据（保留最新 ${keepNewest} 个）`),
            h(
              "span",
              { style: styles.cleanCount },
              preview ? `${taskCandidates} 项 · ${formatBytes(preview.tasks.freedBytes)}` : "—",
            ),
          ),
          h(
            "div",
            { style: styles.cleanRow },
            h("span", { style: styles.cleanName }, "过期日志（保留当天）"),
            h(
              "span",
              { style: styles.cleanCount },
              preview ? `${logCandidates} 项 · ${formatBytes(preview.logs.freedBytes)}` : "—",
            ),
          ),
          h("div", { style: styles.rule }),
          h(
            "div",
            { style: styles.panelFoot },
            h(
              "span",
              { style: styles.freed },
              preview ? `预计释放 ${formatBytes(freedTotal)}` : "预计释放 —",
            ),
            h(
              "div",
              { style: styles.panelActions },
              h(
                "button",
                {
                  type: "button",
                  style: busy
                    ? { ...styles.actionButton, ...styles.disabled }
                    : styles.actionButton,
                  disabled: Boolean(busy),
                  onClick: runPreview,
                },
                busy === "preview" ? "扫描中…" : "重新扫描",
              ),
              h(
                "button",
                {
                  type: "button",
                  style: canClean
                    ? styles.dangerButton
                    : { ...styles.dangerButton, ...styles.disabled },
                  disabled: !canClean,
                  onClick: runCleanup,
                },
                busy === "clean" ? "清理中…" : "执行清理",
              ),
            ),
          ),
        ),
        message ? h("p", { style: styles.saved, role: "status" }, message) : null,
        error ? h("p", { style: styles.saveError, role: "alert" }, error) : null,
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            {
              name: "settings.section",
              id: "dsh-acp-broker",
              order: 50,
              label: "dsh-acp-broker",
            },
            ConfigSection,
          ),
        );
        // The registration id must equal the section id above; a mismatch is
        // simply never rendered. Swapping the mark is this one line's second
        // argument (any component taking `{ size, active }` fits).
        ctx.slots.inject("settings.section.icon", () =>
          ctx.slots.register(
            { name: "settings.section.icon", id: "dsh-acp-broker" },
            BrokerIcon,
          ),
        );
      },
    };
  },
});
