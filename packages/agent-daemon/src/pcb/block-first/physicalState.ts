import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModuleBlock } from '../moduleBlock.js';
import { normalizeRefKey as refKey, type PcbPatch } from '../pcbPatch.js';
import type { Scene } from '../scene.js';
import { digest } from './routingMetrics.js';
import { physicalSource, ownership, type Assignment, type PhysicalOrder } from './physicalPlan.js';
import { parsePackConnections, type PackConnection } from './packConnectivity.js';

// A candidate is an overlay. Original pcb-blocks/*.json remain available for
// rollback, and a reader can never see one half of a promoted pair.
export type InterfaceTrial = {
  stamp: string;
  tracks: NonNullable<PcbPatch['addTracks']>;
  vias: NonNullable<PcbPatch['addVias']>;
  checksum: string;
};
export type PhysicalVersion = {
  source: string;
  assignments: Assignment[];
  orders: PhysicalOrder[];
  blocks: ModuleBlock[];
  changed: string[];
  required: PackConnection[];
  trial?: InterfaceTrial;
};
export type PlanState = {
  revision: string;
  draft?: PhysicalVersion;
  active?: PhysicalVersion;
  previous?: PhysicalVersion;
};
const file = (ws:string)=>path.join(ws,'.eda-agent','pcb-physical-plan.json');
export const selected = (s:PlanState)=>s.draft ?? s.active;
export const newRevision = ()=>randomUUID();
export function readPhysical(ws?:string):PlanState {
  if (!ws || !fs.existsSync(file(ws))) return {revision:'legacy'};
  const state=JSON.parse(fs.readFileSync(file(ws),'utf8')) as PlanState;
  if (!state?.revision || typeof state.revision!=='string') throw new Error('物理分组记录缺少版本');
  return state;
}

function acquireFileLock(lockPath: string, staleMs = 60_000): number {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch { /* ignore */ }
      return fd;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      throw new Error('并发写入锁占用中，请稍后重试 (' + path.basename(lockPath) + ')');
    }
  }
  throw new Error('并发写入锁占用中，请稍后重试 (' + path.basename(lockPath) + ')');
}

function renameSyncResilient(temp: string, target: string, payload: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
      // Brief synchronous pause for transient Windows Defender / NTFS lock
      const until = Date.now() + (attempt + 1) * 15;
      while (Date.now() < until) { /* spin */ }
    }
  }
  try {
    fs.writeFileSync(target, payload, 'utf8');
    return;
  } catch {
    throw lastErr;
  }
}

export function writePhysical(ws:string, before:PlanState, next:PlanState) {
  const target=file(ws);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const temp=target+'.'+randomUUID()+'.tmp';
  // The daemon does not yield between compare and rename. Serialize competing
  // processes too, without treating a lock as permission to overwrite a draft.
  const lock=target+'.lock';
  const fd=acquireFileLock(lock);
  try {
    if (digest(readPhysical(ws))!==digest(before)) throw new Error('物理分组已变化，请重新读取');
    const serialized = JSON.stringify(next);
    fs.writeFileSync(temp, serialized, 'utf8');
    renameSyncResilient(temp, target, serialized);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock,{force:true});
    fs.rmSync(temp,{force:true});
  }
  return target;
}

export function planStatus(state: PlanState) {
  const version=selected(state);
  if (!version) return {phase:'legacy',plan_revision:null};
  return {
    phase:state.draft?'draft':'active',plan_revision:state.revision,
    changed:version.changed,required_nets:version.required.map(r=>r.net),
    assignments:version.assignments, orders:version.orders,
    pending:version.assignments.filter(g=>!version.blocks.some(b=>refKey(b.blockId)===refKey(g.id))).map(g=>g.id),
  };
}

export function requireRevision(state:PlanState, revision:unknown) {
  if (selected(state) ? revision!==state.revision : revision!==undefined && revision!==null) {
    throw new Error('物理分组版本已失效或缺失，请读取 action=list 并使用当前 plan_revision');
  }
}

export function checkSource(ws:string,state:PlanState,scene:Scene,locks:string[]) {
  const v=selected(state);
  if (v && v.source!==physicalSource(ws,scene,locks)) throw new Error('网表、封装、锁或约束已变化，请回退物理分组并重新规划');
}

export function checkRefs(expected:string[], actual:string[]) {
  if (JSON.stringify([...expected].map(refKey).sort())!==JSON.stringify(actual.map(refKey).sort())) {
    throw new Error('物理分组成员不一致，禁止漏件、重件、跨块取件或沿用旧变体');
  }
}
export function checkBlock(version:PhysicalVersion,block:ModuleBlock) {
  const group=version.assignments.find(g=>refKey(g.id)===refKey(block.blockId));
  if (!group) throw new Error('该块不在物理分组中 '+block.blockId);
  checkRefs(group.refs,block.refs);
  if (!block.variants.some(v=>v.variantId===block.activeVariantId)) throw new Error('没有有效的成块变体');
  for (const v of block.variants) checkRefs(group.refs,v.partsRel.map(p=>p.ref));
}

export function workingBlocks(version:PhysicalVersion) {
  ownership(version.assignments);
  const built=new Set<string>();
  for (const b of version.blocks) {
    checkBlock(version,b);
    const bk = refKey(b.blockId);
    if (built.has(bk)) throw new Error('重复物理块 '+b.blockId);
    built.add(bk);
  }
  return version.blocks;
}

export function beginPhysical(state:PlanState,ws:string,source:string,assignments:Assignment[],changed:string[],
  blocks:ModuleBlock[],required:PackConnection[],orders:PhysicalOrder[]) {
  if (state.draft) throw new Error('已有分组草案，请先完成验收或回退');
  ownership(assignments);
  const draft:PhysicalVersion={source,assignments,orders,changed,required:parsePackConnections(required),blocks:[]};
  const changedKeys = new Set(changed.map(refKey));
  // Unrelated blocks can be reused only with exactly matching membership.
  for (const block of blocks) {
    const bk = refKey(block.blockId);
    if (changedKeys.has(bk) || !assignments.some(g=>refKey(g.id)===bk)) continue;
    checkBlock(draft,block);
    draft.blocks.push(block);
  }
  workingBlocks(draft);
  const next={...state,revision:newRevision(),draft};
  writePhysical(ws,state,next);
  return planStatus(next);
}

export function commitPhysical(ws:string, state:PlanState, required:PackConnection[], trial?:InterfaceTrial) {
  if (!state.draft || workingBlocks(state.draft).length!==state.draft.assignments.length) throw new Error('分组草案尚未全部成块');
  const active={...state.draft,required:mergePromises(state.draft.required,required),trial};
  const next={revision:newRevision(),previous:state.active,active};
  writePhysical(ws,state,next);
  return next;
}

export function rollbackPhysical(ws:string,state:PlanState,revision:unknown) {
  requireRevision(state,revision);
  if (!selected(state)) throw new Error('没有可回退的物理分组');
  const next=state.draft ? {...state,revision:newRevision(),draft:undefined}
    : {revision:newRevision(),active:state.previous};
  writePhysical(ws,state,next);
  return planStatus(next);
}

// Merge overlapping terminal promises instead of dropping either one. An
// explicit request may add groups but may not weaken a mandatory interface.
function normPinKey(raw: string): string {
  const s = raw.trim();
  const dot = s.lastIndexOf('.');
  return dot > 0 ? refKey(s.slice(0, dot)) + s.slice(dot) : s;
}
export function mergePromises(base:PackConnection[], extra:PackConnection[]) {
  const groups = base.map(g=>({net:g.net.trim(),pins:g.pins.map(normPinKey)}));
  for (const {net: rawNet,pins} of extra) {
    const net = rawNet.trim();
    const merged=new Set(pins.map(normPinKey));
    for (let i=groups.length-1;i>=0;i--) {
      const g=groups[i];
      if (g.net!==net || !g.pins.some(p=>merged.has(p))) continue;
      for (const pin of g.pins) merged.add(pin);
      groups.splice(i,1);
    }
    groups.push({net,pins:[...merged].sort()});
  }
  return parsePackConnections(groups);
}
