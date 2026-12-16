import { moveBox, pose } from './pose.js';
import { placementBox } from './assembly.js';
import type { Proposal } from './peripheralPlan.js';
import { assertCanvas, clear, contains, EDGE, expand, GAP, NM, readScene, requireState,
  type Body, type Scene } from './scene.js';
import type { BoundsNm } from './padBounds.js';


export type ApprovedCopperStroke = {
  net: string;
  layer: number;
  widthNm: number;
  a: { xNm: number; yNm: number };
  b: { xNm: number; yNm: number };
};

export type ApprovedVia = {
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function boardStateJson(scene: Scene): string {
  const { selected: _selected, ...rest } = scene;
  return JSON.stringify(rest);
}
const near = (a: number, b: number) => Math.abs(a - b) <= 5; // nm, mil serialization rounding
const nearTrack = (a: number, b: number) => Math.abs(a - b) <= 2540; // 0.1 mil native line rounding
function matching(expected: BoundsNm, b: BoundsNm) {
  return near(expected.minXNm, b.minXNm) && near(expected.minYNm, b.minYNm) &&
    near(expected.maxXNm, b.maxXNm) && near(expected.maxYNm, b.maxYNm);
}
function moved(a: Body, b: Body) {
  return a.id === b.id && a.ref === b.ref && a.name === b.name && a.rotation === b.rotation && a.layer === b.layer && !b.fixed &&
    a.addIntoBom === b.addIntoBom && a.uniqueId === b.uniqueId &&
    matching(a.frame, b.frame) && near(a.xNm, b.xNm) && near(a.yNm, b.yNm) && matching(a.bounds, b.bounds) &&
    a.pins.length === b.pins.length && a.pins.every((p, i) => {
      const q = b.pins[i];
      return p.id === q.id && p.number === q.number && p.layer === q.layer && p.net === q.net &&
        matching(p.bounds, q.bounds) && near(p.xNm, q.xNm) && near(p.yNm, q.yNm);
    });
}
export function verifyReadback(before: Scene, result: Scene, plan: Proposal) {
  const { selected: _bs, parts, silk, ...base } = before;
  const { selected: _rs, parts: actual, silk: ink, ...rest } = result;
  requireState(same(base, rest) && parts.length === actual.length, '板框、障碍物或器件数变化');
  const usable = expand(before.board, -EDGE);
  const moves = new Map(plan.moves.map(m => [m.id, m]));
  // Detached designators may be far outside the board. Only the owner may
  // move them, and only by its approved rigid transform. Never auto-tidy.
  requireState(silk.length === ink.length, '丝印数量发生变化');
  for (const [i, a] of silk.entries()) {
    const b = ink[i], m = moves.get(a.owner);
    requireState(m ? a.id === b.id && a.owner === b.owner && a.type === b.type && a.layer === b.layer &&
      a.locked === b.locked && matching(moveBox(a.bounds, parts.find(c=>c.id===a.owner)!, m), b.bounds) : same(a, b), '丝印未按所属器件随动');
  }
  for (const [i, a] of parts.entries()) {
    const b = actual[i], m = moves.get(a.id);
    if (!m) requireState(same(a, b), `未授权器件发生变化：${a.ref}`);
    else {
      requireState(moved(pose(a,m), b), `器件或焊盘未按预期平移或旋转：${a.ref}`);
      if(plan.assembly?.length) {
        const zone=placementBox(plan,b);
        requireState(actual.every(c=>c===b || clear(c.id===plan.anchor || moves.has(c.id)
          ? placementBox(plan,c) : c.bounds,zone,GAP)),`回读装配留空不符：${a.ref}`);
      }
      requireState(contains(usable, b.bounds) && actual.every(c => c === b || clear(c.bounds, b.bounds, GAP)) &&
        result.obstacles.every(o => clear(o.bounds, b.bounds, GAP)), `回读间距不符：${a.ref}`);
    }
  }
}
async function checkPose(eda: EDA, part: Body) {
  const p = await eda.pcb_PrimitiveComponent.get(part.id);
  requireState(p && p.getState_PrimitiveId() === part.id && p.getState_Designator() === part.ref &&
    p.getState_PrimitiveLock() === false && p.getState_Layer() === part.layer && p.getState_Rotation() === part.rotation &&
    near(p.getState_X() * NM, part.xNm) && near(p.getState_Y() * NM, part.yNm), `器件状态不符：${part.ref}`);
  return p;
}

// DOCHEAD changes on consecutive reads (4.1.128). Keep the remaining source
// only in this pending approval, never in the preview payload or logs.
export async function revision(eda: EDA) {
  const source = await eda.sys_FileManager.getDocumentSource();
  requireState(source && source.startsWith('{"type":"DOCHEAD"}||') && source.includes('\n'), '无法核对文档版本');
  return source.slice(source.indexOf('\n') + 1);
}

// Internal only. Must be invoked after checking the approved identity, baseline and policy.
export async function writeCheckedGroup(eda: EDA, base: Scene, plan: Proposal) {
  const target = base.target, stamp = boardStateJson(base);
  requireState(plan.moves.length, '没有可写入的变更');
  async function guard() {
    await assertCanvas(eda, target);
  }
  await guard();
  const doc = eda.pcb_Document;
  let group: string | undefined, committing = false;
  try {
    group = (await doc.beginCommandGroup('Pi · 整理外围件'))?.groupId;
    requireState(group, '未取得命令组');
    for (const m of plan.moves) {
      const part = base.parts.find(p => p.id === m.id)!;
      await guard();
      const p = await checkPose(eda, part);
      await guard();
      const expected = pose(part, m);
      await eda.pcb_PrimitiveComponent.modify(part.id, { x: p.getState_X() + m.dxNm / NM, y: p.getState_Y() + m.dyNm / NM,
        ...(m.turn ? { rotation: expected.rotation } : {}) });
      await assertCanvas(eda, target);
      await checkPose(eda, expected);
    }
    verifyReadback(base, await readScene(eda, target, { ignoreSelection: true }), plan);
    await guard();
    committing = true;
    requireState(await doc.commitCommandGroup(group) === true, '提交回执不确定');
    verifyReadback(base, await readScene(eda, target, { ignoreSelection: true }), plan);
    return plan.moves.length;
  } catch (error) {
    if (committing || !group) throw new Error(`命令组状态或提交后回读不确定，请停手检查，不要重试。${error}`);
    try {
      await assertCanvas(eda, target);
      requireState(await doc.rollbackCommandGroup(group) === true, '未确认回滚');
      requireState(boardStateJson(await readScene(eda, target, { ignoreSelection: true })) === stamp, '回滚后基线不符');
    } catch (reason) {
      throw new Error(`无法确认回滚，请停手检查，不要重试。${reason} / ${error}`);
    }
    throw new Error(`本次已整组回滚并核验。${error}`);
  }
}

export function verifyCombinedReadback(
  before: Scene,
  result: Scene,
  plan: Proposal,
  createdIds: readonly string[],
  strokes: readonly ApprovedCopperStroke[],
  createdViaIds: readonly string[] = [],
  vias: readonly ApprovedVia[] = [],
) {
  const { selected: _bs, parts, silk, obstacles: baseObstacles, ...base } = before;
  const { selected: _rs, parts: actual, silk: ink, obstacles: nextObstacles, ...rest } = result;
  requireState(same(base, rest) && parts.length === actual.length, '板框、障碍物或器件数变化');
  const usable = expand(before.board, -EDGE);
  const moves = new Map(plan.moves.map((m) => [m.id, m]));
  requireState(silk.length === ink.length, '丝印数量发生变化');
  for (const [i, a] of silk.entries()) {
    const b = ink[i],
      m = moves.get(a.owner);
    requireState(
      m
        ? a.id === b.id &&
          a.owner === b.owner &&
          a.type === b.type &&
          a.layer === b.layer &&
          a.locked === b.locked &&
          matching(moveBox(a.bounds, parts.find((c) => c.id === a.owner)!, m), b.bounds)
        : same(a, b),
      '丝印未按所属器件随动',
    );
  }
  for (const [i, a] of parts.entries()) {
    const b = actual[i],
      m = moves.get(a.id);
    if (!m) requireState(same(a, b), `未授权器件发生变化：${a.ref}`);
    else {
      requireState(moved(pose(a, m), b), `器件或焊盘未按预期平移或旋转：${a.ref}`);
      if (plan.assembly?.length) {
        const zone = placementBox(plan, b);
        requireState(
          actual.every(
            (c) =>
              c === b ||
              clear(c.id === plan.anchor || moves.has(c.id) ? placementBox(plan, c) : c.bounds, zone, GAP),
          ),
          `回读装配留空不符：${a.ref}`,
        );
      }
      requireState(
        contains(usable, b.bounds) &&
          actual.every((c) => c === b || clear(c.bounds, b.bounds, GAP)) &&
          baseObstacles.every((o) => clear(o.bounds, b.bounds, GAP)),
        `回读间距不符：${a.ref}`,
      );
    }
  }
  // Existing obstacles must stay 100% untouched; only exact newly created Line & Via primitives may appear.
  const createdSet = new Set([...createdIds, ...createdViaIds]);
  requireState(createdSet.size === strokes.length + vias.length, '新增铜线或过孔图元数与方案不一致');
  const preserved = nextObstacles.filter((o) => !createdSet.has(o.id));
  const added = nextObstacles.filter((o) => createdSet.has(o.id));
  requireState(same(baseObstacles, preserved), '既有铜线或障碍物发生未授权变化');
  requireState(added.length === strokes.length + vias.length, '回读新增铜线或过孔数量不符');
  for (let i = 0; i < createdIds.length; i++) {
    const id = createdIds[i];
    const stroke = strokes[i];
    const obs = added.find((o) => o.id === id);
    requireState(
      obs && obs.type === 'Line' && obs.net === stroke.net && obs.layer === stroke.layer,
      `回读新增铜线网络或层别不符：${stroke.net}`,
    );
  }
  for (let i = 0; i < createdViaIds.length; i++) {
    const id = createdViaIds[i];
    const via = vias[i];
    const obs = added.find((o) => o.id === id);
    requireState(
      obs && obs.type === 'Via' && obs.net === via.net,
      `回读新增过孔网络不符：${via.net}`,
    );
  }
}

/**
 * M4c/M2 atomic combined transaction: executes placement moves, verified
 * multi-layer copper tracks, AND optional layer-switching vias inside ONE single
 * EasyEDA command group so a single Ctrl+Z undoes everything cleanly.
 */
export async function writeCheckedCombinedGroup(
  eda: EDA,
  base: Scene,
  plan: Proposal,
  strokes: readonly ApprovedCopperStroke[],
  vias: readonly ApprovedVia[] = [],
): Promise<{ moved: number; addedTracks: number; addedVias: number }> {
  const target = base.target,
    stamp = boardStateJson(base);
  requireState(plan.moves.length > 0 && strokes.length > 0, '没有可写入的摆件或补线变更');
  async function guard() {
    await assertCanvas(eda, target);
  }
  await guard();
  const doc = eda.pcb_Document;
  let group: string | undefined,
    committing = false;
  try {
    group = (await doc.beginCommandGroup(vias.length ? 'Pi · 外围摆件与多层走线' : 'Pi · 外围摆件与同层补线'))?.groupId;
    requireState(group, '未取得命令组');
    for (const m of plan.moves) {
      const part = base.parts.find((p) => p.id === m.id)!;
      await guard();
      const p = await checkPose(eda, part);
      await guard();
      const expected = pose(part, m);
      await eda.pcb_PrimitiveComponent.modify(part.id, {
        x: p.getState_X() + m.dxNm / NM,
        y: p.getState_Y() + m.dyNm / NM,
        ...(m.turn ? { rotation: expected.rotation } : {}),
      });
      await assertCanvas(eda, target);
      await checkPose(eda, expected);
    }
    const createdIds: string[] = [];
    for (const s of strokes) {
      await guard();
      const created = await eda.pcb_PrimitiveLine.create(
        s.net,
        s.layer as Parameters<EDA['pcb_PrimitiveLine']['create']>[1],
        s.a.xNm / NM,
        s.a.yNm / NM,
        s.b.xNm / NM,
        s.b.yNm / NM,
        s.widthNm / NM,
        false,
      );
      requireState(created && typeof created.getState_PrimitiveId === 'function', `创建铜线失败：${s.net}`);
      const id = created.getState_PrimitiveId();
      requireState(
        id &&
          created.getState_Net() === s.net &&
          created.getState_Layer() === s.layer &&
          nearTrack(created.getState_StartX() * NM, s.a.xNm) &&
          nearTrack(created.getState_StartY() * NM, s.a.yNm) &&
          nearTrack(created.getState_EndX() * NM, s.b.xNm) &&
          nearTrack(created.getState_EndY() * NM, s.b.yNm) &&
          nearTrack(created.getState_LineWidth() * NM, s.widthNm),
        `新增铜线几何核验不符：${s.net}`,
      );
      createdIds.push(id);
    }
    const createdViaIds: string[] = [];
    for (const v of vias) {
      await guard();
      const created = await eda.pcb_PrimitiveVia.create(
        v.net,
        v.xNm / NM,
        v.yNm / NM,
        v.holeNm / NM,
        v.diameterNm / NM,
        0,
        null,
        null,
        false,
      );
      requireState(created && typeof created.getState_PrimitiveId === 'function', `创建过孔失败：${v.net}`);
      const id = created.getState_PrimitiveId();
      requireState(
        id &&
          created.getState_Net() === v.net &&
          nearTrack(created.getState_X() * NM, v.xNm) &&
          nearTrack(created.getState_Y() * NM, v.yNm) &&
          nearTrack(created.getState_HoleDiameter() * NM, v.holeNm) &&
          nearTrack(created.getState_Diameter() * NM, v.diameterNm),
        `新增过孔几何核验不符：${v.net}`,
      );
      createdViaIds.push(id);
    }
    verifyCombinedReadback(base, await readScene(eda, target, { ignoreSelection: true }), plan, createdIds, strokes, createdViaIds, vias);
    await guard();
    committing = true;
    requireState((await doc.commitCommandGroup(group)) === true, '提交回执不确定');
    verifyCombinedReadback(base, await readScene(eda, target, { ignoreSelection: true }), plan, createdIds, strokes, createdViaIds, vias);
    return { moved: plan.moves.length, addedTracks: createdIds.length, addedVias: createdViaIds.length };
  } catch (error) {
    if (committing || !group) {
      throw new Error(`命令组状态或提交后回读不确定，请停手检查，不要重试。${error}`);
    }
    try {
      await assertCanvas(eda, target);
      requireState((await doc.rollbackCommandGroup(group)) === true, '未确认回滚');
      requireState(boardStateJson(await readScene(eda, target, { ignoreSelection: true })) === stamp, '回滚后基线不符');
    } catch (reason) {
      throw new Error(`无法确认回滚，请停手检查，不要重试。${reason} / ${error}`);
    }
    throw new Error(`本次已整组回滚并核验。${error}`);
  }
}
