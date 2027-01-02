import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Scene} from '../scene.js';
import {digest,measureRouting} from './routingMetrics.js';

type NormPart = [ref: string, layer: number, rotCentideg: number, xNm: number, yNm: number];
type NormTrack = [net: string, layer: number, widthNm: number, ax: number, ay: number, bx: number, by: number];
type NormVia = [net: string, xNm: number, yNm: number, holeNm: number, diaNm: number];
type NormGeom = { parts: NormPart[]; tracks: NormTrack[]; vias: NormVia[] };

type Observation={stamp:string;non_gnd:number;islands:string;placement:string;copper:string};
type Pending={
  control_id:string;before:Observation;expected:Observation;
  before_geom?:NormGeom;expected_geom?:NormGeom;
  checkpoint_id?:string;staged_id?:string;corrupted?:boolean;
};
export type LandingCheck={status:'matched'|'hold'|'original'|'acknowledged';control_id:string;
  checkpoint_id?:string;staged_id?:string;expected:Observation;actual?:Observation;reason?:string};
const dir=(ws:string)=>path.join(ws,'.eda-agent','pcb-landing-check');
const file=(ws:string,s:Scene)=>path.join(dir(ws),digest([s.target.project,s.target.pcb])+'.json');
const um=(nm:number)=>Math.round(nm/1000);
const normRot=(deg:number)=>Math.round((((deg%360)+360)%360)*100); // 0.01° precision
const point=(p:{xNm:number;yNm:number})=>[um(p.xNm),um(p.yNm)];
const rows=(values:unknown[])=>values.map(v=>JSON.stringify(v)).sort();

function extractNormGeom(s: Scene): NormGeom {
  const parts: NormPart[] = s.parts
    .map((p): NormPart => [p.ref, p.layer, normRot(p.rotation), Math.round(p.xNm), Math.round(p.yNm)])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1] || a[3] - b[3] || a[4] - b[4]);
  const tracks: NormTrack[] = (s.tracks ?? [])
    .map((t): NormTrack => {
      const aFirst = t.a.xNm < t.b.xNm || (t.a.xNm === t.b.xNm && t.a.yNm <= t.b.yNm);
      const p1 = aFirst ? t.a : t.b;
      const p2 = aFirst ? t.b : t.a;
      return [t.net, t.layer, Math.round(t.widthNm), Math.round(p1.xNm), Math.round(p1.yNm), Math.round(p2.xNm), Math.round(p2.yNm)];
    })
    .sort((a, b) =>
      a[0].localeCompare(b[0]) || a[1] - b[1] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5] || a[6] - b[6] || a[2] - b[2],
    );
  const vias: NormVia[] = (s.vias ?? [])
    .map((v): NormVia => [v.net, Math.round(v.xNm), Math.round(v.yNm), Math.round(v.holeNm), Math.round(v.diameterNm)])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4]);
  return { parts, tracks, vias };
}

/**
 * Tolerance-aware geometry match (`tolNm = 1500 nm = 1.5 µm`) so EasyEDA Pro mil↔nm
 * round-trip jitter (±12.7 nm across `.xxx5 mm` boundaries) never causes false `hold`s,
 * while genuine displacement, swapped nets, or altered widths/diameters still hold.
 */
function geometryMatches(a?: NormGeom, b?: NormGeom, tolNm = 1500): boolean {
  if (!a || !b) return false;
  if (a.parts.length !== b.parts.length || a.tracks.length !== b.tracks.length || a.vias.length !== b.vias.length) {
    return false;
  }
  const rotDiff = (r1: number, r2: number) => {
    const d = Math.abs(r1 - r2) % 36000;
    return Math.min(d, 36000 - d);
  };
  for (let i = 0; i < a.parts.length; i++) {
    const x = a.parts[i], y = b.parts[i];
    if (x[0] !== y[0] || x[1] !== y[1] || rotDiff(x[2], y[2]) > 5) return false;
    if (Math.abs(x[3] - y[3]) > tolNm || Math.abs(x[4] - y[4]) > tolNm) return false;
  }
  // Tracks/vias with identical net & layer may tie-break differently across ±12 nm jitter,
  // so group by (net, layer) and greedily match within tolNm.
  const matchItems = <T extends unknown[]>(
    xs: T[],
    ys: T[],
    keyOf: (item: T) => string,
    close: (u: T, v: T) => boolean,
  ): boolean => {
    const byKey = new Map<string, T[]>();
    for (const y of ys) {
      const k = keyOf(y);
      const list = byKey.get(k);
      if (list) list.push(y);
      else byKey.set(k, [y]);
    }
    for (const x of xs) {
      const list = byKey.get(keyOf(x));
      if (!list || list.length === 0) return false;
      const idx = list.findIndex((cand) => close(x, cand));
      if (idx < 0) return false;
      list.splice(idx, 1);
    }
    return true;
  };
  const tracksOk = matchItems(
    a.tracks,
    b.tracks,
    (t) => `${t[0]}\0${t[1]}`,
    (u, v) =>
      Math.abs(u[2] - v[2]) <= tolNm &&
      ((Math.abs(u[3] - v[3]) <= tolNm && Math.abs(u[4] - v[4]) <= tolNm &&
        Math.abs(u[5] - v[5]) <= tolNm && Math.abs(u[6] - v[6]) <= tolNm) ||
       (Math.abs(u[3] - v[5]) <= tolNm && Math.abs(u[4] - v[6]) <= tolNm &&
        Math.abs(u[5] - v[3]) <= tolNm && Math.abs(u[6] - v[4]) <= tolNm)),
  );
  if (!tracksOk) return false;
  return matchItems(
    a.vias,
    b.vias,
    (v) => v[0],
    (u, v) =>
      Math.abs(u[1] - v[1]) <= tolNm &&
      Math.abs(u[2] - v[2]) <= tolNm &&
      Math.abs(u[3] - v[3]) <= tolNm &&
      Math.abs(u[4] - v[4]) <= tolNm,
  );
}

function observationMatches(
  target: Observation,
  actual: Observation,
  targetGeom?: NormGeom,
  actualGeom?: NormGeom,
): boolean {
  if (actual.stamp === target.stamp) return true;
  if (actual.non_gnd !== target.non_gnd || actual.islands !== target.islands) return false;
  return geometryMatches(targetGeom, actualGeom);
}

// Primitive IDs and endpoint orientation change on editor insertion. Compare
// actual pad islands and geometry (1 µm stamp + ±1.5 µm tolerance), not just the open count.
export function observeLanding(s:Scene):Observation {
  const m=measureRouting(s,true);
  const islands=digest(rows([...m.padIslands!].map(([net,groups])=>
    [net,rows(groups.map(g=>g.map(p=>p.name).sort()))])));
  const placement=digest(rows(s.parts.map(p=>[p.ref,p.layer,normRot(p.rotation),...point(p)])));
  const copper=digest([rows((s.tracks??[]).map(t=>[t.net,t.layer,um(t.widthNm),rows([point(t.a),point(t.b)])])),
    rows((s.vias??[]).map(v=>[v.net,...point(v),um(v.holeNm),um(v.diameterNm)]))]);
  return {stamp:digest([s.target.project,s.target.pcb,placement,copper,islands,m.metrics.non_gnd]),
    non_gnd:m.metrics.non_gnd,islands,placement,copper};
}
function write(ws:string,s:Scene,p:Pending) {
  fs.mkdirSync(dir(ws),{recursive:true});
  const dest=file(ws,s),tmp=dest+'.'+randomUUID()+'.tmp';
  try {fs.writeFileSync(tmp,JSON.stringify(p),'utf8');fs.renameSync(tmp,dest);}
  finally {fs.rmSync(tmp,{force:true});}
}

export function prepareLanding(ws:string,before:Scene,expected:Scene,control_id:string,staged_id?:string) {
  const pending:Pending={
    control_id,staged_id,
    before:observeLanding(before),expected:observeLanding(expected),
    before_geom:extractNormGeom(before),expected_geom:extractNormGeom(expected),
  };
  write(ws,before,pending);
  return pending;
}
export function pendingLanding(ws?:string,s?:Scene):Pending|undefined {
  if (!ws || !s || !fs.existsSync(file(ws,s))) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file(ws,s),'utf8')) as Partial<Pending>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.control_id !== 'string' || !parsed.expected?.stamp) {
      throw new Error('schema_invalid');
    }
    return parsed as Pending;
  } catch {
    const emptyObs: Observation = { stamp: 'corrupted', non_gnd: -1, islands: 'corrupted', placement: 'corrupted', copper: 'corrupted' };
    return { control_id: 'corrupted_landing_record', before: emptyObs, expected: emptyObs, corrupted: true };
  }
}
export const hasLandingChecks=(ws?:string)=>!!ws && fs.existsSync(dir(ws)) && fs.readdirSync(dir(ws)).some(f=>f.endsWith('.json'));

export function reconcileLanding(ws:string,s:Scene,acknowledge?:string):LandingCheck|undefined {
  const p=pendingLanding(ws,s);
  if (!p) return;
  const actual=observeLanding(s);
  if (p.corrupted) {
    const status = acknowledge === actual.stamp ? 'acknowledged' : 'hold';
    if (status === 'acknowledged') fs.rmSync(file(ws,s),{force:true});
    return {
      status, control_id: p.control_id, actual, expected: p.expected,
      ...(status === 'hold' ? { reason: '落盘校验记录已损坏，请核对实板状态后传 accept_observed_stamp 解除挂起' } : {}),
    };
  }
  const actualGeom = extractNormGeom(s);
  const status = observationMatches(p.expected, actual, p.expected_geom, actualGeom)
    ? 'matched'
    : observationMatches(p.before, actual, p.before_geom, actualGeom)
      ? 'original'
      : acknowledge === actual.stamp
        ? 'acknowledged'
        : 'hold';
  if (status!=='hold') fs.rmSync(file(ws,s),{force:true});
  return {status,control_id:p.control_id,staged_id:p.staged_id,checkpoint_id:p.checkpoint_id,actual,expected:p.expected};
}
export function requireLandingResolved(ws:string|undefined,s:Scene) {
  const pending=pendingLanding(ws,s);
  if (pending) {
    if (pending.corrupted) {
      throw new Error('联合布线落盘校验记录损坏，已暂停后续写入。请用 reconcile_landing 核对实板并传 accept_observed_stamp 解除挂起');
    }
    throw new Error('联合布线落盘后尚未核对实板，已暂停后续写入。请用 reconcile_landing 核对实板及检查点 '+(pending.checkpoint_id??pending.control_id));
  }
}

// Once the editor committed, a readback error must not imply permission to
// retry the patch or undo unrelated edits. Leave a durable hold instead.
export async function confirmLanding(ws:string,before:Scene,p:Pending,checkpoint_id:string|undefined,
    read:()=>Promise<Scene>):Promise<LandingCheck> {
  const result:LandingCheck={status:'hold',control_id:p.control_id,staged_id:p.staged_id,checkpoint_id,expected:p.expected};
  try {
    write(ws,before,{...p,checkpoint_id});
    const actual=await read();
    if (file(ws,before)!==file(ws,actual)) throw new Error('实板回读目标已变化');
    result.actual=observeLanding(actual);
    const actualGeom = extractNormGeom(actual);
    if (observationMatches(p.expected, result.actual, p.expected_geom, actualGeom)) {
      fs.rmSync(file(ws,before),{force:true});
      result.status='matched';
    } else result.reason='实际位姿、铜线或焊盘连通组与预测不符';
  } catch (e) {result.reason=String(e).slice(0,220);}
  return result;
}
