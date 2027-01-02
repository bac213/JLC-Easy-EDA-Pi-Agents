import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Scene} from '../scene.js';
import {resolveEffectiveDesignRules} from '../designRules.js';
import type {BlockMacroPackOptions,MacroPriorSummary} from '../blockMacroPacker.js';
import type {BlockPartNudge} from '../blockSynthesizer.js';
import type {ModuleBlock} from '../moduleBlock.js';
import {normalizeRefKey,validatePcbPatchOffline} from '../pcbPatch.js';
import {digest, routingStamp} from './routingMetrics.js';
import {checkPackConnectivity, type PackConnection} from './packConnectivity.js';
import type {DeliveryBatchSpec} from './engineeringLedger.js';
import type {JointCheckpointStage} from './jointCheckpoint.js';
import {parseJointOptions,type JointOptions,type JointReport} from './jointEscape.js';
import {mergePromises} from './physicalState.js';
import type {PowerReturnSummary} from './powerReturnTrial.js';
import {searchPlan,type CostSample} from './routingBudget.js';

export type OutlineProposal = {
  width: number;
  height: number;
  originX: number;
  originY: number;
  axis: 'x' | 'y' | 'both';
  kind: 'rect' | 'rounded_rect';
  cornerRadiusMm?: number;
  preserveHoles?: boolean;
};

export type OutlineComparison = {
  baseline: {
    width_mm: number;
    height_mm: number;
    area_mm2: number;
    kind?: 'rect' | 'rounded_rect';
    corner_radius_mm?: number;
    eligible: boolean;
    board_open?: number;
    signal_verified: number;
    power_open?: number;
    return_status?: string;
  };
  expanded: {
    width_mm: number;
    height_mm: number;
    area_mm2: number;
    area_delta_pct: number;
    kind?: 'rect' | 'rounded_rect';
    corner_radius_mm?: number;
    eligible: boolean;
    board_open?: number;
    signal_verified: number;
    power_open?: number;
    return_status?: string;
  };
  worth_expanding: boolean;
  requires_user_confirmation: true;
  summary: string;
};

export type GeometryChangesSummary = {
  displaced?: Array<{ blockId: string; ref: string; xMm: number; yMm: number; rotationDeg: number; reason?: string }>;
  reshaped?: {
    blockId: string;
    mode: string;
    variantId: string;
    before: { width: number; height: number };
    after: { width: number; height: number };
  };
};

export type IntraBlockPlan = {
  total_open_non_gnd: number;
  candidate_nets: string[];
  by_block: Array<{
    blockId: string;
    nets: string[];
    open_connections: number;
  }>;
};

export type LayoutMemoryBucket = {
  layout_fingerprint: string;
  power_checkpoint_id?: string;
  real_failures: Record<string, number>;
  timeout_skips: Record<string, number>;
};

type Config={
  joint:JointOptions;
  automatic?:boolean;
  autoRounds?:boolean;
  allow_geometry_actions?:boolean;
  allow_outline_compare?:boolean;
  allow_intra_block_takeover?:boolean;
  critical:string[];
  critical_power?:string[];
  limit:number;
  options:BlockMacroPackOptions;
  required:PackConnection[];
  block_ids:string[];
};
export type Plan={
  kind:string;
  stage?:JointCheckpointStage;
  joint:JointOptions;
  options:BlockMacroPackOptions;
  blocker_refs?:string[];
  block_nudges?:Record<string,BlockPartNudge[]>;
  reshape?:{blockId:string;preferredMode:'wider_street'|'taller'|'wider'};
  /** Double-sided whole-block side override (`1`=Top, `2`=Bottom), e.g. flipping battery holder block to Bottom. */
  block_sides?:Record<string,1|2>;
  outline_proposal?:OutlineProposal;
  /** V49: Reuse verified `power_done` checkpoint copper on the same layout, discarding squeezed signals. */
  rollback_to_checkpoint_id?:string;
  /** V49: Parent `cross_block` checkpoint when automatically taking over `route_intra_block`. */
  parent_checkpoint_id?:string;
  intra_block_nets?:string[];
  layout_fingerprint?:string;
};
export type Score={
  board_open:number; scope_open:number; scope_total:number;
  power_open?:number; power_trunk_open?:number; return_disconnected?:number;
  tight_gaps:number; open_span_mm:number; length_mm:number; vias:number; elapsed_ms:number;
};
type Trial={
  step:number; key:string; plan:Plan; score?:Score; eligible:boolean;
  stage?:JointCheckpointStage;
  checkpoint_id?:string;
  power_checkpoint_id?:string;
  parent_checkpoint_id?:string;
  layout_fingerprint?:string;
  order_mode?:'signal_first'|'power_first';
  cause:string; nets:string[]; unverified:string[];
  real_failed_nets?:string[];
  timeout_unattempted_nets?:string[];
  blockers:{pad?:string;offender:string;net:string}[];
  rotation?:{block:string;angle:number}; timed_out:boolean; boundary?:boolean;
  kept:boolean; delta?:number; detail?:string;
  wall_elapsed_ms?:number;
  costs?:CostSample[];
  macro?:MacroPriorSummary;
  power_return?:PowerReturnSummary;
  blocker_candidates?:string[];
  reshape_target?:{blockId:string;mode:'wider_street'|'taller'|'wider'};
  geometry_changes?:GeometryChangesSummary;
  outline_comparison?:OutlineComparison;
  intra_block_plan?:IntraBlockPlan;
  delivery_batches?:DeliveryBatchSpec[];
};
export type Control={
  id:string; snapshot:string; config:Config; history:Trial[]; best?:Trial;
  stalled:number; pending?:{id:string;until:number;plan:Plan};
  /** V49: Failure memory strictly keyed by layout_fingerprint — NEVER leaks priority nets across different layouts! */
  layout_memory?:Record<string,LayoutMemoryBucket>;
};

const sorted=(items:string[])=>[...new Set(items)].sort();
const stable=(o:unknown):unknown=>Array.isArray(o)?o.map(stable):o&&typeof o==='object'?
  Object.fromEntries(Object.entries(o).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)])):o;
const key=(o:unknown)=>digest(stable(o));

// Compare electrical/physical identity, not tab IDs or regenerated unprotected
// track IDs. Retain protected primitive identities, active editor rules, and exact drill geometry.
export function sandboxSnapshot(scene:Scene,blocks:ModuleBlock[],locks:string[],
  rules:{protectedPrimitiveIds?:readonly string[]},brief:unknown,netlist:unknown,epoch:string) {
  const protectedIds=new Set(rules.protectedPrimitiveIds);
  const protectedShapes=[...scene.obstacles,...scene.tracks??[],...scene.vias??[],...scene.pours??[]]
    .filter(o=>protectedIds.has(o.id)).map(o=>key(o)).sort();
  const parts=scene.parts.map(p=>key([p.ref,p.id,p.uniqueId,p.bounds,p.holes,
    p.pins.map(k=>[k.id,k.holeWidthNm,k.holeHeightNm,k.metallized])])).sort();
  const effRules = resolveEffectiveDesignRules(scene);
  return key([routingStamp(scene),scene.outlineMissing,effRules.rulesDigest,parts,protectedShapes,
    blocks.map(({createdAt, ...b})=>key(b)).sort(),sorted(locks),rules,brief,netlist,epoch]);
}

export function controlConfig(raw:unknown,joint:unknown,options:BlockMacroPackOptions,
  required:PackConnection[],block_ids:string[],input?:{scene:Scene;blocks:Pick<ModuleBlock,'blockId'|'refs'>[]}):Config {
  const request=raw as {
    max_trials?:number;
    critical_nets?:string[];
    critical_power_nets?:string[];
    allow_geometry_actions?:boolean;
    allow_outline_compare?:boolean;
    allow_intra_block_takeover?:boolean;
  };
  const parsed=parseJointOptions(joint);
  // Freeze the estimate before the first trial so all poses have the same
  // total ceiling. Feedback only redistributes time within that ceiling.
  const estimate=input?searchPlan(input.scene,input.blocks,parsed.nets,parsed).budget:undefined;
  const limit=request?.max_trials??(estimate?Math.min(6,3+Math.floor(estimate.estimated_ms/25000)):6);
  if (!Number.isInteger(limit)||limit<1||limit>9) throw new Error('max_trials 应为 1 至 9');
  const critical=request?.critical_nets??[];
  if (!Array.isArray(critical)||critical.some(n=>!parsed.nets.includes(n))) throw new Error('关键网必须属于本轮目标');
  const criticalPower=request?.critical_power_nets;
  if (criticalPower!==undefined && (!Array.isArray(criticalPower)||criticalPower.some(n=>typeof n!=='string'||!n.trim())))
    throw new Error('critical_power_nets 需要非空供电网名');
  const first=Object.fromEntries(Object.entries(parsed.first_nets??{}).map(([id,nets])=>{
    if (!block_ids.includes(id)) throw new Error('首批网络指定了未参与比较的块 '+id);
    return [id,sorted(nets)];
  }));
  return {...(estimate && parsed.budget_ms===undefined?{automatic:true}:{}),
    ...(estimate && request?.max_trials===undefined?{autoRounds:true}:{}),
    ...(request?.allow_geometry_actions!==undefined?{allow_geometry_actions:request.allow_geometry_actions}:{}),
    ...(request?.allow_outline_compare!==undefined?{allow_outline_compare:request.allow_outline_compare}:{}),
    ...(request?.allow_intra_block_takeover!==undefined?{allow_intra_block_takeover:request.allow_intra_block_takeover}:{}),
    ...(criticalPower?.length?{critical_power:sorted(criticalPower)}:{}),
    joint:{...parsed,nets:sorted(parsed.nets),window:parsed.window??0,budget_ms:parsed.budget_ms??estimate?.estimated_ms??30000,
    first_nets:first,layers:parsed.layers?[...new Set(parsed.layers)].sort((a,b)=>a-b):undefined},
    critical:sorted(critical),limit,options,required:required.map(g=>({net:g.net,pins:sorted(g.pins)}))
      .sort((a,b)=>a.pins[0].localeCompare(b.pins[0])),block_ids};
}

export function createControl(snapshot:string,config:Config):Control {
  return {id:'rc_'+key([snapshot,config]),snapshot,config,history:[],stalled:0,layout_memory:{}};
}

function file(ws:string,id:string) {
  if (!/^rc_[a-f0-9]{24}$/.test(id)) throw new Error('无效的沙箱控制器编号');
  return path.join(ws,'.eda-agent','pcb-routing-control',id+'.json');
}
export function loadControl(ws:string,id:string,initial?:Control):Control {
  const target=file(ws,id);
  if (!fs.existsSync(target)&&initial) return initial;
  const c=JSON.parse(fs.readFileSync(target,'utf8')) as Control;
  if (c.id!==id || createControl(c.snapshot,c.config).id!==id || !Array.isArray(c.history))
    throw new Error('沙箱比较记录与输入不一致');
  return c;
}
const MAX_CONTROL_RECORDS = 60;
const KEEP_CONTROL_RECORDS = 40;

function acquireControlLock(lockPath: string, staleMs = 60_000): number {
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
      throw new Error('该沙箱比较写入锁占用中，请稍后重试');
    }
  }
  throw new Error('该沙箱比较写入锁占用中，请稍后重试');
}

function pruneOldControls(dirPath: string, keepFile: string) {
  try {
    const entries = fs.readdirSync(dirPath)
      .filter((n) => /^rc_[a-f0-9]{24}\.json$/.test(n))
      .map((n) => {
        const full = path.join(dirPath, n);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter((x): x is { full: string; mtime: number } => Boolean(x));
    if (entries.length <= MAX_CONTROL_RECORDS) return;
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const item of entries.slice(KEEP_CONTROL_RECORDS)) {
      if (item.full === keepFile) continue;
      fs.rmSync(item.full, { force: true });
    }
  } catch { /* best-effort pruning */ }
}

function writeControl(ws:string,prev:Control,next:Control) {
  const dest=file(ws,prev.id);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  const lock=dest+'.lock',temp=dest+'.'+randomUUID()+'.tmp';
  const fd=acquireControlLock(lock);
  try {
    const disk=loadControl(ws,prev.id,createControl(prev.snapshot,prev.config));
    if (key(disk)!==key(prev)) throw new Error('该比较已在其他会话推进，请重新读取');
    fs.writeFileSync(temp,JSON.stringify(next),'utf8');
    fs.renameSync(temp,dest);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp,{force:true});fs.rmSync(lock,{force:true});
  }
  pruneOldControls(path.dirname(dest), dest);
  return next;
}

export type NextTrialContext = {
  board?: Scene['board'];
  outlineMissing?: boolean;
  boardOutlineKind?: string;
  boardPolygon?: Scene['boardPolygon'];
  boardHoles?: Scene['boardHoles'];
  assemblySides?: 'single_top' | 'double_sided';
  backsideCandidates?: Array<{ blockId: string; priority: 'high' | 'medium'; freeTopMm2: number }>;
};

function estimateCornerRadiusMm(
  board: Scene['board'],
  boardOutlineKind?: string,
  boardPolygon?: Scene['boardPolygon'],
): number | undefined {
  if (boardOutlineKind !== 'rounded_rect') return undefined;
  const curW = (board.maxXNm - board.minXNm) / 1e6;
  const curH = (board.maxYNm - board.minYNm) / 1e6;
  const maxR = Math.min(curW, curH) * 0.4;
  if (boardPolygon && boardPolygon.length >= 8) {
    const epsNm = 20_000;
    const edgeInsets: number[] = [];
    for (const pt of boardPolygon) {
      const onBottom = Math.abs(pt.yNm - board.minYNm) <= epsNm;
      const onTop = Math.abs(pt.yNm - board.maxYNm) <= epsNm;
      if (onBottom || onTop) {
        const dxLeft = (pt.xNm - board.minXNm) / 1e6;
        const dxRight = (board.maxXNm - pt.xNm) / 1e6;
        const inset = Math.min(dxLeft, dxRight);
        if (inset > 0.15 && inset <= maxR) edgeInsets.push(inset);
      }
    }
    if (edgeInsets.length > 0) {
      const r = Math.min(...edgeInsets);
      return Math.round(r * 100) / 100;
    }
  }
  return Math.round(Math.min(3.0, Math.max(1.0, Math.min(curW, curH) * 0.05)) * 100) / 100;
}

function buildOutlineProposal(
  board: Scene['board'],
  axis: 'x' | 'y' | 'both',
  ctx?: NextTrialContext,
): OutlineProposal | undefined {
  const curW = (board.maxXNm - board.minXNm) / 1e6;
  const curH = (board.maxYNm - board.minYNm) / 1e6;
  if (!(curW >= 10 && curH >= 10)) return undefined;
  const kind: 'rect' | 'rounded_rect' = ctx?.boardOutlineKind === 'rounded_rect' ? 'rounded_rect' : 'rect';
  const cornerRadiusMm = estimateCornerRadiusMm(board, kind, ctx?.boardPolygon);
  const round5 = (v: number) => Math.ceil(v / 5) * 5;
  const addW = axis === 'y' ? 0 : Math.max(5, round5(curW * 0.12));
  const addH = axis === 'x' ? 0 : Math.max(5, round5(curH * 0.12));
  const width = Math.round((curW + addW) * 100) / 100;
  const height = Math.round((curH + addH) * 100) / 100;
  const originX = Math.round((board.minXNm / 1e6) * 100) / 100;
  // Preserve EasyEDA top-left (0, 0) downward -Y convention when maxY <= 0
  const maxYMm = board.maxYNm / 1e6;
  const minYMm = board.minYNm / 1e6;
  const originY = maxYMm <= 1e-3 ? Math.round((maxYMm - height) * 100) / 100 : Math.round(minYMm * 100) / 100;
  return {
    width,
    height,
    originX,
    originY,
    axis,
    kind,
    ...(cornerRadiusMm !== undefined ? { cornerRadiusMm } : {}),
    ...(ctx?.boardHoles?.length ? { preserveHoles: true } : {}),
  };
}

/**
 * Pick layout-bound priority signal nets for `rollback_and_reorder`.
 * Strictly pulls from THIS `layout_fingerprint`'s failure bucket (never crosses layouts!),
 * preferring verified real failures (excluding pure timeout-unattempted skips) capped at `maxCount`.
 */
export function selectLayoutBoundPriorityNets(
  c: Control,
  layoutFingerprint: string | undefined,
  allowedNets: readonly string[],
  maxCount = 8,
): string[] {
  if (!layoutFingerprint) return [];
  const bucket = c.layout_memory?.[layoutFingerprint];
  if (!bucket) return [];
  const allowed = new Set(allowedNets);
  const ranked = Object.entries(bucket.real_failures)
    .filter(([net, cnt]) => cnt > 0 && allowed.has(net))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([net]) => net);
  if (ranked.length === 0 || ranked.length >= allowedNets.length) return [];
  return ranked.slice(0, Math.max(1, maxCount));
}

const HIGH_LEVERAGE_KINDS = new Set([
  'power_first',
  'rollback_and_reorder',
  'flip_block_side',
  'displace_blocker',
  'reshape_block',
  'compare_outline',
  'route_intra_block',
]);

// Prefer hard evidence & root-cause routing over blind order swaps.
// Each recipe starts from the base scene or a verified staged anchor (`power_done` / `cross_block`),
// never from a losing branch's squeezed copper.
export function nextTrial(c:Control, ctx?: NextTrialContext):Plan|undefined {
  if (c.history.length>=c.config.limit) return;
  const bestDone =
    c.best?.score?.scope_open === 0 &&
    (c.best?.score?.power_open ?? 0) === 0 &&
    (c.best?.score?.return_disconnected ?? 0) === 0;
  const last=c.history.at(-1);
  if (last?.unverified.length||last?.cause==='input_changed') return;

  const {joint,options,block_ids}=c.config;
  const allowGeom = c.config.allow_geometry_actions !== false;
  const allowOutline = c.config.allow_outline_compare !== false;
  const allowIntraTakeover = c.config.allow_intra_block_takeover !== false;

  // V49 P1-3: Once cross-block signals + full power + return are verified, automatically take over
  // remaining single-block intra-block work instead of stopping early or re-shuffling the whole board!
  if (bestDone && c.best?.checkpoint_id) {
    const intraPlan = c.best.intra_block_plan;
    const alreadyTookOver = c.history.some(
      (t) => t.plan.kind === 'route_intra_block' && t.plan.parent_checkpoint_id === c.best!.checkpoint_id,
    );
    if (
      allowIntraTakeover &&
      !alreadyTookOver &&
      intraPlan &&
      intraPlan.candidate_nets.length > 0 &&
      (c.best.score?.board_open ?? 0) > 0
    ) {
      return {
        kind: 'route_intra_block',
        stage: 'intra_block',
        joint: { ...joint, nets: sorted(intraPlan.candidate_nets) },
        options: c.best.plan.options,
        parent_checkpoint_id: c.best.checkpoint_id,
        intra_block_nets: sorted(intraPlan.candidate_nets),
        layout_fingerprint: c.best.layout_fingerprint,
      };
    }
    if (c.config.autoRounds) return;
  }

  // If an earlier `inset_blocks` trial cleared a baseline board-edge violation, keep
  // `edgeClearanceMm: 2` active as the base options for subsequent trials.
  const hadInsetCleared = c.history.some(
    (t) =>
      t.plan.kind === 'inset_blocks' &&
      !t.boundary &&
      !t.macro?.decision?.candidates.some((e) => e.boundary),
  );
  const effectiveOpts: BlockMacroPackOptions =
    hadInsetCleared && options.edgeClearanceMm === undefined && !options.legalizeOnly
      ? { ...options, edgeClearanceMm: 2 }
      : options;

  const proposals:Plan[]=[];
  const add=(kind:string,j:JointOptions,opts=effectiveOpts,extra?:Partial<Plan>)=>
    proposals.push({kind,stage:'cross_block',joint:j,options:opts,...extra});

  add('baseline',joint,options);

  if (last) {
    const hitBoundary = Boolean(
      last.boundary ||
      last.macro?.decision?.candidates.some((e) => e.boundary) ||
      (last.cause === 'geometry' && /板框|板边/.test(last.detail ?? '')),
    );
    if (!last.eligible && hitBoundary &&
        options.edgeClearanceMm===undefined && !options.legalizeOnly) {
      add('inset_blocks',joint,{...options,edgeClearanceMm:2});
    }

    const activeLayout = last.layout_fingerprint ?? c.best?.layout_fingerprint;
    const layoutBucket = activeLayout ? c.layout_memory?.[activeLayout] : undefined;
    const gap=effectiveOpts.interBlockGapMm??1;
    const blockerRefs = sorted([
      ...(last.blocker_candidates ?? []),
      ...(c.best?.blocker_candidates ?? []),
    ]);
    const reshapeTarget = last.reshape_target ?? c.best?.reshape_target;
    const rotate = last.rotation ?? c.best?.rotation;
    const responsible = sorted([...last.nets,...last.blockers.flatMap(b=>[b.net,b.offender])])
      .filter(n=>joint.nets.includes(n));
    const focus = responsible.length && responsible.length < joint.nets.length
      ? responsible
      : joint.nets.slice(0, Math.ceil(joint.nets.length / 2));
    const order = (nets:string[], baseJoint:JointOptions = joint):JointOptions => ({
      ...baseJoint,
      first_nets: Object.fromEntries(block_ids.map(id=>[id,nets])),
    });

    const pushOutlineCompare = () => {
      const alreadyComparedOutline = c.history.some((t) => t.plan.kind === 'compare_outline');
      const outlineKind = ctx?.boardOutlineKind ?? 'rect';
      const supportedKind = outlineKind === 'rect' || outlineKind === 'rounded_rect';
      const trappedOnOutline =
        (!c.best && c.history.length >= 2) ||
        (c.stalled >= 2 &&
          ((last.score?.tight_gaps ?? 0) > 0 ||
            (last.power_return?.power.open_connections ?? 0) > 0 ||
            last.cause === 'geometry' ||
            last.cause === 'power_blocked'));
      if (allowOutline && !alreadyComparedOutline && trappedOnOutline && ctx?.board && !ctx.outlineMissing && supportedKind) {
        const axis: 'x' | 'y' | 'both' =
          reshapeTarget?.mode === 'wider'
            ? 'x'
            : reshapeTarget?.mode === 'taller'
              ? 'y'
              : 'both';
        const prop = buildOutlineProposal(ctx.board, axis, ctx);
        if (prop) {
          add('compare_outline', joint, effectiveOpts, { outline_proposal: prop });
        }
      }
    };

    const pushBacksideFlip = () => {
      if (!allowGeom || ctx?.assemblySides !== 'double_sided' || !ctx.backsideCandidates?.length) return;
      for (const cand of ctx.backsideCandidates.slice(0, 2)) {
        if (!block_ids.includes(cand.blockId)) continue;
        if (effectiveOpts.pinnedBlockIds?.includes(cand.blockId)) continue;
        add(
          'flip_block_side',
          joint,
          { ...effectiveOpts, legalizeOnly: false },
          { block_sides: { [cand.blockId]: 2 } },
        );
      }
    };

    const pushReshapeAndStreet = () => {
      if (allowGeom && reshapeTarget && !effectiveOpts.pinnedBlockIds?.includes(reshapeTarget.blockId)) {
        add('reshape_block', joint, effectiveOpts, {
          reshape: { blockId: reshapeTarget.blockId, preferredMode: reshapeTarget.mode },
        });
      }
      for (const extra of [1, 2.5]) {
        add('widen_street', joint, {
          ...effectiveOpts,
          interBlockGapMm: gap + extra,
          ...(effectiveOpts.dynamicStreets === false ? {} : { dynamicStreets: true }),
        });
      }
    };

    // -------------------------------------------------------------------------
    // Root-cause-specific action routing (V49 P1-3)
    // -------------------------------------------------------------------------
    if (last.cause === 'geometry') {
      // Geometry failure: try whole-block backside flip on double-sided boards first when high-value
      // bulky blocks sit on Top, then reshape/widen street, then outline compare!
      pushBacksideFlip();
      pushReshapeAndStreet();
      if (rotate && effectiveOpts.allowRotation !== false && !effectiveOpts.pinnedBlockIds?.includes(rotate.block)) {
        add('rotate_block', joint, {
          ...effectiveOpts, useMacroPrior: false, legalizeOnly: true,
          seedRotationsDeg: { ...effectiveOpts.seedRotationsDeg, [rotate.block]: rotate.angle as 0|90|180|270 },
        });
      }
      pushOutlineCompare();
    } else {
      // 1. Order conflict / rollback to verified `power_done` anchor on THIS exact layout
      const layoutPriority = selectLayoutBoundPriorityNets(c, activeLayout, joint.nets, 8);
      if (
        layoutBucket?.power_checkpoint_id &&
        layoutPriority.length > 0 &&
        ['open_interface', 'order_conflict', 'timeout'].includes(last.cause)
      ) {
        add(
          'rollback_and_reorder',
          order(layoutPriority, { ...joint, order_mode: 'power_first' }),
          effectiveOpts,
          {
            rollback_to_checkpoint_id: layoutBucket.power_checkpoint_id,
            layout_fingerprint: activeLayout,
          },
        );
      }

      // 2. Power incomplete / power timeout (without hard pad seal) -> contrast `power_first` order!
      const powerIncompleteNoSeal =
        (last.power_return?.power.open_connections ?? 0) > 0 &&
        (last.power_return?.power.sealed_power_pads.length ?? 0) === 0 &&
        (joint.order_mode ?? 'signal_first') !== 'power_first';
      if (powerIncompleteNoSeal && (last.cause === 'power_blocked' || last.cause === 'power_incomplete' || (last.cause === 'timeout' && last.power_return?.power.timed_out))) {
        add('power_first', { ...joint, order_mode: 'power_first' }, effectiveOpts, {
          layout_fingerprint: activeLayout,
        });
      }

      // 3. Sealed / timeout / inheritance core recipes
      if (last.cause === 'sealed' || last.timed_out || last.cause === 'inheritance') {
        add(last.timed_out ? 'split_batch' : 'reroute_responsible', order(focus));
      }
      if (last.cause === 'inheritance') {
        add('repack_seam', joint, { ...effectiveOpts, interBlockGapMm: gap + 1 });
      }

      // 4. Active blocker displacement when movable 2-pin passives choke corridors
      if (allowGeom && blockerRefs.length > 0 && ['sealed', 'power_blocked', 'hard_conflict'].includes(last.cause)) {
        add('displace_blocker', joint, effectiveOpts, { blocker_refs: blockerRefs.slice(0, 3) });
      }

      // 5. On confirmed `power_blocked`, follow `displace_blocker` immediately with backside flip / reshape before window shifts
      if (last.cause === 'power_blocked') {
        pushBacksideFlip();
        pushReshapeAndStreet();
        pushOutlineCompare();
      }

      // 6. Seam window shifts
      if (block_ids.length > 1) {
        for (const i of [1, 2]) add('move_window', { ...joint, window: ((joint.window ?? 0) + i) % 3 });
      }

      if (allowGeom && blockerRefs.length > 0 && last.cause === 'open_interface') {
        add('displace_blocker', joint, effectiveOpts, { blocker_refs: blockerRefs.slice(0, 3) });
      }

      // 7. Secondary `power_first` fallback if power still open
      if (powerIncompleteNoSeal) {
        add('power_first', { ...joint, order_mode: 'power_first' }, effectiveOpts, {
          layout_fingerprint: activeLayout,
        });
      }

      add('change_order', order(focus));
      add('reverse_priority', order(joint.nets.filter(n => !focus.includes(n))));

      if (rotate && effectiveOpts.allowRotation !== false && !effectiveOpts.pinnedBlockIds?.includes(rotate.block)) {
        add('rotate_block', joint, {
          ...effectiveOpts, useMacroPrior: false, legalizeOnly: true,
          seedRotationsDeg: { ...effectiveOpts.seedRotationsDeg, [rotate.block]: rotate.angle as 0|90|180|270 },
        });
      }

      pushBacksideFlip();
      pushReshapeAndStreet();
      pushOutlineCompare();
    }
  }

  const untried = proposals.filter(p => !c.history.some(t => t.key === recipeKey(p)));
  if (!untried.length) return;
  // Auto-round stall guard: stop at 3 stalled rounds unless an untried high-leverage
  // structural/order move (`power_first`, `rollback_and_reorder`, `reshape_block`, `compare_outline`, `route_intra_block`)
  // has never been tried yet (skipping secondary low-leverage repeats like a 2nd `widen_street`).
  if (c.config.autoRounds && c.stalled >= 3) {
    return untried.find(
      (p) => HIGH_LEVERAGE_KINDS.has(p.kind) && !c.history.some((t) => t.plan.kind === p.kind),
    );
  }
  return untried[0];
}

const recipeKey=(p:Plan)=>key([
  ['compare_outline','power_first','rollback_and_reorder','route_intra_block','flip_block_side'].includes(p.kind) ? p.kind : undefined,
  p.joint,
  p.options,
  p.blocker_refs,
  p.reshape,
  p.block_sides,
  p.outline_proposal,
  p.rollback_to_checkpoint_id,
  p.parent_checkpoint_id,
]);

export function betterScore(a:Score,b:Score) {
  return (a.power_open??0)-(b.power_open??0) ||
    (a.return_disconnected??0)-(b.return_disconnected??0) ||
    a.board_open-b.board_open || a.scope_open-b.scope_open || a.tight_gaps-b.tight_gaps ||
    a.open_span_mm-b.open_span_mm || a.length_mm-b.length_mm || a.vias-b.vias || a.elapsed_ms-b.elapsed_ms;
}

export function decide(c:Control,plan:Plan,result:Omit<Trial,'step'|'key'|'plan'|'kept'|'delta'>):Control {
  const prev=c.best;
  // A read-only `compare_outline` virtual board trial must NEVER overwrite `c.best` or become landable!
  const isVirtualOutline = plan.kind === 'compare_outline';
  const isIntraTakeover = plan.kind === 'route_intra_block';
  const sameScopeOrIntraUpgrade =
    !prev?.score ||
    result.score?.scope_total === prev.score.scope_total ||
    (isIntraTakeover &&
      prev.score.scope_open === 0 &&
      (prev.score.power_open ?? 0) === 0 &&
      (result.score?.board_open ?? Infinity) < prev.score.board_open);
  const kept=Boolean(
    !isVirtualOutline &&
    result.eligible && result.checkpoint_id && result.score && !result.unverified.length &&
    sameScopeOrIntraUpgrade &&
    (!prev?.score || betterScore(result.score,prev.score)<0),
  );
  const step:Trial={...result,step:c.history.length+1,key:recipeKey(plan),plan,kept,
    delta:prev?.score&&result.score?result.score.board_open-prev.score.board_open:undefined};

  // Update layout-bound failure memory strictly inside `result.layout_fingerprint`'s bucket!
  const nextMemory: Record<string, LayoutMemoryBucket> = { ...(c.layout_memory ?? {}) };
  const fp = result.layout_fingerprint ?? plan.layout_fingerprint;
  if (fp && !isVirtualOutline) {
    const existing = nextMemory[fp] ?? {
      layout_fingerprint: fp,
      real_failures: {},
      timeout_skips: {},
    };
    const nextReal = { ...existing.real_failures };
    const nextSkips = { ...existing.timeout_skips };
    for (const n of result.real_failed_nets ?? []) {
      nextReal[n] = (nextReal[n] ?? 0) + 1;
    }
    for (const n of result.timeout_unattempted_nets ?? []) {
      nextSkips[n] = (nextSkips[n] ?? 0) + 1;
    }
    nextMemory[fp] = {
      layout_fingerprint: fp,
      power_checkpoint_id: result.power_checkpoint_id ?? existing.power_checkpoint_id,
      real_failures: nextReal,
      timeout_skips: nextSkips,
    };
  }

  return {
    ...c,
    history:[...c.history,step],
    pending:undefined,
    best:kept?step:prev,
    stalled:kept?0:c.stalled+1,
    layout_memory: nextMemory,
  };
}

export function reserveTrial(ws:string,c:Control,plan:Plan) {
  if (c.pending) throw new Error('该沙箱试验仍在运行，禁止并发重复求解');
  if (c.history.length>=c.config.limit || c.history.some(t=>t.key===recipeKey(plan)))
    throw new Error('试验预算已用完或该方案已经比较过');
  return writeControl(ws,c,{...c,pending:{id:randomUUID(),until:Date.now()+(plan.joint.budget_ms??30000)+120000,plan}});
}
export function finishTrial(ws:string,c:Control,result:Parameters<typeof decide>[2]) {
  if (!c.pending) throw new Error('缺少试验预算记录');
  return writeControl(ws,c,decide(c,c.pending.plan,result));
}
export function failedTrial(detail:string,cause='solver_error'):Parameters<typeof decide>[2] {
  return {detail:detail.slice(0,220),cause,eligible:false,nets:[],unverified:[],blockers:[],timed_out:false};
}

export function costSamples(joint:JointReport) {
  const rows=new Map<string,CostSample>();
  for (const a of joint.attempts) {
    // Keep starved timeout attempts (`elapsed_ms === 0`, `timeout === true`) so routingBudget grants the 1.35x boost!
    if (!a.units || a.elapsed_ms===undefined || !Number.isFinite(a.elapsed_ms) || a.elapsed_ms<0 || (a.error && !a.timeout)) continue;
    const sample=rows.get(a.block)??{block:a.block,units:0,elapsed_ms:0,timeout:false};
    sample.units+=a.units;
    sample.elapsed_ms+=a.elapsed_ms;
    sample.timeout||=a.timeout;
    rows.set(a.block,sample);
  }
  return [...rows.values()];
}

type AuditInput=Parameters<typeof checkPackConnectivity>[0];
type Assessment=AuditInput & {
  joint:JointReport; critical:string[]; elapsed_ms:number; lockedRefs:string[]; tight_gaps:number;
  rotation?:Trial['rotation'];
  powerReturn?:PowerReturnSummary;
  blockerCandidates?:string[];
  reshapeTarget?:Trial['reshape_target'];
  geometryChanges?:GeometryChangesSummary;
  layoutFingerprint?:string;
  powerCheckpointId?:string;
  parentCheckpointId?:string;
  stage?:JointCheckpointStage;
  orderMode?:'signal_first'|'power_first';
  intraBlockPlan?:IntraBlockPlan;
  deliveryBatches?:DeliveryBatchSpec[];
};
export function assessTrial(a:Assessment):Parameters<typeof decide>[2] {
  const {scene,patch,placed,rules,joint,critical,elapsed_ms,lockedRefs,tight_gaps,rotation,powerReturn}=a;
  const wanted=new Set(joint.requested);
  const groups=new Map<string,string[]>();
  for (const part of scene.parts) for (const k of part.pins) {
    const n=k.net?.trim();
    if (!wanted.has(n)) continue;
    const pins=groups.get(n)??[];
    pins.push(normalizeRefKey(part.ref)+'.'+k.number);
    groups.set(n,pins);
  }
  const unverified=sorted([...joint.unverified.map(x=>x.net),...joint.requested.filter(n=>{
    const pp=groups.get(n)??[];
    return pp.length<2||new Set(pp).size!==pp.length;
  })]);
  const scope=joint.requested.filter(n=>!unverified.includes(n)).map(net=>({net,pins:groups.get(net)!}));
  const mandatory=mergePromises(a.required??[],scope.filter(g=>critical.includes(g.net)));
  const hard=checkPackConnectivity({scene,patch,placed,rules,required:mergePromises(mandatory,joint.verified)});
  const full=checkPackConnectivity({scene,patch,placed,rules,required:scope});
  const {after,reopened}=full.candidate;
  const validation=validatePcbPatchOffline(scene,patch,{minClearanceMm:.15,lockedRefs});
  const verified=new Set(joint.verified.map(g=>g.net));
  // Count only certified whole nets. A half-finished tree is not an improvement.
  const complete=scope.filter(g=>verified.has(g.net)&&!full.report.failed_nets.includes(g.net));
  const retained=complete.reduce((n,g)=>n+g.pins.length-1,0);
  const timed_out=joint.attempts.some(t=>t.timeout) || Boolean(powerReturn?.power.timed_out);
  const missing=unverified.length>0 || full.report.issues.some(i=>i.ambiguous.length||i.missing.length);
  const dropped=(a.dropped??[]).map(d=>d.net);
  const powerHardErrors = powerReturn?.hard_errors ?? [];
  const conflicts=hard.errors.length>0||reopened.length>0||!validation.ok||
    powerHardErrors.length>0||
    critical.some(n=>!complete.some(g=>g.net===n))||retained!==joint.retained_connections;
  const eligible=!!joint.checkpoint_id && !missing && !conflicts && retained>0;

  // Separate real failed nets (had real solver time, not skipped by starvation) from timeout-unattempted skips!
  const unattemptedSet = new Set<string>();
  const realFailedSet = new Set<string>();
  for (const att of joint.attempts ?? []) {
    const unres = att.unresolved ?? [];
    if (att.timeout && (att.allocated_ms ?? 100) < 50) {
      for (const n of unres) unattemptedSet.add(n);
    } else {
      for (const n of unres) {
        if (!att.timeout) realFailedSet.add(n);
      }
    }
  }
  for (const rej of joint.rejected ?? []) {
    if (rej.reason !== 'timeout') realFailedSet.add(rej.net);
  }
  for (const n of full.report.failed_nets) {
    if (!unattemptedSet.has(n) && !timed_out) realFailedSet.add(n);
  }
  const realFailedNets = sorted([...realFailedSet].filter((n) => !verified.has(n)));
  const timeoutUnattempted = sorted([...unattemptedSet].filter((n) => !verified.has(n) && !realFailedSet.has(n)));

  const powerOpenConns = powerReturn?.power.full_open_connections ?? powerReturn?.power.open_connections ?? 0;
  const cause =
    missing ? 'unverified'
    : powerHardErrors.length ? 'power_blocked'
    : dropped.length ? 'inheritance'
    : joint.sealed.length ? 'sealed'
    : conflicts ? 'hard_conflict'
    : timed_out ? 'timeout'
    : joint.unfinished.length ? (a.powerCheckpointId && realFailedNets.length > 0 ? 'order_conflict' : 'open_interface')
    : powerOpenConns > 0 ? 'power_incomplete'
    : 'verified';

  return {
    eligible,
    stage: a.stage ?? 'cross_block',
    checkpoint_id: eligible ? joint.checkpoint_id : undefined,
    ...(a.powerCheckpointId ? { power_checkpoint_id: a.powerCheckpointId } : {}),
    ...(a.parentCheckpointId ? { parent_checkpoint_id: a.parentCheckpointId } : {}),
    ...(a.layoutFingerprint ? { layout_fingerprint: a.layoutFingerprint } : {}),
    ...(a.orderMode ? { order_mode: a.orderMode } : {}),
    rotation, timed_out, cause, wall_elapsed_ms: elapsed_ms, costs: costSamples(joint),
    nets: sorted([...full.report.failed_nets,...hard.report.failed_nets,...dropped,...joint.unfinished,...reopened,...(powerReturn?.power.open_rails??[])]),
    ...(realFailedNets.length ? { real_failed_nets: realFailedNets } : {}),
    ...(timeoutUnattempted.length ? { timeout_unattempted_nets: timeoutUnattempted } : {}),
    unverified, blockers: joint.sealed, detail: powerHardErrors[0] ?? hard.errors[0] ?? validation.errors[0],
    ...(powerReturn ? { power_return: powerReturn } : {}),
    ...(a.blockerCandidates?.length ? { blocker_candidates: sorted(a.blockerCandidates) } : {}),
    ...(a.reshapeTarget ? { reshape_target: a.reshapeTarget } : {}),
    ...(a.geometryChanges ? { geometry_changes: a.geometryChanges } : {}),
    ...(a.intraBlockPlan ? { intra_block_plan: a.intraBlockPlan } : {}),
    ...(a.deliveryBatches?.length ? { delivery_batches: a.deliveryBatches } : {}),
    score: {
      board_open: after.metrics.non_gnd,
      scope_open: full.report.required_connections - retained,
      scope_total: full.report.required_connections,
      ...(powerReturn ? {
        power_open: powerOpenConns,
        power_trunk_open: powerReturn.power.trunk_open_connections,
        return_disconnected: powerReturn.gnd_return.disconnected_modules.length,
      } : {}),
      tight_gaps, open_span_mm: after.metrics.open_span_mm,
      length_mm: after.metrics.length_mm, vias: after.metrics.vias, elapsed_ms,
    },
  };
}

function solverMs(t:Trial) {
  const d=t.macro?.decision;
  if (d?.mode==='paired_joint') return d.candidates.reduce((n,c)=>n+(c.trial?.solver_ms??0),0);
  return (t.costs?.reduce((n,s)=>n+s.elapsed_ms,0)??0) + (t.power_return?.elapsed_ms??0);
}
function summary(t?:Trial) {
  if (!t) return;
  return {
    step:t.step,action:t.plan.kind,stage:t.stage??t.plan.stage??'cross_block',
    window:t.plan.joint.window,eligible:t.eligible,kept:t.kept,
    checkpoint_id:t.checkpoint_id,
    ...(t.power_checkpoint_id?{power_checkpoint_id:t.power_checkpoint_id}:{}),
    ...(t.parent_checkpoint_id?{parent_checkpoint_id:t.parent_checkpoint_id}:{}),
    ...(t.layout_fingerprint?{layout_fingerprint:t.layout_fingerprint}:{}),
    ...(t.order_mode?{order_mode:t.order_mode}:{}),
    score:t.score,cause:t.cause,delta_vs_previous_best:t.delta,
    timed_out:t.timed_out,nets:t.nets,
    ...(t.real_failed_nets?.length?{real_failed_nets:t.real_failed_nets}:{}),
    ...(t.timeout_unattempted_nets?.length?{timeout_unattempted_nets:t.timeout_unattempted_nets}:{}),
    unverified:t.unverified,blockers:t.blockers,detail:t.detail,
    ...(t.power_return?{power_return:t.power_return}:{}),
    ...(t.geometry_changes?{geometry_changes:t.geometry_changes}:{}),
    ...(t.outline_comparison?{outline_comparison:t.outline_comparison}:{}),
    ...(t.intra_block_plan?{intra_block_plan:t.intra_block_plan}:{}),
    ...(t.delivery_batches?.length?{delivery_batches:t.delivery_batches}:{}),
    macro:t.macro,solver_ms:solverMs(t),
    ...(t.wall_elapsed_ms!==undefined?{wall_elapsed_ms:t.wall_elapsed_ms}:{}),
  };
}
export function controlReceipt(c:Control,restored=false,ctx?:NextTrialContext) {
  const next=nextTrial(c,ctx);
  const last=c.history.at(-1);
  const slice=c.config.joint.budget_ms??30000;
  const spent=c.history.length+(c.pending?1:0);
  const remaining=next?Math.max(0,c.config.limit-spent):0;
  const outlineComp=[...c.history].reverse().find(t=>t.outline_comparison)?.outline_comparison;
  const bestBatches = c.best?.delivery_batches ?? last?.delivery_batches;
  const bestIntraPlan = c.best?.intra_block_plan ?? last?.intra_block_plan;
  const followup=last?.unverified.length?'check_terminals_and_rules':last?.cause==='input_changed'?'recheck_snapshot':
    next?next.kind:
    (outlineComp?.worth_expanding && !c.best)?'confirm_outline_expansion_with_user':
    (c.best?.score?.scope_open===0 && (c.best?.score?.power_open??0)===0)?
      ((c.best.score.board_open > 0 && bestIntraPlan?.candidate_nets.length) ? 'route_intra_block' : 'review_best'):
    outlineComp?.worth_expanding?'confirm_outline_expansion_with_user':
    last?.cause==='inheritance'?'restore_verified_pose':last?.cause==='sealed'?'move_blocking_parts':
    last?.cause==='power_blocked' || last?.cause==='power_incomplete'?'rework_power_corridor':
    last?.cause==='geometry'?'repack_modules':c.stalled>=3?'repartition_or_compare_outline':'rework_neighbours';
  const proposed=c.history.filter(t=>t.macro?.used);
  const selected=proposed.filter(t=>t.macro?.selected);
  const totalWallMs = c.history.reduce((n, t) => n + (t.wall_elapsed_ms ?? t.score?.elapsed_ms ?? 0), 0);
  return {
    control_id:c.id,scope:'sandbox',
    stage:c.best?.stage ?? last?.stage ?? 'cross_block',
    round:c.history.length,restored,stalled_rounds:c.stalled,
    macro:{proposed:proposed.length,selected:selected.length,kept:selected.filter(t=>t.kept).length,
      paired:proposed.filter(t=>t.macro?.decision?.mode==='paired_joint').length},
    budget:{trial_ms:slice,limit:c.config.limit,remaining_trials:remaining,remaining_solver_ms:remaining*slice,
      source:c.config.automatic?'estimated':'fixed',automatic_rounds:!!c.config.autoRounds,
      measured_solver_ms:c.history.reduce((n,t)=>n+solverMs(t),0),
      wall_elapsed_ms:totalWallMs},
    current:summary(last),best:summary(c.best),
    ...(outlineComp?{outline_comparison:outlineComp}:{}),
    ...(bestIntraPlan?{intra_block_plan:bestIntraPlan}:{}),
    ...(bestBatches?.length?{delivery_batches:bestBatches}:{}),
    next:followup,next_window:next?.joint.window,
    running:!!c.pending,stopped:!next,history:c.history.map(summary),
  };
}
export type ControlReceipt=ReturnType<typeof controlReceipt>;

// Restart discovery is intentionally read-only. Report only comparisons for
// this physical snapshot, and never make an old board look current.
export function recentComparisons(ws:string,snapshot:string) {
  const base=path.dirname(file(ws,'rc_'+'0'.repeat(24)));
  if (!fs.existsSync(base)) return [];
  const result=[];
  const names=fs.readdirSync(base).filter(n=>/^rc_[a-f0-9]{24}\.json$/.test(n))
    .map(n=>({id:n.slice(0,-5),mtime:fs.statSync(path.join(base,n)).mtimeMs}))
    .sort((a,b)=>b.mtime-a.mtime);
  for (const {id} of names) {
    try {
      const c=loadControl(ws,id);
      if (c.snapshot!==snapshot) continue;
      const {control_id,round,budget,stopped,next,running,best}=controlReceipt(c);
      result.push({control_id,round,budget,stopped,next,running,best});
    } catch {
      // Ignore unreadable or mismatched records.
    }
  }
  return result;
}
