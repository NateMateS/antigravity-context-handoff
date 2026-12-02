import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

interface HandoffFile {
  name: string;
  path: string;
  bytes: number;
  updatedAt: string;
}

interface SessionSummary {
  conversationId: string;
  shortId: string;
  title: string;
  isSubagent: boolean;
  model: string;
  latestTokens: number;
  latestInput: number;
  latestCached: number;
  latestOutput: number;
  cacheHitPct: number;
  window: number;
  windowPct: number;
  softTokens: number;
  firmTokens: number;
  startTokens: number;
  peakTokens: number;
  pacePerStep: number;
  roomToSoft: number;
  roomToFirm: number;
  stepsToSoft: number;
  stepsToFirm: number;
  stage: "healthy" | "soft" | "firm" | "compacted";
  compactions: number;
  softNotified: boolean;
  firmNotified: boolean;
  stopEnforced: boolean;
  lastStepIndex: number;
  latestCheckpointStep: number;
  updatedAt: string;
  artifactDir: string;
  transcriptPath: string;
  handoffFiles?: HandoffFile[];
  hasLatestHandoff?: boolean;
  hasReadyChainSeed?: boolean;
}

interface TelemetryEvent {
  ts?: string;
  event?: string;
  via?: string;
  conversationId?: string;
  tokens?: number;
  beforeTokens?: number;
  afterTokens?: number;
  compactionNum?: number;
  zeroLag?: boolean;
  handoffNum?: number;
}

interface ConfigState {
  softTokens: number;
  firmTokens: number;
  minGrowthAfterReset: number;
  softWindowRatio: number;
  firmWindowRatio: number;
  autoContinueAfterCompaction: boolean;
  enforceFirmOnStop: boolean;
}

interface Snapshot {
  generatedAt: string;
  active: SessionSummary | null;
  sessions: SessionSummary[];
  recentEvents: TelemetryEvent[];
  config: ConfigState;
}

const app = new App({ name: "Context Handoff", version: "1.0.0" }, {});
const root = document.getElementById("app")!;

let snapshot: Snapshot | null = null;
let selectedConvId: string | null = null;
let canSendMessage = false;
let settingsOpen = false;
let busyAction = false;
let pollInFlight = false;
let toast: { kind: "info" | "ok" | "err"; text: string } | null = null;
let preview: { name: string; path: string; content: string } | null = null;

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtK(n: number): string {
  if (!n) return "0";
  if (n >= 100000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtBytes(b: number): string {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}

function fmtAgo(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const s = Math.floor(ms / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function toFileUri(p: string): string {
  const norm = p.replace(/\\/g, "/");
  return norm.startsWith("/") ? `file://${encodeURI(norm)}` : `file:///${encodeURI(norm)}`;
}

function stageLabel(s: SessionSummary["stage"], compactions: number): string {
  if (s === "firm") return "Firm Threshold";
  if (s === "soft") return "Soft Threshold";
  if (s === "compacted") return `Compacted #${compactions}`;
  return "Healthy";
}

function setToast(kind: "info" | "ok" | "err", text: string): void {
  toast = { kind, text };
  render();
}

function describeEvent(ev: TelemetryEvent): { title: string; detail: string; badge: string } {
  const name = ev.event || "event";
  if (name === "compaction_auto_continue" || name === "compaction_detected") {
    const before = fmtK(Number(ev.beforeTokens || 0));
    const after = ev.afterTokens ? ` -> ${fmtK(Number(ev.afterTokens))}` : " (zero-lag)";
    return {
      title: `Compaction #${ev.compactionNum ?? 1}${ev.via ? ` via ${ev.via}` : ""}`,
      detail: `${before}${after} tokens`,
      badge: "compacted",
    };
  }
  if (name === "firm_notice") {
    return { title: "Firm threshold reached", detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: "firm" };
  }
  if (name === "soft_notice") {
    return { title: "Soft threshold reached", detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: "soft" };
  }
  if (name === "stop_firm_enforced") {
    return { title: "Stop hook requested STATE/handoff", detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: "firm" };
  }
  if (name === "handoff_prepared_for_compact") {
    return { title: `Handoff #${ev.handoffNum ?? 1} staged`, detail: "Ready for /compact or chaining", badge: "healthy" };
  }
  if (name === "chained_handoff_created") {
    return { title: `Chained handoff #${ev.handoffNum ?? 1}`, detail: "Launched fresh conversation", badge: "healthy" };
  }
  return { title: name.replace(/_/g, " "), detail: ev.conversationId ? ev.conversationId.slice(0, 8) : "", badge: "neutral" };
}

function render(): void {
  if (!snapshot) {
    root.innerHTML = `<div class="shell"><div class="topbar"><div class="brand"><span class="brand-dot"></span><span class="brand-title">Context Handoff</span></div></div><div class="layout"><div class="card"><div class="empty">Connecting to Context Handoff monitor...</div></div></div></div>`;
    return;
  }

  const act = snapshot.active;
  const stage = act?.stage ?? "healthy";
  const sessions = snapshot.sessions || [];
  const cfg = snapshot.config;

  const sidebarItems = sessions
    .map((s) => {
      const isAct = act && s.conversationId === act.conversationId;
      const pct = Math.min(100, Math.max(2, s.windowPct));
      return `<button class="sess-item ${isAct ? "active" : ""}" data-select-conv="${esc(s.conversationId)}">
        <div class="sess-title">${esc(s.title)}</div>
        <div class="mini-bar"><span class="${esc(s.stage)}" style="width:${pct}%"></span></div>
        <div class="sess-meta">
          <span class="num">${fmtK(s.latestTokens)} / ${fmtK(s.window)}</span>
          <span>${fmtAgo(s.updatedAt)}</span>
        </div>
      </button>`;
    })
    .join("");

  const mobileOptions = sessions
    .map((s) => {
      const sel = act && s.conversationId === act.conversationId ? "selected" : "";
      return `<option value="${esc(s.conversationId)}" ${sel}>${fmtK(s.latestTokens)} · ${esc(s.title.slice(0, 44))}</option>`;
    })
    .join("");

  let heroHtml = `<div class="card"><div class="empty">No Antigravity transcripts found yet. Start a conversation and this monitor will update automatically.</div></div>`;
  if (act) {
    const win = Math.max(1, act.window);
    const cachedPct = Math.min(100, (act.latestCached / win) * 100);
    const newPct = Math.min(100 - cachedPct, (act.latestInput / win) * 100);
    const softPct = Math.min(96, Math.max(4, (act.softTokens / win) * 100));
    const firmPct = Math.min(98, Math.max(softPct + 6, (act.firmTokens / win) * 100));

    const roomText =
      act.stage === "firm"
        ? `Past firm (${fmtK(act.firmTokens)}) — hand off or run /compact now`
        : act.stage === "soft"
        ? `${fmtK(act.roomToFirm)} before firm${act.stepsToFirm ? ` (~${act.stepsToFirm} steps)` : ""}`
        : `${fmtK(act.roomToSoft)} before soft${act.stepsToSoft ? ` (~${act.stepsToSoft} steps)` : ""} · ${fmtK(act.roomToFirm)} before firm`;

    heroHtml = `
      <div class="card">
        <div class="hero-top">
          <div class="hero-tokens">
            <span class="hero-big num">${fmtK(act.latestTokens)}</span>
            <span class="hero-sub num">/ ${fmtK(act.window)} (${act.windowPct}%)</span>
          </div>
          <span class="pill ${esc(act.stage)}">${esc(stageLabel(act.stage, act.compactions))}</span>
        </div>
        <div class="hero-session" title="${esc(act.title)}">
          <span class="mono">${esc(act.model)}</span> · ${esc(act.title)}
        </div>
        <div class="gauge-wrap">
          <div class="tick" style="left:${softPct}%">
            <span class="tick-label soft num">Soft ${fmtK(act.softTokens)}</span>
            <span class="tick-line soft"></span>
          </div>
          <div class="tick" style="left:${firmPct}%">
            <span class="tick-label firm num">Firm ${fmtK(act.firmTokens)}</span>
            <span class="tick-line firm"></span>
          </div>
          <div class="gauge-track">
            <div class="gauge-cached ${esc(act.stage)}" style="width:${cachedPct.toFixed(2)}%"></div>
            <div class="gauge-new" style="left:${cachedPct.toFixed(2)}%;width:${newPct.toFixed(2)}%"></div>
          </div>
        </div>
        <div class="gauge-foot">
          <span class="num">${esc(roomText)}</span>
          <span class="num">Step #${act.lastStepIndex} · ${fmtAgo(act.updatedAt)}</span>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat">
          <div class="stat-k">Cache Hit</div>
          <div class="stat-v num">${act.cacheHitPct}%</div>
          <div class="stat-s num">${fmtK(act.latestCached)} cached · ${fmtK(act.latestInput)} new</div>
        </div>
        <div class="stat">
          <div class="stat-k">Pace</div>
          <div class="stat-v num">${act.pacePerStep > 0 ? `${fmtK(act.pacePerStep)}/step` : "Calibrating"}</div>
          <div class="stat-s">${act.pacePerStep > 0 ? "20-step median" : "Needs >=10 steps"}</div>
        </div>
        <div class="stat">
          <div class="stat-k">Peak / Start</div>
          <div class="stat-v num">${fmtK(act.peakTokens)}</div>
          <div class="stat-s num">Started at ${fmtK(act.startTokens)}</div>
        </div>
        <div class="stat">
          <div class="stat-k">Compactions</div>
          <div class="stat-v num">${act.compactions}</div>
          <div class="stat-s">${act.hasLatestHandoff ? "8-section handoff staged" : "No staged draft yet"}</div>
        </div>
      </div>
    `;
  }

  const actionsHtml =
    act && canSendMessage
      ? `<div class="card">
          <div class="card-head">
            <span class="card-title">Actions</span>
            <span class="row-sub">Same-tab or fresh session</span>
          </div>
          <div class="btn-row">
            <button class="btn primary" id="btn-prepare" ${busyAction ? "disabled" : ""}>Prepare 8-Section Handoff</button>
            <button class="btn" id="btn-chain" ${busyAction ? "disabled" : ""}>${act.hasReadyChainSeed ? "Chain Staged Handoff -> New Chat" : "Transfer Record -> New Chat"}</button>
            <button class="btn" id="btn-compact" ${busyAction ? "disabled" : ""}>Run /compact</button>
          </div>
        </div>`
      : act
      ? `<div class="card">
          <div class="card-head"><span class="card-title">Conversation Actions</span></div>
          <div class="row-sub">Open this monitor from a conversation's side pane (<code>+</code> menu) to trigger one-click handoffs, chaining, or <code>/compact</code>.</div>
        </div>`
      : "";

  const files = act?.handoffFiles || [];
  const artifactsHtml = act
    ? `<div class="card">
        <div class="card-head">
          <span class="card-title">Handoff Archives</span>
          <span class="row-sub">${files.length} file${files.length === 1 ? "" : "s"}</span>
        </div>
        ${
          files.length
            ? `<div class="list">${files
                .map(
                  (f) => `<div class="row">
                    <div class="row-main">
                      <span class="row-name mono">${esc(f.name)}</span>
                      <span class="row-sub num">${fmtBytes(f.bytes)} · ${fmtAgo(f.updatedAt)}</span>
                    </div>
                    <div class="btn-row">
                      <button class="btn sm" data-preview="${esc(f.name)}">Preview</button>
                      <button class="btn sm" data-open-uri="${esc(toFileUri(f.path))}">Open</button>
                    </div>
                  </div>`
                )
                .join("")}</div>`
            : `<div class="empty">No handoff files saved for this session yet. They appear automatically after compaction or running the handoff skill.</div>`
        }
        ${
          preview
            ? `<div style="margin-top:10px">
                <div class="card-head" style="margin-bottom:4px">
                  <span class="mono">${esc(preview.name)}</span>
                  <button class="btn sm" id="btn-close-preview">Close</button>
                </div>
                <div class="preview-box">${esc(preview.content)}</div>
              </div>`
            : ""
        }
      </div>`
    : "";

  const settingsHtml = settingsOpen
    ? `<div class="card">
        <div class="card-head">
          <span class="card-title">Thresholds &amp; Behavior</span>
          <button class="btn sm" id="btn-close-settings">Done</button>
        </div>
        <div class="cfg-grid">
          <div class="field">
            <label for="cfg-soft">Soft Threshold (k tokens)</label>
            <input id="cfg-soft" type="number" min="40" max="900" step="10" value="${Math.round(cfg.softTokens / 1000)}">
          </div>
          <div class="field">
            <label for="cfg-firm">Firm Threshold (k tokens)</label>
            <input id="cfg-firm" type="number" min="70" max="960" step="10" value="${Math.round(cfg.firmTokens / 1000)}">
          </div>
          <div class="field">
            <label for="cfg-growth">Min Growth After Reset (k)</label>
            <input id="cfg-growth" type="number" min="10" max="200" step="5" value="${Math.round(cfg.minGrowthAfterReset / 1000)}">
          </div>
        </div>
        <div class="toggle-row">
          <label class="toggle">
            <input id="cfg-autocont" type="checkbox" ${cfg.autoContinueAfterCompaction ? "checked" : ""}>
            <span>Auto-continue after compaction</span>
          </label>
          <label class="toggle">
            <input id="cfg-stop" type="checkbox" ${cfg.enforceFirmOnStop ? "checked" : ""}>
            <span>Enforce STATE / handoff on Stop past firm</span>
          </label>
        </div>
        <div class="btn-row">
          <button class="btn primary" id="btn-save-cfg" ${busyAction ? "disabled" : ""}>Save Settings</button>
        </div>
      </div>`
    : "";

  const evs = (snapshot.recentEvents || []).slice(0, 12);
  const eventsHtml = `<div class="card">
    <div class="card-head">
      <span class="card-title">Recent Lifecycle Events</span>
      <span class="row-sub">${evs.length} shown</span>
    </div>
    ${
      evs.length
        ? `<div class="list">${evs
            .map((e) => {
              const d = describeEvent(e);
              return `<div class="row">
                <div class="row-main">
                  <span class="row-name">${esc(d.title)}</span>
                  <span class="row-sub num">${esc(d.detail)}${e.ts ? ` · ${fmtAgo(e.ts)}` : ""}</span>
                </div>
                <span class="pill ${esc(d.badge)}">${esc(d.badge)}</span>
              </div>`;
            })
            .join("")}</div>`
        : `<div class="empty">No threshold or compaction events recorded yet.</div>`
    }
  </div>`;

  root.innerHTML = `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <span class="brand-dot ${esc(stage)}"></span>
          <span class="brand-title">Context Handoff</span>
        </div>
        <div class="topbar-right">
          <span class="live-tag"><span class="pulse"></span>Live</span>
          <button class="btn icon-btn" id="btn-settings">${settingsOpen ? "Hide Settings" : "Settings"}</button>
          <button class="btn icon-btn" id="btn-refresh">Refresh</button>
        </div>
      </div>
      <div class="layout">
        <div class="sidebar-list">
          <div class="card-title" style="padding:2px 4px">Recent Sessions (${sessions.length})</div>
          ${sidebarItems || `<div class="empty">No sessions yet</div>`}
        </div>
        <div class="main-col">
          ${
            sessions.length > 1
              ? `<div class="mobile-picker">
                  <select class="select" id="mobile-session-select">${mobileOptions}</select>
                </div>`
              : ""
          }
          ${toast ? `<div class="toast ${toast.kind === "err" ? "err" : toast.kind === "ok" ? "ok" : ""}">${esc(toast.text)}</div>` : ""}
          ${heroHtml}
          ${actionsHtml}
          ${settingsHtml}
          ${artifactsHtml}
          ${eventsHtml}
        </div>
      </div>
    </div>
  `;

  bindEvents();
}

function bindEvents(): void {
  document.getElementById("btn-refresh")?.addEventListener("click", () => void pollStatus());
  document.getElementById("btn-settings")?.addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    render();
  });
  document.getElementById("btn-close-settings")?.addEventListener("click", () => {
    settingsOpen = false;
    render();
  });
  document.getElementById("btn-close-preview")?.addEventListener("click", () => {
    preview = null;
    render();
  });

  document.getElementById("mobile-session-select")?.addEventListener("change", (e) => {
    const val = (e.target as HTMLSelectElement).value;
    if (val) {
      selectedConvId = val;
      preview = null;
      void pollStatus();
    }
  });

  document.querySelectorAll<HTMLElement>("[data-select-conv]").forEach((el) => {
    el.addEventListener("click", () => {
      const cid = el.getAttribute("data-select-conv");
      if (cid) {
        selectedConvId = cid;
        preview = null;
        void pollStatus();
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-preview]").forEach((el) => {
    el.addEventListener("click", async () => {
      const fname = el.getAttribute("data-preview");
      const cid = snapshot?.active?.conversationId;
      if (!fname || !cid) return;
      try {
        const res = await app.callServerTool({ name: "app_read_artifact", arguments: { conversationId: cid, fileName: fname } });
        const sc = res.structuredContent as { fileName?: string; path?: string; content?: string } | undefined;
        if (sc?.content !== undefined) {
          preview = { name: sc.fileName || fname, path: sc.path || "", content: sc.content };
          render();
        }
      } catch (err) {
        setToast("err", `Could not read ${fname}: ${err}`);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-open-uri]").forEach((el) => {
    el.addEventListener("click", async () => {
      const uri = el.getAttribute("data-open-uri");
      if (!uri) return;
      try {
        const res = await app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri },
          },
          ToggleAuxPaneResultSchema
        );
        if (res?.isError) {
          setToast("info", "File tabs are only available inside a conversation side pane. Use Preview here instead.");
        }
      } catch {
        setToast("info", "Opening files in a separate tab is only available inside a conversation side pane.");
      }
    });
  });

  document.getElementById("btn-save-cfg")?.addEventListener("click", async () => {
    const softK = Number((document.getElementById("cfg-soft") as HTMLInputElement).value);
    const firmK = Number((document.getElementById("cfg-firm") as HTMLInputElement).value);
    const growthK = Number((document.getElementById("cfg-growth") as HTMLInputElement).value);
    const autoCont = (document.getElementById("cfg-autocont") as HTMLInputElement).checked;
    const stopEnf = (document.getElementById("cfg-stop") as HTMLInputElement).checked;
    busyAction = true;
    render();
    try {
      const res = await app.callServerTool({
        name: "app_save_config",
        arguments: {
          softTokens: Math.round(softK * 1000),
          firmTokens: Math.round(firmK * 1000),
          minGrowthAfterReset: Math.round(growthK * 1000),
          autoContinueAfterCompaction: autoCont,
          enforceFirmOnStop: stopEnf,
          conversationId: selectedConvId || undefined,
        },
      });
      if (res.structuredContent) {
        snapshot = res.structuredContent as unknown as Snapshot;
      }
      setToast("ok", `Saved: soft ${softK}k, firm ${firmK}k.`);
    } catch (err) {
      setToast("err", `Failed to save settings: ${err}`);
    } finally {
      busyAction = false;
      render();
    }
  });

  document.getElementById("btn-prepare")?.addEventListener("click", async () => {
    busyAction = true;
    render();
    try {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: "Please run the `handoff` skill with `--for-compact` to stage a validated 8-section handoff draft so we can cleanly compact or chain into a fresh conversation.",
          },
        ],
      });
      setToast("ok", "Asked the conversation to prepare a validated 8-section handoff.");
    } catch (err) {
      setToast("err", `Could not send message: ${err}`);
    } finally {
      busyAction = false;
      render();
    }
  });

  document.getElementById("btn-compact")?.addEventListener("click", async () => {
    busyAction = true;
    render();
    try {
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: "/compact" }],
      });
      setToast("info", "Sent /compact to the conversation.");
    } catch (err) {
      setToast("err", `Could not send /compact: ${err}`);
    } finally {
      busyAction = false;
      render();
    }
  });

  document.getElementById("btn-chain")?.addEventListener("click", async () => {
    const cid = snapshot?.active?.conversationId;
    if (!cid) return;
    busyAction = true;
    render();
    try {
      const res = await app.callServerTool({
        name: "app_build_chain_seed",
        arguments: { conversationId: cid },
      });
      const sc = res.structuredContent as { seed?: string; hasModelHandoff?: boolean } | undefined;
      if (!sc?.seed) {
        setToast("err", "Could not build handoff seed for this conversation.");
        return;
      }
      const sendRes = await (app as unknown as { sendMessage: (p: unknown) => Promise<Record<string, unknown>> }).sendMessage({
        role: "user",
        content: [{ type: "text", text: sc.seed }],
        _meta: { "com.google.antigravity/message": { target: "new" } },
      });
      const meta = (sendRes?._meta as Record<string, { conversationId?: string }> | undefined)?.["com.google.antigravity/message"];
      const newId = meta?.conversationId ? ` (${meta.conversationId.slice(0, 8)})` : "";
      const kind = sc.hasModelHandoff ? "8-section handoff + verbatim record" : "deterministic verbatim record";
      setToast("ok", `Launched fresh chained conversation${newId} with ${kind}.`);
    } catch (err) {
      setToast("err", `Chain launch failed: ${err}`);
    } finally {
      busyAction = false;
      render();
    }
  });
}

async function pollStatus(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: "app_get_status",
      arguments: selectedConvId ? { conversationId: selectedConvId } : {},
    });
    if (res.structuredContent) {
      snapshot = res.structuredContent as unknown as Snapshot;
      if (!selectedConvId && snapshot.active) {
        selectedConvId = snapshot.active.conversationId;
      }
      render();
    }
  } catch {
    // Keep last known snapshot on transient poll errors
  } finally {
    pollInFlight = false;
  }
}

// Register handlers BEFORE connect() per MCP Apps SDK spec
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    snapshot = result.structuredContent as unknown as Snapshot;
    if (snapshot.active && !selectedConvId) {
      selectedConvId = snapshot.active.conversationId;
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps?.message);
  await pollStatus();
  window.setInterval(() => {
    if (!document.hidden) void pollStatus();
  }, 2500);
}

void boot();
