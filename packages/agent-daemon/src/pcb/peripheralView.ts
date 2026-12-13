import { pose } from './pose.js';
import { clear, expand, type Scene } from './scene.js';
import type { BoundsNm } from './padBounds.js';
import type { Proposal } from './peripheralPlan.js';

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const mm = (x: number) => +(x / 1e6).toFixed(4);
const width = (b: BoundsNm) => mm(b.maxXNm - b.minXNm);
const height = (b: BoundsNm) => mm(b.maxYNm - b.minYNm);
function rect(b: BoundsNm, fill: string, stroke = 'none') {
  return `<rect x="${mm(b.minXNm)}" y="${mm(-b.maxYNm)}" width="${width(b)}" height="${height(b)}" fill="${fill}" stroke="${stroke}" stroke-width="0.075"/>`;
}
function label(b: BoundsNm, s: string, color: string, max = 1) {
  const size = Math.min(max, height(b) * 0.6, width(b) * 1.4 / s.length);
  return `<text x="${mm((b.minXNm + b.maxXNm) / 2)}" y="${mm(-(b.minYNm + b.maxYNm) / 2)}" text-anchor="middle" dominant-baseline="central" font-size="${size}" font-weight="bold" fill="${color}" stroke="white" stroke-width="0.11" paint-order="stroke">${esc(s)}</text>`;
}

// Only the cropped drawing and escaped review list go to the preview window.
export function renderReview(scene: Scene, plan: Proposal) {
  const bodies = new Map(scene.parts.map(c => [c.id, c]));
  const anchor = bodies.get(plan.anchor)!;
  const lines: string[] = [], proposed: string[] = [], rows: string[] = [], names: string[] = [];
  let crop = anchor.bounds;
  for (const m of plan.moves) {
    const source = bodies.get(m.id)!, part = pose(source,m);
    const pin = part.pins.find(p => p.net === m.net && p.number === m.pin)!;
    const target = anchor.pins.find(p => p.net === m.net && p.number === m.target)!;
    const x = pin.xNm, y = pin.yNm, b = part.bounds;
    crop = { minXNm: Math.min(crop.minXNm, b.minXNm), maxXNm: Math.max(crop.maxXNm, b.maxXNm),
      minYNm: Math.min(crop.minYNm, b.minYNm), maxYNm: Math.max(crop.maxYNm, b.maxYNm) };
    proposed.push(rect(part.frame, '#d7f6ec', '#008268'), ...part.pins.map(p => rect(p.bounds, '#79d5bd')));
    names.push(label(b, part.ref, '#00503e'));
    lines.push(`<path d="M${mm(x)} ${mm(-y)} L${mm(target.xNm)} ${mm(-target.yNm)}" stroke="#d36211" stroke-width="0.1" stroke-dasharray="0.29 0.13"/>`);
    const d = (Math.hypot(x - target.xNm, y - target.yNm) / 1e6).toFixed(2);
    rows.push(`<li><strong>${esc(part.ref)}.${esc(pin.number)} → ${esc(anchor.ref)}.${esc(target.number)}</strong><span>${d} mm</span><small>${m.turn ? `${source.rotation}° → ${part.rotation}° · ` : ''}${esc(m.net)}</small></li>`);
  }
  crop = expand(crop, 1_500_000);
  const back = [...scene.obstacles, ...scene.parts.filter(c => c !== anchor && !plan.moves.some(m => m.id === c.id))]
    .filter(c => !clear(c.bounds, crop, 0)).map(c => rect(c.bounds, '#dddfe5', '#969ca4'));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="外围摆放目标位置" viewBox="${mm(crop.minXNm)} ${mm(-crop.maxYNm)} ${width(crop)} ${height(crop)}">${[
    rect(scene.board, '#fff', '#111827'), ...back, rect(anchor.frame, '#e7eefb', '#3969b9'),
    ...anchor.pins.map(p => rect(p.bounds, '#8eacdb')), ...proposed, ...lines, label(anchor.bounds, anchor.ref, '#284e8c', 2), ...names,
  ].join('')}</svg>`;
  const skips = plan.skipped.map(s => `<li><strong>${esc(s.ref)}</strong><small>${esc(s.reason)}</small></li>`);
  const html = `<header><b>${esc(anchor.ref)} 固定</b> · 拟${plan.moves.some(m=>m.turn)?'摆放':'平移'} ${rows.length} 件 · 跳过 ${skips.length} 件</header><main><section>${svg}<p>蓝：主件　绿：拟放位置　灰：现有占用　橙：目标脚连线（非走线） · 丝印留待布局布线后整理</p></section><aside><h3>目标脚中心距</h3><ul>${rows.join('')}</ul>${skips.length ? `<h3>保留原位</h3><ul>${skips.join('')}</ul>` : ''}</aside></main>`;
  return { html, svg, count: rows.length };
}
