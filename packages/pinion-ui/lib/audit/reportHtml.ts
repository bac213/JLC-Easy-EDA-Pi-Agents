/**
 * Self-contained single-file offline interactive Audit & Repro HTML report generator.
 *
 * Zero external CDN dependencies; embeds sanitized bundle JSON safely (escaping
 * `<`, `>`, `&`, U+2028, U+2029 so embedded script blocks can never break out),
 * and renders KPIs, SHA-256 hash-chain verification badge, multi-agent session tree,
 * filterable unified timeline, replay plan, repro-case provenance, and visual evidence.
 */
import type {
  AuditBundleManifest,
  AuditBundleSessionNode,
  AuditReplayPlan,
  AuditReproCase,
  AuditTimelineEvent,
} from "./bundle";

export interface AuditHtmlReportInput {
  manifest: AuditBundleManifest;
  sessions: AuditBundleSessionNode[];
  timeline: AuditTimelineEvent[];
  replayPlan: AuditReplayPlan;
  reproCase: AuditReproCase;
  /** Optional relative media paths inside zip OR inline preview data URIs. */
  mediaPreviews?: Array<{ path: string; label: string; bytes: number; sha256: string; dataUri?: string }>;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScriptTag(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function renderAuditReportHtml(input: AuditHtmlReportInput): string {
  const { manifest, sessions, timeline, replayPlan, reproCase, mediaPreviews = [] } = input;
  const title = `EDA-Pi 审计与复现报告 · ${manifest.project.name}`;

  // Cap embedded timeline payload cleanly if a gigantic project has > 4000 events
  const embeddedTimeline = timeline.slice(0, 4000).map((ev) => ({
    ...ev,
    text: ev.text && ev.text.length > 4000 ? `${ev.text.slice(0, 4000)}\n…[truncated in HTML; full payload in timeline.jsonl]` : ev.text,
    argsPreview:
      ev.argsPreview && ev.argsPreview.length > 4000
        ? `${ev.argsPreview.slice(0, 4000)}…`
        : ev.argsPreview,
    resultPreview:
      ev.resultPreview && ev.resultPreview.length > 4000
        ? `${ev.resultPreview.slice(0, 4000)}…`
        : ev.resultPreview,
  }));

  const payload = {
    manifest,
    sessions,
    timeline: embeddedTimeline,
    timelineTotal: timeline.length,
    replayPlan,
    reproCase,
    mediaPreviews: mediaPreviews.slice(0, 60),
  };

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #0c1017;
    --panel: #131a24;
    --raised: #1a2332;
    --line: #273449;
    --fg: #e8eef7;
    --fg-muted: #99a7bd;
    --fg-faint: #6c7b93;
    --accent: #58a6ff;
    --ok: #3fb950;
    --warn: #d29922;
    --err: #f85149;
    --info: #a371f7;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--sans);
    font-size: 13px;
    line-height: 1.5;
  }
  .wrap { max-width: 1320px; margin: 0 auto; padding: 20px 24px 48px; }
  header {
    display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between;
    gap: 14px; padding: 18px 20px; border: 1px solid var(--line); border-radius: 14px;
    background: linear-gradient(135deg, #121a27 0%, #171f2d 100%);
  }
  h1 { margin: 0 0 6px; font-size: 19px; letter-spacing: -0.01em; }
  .meta-line { display: flex; flex-wrap: wrap; gap: 10px 16px; color: var(--fg-muted); font-size: 12px; }
  .mono { font-family: var(--mono); }
  .badge {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px;
    border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--line);
    background: var(--raised); color: var(--fg);
  }
  .badge.ok { border-color: rgba(63,185,80,.45); background: rgba(63,185,80,.14); color: var(--ok); }
  .badge.warn { border-color: rgba(210,153,34,.45); background: rgba(210,153,34,.14); color: var(--warn); }
  .badge.err { border-color: rgba(248,81,73,.45); background: rgba(248,81,73,.14); color: var(--err); }
  .badge.info { border-color: rgba(163,113,247,.45); background: rgba(163,113,247,.14); color: var(--info); }
  .badge.accent { border-color: rgba(88,166,255,.45); background: rgba(88,166,255,.14); color: var(--accent); }
  .kpis {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
    gap: 12px; margin-top: 16px;
  }
  .card {
    background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px;
  }
  .kpi-label { font-size: 11px; color: var(--fg-faint); text-transform: uppercase; letter-spacing: .04em; }
  .kpi-val { font-size: 21px; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
  .kpi-sub { font-size: 11.5px; color: var(--fg-muted); margin-top: 3px; }
  .tabs {
    display: flex; flex-wrap: wrap; gap: 6px; margin: 18px 0 14px;
    border-bottom: 1px solid var(--line); padding-bottom: 10px;
  }
  .tab-btn {
    border: 1px solid var(--line); background: var(--panel); color: var(--fg-muted);
    padding: 7px 14px; border-radius: 9px; cursor: pointer; font-size: 12.5px; font-weight: 600;
  }
  .tab-btn.active { background: rgba(88,166,255,.16); border-color: rgba(88,166,255,.5); color: var(--fg); }
  .filters {
    display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px;
  }
  input[type="search"], select {
    background: var(--panel); color: var(--fg); border: 1px solid var(--line);
    border-radius: 8px; padding: 6px 10px; font-size: 12.5px;
  }
  input[type="search"] { min-width: 240px; flex: 1; }
  label.chk { display: inline-flex; align-items: center; gap: 6px; color: var(--fg-muted); font-size: 12px; cursor: pointer; }
  .ev {
    border: 1px solid var(--line); border-radius: 10px; background: var(--panel);
    padding: 10px 13px; margin-bottom: 8px;
  }
  .ev.is-err { border-color: rgba(248,81,73,.48); background: rgba(248,81,73,.05); }
  .ev.is-mut { border-left: 3px solid var(--accent); }
  .ev.is-breaker { border-color: rgba(210,153,34,.55); background: rgba(210,153,34,.06); }
  .ev.is-advisor { border-color: rgba(163,113,247,.52); background: rgba(163,113,247,.06); }
  .ev-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ev-ts { color: var(--fg-faint); font-size: 11px; font-family: var(--mono); }
  .ev-title { font-weight: 600; color: var(--fg); }
  .ev-body { margin-top: 7px; white-space: pre-wrap; word-break: break-word; color: var(--fg-muted); font-size: 12px; }
  details { margin-top: 6px; }
  summary { cursor: pointer; color: var(--accent); font-size: 11.5px; user-select: none; }
  pre {
    margin: 6px 0 0; padding: 10px 12px; border-radius: 8px; background: #0a0e14;
    border: 1px solid var(--line); overflow-x: auto; font-family: var(--mono); font-size: 11.5px;
    color: #cdd9e5; max-height: 320px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
  th { color: var(--fg-faint); font-weight: 600; font-size: 11px; text-transform: uppercase; }
  .right { text-align: right; }
  .media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
  .media-card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .media-card img { width: 100%; height: 210px; object-fit: contain; background: #090d12; display: block; }
  .media-meta { padding: 8px 10px; font-size: 11px; color: var(--fg-muted); }
  .empty { padding: 28px; text-align: center; color: var(--fg-faint); border: 1px dashed var(--line); border-radius: 10px; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <header id="hdr"></header>
  <section class="kpis" id="kpis"></section>
  <nav class="tabs" id="tabs"></nav>
  <main id="content"></main>
</div>
<script id="audit-bundle-data" type="application/json">${safeJsonForScriptTag(payload)}</script>
<script>
(function () {
  const DATA = JSON.parse(document.getElementById("audit-bundle-data").textContent || "{}");
  const M = DATA.manifest || {};
  const S = M.summary || {};
  const LV = M.ledger_verification || {};

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function fmtTok(n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return String(Math.round(n));
  }
  function fmtPct(r) {
    return typeof r === "number" && isFinite(r) ? (r * 100).toFixed(1) + "%" : "—";
  }
  function fmtUsd(n) {
    n = Number(n || 0);
    if (!n) return "$0.00";
    return n < 0.01 ? "$" + n.toFixed(4) : "$" + n.toFixed(2);
  }
  function fmtMs(ms) {
    ms = Number(ms || 0);
    if (ms < 1000) return ms + "ms";
    if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
    return (ms / 60000).toFixed(1) + "m";
  }
  function chainBadge() {
    if (!LV.present) return '<span class="badge warn">历史会话 · 无 Daemon 台账（已从 Pi 日志抽取重放计划）</span>';
    if (LV.valid) return '<span class="badge ok">SHA-256 哈希链完整 · ' + esc(LV.entry_count) + ' 条实板记录</span>';
    return '<span class="badge err">哈希链校验异常 (seq ' + esc(LV.broken_seq) + ')</span>';
  }
  function verdictBadge(label, val) {
    if (!val) return "";
    const low = String(val).toLowerCase();
    const cls = low === "pass" ? "ok" : low.includes("warn") ? "warn" : low === "fail" ? "err" : "accent";
    return '<span class="badge ' + cls + '">' + esc(label) + ": " + esc(val) + "</span>";
  }

  // Render Header
  const verdicts = M.verdicts || {};
  const vHtml = [
    verdictBadge("SCH DRC", verdicts.sch_drc),
    verdictBadge("SCH Audit", verdicts.sch_audit),
    verdictBadge("PCB DRC", verdicts.pcb_drc),
    verdictBadge("PCB DFM", verdicts.pcb_dfm),
    verdictBadge("PCB Sim", verdicts.pcb_sim),
  ].filter(Boolean).join(" ");

  document.getElementById("hdr").innerHTML =
    '<div>' +
      '<h1>EDA-Pi 审计与复现报告 · ' + esc(M.project && M.project.name || "Untitled") + '</h1>' +
      '<div class="meta-line">' +
        '<span>范围: <strong class="mono">' + esc(M.scope) + '</strong></span>' +
        '<span>工程域: <strong class="mono">' + esc(M.project && M.project.domain) + '</strong></span>' +
        '<span>导出时间: <span class="mono">' + esc(M.exported_at) + '</span></span>' +
        (M.environment && M.environment.git_commit ? '<span>Git: <span class="mono">' + esc(M.environment.git_commit.slice(0, 10)) + (M.environment.git_dirty ? "*" : "") + '</span></span>' : '') +
        '<span>包 ID: <span class="mono">' + esc(M.bundle_id) + '</span></span>' +
      '</div>' +
      (vHtml ? '<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;">' + vHtml + '</div>' : '') +
    '</div>' +
    '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">' +
      chainBadge() +
      '<span class="badge info">离线自包含 · 零外部依赖</span>' +
    '</div>';

  // Render KPIs
  const kpiList = [
    { label: "会话 / 推理轮次", val: (M.sessions_count || 0) + " / " + (S.assistantTurns || 0), sub: "耗时 " + fmtMs(S.durationMs) + " · 压缩 " + (S.compactionCount || 0) + " 次" },
    { label: "工具综合成功率", val: fmtPct(S.toolSuccessRate), sub: "总调 " + (S.toolCalls || 0) + " · 硬错 " + (S.toolHardErrors || 0) + " · 软败 " + (S.toolSoftErrors || 0) },
    { label: "Token 总消耗", val: fmtTok(S.totalTokens), sub: "缓存命中 " + fmtPct(S.cacheHitRate) + " · 输出 " + fmtTok(S.outputTokens) },
    { label: "API 等效费用", val: fmtUsd(S.costTotal), sub: "可重放步骤 " + (M.replay_steps_count || 0) + " 步" },
    { label: "异常与 32k 熔断", val: (S.circuitBreakerCount || 0) + " 熔断", sub: "报错轮 " + (S.errorTurns || 0) + " · 中断轮 " + (S.abortedTurns || 0) },
    { label: "顾问巡检 (Advisor)", val: (S.advisor_reviews || 0) + " 次", sub: "Token " + fmtTok(S.advisorTotalTokens) + " · 缓存 " + fmtTok(S.advisorCacheReadTokens) + " · 输出 " + fmtTok(S.advisorOutputTokens) },
    { label: "归档文件指纹", val: (M.files ? M.files.length : 0) + " 项", sub: "SHA256SUMS.txt 可校验" },
  ];
  document.getElementById("kpis").innerHTML = kpiList.map(function (k) {
    return '<div class="card"><div class="kpi-label">' + esc(k.label) + '</div><div class="kpi-val">' + esc(k.val) + '</div><div class="kpi-sub">' + esc(k.sub) + '</div></div>';
  }).join("");

  let activeTab = "timeline";
  let filterRole = "";
  let filterKind = "";
  let filterErrOnly = false;
  let filterQuery = "";

  const TABS = [
    { id: "timeline", label: "统一操作时间线 (" + (DATA.timelineTotal || 0) + ")" },
    { id: "sessions", label: "多 Agent 会话树 (" + (DATA.sessions || []).length + ")" },
    { id: "replay", label: "确定性重放计划 (" + ((DATA.replayPlan && DATA.replayPlan.steps) || []).length + ")" },
    { id: "repro", label: "复现基线与环境指纹" },
    { id: "media", label: "视觉渲染证据 (" + (DATA.mediaPreviews || []).length + ")" },
  ];

  function renderTabs() {
    document.getElementById("tabs").innerHTML = TABS.map(function (t) {
      return '<button class="tab-btn' + (activeTab === t.id ? " active" : "") + '" data-tab="' + t.id + '">' + esc(t.label) + '</button>';
    }).join("");
    Array.prototype.forEach.call(document.querySelectorAll(".tab-btn"), function (btn) {
      btn.addEventListener("click", function () {
        activeTab = btn.getAttribute("data-tab");
        renderTabs();
        renderContent();
      });
    });
  }

  function renderTimeline() {
    const events = DATA.timeline || [];
    const roles = Array.from(new Set(events.map(function (e) { return e.role || ""; }).filter(Boolean))).sort();
    const kinds = Array.from(new Set(events.map(function (e) { return e.kind || ""; }).filter(Boolean))).sort();

    const q = filterQuery.trim().toLowerCase();
    const filtered = events.filter(function (e) {
      if (filterRole && e.role !== filterRole) return false;
      if (filterKind && e.kind !== filterKind) return false;
      if (filterErrOnly && !e.isError) return false;
      if (!q) return true;
      const hay = [e.kind, e.role, e.sessionName, e.toolName, e.endpoint, e.text, e.argsPreview, e.resultPreview]
        .filter(Boolean).join(" ").toLowerCase();
      return hay.indexOf(q) >= 0;
    });

    const controls =
      '<div class="filters">' +
        '<input id="f-q" type="search" placeholder="搜索工具名、端点、报错、器件位号或内容…" value="' + esc(filterQuery) + '" />' +
        '<select id="f-role"><option value="">全部角色</option>' + roles.map(function (r) {
          return '<option value="' + esc(r) + '"' + (filterRole === r ? " selected" : "") + '>' + esc(r) + '</option>';
        }).join("") + '</select>' +
        '<select id="f-kind"><option value="">全部事件类型</option>' + kinds.map(function (k) {
          return '<option value="' + esc(k) + '"' + (filterKind === k ? " selected" : "") + '>' + esc(k) + '</option>';
        }).join("") + '</select>' +
        '<label class="chk"><input id="f-err" type="checkbox"' + (filterErrOnly ? " checked" : "") + ' /> 仅看错误 / 软败</label>' +
        '<span class="meta-line" style="margin-left:auto;">显示 ' + filtered.length + ' / ' + events.length + (DATA.timelineTotal > events.length ? "（全量见 timeline.jsonl）" : "") + '</span>' +
      '</div>';

    const listHtml = filtered.length === 0
      ? '<div class="empty">没有匹配的时间线事件</div>'
      : filtered.slice(0, 800).map(function (e) {
          const cls = "ev" + (e.isError ? " is-err" : "") + (e.mutating ? " is-mut" : "") + (e.kind === "cot_circuit_breaker" ? " is-breaker" : "") + (e.kind === "advisor_review" ? " is-advisor" : "");
          const title = e.kind === "daemon_op"
            ? (e.method || "POST") + " " + (e.endpoint || "")
            : e.kind === "advisor_review"
              ? (e.advisorModel || "advisor_review")
              : e.toolName
                ? e.toolName
                : e.kind;
          const advisorBadges = e.kind === "advisor_review"
            ? (e.advisorOutcome ? '<span class="badge ' + (e.advisorOutcome === "no_concerns" ? "ok" : e.isError ? "err" : "info") + '">' + esc(e.advisorOutcome) + '</span>' : '') +
              (e.advisorTrigger ? '<span class="badge">' + esc(e.advisorTrigger) + '</span>' : '') +
              (e.advisorTokens && e.advisorTokens.total > 0 ? '<span class="ev-ts">tok ' + fmtTok(e.advisorTokens.total) + ' (cache ' + fmtTok(e.advisorTokens.cacheRead) + ')</span>' : '')
            : '';
          return '<div class="' + cls + '">' +
            '<div class="ev-head">' +
              '<span class="ev-ts">' + esc(e.ts) + '</span>' +
              '<span class="badge accent">' + esc(e.role || "unknown") + '</span>' +
              '<span class="badge">' + esc(e.kind) + '</span>' +
              advisorBadges +
              (e.mutating ? '<span class="badge warn">写操作</span>' : '') +
              (e.isError ? '<span class="badge err">失败</span>' : '') +
              '<span class="ev-title mono">' + esc(title) + '</span>' +
              (e.durationMs ? '<span class="ev-ts" style="margin-left:auto;">' + fmtMs(e.durationMs) + '</span>' : '') +
            '</div>' +
            (e.text ? '<div class="ev-body">' + esc(e.text) + '</div>' : '') +
            (e.argsPreview ? '<details><summary>参数 / 请求载荷</summary><pre>' + esc(e.argsPreview) + '</pre></details>' : '') +
            (e.resultPreview ? '<details><summary>执行回执 / 结果</summary><pre>' + esc(e.resultPreview) + '</pre></details>' : '') +
          '</div>';
        }).join("");

    document.getElementById("content").innerHTML = controls + listHtml;
    document.getElementById("f-q").addEventListener("input", function (ev) { filterQuery = ev.target.value; renderTimeline(); });
    document.getElementById("f-role").addEventListener("change", function (ev) { filterRole = ev.target.value; renderTimeline(); });
    document.getElementById("f-kind").addEventListener("change", function (ev) { filterKind = ev.target.value; renderTimeline(); });
    document.getElementById("f-err").addEventListener("change", function (ev) { filterErrOnly = ev.target.checked; renderTimeline(); });
  }

  function renderSessions() {
    const rows = DATA.sessions || [];
    if (!rows.length) {
      document.getElementById("content").innerHTML = '<div class="empty">无会话数据</div>';
      return;
    }
    const html = '<div class="card"><table><thead><tr>' +
      '<th>会话 / 归档文件</th><th>角色</th><th>主模型</th><th class="right">轮次</th>' +
      '<th class="right">Token</th><th class="right">缓存命中</th><th class="right">工具成功率</th><th class="right">费用</th>' +
      '</tr></thead><tbody>' +
      rows.map(function (s) {
        const indent = Math.min(4, s.depth || 0) * 16;
        return '<tr>' +
          '<td style="padding-left:' + (10 + indent) + 'px;">' +
            (s.depth > 0 ? '<span class="mono" style="color:var(--fg-faint);">↳ </span>' : '') +
            '<strong>' + esc(s.name) + '</strong>' +
            '<div class="mono" style="font-size:10.5px;color:var(--fg-faint);">' + esc(s.archiveFile || s.sessionId) + '</div>' +
          '</td>' +
          '<td><span class="badge accent">' + esc(s.agentRole) + '</span></td>' +
          '<td class="mono">' + esc(s.primaryModel) + '</td>' +
          '<td class="right mono">' + esc(s.turns) + '</td>' +
          '<td class="right mono">' + fmtTok(s.totalTokens) + '</td>' +
          '<td class="right mono">' + fmtPct(s.cacheHitRate) + '</td>' +
          '<td class="right mono">' + fmtPct(s.toolSuccessRate) + ' (' + esc(s.toolCalls) + ')</td>' +
          '<td class="right mono">' + fmtUsd(s.costTotal) + '</td>' +
        '</tr>';
      }).join("") + '</tbody></table></div>';
    document.getElementById("content").innerHTML = html;
  }

  function renderReplay() {
    const plan = DATA.replayPlan || { steps: [] };
    const steps = plan.steps || [];
    const header =
      '<div class="card" style="margin-bottom:12px;">' +
        '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">' +
          '<div><strong>确定性重放来源：</strong> <span class="badge info">' + esc(plan.source) + '</span> · 共 ' + steps.length + ' 步</div>' +
          '<div class="mono" style="font-size:11.5px;color:var(--fg-muted);">CLI 校验：<code>bun run audit:bundle verify &lt;bundle.zip&gt;</code> · 干跑：<code>bun run audit:bundle replay &lt;bundle.zip&gt; --dry-run</code></div>' +
        '</div>' +
      '</div>';
    if (!steps.length) {
      document.getElementById("content").innerHTML = header + '<div class="empty">当前会话未捕获到可重放的写操作或门禁调用</div>';
      return;
    }
    const table = '<div class="card"><table><thead><tr>' +
      '<th>#</th><th>类型</th><th>角色</th><th>端点 / 工具</th><th>可重放</th><th>基线结果</th><th>参数摘要</th>' +
      '</tr></thead><tbody>' +
      steps.map(function (st) {
        const bodyStr = st.body ? JSON.stringify(st.body) : "";
        return '<tr>' +
          '<td class="mono">' + esc(st.step) + '</td>' +
          '<td><span class="badge ' + (st.kind === "mutate" ? "warn" : "info") + '">' + esc(st.kind === "mutate" ? "写操作" : "校验门禁") + '</span></td>' +
          '<td class="mono">' + esc(st.role) + '</td>' +
          '<td class="mono">' + esc(st.method + " " + st.endpoint) + (st.tool_name ? '<div style="color:var(--fg-faint);font-size:10.5px;">tool: ' + esc(st.tool_name) + '</div>' : '') + '</td>' +
          '<td>' + (st.replayable ? '<span class="badge ok">可重放</span>' : '<span class="badge">跳过: ' + esc(st.skip_reason || "—") + '</span>') + '</td>' +
          '<td class="mono">' + (st.expected_ok ? "ok" : "fail") + (st.expected_verdict ? " / " + esc(st.expected_verdict) : "") + '</td>' +
          '<td>' + (bodyStr ? '<details><summary>' + bodyStr.length + ' chars</summary><pre>' + esc(bodyStr.slice(0, 2000)) + '</pre></details>' : "—") + '</td>' +
        '</tr>';
      }).join("") + '</tbody></table></div>';
    document.getElementById("content").innerHTML = header + table;
  }

  function renderRepro() {
    const rc = DATA.reproCase || {};
    const prompts = rc.initial_prompts || [];
    const ph = rc.prompt_hashes || {};
    const html =
      '<div class="card" style="margin-bottom:12px;">' +
        '<h3 style="margin:0 0 8px;font-size:14px;">初始需求 Prompt（用例输入）</h3>' +
        (prompts.length ? prompts.map(function (p) {
          return '<div style="margin-bottom:8px;"><span class="badge accent">' + esc(p.role) + '</span> <span class="ev-ts">' + esc(p.ts) + '</span><pre>' + esc(p.text) + '</pre></div>';
        }).join("") : '<div class="empty">未提取到初始用户输入</div>') +
      '</div>' +
      '<div class="card" style="margin-bottom:12px;">' +
        '<h3 style="margin:0 0 8px;font-size:14px;">提示词模板 SHA-256 指纹</h3>' +
        '<pre>' + esc(JSON.stringify(ph, null, 2)) + '</pre>' +
      '</div>' +
      '<div class="card">' +
        '<h3 style="margin:0 0 8px;font-size:14px;">环境与脱敏配置指纹（manifest.environment）</h3>' +
        '<pre>' + esc(JSON.stringify(M.environment || {}, null, 2)) + '</pre>' +
      '</div>';
    document.getElementById("content").innerHTML = html;
  }

  function renderMedia() {
    const items = DATA.mediaPreviews || [];
    if (!items.length) {
      document.getElementById("content").innerHTML = '<div class="empty">当前归档未包含渲染图或图片证据</div>';
      return;
    }
    document.getElementById("content").innerHTML =
      '<div class="media-grid">' +
      items.map(function (m) {
        const src = m.dataUri || m.path;
        return '<div class="media-card">' +
          '<img src="' + esc(src) + '" alt="' + esc(m.label) + '" loading="lazy" />' +
          '<div class="media-meta"><strong>' + esc(m.label) + '</strong><div class="mono">' + esc(m.path) + ' · ' + Math.round((m.bytes || 0) / 1024) + ' KB</div></div>' +
        '</div>';
      }).join("") +
      '</div>';
  }

  function renderContent() {
    if (activeTab === "timeline") renderTimeline();
    else if (activeTab === "sessions") renderSessions();
    else if (activeTab === "replay") renderReplay();
    else if (activeTab === "repro") renderRepro();
    else renderMedia();
  }

  renderTabs();
  renderContent();
})();
</script>
</body>
</html>`;
}
