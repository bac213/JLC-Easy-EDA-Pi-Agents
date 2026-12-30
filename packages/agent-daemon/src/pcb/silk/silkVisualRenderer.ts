/**
 * High-Contrast Dual-Side Silkscreen Preview PNG Renderer (`silkVisualRenderer.ts`).
 *
 * Uses `@napi-rs/canvas` to render an ultra-crisp Top / Bottom inspection PNG tailored
 * for both multimodal VLMs (`pcb_silkscreen`) and human hardware engineers:
 * - Matte green soldermask board background (exact `boardPolygon` + `boardHoles`) with mm rulers.
 * - Gold exposed copper pads, charcoal/silver drilled holes & vias, translucent component bodies,
 *   and muted existing footprint silkscreen outlines.
 * - Crisp yellow-white component designators, cyan functional annotations (including true white-pill
 *   reverse-video silkscreen bars), and pure white SVG vector strokes / solid fills at physical widths.
 * - Dashed teal outlines marking top largest clean Empty Zones for logo/SVG artwork placement.
 * - Fluorescent magenta (`#FF006E`) alert frames highlighting pad/hole overlaps, text-to-text overlaps,
 *   out-of-board text, and unmirrored bottom silkscreen text.
 */
import type { PcbPatch } from '../pcbPatch.js';
import type { Scene } from '../scene.js';
import {
  buildSideObstacles,
  estimateTextBoxMm,
  findEmptyRectsOnSide,
  rectHeight,
  rectInside,
  rectOverlaps,
  rectWidth,
} from './emptyRects.js';
import {
  round3,
  type EmptyRectCandidate,
  type RectMm,
  type SilkGraphicPreviewItem,
  type SilkPreviewAlert,
  type SilkSide,
  type SilkTextPreviewItem,
} from './types.js';

export interface SilkPreviewOptions {
  side?: SilkSide | 'both';
  zoomRegionMm?: { min_x: number; min_y: number; max_x: number; max_y: number };
  showEmptyZones?: boolean;
  title?: string;
}

export interface SilkPreviewResult {
  pngBase64: string;
  widthPx: number;
  heightPx: number;
  alerts: SilkPreviewAlert[];
  emptyZones: { top: EmptyRectCandidate[]; bottom: EmptyRectCandidate[] };
  counts: {
    topTexts: number;
    bottomTexts: number;
    topGraphics: number;
    bottomGraphics: number;
    alertCount: number;
  };
}

function collectPatchPreviewItems(
  scene: Scene,
  patch?: PcbPatch,
): {
  textsBySide: Record<SilkSide, SilkTextPreviewItem[]>;
  graphicsBySide: Record<SilkSide, SilkGraphicPreviewItem[]>;
  movedDesignatorRefs: Set<string>;
} {
  const textsBySide: Record<SilkSide, SilkTextPreviewItem[]> = { top: [], bottom: [] };
  const graphicsBySide: Record<SilkSide, SilkGraphicPreviewItem[]> = { top: [], bottom: [] };
  const movedDesignatorRefs = new Set<string>();
  const partByRef = new Map(scene.parts.map((p) => [p.ref.trim().toUpperCase(), p]));

  if (!patch) return { textsBySide, graphicsBySide, movedDesignatorRefs };

  for (const dm of patch.moveDesignators ?? []) {
    movedDesignatorRefs.add(dm.ref.trim().toUpperCase());
    if (dm.visible === false) continue;
    // Assembly layers (9/10) are hidden from silkscreen layer
    if (dm.layer === 9 || dm.layer === 10) continue;
    const part = partByRef.get(dm.ref.trim().toUpperCase());
    const side: SilkSide = dm.layer === 4 ? 'bottom' : dm.layer === 3 ? 'top' : part?.layer === 2 ? 'bottom' : 'top';
    const fs = dm.fontSizeMm ?? 1.0;
    const lw = dm.lineWidthMm ?? 0.15;
    const rot = dm.rotationDeg ?? 0;
    const box = estimateTextBoxMm(dm.ref, dm.xMm, dm.yMm, fs, rot);
    textsBySide[side].push({
      side,
      layer: dm.layer ?? (side === 'bottom' ? 4 : 3),
      text: dm.ref,
      xMm: dm.xMm,
      yMm: dm.yMm,
      fontSizeMm: fs,
      lineWidthMm: lw,
      rotationDeg: rot,
      mirror: dm.mirror ?? false,
      kind: 'designator',
      box,
    });
  }

  for (const st of patch.addSilkTexts ?? []) {
    if (st.layer !== 3 && st.layer !== 4) continue;
    const side: SilkSide = st.layer === 4 ? 'bottom' : 'top';
    const fs = st.fontSizeMm ?? 1.0;
    const lw = st.lineWidthMm ?? 0.15;
    const rot = st.rotationDeg ?? 0;
    const box = estimateTextBoxMm(st.text, st.xMm, st.yMm, fs, rot, {
      reverse: st.reverse,
      expansionMm: st.expansionMm,
    });
    textsBySide[side].push({
      side,
      layer: st.layer,
      text: st.text,
      xMm: st.xMm,
      yMm: st.yMm,
      fontSizeMm: fs,
      lineWidthMm: lw,
      rotationDeg: rot,
      mirror: st.mirror ?? false,
      reverse: st.reverse,
      expansionMm: st.expansionMm,
      kind: st.tag?.startsWith('svg') ? 'svg_text' : 'annotation',
      box,
    });
  }

  for (const pl of patch.addSilkPolylines ?? []) {
    if (pl.layer !== 3 && pl.layer !== 4) continue;
    const side: SilkSide = pl.layer === 4 ? 'bottom' : 'top';
    graphicsBySide[side].push({
      side,
      layer: pl.layer,
      kind: 'polyline',
      lineWidthMm: pl.lineWidthMm ?? 0.15,
      pointsMm: pl.pointsMm,
      closed: pl.closed,
      tag: pl.tag,
    });
  }

  for (const sf of patch.addSilkFills ?? []) {
    if (sf.layer !== 3 && sf.layer !== 4) continue;
    const side: SilkSide = sf.layer === 4 ? 'bottom' : 'top';
    graphicsBySide[side].push({
      side,
      layer: sf.layer,
      kind: 'fill',
      lineWidthMm: sf.lineWidthMm ?? 0.15,
      polygonsMm: sf.polygonsMm,
      tag: sf.tag,
    });
  }

  for (const so of patch.addSilkObjects ?? []) {
    if (so.layer !== 3 && so.layer !== 4) continue;
    const side: SilkSide = so.layer === 4 ? 'bottom' : 'top';
    graphicsBySide[side].push({
      side,
      layer: so.layer,
      kind: 'object',
      box: {
        minX: so.topLeftXMm,
        minY: so.topLeftYMm - so.heightMm,
        maxX: so.topLeftXMm + so.widthMm,
        maxY: so.topLeftYMm,
      },
      mirror: so.mirror ?? false,
      tag: so.tag ?? so.fileName,
    });
  }

  return { textsBySide, graphicsBySide, movedDesignatorRefs };
}

export async function renderSilkscreenPreviewPng(
  scene: Scene,
  patch?: PcbPatch,
  options: SilkPreviewOptions = {},
): Promise<SilkPreviewResult> {
  const { createCanvas } = await import('@napi-rs/canvas');

  const topObs = buildSideObstacles(scene, 'top');
  const botObs = buildSideObstacles(scene, 'bottom');
  const { textsBySide, graphicsBySide, movedDesignatorRefs } = collectPatchPreviewItems(scene, patch);

  // Include untouched existing scene.silk text boxes for collision checking & display
  const partRefById = new Map(scene.parts.map((p) => [p.id, p.ref]));
  const combinedTexts: Record<SilkSide, SilkTextPreviewItem[]> = {
    top: [...textsBySide.top],
    bottom: [...textsBySide.bottom],
  };

  const deletedTextIdSet = new Set((patch?.deleteSilkTextIds ?? []).map((s) => s.trim()).filter(Boolean));
  const modifiedTextById = new Map((patch?.modifySilkTexts ?? []).map((m) => [m.id.trim(), m]));

  for (const side of ['top', 'bottom'] as const) {
    const obs = side === 'bottom' ? botObs : topObs;
    for (const et of obs.existingTexts) {
      const ownerRef = et.owner ? partRefById.get(et.owner) : undefined;
      if (et.type === 'Attribute' && ownerRef && movedDesignatorRefs.has(ownerRef.trim().toUpperCase())) {
        continue; // Replaced by patch.moveDesignators
      }
      if (et.id && deletedTextIdSet.has(et.id)) {
        continue; // Deleted by patch.deleteSilkTextIds
      }
      const mod = et.id ? modifiedTextById.get(et.id) : undefined;
      if (mod) {
        const targetLayer = mod.layer ?? obs.silkLayer;
        if (targetLayer !== 3 && targetLayer !== 4) continue;
        const targetSide: SilkSide = targetLayer === 4 ? 'bottom' : 'top';
        const w = rectWidth(et.box);
        const h = rectHeight(et.box);
        const text = mod.text ?? et.text ?? ownerRef ?? 'TXT';
        const xMm = mod.xMm ?? (et.box.minX + et.box.maxX) * 0.5;
        const yMm = mod.yMm ?? (et.box.minY + et.box.maxY) * 0.5;
        const fs = mod.fontSizeMm ?? Math.max(0.8, Math.min(w, h));
        const rot = mod.rotationDeg ?? et.rotationDeg ?? (h > w * 1.25 ? 90 : 0);
        const rev = mod.reverse ?? false;
        const box = estimateTextBoxMm(text, xMm, yMm, fs, rot, { reverse: rev, expansionMm: mod.expansionMm });
        combinedTexts[targetSide].push({
          side: targetSide,
          layer: targetLayer,
          text,
          xMm,
          yMm,
          fontSizeMm: fs,
          lineWidthMm: mod.lineWidthMm ?? 0.15,
          rotationDeg: rot,
          mirror: mod.mirror ?? et.mirror ?? false,
          reverse: rev,
          expansionMm: mod.expansionMm,
          kind: et.type === 'Attribute' ? 'designator' : 'annotation',
          box,
        });
        continue;
      }
      const w = rectWidth(et.box);
      const h = rectHeight(et.box);
      combinedTexts[side].push({
        side,
        layer: obs.silkLayer,
        text: et.text || ownerRef || 'TXT',
        xMm: (et.box.minX + et.box.maxX) * 0.5,
        yMm: (et.box.minY + et.box.maxY) * 0.5,
        fontSizeMm: Math.max(0.8, Math.min(w, h)),
        lineWidthMm: 0.15,
        rotationDeg: et.rotationDeg ?? (h > w * 1.25 ? 90 : 0),
        mirror: et.mirror ?? false,
        kind: et.type === 'Attribute' ? 'designator' : 'annotation',
        box: et.box,
      });
    }
  }

  // Include existing free board-level silkscreen graphics (Polyline / Fill / Object) so landed artwork stays visible
  const deletedGraphicIds = new Set([
    ...(patch?.deleteSilkPolylineIds ?? []),
    ...(patch?.deleteSilkFillIds ?? []),
    ...(patch?.deleteSilkObjectIds ?? []),
  ]);
  for (const s of scene.silk ?? []) {
    if (s.owner || deletedGraphicIds.has(s.id)) continue;
    if (s.layer !== 3 && s.layer !== 4) continue;
    if (s.type !== 'Polyline' && s.type !== 'Fill' && s.type !== 'Object' && s.type !== 'Image') continue;
    const gSide: SilkSide = s.layer === 4 ? 'bottom' : 'top';
    const b: RectMm = {
      minX: s.bounds.minXNm / 1e6,
      minY: s.bounds.minYNm / 1e6,
      maxX: s.bounds.maxXNm / 1e6,
      maxY: s.bounds.maxYNm / 1e6,
    };
    graphicsBySide[gSide].push({
      side: gSide,
      layer: s.layer,
      kind: 'object',
      box: b,
      mirror: false,
      tag: s.type === 'Polyline' ? 'POLY' : s.type === 'Fill' ? 'FILL' : 'IMG',
    });
  }

  // Evaluate visual alerts on both sides
  const alerts: SilkPreviewAlert[] = [];
  for (const side of ['top', 'bottom'] as const) {
    const obs = side === 'bottom' ? botObs : topObs;
    const list = combinedTexts[side];
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!rectInside(t.box, obs.board, 0.05)) {
        alerts.push({ kind: 'out_of_board', side, label: `${t.text} 出板框`, box: t.box });
      }
      if (side === 'bottom' && t.mirror === true) {
        alerts.push({
          kind: 'bottom_mirror',
          side,
          label: `${t.text} 底层多余镜像(mirror=true将致3D背面反字，请改false)`,
          box: t.box,
        });
      }
      if (obs.pads.some((p) => rectOverlaps(t.box, p.box, 0.13))) {
        alerts.push({ kind: 'pad_overlap', side, label: `${t.text} 压焊盘`, box: t.box });
      } else if (obs.holes.some((h) => rectOverlaps(t.box, h.box, 0.13))) {
        alerts.push({ kind: 'hole_overlap', side, label: `${t.text} 压孔`, box: t.box });
      }
      for (let j = i + 1; j < list.length; j++) {
        const o = list[j];
        const ox = Math.min(t.box.maxX, o.box.maxX) - Math.max(t.box.minX, o.box.minX);
        const oy = Math.min(t.box.maxY, o.box.maxY) - Math.max(t.box.minY, o.box.minY);
        if (ox > 0.08 && oy > 0.08) {
          alerts.push({
            kind: 'text_overlap',
            side,
            label: `${t.text}↔${o.text}`,
            box: {
              minX: Math.min(t.box.minX, o.box.minX),
              minY: Math.min(t.box.minY, o.box.minY),
              maxX: Math.max(t.box.maxX, o.box.maxX),
              maxY: Math.max(t.box.maxY, o.box.maxY),
            },
          });
        }
      }
    }
  }

  // Also flag double-mirrored Bottom embedded image objects (`mirror === true` on L4)
  for (const g of graphicsBySide.bottom) {
    if (g.kind === 'object' && g.mirror === true && g.box) {
      alerts.push({
        kind: 'bottom_mirror',
        side: 'bottom',
        label: `${g.tag || 'IMG'} 底层贴图多余镜像(mirror=true将致3D背面反字)`,
        box: g.box,
      });
    }
  }

  const emptyZones = {
    top: findEmptyRectsOnSide(topObs, combinedTexts.top.map((t) => t.box), { minWidthMm: 5, minHeightMm: 3, maxResults: 3 }),
    bottom: findEmptyRectsOnSide(botObs, combinedTexts.bottom.map((t) => t.box), { minWidthMm: 5, minHeightMm: 3, maxResults: 3 }),
  };

  const requestedSide = options.side ?? 'both';
  const hasBottomContent =
    botObs.bodies.length > 0 ||
    combinedTexts.bottom.length > 0 ||
    graphicsBySide.bottom.length > 0;
  const panels: SilkSide[] =
    requestedSide === 'top'
      ? ['top']
      : requestedSide === 'bottom'
        ? ['bottom']
        : hasBottomContent || emptyZones.bottom.length > 0
          ? ['top', 'bottom']
          : ['top'];

  const fullBoard = topObs.board;
  const viewBox: RectMm = options.zoomRegionMm
    ? {
        minX: options.zoomRegionMm.min_x,
        minY: options.zoomRegionMm.min_y,
        maxX: options.zoomRegionMm.max_x,
        maxY: options.zoomRegionMm.max_y,
      }
    : {
        minX: fullBoard.minX - 1.5,
        minY: fullBoard.minY - 1.5,
        maxX: fullBoard.maxX + 1.5,
        maxY: fullBoard.maxY + 1.5,
      };

  const vw = Math.max(4, rectWidth(viewBox));
  const vh = Math.max(4, rectHeight(viewBox));
  const headerH = 44;
  const rulerPadL = 40;
  const rulerPadT = 26;
  const panelPad = 14;
  const targetPanelW = panels.length === 2 ? 620 : 880;
  const maxPanelH = 720;
  const pxPerMm = Math.min(
    (targetPanelW - rulerPadL - panelPad) / vw,
    (maxPanelH - rulerPadT - panelPad) / vh,
    24,
  );
  const drawW = Math.max(180, Math.round(vw * pxPerMm));
  const drawH = Math.max(160, Math.round(vh * pxPerMm));
  const panelW = rulerPadL + drawW + panelPad;
  const panelH = rulerPadT + drawH + panelPad;
  const widthPx = panels.length === 2 ? panelW * 2 + 12 : panelW;
  const heightPx = headerH + panelH + 24;

  const canvas = createCanvas(widthPx, heightPx);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, widthPx, heightPx);

  // Header bar
  const titleStr =
    options.title?.trim() ||
    `PCB SILKSCREEN PREVIEW | ${round3(rectWidth(fullBoard))}×${round3(rectHeight(fullBoard))}mm | ${alerts.length === 0 ? 'CLEAN (0 ALERTS)' : `${alerts.length} ALERT(S)`}`;
  ctx.fillStyle = alerts.length > 0 ? '#3f1225' : '#0f2922';
  ctx.fillRect(0, 0, widthPx, headerH);
  ctx.fillStyle = alerts.length > 0 ? '#fb7185' : '#34d399';
  ctx.font = 'bold 14px sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(titleStr, 14, headerH * 0.5);

  const drawPanel = (side: SilkSide, panelIdx: number) => {
    const obs = side === 'bottom' ? botObs : topObs;
    const isBottomView = side === 'bottom';
    const ox = panelIdx * (panelW + 12) + rulerPadL;
    const oy = headerH + rulerPadT;
    // Bottom panel is a true physical flip-over view (X mirrored around the vertical axis):
    // - Bottom SVG paths (stored X-mirrored in board coords) flip back to forward/upright view;
    // - In EasyEDA Pro, Layer 4 natively mirrors text/objects when `mirror: false`, so `mirror: false`
    //   reads normal & forward here, whereas `mirror: true` double-mirrors and renders backwards + magenta alert!
    const toPxX = isBottomView
      ? (xMm: number) => ox + (viewBox.maxX - xMm) * pxPerMm
      : (xMm: number) => ox + (xMm - viewBox.minX) * pxPerMm;
    const toPxY = (yMm: number) => oy + (viewBox.maxY - yMm) * pxPerMm;
    const rectToPx = (b: RectMm) => {
      const x1 = toPxX(b.minX);
      const x2 = toPxX(b.maxX);
      const y1 = toPxY(b.maxY);
      const y2 = toPxY(b.minY);
      return {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        w: Math.abs(x2 - x1),
        h: Math.abs(y2 - y1),
      };
    };

    // Panel subtitle
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(
      side === 'top'
        ? `TOP SILKSCREEN (L3) — ${combinedTexts.top.length} texts / ${graphicsBySide.top.length} graphics`
        : `BOTTOM SILKSCREEN (L4 · X-mirrored view) — ${combinedTexts.bottom.length} texts / ${graphicsBySide.bottom.length} graphics`,
      ox,
      oy - 6,
    );

    // Clip to drawing viewport
    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, drawW, drawH);
    ctx.clip();

    // Dark substrate background
    ctx.fillStyle = '#09111f';
    ctx.fillRect(ox, oy, drawW, drawH);

    // Soldermask green board fill (supports exact non-rectangular boardPolygon + holes)
    ctx.fillStyle = side === 'top' ? '#0b3d24' : '#0a3326';
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    if (scene.boardPolygon && scene.boardPolygon.length >= 3) {
      ctx.moveTo(toPxX(scene.boardPolygon[0].xNm / 1e6), toPxY(scene.boardPolygon[0].yNm / 1e6));
      for (let i = 1; i < scene.boardPolygon.length; i++) {
        ctx.lineTo(toPxX(scene.boardPolygon[i].xNm / 1e6), toPxY(scene.boardPolygon[i].yNm / 1e6));
      }
      ctx.closePath();
    } else {
      const br = rectToPx(obs.board);
      ctx.rect(br.x, br.y, br.w, br.h);
    }
    ctx.fill();
    ctx.stroke();

    // Board cutouts / internal holes (dark void + amber dashed edge + diagonal cross-hatch so cutouts are unmistakable)
    if (scene.boardHoles?.length) {
      for (const hole of scene.boardHoles) {
        if (hole.length < 3) continue;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(toPxX(hole[0].xNm / 1e6), toPxY(hole[0].yNm / 1e6));
        for (let i = 1; i < hole.length; i++) {
          ctx.lineTo(toPxX(hole[i].xNm / 1e6), toPxY(hole[i].yNm / 1e6));
        }
        ctx.closePath();
        ctx.fillStyle = '#060911';
        ctx.fill();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Translucent component bodies on this side
    for (const body of obs.bodies) {
      const br = rectToPx(body.box);
      ctx.fillStyle = body.isLargeIc ? 'rgba(51, 65, 85, 0.58)' : 'rgba(148, 163, 184, 0.22)';
      ctx.strokeStyle = 'rgba(203, 213, 225, 0.42)';
      ctx.lineWidth = 0.9;
      ctx.fillRect(br.x, br.y, br.w, br.h);
      ctx.strokeRect(br.x, br.y, br.w, br.h);
    }

    // Existing footprint silkscreen outlines
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
    ctx.lineWidth = 0.8;
    for (const fs of obs.footprintSilk) {
      const fr = rectToPx(fs.box);
      ctx.strokeRect(fr.x, fr.y, fr.w, fr.h);
    }

    // Exposed copper pads (gold)
    ctx.fillStyle = '#d4a72c';
    for (const p of obs.pads) {
      const pr = rectToPx(p.box);
      ctx.fillRect(pr.x, pr.y, Math.max(1.5, pr.w), Math.max(1.5, pr.h));
    }

    // Drilled holes, plated slots, mounting holes (MH1..MH4), cutouts & large vias
    for (const h of obs.holes) {
      const hr = rectToPx(h.box);
      const isCutout = h.kind === 'cutout';
      const isSlot = h.kind === 'slot' || (hr.w > 2 && hr.h > 2 && Math.max(hr.w, hr.h) / Math.min(hr.w, hr.h) > 1.25);
      const isLargeMounting = Math.min(rectWidth(h.box), rectHeight(h.box)) >= 1.5;

      ctx.save();
      if (isCutout) {
        // Polygon cutouts already drawn via scene.boardHoles; render box cutout if from obstacle/footprint
        if (!scene.boardHoles?.length || !h.label.startsWith('CUTOUT')) {
          ctx.fillStyle = '#060911';
          ctx.fillRect(hr.x, hr.y, Math.max(3, hr.w), Math.max(3, hr.h));
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(hr.x, hr.y, Math.max(3, hr.w), Math.max(3, hr.h));
        }
      } else if (isSlot) {
        const rad = Math.max(1.5, Math.min(hr.w, hr.h) * 0.5);
        ctx.beginPath();
        ctx.roundRect(hr.x, hr.y, Math.max(3, hr.w), Math.max(3, hr.h), rad);
        ctx.fillStyle = '#060911';
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        const cx = toPxX(h.xMm);
        const cy = toPxY(h.yMm);
        const r = Math.max(1.8, Math.max(hr.w, hr.h) * 0.5);
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = '#060911';
        ctx.fill();
        ctx.strokeStyle = isLargeMounting ? '#f59e0b' : '#94a3b8';
        ctx.lineWidth = isLargeMounting ? 1.5 : 1.0;
        ctx.stroke();
        if (isLargeMounting && r >= 10) {
          // Subtle dashed silkscreen keepout ring + label (e.g. MH3) inside large mounting holes
          ctx.beginPath();
          ctx.setLineDash([3, 3]);
          ctx.arc(cx, cy, r + Math.max(2, 0.25 * pxPerMm), 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(226, 232, 240, 0.72)';
          ctx.font = `bold ${Math.max(8, Math.min(11, Math.round(r * 0.65)))}px sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(h.label.slice(0, 8), cx, cy);
        }
      }
      ctx.restore();
    }

    // Optional largest Empty Zones (dashed teal)
    if (options.showEmptyZones !== false) {
      const ezList = side === 'bottom' ? emptyZones.bottom : emptyZones.top;
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(45, 212, 191, 0.72)';
      ctx.lineWidth = 1.1;
      for (let i = 0; i < ezList.length; i++) {
        const ez = ezList[i];
        const er = rectToPx(ez.box);
        ctx.strokeRect(er.x, er.y, er.w, er.h);
        if (er.w > 42 && er.h > 16) {
          ctx.fillStyle = 'rgba(45, 212, 191, 0.9)';
          ctx.font = '10px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(`E${i + 1} ${ez.widthMm.toFixed(0)}×${ez.heightMm.toFixed(0)}mm`, er.x + er.w * 0.5, er.y + er.h * 0.5);
        }
      }
      ctx.restore();
    }

    // SVG / Vector Graphics (fills + polylines + objects) rendered in crisp bright white
    for (const g of graphicsBySide[side]) {
      if (g.kind === 'fill' && g.polygonsMm?.length) {
        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        for (const ring of g.polygonsMm) {
          if (ring.length < 3) continue;
          ctx.moveTo(toPxX(ring[0][0]), toPxY(ring[0][1]));
          for (let i = 1; i < ring.length; i++) {
            ctx.lineTo(toPxX(ring[i][0]), toPxY(ring[i][1]));
          }
          ctx.closePath();
        }
        ctx.fill('nonzero');
        ctx.restore();
      } else if (g.kind === 'polyline' && g.pointsMm && g.pointsMm.length >= 2) {
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(1.2, (g.lineWidthMm ?? 0.15) * pxPerMm);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(toPxX(g.pointsMm[0][0]), toPxY(g.pointsMm[0][1]));
        for (let i = 1; i < g.pointsMm.length; i++) {
          ctx.lineTo(toPxX(g.pointsMm[i][0]), toPxY(g.pointsMm[i][1]));
        }
        if (g.closed) ctx.closePath();
        ctx.stroke();
        ctx.restore();
      } else if (g.kind === 'object' && g.box) {
        const or = rectToPx(g.box);
        const objVisuallyMirrored = Boolean(g.mirror);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.fillRect(or.x, or.y, or.w, or.h);
        ctx.strokeRect(or.x, or.y, or.w, or.h);
        ctx.save();
        ctx.translate(or.x + or.w * 0.5, or.y + or.h * 0.5);
        if (objVisuallyMirrored) ctx.scale(-1, 1);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`IMG: ${g.tag || 'art'}`, 0, 0);
        ctx.restore();
      }
    }

    // Silkscreen texts (Designators = warm yellow-white, Annotations = bright cyan, Reverse bars = white pill)
    for (const t of combinedTexts[side]) {
      const tr = rectToPx(t.box);
      const bw = Math.max(3, tr.w);
      const bh = Math.max(3, tr.h);
      const cx = toPxX(t.xMm);
      const cy = toPxY(t.yMm);

      if (t.reverse) {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(tr.x, tr.y, bw, bh);
      } else {
        ctx.strokeStyle =
          t.kind === 'designator'
            ? 'rgba(254, 240, 138, 0.45)'
            : t.kind === 'svg_text'
              ? 'rgba(255, 255, 255, 0.5)'
              : 'rgba(56, 189, 248, 0.55)';
        ctx.lineWidth = 0.8;
        ctx.strokeRect(tr.x, tr.y, bw, bh);
      }

      // True physical optics matching EasyEDA Pro v4.1:
      // Top L3 (`mirror: false` = forward, `mirror: true` = backwards);
      // Bottom L4 natively auto-mirrors in EasyEDA, so viewing from physical back:
      // `mirror: false` = normal forward text, `mirror: true` = double-mirrored backwards!
      const visuallyMirrored = Boolean(t.mirror);
      ctx.save();
      ctx.translate(cx, cy);
      // Canvas Y is down, so viewer-face CCW rotation flips sign
      ctx.rotate((-t.rotationDeg * Math.PI) / 180);
      if (visuallyMirrored) {
        ctx.scale(-1, 1);
      }
      const fontPx = Math.max(7, Math.min(24, t.fontSizeMm * pxPerMm * 0.95));
      ctx.font = `bold ${fontPx.toFixed(1)}px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = t.reverse
        ? '#0b3d24'
        : t.kind === 'designator'
          ? '#fef08a'
          : t.kind === 'svg_text'
            ? '#ffffff'
            : '#38bdf8';
      ctx.fillText(t.text, 0, 0);
      ctx.restore();
    }

    // Fluorescent magenta alert boxes
    const sideAlerts = alerts.filter((a) => a.side === side);
    for (const a of sideAlerts) {
      const ar = rectToPx(a.box);
      ctx.strokeStyle = '#FF006E';
      ctx.lineWidth = 2.0;
      ctx.strokeRect(ar.x - 1, ar.y - 1, Math.max(6, ar.w + 2), Math.max(6, ar.h + 2));
    }

    ctx.restore();

    // Millimeter rulers along left & bottom edges
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px monospace';
    const tickStep = vw > 100 ? 20 : vw > 45 ? 10 : 5;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = Math.ceil(viewBox.minX / tickStep) * tickStep; x <= viewBox.maxX; x += tickStep) {
      const px = toPxX(x);
      ctx.fillText(String(x), px, oy + drawH + 3);
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let y = Math.ceil(viewBox.minY / tickStep) * tickStep; y <= viewBox.maxY; y += tickStep) {
      const py = toPxY(y);
      ctx.fillText(String(y), ox - 5, py);
    }
  };

  for (let i = 0; i < panels.length; i++) {
    drawPanel(panels[i], i);
  }

  return {
    pngBase64: canvas.toBuffer('image/png').toString('base64'),
    widthPx,
    heightPx,
    alerts,
    emptyZones,
    counts: {
      topTexts: combinedTexts.top.length,
      bottomTexts: combinedTexts.bottom.length,
      topGraphics: graphicsBySide.top.length,
      bottomGraphics: graphicsBySide.bottom.length,
      alertCount: alerts.length,
    },
  };
}
