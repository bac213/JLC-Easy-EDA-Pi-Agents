#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { tsImport } from 'tsx/esm/api';
import { componentDiff, referenceChain, snapshotCode, topologyCode, placementCode, placementTopologyCode } from './pcb-snapshot.mjs';

import { analyzeTopology } from './pcb-topology.mjs';

const help = `M2c/M3a · 只读 PCB 画布探针（不切页、不改选区、不写工程）
用法: bun run probe:pcb [选项]
  --list           列出可用的可视会话 ID，不读取画布
  --session ID     指定会话；多个窗口时必填
  --net            单选带网络的直线/圆弧时读取同网线、弧、过孔
  --topology       核对选区焊盘网表，列出同网邻居及候选 IC 分组
  --pad-bounds     附带焊盘包围盒和来源（包含 --ir）
  --ir             M3a 全板器件、焊盘中心及过孔（加 --json 输出完整 IR）
  --components     批量读取器件位姿，按 ID 对比相邻有效样本
  --watch N        连续采样 N 次 (1–600，默认 1)
  --interval MS    上一次完成后再等待的毫秒数 (500–60000，默认 1000)
  --json           JSONL 输出（含本地工程标识和选区数据，不自动存盘）`;

function integer(value, min, max, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  return n;
}

function describe(p) {
  const label = `${p.ref || p.type}#${p.id}`;
  if (p.type === 'Component') return `${label} (${p.x},${p.y}) 旋转=${p.rotation} 层=${p.layer} 锁定=${p.locked}`;
  if (p.start) return `${label} ${p.net || '无网络'} ${p.start} → ${p.end} 层=${p.layer} 宽=${p.width}`;
  return label;
}

function printTopology({ boardCount, parts, nets, anchors, candidates, unresolved }) {
  console.log(`选区 ${parts.length}/${boardCount} 件 · ${parts.reduce((n, c) => n + c.pads.length, 0)} 个焊盘 · ${nets.length} 个非空网络`);
  for (const p of parts) {
    const pins = p.pads.map(pin => `${pin.num}:${pin.net || '未分配'}`).join(' ');
    console.log([p.ref || p.id, p.value, p.mpn, p.supplierId, p.footprint, pins].filter(v => v != null).join(' | '));
  }
  for (const a of anchors) {
    const refs = candidates.filter(p => p.anchorId === a.id).map(p => p.ref || p.id);
    console.log(`${a.ref} 直连候选: ${refs.join(', ') || '无'}`);
  }
  console.log(`未归属: ${unresolved.map(p => p.ref || p.id).join(', ') || '无'}`);
  for (const n of nets.filter(n => n.external.length)) {
    const refs = [...new Set(n.external.map(p => p.ref || p.id))];
    console.log(`选区外 ${n.name}: ${refs.length <= 8 ? refs.join(', ') : `${refs.length} 件`}`);
  }
}

function printSample(row) {
  const prefix = `[${row.index}] ${row.ms}ms`;
  if (row.status !== 'ok') {
    const hints = {
      not_pcb: `当前文档类型=${row.documentType}，请在嘉立创中激活 PCB 画布后重试。`,
      target_changed: '画布身份变化或缺失，停止采样。',
      target_mismatch: '当前 PCB 与文档身份不符，停止采样。',
      selection_changed: '采样期间选区不一致，已丢弃。',
    };
    console.log(prefix, row.status, hints[row.status]);
    return;
  }
  const parts = [`选中 ${row.selection.length}`, ...row.selection.slice(0, 3).map(describe)];
  if (row.mouse) parts.push(`鼠标 (${row.mouse.x},${row.mouse.y})`);
  if (row.componentCount !== undefined) parts.push(`器件 ${row.componentCount}`);
  if (row.routes) parts.push(`同网图元 ${row.routes.length}`, row.chain ? `端点链 ${row.chain.length} 点` : '不能确定单一路径');
  if (row.warnings.length) parts.push(`不可用: ${row.warnings.join(', ')}`);
  if (row.diff) {
    const { added, removed, changed } = row.diff;
    parts.push(`ID 新增 ${added.length} 消失 ${removed.length} 状态变化 ${changed.length}`);
    for (const pair of changed.slice(0, 3)) parts.push(`${describe(pair.before)} → ${describe(pair.after)}`);
  }
  console.log(prefix, parts.join(' | '));
  if (row.ir) {
    const { components, vias, selectedIds, placementHash } = row.ir;
    const pads = components.reduce((sum, c) => sum + c.pads.length, 0);
    console.log(`M3a ${placementHash.slice(0, 12)} | components=${components.length} pads=${pads} vias=${vias.length} (embedded=${vias.filter(v => v.ownerId).length})`);
    for (const c of components.filter(c => selectedIds.includes(c.id)).slice(0, 5)) {
      console.log(`${c.ref} | (${c.xNm / 1e6}, ${c.yNm / 1e6}) mm | ${c.rotationDeg} deg | layer=${c.layer} | pads=${c.pads.length}`);
    }
  }
  if (row.padBounds) {
    const local = row.padBounds.filter(b => b.source === 'shape').length;
    console.log(`Pad AABB | shape=${local} official=${row.padBounds.length - local}`);
  }
  if (row.topology) printTopology(row.topology);
}

async function run(cli, opts, count, interval) {
  const sessions = (await cli.callCliCommand('session.list', {}, 6000))
    .filter(s => s.sessionId && !s.headless && s.status === 'alive');
  const ids = sessions.map(s => s.sessionId);
  if (opts.list) {
    console.log(opts.json ? JSON.stringify({ sessions: ids }) : `可视会话: ${ids.join(', ') || '无'}`);
    return;
  }
  if (!ids.length) throw new Error('没有活动的可视会话，请打开嘉立创 PCB 文档。');
  const session = opts.session ?? (ids.length === 1 ? ids[0] : null);
  if (!ids.includes(session)) throw new Error(`请用 --session 选择一个可视会话：${ids.join(', ')}`);
  if (!opts.json) console.log(`M2c/M3a 只读 · session=${session} · 坐标为 API 原值 · 采样 ${count} 次`);

  const bounds = opts['pad-bounds'] ? await tsImport('../src/pcb/placementBounds.ts', import.meta.url) : null;
  const timeout = bounds ? 20000 : 6000;
  const ir = (opts.ir || bounds) ? await tsImport('../src/pcb/placementIr.ts', import.meta.url) : null;
  const code = ir ? (opts.topology ? placementTopologyCode : placementCode) : (opts.topology ? topologyCode : snapshotCode);
  let target, previous;
  const times = [];
  for (let index = 1; index <= count; index++) {
    if (index > 1) await sleep(interval);
    const start = performance.now();
    // Deliberately bypass evalScript's fallback to another session after disconnect.
    const data = await cli.callCliCommand('invoke', {
      session, code, timeout,
      args: { target, padBounds: !!bounds, components: !!opts.components, net: !!opts.net },
    }, timeout);
    const ms = Math.round(performance.now() - start);
    if (!data?.status) throw new Error('未收到有效采样结果');
    const { components, placement, ...sample } = data;
    const row = { index, session, ms, ...sample };
    target ??= data.target;
    if (data.status === 'ok') {
      if (ir) row.ir = ir.buildPlacementIr(data.target, data.selection, placement);
      if (bounds) row.padBounds = bounds.buildPadBounds(row.ir, placement);
      if (opts.topology) {
        if (data.topology) row.topology = analyzeTopology(data.topology);
        else process.exitCode = 2;
      }
      times.push(ms);
      if (data.routes) row.chain = referenceChain(data.routes);
      if (components) {
        row.componentCount = components.length;
        if (previous) row.diff = componentDiff(previous, components);
      }
      previous = components;
    } else previous = undefined;
    if (opts.json) console.log(JSON.stringify(row));
    else printSample(row);
    if (!['ok', 'selection_changed'].includes(data.status)) {
      process.exitCode = 2;
      break;
    }
  }
  if (times.length && count > 1) {
    times.sort((a, b) => a - b);
    const p = q => times[Math.ceil(times.length * q) - 1];
    const summary = { valid: times.length, p50Ms: p(0.5), p95Ms: p(0.95), maxMs: times.at(-1) };
    console.log(opts.json ? JSON.stringify({ summary }) : `有效 ${summary.valid} 次 · MCP 往返 P50 ${summary.p50Ms}ms / P95 ${summary.p95Ms}ms / 最大 ${summary.maxMs}ms`);
  }
  if (!times.length) process.exitCode = 2;
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, list: { type: 'boolean' }, session: { type: 'string' },
    'pad-bounds': { type: 'boolean' }, ir: { type: 'boolean' }, topology: { type: 'boolean' }, net: { type: 'boolean' }, components: { type: 'boolean' }, json: { type: 'boolean' },
    watch: { type: 'string', default: '1' }, interval: { type: 'string', default: '1000' },
  } });
  if (values.help) return console.log(help);
  const count = integer(values.watch, 1, 600, '--watch');
  const interval = integer(values.interval, 500, 60_000, '--interval');
  const { CliMcpTransport } = await tsImport('../src/bridge/cliTransport.ts', import.meta.url);
  const cli = new CliMcpTransport();
  try { await run(cli, values, count, interval); }
  finally { cli.dispose(); }
}

main().catch(error => {
  console.error('PCB 探针停止:', error.message);
  process.exitCode = 1;
});
