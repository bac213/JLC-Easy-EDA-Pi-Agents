// Synthetic, versioned scenes in nm. No project IDs, source files or library dependencies.
const mm = n => Math.round(n * 1e6);
const box = (x,y,w,h) => ({minXNm:mm(x-w/2),minYNm:mm(y-h/2),maxXNm:mm(x+w/2),maxYNm:mm(y+h/2)});
const pin = (id,n,net,x,y,w=.35,h=.35) => ({id:id+'.'+n,number:String(n),net,layer:1,xNm:mm(x),yNm:mm(y),bounds:box(x,y,w,h)});
function body(id,x,y,w,h,pins) {
  const frame=box(x,y,w,h);
  return {id,ref:id,xNm:mm(x),yNm:mm(y),frame,bounds:frame,layer:1,rotation:0,fixed:id==='U1',pins};
}
// Each tuple gives the anchor pad, passive dimensions, starting polarity and second net.
export function sample(rows, obstacles=[]) {
  const anchor=body('U1',0,0,8,8,rows.map(([x,y],i)=>pin('U1',i+1,'S'+i,x,y)));
  const parts=[anchor,...rows.map(([, , w=2.8,h=1.2,sign=1,net='GND'],i)=>{
    const x=32+i*4,id=(i%2?'C':'R')+(i+1);
    return body(id,x,0,w,h,[pin(id,1,'S'+i,x+sign*w/4,0,h*.55,h*.6),pin(id,2,net,x-sign*w/4,0,h*.55,h*.6)]);
  })];
  return {target:{project:'offline',pcb:'v1',tab:'fixture'},board:box(0,0,40,40),outlineId:'edge',parts,
    selected:parts.map(p=>p.id).sort(),silk:[],obstacles:obstacles.map((r,i)=>({id:'o'+i,layer:1,net:'',type:'Region',bounds:box(...r)}))};
}
export function casesV1() {
  const mixed=sample([[-3.7,0,2.8,1.2,1,'PAIR'],[0,3.7,1.6,.8,-1,'PAIR'],[3.7,0,2,1],[0,-3.7,3,1.5,-1]]);
  const ink=structuredClone(mixed);
  ink.silk.push({id:'far',owner:'R1',type:'Attribute',layer:3,locked:false,bounds:box(55,72,18,14)});
  const locked=sample([[3.7,0],[0,3.7],[-3.7,0]]);
  locked.parts[1].fixed=true;locked.parts[2].pins[0].net=locked.parts[0].pins[1].net='VCC';
  return [ ['reverse',sample([[3.7,0,2.8,1.8]])],['vertical',sample([[0,3.7]])],['mixed',mixed],['detached-silk',ink],
    ['guard',locked],['obstacle',sample([[0,3.7],[3.7,0]],[[0,5,4,1]])],
    ['dense',sample(Array.from({length:12},(_,i)=>[(i%6-2.5)*1.1,i<6?3.7:-3.7,i%2?1.6:2.1,.8,i%3?1:-1]))],
    ['blocked',sample([[0,3.7]],[[0,0,28,28]])] ];
}
