import type { BoundsNm } from '../padBounds.js';

export type SilkSide = 'top' | 'bottom';

export interface RectMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function sideToSilkLayer(side: SilkSide): 3 | 4 {
  return side === 'bottom' ? 4 : 3;
}

export function sideToAssemblyLayer(side: SilkSide): 9 | 10 {
  return side === 'bottom' ? 10 : 9;
}

export function sideToCopperLayer(side: SilkSide): 1 | 2 {
  return side === 'bottom' ? 2 : 1;
}

export function boundsNmToRectMm(b: BoundsNm): RectMm {
  return {
    minX: b.minXNm / 1e6,
    minY: b.minYNm / 1e6,
    maxX: b.maxXNm / 1e6,
    maxY: b.maxYNm / 1e6,
  };
}

export interface SilkBodyEntry {
  id: string;
  ref: string;
  name: string;
  box: RectMm;
  widthMm: number;
  heightMm: number;
  cxMm: number;
  cyMm: number;
  isLargeIc: boolean;
  isConnector: boolean;
  isEdgePart: boolean;
}

export interface SilkPadObstacle {
  ref: string;
  pinNumber: string;
  net: string;
  box: RectMm;
  isDrilled: boolean;
}

export interface SilkHoleObstacle {
  label: string;
  xMm: number;
  yMm: number;
  radiusMm: number;
  box: RectMm;
  kind?: 'pth' | 'npth' | 'slot' | 'cutout' | 'via';
}

export interface SilkSideObstacles {
  side: SilkSide;
  silkLayer: 3 | 4;
  copperLayer: 1 | 2;
  board: RectMm;
  usable: RectMm;
  pads: SilkPadObstacle[];
  holes: SilkHoleObstacle[];
  /** Union of pad boxes, hole boxes, and board voids (hard no-ink zones). */
  hardBoxes: RectMm[];
  /** Same-side component bodies (soft avoid unless large IC center). */
  bodies: SilkBodyEntry[];
  /** Existing footprint outline / artwork silkscreen on this side. */
  footprintSilk: Array<{ id: string; owner: string; box: RectMm }>;
  /** Existing free text strings on this side (from scene.silk). */
  existingTexts: Array<{
    id: string;
    owner: string;
    type: string;
    box: RectMm;
    locked: boolean;
    mirror?: boolean;
    text?: string;
    rotationDeg?: number;
  }>;
}

export interface EmptyRectCandidate {
  side: SilkSide;
  box: RectMm;
  widthMm: number;
  heightMm: number;
  areaMm2: number;
  cxMm: number;
  cyMm: number;
}

export interface SilkPreviewAlert {
  kind: 'pad_overlap' | 'hole_overlap' | 'text_overlap' | 'out_of_board' | 'bottom_mirror' | 'body_overlap';
  side: SilkSide;
  label: string;
  box: RectMm;
}

export interface SilkTextPreviewItem {
  side: SilkSide;
  layer: number;
  text: string;
  xMm: number;
  yMm: number;
  fontSizeMm: number;
  lineWidthMm: number;
  rotationDeg: number;
  mirror: boolean;
  reverse?: boolean;
  expansionMm?: number;
  kind: 'designator' | 'annotation' | 'svg_text';
  box: RectMm;
}

export interface SilkGraphicPreviewItem {
  side: SilkSide;
  layer: number;
  kind: 'polyline' | 'fill' | 'object';
  lineWidthMm?: number;
  pointsMm?: Array<[number, number]>;
  closed?: boolean;
  polygonsMm?: Array<Array<[number, number]>>;
  box?: RectMm;
  mirror?: boolean;
  tag?: string;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
