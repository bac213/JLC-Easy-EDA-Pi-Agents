import type { BoundsNm } from './padBounds.js';
import type { Motion } from './pose.js';
import type { Scene, VerifiedDecoupling } from './scene.js';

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
export type Placement = Translation & Motion;
export type ProposedMove = Placement & { ref: string; net: string; pin: string; target: string };
export type Proposal = {
  anchor: string;
  moves: ProposedMove[];
  skipped: { ref: string; reason: string }[];
  assembly?: Scene['assembly'];
  decoupling?: VerifiedDecoupling[];
};
