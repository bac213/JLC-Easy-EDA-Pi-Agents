export type PadShapeInput = {
  kind: string;
  widthNm?: number;
  heightNm?: number;
};

export type PadBoundsInput = {
  xNm: number;
  yNm: number;
  rotationDeg: number;
  shape: PadShapeInput;
};

export type BoundsNm = {
  minXNm: number;
  minYNm: number;
  maxXNm: number;
  maxYNm: number;
};

const SQRT3_2 = Math.sqrt(3) / 2;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const normalizeZero = (value: number) => (value === 0 ? 0 : value);

function absCosSinDeg(degInQ1: number): [number, number] {
  if (degInQ1 === 45) return [Math.SQRT1_2, Math.SQRT1_2];
  if (degInQ1 === 30) return [SQRT3_2, 0.5];
  if (degInQ1 === 60) return [0.5, SQRT3_2];
  if (degInQ1 < 45) {
    const rad = (degInQ1 * Math.PI) / 180;
    return [Math.cos(rad), Math.sin(rad)];
  }
  const rad = ((90 - degInQ1) * Math.PI) / 180;
  return [Math.sin(rad), Math.cos(rad)];
}

function axisBounds(center: number, halfExtent: number): [number, number] {
  if (Number.isInteger(center)) {
    const ext = Math.ceil(halfExtent);
    return [normalizeZero(center - ext), normalizeZero(center + ext)];
  }
  return [
    normalizeZero(Math.floor(center - halfExtent)),
    normalizeZero(Math.ceil(center + halfExtent)),
  ];
}

export function padBounds(pad: PadBoundsInput): BoundsNm | null {
  if (!pad || typeof pad !== 'object') return null;
  const { xNm, yNm, rotationDeg, shape } = pad;
  if (!isFiniteNumber(xNm) || !isFiniteNumber(yNm) || !isFiniteNumber(rotationDeg)) return null;
  if (!shape || typeof shape !== 'object') return null;

  const { kind, widthNm, heightNm } = shape;
  if (kind !== 'RECT' && kind !== 'ELLIPSE' && kind !== 'OVAL') return null;
  if (!isFiniteNumber(widthNm) || !isFiniteNumber(heightNm) || widthNm <= 0 || heightNm <= 0) {
    return null;
  }

  const a = widthNm / 2;
  const b = heightNm / 2;
  if (!(a > 0) || !(b > 0)) return null;

  const mod180 = Math.abs(rotationDeg) % 180;
  const degInQ1 = mod180 > 90 ? 180 - mod180 : mod180;

  let halfX: number;
  let halfY: number;
  if (degInQ1 === 0) {
    halfX = a;
    halfY = b;
  } else if (degInQ1 === 90) {
    halfX = b;
    halfY = a;
  } else if ((kind === 'ELLIPSE' || kind === 'OVAL') && a === b) {
    halfX = a;
    halfY = a;
  } else {
    const [c, s] = absCosSinDeg(degInQ1);
    if (kind === 'RECT') {
      // Rounded-corner rectangles are conservatively bounded by their full outer rectangle.
      halfX = a * c + b * s;
      halfY = a * s + b * c;
    } else if (kind === 'ELLIPSE') {
      halfX = Math.hypot(a * c, b * s);
      halfY = Math.hypot(a * s, b * c);
    } else if (a > b) {
      const d = a - b;
      halfX = d * c + b;
      halfY = d * s + b;
    } else {
      const d = b - a;
      halfX = d * s + a;
      halfY = d * c + a;
    }
  }

  const [minXNm, maxXNm] = axisBounds(xNm, halfX);
  const [minYNm, maxYNm] = axisBounds(yNm, halfY);
  if (
    !Number.isSafeInteger(minXNm) ||
    !Number.isSafeInteger(minYNm) ||
    !Number.isSafeInteger(maxXNm) ||
    !Number.isSafeInteger(maxYNm)
  ) {
    return null;
  }

  return { minXNm, minYNm, maxXNm, maxYNm };
}
