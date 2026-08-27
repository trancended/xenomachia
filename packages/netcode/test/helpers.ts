// Wspólne narzędzia testów netcode'u.
//
// Wszystko deterministyczne: RNG z ziarna, zegar wirtualny. Test netcode'u
// oparty na prawdziwym zegarze albo na Math.random jest testem, który za dwa
// tygodnie ktoś wyłączy, bo „czasem miga".

import { InputBit } from '@xeno/proto';

/** xorshift32 — ten sam co w symulacji, ale to OSOBNY strumień. */
export function xorshift32(s: number): number {
  let x = s | 0;
  x ^= x << 13;
  x |= 0;
  x ^= x >>> 17;
  x ^= x << 5;
  x |= 0;
  return x | 0;
}

export class TestRng {
  #s: number;
  constructor(seed: number) {
    this.#s = seed | 0 || 0x2545f491;
  }
  next(): number {
    this.#s = xorshift32(this.#s);
    return this.#s >>> 0;
  }
  /** 0..1 */
  float(): number {
    return (this.next() >>> 8) / 0x01000000;
  }
  int(n: number): number {
    return this.next() % n;
  }
}

/**
 * Strumień wejść „jak od gracza": kierunek trzymany po kilka klatek, przyciski
 * impulsowe. Losowanie bit po bicie dałoby wejście, którego predykcja
 * „powtórz ostatnie" nigdy nie trafia — i test mierzyłby coś innego niż grę.
 */
export function makeInputStream(seed: number, frames: number): Uint16Array {
  const rng = new TestRng(seed);
  const out = new Uint16Array(frames);
  let dir = 0;
  let hold = 0;
  for (let f = 0; f < frames; f++) {
    if (hold === 0) {
      const r = rng.int(5);
      dir = r === 0 ? InputBit.Left : r === 1 ? InputBit.Right : r === 2 ? InputBit.Up : 0;
      hold = 3 + rng.int(12);
    }
    hold--;
    let v = dir;
    const b = rng.int(24);
    if (b === 0) v |= InputBit.L;
    else if (b === 1) v |= InputBit.M;
    else if (b === 2) v |= InputBit.H;
    else if (b === 3) v |= InputBit.R;
    out[f] = v;
  }
  return out;
}

/** Długość klatki w ms przy TICK_HZ = 60. */
export const FRAME_MS = 1000 / 60;

/**
 * Odwzorowanie, które robi `InputScheduler`: próbka `i` ląduje na klatce
 * `i + delay`, a klatki [0, delay) dostają wypełnienie wartością startową (0).
 *
 * Potrzebne do przebiegu ODNIESIENIA. Porównywanie meczu z opóźnieniem wejścia
 * do meczu bez niego nie ma sensu — to dwa różne mecze, bo pod tym samym numerem
 * klatki leży inne wejście. Sens ma porównanie meczu z LATENCJĄ SIECI do meczu
 * bez niej, przy TYM SAMYM opóźnieniu wejścia: wtedy jedyną różnicą jest to,
 * ile netcode musiał przewidzieć i cofnąć.
 */
export function scheduledStream(raw: Uint16Array, delay: number, frames: number): Uint16Array {
  const out = new Uint16Array(frames);
  for (let f = 0; f < frames; f++) out[f] = f < delay ? 0 : (raw[f - delay] ?? 0);
  return out;
}

/** Mediana z tablicy liczb (kopiuje i sortuje — tylko w testach). */
export function median(values: readonly number[]): number {
  if (values.length === 0) return -1;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
