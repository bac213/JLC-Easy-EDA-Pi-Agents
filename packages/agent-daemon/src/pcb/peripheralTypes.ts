import type { BoundsNm } from './padBounds.js';

// All coordinates are absolute board nanometres (Y up). Axis-aligned boxes are
// conservative placement obstacles across BOTH layers. No rotation or flipping.
export type PointNm = { xNm: number; yNm: number };
export type Peripheral = {
  id: string;
  bounds: BoundsNm;
  pin: PointNm;       // currently selected passive's pad tied to the anchor
  target: PointNm;    // pad on the fixed anchor
};
export type PlacementProblem = {
  usable: BoundsNm;   // already inset from the board edge
  anchor: BoundsNm;
  obstacles: BoundsNm[]; // fixed obstacles; does not include anchor or moving parts
  parts: Peripheral[];
  gapNm: number;      // minimum clearance, also from anchor
  gridNm: number;
  maxReachNm: number; // maximum Euclidean target-to-pin distance after placement
};
export type Translation = { id: string; dxNm: number; dyNm: number };
