import type {BlockMacroPackOptions, BlockMacroPackResult} from '../blockMacroPacker.js';
import {channelDemand} from './channelDemand.js';
import {applyPatchToSceneInMemory} from '../localDifftest.js';
import {validatePcbPatchOffline} from '../pcbPatch.js';
import {resolveDefaultRoutingLayers, type Scene} from '../scene.js';
import {appendCopper, routeJoint} from './jointEscape.js';
import {planPorts, projectedChannels, type PortInput} from './jointPorts.js';
import {checkPackConnectivity, type PackConnection} from './packConnectivity.js';
import {mergePromises} from './physicalState.js';
import {
  discoverCrossBlockPowerRails,
  runPowerReturnTrial,
  type PowerReturnResult,
  type PowerReturnSolver,
  type PowerReturnSummary,
} from './powerReturnTrial.js';
import {searchPlan} from './routingBudget.js';
import {digest} from './routingMetrics.js';

type Pack = BlockMacroPackResult;
type Style = 'macro_prior' | 'compact_flow';
type Result = Awaited<ReturnType<typeof routeJoint>>;
type Joint = Omit<Parameters<typeof routeJoint>[0], 'scene' | 'placed'>;

// Internal service context, deliberately separate from serializable pack options.
// A paired search spends a single joint budget and hands back only the winner's copper.
export type Competition = {
  layers?: number[];
  protectedNets?: string[];
  protectedPrimitiveIds?: string[];
  promises?: (pack:Pack) => PackConnection[];
  probe?: {
    input:Joint;
    critical?:string[];
    includePowerReturn?:boolean;
    powerNets?:string[];
    criticalPowerNets?:string[];
    powerSolver?:PowerReturnSolver;
    accept:(result:Result, powerReturn?:PowerReturnResult)=>void;
    observeFailure?:(result:Result, powerReturn?:PowerReturnResult)=>void;
  };
};

export function channelEstimate(input:PortInput, layers=resolveDefaultRoutingLayers(input.scene)) {
  const {crossing,faces,missing}=projectedChannels(input);
  const demand=channelDemand(input,layers);
  const signals=crossing.filter(n=>demand.kind(n)==='signal');
  const ports=planPorts({...input,nets:signals,contour:true});
  const cuts=faces.map(f=>{
    const opening=demand.opening(f.nets);
    return {blocks:f.blocks,available_mm:+f.span_mm.toFixed(3),...opening,
      deficit_mm:+Math.max(0,opening.need_mm-f.span_mm).toFixed(3)};
  });
  return {signal_nets:signals.length,blocked_ports:ports.unverified.length,
    missing_channels:missing.length, deficit_mm:+cuts.reduce((s,c)=>s+c.deficit_mm,0).toFixed(3),
    worst:cuts.sort((a,b)=>b.deficit_mm-a.deficit_mm || b.need_mm-a.need_mm)[0]};
}

export type Evidence = {
  style:Style; layout:string; hard_errors:number; rejection?:string; boundary?:boolean;
  dropped:number; board_open?:number; promises_open?:number; cost:number;
  channels?:ReturnType<typeof channelEstimate>;
  power_return?:PowerReturnSummary;
  trial?:{budget_ms:number; retained:number; unverified:number; critical_open:number;
    power_open?:number; return_disconnected?:number;
    status:string; timed_out:boolean; vias:number; segments:number; solver_ms:number; verified_nets:number};
};

// Lower is better. A legal geometry, by itself, never wins a model bonus.
export function rankEvidence(a:Evidence,b:Evidence) {
  const keys: [string,(e:Evidence)=>number][]=[
    ['hard_checks',e=>e.hard_errors],
    ['critical_nets',e=>e.trial?.critical_open??0],
    ['required_connections',e=>e.promises_open??0],
    ['unverified',e=>e.trial?.unverified??0],
    ['power_open',e=>e.trial?.power_open??0],
    ['return_disconnected',e=>e.trial?.return_disconnected??0],
    ['board_open',e=>e.board_open??0],
    ['verified_connections',e=>-(e.trial?.retained??0)],
    ['dropped_copper',e=>e.dropped],
    ['blocked_ports',e=>e.channels?.blocked_ports??0],
    ['missing_channels',e=>e.channels?.missing_channels??0],
    ['channel_deficit',e=>e.channels?.deficit_mm??0],
    ['vias',e=>e.trial?.vias??0],
    ['wire_and_crossing_cost',e=>e.cost],
  ];
  for (const [reason,value] of keys) {
    const diff=value(a)-value(b);
    if (diff) return {winner:diff<0?a:b,reason};
  }
  return {winner:a.style==='compact_flow'?a:b,reason:'equal_keep_compact'};
}

export function packCost(p:Pack) {
  const m=p.metrics;
  return m.interBlockCollisions*5000+m.boardViolations*8000+m.totalWirelengthMm+m.crossingCount*12;
}

export async function comparePacks(scene:Scene, opts:BlockMacroPackOptions,
  macro:Pack, compact:Pack, ctx:Competition={}, solve=routeJoint) {
  const virtual=!!(opts.virtualBoardMm || scene.outlineMissing);
  const {protectedNets,protectedPrimitiveIds,probe}=ctx;
  const rules={constraints:opts.constraints,protectedNets,protectedPrimitiveIds};
  const validate=(patch:Pack['patch'])=>validatePcbPatchOffline(scene,patch,{
    minClearanceMm:.15,lockedRefs:[...(opts.lockedRefs??[])],enforceBoardContainment:!virtual});
  const inspect=(p:Pack,style:Style):{
    p:Pack;evidence:Evidence;after?:Scene;required?:PackConnection[];
  }=>{
    const evidence:Evidence={style,layout:digest(p.placedBlocks.map(b=>b.partsWorld)),
      hard_errors:p.metrics.interBlockCollisions+p.metrics.boardViolations,
      cost:+packCost(p).toFixed(3),dropped:p.inheritedCopper?.droppedNets.length??0};
    const base={p,evidence};
    if (!p.ok) {
      evidence.hard_errors ||= 1;
      evidence.rejection='geometry';
      if (p.metrics.boardViolations) evidence.boundary=true;
      return base;
    }
    const valid=validate(p.patch);
    if (!valid.ok) {
      evidence.hard_errors=valid.errors.length||1;
      evidence.rejection=valid.errors[0]??'patch';
      if (valid.errors.some(message=>/板框|板边/.test(message))) evidence.boundary=true;
      return base;
    }
    if (virtual) return base;
    const required=ctx.promises?.(p)??[];
    // Run checkPackConnectivity once with `required` so D1/D2/D3 and missing-pin errors are never dropped or duplicated.
    const live=checkPackConnectivity({scene,patch:p.patch,placed:p.placedBlocks,rules,required});
    const after=live.candidate.after.scene;
    if (live.errors.length) {
      evidence.hard_errors=live.errors.length;
      evidence.rejection=live.errors[0];
      return base;
    }
    evidence.board_open=live.report.after;
    if (required.length) {
      evidence.promises_open=live.report.required_connections-live.report.retained_connections;
    }
    evidence.channels=channelEstimate({scene:after,placed:p.placedBlocks,...rules,nets:[],
      brief:opts.brief,power:probe?.input.power,expected:probe?.input.expected,window:probe?.input.window},
      probe?.input.layers??ctx.layers);
    return {...base,after,required};
  };
  const a=inspect(macro,'macro_prior'),b=inspect(compact,'compact_flow');
  const rows=[a,b], results=new Map<Evidence,{joint:Result;powerReturn?:PowerReturnResult}>();
  let mode='preflight';
  if (rows.every(r=>!r.evidence.hard_errors)) {
    mode=virtual?'virtual':a.evidence.layout===b.evidence.layout?'identical':'channels';
    if (mode==='channels' && probe) {
      const input=probe.input;
      const owners=macro.placedBlocks.map(x=>({blockId:x.blockId,refs:x.partsWorld.map(p=>p.ref)}));
      const limit=searchPlan(scene,owners,input.nets,input).budget.limit_ms;
      const budget_ms=Math.floor(limit/2);
      if (budget_ms<1000) mode='single_budget';
      else {
        mode='paired_joint';
        const wantPowerReturn =
          probe.includePowerReturn !== false &&
          input.include_power_return !== false &&
          budget_ms >= 2500;
        for (const row of rows) {
          if (!row.after || !row.required) throw new Error('缺少候选拼板场景');
          const {p,evidence:e,after,required}=row;
          const powerNets = probe.powerNets ?? input.power_nets;
          const critPowerNets = probe.criticalPowerNets ?? input.critical_power_nets;
          const orderMode = input.order_mode ?? 'signal_first';
          const persistReturn = input.persist_return_copper !== false;
          const hasPowerOrReturn =
            wantPowerReturn &&
            (() => {
              if (critPowerNets && critPowerNets.length > 0) return true;
              const disc = discoverCrossBlockPowerRails({
                scene: after,
                placed: p.placedBlocks,
                brief: opts.brief,
                explicitPowerNets: powerNets,
                criticalPowerNets: critPowerNets,
                expected: input.expected,
              });
              return disc.rails.size > 0 || disc.gndAnchorsByBlock.size >= 2 || disc.unverifiedCriticalRails.length > 0;
            })();
          const countOps = (patch: Pack['patch']) =>
            (patch.moveParts?.length ?? 0) +
            (patch.addTracks?.reduce((s, t) => s + Math.max(0, t.pointsMm.length - 1), 0) ?? 0) +
            (patch.addVias?.length ?? 0);

          let result: Result;
          let powerReturn: PowerReturnResult | undefined;
          let mergedPatch: Pack['patch'] = p.patch;
          let verified = required;

          if (hasPowerOrReturn && orderMode === 'power_first') {
            // V49: Power-first order — prove power rails & return first, then route cross-block signals on top!
            const powerBudgetMs = Math.max(800, Math.floor(budget_ms * 0.38));
            const prStart = Date.now();
            powerReturn = await runPowerReturnTrial(
              {
                scene: after,
                placed: p.placedBlocks,
                constraints: opts.constraints,
                brief: opts.brief,
                powerNets,
                criticalPowerNets: critPowerNets,
                expected: input.expected,
                persistReturnCopper: persistReturn,
                layers: input.layers ?? ctx.layers,
                budgetMs: powerBudgetMs,
                protectedNets,
                protectedPrimitiveIds,
                workspaceDir: input.workspaceDir,
                maxCopperOps: Math.max(0, 4000 - countOps(mergedPatch)),
              },
              probe.powerSolver,
            );
            const prElapsed = Date.now() - prStart;
            e.power_return = powerReturn.summary;
            if (powerReturn.powerCopper.addTracks.length > 0 || powerReturn.powerCopper.addVias.length > 0) {
              mergedPatch = appendCopper(mergedPatch, powerReturn.powerCopper);
              verified = mergePromises(verified, powerReturn.verifiedPowerGroups);
            }
            if (powerReturn.returnCopper.addTracks.length > 0 || powerReturn.returnCopper.addVias.length > 0) {
              mergedPatch = appendCopper(mergedPatch, powerReturn.returnCopper);
            }
            const postPowerScene = applyPatchToSceneInMemory(scene, mergedPatch);
            const signalBudgetMs = Math.max(1000, budget_ms - Math.min(powerBudgetMs, prElapsed));
            result = await solve({ ...input, scene: postPowerScene, placed: p.placedBlocks, budget_ms: signalBudgetMs });
            mergedPatch = appendCopper(mergedPatch, result.extras);
            verified = mergePromises(verified, result.report.verified);
          } else {
            const signalBudgetMs = hasPowerOrReturn ? Math.max(1000, Math.floor(budget_ms * 0.65)) : budget_ms;
            const sigStart = Date.now();
            result = await solve({ ...input, scene: after, placed: p.placedBlocks, budget_ms: signalBudgetMs });
            const sigElapsed = Date.now() - sigStart;
            mergedPatch = appendCopper(p.patch, result.extras);
            verified = mergePromises(required, result.report.verified);

            if (hasPowerOrReturn) {
              const postSignalScene = applyPatchToSceneInMemory(after, result.extras);
              const powerBudgetMs = Math.max(600, budget_ms - Math.min(signalBudgetMs, sigElapsed));
              powerReturn = await runPowerReturnTrial(
                {
                  scene: postSignalScene,
                  placed: p.placedBlocks,
                  constraints: opts.constraints,
                  brief: opts.brief,
                  powerNets,
                  criticalPowerNets: critPowerNets,
                  expected: input.expected,
                  persistReturnCopper: persistReturn,
                  layers: input.layers ?? ctx.layers,
                  budgetMs: powerBudgetMs,
                  protectedNets,
                  protectedPrimitiveIds,
                  workspaceDir: input.workspaceDir,
                  maxCopperOps: Math.max(0, 4000 - countOps(mergedPatch)),
                },
                probe.powerSolver,
              );
              e.power_return = powerReturn.summary;
              if (powerReturn.powerCopper.addTracks.length > 0 || powerReturn.powerCopper.addVias.length > 0) {
                mergedPatch = appendCopper(mergedPatch, powerReturn.powerCopper);
                verified = mergePromises(verified, powerReturn.verifiedPowerGroups);
              }
              if (powerReturn.returnCopper.addTracks.length > 0 || powerReturn.returnCopper.addVias.length > 0) {
                mergedPatch = appendCopper(mergedPatch, powerReturn.returnCopper);
              }
            }
          }
          const r = result.report;

          results.set(e, { joint: result, powerReturn });
          const check=checkPackConnectivity({scene,patch:mergedPatch,placed:p.placedBlocks,rules,required:verified});
          const valid=validate(mergedPatch);
          if (!valid.ok || check.errors.length) {
            e.hard_errors=(valid.ok?0:valid.errors.length||1)+check.errors.length;
            e.rejection=valid.errors[0]??check.errors[0];
          }
          if (powerReturn && powerReturn.summary.hard_errors.length > 0) {
            e.hard_errors += powerReturn.summary.hard_errors.length;
            e.rejection ??= powerReturn.summary.hard_errors[0];
          }
          const critical_open=(probe.critical??[]).filter(n=>!r.verified.some(g=>g.net===n)).length;
          const retained=r.verified.reduce((n,g)=>n+g.pins.length-1,0);
          if (!e.hard_errors && (!retained || retained!==r.retained_connections ||
              r.unverified.length || critical_open || check.candidate.reopened.length)) {
            e.hard_errors=1;
            e.rejection=!retained?'no_verified_connection':retained!==r.retained_connections?'count_mismatch':
              r.unverified.length?'unverified_endpoints':critical_open?'critical_open':'reopened_net';
          }
          e.board_open=check.report.after;
          e.promises_open=check.report.required_connections-check.report.retained_connections;
          e.trial={
            budget_ms,status:r.status,retained:r.retained_connections,unverified:r.unverified.length,
            critical_open,
            ...(powerReturn ? {
              power_open: powerReturn.summary.power.open_connections,
              return_disconnected: powerReturn.summary.gnd_return.disconnected_modules.length,
            } : {}),
            solver_ms:r.attempts.reduce((s,x)=>s+(x.elapsed_ms??0),0) + (powerReturn?.summary.elapsed_ms ?? 0),
            verified_nets:r.verified.length,
            timed_out:r.attempts.some(x=>x.timeout) || Boolean(powerReturn?.summary.power.timed_out),
            vias:r.added_vias + (powerReturn?.summary.power.added_vias ?? 0),
            segments:r.added_segments + (powerReturn?.summary.power.added_segments ?? 0),
          };
        }
      }
    }
  }
  const {winner,reason}=rankEvidence(a.evidence,b.evidence);
  const entry=results.get(winner);
  if (entry && !winner.hard_errors) probe!.accept(entry.joint, entry.powerReturn);
  else if (entry && winner.hard_errors) probe?.observeFailure?.(entry.joint, entry.powerReturn);
  return {style:winner.style,decision:{mode,reason:winner.hard_errors?'no_eligible_candidate':reason,eligible:!winner.hard_errors,
    candidates:rows.map(r=>r.evidence)}};
}
