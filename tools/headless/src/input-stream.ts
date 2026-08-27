// Generator pseudolosowych, ale DETERMINISTYCZNYCH wejść dla obu graczy.
//
// Losowość musi pochodzić z ziarna, nie z Math.random — inaczej dwa procesy
// fuzza dostaną różne wejścia i każdy przebieg „wykryje desync", którego nie ma.

import { InputBit } from '@xeno/proto';

function xorshift32(s: number): number {
  s ^= s << 13;
  s |= 0;
  s ^= s >>> 17;
  s ^= s << 5;
  s |= 0;
  return s;
}

/**
 * Zwraca funkcję `(frame) => [input0, input1]`.
 *
 * Wejścia nie są czysto losowe co klatkę — to dawałoby szum, w którym postać
 * nigdy nic nie robi. Zamiast tego trzymamy kierunek i przycisk przez losowy
 * odcinek 3–20 klatek, co bardziej przypomina realną grę i lepiej pokrywa
 * przejścia maszyny stanów.
 */
export function makeInputStream(seed: number): (frame: number) => [number, number] {
  let s0 = seed | 0 || 1;
  let s1 = (seed * 2654435761) | 0 || 2;

  const held: [number, number] = [0, 0];
  const until: [number, number] = [0, 0];

  const roll = (state: number): { next: number; input: number; hold: number } => {
    const n1 = xorshift32(state);
    const n2 = xorshift32(n1);

    const dirRoll = (n1 >>> 8) % 9;
    let dir = 0;
    if (dirRoll === 1) dir = InputBit.Left;
    else if (dirRoll === 2) dir = InputBit.Right;
    else if (dirRoll === 3) dir = InputBit.Down;
    else if (dirRoll === 4) dir = InputBit.Up;
    else if (dirRoll === 5) dir = InputBit.Down | InputBit.Right;
    else if (dirRoll === 6) dir = InputBit.Down | InputBit.Left;
    else if (dirRoll === 7) dir = InputBit.Up | InputBit.Right;

    const btnRoll = (n2 >>> 4) % 12;
    let btn = 0;
    if (btnRoll === 1) btn = InputBit.L;
    else if (btnRoll === 2) btn = InputBit.M;
    else if (btnRoll === 3) btn = InputBit.H;
    else if (btnRoll === 4) btn = InputBit.R;
    else if (btnRoll === 5) btn = InputBit.Grab;
    else if (btnRoll === 6) btn = InputBit.Brace;

    return { next: n2, input: dir | btn, hold: 3 + ((n2 >>> 20) % 18) };
  };

  return (frame: number): [number, number] => {
    if (frame >= until[0]) {
      const r = roll(s0);
      s0 = r.next;
      held[0] = r.input;
      until[0] = frame + r.hold;
    }
    if (frame >= until[1]) {
      const r = roll(s1);
      s1 = r.next;
      held[1] = r.input;
      until[1] = frame + r.hold;
    }
    return [held[0], held[1]];
  };
}
