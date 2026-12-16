import { clear, contains, EDGE, expand, GAP, GRID, requireState, translate, type Scene } from './scene.js';
import { canTurn, canTurnCap, facingTurn, pose, type Turn } from './pose.js';
import { placementPolicy, type Placement, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { intersects, measure } from './placementQuality.js';
import { nonDnpContacts } from './signalPaths.js';
import { checkChannels } from './pairedPlacement.js';
import { priorityRequest, type PriorityNote } from './placementPriority.js';
import { inspectFeeds, type FeedReview } from './feedEscape.js';
import { placementBox } from './assembly.js';

type Single =
  | {kind:'move';ref:string;rightMm:number;upMm:number;turn?:Turn}
  | {kind:'rotate';ref:string;turn:Turn}
  | {kind:'swap';ref:string;peer:string;turn?:Turn};
export type Edit=Single|{kind:'batch';edits:Single[]};
const singleRefs=(edit:Single)=>edit.kind==='swap'?[edit.ref,edit.peer]:[edit.ref];
export const editRefs=(edit:Edit)=>edit.kind==='batch'?edit.edits.flatMap(singleRefs):singleRefs(edit);
export function readEdit(raw:unknown):Edit|{kind:'undo'|'reset'} {
  requireState(raw && typeof raw==='object' && !Array.isArray(raw),'调整请求无效');
  const {kind,ref,turn,peer,rightMm,upMm}=raw as Record<string,unknown>;
  const fields=(...names:string[])=>requireState(Object.keys(raw).every(k=>k==='kind'||names.includes(k)),'不接受额外的调整参数');
  if(kind==='undo' || kind==='reset') {fields();return {kind};}
  if(kind==='batch') {
    fields('edits');
    const items=(raw as Record<string,unknown>).edits;
    requireState(Array.isArray(items) && items.length>=2 && items.length<=24,'一组调整限 2–24 步');
    const edits=items.map((item):Single=>{
      requireState(item?.kind!=='batch','不允许嵌套调整');
      const step=readEdit(item);
      requireState('ref' in step,'组合调整仅支持移动、旋转或交换');
      return step;
    });
    const refs=edits.flatMap(singleRefs);
    requireState(new Set(refs).size===refs.length,'一组内不能重复调整同一器件');
    return {kind,edits};
  }
  requireState(typeof ref==='string' && (turn===undefined || turn===90 || turn===180 || turn===270),'位号或旋转角度无效');
  if(kind==='rotate') {
    fields('ref','turn');
    requireState(turn,'未指定旋转角度');
    return {kind,ref,turn};
  }
  if(kind==='swap') {
    fields('ref','peer','turn');
    requireState(typeof peer==='string' && peer!==ref,'请选择另一颗拟放器件');
    return {kind,ref,peer,turn};
  }
  fields('ref','turn','rightMm','upMm');
  requireState(kind==='move' && typeof rightMm==='number' && typeof upMm==='number' &&
    [rightMm,upMm].every(n=>Number.isSafeInteger(Math.round(n*1e6))),'调整位移无效');
  return {kind,ref,rightMm,upMm,turn};
}

// Offsets are hints relative to the last preview. Search the component's own
// grid, then independently reconstruct the full proposal against the capture.
export function snapEdit(scene:Scene,plan:Proposal,toggled:string[],edit:Edit):Proposal {
  // No intermediate plan reaches the ticket. Failure drops the entire group.
  if(edit.kind==='batch') return edit.edits.reduce((p,e)=>snapEdit(scene,p,toggled,e),plan);
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  function member(ref:string) {
    const found=plan.moves.filter(m=>m.ref===ref);
    requireState(found.length===1,'只能调整本次拟放的器件');
    return found[0];
  }
  const first=member(edit.ref),second=edit.kind==='swap'?member(edit.peer):undefined;
  const usable=expand(scene.board,-EDGE);
  const fixed=scene.parts.map(v=>({ref:v.ref,box:v===anchor?placementBox(scene,v):v.bounds}));
  for(const m of plan.moves) if(m!==first && m!==second)
    fixed.push({ref:m.ref,box:placementBox(scene,pose(bodies.get(m.id)!,m))});
  const radius=1_500_000;
  const conflicts=new Set<string>();
  function slots(m:ProposedMove,other?:ProposedMove,rotate?:Turn) {
    const body=bodies.get(m.id)!;
    requireState(!rotate || canTurn(body) || canTurnCap(body),'此封装暂不支持旋转');
    const turn=(((m.turn??0)+(rotate??0))%360 || undefined) as Turn|undefined;
    const c=pose(body,{...m,turn});
    const dest=other && pose(bodies.get(other.id)!,other);
    const x=dest?dest.xNm-c.xNm:edit.kind==='move'?Math.round(edit.rightMm*1e6):0;
    const y=dest?dest.yNm-c.yNm:edit.kind==='move'?Math.round(edit.upMm*1e6):0;
    const solidDrop=translate(c.bounds,x,y);
    if(!other) requireState(contains(expand(usable,radius),solidDrop),'落点超出可用板框，请移回板内');
    const envelope=placementBox(scene,c);
    const drop=translate(envelope,x,y),window=expand(drop,radius);
    const local=fixed.filter(v=>!clear(v.box,window,GAP));
    const copper=scene.obstacles.filter(o=>!clear(o.bounds,window,GAP));
    if(!contains(usable,solidDrop)) conflicts.add('板边');
    for(const v of local) if(!clear(v.box,drop,GAP)) conflicts.add(v.ref||'其他器件');
    if(copper.some(o=>!clear(o.bounds,solidDrop,GAP))) conflicts.add('铜线或障碍');
    const options=[];
    // Visit nearest grid lines first and stop once farther rows cannot win.
    function offsets(n:number) {
      const from=Math.ceil((n-radius)/GRID),to=Math.floor((n+radius)/GRID);
      return Array.from({length:to-from+1},(_,i)=>(from+i)*GRID).sort((a,b)=>Math.abs(a-n)-Math.abs(b-n));
    }
    const ys=offsets(y);
    let limit=radius**2;
    for(const dx of offsets(x)) {
      if((dx-x)**2>limit) break;
      for(const dy of ys) {
        const cost=(dx-x)**2+(dy-y)**2;
        if(cost>limit) break;
        const bounds=translate(envelope,dx,dy),solid=translate(c.bounds,dx,dy);
        if(!contains(usable,solid) || local.some(v=>!clear(v.box,bounds,GAP)) ||
          copper.some(o=>!clear(o.bounds,solid,GAP))) continue;
        const motion={id:m.id,dxNm:m.dxNm+dx,dyNm:m.dyNm+dy,turn};
        options.push({motion,bounds,cost});
        if(!other) limit=cost;
      }
    }
    return options.sort((a,b)=>a.cost-b.cost);
  }
  const changes=new Map<string,Placement>();
  function fit(left:ReturnType<typeof slots>,right:ReturnType<typeof slots>) {
    let cost=Infinity;
    for(const a of left) {
      if(a.cost>=cost) break;
      if(!second) {changes.set(first.id,a.motion);break;}
      for(const b of right) {
        if(a.cost+b.cost>=cost) break;
        if(!clear(a.bounds,b.bounds,GAP)) continue;
        changes.set(first.id,a.motion);changes.set(second.id,b.motion);
        cost=a.cost+b.cost;
        break;
      }
    }
  }
  const left=slots(first,second,edit.turn),right=second?slots(second,first):[];
  fit(left,right);
  if(second && !changes.size) {
    // Try the destination pad axis only if keeping the orientations failed.
    // An explicit rotation during a drag always wins over this fallback.
    function align(m:ProposedMove,other:ProposedMove) {
      const body=bodies.get(m.id)!;
      if(!canTurn(body) && !canTurnCap(body)) return;
      const src=pose(body,m),dest=pose(bodies.get(other.id)!,other);
      const pad=dest.pins.find(p=>p.number===other.pin)!,far=dest.pins.find(p=>p!==pad)!;
      const angle=facingTurn(src,src.pins.find(p=>p.number===m.pin)!,Math.sign(pad.xNm-far.xNm),Math.sign(pad.yNm-far.yNm));
      if(angle===90 || angle===270) return angle;
    }
    const a=!edit.turn && align(first,second),b=align(second,first);
    if(a || b) fit(a?slots(first,second,a):left,b?slots(second,first,b):right);
  }
  const reason=conflicts.size?'落点与 '+[...conflicts].slice(0,4).join('、')+' 的占用或留空冲突':
    second?'交换后两件间距不足':'落点附近没有可用网格';
  requireState(changes.size,reason+'，附近 1.5 mm 内无可用位置');
  const next=placementPolicy(scene,toggled).checkEdits(plan.moves.map(m=>changes.get(m.id)??m));
  requireState(JSON.stringify(next.moves)!==JSON.stringify(plan.moves),conflicts.size?reason+'，已吸附回原位':'已在最近的网格位置');
  return next;
}

export interface SnapCollisionDiagnosis {
  failedStep: Single;
  partGeometry?: {
    ref: string;
    center_mm: [number, number];
    size_mm: [number, number];
    bounds_mm: [number, number, number, number];
    rotation: number;
  };
  blockers: Array<{
    ref: string;
    center_mm: [number, number];
    bounds_mm: [number, number, number, number];
  }>;
  nearestFreeOffsets: Array<{
    rightMm: number;
    upMm: number;
    turn?: Turn;
    distMm: number;
    direction: string;
  }>;
}

/**
 * Pure read-only collision diagnostic: when `snapEdit` rejects a move/rotate/swap/batch,
 * pinpoints the exact failing sub-step, reports anchor-relative geometry of the part and
 * blocking neighbors, and probes up to `maxRadiusMm` for guaranteed-clear `(rightMm, upMm)`
 * slots so multi-step PCB agents never blind-guess offsets.
 */
export function diagnoseSnapCollision(
  scene: Scene,
  plan: Proposal,
  toggled: string[],
  edit: Edit,
  maxRadiusMm = 6,
): SnapCollisionDiagnosis | null {
  const bodies = new Map(scene.parts.map((c) => [c.id, c]));
  const anchor = bodies.get(plan.anchor);
  if (!anchor) return null;

  let activePlan = plan;
  let failedStep: Single;
  if (edit.kind === 'batch') {
    let found: Single | undefined;
    for (const step of edit.edits) {
      try {
        activePlan = snapEdit(scene, activePlan, toggled, step);
      } catch {
        found = step;
        break;
      }
    }
    if (!found) return null;
    failedStep = found;
  } else {
    failedStep = edit;
  }

  const targetMove = activePlan.moves.find((m) => m.ref === failedStep.ref);
  if (!targetMove) return { failedStep, blockers: [], nearestFreeOffsets: [] };
  const body = bodies.get(targetMove.id);
  if (!body) return { failedStep, blockers: [], nearestFreeOffsets: [] };

  const mm = (nm: number) => Math.round((nm / 1e6) * 100) / 100;
  const relBox = (b: { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number }): [number, number, number, number] => [
    mm(b.minXNm - anchor.xNm),
    mm(b.minYNm - anchor.yNm),
    mm(b.maxXNm - anchor.xNm),
    mm(b.maxYNm - anchor.yNm),
  ];

  const currentPose = pose(body, targetMove);
  const partGeometry = {
    ref: currentPose.ref,
    center_mm: [mm(currentPose.xNm - anchor.xNm), mm(currentPose.yNm - anchor.yNm)] as [number, number],
    size_mm: [
      mm(currentPose.bounds.maxXNm - currentPose.bounds.minXNm),
      mm(currentPose.bounds.maxYNm - currentPose.bounds.minYNm),
    ] as [number, number],
    bounds_mm: relBox(currentPose.bounds),
    rotation: currentPose.rotation,
  };

  const rotate = failedStep.turn;
  const turn = (((targetMove.turn ?? 0) + (rotate ?? 0)) % 360 || undefined) as Turn | undefined;
  const canRotate = !rotate || canTurn(body) || canTurnCap(body);
  if (!canRotate) {
    return { failedStep, partGeometry, blockers: [], nearestFreeOffsets: [] };
  }

  const usable = expand(scene.board, -EDGE);
  const peerMove = failedStep.kind === 'swap' ? activePlan.moves.find((m) => m.ref === failedStep.peer) : undefined;
  const fixed = scene.parts.map((v) => ({
    ref: v.ref,
    box: v === anchor ? placementBox(scene, v) : v.bounds,
  }));
  for (const m of activePlan.moves) {
    if (m === targetMove || m === peerMove) continue;
    fixed.push({ ref: m.ref, box: placementBox(scene, pose(bodies.get(m.id)!, m)) });
  }

  const turnedPose = pose(body, { ...targetMove, turn });
  const reqX = failedStep.kind === 'move' ? Math.round(failedStep.rightMm * 1e6) : 0;
  const reqY = failedStep.kind === 'move' ? Math.round(failedStep.upMm * 1e6) : 0;
  const envelope = placementBox(scene, turnedPose);
  const dropBox = translate(envelope, reqX, reqY);
  const searchRadiusNm = Math.round(maxRadiusMm * 1e6);
  const searchWindow = expand(translate(envelope, 0, 0), searchRadiusNm + Math.hypot(reqX, reqY));
  const localFixed = fixed.filter((v) => !clear(v.box, searchWindow, GAP));
  const localCopper = scene.obstacles.filter((o) => !clear(o.bounds, searchWindow, GAP));

  const seenBlocker = new Set<string>();
  const blockers: SnapCollisionDiagnosis['blockers'] = [];
  for (const v of localFixed) {
    if (!clear(v.box, dropBox, GAP) && !seenBlocker.has(v.ref)) {
      seenBlocker.add(v.ref);
      blockers.push({
        ref: v.ref || '其他器件',
        center_mm: [
          mm((v.box.minXNm + v.box.maxXNm) / 2 - anchor.xNm),
          mm((v.box.minYNm + v.box.maxYNm) / 2 - anchor.yNm),
        ],
        bounds_mm: relBox(v.box),
      });
    }
  }

  // Probe exact integer multiples of GRID (5 * GRID = 254_000 nm = 10 mil) so every suggested
  // offset lands on the exact same nanometer grid slot after `snapGrid()`.
  const stepNm = GRID * 5;
  const maxSteps = Math.ceil(searchRadiusNm / stepNm);
  const mm3 = (nm: number) => Math.round((nm / 1e6) * 1000) / 1000;
  const candidates: Array<{ rightMm: number; upMm: number; distFromReq: number; distFromCur: number; dir: string }> = [];
  for (let ix = -maxSteps; ix <= maxSteps; ix++) {
    const dx = ix * stepNm;
    for (let iy = -maxSteps; iy <= maxSteps; iy++) {
      const dy = iy * stepNm;
      if (dx === 0 && dy === 0 && !rotate) continue;
      if (dx * dx + dy * dy > searchRadiusNm * searchRadiusNm) continue;
      const bounds = translate(envelope, dx, dy);
      const solid = translate(turnedPose.bounds, dx, dy);
      if (!contains(usable, solid)) continue;
      if (localFixed.some((v) => !clear(v.box, bounds, GAP))) continue;
      if (localCopper.some((o) => !clear(o.bounds, solid, GAP))) continue;
      const dir =
        Math.abs(dx) >= Math.abs(dy)
          ? dx >= 0
            ? 'right(+x)'
            : 'left(-x)'
          : dy >= 0
            ? 'up(+y)'
            : 'down(-y)';
      candidates.push({
        rightMm: mm3(dx),
        upMm: mm3(dy),
        distFromReq: Math.hypot(dx - reqX, dy - reqY) / 1e6,
        distFromCur: Math.hypot(dx, dy) / 1e6,
        dir,
      });
    }
  }
  candidates.sort((a, b) => a.distFromReq - b.distFromReq || a.distFromCur - b.distFromCur);

  // Pick up to 4 diverse collision-free suggestions (best per cardinal quadrant first).
  const picked: SnapCollisionDiagnosis['nearestFreeOffsets'] = [];
  const usedDir = new Set<string>();
  for (const c of candidates) {
    if (picked.length >= 4) break;
    if (usedDir.has(c.dir) && picked.length < 3) continue;
    usedDir.add(c.dir);
    picked.push({
      rightMm: c.rightMm,
      upMm: c.upMm,
      ...(rotate ? { turn: rotate } : {}),
      distMm: Math.round(c.distFromCur * 100) / 100,
      direction: c.dir,
    });
  }
  if (picked.length < 4) {
    for (const c of candidates) {
      if (picked.length >= 4) break;
      if (picked.some((p) => p.rightMm === c.rightMm && p.upMm === c.upMm)) continue;
      picked.push({
        rightMm: c.rightMm,
        upMm: c.upMm,
        ...(rotate ? { turn: rotate } : {}),
        distMm: Math.round(c.distFromCur * 100) / 100,
        direction: c.dir,
      });
    }
  }

  return {
    failedStep,
    partGeometry,
    blockers: blockers.slice(0, 6),
    nearestFreeOffsets: picked,
  };
}

export interface PlanClearanceConflict {
  ref: string;
  conflicts_with: string[];
  kind: 'movable_overlap' | 'anchor_or_fixed' | 'copper' | 'board_edge';
  center_mm: [number, number];
  nearest_free_offsets_mm: Array<{
    rightMm: number;
    upMm: number;
    distMm: number;
    direction: string;
  }>;
}

function snapGrid(nm: number): number {
  return Math.round(nm / GRID) * GRID;
}

/**
 * Audit every movable part in `plan` against the exact final clearance constraints
 * enforced by `peripheralPolicy.checkEdits()` (board outline, anchor assembly zone,
 * original staging reservations, copper obstacles, and pairwise movable envelopes).
 */
export function auditPlanClearance(
  scene: Scene,
  plan: Proposal,
  toggled?: string[],
): PlanClearanceConflict[] {
  const bodies = new Map(scene.parts.map((c) => [c.id, c]));
  const anchor = bodies.get(plan.anchor);
  if (!anchor) return [];
  const mm = (nm: number) => Math.round((nm / 1e6) * 100) / 100;
  const usable = expand(scene.board, -EDGE);
  const movedIds = new Set(plan.moves.map((m) => m.id));

  const baseBlocked = scene.parts.map((b) => ({
    id: b.id,
    ref: b.id === plan.anchor ? b.ref : movedIds.has(b.id) ? `${b.ref}(原位占区)` : b.ref || '固定器件',
    isAnchorOrFixed: b.id === plan.anchor || !movedIds.has(b.id),
    box: b.id === plan.anchor ? placementBox(scene, b) : b.bounds,
  }));

  const posedMoves = plan.moves.map((m) => {
    const body = bodies.get(m.id)!;
    const p = pose(body, m);
    return { move: m, body, posed: p, envelope: placementBox(scene, p), solid: p.bounds };
  });

  const conflicts: PlanClearanceConflict[] = [];

  for (let i = 0; i < posedMoves.length; i++) {
    const item = posedMoves[i];
    const hitMovables: string[] = [];
    const hitFixed: string[] = [];
    let hitCopper = false;
    let hitBoard = false;

    if (!contains(usable, item.solid)) hitBoard = true;
    for (const b of baseBlocked) {
      if (!clear(b.box, item.envelope, GAP)) {
        hitFixed.push(b.ref);
      }
    }
    for (let j = 0; j < posedMoves.length; j++) {
      if (i === j) continue;
      if (!clear(posedMoves[j].envelope, item.envelope, GAP)) {
        hitMovables.push(posedMoves[j].move.ref);
      }
    }
    if (scene.obstacles.some((o) => !clear(o.bounds, item.solid, GAP))) {
      hitCopper = true;
    }

    if (!hitMovables.length && !hitFixed.length && !hitCopper && !hitBoard) continue;

    const allWith = [
      ...new Set([
        ...hitMovables,
        ...hitFixed,
        ...(hitCopper ? ['铜线或障碍'] : []),
        ...(hitBoard ? ['板边'] : []),
      ]),
    ];
    const kind: PlanClearanceConflict['kind'] = hitBoard
      ? 'board_edge'
      : hitCopper
        ? 'copper'
        : hitMovables.length && !hitFixed.length
          ? 'movable_overlap'
          : 'anchor_or_fixed';

    // Probe nearest guaranteed-clear offsets (within 6 mm) on exact GRID multiples (10 mil)
    // so applying `nearest_free_offsets_mm` lands on the exact verified nanometer grid slot.
    const freeOffsets: PlanClearanceConflict['nearest_free_offsets_mm'] = [];
    if (conflicts.length < 8) {
      const searchRadiusNm = 6_000_000;
      const stepNm = GRID * 5;
      const maxSteps = Math.ceil(searchRadiusNm / stepNm);
      const mm3 = (nm: number) => Math.round((nm / 1e6) * 1000) / 1000;
      const otherEnvelopes = posedMoves.filter((_, idx) => idx !== i).map((o) => o.envelope);
      const searchWin = expand(item.envelope, searchRadiusNm);
      const localBase = baseBlocked.filter((b) => !clear(b.box, searchWin, GAP));
      const localOthers = otherEnvelopes.filter((b) => !clear(b, searchWin, GAP));
      const localCopper = scene.obstacles.filter((o) => !clear(o.bounds, searchWin, GAP));

      const found: Array<{ rightMm: number; upMm: number; distMm: number; direction: string }> = [];
      for (let ix = -maxSteps; ix <= maxSteps; ix++) {
        const dx = ix * stepNm;
        for (let iy = -maxSteps; iy <= maxSteps; iy++) {
          const dy = iy * stepNm;
          if (dx === 0 && dy === 0) continue;
          if (dx * dx + dy * dy > searchRadiusNm * searchRadiusNm) continue;
          const env = translate(item.envelope, dx, dy);
          const sol = translate(item.solid, dx, dy);
          if (!contains(usable, sol)) continue;
          if (localBase.some((b) => !clear(b.box, env, GAP))) continue;
          if (localOthers.some((b) => !clear(b, env, GAP))) continue;
          if (localCopper.some((o) => !clear(o.bounds, sol, GAP))) continue;
          const direction =
            Math.abs(dx) >= Math.abs(dy)
              ? dx >= 0
                ? 'right(+x)'
                : 'left(-x)'
              : dy >= 0
                ? 'up(+y)'
                : 'down(-y)';
          found.push({
            rightMm: mm3(dx),
            upMm: mm3(dy),
            distMm: Math.round((Math.hypot(dx, dy) / 1e6) * 100) / 100,
            direction,
          });
        }
      }
      found.sort((a, b) => a.distMm - b.distMm);
      const usedDir = new Set<string>();
      for (const c of found) {
        if (freeOffsets.length >= 3) break;
        if (usedDir.has(c.direction) && freeOffsets.length < 2) continue;
        usedDir.add(c.direction);
        freeOffsets.push(c);
      }
    }

    conflicts.push({
      ref: item.move.ref,
      conflicts_with: allWith.slice(0, 6),
      kind,
      center_mm: [mm(item.posed.xNm - anchor.xNm), mm(item.posed.yNm - anchor.yNm)],
      nearest_free_offsets_mm: freeOffsets,
    });
  }

  // Final parity check: if pairwise audit saw 0 conflicts, double-check canonical `checkEdits`.
  if (conflicts.length === 0) {
    try {
      placementPolicy(scene, toggled).checkEdits(plan.moves);
    } catch (err) {
      conflicts.push({
        ref: plan.moves[0]?.ref ?? 'PCB',
        conflicts_with: [err instanceof Error ? err.message : '间距复核未通过'],
        kind: 'anchor_or_fixed',
        center_mm: [0, 0],
        nearest_free_offsets_mm: [],
      });
    }
  }

  return conflicts;
}

/**
 * Non-Klotski multi-step sandbox placement:
 * - Exact/micro-snap path: apply the Agent's requested grid-snapped move/rotate/swap.
 *   If already collision-free (or a tiny <= 0.25mm rounding micro-snap via `snapEdit` clears it
 *   without drifting off intent), returns `pendingCollisions: []`.
 * - Free-staging path: when the requested pose intentionally overlaps a neighbor (e.g. placing
 *   R14 onto C85's spot before moving C85 in the next step), keeps the part EXACTLY where the
 *   Agent requested (never shoving it 1.5mm sideways!) and returns `pendingCollisions` so the
 *   Agent can clear neighbors on subsequent steps and enforce 0 overlaps at completion.
 */
export function applySandboxEdit(
  scene: Scene,
  plan: Proposal,
  toggled: string[],
  edit: Edit,
): { plan: Proposal; pendingCollisions: PlanClearanceConflict[] } {
  const bodies = new Map(scene.parts.map((c) => [c.id, c]));
  const usable = expand(scene.board, -EDGE);
  const steps: Single[] = edit.kind === 'batch' ? edit.edits : [edit];
  let moves = plan.moves.map((m) => ({ ...m }));

  const findMove = (ref: string) => {
    const matches = moves.filter((m) => m.ref === ref);
    requireState(matches.length === 1, '只能调整本次拟放的器件');
    return matches[0];
  };

  const clampInsideBoard = (m: ProposedMove): ProposedMove => {
    const body = bodies.get(m.id)!;
    const p = pose(body, m);
    let adjustX = 0;
    let adjustY = 0;
    if (p.bounds.minXNm < usable.minXNm) adjustX = Math.ceil((usable.minXNm - p.bounds.minXNm) / GRID) * GRID;
    else if (p.bounds.maxXNm > usable.maxXNm) adjustX = -Math.ceil((p.bounds.maxXNm - usable.maxXNm) / GRID) * GRID;
    if (p.bounds.minYNm < usable.minYNm) adjustY = Math.ceil((usable.minYNm - p.bounds.minYNm) / GRID) * GRID;
    else if (p.bounds.maxYNm > usable.maxYNm) adjustY = -Math.ceil((p.bounds.maxYNm - usable.maxYNm) / GRID) * GRID;
    if (!adjustX && !adjustY) return m;
    return { ...m, dxNm: snapGrid(m.dxNm + adjustX), dyNm: snapGrid(m.dyNm + adjustY) };
  };

  for (const step of steps) {
    const first = findMove(step.ref);
    const bodyA = bodies.get(first.id)!;
    if (step.turn) {
      requireState(canTurn(bodyA) || canTurnCap(bodyA), '此封装暂不支持旋转');
    }
    const nextTurn = (((first.turn ?? 0) + (step.turn ?? 0)) % 360 || undefined) as Turn | undefined;

    if (step.kind === 'rotate') {
      const updated = clampInsideBoard({ ...first, ...(nextTurn ? { turn: nextTurn } : { turn: undefined }) });
      if (!updated.turn) delete updated.turn;
      moves = moves.map((m) => (m.id === first.id ? updated : m));
    } else if (step.kind === 'move') {
      const updated = clampInsideBoard({
        ...first,
        dxNm: snapGrid(first.dxNm + Math.round(step.rightMm * 1e6)),
        dyNm: snapGrid(first.dyNm + Math.round(step.upMm * 1e6)),
        ...(nextTurn ? { turn: nextTurn } : { turn: undefined }),
      });
      if (!updated.turn) delete updated.turn;
      moves = moves.map((m) => (m.id === first.id ? updated : m));
    } else if (step.kind === 'swap') {
      const second = findMove(step.peer);
      const bodyB = bodies.get(second.id)!;
      const poseA = pose(bodyA, first);
      const poseB = pose(bodyB, second);
      const deltaAx = snapGrid(poseB.xNm - poseA.xNm);
      const deltaAy = snapGrid(poseB.yNm - poseA.yNm);
      const deltaBx = snapGrid(poseA.xNm - poseB.xNm);
      const deltaBy = snapGrid(poseA.yNm - poseB.yNm);
      const updatedA = clampInsideBoard({
        ...first,
        dxNm: snapGrid(first.dxNm + deltaAx),
        dyNm: snapGrid(first.dyNm + deltaAy),
        ...(nextTurn ? { turn: nextTurn } : { turn: undefined }),
      });
      if (!updatedA.turn) delete updatedA.turn;
      const updatedB = clampInsideBoard({
        ...second,
        dxNm: snapGrid(second.dxNm + deltaBx),
        dyNm: snapGrid(second.dyNm + deltaBy),
      });
      moves = moves.map((m) => (m.id === first.id ? updatedA : m.id === second.id ? updatedB : m));
    }
  }

  const candidatePlan: Proposal = { ...plan, moves };
  const exactConflicts = auditPlanClearance(scene, candidatePlan, toggled);
  if (exactConflicts.length === 0) {
    const canonical = placementPolicy(scene, toggled).checkEdits(candidatePlan.moves);
    return { plan: canonical, pendingCollisions: [] };
  }

  // Allow tiny <= 0.25mm rounding micro-snap if `snapEdit` clears a minor boundary graze
  // without drifting off the Agent's requested target position.
  try {
    const snapped = snapEdit(scene, plan, toggled, edit);
    const maxDriftNm = snapped.moves.reduce((acc, sm) => {
      const cm = candidatePlan.moves.find((m) => m.id === sm.id);
      if (!cm) return acc;
      return Math.max(acc, Math.hypot(sm.dxNm - cm.dxNm, sm.dyNm - cm.dyNm));
    }, 0);
    if (maxDriftNm <= 250_000) {
      return { plan: snapped, pendingCollisions: [] };
    }
  } catch {
    /* keep exact free-staged pose with live conflict hints */
  }

  return { plan: candidatePlan, pendingCollisions: exactConflicts };
}

// Re-evaluate the routes and priorities for this exact placement. Never run
// a repair pass here: it might move parts the operator deliberately left alone.
export function inspectEdit(scene:Scene,plan:Proposal,notes:PriorityNote[],feeds:FeedReview[]) {
  const contacts=nonDnpContacts(scene.parts);
  const {channels,unresolved,reserved,occupied:placed}=checkChannels(scene,plan,contacts);
  const request=priorityRequest(scene,plan,contacts,channels,unresolved);
  const anchor=scene.parts.find(c=>c.id===plan.anchor)!;
  const blocked=new Set<string>();
  measure(scene,plan,blocked);
  const priorities=notes.map(note=>{
    const group=request.groups.find(g=>g.caps.some(c=>c.ref===note.ref));
    const c=placed.find(c=>c.ref===note.ref);
    if(!group || !c) return {...note,met:false};
    const t=anchor.pins.find(p=>p.number===group.target && p.net===group.net)!;
    const pad=c.pins.find(p=>p.net===t.net)!;
    const distance=Math.hypot(t.xNm-pad.xNm,t.yNm-pad.yNm);
    const met=!blocked.has(c.id) && !reserved.some(b=>intersects(t,pad,b)) && placed.every(v=>{
      if(v.ref!==group.feedRef && !group.caps.some(k=>k.ref===v.ref)) return true;
      const pin=v.pins.find(p=>p.net===t.net)!;
      return Math.hypot(t.xNm-pin.xNm,t.yNm-pin.yNm)>=distance;
    });
    return {...note,met};
  });
  return {channels,unresolved,priorities,feeds:inspectFeeds(scene,plan,placed,reserved,request.ports,feeds)};
}
