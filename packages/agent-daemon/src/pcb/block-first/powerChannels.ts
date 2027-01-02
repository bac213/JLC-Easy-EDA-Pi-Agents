// Placement-free estimates only. An owner is a module, not a coordinate.
// A cut encloses a complete module. Its crossings can use different faces.
export type RailSpec={net:string;width_mm:number;sources:string[]};
type Layer={id:number;reserved_mm:number};
type Link={net:string;from:string;to:string};
type Dimensions={width_mm:number;clearance_mm:number;layers:Layer[]};
const um=(x:number)=>Math.round(x*1000);

export function requiredOpening(signals:number,rails:number[],dims:Dimensions) {
  const {layers}=dims;
  if (!Number.isInteger(signals)||signals<0||!layers.length||new Set(layers.map(l=>l.id)).size!==layers.length||
      [dims.width_mm,...rails].some(w=>!Number.isFinite(w)||um(w)<=0)||
      [dims.clearance_mm,...layers.map(l=>l.reserved_mm)].some(w=>!Number.isFinite(w)||w<0))
    throw new Error('通道尺寸或层配置无效');
  // One clearance on each outside edge. A contiguous reserved strip includes
  // its own obstacle clearance. Split windows need a separate packing check.
  const gap=um(dims.clearance_mm);
  const rows=layers.map(l=>({layer:l.id,used:um(l.reserved_mm),signals:0,rails:[] as number[]}));
  const cheapest=(width:number)=>rows.reduce((best,row)=>{
    const size=(r:typeof row)=>r.used+width+gap+(r.signals+r.rails.length?0:gap);
    return size(row)<size(best)?row:best;
  });
  const add=(width:number,rail:boolean)=>{
    const row=cheapest(width);
    row.used+=width+gap+(row.signals+row.rails.length?0:gap);
    if (rail) row.rails.push(width/1000);
    else row.signals++;
  };
  for (const w of [...rails].sort((a,b)=>b-a)) add(um(w),true);
  for (let i=0;i<signals;i++) add(um(dims.width_mm),false);
  return {span_mm:Math.max(...rows.map(r=>r.used))/1000,
    layers:rows.map(({used,...r})=>({...r,span_mm:used/1000}))};
}

export function powerChannels(input:{
  owner:Map<string,string>;groups:Map<string,string[]>;rails:RailSpec[];
  signals:string[];ground:string[];sensitive:string[];dims:Dimensions;
}) {
  const {owner,groups,rails,signals,ground,sensitive,dims}=input;
  const categories=[...rails.map(r=>r.net),...signals,...sensitive,...ground];
  if (new Set(categories).size!==categories.length||categories.length!==groups.size||categories.some(n=>!groups.has(n)))
    throw new Error('网络分类不完整或重复');
  const pins=new Set<string>();
  const byNet=new Map<string,Map<string,number>>();
  for (const [net,pp] of groups) {
    const counts=new Map<string,number>();
    for (const p of pp) {
      const dot = p.lastIndexOf('.');
      const id = dot > 0 && dot < p.length - 1 ? owner.get(p.slice(0, dot)) : undefined;
      if (!id||pins.has(p)) throw new Error('无归属或重复端点 '+p);
      pins.add(p);
      counts.set(id,(counts.get(id)??0)+1);
    }
    byNet.set(net,counts);
  }
  const modules=[...new Set(owner.values())].sort();
  const together=(a:string,b:string)=>signals.filter(n=>byNet.get(n)!.has(a)&&byNet.get(n)!.has(b)).length;
  const trees=rails.map(({net,width_mm,sources})=>{
    const pp=groups.get(net)!;
    if (!sources.length||sources.some(s=>!pp.includes(s))||!(width_mm>0 && Number.isFinite(width_mm)))
      throw new Error('供电源端或线宽未经核对 '+net);
    const roots=new Set(sources.map(p=>{
      const dot = p.lastIndexOf('.');
      return dot > 0 ? owner.get(p.slice(0, dot))! : '';
    }));
    if (roots.size!==1) throw new Error('多处电源入口需要显式分流方案 '+net);
    const root=[...roots][0];
    const counts=byNet.get(net)!;
    const sinks=[...counts.keys()].filter(n=>n!==root).sort();
    const star=sinks.map(to=>({net,from:root,to}));
    // Alternative module tree follows high signal adjacency. Also score a
    // star to expose shared-channel competition before choosing any poses.
    const joined=[root],shared:Link[]=[];
    while (joined.length<counts.size) {
      const options=joined.flatMap(from=>sinks.filter(to=>!joined.includes(to)).map(to=>
        ({from,to,weight:together(from,to)})));
      const {from,to}=options.sort((a,b)=>b.weight-a.weight)[0];
      joined.push(to);
      shared.push({net,from,to});
    }
    return {net,width_mm,root,sources,pads:pp.length,loads:Object.fromEntries(counts),star,shared};
  });
  function variant(mode:'star'|'shared') {
    const links=trees.flatMap(r=>r[mode]);
    return modules.map(id=>{
      const crossing=(net:string)=>byNet.get(net)!.has(id)&&byNet.get(net)!.size>1;
      const signal_count=signals.filter(crossing).length;
      const power=links.filter(e=>e.from===id||e.to===id).map(e=>e.net);
      const widths=power.map(n=>rails.find(r=>r.net===n)!.width_mm);
      return {id,signal_count,power,protected_crossings:sensitive.filter(crossing),
        ground_pads:ground.reduce((sum,n)=>sum+(byNet.get(n)!.get(id)??0),0),
        signal_only_mm:requiredOpening(signal_count,[],dims).span_mm,
        combined:requiredOpening(signal_count,widths,dims)};
    });
  }
  return {trees,star:variant('star'),shared:variant('shared')};
}
