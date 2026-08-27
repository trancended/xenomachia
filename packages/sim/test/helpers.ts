// Wspólna obsługa testów pakietu `sim`.
//
// Testy jadą po PUBLICZNYM API (`createSim()` + `tick()`), a do bufora stanu
// zaglądają wyłącznie przez stałe z kontraktu — tak samo jak render i UI.
// Kilka testów ustawia stan wprost (VIT, Integrity, pozycje): to jest świadome
// i konieczne, bo doprowadzenie meczu do „przeciwnik ma 3 fraktury i 19% VIT"
// samymi wejściami trwałoby kilkanaście tysięcy klatek i testowałoby przy
// okazji dwadzieścia innych rzeczy naraz.
//
// W testach WOLNO używać `Set`, `Math.random` i floatów — zakazy z
// docs/02-DETERMINIZM.md §1 dotyczą `packages/sim/src`, nie tego pliku.
// Wejścia testowe są mimo to deterministyczne (xorshift z ziarna), bo test,
// który „czasem miga", zostanie za dwa tygodnie wyłączony.

import {
  playerBase,
  PLAYER_SIZE,
  H_PHASE,
  H_FRAME,
  MatchPhase,
  InputBit,
  P_POS_X,
  P_VIT,
  P_VIT_MAX,
  P_SEG_INTEGRITY,
  MAX_SEGMENTS,
  type SimApi,
  type SimState,
} from '@xeno/proto';

import { createSim } from '../src/index.ts';
import {
  buildTestContent,
  TEST_CHAR_TZAR,
  TEST_CHAR_VORKAL,
  TEST_ARENA_NULL,
  TEST_ARENA_SLAG,
  TEST_ARENA_CANOPY,
} from '../src/dev/test-content.ts';
import { fromFloat } from '../src/fixed.ts';

export {
  TEST_CHAR_TZAR,
  TEST_CHAR_VORKAL,
  TEST_ARENA_NULL,
  TEST_ARENA_SLAG,
  TEST_ARENA_CANOPY,
};

// ---------------------------------------------------------------------------
// Bufor contentu — budowany raz na proces (jest niezmienny i identyczny bit
// w bit, więc współdzielenie go między testami niczego nie psuje).
// ---------------------------------------------------------------------------

let CONTENT: ArrayBuffer | null = null;

export function testContent(): ArrayBuffer {
  if (CONTENT === null) CONTENT = buildTestContent();
  return CONTENT;
}

export type Match = {
  sim: SimApi;
  state: SimState;
  /** Skrót na `state.words` — testy czytają stan przez stałe z `@xeno/proto`. */
  w: Int32Array;
};

export type MatchOpts = {
  seed?: number;
  arena?: number;
  chars?: [number, number];
  nullAdapt?: boolean;
};

export function newMatch(opts: MatchOpts = {}): Match {
  const sim = createSim();
  sim.init(testContent());
  const state = sim.create({
    seed: opts.seed ?? 0x51ee1,
    arenaId: opts.arena ?? TEST_ARENA_NULL,
    chars: opts.chars ?? [TEST_CHAR_TZAR, TEST_CHAR_TZAR],
    nullAdapt: opts.nullAdapt ?? false,
  });
  return { sim, state, w: state.words };
}

// ---------------------------------------------------------------------------
// Sterowanie meczem
// ---------------------------------------------------------------------------

export function tick(m: Match, in0 = 0, in1 = 0): void {
  m.sim.tick(m.state, in0, in1);
}

export function tickN(m: Match, n: number, in0 = 0, in1 = 0): void {
  for (let i = 0; i < n; i++) m.sim.tick(m.state, in0, in1);
}

export function phase(m: Match): number {
  return m.w[H_PHASE] as number;
}

export function frame(m: Match): number {
  return m.w[H_FRAME] as number;
}

/** Przewija intro rundy. Zwraca liczbę zużytych klatek. */
export function toFight(m: Match, limit = 400): number {
  let n = 0;
  while (phase(m) !== MatchPhase.Fight && n < limit) {
    tick(m);
    n++;
  }
  if (phase(m) !== MatchPhase.Fight) {
    throw new Error(`toFight: faza utknęła na ${phase(m)} po ${n} klatkach`);
  }
  return n;
}

/** Tyka, dopóki faza się nie zmieni. Zwraca liczbę klatek (0 = od razu inna). */
export function tickUntilPhaseChange(m: Match, limit = 20000, in0 = 0, in1 = 0): number {
  const start = phase(m);
  let n = 0;
  while (phase(m) === start && n < limit) {
    tick(m, in0, in1);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Odczyt i zapis pól gracza
// ---------------------------------------------------------------------------

export function pget(m: Match, p: number, field: number): number {
  return m.w[playerBase(p) + field] as number;
}

export function pset(m: Match, p: number, field: number, v: number): void {
  m.w[playerBase(p) + field] = v | 0;
}

/** Ustawia pozycje graczy (w jednostkach świata, float → Q16.16). */
export function place(m: Match, x0: number, x1: number): void {
  m.w[playerBase(0) + P_POS_X] = fromFloat(x0);
  m.w[playerBase(1) + P_POS_X] = fromFloat(x1);
}

/** Ustawia VIT jako procent maksimum (do scenariuszy EXCISION / KO). */
export function setVitPercent(m: Match, p: number, percent: number): void {
  const max = pget(m, p, P_VIT_MAX);
  pset(m, p, P_VIT, Math.floor((max * percent) / 100));
}

/** Zeruje Integrity `count` pierwszych segmentów (fraktura zapadnie w ticku). */
export function breakSegments(m: Match, p: number, count: number): void {
  for (let s = 0; s < count && s < MAX_SEGMENTS; s++) pset(m, p, P_SEG_INTEGRITY + s, 0);
}

// ---------------------------------------------------------------------------
// Wejścia
// ---------------------------------------------------------------------------

function xorshift32(s: number): number {
  let x = s | 0;
  x ^= x << 13;
  x |= 0;
  x ^= x >>> 17;
  x ^= x << 5;
  x |= 0;
  return x | 0;
}

/**
 * Deterministyczny strumień wejść dla jednego gracza. Kierunek i przycisk są
 * trzymane przez 3–20 klatek, a nie losowane co klatkę — inaczej postać nigdy
 * nie kończy żadnej akcji i test pokrywa wyłącznie stan Idle.
 */
export function makeInputStream(seed: number): (frame: number) => number {
  let s = seed | 0 || 1;
  let held = 0;
  let until = 0;

  return (f: number): number => {
    if (f >= until) {
      const n1 = xorshift32(s);
      const n2 = xorshift32(n1);
      s = n2;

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

      held = dir | btn;
      until = f + 3 + ((n2 >>> 20) % 18);
    }
    return held;
  };
}

/** Odbicie lustrzane wejścia: zamiana lewo↔prawo, reszta bez zmian. */
export function mirrorInput(v: number): number {
  let out = v & ~(InputBit.Left | InputBit.Right);
  if ((v & InputBit.Left) !== 0) out |= InputBit.Right;
  if ((v & InputBit.Right) !== 0) out |= InputBit.Left;
  return out;
}

// ---------------------------------------------------------------------------
// Diagnostyka
// ---------------------------------------------------------------------------

/** Nazwa pola bloku gracza — żeby komunikat błędu wskazywał WINNEGO, nie offset. */
export function playerFieldName(f: number): string {
  const names: Record<number, string> = {
    0: 'P_POS_X',
    1: 'P_POS_Y',
    2: 'P_VEL_X',
    3: 'P_VEL_Y',
    4: 'P_FACING',
    5: 'P_STATE',
    6: 'P_STATE_FRAME',
    7: 'P_STATE_FLAGS',
    8: 'P_CHAR',
    9: 'P_VIT',
    10: 'P_VIT_MAX',
    11: 'P_SURGE',
    12: 'P_ADAPT',
    13: 'P_ADAPT_A',
    14: 'P_STUN',
    15: 'P_HITSTOP',
    16: 'P_STUN_KIND',
    17: 'P_COMBO_HITS',
    18: 'P_COMBO_DMG',
    19: 'P_COMBO_SCALE',
    20: 'P_PRORATION',
    21: 'P_JUGGLE',
    22: 'P_AIR_JUMPS',
    23: 'P_AIR_DASHES',
    24: 'P_MOVE_ID',
    25: 'P_MOVE_FRAME',
    26: 'P_HIT_MASK',
    27: 'P_ARMOR',
    28: 'P_INVULN',
    29: 'P_BLOCK_KIND',
    30: 'P_PUSH_W',
    31: 'P_PUSH_H',
    32: 'P_RESOURCE0',
    33: 'P_RESOURCE1',
    34: 'P_FRACTURES',
    35: 'P_ADRENALINE',
    36: 'P_SURGE_STACK_MAX',
    37: 'P_THROW_TECH',
    38: 'P_CHARGE_B',
    39: 'P_CHARGE_D',
    40: 'P_INPUT_CUR',
    41: 'P_INPUT_PREV',
    42: 'P_SEVER_USED',
    43: 'P_EXCISION_READY',
    44: 'P_WALL_DIST',
    45: 'P_LAST_HIT_SEG',
    74: 'P_ADAPT_FRAC',
    75: 'P_ACCLIM_TIMER',
    76: 'P_SURGE_FRAC',
    77: 'P_INSTALL_TIMER',
    78: 'P_TAP_TIMER',
    79: 'P_TAP_DIR',
  };
  if (names[f] !== undefined) return names[f] as string;
  if (f >= 46 && f < 62) return `P_DIR_HIST[${f - 46}]`;
  if (f >= 62 && f < 68) return `P_SEG_INTEGRITY[${f - 62}]`;
  if (f >= 68 && f < 74) return `P_SEG_FLAGS[${f - 68}]`;
  return `P[${f}]`;
}

export { PLAYER_SIZE };
