/**
 * Offline Video Storyboard & Paced Screen-Recording Script Exporter (`eda-video-script/v1`).
 *
 * Consumes a verified `eda-audit-bundle/v1` ZIP archive (pure Bun, zero external deps)
 * and produces a creator-ready shooting & editing kit:
 *   - `storyboard.md`     — Chinese chapter breakdown, error/recovery highlights & narration cues
 *   - `replay-shots.json` — structured machine-readable shot list for editors/overlays
 *   - `subtitles.srt`     — auto-timed subtitle track synced to shot durations
 *   - `player.html`       — standalone offline dark-theme HUD / B-roll frame player
 *   - `replay-run.ps1`    — Windows PowerShell multi-act live replay launcher (env secret only)
 *   - `replay-run.sh`     — POSIX shell multi-act live replay launcher (env secret only)
 *   - `media/`            — extracted PNG/JPG frames referenced by the storyboard (optional)
 */

import fs from 'node:fs';
import path from 'node:path';

export const VIDEO_SCRIPT_SCHEMA = 'eda-video-script/v1';

const DEFAULT_SKIP_ENDPOINTS = [
  '/api/knowledge/lessons/feedback',
  '/api/workflow/task-status',
  '/api/eda/lib/inspect',
];

const ROLE_LABELS = {
  orchestrator: 'SCH 总编排',
  selection: '器件选型',
  library: '建库专员',
  script: 'SCH 画图',
  audit: 'SCH 终审',
  pcb_handoff: 'PCB 交接',
  pcb_floorplan: 'PCB 编排',
  pcb_layout: 'PCB 局部布局',
  pcb_review: 'PCB 终审',
  pcb_silkscreen: 'PCB 丝印美工',
  human_ui: '控制台操作',
  general: '通用调试',
};

const ROLE_COLORS = {
  orchestrator: '#7c8cff',
  selection: '#f5b942',
  library: '#42d3b5',
  script: '#34d399',
  audit: '#38bdf8',
  pcb_handoff: '#94a3b8',
  pcb_floorplan: '#818cf8',
  pcb_layout: '#a78bfa',
  pcb_review: '#fbbf24',
  pcb_silkscreen: '#22d3ee',
  general: '#cbd5e1',
};

const ENDPOINT_LABELS = {
  '/api/workflow/plan': '写入/更新工程计划 plan.yaml',
  '/api/workflow/artifact': '提交模块产物与设计文档',
  '/api/workflow/task-status': '更新任务状态',
  '/api/eda/lib/inspect': '核验器件库引脚与封装',
  '/api/eda/sch/block-commit': '原理图成块提交落盘',
  '/api/eda/sch/place': '摆放原理图器件',
  '/api/eda/sch/connect': '连接原理图导线/旗标',
  '/api/eda/sch/edit': '修改原理图图元/属性',
  '/api/eda/sch/audit': '原理图蓝图静态审计',
  '/api/eda/sch/electrical-verify': '物理电气参数验算',
  '/api/eda/inspect/netlist': '回读实时跨页网表',
  '/api/eda/inspect/drc': '运行官方 DRC 检查',
  '/api/eda/inspect/render': '抓取画布渲染图',
  '/api/eda/pcb/constraints': '写入 PCB 工程约束',
  '/api/eda/pcb/tools/run': '执行 PCB 布局/布线/丝印工具',
  '/api/eda/pcb/patch': '应用 PCB 增量补丁',
  '/api/eda/pcb/dfm': '运行嘉立创 DFM 检查',
  '/api/eda/pcb/simulate': '运行实板后仿真 SI/PI',
  '/api/eda/pcb/review/contract': '更新 PCB 双轨评审契约',
  '/api/eda/pcb/review/submit': '提交 PCB 终审签收单',
  '/api/knowledge/lessons/feedback': '反馈经验卡命中结果',
};

function safeJson(entries, entryPath) {
  const buf = entries.get(entryPath);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function safeJsonl(entries, entryPath) {
  const buf = entries.get(entryPath);
  if (!buf) return [];
  const lines = buf.toString('utf8').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line gracefully
    }
  }
  return out;
}

function roleLabel(role) {
  return ROLE_LABELS[role] || role || '未知角色';
}

function roleColor(role) {
  return ROLE_COLORS[role] || '#94a3b8';
}

function endpointLabel(ep) {
  if (!ep) return '操作';
  if (ENDPOINT_LABELS[ep]) return ENDPOINT_LABELS[ep];
  const tail = String(ep).split('/').filter(Boolean).slice(-2).join('/');
  return tail || String(ep);
}

function cleanSnippet(text, maxLen = 96) {
  const s = String(text ?? '')
    .replace(/[A-Za-z]:[\\/][^'"\s]*[\\/]workspaces[\\/][0-9a-f]{24,}[\\/]?/gi, '<workspace>/')
    .replace(/\/[^'"\s]*\/workspaces\/[0-9a-f]{24,}\/?/gi, '<workspace>/')
    .replace(/\s+/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}m${s}s`;
}

function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const r = clamped % 1000;
  return (
    String(h).padStart(2, '0') +
    ':' +
    String(m).padStart(2, '0') +
    ':' +
    String(s).padStart(2, '0') +
    ',' +
    String(r).padStart(3, '0')
  );
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function escapePsSingle(value) {
  return String(value ?? '').replace(/'/g, "''");
}

function escapeShSingle(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}

function describeToolAction(ev) {
  if (ev.kind === 'cot_circuit_breaker') {
    return `触发思考熔断：${cleanSnippet(ev.text, 80) || '自动收敛续跑'}`;
  }
  if (ev.kind === 'compaction') {
    return '触发上下文压缩（Compaction）';
  }
  if (ev.kind === 'daemon_op') {
    const label = endpointLabel(ev.endpoint);
    if (ev.isError) return `${label}（失败 HTTP ${ev.status ?? '?'}）`;
    return label;
  }
  const tool = ev.toolName || 'tool';
  if (ev.isError) {
    const err = cleanSnippet(ev.resultPreview, 64);
    return `${tool} 报错${err ? `：${err}` : ''}`;
  }
  return tool;
}

function detectReplayStepLabel(step) {
  const base = endpointLabel(step.endpoint);
  const body = step.body && typeof step.body === 'object' ? step.body : null;
  if (step.endpoint === '/api/eda/pcb/tools/run') {
    const toolId = typeof body?.tool_id === 'string' ? body.tool_id : typeof body?.tool === 'string' ? body.tool : '';
    if (toolId) return `PCB 工具 ${toolId}`;
  }
  if (step.endpoint === '/api/workflow/artifact' && typeof body?.moduleId === 'string') {
    return `提交 ${body.moduleId} 产物`;
  }
  if (step.endpoint === '/api/eda/sch/block-commit' && typeof body?.blockId === 'string') {
    return `原理图成块 ${body.blockId}`;
  }
  if (step.endpoint === '/api/eda/pcb/review/submit' && typeof body?.verdict === 'string') {
    return `PCB 终审提交（${body.verdict}）`;
  }
  return base;
}

function findNearestMedia(timeline, targetTsMs, sessionId, role, usedMediaCounts) {
  if (!timeline.length) return null;
  const maxWindowMs = 5 * 60 * 1000;
  let best = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const ev of timeline) {
    if (!Array.isArray(ev.mediaRefs) || ev.mediaRefs.length === 0) continue;
    const evTs = Number(ev.tsMs ?? Date.parse(ev.ts || ''));
    if (!Number.isFinite(evTs) || !Number.isFinite(targetTsMs)) continue;
    const delta = Math.abs(evTs - targetTsMs);
    if (delta > maxWindowMs) continue;
    let penalty = delta;
    if (sessionId && ev.sessionId !== sessionId) penalty += 120_000;
    if (role && ev.role !== role) penalty += 180_000;
    const candidate = ev.mediaRefs[0];
    penalty += (usedMediaCounts.get(candidate) || 0) * 60_000;
    if (penalty < bestScore) {
      bestScore = penalty;
      best = candidate;
    }
  }
  return best;
}

function buildRecoverySet(timeline) {
  const recoveredSeqs = new Set();
  const lastErrByKey = new Map();
  for (const ev of timeline) {
    if (ev.kind !== 'tool_result' && ev.kind !== 'daemon_op') continue;
    const key = `${ev.sessionId || ''}|${ev.toolName || ev.endpoint || ''}`;
    if (!key.endsWith('|')) {
      if (ev.isError) {
        lastErrByKey.set(key, ev);
      } else if (lastErrByKey.has(key)) {
        const errEv = lastErrByKey.get(key);
        recoveredSeqs.add(errEv.seq);
        recoveredSeqs.add(ev.seq);
        lastErrByKey.delete(key);
      }
    }
  }
  return recoveredSeqs;
}

/**
 * Build a complete `eda-video-script/v1` structure from already-loaded ZIP entries.
 */
export function buildVideoScriptFromEntries(entries, verification, options = {}) {
  const delayMs = Math.max(0, Math.round(Number(options.delayMs ?? 150)));
  const errorHoldMs = Math.max(0, Math.round(Number(options.errorHoldMs ?? 800)));
  const timeoutMs = Math.max(1000, Math.round(Number(options.timeoutMs ?? 180000)));
  const canvasOnly = Boolean(options.canvasOnly);
  const includeVerify = Boolean(options.includeVerify);
  const skipEndpoints = new Set(
    options.skipEndpoints !== undefined
      ? options.skipEndpoints
      : DEFAULT_SKIP_ENDPOINTS,
  );

  const manifest = safeJson(entries, 'manifest.json') || {};
  const plan = safeJson(entries, 'operations/replay-plan.json') || { steps: [] };
  const tree = safeJson(entries, 'sessions/tree.json');
  const timeline = safeJsonl(entries, 'timeline.jsonl');

  const sessionMap = new Map();
  if (Array.isArray(tree)) {
    for (const node of tree) {
      if (node?.sessionId) sessionMap.set(node.sessionId, node);
    }
  }

  // Filter replayable steps for video recording scripts
  const recordedSteps = [];
  for (let i = 0; i < (plan.steps || []).length; i++) {
    const s = plan.steps[i];
    const stepNum = s.step ?? i + 1;
    const endpoint = String(s.endpoint || '');
    if (!s.replayable) continue;
    if (!includeVerify && s.kind === 'verify_gate') continue;
    if (skipEndpoints.has(endpoint)) continue;
    const tsMs = Number.isFinite(Date.parse(s.ts || '')) ? Date.parse(s.ts) : null;
    recordedSteps.push({
      step: stepNum,
      kind: s.kind || 'unknown',
      category: s.category || null,
      session_id: s.session_id || null,
      role: s.role || 'general',
      model: (s.session_id && sessionMap.get(s.session_id)?.primaryModel) || null,
      module_id: s.module_id || null,
      method: String(s.method || 'POST').toUpperCase(),
      endpoint,
      label: detectReplayStepLabel(s),
      expected_ok: typeof s.expected_ok === 'boolean' ? s.expected_ok : null,
      expected_verdict: s.expected_verdict ?? null,
      ts: s.ts || null,
      ts_ms: tsMs,
      hold_ms: s.expected_ok === false ? delayMs + errorHoldMs : delayMs,
    });
  }

  // Group into cohesive chapters (acts) by consecutive (session_id, role)
  const chapters = [];
  for (const s of recordedSteps) {
    const prev = chapters[chapters.length - 1];
    if (!prev || prev.session_id !== s.session_id || prev.role !== s.role) {
      const node = s.session_id ? sessionMap.get(s.session_id) : null;
      chapters.push({
        act: chapters.length + 1,
        session_id: s.session_id,
        session_name: node?.name || `${roleLabel(s.role)} (${s.session_id || 'n/a'})`,
        role: s.role,
        role_label: roleLabel(s.role),
        role_color: roleColor(s.role),
        domain: node?.designDomain || (String(s.role).startsWith('pcb_') ? 'pcb' : 'sch'),
        model: node?.primaryModel || null,
        from_step: s.step,
        to_step: s.step,
        step_count: 1,
        error_count: s.expected_ok === false ? 1 : 0,
        est_duration_ms: s.hold_ms,
        key_frame: null,
        narration: '',
        steps: [s],
      });
    } else {
      prev.to_step = s.step;
      prev.step_count += 1;
      if (s.expected_ok === false) prev.error_count += 1;
      prev.est_duration_ms += s.hold_ms;
      prev.steps.push(s);
    }
  }

  // Assign nearest media frame to chapters & build highlights (mistakes, breakers, compactions, recoveries, visual milestones)
  const recoveredSeqs = buildRecoverySet(timeline);
  const usedMediaCounts = new Map();
  const referencedMedia = new Set();

  for (const ch of chapters) {
    const midStep = ch.steps[Math.floor(ch.steps.length / 2)];
    const candidateTs = midStep?.ts_ms ?? ch.steps[0]?.ts_ms;
    const frame = candidateTs
      ? findNearestMedia(timeline, candidateTs, ch.session_id, ch.role, usedMediaCounts)
      : null;
    if (frame && entries.has(frame)) {
      ch.key_frame = frame;
      referencedMedia.add(frame);
      usedMediaCounts.set(frame, (usedMediaCounts.get(frame) || 0) + 1);
    }
    const modelPart = ch.model ? `由 ${ch.model} 接管` : '';
    const errPart = ch.error_count > 0 ? `，途中踩坑 ${ch.error_count} 次` : '';
    ch.narration = `第 ${ch.act} 幕（${ch.role_label}）${modelPart ? `：${modelPart}` : ''}，共 ${ch.step_count} 步操作${errPart}。`;
  }

  const highlights = [];
  let lastMilestoneFrame = null;
  for (const ev of timeline) {
    const isBreaker = ev.kind === 'cot_circuit_breaker';
    const isCompaction = ev.kind === 'compaction';
    const isToolErr = (ev.kind === 'tool_result' || ev.kind === 'daemon_op') && Boolean(ev.isError);
    const isRecovery = (ev.kind === 'tool_result' || ev.kind === 'daemon_op') && !ev.isError && recoveredSeqs.has(ev.seq);
    const hasNewMedia = Array.isArray(ev.mediaRefs) && ev.mediaRefs.length > 0 && entries.has(ev.mediaRefs[0]) && ev.mediaRefs[0] !== lastMilestoneFrame;
    const isMilestoneMedia = hasNewMedia && /^(eda_render_schematic|eda_pcb_block_build|eda_pcb_block_pack|eda_pcb_patch|eda_pcb_tool_run|eda_lib_inspect)$/.test(String(ev.toolName || ''));

    if (!isBreaker && !isCompaction && !isToolErr && !isRecovery && !isMilestoneMedia) continue;

    let tag = 'progress';
    let badge = '画面推进';
    if (isBreaker) {
      tag = 'breaker';
      badge = '思考熔断';
    } else if (isCompaction) {
      tag = 'compaction';
      badge = '上下文压缩';
    } else if (isToolErr) {
      tag = recoveredSeqs.has(ev.seq) ? 'error_recovered' : 'error';
      badge = recoveredSeqs.has(ev.seq) ? '踩坑(后已自愈)' : '报错';
    } else if (isRecovery) {
      tag = 'recovered';
      badge = '自愈恢复';
    }

    const evTsMs = Number.isFinite(Number(ev.tsMs))
      ? Number(ev.tsMs)
      : Number.isFinite(Date.parse(ev.ts || ''))
        ? Date.parse(ev.ts)
        : null;
    const media = hasNewMedia
      ? ev.mediaRefs[0]
      : evTsMs
        ? findNearestMedia(timeline, evTsMs, ev.sessionId, ev.role, usedMediaCounts)
        : null;
    const validMedia = media && entries.has(media) ? media : null;
    if (validMedia) {
      referencedMedia.add(validMedia);
      if (tag === 'progress') {
        lastMilestoneFrame = validMedia;
      }
    }

    const node = ev.sessionId ? sessionMap.get(ev.sessionId) : null;
    const holdMs = isBreaker || isToolErr ? Math.max(2200, errorHoldMs + 1000) : isRecovery ? 1800 : 1400;

    // Limit pure milestone frames so highlight reel stays punchy while keeping all errors/breakers/recoveries
    if (tag === 'progress') {
      const progressCount = highlights.filter((h) => h.tag === 'progress').length;
      if (progressCount >= 40) continue;
    }

    highlights.push({
      id: highlights.length + 1,
      seq: ev.seq ?? null,
      ts: ev.ts || null,
      session_id: ev.sessionId || null,
      session_name: node?.name || ev.sessionName || null,
      role: ev.role || 'general',
      role_label: roleLabel(ev.role || 'general'),
      role_color: roleColor(ev.role || 'general'),
      model: node?.primaryModel || null,
      tag,
      badge,
      is_dramatic: tag !== 'progress',
      title: describeToolAction(ev),
      detail: cleanSnippet(ev.resultPreview || ev.text || ev.argsPreview || '', 140),
      media_ref: validMedia,
      hold_ms: holdMs,
    });
  }

  // Build auto-timed SRT subtitle cues from highlights (falling back to chapters if empty)
  const cues = [];
  let cursorMs = 0;
  const projectTitle = manifest.project?.name || verification.bundle_id || 'EDA Project';
  const introDur = 2500;
  cues.push({
    index: 1,
    start_ms: cursorMs,
    end_ms: cursorMs + introDur,
    text: `${projectTitle} · 审计包重放（${recordedSteps.length} 步关键操作）`,
  });
  cursorMs += introDur;

  const cueSource = highlights.length > 0 ? highlights : chapters.map((ch) => ({
    badge: `第 ${ch.act} 幕`,
    role_label: ch.role_label,
    model: ch.model,
    title: ch.narration,
    hold_ms: Math.min(4000, Math.max(1800, ch.est_duration_ms)),
  }));

  for (const item of cueSource) {
    const dur = Math.max(1000, Number(item.hold_ms || 1500));
    const head = `[${item.badge} · ${item.role_label}${item.model ? ` / ${item.model}` : ''}]`;
    cues.push({
      index: cues.length + 1,
      start_ms: cursorMs,
      end_ms: cursorMs + dur,
      text: `${head}\n${cleanSnippet(item.title, 72)}`,
    });
    cursorMs += dur;
  }

  const totalReplayEstMs = recordedSteps.reduce((acc, s) => acc + s.hold_ms, 0);
  const summary = manifest.summary || {};

  // Strip nested `steps` arrays from top-level chapter objects in exported JSON so file stays lean
  const chaptersCompact = chapters.map(({ steps: _steps, ...rest }) => rest);

  return {
    schema: VIDEO_SCRIPT_SCHEMA,
    generated_at: new Date().toISOString(),
    bundle_id: verification.bundle_id || manifest.bundle_id || null,
    bundle_valid: Boolean(verification.valid),
    ledger_tail_hash: verification.ledger?.tail_hash || null,
    ledger_entry_count: verification.ledger?.entry_count || 0,
    project: {
      name: projectTitle,
      domain: manifest.project?.domain || 'mixed',
      cwd: manifest.project?.cwd || plan.project_cwd || null,
    },
    kpi: {
      sessions_count: manifest.sessions_count || (Array.isArray(tree) ? tree.length : 0),
      assistant_turns: summary.assistantTurns ?? 0,
      total_tokens: summary.totalTokens ?? 0,
      cache_hit_rate: summary.cacheHitRate ?? 0,
      cost_total: summary.costTotal ?? 0,
      duration_ms: summary.durationMs ?? 0,
      tool_calls: summary.toolCalls ?? 0,
      tool_hard_errors: summary.toolHardErrors ?? 0,
      tool_soft_errors: summary.toolSoftErrors ?? 0,
      tool_success_rate: summary.toolSuccessRate ?? 0,
      circuit_breaker_count: summary.circuitBreakerCount ?? 0,
      compaction_count: summary.compactionCount ?? 0,
    },
    verdicts: manifest.verdicts || {},
    recording: {
      delay_ms: delayMs,
      error_hold_ms: errorHoldMs,
      timeout_ms: timeoutMs,
      canvas_only: canvasOnly,
      include_verify: includeVerify,
      skip_endpoints: [...skipEndpoints],
      total_replay_steps: recordedSteps.length,
      estimated_live_duration_ms: totalReplayEstMs,
      estimated_reel_duration_ms: cursorMs,
    },
    referenced_media: [...referencedMedia].sort(),
    chapters: chaptersCompact,
    highlights,
    steps: recordedSteps,
    subtitles: cues,
  };
}

export function renderStoryboardMarkdown(script) {
  const kpi = script.kpi;
  const verdictPairs = Object.entries(script.verdicts || {})
    .map(([k, v]) => `\`${k}: ${String(v).toUpperCase()}\``)
    .join(' · ') || '（无）';

  const lines = [
    `# 视频分镜与重放脚本：${script.project.name}`,
    '',
    `> **来源审计包**：\`${script.bundle_id ?? 'unknown'}\`（校验：\`${script.bundle_valid ? 'VALID' : 'UNVERIFIED'}\` · 台账 \`${script.ledger_entry_count}\` 条哈希链 \`${String(script.ledger_tail_hash ?? '').slice(0, 16)}…\`）`,
    `> **一键画布重放**：运行本目录 \`./replay-run.ps1\`（Windows）或 \`./replay-run.sh\`（macOS/Linux）；**离线画中画 / B-roll 播放器**：直接双击打开 \`player.html\`；**剪辑字幕轨**：直接导入 \`subtitles.srt\`。`,
    '',
    '## 一、片头 / 结尾 KPI 数据卡（源自防篡改审计包）',
    '',
    '| 指标 | 实测值 |',
    '|---|---|',
    `| 会话 / 轮次 / 原耗时 | \`${kpi.sessions_count}\` 会话 / \`${kpi.assistant_turns}\` 轮 / \`${formatDurationShort(kpi.duration_ms)}\` |`,
    `| Token 总消耗 / 缓存命中 | \`${Number(kpi.total_tokens || 0).toLocaleString('en-US')}\` / \`${((kpi.cache_hit_rate || 0) * 100).toFixed(1)}%\` |`,
    `| 工具调用 / 成功率 | \`${kpi.tool_calls}\` 次 / \`${((kpi.tool_success_rate || 0) * 100).toFixed(1)}%\`（硬错 \`${kpi.tool_hard_errors}\` · 软败 \`${kpi.tool_soft_errors}\`） |`,
    `| 32k/流式熔断 / 压缩 | \`${kpi.circuit_breaker_count}\` 次 / \`${kpi.compaction_count}\` 次 |`,
    `| API 等效计价 | \`$${Number(kpi.cost_total || 0).toFixed(4)}\` |`,
    `| 校验闸门结论 | ${verdictPairs} |`,
    `| 浓缩重放参数 | \`${script.recording.total_replay_steps}\` 步（单步 \`${script.recording.delay_ms}ms\`，报错定格 \`+${script.recording.error_hold_ms}ms\`，预估实机录屏 \`${formatDurationShort(script.recording.estimated_live_duration_ms)}\`） |`,
    '',
    '## 二、分幕录屏脚本（可按幕分条 OBS 录屏）',
    '',
    '| 幕 | 阶段 / 角色 | 模型 | 步数区间 | 步数 | 踩坑 | 预估时长 | 关键帧 |',
    '|---:|---|---|---|---:|---:|---:|---|',
  ];

  for (const ch of script.chapters) {
    const frameCell = ch.key_frame ? `[图](./${ch.key_frame})` : '—';
    lines.push(
      `| ${ch.act} | **${escapeMdCell(ch.role_label)}** (\`${ch.role}\`) | \`${escapeMdCell(ch.model || '—')}\` | \`${ch.from_step}–${ch.to_step}\` | ${ch.step_count} | ${ch.error_count} | ${formatDurationShort(ch.est_duration_ms)} | ${frameCell} |`,
    );
  }

  lines.push('', '### 各幕解说提词', '');
  for (const ch of script.chapters) {
    lines.push(`- **第 ${ch.act} 幕 · ${ch.role_label}**：${ch.narration}`);
  }

  const dramatic = script.highlights.filter((h) => h.is_dramatic);
  lines.push('', `## 三、高光与「犯错 → 排查 → 自愈」剪辑穿插清单（共 ${dramatic.length} 条）`, '');
  if (dramatic.length === 0) {
    lines.push('- （本审计包未记录报错、熔断或压缩事件）');
  } else {
    lines.push('| # | 标记 | 角色 / 模型 | 事件摘要 | 实拍帧 |');
    lines.push('|---:|---|---|---|---|');
    for (const h of dramatic) {
      const frameCell = h.media_ref ? `[图](./${h.media_ref})` : '—';
      lines.push(
        `| ${h.id} | \`${h.badge}\` | ${escapeMdCell(h.role_label)}${h.model ? ` / \`${escapeMdCell(h.model)}\`` : ''} | ${escapeMdCell(h.title)} | ${frameCell} |`,
      );
    }
  }

  lines.push(
    '',
    '## 四、录屏命令速查',
    '',
    '```powershell',
    '# 设置临时控制密钥（切勿提交进 Git！）',
    '$env:EDA_CONTROL_SECRET = "<your-daemon-control-secret>"',
    '# 一键按幕集中重放（先 -DryRun 预演，确认后再真机录屏）',
    '.\\replay-run.ps1 -DryRun',
    '.\\replay-run.ps1 -TargetCwd "<sandbox-project-dir>"',
    '# 单独补录第 3 幕（比如失败自愈特写）',
    '.\\replay-run.ps1 -Act 3 -DelayMs 650 -TargetCwd "<sandbox-project-dir>"',
    '```',
    '',
  );

  return lines.join('\n');
}

export function renderSubtitlesSrt(script) {
  return (
    script.subtitles
      .map((cue) => `${cue.index}\n${formatSrtTime(cue.start_ms)} --> ${formatSrtTime(cue.end_ms)}\n${cue.text}\n`)
      .join('\n') + '\n'
  );
}

export function renderReplayPowerShell(script, bundleFilePath) {
  const actCases = script.chapters
    .map(
      (ch) =>
        `  @{ Act = ${ch.act}; Label = '${escapePsSingle(`${ch.role_label} (${ch.role})`)}'; From = ${ch.from_step}; To = ${ch.to_step} }`,
    )
    .join(",\n");
  const skipCsv = script.recording.skip_endpoints.join(',');
  const bundleLiteral = escapePsSingle(bundleFilePath);
  const onlyMutateFlag = script.recording.include_verify ? '' : "'--only-mutate', ";
  const canvasOnlyFlag = script.recording.canvas_only ? "'--canvas-only', " : '';

  return `\uFEFF# Auto-generated paced replay launcher (${VIDEO_SCRIPT_SCHEMA})
# Bundle ID: ${script.bundle_id ?? 'unknown'}
# Security: Reads control secret strictly from $env:EDA_CONTROL_SECRET (never hardcoded).
param(
  [string]$BundlePath = '${bundleLiteral}',
  [string]$DaemonUrl = 'http://127.0.0.1:49620',
  [string]$TargetCwd = '',
  [int]$DelayMs = ${script.recording.delay_ms},
  [int]$ErrorHoldMs = ${script.recording.error_hold_ms},
  [int]$TimeoutMs = ${script.recording.timeout_ms},
  [int]$Act = 0,
  [switch]$CanvasOnly,
  [switch]$DryRun,
  [string]$EventsOut = '.\\replay-events.jsonl'
)

$ErrorActionPreference = 'Stop'
if (-not $DryRun -and [string]::IsNullOrWhiteSpace($env:EDA_CONTROL_SECRET)) {
  throw 'Missing $env:EDA_CONTROL_SECRET. Set it in your shell before running live replay.'
}
if ($EventsOut -and (Test-Path -LiteralPath $EventsOut)) {
  Remove-Item -LiteralPath $EventsOut -Force
}

$Acts = @(
${actCases}
)

$selected = if ($Act -gt 0) { $Acts | Where-Object { $_.Act -eq $Act } } else { $Acts }
if (-not $selected) {
  throw "No matching act found for -Act $Act"
}

foreach ($a in $selected) {
  Write-Host ("=== Act {0}: {1} (steps {2}-{3}) ===" -f $a.Act, $a.Label, $a.From, $a.To) -ForegroundColor Cyan
  $cmdArgs = @('run', 'audit:bundle', 'replay', $BundlePath, ${onlyMutateFlag}${canvasOnlyFlag}'--from-step', "$($a.From)", '--to-step', "$($a.To)", '--delay-ms', "$DelayMs", '--error-hold-ms', "$ErrorHoldMs", '--timeout-ms', "$TimeoutMs", '--daemon', $DaemonUrl, '--events-out', $EventsOut)
  if ($CanvasOnly -and ($cmdArgs -notcontains '--canvas-only')) {
    $cmdArgs += '--canvas-only'
  }
  if ('${escapePsSingle(skipCsv)}') {
    $cmdArgs += @('--skip-endpoints', '${escapePsSingle(skipCsv)}')
  }
  if ($TargetCwd) {
    $cmdArgs += @('--target-cwd', $TargetCwd)
  }
  if ($DryRun) {
    $cmdArgs += '--dry-run'
  } else {
    $cmdArgs += '--live'
  }
  & bun @cmdArgs
  if ($LASTEXITCODE -ne 0) {
    Write-Warning ("Act {0} exited with code {1}" -f $a.Act, $LASTEXITCODE)
  }
}
`;
}

export function renderReplayBash(script, bundleFilePath) {
  const actLines = script.chapters
    .map(
      (ch) =>
        `  run_act ${ch.act} ${escapeShSingle(`${ch.role_label} (${ch.role})`)} ${ch.from_step} ${ch.to_step}`,
    )
    .join('\n');
  const skipCsv = script.recording.skip_endpoints.join(',');
  const onlyMutateArg = script.recording.include_verify ? '' : '--only-mutate ';
  const canvasOnlyArg = script.recording.canvas_only ? '--canvas-only ' : '';

  return `#!/usr/bin/env bash
# Auto-generated paced replay launcher (${VIDEO_SCRIPT_SCHEMA})
# Bundle ID: ${script.bundle_id ?? 'unknown'}
# Security: Reads control secret strictly from $EDA_CONTROL_SECRET (never hardcoded).
set -euo pipefail

if [[ -z "\${BUNDLE_PATH:-}" ]]; then BUNDLE_PATH=${escapeShSingle(bundleFilePath)}; fi
DAEMON_URL="\${DAEMON_URL:-http://127.0.0.1:49620}"
TARGET_CWD="\${TARGET_CWD:-}"
DELAY_MS="\${DELAY_MS:-${script.recording.delay_ms}}"
ERROR_HOLD_MS="\${ERROR_HOLD_MS:-${script.recording.error_hold_ms}}"
TIMEOUT_MS="\${TIMEOUT_MS:-${script.recording.timeout_ms}}"
ACT="\${ACT:-0}"
CANVAS_ONLY="\${CANVAS_ONLY:-0}"
DRY_RUN="\${DRY_RUN:-0}"
EVENTS_OUT="\${EVENTS_OUT:-./replay-events.jsonl}"

if [[ "$DRY_RUN" != "1" && -z "\${EDA_CONTROL_SECRET:-}" ]]; then
  echo "Error: EDA_CONTROL_SECRET is required for live replay" >&2
  exit 1
fi
rm -f -- "$EVENTS_OUT"

run_act() {
  local num="$1" label="$2" from_step="$3" to_step="$4"
  if [[ "$ACT" != "0" && "$ACT" != "$num" ]]; then return 0; fi
  echo "=== Act $num: $label (steps $from_step-$to_step) ==="
  local args=(run audit:bundle replay "$BUNDLE_PATH" ${onlyMutateArg}${canvasOnlyArg}--from-step "$from_step" --to-step "$to_step" --delay-ms "$DELAY_MS" --error-hold-ms "$ERROR_HOLD_MS" --timeout-ms "$TIMEOUT_MS" --daemon "$DAEMON_URL" --events-out "$EVENTS_OUT")
  if [[ "$CANVAS_ONLY" == "1" ]]; then args+=(--canvas-only); fi
  if [[ -n ${escapeShSingle(skipCsv)} ]]; then args+=(--skip-endpoints ${escapeShSingle(skipCsv)}); fi
  if [[ -n "$TARGET_CWD" ]]; then args+=(--target-cwd "$TARGET_CWD"); fi
  if [[ "$DRY_RUN" == "1" ]]; then args+=(--dry-run); else args+=(--live); fi
  bun "\${args[@]}"
}

${actLines}
`;
}

export function renderPlayerHtml(script) {
  const embedded = escapeJsonForScript({
    project: script.project,
    bundle_id: script.bundle_id,
    bundle_valid: script.bundle_valid,
    kpi: script.kpi,
    verdicts: script.verdicts,
    chapters: script.chapters,
    highlights: script.highlights,
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>审计分镜回放 · ${String(script.project.name || 'EDA').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}</title>
<style>
  :root { color-scheme: dark; --bg: #0b0f17; --card: #131a26; --border: #243044; --text: #e6edf7; --muted: #8ea0ba; --accent: #38bdf8; --err: #f87171; --warn: #fbbf24; --ok: #34d399; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); display: grid; grid-template-rows: auto 1fr auto; height: 100vh; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--border); background: #0f1520; }
  header h1 { margin: 0; font-size: 15px; font-weight: 600; }
  .kpi { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--muted); }
  .kpi span b { color: var(--text); font-weight: 600; }
  main { display: grid; grid-template-columns: 280px 1fr; min-height: 0; }
  aside { border-right: 1px solid var(--border); overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; background: #0e141f; }
  .chapter-btn { width: 100%; text-align: left; background: var(--card); border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 8px 10px; cursor: pointer; font-size: 12px; }
  .chapter-btn:hover { border-color: var(--accent); }
  .chapter-btn.active { border-color: var(--accent); background: #162235; }
  .chapter-meta { display: flex; justify-content: space-between; color: var(--muted); font-size: 11px; margin-top: 3px; }
  section.stage { display: flex; flex-direction: column; padding: 14px 18px; gap: 10px; min-height: 0; }
  .viewport { flex: 1; background: #070a10; border: 1px solid var(--border); border-radius: 10px; display: flex; align-items: center; justify-content: center; overflow: hidden; position: relative; min-height: 0; }
  .viewport img { max-width: 100%; max-height: 100%; object-fit: contain; }
  .empty-card { max-width: 560px; padding: 20px; border-radius: 10px; background: var(--card); border: 1px solid var(--border); color: var(--muted); text-align: center; font-size: 14px; line-height: 1.6; white-space: pre-wrap; }
  .hud-caption { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; display: flex; flex-direction: column; gap: 4px; }
  .hud-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: #1f2a3d; color: var(--text); }
  .badge.error, .badge.breaker { background: rgba(248,113,113,.2); color: var(--err); }
  .badge.error_recovered, .badge.compaction { background: rgba(251,191,36,.18); color: var(--warn); }
  .badge.recovered { background: rgba(52,211,153,.18); color: var(--ok); }
  .title { font-size: 14px; font-weight: 600; }
  .detail { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  footer { display: flex; align-items: center; gap: 10px; padding: 10px 18px; border-top: 1px solid var(--border); background: #0f1520; }
  button.ctrl, select.ctrl { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 12px; cursor: pointer; }
  button.ctrl:hover { border-color: var(--accent); }
  button.ctrl.on { background: #163047; border-color: var(--accent); color: var(--accent); }
  input[type=range] { flex: 1; accent-color: var(--accent); }
  .counter { font-size: 12px; color: var(--muted); min-width: 72px; text-align: right; }
</style>
</head>
<body>
<header>
  <h1 id="projTitle"></h1>
  <div class="kpi" id="kpiBar"></div>
</header>
<main>
  <aside id="chapterList"></aside>
  <section class="stage">
    <div class="viewport" id="viewport"></div>
    <div class="hud-caption">
      <div class="hud-row">
        <span class="badge" id="tagBadge"></span>
        <span class="badge" id="roleBadge"></span>
        <span class="detail" id="modelBadge"></span>
      </div>
      <div class="title" id="shotTitle"></div>
      <div class="detail" id="shotDetail"></div>
    </div>
  </section>
</main>
<footer>
  <button class="ctrl" id="prevBtn">上一帧</button>
  <button class="ctrl on" id="playBtn">播放</button>
  <button class="ctrl" id="nextBtn">下一帧</button>
  <select class="ctrl" id="speedSel">
    <option value="0.5">0.5x</option>
    <option value="1" selected>1x</option>
    <option value="2">2x</option>
    <option value="4">4x</option>
    <option value="8">8x</option>
  </select>
  <button class="ctrl" id="dramaBtn">仅看踩坑/高光</button>
  <input type="range" id="scrubber" min="0" max="0" value="0" />
  <span class="counter" id="counter">0 / 0</span>
</footer>
<script id="videoData" type="application/json">${embedded}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById('videoData').textContent);
  document.getElementById('projTitle').textContent = (data.project.name || 'EDA') + ' · 分镜回放 HUD';
  const kpiBar = document.getElementById('kpiBar');
  const kpis = [
    ['会话', String(data.kpi.sessions_count || 0)],
    ['轮次', String(data.kpi.assistant_turns || 0)],
    ['Token', ((data.kpi.total_tokens || 0) / 1e6).toFixed(1) + 'M'],
    ['成功率', ((data.kpi.tool_success_rate || 0) * 100).toFixed(1) + '%'],
    ['费用', '$' + Number(data.kpi.cost_total || 0).toFixed(2)],
    ['验真', data.bundle_valid ? 'VALID' : 'UNVERIFIED'],
  ];
  for (const [k, v] of kpis) {
    const s = document.createElement('span');
    s.textContent = k + ' ';
    const b = document.createElement('b');
    b.textContent = v;
    s.appendChild(b);
    kpiBar.appendChild(s);
  }

  let dramaOnly = false;
  let playing = false;
  let timer = null;
  let idx = 0;

  const listEl = document.getElementById('chapterList');
  const viewportEl = document.getElementById('viewport');
  const tagBadge = document.getElementById('tagBadge');
  const roleBadge = document.getElementById('roleBadge');
  const modelBadge = document.getElementById('modelBadge');
  const titleEl = document.getElementById('shotTitle');
  const detailEl = document.getElementById('shotDetail');
  const scrubber = document.getElementById('scrubber');
  const counterEl = document.getElementById('counter');
  const playBtn = document.getElementById('playBtn');
  const speedSel = document.getElementById('speedSel');
  const dramaBtn = document.getElementById('dramaBtn');

  const baseFrames = (data.highlights && data.highlights.length > 0)
    ? data.highlights
    : (data.chapters || []).map((ch, i) => ({
        id: i + 1,
        session_id: ch.session_id,
        role: ch.role,
        role_label: ch.role_label,
        role_color: ch.role_color,
        model: ch.model,
        tag: ch.error_count > 0 ? 'error' : 'progress',
        badge: '第 ' + ch.act + ' 幕',
        is_dramatic: ch.error_count > 0,
        title: ch.narration,
        detail: '步数 ' + ch.from_step + '-' + ch.to_step,
        media_ref: ch.key_frame,
        hold_ms: 2000,
      }));

  function currentFrames() {
    return dramaOnly ? baseFrames.filter(f => f.is_dramatic) : baseFrames;
  }

  function renderChapters(activeSessionId) {
    listEl.textContent = '';
    for (const ch of (data.chapters || [])) {
      const btn = document.createElement('button');
      btn.className = 'chapter-btn' + (ch.session_id === activeSessionId ? ' active' : '');
      const top = document.createElement('div');
      top.textContent = '第 ' + ch.act + ' 幕 · ' + ch.role_label;
      top.style.color = ch.role_color || '#e6edf7';
      const meta = document.createElement('div');
      meta.className = 'chapter-meta';
      const left = document.createElement('span');
      left.textContent = ch.model ? ch.model.split('/').pop() : '—';
      const right = document.createElement('span');
      right.textContent = ch.from_step + '-' + ch.to_step + (ch.error_count ? ' · 坑' + ch.error_count : '');
      meta.appendChild(left);
      meta.appendChild(right);
      btn.appendChild(top);
      btn.appendChild(meta);
      btn.onclick = () => {
        const frames = currentFrames();
        const pos = frames.findIndex(f => f.session_id === ch.session_id);
        if (pos >= 0) {
          idx = pos;
          render();
        }
      };
      listEl.appendChild(btn);
    }
  }

  function scheduleNext() {
    clearTimeout(timer);
    if (!playing) return;
    const frames = currentFrames();
    if (!frames.length) return;
    const speed = Math.max(0.25, Number(speedSel.value) || 1);
    const wait = Math.max(200, Math.round((frames[idx].hold_ms || 1400) / speed));
    timer = setTimeout(() => {
      idx = (idx + 1) % frames.length;
      render();
      scheduleNext();
    }, wait);
  }

  function render() {
    const frames = currentFrames();
    scrubber.max = String(Math.max(0, frames.length - 1));
    if (!frames.length) {
      viewportEl.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'empty-card';
      empty.textContent = dramaOnly ? '当前没有踩坑/熔断/压缩事件，切回全部帧查看。' : '暂无可回放帧。';
      viewportEl.appendChild(empty);
      counterEl.textContent = '0 / 0';
      return;
    }
    if (idx >= frames.length) idx = frames.length - 1;
    if (idx < 0) idx = 0;
    const f = frames[idx];
    scrubber.value = String(idx);
    counterEl.textContent = (idx + 1) + ' / ' + frames.length;

    tagBadge.className = 'badge ' + (f.tag || 'progress');
    tagBadge.textContent = f.badge || '帧';
    roleBadge.textContent = f.role_label || f.role || '';
    roleBadge.style.color = f.role_color || '#e6edf7';
    modelBadge.textContent = f.model || '';
    titleEl.textContent = f.title || '';
    detailEl.textContent = f.detail || '';

    viewportEl.textContent = '';
    if (f.media_ref) {
      const img = document.createElement('img');
      img.src = './' + f.media_ref;
      img.alt = f.title || 'frame';
      viewportEl.appendChild(img);
    } else {
      const card = document.createElement('div');
      card.className = 'empty-card';
      card.textContent = (f.title || '') + (f.detail ? '\\n\\n' + f.detail : '');
      viewportEl.appendChild(card);
    }
    renderChapters(f.session_id);
  }

  playBtn.onclick = () => {
    playing = !playing;
    playBtn.textContent = playing ? '暂停' : '播放';
    playBtn.classList.toggle('on', !playing);
    scheduleNext();
  };
  document.getElementById('prevBtn').onclick = () => { idx = Math.max(0, idx - 1); render(); if (playing) scheduleNext(); };
  document.getElementById('nextBtn').onclick = () => { const n = currentFrames().length; idx = n ? (idx + 1) % n : 0; render(); if (playing) scheduleNext(); };
  scrubber.oninput = () => { idx = Number(scrubber.value) || 0; render(); if (playing) scheduleNext(); };
  speedSel.onchange = () => { if (playing) scheduleNext(); };
  dramaBtn.onclick = () => { dramaOnly = !dramaOnly; dramaBtn.classList.toggle('on', dramaOnly); idx = 0; render(); if (playing) scheduleNext(); };
  document.addEventListener('keydown', (e) => {
    if (e.key === ' ') { e.preventDefault(); playBtn.click(); }
    if (e.key === 'ArrowRight') document.getElementById('nextBtn').click();
    if (e.key === 'ArrowLeft') document.getElementById('prevBtn').click();
  });
  render();
})();
</script>
</body>
</html>
`;
}

/**
 * Full end-to-end exporter invoked by `audit-bundle.mjs video-script`.
 */
export function exportVideoScriptFromLoaded(entries, verification, bundleRef, options = {}) {
  const outDir = options.outDir ? path.resolve(options.outDir) : null;
  const skipMedia = Boolean(options.skipMedia);

  const script = buildVideoScriptFromEntries(entries, verification, options);
  const filesWritten = [];

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const relativeBundle = bundleRef
      ? path.isAbsolute(bundleRef)
        ? bundleRef
        : path.resolve(bundleRef)
      : 'bundle.zip';

    const write = (rel, content) => {
      const full = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      filesWritten.push(rel);
    };

    write('replay-shots.json', `${JSON.stringify(script, null, 2)}\n`);
    write('storyboard.md', renderStoryboardMarkdown(script));
    write('subtitles.srt', renderSubtitlesSrt(script));
    write('player.html', renderPlayerHtml(script));
    write('replay-run.ps1', renderReplayPowerShell(script, relativeBundle));
    write('replay-run.sh', renderReplayBash(script, relativeBundle));

    let mediaExtracted = 0;
    if (!skipMedia) {
      for (const rel of script.referenced_media) {
        const buf = entries.get(rel);
        if (!buf) continue;
        const full = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, buf);
        mediaExtracted += 1;
      }
    }

    return {
      ok: true,
      exit_code: 0,
      schema: VIDEO_SCRIPT_SCHEMA,
      bundle_id: script.bundle_id,
      bundle_valid: script.bundle_valid,
      out_dir: outDir,
      files: filesWritten,
      media_extracted: mediaExtracted,
      summary: {
        chapters: script.chapters.length,
        highlights: script.highlights.length,
        dramatic_highlights: script.highlights.filter((h) => h.is_dramatic).length,
        replay_steps: script.recording.total_replay_steps,
        referenced_media: script.referenced_media.length,
        estimated_live_duration_ms: script.recording.estimated_live_duration_ms,
        estimated_reel_duration_ms: script.recording.estimated_reel_duration_ms,
      },
    };
  }

  return {
    ok: true,
    exit_code: 0,
    schema: VIDEO_SCRIPT_SCHEMA,
    bundle_id: script.bundle_id,
    bundle_valid: script.bundle_valid,
    out_dir: null,
    files: [],
    media_extracted: 0,
    summary: {
      chapters: script.chapters.length,
      highlights: script.highlights.length,
      dramatic_highlights: script.highlights.filter((h) => h.is_dramatic).length,
      replay_steps: script.recording.total_replay_steps,
      referenced_media: script.referenced_media.length,
      estimated_live_duration_ms: script.recording.estimated_live_duration_ms,
      estimated_reel_duration_ms: script.recording.estimated_reel_duration_ms,
    },
    script,
  };
}
