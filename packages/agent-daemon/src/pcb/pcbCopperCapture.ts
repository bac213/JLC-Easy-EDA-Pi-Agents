import { capture } from './pcbCapture.js';
import { revision } from './pcbCanvasTx.js';
import { assertCanvas, requireState, NM, type Scene } from './scene.js';

// The 4.1.128 API exposes an untyped rule deck. Only accept the observed
// single default table; never guess the unit, an override or a layer index.
type RecordData=Record<string,any>;
function defaultRule(group:RecordData|undefined) {
  const defs=Object.values(group??{}).filter(v=>v?.isSetDefault===true);
  requireState(defs.length===1 && defs[0].unit==='mm','补线需要唯一的 mm 默认规则');
  return defs[0] as RecordData;
}
function positive(value:unknown):number {
  requireState(typeof value==='number' && Number.isFinite(value) && value>0 && value<=100,'线宽或间距缺失');
  return value;
}
export async function readCopperRules(d:EDA['pcb_Drc'],requested:string[]) {
  const c=(await d.getCurrentRuleConfiguration())?.config;
  const width=defaultRule(c?.Physics?.Track).form;
  const space=defaultRule(c?.Spacing?.['Safe Spacing']);
  requireState(width?.status===1 && Object.keys(width.data??{}).join()==='1' &&
    space.status===0 && Object.keys(space.tables??{}).join()==='1' && space.tables[1].status===1 &&
    space.column?.[0]==='Track' && Array.isArray(space.row),'暂不支持分层或自定义间距表');
  const w=width.data[1],values=space.tables[1].content;
  const distances=(space.row as string[]).map((_,i)=>Math.ceil(positive(values?.[i]?.[0])*1e6));
  const gap=(name:string)=>{
    const value=distances[space.row.indexOf(name)];
    requireState(Number.isSafeInteger(value),'缺少间距项：'+name);
    return value;
  };
  const rules={minWidth:Math.ceil(positive(w?.minValue)*1e6),width:Math.round(positive(w?.defaultValue)*1e6),
    maxWidth:Math.floor(positive(w?.maxValue)*1e6),pad:gap('SMD Pad'),
    track:gap('Track'),edge:gap('Board Outline'),other:Math.max(...distances)};
  requireState(rules.minWidth<=rules.width && rules.width<=rules.maxWidth,'默认线宽超出规则范围');
  const empty=(a:unknown)=>Array.isArray(a)&&!a.length;
  const creepage=c.Spacing['Creepage Distance'];
  const lengths=c.Physics['Net Length Range'];
  if(creepage) requireState(defaultRule(creepage).form?.creepageDistance===0,'暂不支持爬电距离约束');
  if(lengths) {
    const limit=defaultRule(lengths).form;
    requireState(limit?.netLengthMin===0 && limit?.netLengthMax===0,'暂不支持指定网络长度范围');
  }
  const minimum=c['Copper Analysis']?.['Minimum Copper Width'];
  requireState(!minimum || empty(minimum),'暂不支持额外最小铜宽规则');
  const matrix=await d.getNetByNetRules();
  requireState(empty(matrix?.['Safe Spacing']) && empty(matrix?.['Creepage Distance']) &&
    Object.values(matrix).every(empty) && empty(await d.getRegionRules()) && empty(await d.getAllNetClasses()) &&
    empty(await d.getAllEqualLengthNetGroups()) && empty(await d.getAllPadPairGroups()),
    '存在区域、网络类、成组或网间特殊规则，本版不能核实');
  const pairs=await d.getAllDifferentialPairs();
  requireState(Array.isArray(pairs) && pairs.every(p=>p?.positiveNet && p?.negativeNet),'差分规则不可核实');
  const diff=new Set(pairs.flatMap(p=>[p.positiveNet,p.negativeNet]));
  const all=await d.getNetRules();
  requireState(Array.isArray(all) && all.every(n=>n.type==='net' && n['Safe Spacing']==='default' &&
    !n['Creepage Distance'] && !n.targetNet),'异网间距存在未支持的覆盖规则');
  const nets=requested.filter(net=>{
    const rows=all.filter(n=>n.name===net);
    return !diff.has(net) && rows.length===1 && rows[0].Track==='default' &&
      (!rows[0]['Net Length Range'] || rows[0]['Net Length Range']==='default') && !rows[0]['Net Length Tolerance'];
  });
  let viaSpec: { holeNm: number; diameterNm: number } | undefined;
  try {
    const viaDefs = Object.values(c?.Physics?.Via ?? {}).filter((v: any) => v?.isSetDefault === true);
    if (viaDefs.length === 1 && (viaDefs[0] as RecordData)?.unit === 'mm') {
      const form = (viaDefs[0] as RecordData).form;
      const row = form?.data?.[1] ?? form?.data?.['1'];
      const hole = Number(
        form?.holeDefaultValue ??
          form?.holeDiameter ??
          row?.holeDefaultValue ??
          row?.holeDiameter ??
          row?.drillDefaultValue ??
          0,
      );
      const dia = Number(
        form?.defaultValue ??
          form?.diameter ??
          row?.defaultValue ??
          row?.diameter ??
          row?.outerDefaultValue ??
          0,
      );
      if (Number.isFinite(hole) && Number.isFinite(dia) && hole > 0 && dia > hole && dia <= 5) {
        viaSpec = { holeNm: Math.round(hole * 1e6), diameterNm: Math.round(dia * 1e6) };
      }
    }
  } catch {
    /* optional via rule extraction */
  }
  return {rules,nets,...(viaSpec?{viaSpec}:{})};
}

export async function copper(eda:EDA,input:{target:Scene['target'];ids:string[];stamp:string}) {
  const {target,ids}=input;
  const source=await revision(eda);
  const {scene,stamp}=await capture(eda,{target,ignoreSelection:true});
  requireState(stamp===input.stamp,'画布几何已变化，补线预览已失效');
  const parts=scene.parts.filter(p=>ids.includes(p.id));
  requireState(ids.length<=25 && parts.length===ids.length,'补线范围与画布不符');
  const requested=[...new Set(parts.flatMap(c=>c.pins.map(p=>p.net)).filter(Boolean))];
  const read=()=>readCopperRules(eda.pcb_Drc,requested);
  const rules=await read();
  const pads:string[]=[];
  // Typed pad geometry is rounded to 0.1 mil in this editor. Cross-check
  // shape and centre with the high resolution primitive summary. A bbox
  // alone is never evidence that the centre contains copper.
  const near=(mil:number,nm:number)=>Number.isFinite(mil) && Math.abs(mil*NM-nm)<=NM/10;
  for(const c of parts) {
    const pins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.id);
    for(const q of pins??[]) {
      const pin=c.pins.find(p=>p.id===q.getState_PrimitiveId());
      const shape=q.getState_Pad(),angle=q.getState_Rotation(),special=q.getState_SpecialPad();
      if(!pin || q.getState_Hole()!==null || !Array.isArray(special) || special.length ||
        !shape || !['RECT','ELLIPSE'].includes(shape[0]) || !Number.isInteger(angle/90) ||
        pin.number!==q.getState_PadNumber() || pin.net!==q.getState_Net() || pin.layer!==q.getState_Layer() ||
        !near(q.getState_X(),pin.xNm) || !near(q.getState_Y(),pin.yNm)) continue;
      const b=pin.bounds;
      if(near(Number(shape[angle%180?2:1]),b.maxXNm-b.minXNm) &&
        near(Number(shape[angle%180?1:2]),b.maxYNm-b.minYNm)) pads.push(pin.id);
    }
  }
  const isCopperLayer = (id: number) => id === 1 || id === 2 || (id >= 15 && id <= 44);
  const lines=(await eda.pcb_PrimitiveLine.getAll()).filter(l=>isCopperLayer(l.getState_Layer())).map(l=>({
    id:l.getState_PrimitiveId(),net:l.getState_Net(),layer:l.getState_Layer(),width:Math.round(l.getState_LineWidth()*NM),
    a:{xNm:Math.round(l.getState_StartX()*NM),yNm:Math.round(l.getState_StartY()*NM)},
    b:{xNm:Math.round(l.getState_EndX()*NM),yNm:Math.round(l.getState_EndY()*NM)}
  }));
  let vias: Array<{ id: string; net: string; xNm: number; yNm: number; holeNm: number; diameterNm: number }> = [];
  try {
    const rawVias = await eda.pcb_PrimitiveVia?.getAll?.();
    if (Array.isArray(rawVias)) {
      vias = rawVias
        .map((v) => ({
          id: String(v.getState_PrimitiveId() ?? ''),
          net: String(v.getState_Net() ?? ''),
          xNm: Math.round(Number(v.getState_X()) * NM),
          yNm: Math.round(Number(v.getState_Y()) * NM),
          holeNm: Math.round(Number(v.getState_HoleDiameter()) * NM),
          diameterNm: Math.round(Number(v.getState_Diameter()) * NM),
        }))
        .filter(
          (v) =>
            Number.isSafeInteger(v.xNm) &&
            Number.isSafeInteger(v.yNm) &&
            Number.isSafeInteger(v.diameterNm) &&
            v.diameterNm > 0,
        );
    }
  } catch {
    /* optional in minimal mocks */
  }
  requireState(JSON.stringify(rules)===JSON.stringify(await read()) && source===await revision(eda),
    '补线采样期间画布或规则变化');
  await assertCanvas(eda,target);
  return {stamp,...rules,pads,lines,...(vias.length?{vias}:{})};
}
export type CopperEvidence=Awaited<ReturnType<typeof copper>>;
