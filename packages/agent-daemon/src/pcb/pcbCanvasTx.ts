import { boxInsideBoardPolygonNm } from './boardGeometry.js';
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
const nearTrack = (a: number, b: number) => Math.abs(a - b) <= 5080; // 0.2 mil native line/via rounding
function sameStrokeEndpoints(
  sxNm: number,
  syNm: number,
  exNm: number,
  eyNm: number,
  a: { xNm: number; yNm: number },
  b: { xNm: number; yNm: number },
) {
  return (
    (nearTrack(sxNm, a.xNm) && nearTrack(syNm, a.yNm) && nearTrack(exNm, b.xNm) && nearTrack(eyNm, b.yNm)) ||
    (nearTrack(sxNm, b.xNm) && nearTrack(syNm, b.yNm) && nearTrack(exNm, a.xNm) && nearTrack(eyNm, a.yNm))
  );
}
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
      const polyOk =
        !before.boardPolygon || before.boardPolygon.length < 3 || before.boardOutlineKind === 'rect'
          ? true
          : boxInsideBoardPolygonNm(b.bounds, before.boardPolygon, before.boardHoles ?? [], EDGE);
      requireState(contains(usable, b.bounds) && polyOk && actual.every(c => c === b || clear(c.bounds, b.bounds, GAP)) &&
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
  const { selected: _bs, parts, silk, obstacles: baseObstacles, tracks: _bt, ...base } = before;
  const { selected: _rs, parts: actual, silk: ink, obstacles: nextObstacles, tracks: _rt, ...rest } = result;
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
      const polyOk =
        !before.boardPolygon || before.boardPolygon.length < 3 || before.boardOutlineKind === 'rect'
          ? true
          : boxInsideBoardPolygonNm(b.bounds, before.boardPolygon, before.boardHoles ?? [], EDGE);
      requireState(
        contains(usable, b.bounds) &&
          polyOk &&
          actual.every((c) => c === b || clear(c.bounds, b.bounds, GAP)) &&
          baseObstacles.every((o) => clear(o.bounds, b.bounds, GAP)),
        `回读间距不符：${a.ref}`,
      );
    }
  }
  // Existing obstacles must stay 100% untouched; newly added primitives may ONLY be
  // authorized Line / Via primitives matching the approved (net, layer) envelopes.
  // Note: EasyEDA Pro can auto-merge collinear same-net lines or split a line at a T-junction
  // under a new primitiveId, so verify by pre-existing ID preservation + authorized geometry
  // rather than brittle 1:1 `createdIds` survival.
  requireState(
    new Set([...createdIds, ...createdViaIds]).size === strokes.length + vias.length,
    '新增铜线或过孔图元数与方案不一致',
  );
  const baseObstacleIds = new Set(baseObstacles.map((o) => o.id));
  const preserved = nextObstacles.filter((o) => baseObstacleIds.has(o.id));
  const added = nextObstacles.filter((o) => !baseObstacleIds.has(o.id));
  requireState(same(baseObstacles, preserved), '既有铜线或障碍物发生未授权变化');

  const strokeEnvelopes = new Map<string, BoundsNm>();
  for (const s of strokes) {
    const key = `${s.layer}\u0000${s.net}`;
    const pad = Math.ceil(s.widthNm / 2) + 500_000;
    const sb: BoundsNm = {
      minXNm: Math.min(s.a.xNm, s.b.xNm) - pad,
      minYNm: Math.min(s.a.yNm, s.b.yNm) - pad,
      maxXNm: Math.max(s.a.xNm, s.b.xNm) + pad,
      maxYNm: Math.max(s.a.yNm, s.b.yNm) + pad,
    };
    const prev = strokeEnvelopes.get(key);
    strokeEnvelopes.set(
      key,
      prev
        ? {
            minXNm: Math.min(prev.minXNm, sb.minXNm),
            minYNm: Math.min(prev.minYNm, sb.minYNm),
            maxXNm: Math.max(prev.maxXNm, sb.maxXNm),
            maxYNm: Math.max(prev.maxYNm, sb.maxYNm),
          }
        : sb,
    );
  }

  const addedLines = added.filter((o) => o.type === 'Line');
  const addedVias = added.filter((o) => o.type === 'Via');
  requireState(
    addedLines.length + addedVias.length === added.length,
    '回读发现非铜线/过孔的未授权新增图元',
  );
  const seenStrokeKeys = new Set<string>();
  for (const obs of addedLines) {
    const key = `${obs.layer}\u0000${obs.net}`;
    const env = strokeEnvelopes.get(key);
    requireState(
      env && contains(env, obs.bounds),
      `回读新增铜线网络、层别或边界越界：${obs.net} (L${obs.layer})`,
    );
    seenStrokeKeys.add(key);
  }
  for (const key of strokeEnvelopes.keys()) {
    requireState(seenStrokeKeys.has(key), `回读缺少已批准铜线：${key.replace('\u0000', ' ')}`);
  }
  requireState(addedVias.length === vias.length, '回读新增过孔数量不符');
  for (const obs of addedVias) {
    const matched = vias.some((v) => {
      if (v.net !== obs.net) return false;
      const rad = Math.ceil(v.diameterNm / 2) + 500_000;
      return contains(
        {
          minXNm: v.xNm - rad,
          minYNm: v.yNm - rad,
          maxXNm: v.xNm + rad,
          maxYNm: v.yNm + rad,
        },
        obs.bounds,
      );
    });
    requireState(matched, `回读新增过孔网络或位置不符：${obs.net}`);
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
  const baseObstacleIds = new Set(base.obstacles.map((o) => o.id));
  const movedParts: Array<{ id: string; x: number; y: number; rotation: number }> = [];
  const createdIds: string[] = [];
  const createdViaIds: string[] = [];
  let group: string | undefined,
    committing = false;
  try {
    group = (await doc.beginCommandGroup(vias.length ? 'Pi · 外围摆件与多层走线' : 'Pi · 外围摆件与同层补线'))?.groupId;
    requireState(group, '未取得命令组');
    for (const m of plan.moves) {
      const part = base.parts.find((p) => p.id === m.id)!;
      await guard();
      const p = await checkPose(eda, part);
      const origX = p.getState_X();
      const origY = p.getState_Y();
      const origRot = p.getState_Rotation();
      await guard();
      const expected = pose(part, m);
      await eda.pcb_PrimitiveComponent.modify(part.id, {
        x: origX + m.dxNm / NM,
        y: origY + m.dyNm / NM,
        ...(m.turn ? { rotation: expected.rotation } : {}),
      });
      movedParts.push({ id: part.id, x: origX, y: origY, rotation: origRot });
      await assertCanvas(eda, target);
      await checkPose(eda, expected);
    }
    // Match PcbPatch: register layer changes before terminating tracks on their centers.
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
      const actX = created.getState_X() * NM;
      const actY = created.getState_Y() * NM;
      const actHole = created.getState_HoleDiameter() * NM;
      const actDia = created.getState_Diameter() * NM;
      requireState(
        id &&
          created.getState_Net() === v.net &&
          nearTrack(actX, v.xNm) &&
          nearTrack(actY, v.yNm) &&
          nearTrack(actHole, v.holeNm) &&
          nearTrack(actDia, v.diameterNm),
        `新增过孔几何核验不符：${v.net} (hole=${Math.round(actHole)}/${v.holeNm}, dia=${Math.round(actDia)}/${v.diameterNm})`,
      );
      createdViaIds.push(id);
    }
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
      const actSx = created.getState_StartX() * NM;
      const actSy = created.getState_StartY() * NM;
      const actEx = created.getState_EndX() * NM;
      const actEy = created.getState_EndY() * NM;
      const actW = created.getState_LineWidth() * NM;
      requireState(
        id &&
          created.getState_Net() === s.net &&
          created.getState_Layer() === s.layer &&
          sameStrokeEndpoints(actSx, actSy, actEx, actEy, s.a, s.b) &&
          nearTrack(actW, s.widthNm),
        `新增铜线几何核验不符：${s.net} (L${created.getState_Layer()}/${s.layer}, w=${Math.round(actW)}/${s.widthNm})`,
      );
      createdIds.push(id);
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
      const rolledBack = await doc.rollbackCommandGroup(group).catch(() => false);
      let afterRollback = await readScene(eda, target, { ignoreSelection: true });
      // EasyEDA Pro's `@beta` rollbackCommandGroup can roll back component moves while leaking
      // newly created Line / Via primitives (or vice versa). Explicitly clean up any leaked
      // primitives and restore any un-reverted component poses before verifying exact baseline.
      if (boardStateJson(afterRollback) !== stamp) {
        const leakedLineIds = [
          ...new Set([
            ...afterRollback.obstacles
              .filter((o) => !baseObstacleIds.has(o.id) && o.type === 'Line')
              .map((o) => o.id),
          ]),
        ];
        if (leakedLineIds.length > 0 && typeof eda.pcb_PrimitiveLine?.delete === 'function') {
          await eda.pcb_PrimitiveLine.delete(leakedLineIds).catch(() => false);
        }
        const leakedViaIds = [
          ...new Set([
            ...afterRollback.obstacles
              .filter((o) => !baseObstacleIds.has(o.id) && o.type === 'Via')
              .map((o) => o.id),
          ]),
        ];
        if (leakedViaIds.length > 0 && typeof eda.pcb_PrimitiveVia?.delete === 'function') {
          await eda.pcb_PrimitiveVia.delete(leakedViaIds).catch(() => false);
        }
        for (const orig of movedParts.slice().reverse()) {
          const basePart = base.parts.find((p) => p.id === orig.id);
          const livePart = afterRollback.parts.find((p) => p.id === orig.id);
          if (
            basePart &&
            livePart &&
            (!near(livePart.xNm, basePart.xNm) ||
              !near(livePart.yNm, basePart.yNm) ||
              livePart.rotation !== basePart.rotation)
          ) {
            await eda.pcb_PrimitiveComponent
              .modify(orig.id, { x: orig.x, y: orig.y, rotation: orig.rotation })
              .catch(() => {});
          }
        }
        afterRollback = await readScene(eda, target, { ignoreSelection: true });
      }
      requireState(
        boardStateJson(afterRollback) === stamp,
        rolledBack ? '回滚后基线不符' : '未确认回滚且基线未恢复',
      );
    } catch (reason) {
      throw new Error(`无法确认回滚，请停手检查，不要重试。${reason} / ${error}`);
    }
    throw new Error(`本次已整组回滚并核验。${error}`);
  }
}
