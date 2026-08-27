// xorshift32 — jedyne źródło losowości w symulacji. docs/02-DETERMINIZM.md §3.
//
// Stan generatora żyje w BUFORZE STANU (`H_RNG`), nie w zmiennej modułu.
// Powód: rollback cofa bufor, więc musi cofnąć też RNG. Generator trzymany
// w module przeżyłby restore i po resymulacji dawałby inne liczby — desync,
// który ujawnia się kilkaset klatek po przyczynie.
//
// RNG w bijatyce jest używany oszczędnie (rozrzut roju NNIX, wariacja hazardów).
// Losowość w grze kompetytywnej jest wrogiem.

import { H_RNG } from '@xeno/proto';

/** Czysty krok xorshift32. Wyeksportowany, bo używa go też hash ziarna. */
export function xorshift32(s: number): number {
  let x = s | 0;
  x ^= x << 13;
  x |= 0;
  x ^= x >>> 17;
  x ^= x << 5;
  x |= 0;
  return x;
}

/**
 * Ziarno meczu z ziarna konfiguracji i numeru rundy.
 * Nigdy nie zwraca 0 — xorshift32 z zerem utknąłby na zerze na zawsze.
 */
export function seedFor(seed: number, round: number): number {
  let s = (seed | 0) ^ Math.imul(round + 1, 0x9e3779b9);
  s = xorshift32(s === 0 ? 0x1a2b3c4d : s);
  return s === 0 ? 0x1a2b3c4d : s;
}

/** Następna liczba pseudolosowa; zapisuje nowy stan do bufora. */
export function rngNext(w: Int32Array): number {
  const s = xorshift32(w[H_RNG] as number);
  w[H_RNG] = s;
  return s;
}

/** Liczba z przedziału [0, n). Dla n ≤ 0 zwraca 0. */
export function rngBelow(w: Int32Array, n: number): number {
  if (n <= 0) return 0;
  return (rngNext(w) >>> 1) % n;
}

/** Liczba z przedziału [lo, hi] włącznie. */
export function rngRange(w: Int32Array, lo: number, hi: number): number {
  if (hi <= lo) return lo;
  return lo + rngBelow(w, hi - lo + 1);
}
