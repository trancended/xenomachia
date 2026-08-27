// Symulacja zabawkowa — poligon rollbacku.
//
// Po co to istnieje: rollback trzeba napisać i przetestować ZANIM `packages/sim`
// będzie gotowe, a przede wszystkim trzeba go testować na czymś, gdzie desync
// widać natychmiast. Prawdziwa gra rozjeżdża się subtelnie i objawia to kilkaset
// klatek później; ta symulacja rozjeżdża się na pierwszym checksumie.
//
// Kontrakt: implementuje `SimApi` z `@xeno/proto` co do litery. Rollback wie
// wyłącznie o `SimApi` — jeśli coś tutaj jest dozwolone, a w prawdziwym `sim` nie,
// to znaczy, że rollback tego nie używa.
//
// Reguły determinizmu z docs/02-DETERMINIZM.md obowiązują tu tak samo:
// wyłącznie liczby całkowite, RNG (xorshift32) trzymany W BUFORZE STANU (bo
// rollback musi go cofać), zero czasu ściennego, zero alokacji w `tick`,
// zero stanu poza buforem. Ostatni punkt jest kluczowy: symulacja NIE MOŻE
// wiedzieć, że jest resymulowana.

import { InputBit, resolveSocd, fnv1a } from '@xeno/proto';
import type { SimApi, SimState, MatchConfig } from '@xeno/proto';

// ---------------------------------------------------------------------------
// Układ bufora — 24 słowa. Wszystko, co wpływa na przyszłość, leży tutaj.
// ---------------------------------------------------------------------------

export const T_FRAME = 0;
export const T_RNG = 1; // xorshift32; nigdy poza buforem
export const T_CONTENT = 2; // hash contentu — wchodzi do checksumu celowo
export const T_SEED = 3;
export const T_ARENA = 4;
export const T_COLLISIONS = 5; // licznik zderzeń pushboxów
export const T_HITS = 6; // licznik trafień
export const T_RNG_DRAWS = 7; // ile razy sięgnęliśmy po RNG

/**
 * Akumulator wejść — kolejno-zależny hash całego strumienia (in0, in1).
 *
 * Wygląda na sztuczkę i nią jest, ale celową. W fizyce całkowitoliczbowej
 * różnica jednej klatki potrafi się WYGASIĆ: tarcie zeruje prędkość, ściana
 * przycina pozycję, pushbox dzieli przez dwa. Poligon, w którym różnica wejść
 * znika po 200 klatkach, przepuściłby błąd rollbacku bez słowa — a poligon ma
 * krzyczeć natychmiast. Prawdziwa symulacja tej gwarancji nie ma i nie musi
 * mieć: tam od tego jest harness z docs/02-DETERMINIZM.md §5, który porównuje
 * checksumy co 30 klatek przez cały mecz.
 */
export const T_INPUT_ACC = 8;

/** Blok gracza: 8 słów, dwa bloki od T_PLAYER0. */
export const T_PLAYER0 = 9;
export const TP_SIZE = 8;
export const TP_X = 0;
export const TP_Y = 1;
export const TP_VX = 2;
export const TP_VY = 3;
export const TP_HP = 4;
export const TP_COOLDOWN = 5;
export const TP_LAST_INPUT = 6;
export const TP_FACING = 7;

export const TOY_WORDS = T_PLAYER0 + TP_SIZE * 2; // 25
export const TOY_BYTES = TOY_WORDS * 4;

export function toyPlayerBase(p: number): number {
  return T_PLAYER0 + p * TP_SIZE;
}

// ---------------------------------------------------------------------------
// Stałe świata. Jednostka = 1/256 „metra"; wszystko całkowite.
// ---------------------------------------------------------------------------

const UNIT = 256;
const ARENA_HALF = 64 * UNIT;
const WALK_ACC = 24;
const MAX_VX = 6 * UNIT;
const FRICTION = 16;
const GRAVITY = 40;
const JUMP_VY = -14 * UNIT; // y rośnie w dół, 0 = podłoga
const PUSH_RADIUS = 2 * UNIT;
const HIT_RANGE = 5 * UNIT;
const ATTACK_COOLDOWN = 9;
const HIT_DAMAGE = 7;
const MAX_HP = 1000;

// ---------------------------------------------------------------------------
// RNG — xorshift32. Stan czytany i zapisywany do bufora, żeby rollback go cofał.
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

function nextRandom(w: Int32Array): number {
  const s = xorshift32(w[T_RNG]! === 0 ? 0x1a2b3c4d : w[T_RNG]!);
  w[T_RNG] = s;
  w[T_RNG_DRAWS] = (w[T_RNG_DRAWS]! + 1) | 0;
  return s >>> 0;
}

// ---------------------------------------------------------------------------
// SimApi
// ---------------------------------------------------------------------------

let contentHash = 0;

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Znak bez `Math.sign` — ten sam wynik, ale bez wątpliwości o -0. */
function sgn(v: number): number {
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

function tickPlayer(w: Int32Array, p: number, rawInput: number): void {
  const b = toyPlayerBase(p);
  // SOCD rozstrzygamy tu, w symulacji — jak każe docs/03-PROTOKOL.md §2.
  const input = resolveSocd(rawInput & 0xffff);

  const left = (input & InputBit.Left) !== 0 ? 1 : 0;
  const right = (input & InputBit.Right) !== 0 ? 1 : 0;
  const dir = right - left;

  let vx = w[b + TP_VX]!;
  if (dir !== 0) {
    vx = clampInt(vx + dir * WALK_ACC, -MAX_VX, MAX_VX);
    w[b + TP_FACING] = dir;
  } else {
    const s = sgn(vx);
    const mag = (vx < 0 ? -vx : vx) - FRICTION;
    vx = mag <= 0 ? 0 : s * mag;
  }

  let y = w[b + TP_Y]!;
  let vy = w[b + TP_VY]!;
  const onGround = y >= 0 && vy >= 0;
  if (onGround && (input & InputBit.Up) !== 0) {
    vy = JUMP_VY;
  } else {
    vy = vy + GRAVITY;
  }

  let x = w[b + TP_X]! + vx;
  y = y + vy;

  if (x < -ARENA_HALF) {
    x = -ARENA_HALF;
    vx = 0;
  } else if (x > ARENA_HALF) {
    x = ARENA_HALF;
    vx = 0;
  }
  if (y > 0) {
    y = 0;
    vy = 0;
  }

  w[b + TP_X] = x;
  w[b + TP_Y] = y;
  w[b + TP_VX] = vx;
  w[b + TP_VY] = vy;

  const cd = w[b + TP_COOLDOWN]!;
  w[b + TP_COOLDOWN] = cd > 0 ? cd - 1 : 0;
}

/** Zbocze narastające dowolnego przycisku ataku. */
function attackPressed(cur: number, prev: number): boolean {
  const mask = InputBit.L | InputBit.M | InputBit.H | InputBit.R;
  return (cur & mask) !== 0 && (prev & mask) === 0;
}

export const toySim: SimApi = {
  init(content: ArrayBuffer): void {
    contentHash = fnv1a(new Uint8Array(content));
  },

  create(config: MatchConfig): SimState {
    const buffer = new ArrayBuffer(TOY_BYTES);
    const words = new Int32Array(buffer);
    words[T_FRAME] = 0;
    words[T_RNG] = config.seed | 0 || 0x1a2b3c4d;
    words[T_CONTENT] = contentHash | 0;
    words[T_SEED] = config.seed | 0;
    words[T_ARENA] = config.arenaId | 0;

    for (let p = 0; p < 2; p++) {
      const b = toyPlayerBase(p);
      words[b + TP_X] = p === 0 ? -12 * UNIT : 12 * UNIT;
      words[b + TP_Y] = 0;
      words[b + TP_VX] = 0;
      words[b + TP_VY] = 0;
      words[b + TP_HP] = MAX_HP;
      words[b + TP_COOLDOWN] = 0;
      words[b + TP_LAST_INPUT] = 0;
      words[b + TP_FACING] = p === 0 ? 1 : -1;
      // postać wchodzi do stanu — inaczej `chars` nie miałoby wpływu na checksum
      words[b + TP_HP] = MAX_HP - (config.chars[p === 0 ? 0 : 1] & 0x3f);
    }
    return { buffer, words };
  },

  tick(state: SimState, in0: number, in1: number): void {
    const w = state.words;

    // Akumulator wejść — zależny od kolejności, więc łapie też przestawienie klatek.
    w[T_INPUT_ACC] =
      (Math.imul(w[T_INPUT_ACC]! ^ (in0 & 0xffff), 0x01000193) ^ ((in1 & 0xffff) * 31)) | 0;

    tickPlayer(w, 0, in0);
    tickPlayer(w, 1, in1);

    // Rozpychanie — kolejność narzucona indeksem gracza, nigdy „kto pierwszy".
    const b0 = toyPlayerBase(0);
    const b1 = toyPlayerBase(1);
    const dx = w[b1 + TP_X]! - w[b0 + TP_X]!;
    const adx = dx < 0 ? -dx : dx;
    if (adx < PUSH_RADIUS) {
      const overlap = PUSH_RADIUS - adx;
      const push = (overlap >> 1) | 0;
      const s = dx === 0 ? 1 : sgn(dx);
      w[b0 + TP_X] = clampInt(w[b0 + TP_X]! - s * push, -ARENA_HALF, ARENA_HALF);
      w[b1 + TP_X] = clampInt(w[b1 + TP_X]! + s * push, -ARENA_HALF, ARENA_HALF);
      w[T_COLLISIONS] = (w[T_COLLISIONS]! + 1) | 0;
    }

    // Trafienia — pętla po indeksie, nie po kolekcji.
    const raw: [number, number] = [in0 & 0xffff, in1 & 0xffff];
    for (let p = 0; p < 2; p++) {
      const b = toyPlayerBase(p);
      const o = toyPlayerBase(1 - p);
      const cur = resolveSocd(raw[p === 0 ? 0 : 1]!);
      const prev = w[b + TP_LAST_INPUT]!;
      if (attackPressed(cur, prev) && w[b + TP_COOLDOWN] === 0) {
        w[b + TP_COOLDOWN] = ATTACK_COOLDOWN;
        const d = w[o + TP_X]! - w[b + TP_X]!;
        const ad = d < 0 ? -d : d;
        if (ad < HIT_RANGE) {
          // wariacja odrzutu z RNG — celowo, żeby rollback musiał cofać RNG
          const r = nextRandom(w);
          const knock = UNIT + (r & 0xff);
          w[o + TP_VX] = clampInt(w[o + TP_VX]! + sgn(d === 0 ? 1 : d) * knock, -MAX_VX, MAX_VX);
          w[o + TP_HP] = w[o + TP_HP]! - HIT_DAMAGE;
          w[T_HITS] = (w[T_HITS]! + 1) | 0;
        }
      }
    }

    for (let p = 0; p < 2; p++) {
      w[toyPlayerBase(p) + TP_LAST_INPUT] = resolveSocd(raw[p === 0 ? 0 : 1]!);
    }

    w[T_FRAME] = (w[T_FRAME]! + 1) | 0;
  },

  /** Rozmiar stanu — pozwala rollbackowi preallokować ring bez tworzenia meczu. */
  stateBytes: TOY_BYTES,

  snapshot(state: SimState): ArrayBuffer {
    return state.buffer.slice(0);
  },

  /**
   * Zapis do WCZEŚNIEJ zaalokowanego bufora — zero alokacji, gorąca ścieżka.
   * `out` musi mieć co najmniej `stateBytes`; krótszy da RangeError z `set()`,
   * i dobrze — cicha kopia częściowa byłaby desyncem nie do znalezienia.
   */
  snapshotInto(state: SimState, out: ArrayBuffer): void {
    new Int32Array(out, 0, TOY_WORDS).set(state.words);
  },

  restore(state: SimState, snap: ArrayBuffer): void {
    state.words.set(new Int32Array(snap));
  },

  checksum(state: SimState): number {
    return fnv1a(new Uint8Array(state.buffer));
  },

  reloadContent(content: ArrayBuffer): void {
    contentHash = fnv1a(new Uint8Array(content));
  },
};

// ---------------------------------------------------------------------------
// Odczyt — wyłącznie dla testów i diagnostyki. Rollback tego NIE używa.
// ---------------------------------------------------------------------------

export const toyRead = {
  frame(s: SimState): number {
    return s.words[T_FRAME]!;
  },
  pos(s: SimState, p: number): { x: number; y: number } {
    const b = toyPlayerBase(p);
    return { x: s.words[b + TP_X]!, y: s.words[b + TP_Y]! };
  },
  hp(s: SimState, p: number): number {
    return s.words[toyPlayerBase(p) + TP_HP]!;
  },
  collisions(s: SimState): number {
    return s.words[T_COLLISIONS]!;
  },
  hits(s: SimState): number {
    return s.words[T_HITS]!;
  },
  rngDraws(s: SimState): number {
    return s.words[T_RNG_DRAWS]!;
  },
};

/** Domyślna konfiguracja meczu dla testów. */
export function toyMatchConfig(seed: number): MatchConfig {
  return { seed, arenaId: 1, chars: [0, 1] };
}

/** Zaślepka bufora contentu — toy sim potrzebuje tylko jego hashu. */
export function toyContent(tag = 1): ArrayBuffer {
  const buf = new ArrayBuffer(16);
  new Int32Array(buf)[0] = tag;
  return buf;
}
