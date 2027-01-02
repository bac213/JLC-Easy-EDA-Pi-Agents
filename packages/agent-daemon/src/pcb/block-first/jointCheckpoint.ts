import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModuleBlockVariant, PlacedModuleBlock } from '../moduleBlock.js';
import type { BlockPartNudge } from '../blockSynthesizer.js';
import type { BlockMacroPackOptions } from '../blockMacroPacker.js';
import { digest } from './routingMetrics.js';
import type { PackConnection } from './packConnectivity.js';
import type { Copper, JointReport } from './jointEscape.js';
import type { PowerReturnSummary } from './powerReturnTrial.js';

// Immutable, sandbox-only. A checkpoint never grants authority to land.
export type JointCheckpointStage = 'power_done' | 'cross_block' | 'intra_block';

export type JointCheckpoint={
  epoch:string;
  stage?:JointCheckpointStage;
  parent_checkpoint_id?:string;
  power_checkpoint_id?:string;
  layout_fingerprint?:string;
  order_mode?:'signal_first'|'power_first';
  control?:{id:string;semantic:string;options:BlockMacroPackOptions};
  stamp:string;
  poses:(Pick<PlacedModuleBlock,'blockId'|'originXMm'|'originYMm'|'rotationDeg'> & {variantId?:string})[];
  bundles:{blockId:string;copper:Copper}[];
  power_bundles?:{blockId:string;copper:Copper}[];
  return_bundles?:{blockId:string;copper:Copper}[];
  power_return?:PowerReturnSummary;
  block_nudges?:Record<string,BlockPartNudge[]>;
  reshaped_variants?:Record<string,ModuleBlockVariant>;
  block_sides?:Record<string,1|2>;
  required:PackConnection[];
  report:JointReport;
};

const MAX_JOINT_CHECKPOINTS = 60;
const KEEP_JOINT_CHECKPOINTS = 40;

function pruneOldJointCheckpoints(dirPath: string, keepFile: string) {
  try {
    const entries = fs.readdirSync(dirPath)
      .filter((f) => /^je_[a-f0-9]{24}\.json$/.test(f))
      .map((f) => {
        const full = path.join(dirPath, f);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter((x): x is { full: string; mtime: number } => Boolean(x));
    if (entries.length <= MAX_JOINT_CHECKPOINTS) return;
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const item of entries.slice(KEEP_JOINT_CHECKPOINTS)) {
      if (item.full === keepFile) continue;
      fs.rmSync(item.full, { force: true });
    }
  } catch { /* best-effort pruning */ }
}

function file(ws:string,id:string) {
  if (!/^je_[a-f0-9]{24}$/.test(id)) throw new Error('无效的联合逃线记录编号');
  return path.join(ws,'.eda-agent','pcb-joint-escape',id+'.json');
}
export function saveJoint(ws:string,record:JointCheckpoint) {
  const id='je_'+digest(record);
  const target=file(ws,id);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const temp=target+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temp,JSON.stringify(record),'utf8');
    fs.renameSync(temp,target);
  } finally {fs.rmSync(temp,{force:true});}
  pruneOldJointCheckpoints(path.dirname(target), target);
  return id;
}
export function readJoint(ws:string,id:unknown,epoch:string):JointCheckpoint {
  if (typeof id!=='string') throw new Error('需要联合逃线记录编号');
  const record=JSON.parse(fs.readFileSync(file(ws,id),'utf8')) as JointCheckpoint;
  if (id!=='je_'+digest(record) || record.epoch!==epoch) throw new Error('联合逃线记录已变化或物理分组已过期');
  return record;
}

// Prefer the verified relative placement. Explicit changes still take
// precedence, and any difference in the compiled geometry invalidates reuse.
export function jointPoseOptions(record:JointCheckpoint,opts?:BlockMacroPackOptions):BlockMacroPackOptions {
  const merged = {...record.control?.options,...opts};
  return {
    ...merged,
    useMacroPrior:opts?.useMacroPrior ?? false,
    legalizeOnly:opts?.legalizeOnly ?? true,
    seedOriginsMm:{...Object.fromEntries(record.poses.map(p=>[p.blockId,{xMm:p.originXMm,yMm:p.originYMm}])),...opts?.seedOriginsMm},
    seedRotationsDeg:{...Object.fromEntries(record.poses.map(p=>[p.blockId,p.rotationDeg])),...opts?.seedRotationsDeg},
  };
}

export function withBundles(placed:PlacedModuleBlock[],bundles:JointCheckpoint['bundles']) {
  return placed.map(b=>{
    const extra=bundles.filter(t=>t.blockId===b.blockId);
    if (!extra.length) return b;
    return {...b,localTracksWorld:[...b.localTracksWorld,...extra.flatMap(t=>t.copper.addTracks)],
      localViasWorld:[...b.localViasWorld,...extra.flatMap(t=>t.copper.addVias)]};
  });
}

// A resumed attempt may add work. Omitting an unresolved net from the next
// batch never makes the previous request complete.
export function joinReports(prev:JointReport|undefined,next:JointReport):JointReport {
  if (!prev) return next;
  const requested=[...new Set([...prev.requested,...next.requested])];
  const nextRequested = new Set(next.requested);
  const nextVerifiedNets = new Set(next.verified.map(g => g.net));
  // Evict stale prev.verified entries if next explicitly re-requested the net and failed to verify it.
  const prevKept = prev.verified.filter(g => !nextRequested.has(g.net) || nextVerifiedNets.has(g.net));
  const groupKey = (g: PackConnection) => `${g.net}\0${[...g.pins].sort().join(',')}`;
  const verified=[...new Map([...prevKept,...next.verified].map(g=>[groupKey(g),g])).values()];
  const closed=new Set(verified.map(g=>g.net));
  const unverified=[...prev.unverified.filter(g=>!next.requested.includes(g.net)),...next.unverified]
    .filter(g=>!closed.has(g.net));
  const unfinished=requested.filter(n=>!closed.has(n)&&!unverified.some(g=>g.net===n));
  const deferred=[...new Set([...(prev.deferred_by_limit??[]).filter(n=>!next.requested.includes(n)),
    ...next.deferred_by_limit??[]])].filter(n=>unfinished.includes(n));
  const dedupBy = <T>(arr: T[], keyOf: (x: T) => string) => [...new Map(arr.map(x => [keyOf(x), x])).values()];
  const sealed = dedupBy([...prev.sealed, ...next.sealed], s => `${s.offender}\0${s.net}\0${s.pad ?? ''}`);
  const rejected = dedupBy(
    [...prev.rejected, ...next.rejected].filter(g => !closed.has(g.net)),
    r => `${r.net}\0${r.reason}`,
  );
  const windows = dedupBy([...prev.windows, ...next.windows], w => JSON.stringify([w.blocks, w.axis, w.line_mm]));
  const seams = dedupBy([...prev.seams, ...next.seams], s => JSON.stringify([s.blocks, s.axis, s.line_mm, s.center_mm]));
  const layers = [...new Set([...(prev.layers ?? []), ...(next.layers ?? [])])];
  return {...next,requested,verified,unfinished,unverified,
    deferred_by_limit:deferred,layers,
    status:closed.size===requested.length?'verified':closed.size?'partial':next.status,
    attempts:[...prev.attempts,...next.attempts],sealed,rejected,windows,seams,
    retained_connections:verified.reduce((n,g)=>n+g.pins.length-1,0),
    added_segments:prev.added_segments+next.added_segments,added_vias:prev.added_vias+next.added_vias};
}
