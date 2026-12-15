import type { PlacementTarget } from './placementIr.js';
import { requireState, type Scene } from './scene.js';

type Target = Pick<PlacementTarget,'project'|'pcb'>;
type SchPart = {
  uniqueId:string; ref:string; sheetIndex?:number; addIntoBom?:boolean; convertToPcb?:boolean;
  pins:{number:string;net:string;name:string}[];
};
export type SchematicSnapshot = Target & {schematic:string; parts:SchPart[]};
type Entry = {props?:Record<string,unknown>;pinInfoMap?:Record<string,{number?:unknown;name?:unknown;net?:unknown}>};
const text=(x:unknown)=>typeof x==='string'||typeof x==='number'?String(x).trim():'';
function flag(x:unknown) {
  if (typeof x==='boolean') return x;
  const value=text(x);
  if (/^(?:yes|true|1|是)$/i.test(value)) return true;
  if (/^(?:no|false|0|否)$/i.test(value)) return false;
}

// Read only the active schematic. Never open or activate a page to obtain a netlist.
export async function captureSchematic(eda:EDA, target:Target):Promise<SchematicSnapshot> {
  async function context() {
    const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
    requireState(target.project && target.pcb && d?.documentType===1 && d.tabId && d.uuid &&
      d.parentProjectUuid===target.project,'请打开目标 PCB 所属工程的原理图页');
    const boards=(await eda.dmt_Board.getAllBoardsInfo()).filter(b=>b.pcb?.uuid===target.pcb &&
      b.parentProjectUuid===target.project && b.pcb.parentProjectUuid===target.project);
    const sch=boards[0]?.schematic;
    requireState(boards.length===1 && sch?.uuid && sch.parentProjectUuid===target.project &&
      sch.page.some(p=>p.uuid===d.uuid && p.parentSchematicUuid===sch.uuid),'原理图页与 PCB 关联不唯一或不匹配');
    return {tab:d.tabId,page:d.uuid,schematic:sch.uuid};
  }
  const before=await context();
  const raw=await eda.sch_Netlist.getNetlist();
  requireState(raw && JSON.stringify(before)===JSON.stringify(await context()),'网表为空或采集时切换了页面');
  const doc=JSON.parse(raw) as {projectId?:string;components?:Record<string,Entry>};
  requireState(doc.projectId===target.project && doc.components && !Array.isArray(doc.components) &&
    Object.keys(doc.components).length,'网表工程标识不符或缺少器件');
  const parts=Object.entries(doc.components).map(([uniqueId,entry])=>{
    const props=entry.props??{};
    const sheet=/^\$(\d+)[IN]/i.exec(text(props['Channel ID']));
    const pins=Object.entries(entry.pinInfoMap??{}).map(([k,p])=>({
      number:text(p.number)||k,net:text(p.net),name:text(p.name)
    }));
    return {uniqueId,ref:text(props.Designator),sheetIndex:sheet?Number(sheet[1]):undefined,
      addIntoBom:flag(props['Add into BOM']),convertToPcb:flag(props['Convert to PCB']),pins};
  });
  return {project:target.project,pcb:target.pcb,schematic:before.schematic,parts};
}

function duplicates(values:(string|undefined)[]) {
  const seen=new Set<string>(), repeated=new Set<string>();
  for (const v of values) if (v) {
    if (seen.has(v)) repeated.add(v);
    seen.add(v);
  }
  return repeated;
}
function signature(pins:{number:string;net:string}[]) {
  // A single electrical pin can have several identical lands.
  return JSON.stringify([...new Set(pins.map(p=>JSON.stringify([p.number,p.net])))].sort());
}

// Advisory only. A stale or partially matched schematic must never grant a placement.
export function matchSchematic(scene:Scene,sch:SchematicSnapshot) {
  requireState(sch.project===scene.target.project && sch.pcb===scene.target.pcb && sch.schematic,'跨工程或跨 PCB 快照');
  const byId=new Map(sch.parts.map(p=>[p.uniqueId,p]));
  const seen=new Set<string>();
  const repeatedIds=new Set<string>(), repeatedRefs=new Set<string>();
  for (const parts of [sch.parts,scene.parts]) {
    for (const id of duplicates(parts.map(p=>p.uniqueId))) repeatedIds.add(id);
    for (const ref of duplicates(parts.map(p=>p.ref.toUpperCase()))) repeatedRefs.add(ref);
  }
  const matches:SchPart[]=[], issues:{ref:string;reason:string}[]=[];
  for (const p of scene.parts) {
    const id=p.uniqueId;
    const s=id?byId.get(id):undefined;
    if (id) seen.add(id);
    let reason='';
    if (!id || !s) reason='缺少对应 UniqueId';
    else if (repeatedIds.has(id) || repeatedRefs.has(p.ref.toUpperCase())) reason='身份重复';
    else if (!p.ref || s.ref!==p.ref) reason='位号不符';
    else if (s.convertToPcb===false) reason='原理图标记不转 PCB';
    else if (s.addIntoBom===undefined || p.addIntoBom===undefined) reason='BOM 状态未知';
    else if (s.addIntoBom!==p.addIntoBom) reason='BOM 状态冲突';
    else if (!s.pins.length || signature(s.pins)!==signature(p.pins)) {
      const wired=s.pins.filter(pin=>pin.net);
      reason=wired.length && signature(wired)===signature(p.pins.filter(pin=>pin.net))
        ? '联网脚一致，未联网脚号有差异' : '脚号或网络不符';
    }
    if (reason || !s) issues.push({ref:p.ref,reason});
    else matches.push(s);
  }
  for (const p of sch.parts) if (!seen.has(p.uniqueId) && p.convertToPcb!==false)
    issues.push({ref:p.ref,reason:'PCB 缺少对应 UniqueId'});
  return {matches,issues};
}
