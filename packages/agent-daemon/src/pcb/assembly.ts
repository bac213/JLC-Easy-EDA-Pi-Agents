import { GRID, requireState, type Body, type Scene } from './scene.js';

// mm, top/right/bottom/left at 0 degrees. The workbench edits them as
// seen from above, so a CCW quarter turn moves the right margin to the top.
export function rotateEdges(edges:unknown,angle:number) {
  requireState(Array.isArray(edges) && edges.length===4 &&
    edges.every(n=>Number.isFinite(n) && n>=0 && n<=10),'四边留空须为 0–10 mm');
  requireState(Number.isInteger(angle/90),'装配留空仅支持直角姿态');
  const offset=((angle/90)%4+4)%4;
  return edges.map((_,i)=>Math.round(edges[(i+offset)%4]*1e6)/1e6);
}

export function assemblyZone(scene:Pick<Scene,'assembly'>,body:Body) {
  const rule=scene.assembly?.find(r=>r.ref===body.ref);
  if(!rule) return;
  const edges=rotateEdges(rule.edges,body.rotation);
  const [top,right,bottom,left]=edges.map(n=>Math.round(n*1e6));
  const b=body.bounds;
  return {ref:body.ref,edges,bounds:{
    minXNm:b.minXNm-left,maxXNm:b.maxXNm+right,minYNm:b.minYNm-bottom,maxYNm:b.maxYNm+top
  }};
}

export const placementBox=(scene:Pick<Scene,'assembly'>,body:Body)=>assemblyZone(scene,body)?.bounds??body.bounds;

// Quantize the absolute offset, not each adjustment. Repeated changes of
// clearance must not accumulate grid rounding or shift the original pad.
export function edgeOffset(scene:Pick<Scene,'assembly'>,anchor:Body,x:number,y:number) {
  const b=placementBox(scene,anchor),a=anchor.bounds;
  const delta=x>0?b.maxXNm-a.maxXNm:x<0?a.minXNm-b.minXNm:y>0?b.maxYNm-a.maxYNm:a.minYNm-b.minYNm;
  return Math.ceil(delta/GRID)*GRID;
}
