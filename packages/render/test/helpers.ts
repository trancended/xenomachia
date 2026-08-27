// Wspólne rusztowanie testów renderu.
//
// Render nie ma własnego mocka symulacji i mieć nie powinien — to, co da się
// policzyć bez GPU, liczy się na TABLICACH, a tablice buduje się tutaj.
// Testy w tym katalogu NIE importują pixi.js ani niczego, co go ciągnie:
// `math.ts`, `rig.ts`, `secondary.ts`, `camera.ts` i `skin-build.ts` są od niego
// wolne z założenia (05-RENDER §10) i ten katalog jest dowodem, że nadal są.
// Import `skin.ts` albo `pipeline.ts` wywali zestaw w Node — i dobrze.

import { computeBones, type Skeleton } from '../src/rig.ts';

export type BoneSpec = {
  name: string;
  parent: number;
  len: number;
  /** połowa szerokości u nasady i na końcu */
  halfW0?: number;
  halfW1?: number;
  /** segment morfologii (−1 = brak) */
  segment?: number;
  /** punkt zaczepienia na rodzicu: 0 = nasada, 1 = koniec */
  attach?: number;
  /** kąt spoczynkowy, Q12 */
  rest?: number;
};

/**
 * Szkielet z listy kości. Kolejność MUSI być rodzic-przed-dzieckiem — to ten
 * sam kontrakt, co w contencie, i `chainLag()` oraz `computeBones()` na nim
 * polegają.
 */
export function makeSkeleton(bones: BoneSpec[]): Skeleton & { names: string[] } {
  const n = bones.length;
  const skel: Skeleton & { names: string[] } = {
    count: n,
    parent: new Int32Array(n),
    len: new Float32Array(n),
    halfW0: new Float32Array(n),
    halfW1: new Float32Array(n),
    segment: new Int32Array(n),
    attach: new Float32Array(n),
    rest: new Int32Array(n),
    segCount: 0,
    material: 0,
    pushW: 0.8,
    pushH: 1.8,
    hipHeight: 0,
    tracks: new Map(),
    stateTracks: {},
    moveTracks: [],
    bind: new Float32Array(n * 4),
    names: bones.map((b) => b.name),
  };

  let maxSeg = -1;
  bones.forEach((b, i) => {
    if (b.parent >= i) throw new Error(`helpers: kość ${b.name} ma rodzica po sobie — złamany kontrakt kolejności`);
    skel.parent[i] = b.parent;
    skel.len[i] = b.len;
    skel.halfW0[i] = b.halfW0 ?? 0.09;
    skel.halfW1[i] = b.halfW1 ?? 0.06;
    skel.segment[i] = b.segment ?? -1;
    skel.attach[i] = b.attach ?? 1;
    skel.rest[i] = b.rest ?? 0;
    if ((b.segment ?? -1) > maxSeg) maxSeg = b.segment ?? -1;
  });
  skel.segCount = maxSeg + 1;

  const restF = new Float32Array(n);
  for (let i = 0; i < n; i++) restF[i] = skel.rest[i] ?? 0;
  computeBones(skel, restF, 0, 0, skel.bind);
  return skel;
}

/**
 * Mała, ale niebanalna postać: tors z gałęzią lewą i prawą oraz nogą.
 * Prefiksy `l_`/`r_` są istotne — z nich `skin-build.ts` bierze kolejność
 * rysowania i przyciemnienie głębi.
 */
export function humanoid(): Skeleton & { names: string[] } {
  return makeSkeleton([
    { name: 'root', parent: -1, len: 0.55, halfW0: 0.16, halfW1: 0.13, segment: 0, rest: 3072 },
    { name: 'chest', parent: 0, len: 0.45, halfW0: 0.15, halfW1: 0.12, segment: 0 },
    { name: 'head', parent: 1, len: 0.28, halfW0: 0.11, halfW1: 0.1, segment: 1 },
    { name: 'l_arm_a', parent: 1, len: 0.34, halfW0: 0.07, halfW1: 0.06, segment: 2, attach: 0.85, rest: 700 },
    { name: 'l_arm_b', parent: 3, len: 0.32, halfW0: 0.06, halfW1: 0.045, segment: 2, rest: 300 },
    { name: 'r_arm_a', parent: 1, len: 0.34, halfW0: 0.07, halfW1: 0.06, segment: 3, attach: 0.85, rest: 3400 },
    { name: 'r_arm_b', parent: 5, len: 0.32, halfW0: 0.06, halfW1: 0.045, segment: 3, rest: 3800 },
    { name: 'l_leg', parent: 0, len: 0.52, halfW0: 0.09, halfW1: 0.07, segment: 4, attach: 0, rest: 1024 },
    { name: 'r_leg', parent: 0, len: 0.52, halfW0: 0.09, halfW1: 0.07, segment: 5, attach: 0, rest: 1024 },
  ]);
}

/** Prosty łańcuch o zadanej długości — do testów głębi i inercji. */
export function chain(depth: number): Skeleton & { names: string[] } {
  const bones: BoneSpec[] = [];
  for (let i = 0; i < depth; i++) {
    bones.push({ name: i === 0 ? 'root' : `seg${i}`, parent: i - 1, len: 0.4, segment: -1 });
  }
  return makeSkeleton(bones);
}

/** Czy dwie tablice są identyczne co do bitu. */
export function sameArray(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Zastosowanie sztywnej transformacji (cos, sin, tx, ty) do punktu. */
export function applyXf(xf: Float32Array, i: number, x: number, y: number): { x: number; y: number } {
  const c = xf[i * 4] ?? 1;
  const s = xf[i * 4 + 1] ?? 0;
  return { x: (xf[i * 4 + 2] ?? 0) + c * x - s * y, y: (xf[i * 4 + 3] ?? 0) + s * x + c * y };
}
