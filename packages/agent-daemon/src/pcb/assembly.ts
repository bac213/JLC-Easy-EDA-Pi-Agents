import { GRID, requireState, type Body, type Scene } from './scene.js';

// mm, top/right/bottom/left at 0 degrees. The workbench edits them as
// seen from above, so a CCW quarter turn moves the right margin to the top.
export function rotateEdges(edges:unknown,angle:number) {
  requireState(Array.isArray(edges) && edges.length===4 &&
    edges.every(n=>Number.isFinite(n) && n>=0 && n<=100),'四边留空须为 0–100 mm');
  const quarterTurns = Number.isInteger(angle / 90) ? angle / 90 : Math.round(angle / 90);
  const offset=((quarterTurns%4)+4)%4;
  return edges.map((_,i)=>Math.round(edges[(i+offset)%4]*1e6)/1e6);
}

export function assemblyZone(scene:Pick<Scene,'assembly'>,body:Body) {
  const refKey = body.ref.toUpperCase();
  const rules=(scene.assembly??[]).filter(r=>r.ref.toUpperCase()===refKey);
  if(!rules.length) return;
  const edges: [number, number, number, number] = [0, 0, 0, 0];
  for (const rule of rules) {
    const rot = rotateEdges(rule.edges, body.rotation);
    for (let i = 0; i < 4; i++) {
      if (rot[i] > edges[i]) edges[i] = rot[i];
    }
  }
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
