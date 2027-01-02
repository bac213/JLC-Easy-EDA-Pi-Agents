// Focused reader for the top-side, two-layer run-01 example. Python only
// unpacks the single UTF-8 text stream. No extraction to disk or editor API.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isGndNetName } from '../dist/pcb/localStageService.js';
import { prepare, terminals } from './whole-board-input.mjs';

function documents(file) {
  const raw=execFileSync('python',['-c',[
    'import sys,zipfile',
    'z=zipfile.ZipFile(sys.argv[1])',
    '[entry]=[i for i in z.infolist() if i.filename.endswith(".epru")]',
    'assert entry.file_size < 32000000',
    'sys.stdout.buffer.write(z.read(entry))',
  ].join('\n'),file],{encoding:'utf8',maxBuffer:32000000});
  const docs=[];
  for (const row of raw.split(/\r?\n/).filter(Boolean)) {
    const i=row.indexOf('||');
    const header=JSON.parse(row.slice(0,i));
    const value=row.slice(i+2).trim().replace(/\|$/,'');
    const body=value?JSON.parse(value):null;
    if (header.type==='DOCHEAD') docs.push({head:body,rows:[]});
    docs.at(-1).rows.push({type:header.type,id:header.id,...body});
  }
  return docs;
}
const nm=v=>Math.round(v*25400);
const point=(x,y)=>({xNm:nm(x),yNm:nm(y)});
const box=(x,y,w,h)=>({minXNm:nm(x-w/2),maxXNm:nm(x+w/2),minYNm:nm(y-h/2),maxYNm:nm(y+h/2)});
const rad=a=>a*Math.PI/180;
const groups={
  usb:'J1 D3 R1 R2',charge:'U1 C1 C2 C3 C4 R3 R4 R5 R8 D1 D2',protection:'U2 Q1 R6 R7 C5',
  battery:'J2',power_switch:'SW1',timer:'U3 R9 R10 C6 C7 C10 C11',
  driver:'Q2 R11 R12 R13 R14 C8 C9',led_ring:'D4 R15 D5 R16 D6 R17 D7 R18 D8 R19 D9 R20',
};
export function exampleInput(file) {
  const docs=documents(file),boards=docs.filter(d=>d.head.docType==='PCB');
  assert.equal(boards.length,1);
  const rows=boards[0].rows;
  const of=type=>rows.filter(r=>r.type===type);
  const footprints=new Map(docs.filter(d=>d.head.docType==='FOOTPRINT').map(d=>[d.head.uuid,d.rows.filter(r=>r.type==='PAD')]));
  const padNets=new Map(of('PAD_NET').map(r=>{
    const [,id,num,pad]=JSON.parse(r.id);
    return [id+'.'+pad,{num,net:r.padNet}];
  }));
  const parts=of('COMPONENT').map(c=>{
    assert.equal(c.layerId,1);
    const attrs=Object.fromEntries(of('ATTR').filter(a=>a.parentId===c.id).map(a=>[a.key,a.value]));
    const ref=attrs.Designator,angle=rad(c.angle);
    const pins=footprints.get(attrs.Footprint).map(p=>{
      const pair=padNets.get(c.id+'.'+p.id);
      assert.equal(pair.num,p.num);
      const x=c.x+p.centerX*Math.cos(angle)-p.centerY*Math.sin(angle);
      const y=c.y+p.centerX*Math.sin(angle)+p.centerY*Math.cos(angle);
      const a=angle+rad(p.padAngle),co=Math.abs(Math.cos(a)),si=Math.abs(Math.sin(a));
      const {width:w,height:h}=p.defaultPad;
      const bounds=box(x,y,w*co+h*si,h*co+w*si);
      // J1 has two pairs of shell pads numbered 13 and 14, all on ground.
      const number=ref==='J1'&&p.layerId===12?p.num+'#'+p.id:p.num;
      if (number!==p.num) assert.equal(pair.net,'GND');
      return {id:c.id+p.id,number,net:pair.net,layer:p.layerId,bounds,...point(x,y)};
    });
    const bounds=Object.fromEntries(['minXNm','maxXNm','minYNm','maxYNm'].map(k=>[k,Math[k.slice(0,3)](...pins.map(p=>p.bounds[k]))]));
    return {id:c.id,ref,...point(c.x,c.y),rotation:c.angle,bounds,frame:bounds,holes:[],pins,
      layer:c.layerId,fixed:c.locked,addIntoBom:true};
  });
  const pins=parts.flatMap(p=>p.pins);
  assert.equal(parts.length,48);
  assert.equal(pins.length,132);
  assert.equal(padNets.size,pins.length);
  const lines=of('LINE');
  const matched=pins.filter(k=>k.net && lines.some(l=>l.netName===k.net &&
    (k.layer===l.layerId||k.layer===12) && ['start','end'].some(pre=>{
      const x=nm(l[pre+'X']),y=nm(l[pre+'Y']);
      return x>=k.bounds.minXNm && x<=k.bounds.maxXNm && y>=k.bounds.minYNm && y<=k.bounds.maxYNm;
    })));
  const wired= pins.filter(k=>k.net && !isGndNetName(k.net));
  const confirmed=matched.filter(k=>!isGndNetName(k.net));
  assert(confirmed.length>=wired.length*.9,'Footprint transform did not match archived traces');
  const [border]=of('POLY').filter(p=>p.layerId===11);
  const [shape,x,y,w,h,angle,radius]=border.path;
  assert(shape==='R' && !x && !y && !angle && radius>0);
  const boardPolygon=[];
  for (const [i,[cx,cy]] of [[w-radius,-radius],[radius,-radius],[radius,-h+radius],[w-radius,-h+radius]].entries())
    for (let j=0;j<=8;j++) {
      const a=rad(90*i+j*90/8);
      boardPolygon.push(point(cx+radius*Math.cos(a),cy+radius*Math.sin(a)));
    }
  const obstacles=of('PAD').map(p=>({id:p.id,layer:p.layerId,type:'Pad',net:'',
    bounds:box(p.centerX,p.centerY,p.defaultPad.width,p.defaultPad.height)}));
  assert.equal(obstacles.length,4);
  const copperLayers=of('LAYER').filter(l=>l.use&&['TOP','BOTTOM','SIGNAL'].includes(l.layerType))
    .map(l=>({id:l.layerId,name:l.layerName,signal:true}));
  assert.deepEqual(copperLayers.map(l=>l.id),[1,2]);
  const scene={target:{project:'example',pcb:'555'},selected:[],silk:[],board:box(w/2,-h/2,w,h),
    boardPolygon,boardAreaMm2:w*h*.0254**2,parts,obstacles,copperLayers,tracks:lines,vias:of('VIA'),pours:of('POUR')};
  const nets=terminals(parts);
  const classes=new Map([...nets.keys()].map(n=>[n,isGndNetName(n)?'ground':
    ['VDD_SYS','VBUS_5V','VBAT_1S','GND_BAT'].includes(n)?'power':'signal']));
  const assignments=Object.entries(groups).map(([id,s])=>({id,refs:s.split(' ')}));
  // The driver and six cathodes form one seven-pad tree. Test ownership only,
  // keeping every pose and all distributed LED series resistors in place.
  const regroup=assignments.filter(b=>b.id!=='driver').map(b=>b.id==='led_ring'?
    {...b,refs:[...b.refs,...groups.driver.split(' ')]}:b);
  return prepare({scene,groups:nets,classes,assignments,regroup,meta:{board:'555',
    checked_non_ground_pads:wired.length,matching_trace_endpoints:confirmed.length,
    source:'run-01-deepseek',regroup:'driver + led_ring'}});
}
