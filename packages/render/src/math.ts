// Czysta matematyka warstwy graficznej.
//
// Ten plik NIE importuje pixi.js — dzięki temu cała matematyka (interpolacja
// poz, sprężyny, kamera, konwersja kątów) jest testowalna w `node --test`
// bez DOM-u i bez GPU. Reguła: jeżeli coś da się policzyć bez GPU, ma tu
// zostać i mieć test.
//
// Po tej stronie granicy sim↔render float jest dozwolony (01-ARCHITEKTURA §5).

import { ANGLE_FULL, ANGLE_MASK, Q_SHIFT } from '@xeno/proto';

/** 2π / 4096 — przelicznik jednostki kątowej Q12 na radiany. */
export const Q12_TO_RAD = (Math.PI * 2) / ANGLE_FULL;

/** Q16.16 → float. Jedyne miejsce, w którym render odwraca stałoprzecinkowe. */
export function q16(v: number): number {
  return v / (1 << Q_SHIFT);
}

/** float → Q16.16 (potrzebne tylko mockowi stanu, nigdy gorącej ścieżce). */
export function toQ16(v: number): number {
  return Math.round(v * (1 << Q_SHIFT));
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Odwzorowanie odcinka [a0,a1] na [b0,b1] z przycięciem. */
export function remap(v: number, a0: number, a1: number, b0: number, b1: number): number {
  if (a1 === a0) return b0;
  return clamp(b0 + ((v - a0) / (a1 - a0)) * (b1 - b0), Math.min(b0, b1), Math.max(b0, b1));
}

export function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

/**
 * Wygaszanie wykładnicze niezależne od kroku czasu.
 * `lambda` = ile razy na sekundę wartość dąży do celu (e-krotnie).
 * Zależne od dt, bo klatka renderowania NIE jest stała (sim jest, render nie).
 */
export function expApproach(current: number, target: number, lambda: number, dt: number): number {
  return target + (current - target) * Math.exp(-lambda * dt);
}

// ---------------------------------------------------------------------------
// Kąty Q12 — 0..4095 = pełny obrót (docs/04-CONTENT.md §4)
// ---------------------------------------------------------------------------

/** Sprowadza kąt do 0..4095. Działa też dla ujemnych i wielokrotności obrotu. */
export function wrapAngle(a: number): number {
  const r = a % ANGLE_FULL;
  if (r < 0) return r + ANGLE_FULL;
  // `-4096 % 4096` daje −0, a kąt „minus zero" nie znaczy nic. Zwykłe `===`
  // tego nie widzi (−0 === 0), ale `Object.is`, klucz w Mapie i każdy zrzut
  // diagnostyczny — owszem. Normalizujemy tu, żeby jedna reprezentacja zera
  // nie wyciekła do contentu ani do porównań poz.
  return r === 0 ? 0 : r;
}

/** Najkrótsza różnica kątów w Q12, wynik w [-2048, 2048). */
export function angleDelta(from: number, to: number): number {
  let d = (wrapAngle(to) - wrapAngle(from)) & ANGLE_MASK;
  if (d >= ANGLE_FULL / 2) d -= ANGLE_FULL;
  return d;
}

/** Interpolacja kątów po krótszym łuku. Wynik znormalizowany do 0..4095. */
export function lerpAngle(from: number, to: number, t: number): number {
  return wrapAngle(from + angleDelta(from, to) * t);
}

export function angleToRad(q12: number): number {
  return q12 * Q12_TO_RAD;
}

export function radToAngle(rad: number): number {
  return wrapAngle(Math.round(rad / Q12_TO_RAD));
}

// ---------------------------------------------------------------------------
// Krzywe interpolacji poz (docs/04-CONTENT.md §4)
// ---------------------------------------------------------------------------

export type EaseKind = 'linear' | 'ease' | 'snap';

/**
 * `snap` zwraca 0 aż do samego końca odcinka — animacja bijatyki żyje na
 * nagłych zmianach, nie na płynności. To nie jest uproszczenie, to wymaganie.
 */
export function applyEase(kind: EaseKind, t: number): number {
  const x = clamp(t, 0, 1);
  switch (kind) {
    case 'snap':
      return x >= 1 ? 1 : 0;
    case 'ease':
      return smoothstep(x);
    case 'linear':
    default:
      return x;
  }
}

// ---------------------------------------------------------------------------
// Sprężyna tłumiona — podstawa wtórnego ruchu (docs/05-RENDER.md §3)
// ---------------------------------------------------------------------------

/**
 * Jeden krok sprężyny tłumionej, całkowanie półjawne (semi-implicit Euler).
 * Stan trzymamy w tablicy, żeby nie alokować obiektu na kość na klatkę.
 *
 * @param state tablica ze stanem
 * @param ix    indeks położenia
 * @param iv    indeks prędkości
 * @param target cel sprężyny
 * @param k     sztywność (1/s²)
 * @param d     tłumienie (1/s)
 * @param dt    krok czasu w sekundach
 *
 * Krok jest dzielony na podkroki po ≤1/120 s: przy dużym `k` i długiej klatce
 * jawny Euler eksploduje, a długa klatka zdarza się dokładnie wtedy, gdy scena
 * jest ciężka — czyli w najgorszym momencie.
 */
export function springStep(
  state: Float32Array,
  ix: number,
  iv: number,
  target: number,
  k: number,
  d: number,
  dt: number,
): void {
  const steps = Math.min(8, Math.max(1, Math.ceil(dt * 120)));
  const h = dt / steps;
  let x = state[ix] ?? 0;
  let v = state[iv] ?? 0;
  for (let i = 0; i < steps; i++) {
    const a = -k * (x - target) - d * v;
    v += a * h;
    x += v * h;
  }
  state[ix] = x;
  state[iv] = v;
}

/**
 * Tłumienie krytyczne dla zadanej sztywności — sprężyna dochodzi do celu
 * najszybciej jak może bez przeregulowania. `ratio` < 1 daje odbicie.
 */
export function dampingFor(k: number, ratio: number): number {
  return 2 * Math.sqrt(k) * ratio;
}

// ---------------------------------------------------------------------------
// Deterministyczny szum dla efektów kosmetycznych
// ---------------------------------------------------------------------------

/**
 * Hash 32-bitowy → [0,1). Render może używać losowości, ale MUSI być
 * powtarzalna: replay ma wyglądać tak samo, więc ziarno bierzemy z numeru
 * klatki symulacji, nie z Math.random() (01-ARCHITEKTURA §5).
 */
export function hash01(seed: number): number {
  let h = seed | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Wariant dwuargumentowy — wygodny dla (klatka, indeks cząstki). */
export function hash2(a: number, b: number): number {
  return hash01((a | 0) * 0x9e3779b1 + (b | 0) * 0x85ebca6b);
}
