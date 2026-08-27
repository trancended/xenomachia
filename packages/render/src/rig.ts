// Rig proceduralny: szkielet z bufora contentu + interpolacja poz kluczowych.
//
// Ten plik NIE importuje pixi.js. Cała kinematyka jest czystą matematyką nad
// tablicami typowanymi, więc ma test w `node --test` bez GPU (05-RENDER §10).
//
// Układ współrzędnych: przestrzeń LOKALNA POSTACI — origin na stopach, +X do
// przodu (w stronę, w którą postać patrzy), +Y w dół. Ten sam zwrot osi Y co
// w symulacji (`P_POS_Y`: 0 = podłoga, ujemne = w górę), więc do przestrzeni
// świata idzie tylko przesunięcie i ewentualne odbicie X (facing). Odbicie
// robi transform Mesh-a (`scale.x = facing`), NIE macierze kości — dzięki temu
// macierz kości zostaje sztywna i mieści się w JEDNYM vec4 (cos, sin, tx, ty).
//
// Kąty: Q12, 0..4095 = pełny obrót. 0 = w prawo, 1024 = w dół, 2048 = w lewo,
// 3072 = w górę. Kąt w pozie jest LOKALNY — względem kierunku kości rodzica.

import {
  BN_PARENT,
  BN_LEN,
  BN_W0,
  BN_W1,
  BN_SEGMENT,
  CH_BONE_COUNT,
  CH_SEG_COUNT,
  CH_MATERIAL,
  CH_PUSH_W,
  CH_PUSH_H,
  CH_MOVE_COUNT,
  boneOffset,
  charOffset,
  findCharIndex,
} from '@xeno/proto';
import { q16, wrapAngle, lerpAngle, applyEase, lerp, clamp, type EaseKind } from './math.ts';

/** Twardy limit macierzy kości w uniformie (05-RENDER §3). */
export const MAX_BONES = 32;

const TAU_Q12 = (Math.PI * 2) / 4096;

// ---------------------------------------------------------------------------
// Dane, których kontrakt `content-buffer.ts` jeszcze NIE ma.
// Zgłoszenie w docs/status/T2-render.md — do czasu rozstrzygnięcia render
// dostaje je obok bufora i nie dotyka rezerwowych słów rekordu kości.
// ---------------------------------------------------------------------------

export type PoseKeySrc = {
  f: number;
  ease?: EaseKind;
  /** kąt LOKALNY kości w Q12; kości nieobecne biorą wartość z poprzedniego klucza */
  angles: Record<string, number>;
  /** przesunięcie roota w jednostkach świata (spec: `offset_root`) */
  rx?: number;
  ry?: number;
};

export type RigExtras = {
  /** Punkt zaczepienia na rodzicu: 0 = nasada rodzica, 1 = jego koniec. */
  attach: number[];
  /** Kąt spoczynkowy (lokalny, Q12) — brakujące pole `BN_REST_ANGLE`. */
  rest: number[];
  boneNames: string[];
  poses: Record<string, PoseKeySrc[]>;
  /** Ścieżki, które się zapętlają (chód, idle) zamiast zatrzymywać na końcu. */
  looping: string[];
  /** PlayerState → nazwa ścieżki pozy. */
  stateTracks: Record<number, string>;
  /** indeks ruchu (MV_POSE_TRACK) → nazwa ścieżki. */
  moveTracks: string[];
};

// ---------------------------------------------------------------------------
// Szkielet
// ---------------------------------------------------------------------------

export type Skeleton = {
  count: number;
  parent: Int32Array;
  /** długość kości w jednostkach świata */
  len: Float32Array;
  halfW0: Float32Array;
  halfW1: Float32Array;
  segment: Int32Array;
  attach: Float32Array;
  rest: Int32Array;
  segCount: number;
  material: number;
  pushW: number;
  pushH: number;
  /** Wysokość bioder nad podłogą w bind pose — root siada na (0, −hipHeight). */
  hipHeight: number;
  tracks: Map<string, PoseTrack>;
  stateTracks: Record<number, string>;
  moveTracks: string[];
  /** Transformacje bind pose (4 floaty na kość) — potrzebne do wypalenia siatki. */
  bind: Float32Array;
};

export function readSkeleton(content: Int32Array, charId: number, extras: RigExtras): Skeleton {
  const ci = findCharIndex(content, charId);
  if (ci < 0) throw new Error(`mock/content: brak postaci o id ${charId}`);
  const charOff = charOffset(content, ci);
  const count = content[charOff + CH_BONE_COUNT] ?? 0;
  if (count > MAX_BONES) {
    throw new Error(`rig: ${count} kości > limit uniformu ${MAX_BONES} (05-RENDER §3)`);
  }

  const skel: Skeleton = {
    count,
    parent: new Int32Array(count),
    len: new Float32Array(count),
    halfW0: new Float32Array(count),
    halfW1: new Float32Array(count),
    segment: new Int32Array(count),
    attach: new Float32Array(count),
    rest: new Int32Array(count),
    segCount: content[charOff + CH_SEG_COUNT] ?? 0,
    material: content[charOff + CH_MATERIAL] ?? 0,
    pushW: q16(content[charOff + CH_PUSH_W] ?? 0),
    pushH: q16(content[charOff + CH_PUSH_H] ?? 0),
    hipHeight: 0,
    tracks: new Map(),
    stateTracks: extras.stateTracks,
    moveTracks: extras.moveTracks,
    bind: new Float32Array(count * 4),
  };

  for (let i = 0; i < count; i++) {
    const o = boneOffset(content, charOff, i);
    skel.parent[i] = content[o + BN_PARENT] ?? -1;
    skel.len[i] = q16(content[o + BN_LEN] ?? 0);
    skel.halfW0[i] = q16(content[o + BN_W0] ?? 0) * 0.5;
    skel.halfW1[i] = q16(content[o + BN_W1] ?? 0) * 0.5;
    skel.segment[i] = content[o + BN_SEGMENT] ?? -1;
    skel.attach[i] = extras.attach[i] ?? 1;
    skel.rest[i] = wrapAngle(extras.rest[i] ?? 0);
  }

  // Bind pose liczona z (0,0) — potem zjeżdżamy rootem tak, żeby najniższy punkt
  // sylwetki wypadł na y = 0 (czyli na podłodze symulacji).
  const restF = new Float32Array(count);
  for (let i = 0; i < count; i++) restF[i] = skel.rest[i] ?? 0;
  computeBones(skel, restF, 0, 0, skel.bind);
  let lowest = 0;
  for (let i = 0; i < count; i++) {
    const c = skel.bind[i * 4] ?? 0;
    const s = skel.bind[i * 4 + 1] ?? 0;
    const ty = skel.bind[i * 4 + 3] ?? 0;
    const l = skel.len[i] ?? 0;
    const halfMax = Math.max(skel.halfW0[i] ?? 0, skel.halfW1[i] ?? 0);
    // koniec kości + zapas na grubość; Y rośnie w dół, więc szukamy maksimum
    lowest = Math.max(lowest, ty + s * l + halfMax, ty + halfMax);
    void c;
  }
  skel.hipHeight = lowest;
  // przeliczenie bind pose z rootem podniesionym na biodra
  computeBones(skel, restF, 0, -skel.hipHeight, skel.bind);

  // ścieżki poz
  const nameToIdx = new Map<string, number>();
  extras.boneNames.forEach((n, i) => nameToIdx.set(n, i));
  const looping = new Set(extras.looping);
  for (const [name, keys] of Object.entries(extras.poses)) {
    const track = compilePoseTrack(keys, count, nameToIdx, skel.rest);
    track.loop = looping.has(name);
    skel.tracks.set(name, track);
  }
  void (content[charOff + CH_MOVE_COUNT] ?? 0);
  return skel;
}

// ---------------------------------------------------------------------------
// Pozy: kompilacja i próbkowanie
// ---------------------------------------------------------------------------

export type PoseTrack = {
  keyCount: number;
  boneCount: number;
  frames: Int32Array;
  /** ease stosowany przy DOCHODZENIU do tego klucza */
  ease: Uint8Array;
  /** rozwinięte kąty: [keyCount × boneCount], nigdy dziur */
  angles: Int32Array;
  root: Float32Array; // [keyCount × 2] — rx, ry
  duration: number;
  /** Czy ścieżka zapętla się po `duration`. */
  loop: boolean;
};

const EASE_CODE: Record<EaseKind, number> = { linear: 0, ease: 1, snap: 2 };
const EASE_NAME: EaseKind[] = ['linear', 'ease', 'snap'];

/**
 * Rozwija klucze do pełnych tablic kątów. Robimy to RAZ, przy wczytaniu:
 * runtime robi wtedy zwykły lerp po tablicy, bez szukania „poprzedniej kości,
 * która miała ten kąt". To jest ta sama zasada co „narysuj raz, potem animuj".
 */
export function compilePoseTrack(
  keys: PoseKeySrc[],
  boneCount: number,
  nameToIdx: Map<string, number>,
  rest: Int32Array,
): PoseTrack {
  const kc = Math.max(1, keys.length);
  const track: PoseTrack = {
    keyCount: kc,
    boneCount,
    frames: new Int32Array(kc),
    ease: new Uint8Array(kc),
    angles: new Int32Array(kc * boneCount),
    root: new Float32Array(kc * 2),
    duration: 0,
    loop: false,
  };
  const cur = new Int32Array(boneCount);
  cur.set(rest.subarray(0, boneCount));
  for (let k = 0; k < kc; k++) {
    const key = keys[k];
    if (key) {
      for (const [bone, a] of Object.entries(key.angles)) {
        const bi = nameToIdx.get(bone);
        if (bi === undefined) continue;
        cur[bi] = wrapAngle(a);
      }
      track.frames[k] = key.f;
      track.ease[k] = EASE_CODE[key.ease ?? 'linear'];
      track.root[k * 2] = key.rx ?? 0;
      track.root[k * 2 + 1] = key.ry ?? 0;
    }
    track.angles.set(cur, k * boneCount);
  }
  track.duration = track.frames[kc - 1] ?? 0;
  return track;
}

export type PoseSample = { rx: number; ry: number };

/**
 * Próbkuje ścieżkę w klatce `frame` (może być ułamkowa — interpolacja między
 * klatkami symulacji jest kosmetyczna, 01-ARCHITEKTURA §2).
 * Zapisuje kąty do `out` (Float32Array o długości boneCount) i zwraca offset roota.
 */
export function samplePose(track: PoseTrack, frame: number, out: Float32Array, into: PoseSample): PoseSample {
  const n = track.boneCount;
  const kc = track.keyCount;
  let k = 0;
  while (k < kc - 1 && frame >= (track.frames[k + 1] ?? 0)) k++;

  if (k >= kc - 1) {
    const base = (kc - 1) * n;
    for (let i = 0; i < n; i++) out[i] = track.angles[base + i] ?? 0;
    into.rx = track.root[(kc - 1) * 2] ?? 0;
    into.ry = track.root[(kc - 1) * 2 + 1] ?? 0;
    return into;
  }

  const f0 = track.frames[k] ?? 0;
  const f1 = track.frames[k + 1] ?? f0 + 1;
  const span = f1 - f0;
  const raw = span <= 0 ? 1 : clamp((frame - f0) / span, 0, 1);
  const t = applyEase(EASE_NAME[track.ease[k + 1] ?? 0] ?? 'linear', raw);

  const a = k * n;
  const b = (k + 1) * n;
  for (let i = 0; i < n; i++) {
    out[i] = lerpAngle(track.angles[a + i] ?? 0, track.angles[b + i] ?? 0, t);
  }
  into.rx = lerp(track.root[k * 2] ?? 0, track.root[(k + 1) * 2] ?? 0, t);
  into.ry = lerp(track.root[k * 2 + 1] ?? 0, track.root[(k + 1) * 2 + 1] ?? 0, t);
  return into;
}

/** Zapętla klatkę w obrębie ścieżki — dla chodu, idle itd. */
export function loopFrame(track: PoseTrack, frame: number): number {
  const d = track.duration;
  if (d <= 0) return 0;
  const m = frame % d;
  return m < 0 ? m + d : m;
}

// ---------------------------------------------------------------------------
// Kinematyka prosta
// ---------------------------------------------------------------------------

/**
 * Liczy transformacje kości do `out` (4 floaty na kość: cos, sin, tx, ty).
 * Bez alokacji — `out` jest preallokowane w `CharacterView`.
 *
 * @param local kąty LOKALNE w Q12 (float dozwolony — to już strona renderu)
 */
export function computeBones(
  skel: Skeleton,
  local: Float32Array,
  rootX: number,
  rootY: number,
  out: Float32Array,
): void {
  const n = skel.count;
  for (let i = 0; i < n; i++) {
    const p = skel.parent[i] ?? -1;
    let world: number;
    let bx: number;
    let by: number;
    if (p < 0) {
      world = local[i] ?? 0;
      bx = rootX;
      by = rootY;
    } else {
      const pc = out[p * 4] ?? 1;
      const ps = out[p * 4 + 1] ?? 0;
      const ptx = out[p * 4 + 2] ?? 0;
      const pty = out[p * 4 + 3] ?? 0;
      const t = (skel.attach[i] ?? 1) * (skel.len[p] ?? 0);
      bx = ptx + pc * t;
      by = pty + ps * t;
      world = Math.atan2(ps, pc) / TAU_Q12 + (local[i] ?? 0);
    }
    const rad = world * TAU_Q12;
    out[i * 4] = Math.cos(rad);
    out[i * 4 + 1] = Math.sin(rad);
    out[i * 4 + 2] = bx;
    out[i * 4 + 3] = by;
  }
}

/** Koniec kości `i` w przestrzeni lokalnej postaci — do cząstek i świateł. */
export function boneTip(skel: Skeleton, xf: Float32Array, i: number, out: { x: number; y: number }): void {
  const l = skel.len[i] ?? 0;
  out.x = (xf[i * 4 + 2] ?? 0) + (xf[i * 4] ?? 0) * l;
  out.y = (xf[i * 4 + 3] ?? 0) + (xf[i * 4 + 1] ?? 0) * l;
}

/** Odwrotność sztywnej transformacji (cos, sin, tx, ty) zastosowana do punktu. */
export function invApply(xf: Float32Array, i: number, x: number, y: number, out: { x: number; y: number }): void {
  const c = xf[i * 4] ?? 1;
  const s = xf[i * 4 + 1] ?? 0;
  const dx = x - (xf[i * 4 + 2] ?? 0);
  const dy = y - (xf[i * 4 + 3] ?? 0);
  out.x = c * dx + s * dy;
  out.y = -s * dx + c * dy;
}
