// KONTRAKT — kodowanie wejścia gracza. docs/03-PROTOKOL.md §2.
//
// Jedna klatka jednego gracza = uint16. Najgorętsza struktura w grze: leci 60×/s,
// redundantnie za ostatnie 8 klatek, i wchodzi do bufora rollbacku.

export const InputBit = {
  Up: 1 << 0,
  Down: 1 << 1,
  Left: 1 << 2,
  Right: 1 << 3,
  L: 1 << 4,
  M: 1 << 5,
  H: 1 << 6,
  R: 1 << 7,
  Grab: 1 << 8, // makro (L+M) — osobny bit, bo pad wciska je w jednej klatce
  Brace: 1 << 9, // makro (M+H)
  Taunt: 1 << 10,
} as const;

export const INPUT_DIR_MASK = InputBit.Up | InputBit.Down | InputBit.Left | InputBit.Right;
export const INPUT_BTN_MASK =
  InputBit.L | InputBit.M | InputBit.H | InputBit.R | InputBit.Grab | InputBit.Brace;

/** Bity 11–15 są zarezerwowane. Nie wolno ich reużyć bez bumpa WIRE_VERSION. */
export const INPUT_RESERVED_MASK = 0xf800;

/**
 * Rozstrzygnięcie SOCD: przeciwne kierunki naraz → neutral.
 * Ostatnie wciśnięcie NIE wygrywa — to decyzja turniejowa i musi żyć
 * w symulacji, inaczej dwa kontrolery dają dwa różne stany gry.
 */
export function resolveSocd(raw: number): number {
  let out = raw;
  if ((out & InputBit.Left) !== 0 && (out & InputBit.Right) !== 0) {
    out &= ~(InputBit.Left | InputBit.Right);
  }
  if ((out & InputBit.Up) !== 0 && (out & InputBit.Down) !== 0) {
    out &= ~(InputBit.Up | InputBit.Down);
  }
  return out & 0xffff;
}

/**
 * Surowy kierunek → numpad względem kierunku patrzenia postaci.
 * Wejście na drucie jest SUROWE (U/D/L/R), bo strona postaci zmienia się
 * w trakcie meczu; dopiero symulacja, znając facing, robi z tego notację
 * numpad. Dzięki temu ten sam strumień odtwarza się poprawnie niezależnie
 * od tego, kto stał po lewej.
 *
 * @param facing +1 (patrzy w prawo) lub -1
 * @returns 1..9 w układzie numpada (5 = neutral)
 */
export function toNumpad(input: number, facing: number): number {
  const up = (input & InputBit.Up) !== 0;
  const down = (input & InputBit.Down) !== 0;
  const left = (input & InputBit.Left) !== 0;
  const right = (input & InputBit.Right) !== 0;

  let fwd = 0;
  if (right) fwd += 1;
  if (left) fwd -= 1;
  if (facing < 0) fwd = -fwd; // "przód" to strona, w którą patrzysz

  let vert = 0;
  if (up) vert += 1;
  if (down) vert -= 1;

  // numpad: 7 8 9 / 4 5 6 / 1 2 3
  return 5 + fwd + vert * 3;
}

/** Czy przycisk został wciśnięty w tej klatce (zbocze narastające). */
export function pressed(cur: number, prev: number, bit: number): boolean {
  return (cur & bit) !== 0 && (prev & bit) === 0;
}

/** Czy przycisk został puszczony w tej klatce. */
export function released(cur: number, prev: number, bit: number): boolean {
  return (cur & bit) === 0 && (prev & bit) !== 0;
}

/**
 * Makra rozwijane na przyciski składowe. Klawiatura wysyła L+M w dwóch bitach,
 * pad z makrem wysyła bit Grab — obie drogi muszą dać ten sam efekt mechaniczny,
 * ale różnicę trzeba zachować na drucie (patrz docs/03-PROTOKOL.md §2).
 */
export function expandMacros(input: number): number {
  let out = input;
  if ((out & InputBit.Grab) !== 0) out |= InputBit.L | InputBit.M;
  if ((out & InputBit.Brace) !== 0) out |= InputBit.M | InputBit.H;
  return out & 0xffff;
}

/** Czy w tej klatce zgłoszono Grab (makrem albo składową). */
export function isGrab(cur: number, prev: number): boolean {
  const g = InputBit.Grab;
  const lm = InputBit.L | InputBit.M;
  return pressed(cur, prev, g) || ((cur & lm) === lm && (prev & lm) !== lm);
}

/** Czy w tej klatce zgłoszono Brace. */
export function isBrace(cur: number, prev: number): boolean {
  const b = InputBit.Brace;
  const mh = InputBit.M | InputBit.H;
  return pressed(cur, prev, b) || ((cur & mh) === mh && (prev & mh) !== mh);
}

/** Czytelny zapis wejścia do logów i trybu treningowego. */
export function formatInput(input: number, facing = 1): string {
  const np = toNumpad(input, facing);
  const btns: string[] = [];
  if (input & InputBit.L) btns.push('L');
  if (input & InputBit.M) btns.push('M');
  if (input & InputBit.H) btns.push('H');
  if (input & InputBit.R) btns.push('R');
  return `${np}${btns.join('')}`;
}
