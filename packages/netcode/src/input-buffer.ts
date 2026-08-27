// Ring buffer wejść obu graczy.
//
// Każdy slot ma trzy stany: pusty / przewidziany / potwierdzony. To rozróżnienie
// jest sednem rollbacku — bez niego nie da się odpowiedzieć na jedyne pytanie,
// które interesuje rdzeń: „od której klatki predykcja była błędna".
//
// Zasady:
//   * wejścia własne wchodzą jako POTWIERDZONE od razu (sami je wygenerowaliśmy),
//   * wejścia peera są potwierdzone dopiero, gdy przyjdą z sieci,
//   * odczyt klatki bez potwierdzenia ZAPISUJE predykcję w slocie — dzięki temu
//     resymulacja tej samej klatki widzi tę samą wartość, dopóki nie skasujemy
//     jej jawnie (rollback robi to przed resymulacją),
//   * potwierdzenie sprzeczne z zapisaną predykcją = błąd predykcji; zapamiętujemy
//     NAJWCZEŚNIEJSZĄ taką klatkę, bo do niej trzeba się cofnąć.
//
// Redundancja (INPUT_REDUNDANCY) sprawia, że to samo wejście przychodzi do 8 razy.
// Powtórzenie zgodne z zapisem jest ciche; powtórzenie sprzeczne z już potwierdzoną
// wartością to błąd protokołu i liczymy go osobno.

import { predictRepeatLast } from './prediction.ts';
import type { InputHistory, Predictor } from './prediction.ts';

export const InputOrigin = {
  Empty: 0,
  Predicted: 1,
  Confirmed: 2,
} as const;
export type InputOrigin = (typeof InputOrigin)[keyof typeof InputOrigin];

/** Domyślna pojemność ringu w klatkach. Potęga dwójki — indeks liczymy maską. */
export const INPUT_RING = 256;

export type InputBufferOptions = {
  /** Pierwsza klatka meczu. */
  startFrame?: number;
  /** Pojemność ringu w klatkach; musi być potęgą dwójki. */
  capacity?: number;
  /** Liczba graczy. */
  players?: number;
  predictor?: Predictor;
};

export type InputBufferCounters = {
  /** Ile razy zapisaliśmy predykcję. */
  predictions: number;
  /** Ile razy potwierdzenie okazało się sprzeczne z predykcją. */
  mispredictions: number;
  /** Redundantne powtórzenia zgodne z zapisem — normalna praca protokołu. */
  duplicates: number;
  /** Ramki starsze niż okno ringu — porzucone. */
  stale: number;
  /** Dwa różne potwierdzenia tej samej klatki. Nie powinno się zdarzyć nigdy. */
  conflicts: number;
};

export class InputBuffer implements InputHistory {
  readonly capacity: number;
  readonly players: number;
  readonly startFrame: number;

  #mask: number;
  #values: Uint16Array;
  #origin: Uint8Array;
  #stamp: Int32Array;
  #predictor: Predictor;

  /** Pierwsza klatka BEZ potwierdzenia, per gracz (granica ciągłości). */
  #confirmedThrough: Int32Array;
  #lastConfirmedFrame: Int32Array;
  #lastConfirmedValue: Uint16Array;

  /** Najwyższa klatka, jaką kiedykolwiek dotknęliśmy — wyznacza okno ringu. */
  #horizon: number;
  #firstMispredicted = -1;

  #counters: InputBufferCounters = {
    predictions: 0,
    mispredictions: 0,
    duplicates: 0,
    stale: 0,
    conflicts: 0,
  };

  constructor(opts: InputBufferOptions = {}) {
    const capacity = opts.capacity ?? INPUT_RING;
    if ((capacity & (capacity - 1)) !== 0 || capacity < 16) {
      throw new Error(`pojemność ringu musi być potęgą dwójki >= 16, dostałem ${capacity}`);
    }
    this.capacity = capacity;
    this.players = opts.players ?? 2;
    this.startFrame = opts.startFrame ?? 0;
    this.#mask = capacity - 1;
    this.#values = new Uint16Array(capacity * this.players);
    this.#origin = new Uint8Array(capacity * this.players);
    this.#stamp = new Int32Array(capacity * this.players).fill(-1);
    this.#predictor = opts.predictor ?? predictRepeatLast;
    this.#confirmedThrough = new Int32Array(this.players).fill(this.startFrame);
    this.#lastConfirmedFrame = new Int32Array(this.players).fill(-1);
    this.#lastConfirmedValue = new Uint16Array(this.players);
    this.#horizon = this.startFrame - 1;
  }

  #slot(player: number, frame: number): number {
    return player * this.capacity + (frame & this.#mask);
  }

  /** Najstarsza klatka, która jeszcze mieści się w oknie ringu. */
  get oldestRetained(): number {
    return Math.max(this.startFrame, this.#horizon - this.capacity + 1);
  }

  originAt(player: number, frame: number): InputOrigin {
    const i = this.#slot(player, frame);
    if (this.#stamp[i] !== frame) return InputOrigin.Empty;
    return this.#origin[i] as InputOrigin;
  }

  isConfirmed(player: number, frame: number): boolean {
    return this.originAt(player, frame) === InputOrigin.Confirmed;
  }

  /** InputHistory: wartość zapisana w slocie (dowolnego rodzaju) albo null. */
  valueAt(player: number, frame: number): number | null {
    const i = this.#slot(player, frame);
    if (this.#stamp[i] !== frame || this.#origin[i] === InputOrigin.Empty) return null;
    return this.#values[i]!;
  }

  /** InputHistory: ostatnia potwierdzona wartość gracza. */
  lastConfirmedValue(player: number): number {
    return this.#lastConfirmedValue[player]!;
  }

  lastConfirmedFrame(player: number): number {
    return this.#lastConfirmedFrame[player]!;
  }

  /**
   * Zapis potwierdzonego wejścia.
   * @returns true, jeśli potwierdzenie obaliło zapisaną predykcję.
   */
  setConfirmed(player: number, frame: number, value: number): boolean {
    if (frame < this.startFrame) return false;
    const v = value & 0xffff;
    const i = this.#slot(player, frame);

    if (this.#stamp[i] === frame && this.#origin[i] === InputOrigin.Confirmed) {
      if (this.#values[i] !== v) this.#counters.conflicts++;
      else this.#counters.duplicates++;
      return false;
    }
    if (frame < this.oldestRetained) {
      this.#counters.stale++;
      return false;
    }

    let mispredicted = false;
    if (this.#stamp[i] === frame && this.#origin[i] === InputOrigin.Predicted) {
      if (this.#values[i] !== v) {
        mispredicted = true;
        this.#counters.mispredictions++;
        if (this.#firstMispredicted < 0 || frame < this.#firstMispredicted) {
          this.#firstMispredicted = frame;
        }
      }
    }

    this.#values[i] = v;
    this.#origin[i] = InputOrigin.Confirmed;
    this.#stamp[i] = frame;
    if (frame > this.#horizon) this.#horizon = frame;

    if (frame > this.#lastConfirmedFrame[player]!) {
      this.#lastConfirmedFrame[player] = frame;
      this.#lastConfirmedValue[player] = v;
    }

    // przesunięcie granicy ciągłego potwierdzenia
    let c = this.#confirmedThrough[player]!;
    while (this.isConfirmed(player, c)) c++;
    this.#confirmedThrough[player] = c;

    return mispredicted;
  }

  /**
   * Odczyt wejścia do symulacji. Brak potwierdzenia = predykcja, ZAPISANA
   * w slocie, żeby resymulacja tej samej klatki dostała tę samą wartość.
   */
  get(player: number, frame: number): number {
    const i = this.#slot(player, frame);
    if (this.#stamp[i] === frame && this.#origin[i] !== InputOrigin.Empty) {
      return this.#values[i]!;
    }
    const predicted = this.#predictor(this, player, frame) & 0xffff;
    this.#values[i] = predicted;
    this.#origin[i] = InputOrigin.Predicted;
    this.#stamp[i] = frame;
    if (frame > this.#horizon) this.#horizon = frame;
    this.#counters.predictions++;
    return predicted;
  }

  /** Pierwsza klatka BEZ potwierdzenia u któregokolwiek gracza. */
  confirmedThrough(): number {
    let min = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < this.players; p++) {
      const c = this.#confirmedThrough[p]!;
      if (c < min) min = c;
    }
    return min;
  }

  playerConfirmedThrough(player: number): number {
    return this.#confirmedThrough[player]!;
  }

  /** Najwcześniejsza klatka z obaloną predykcją; -1 gdy predykcja trzyma. */
  firstMispredicted(): number {
    return this.#firstMispredicted;
  }

  clearMispredicted(): void {
    this.#firstMispredicted = -1;
  }

  /**
   * Kasuje PRZEWIDZIANE sloty w [from, to). Potwierdzone zostają nietknięte.
   * Wołane przez rollback tuż przed resymulacją: klatki po korekcie mają dostać
   * świeżą hipotezę, opartą na tym, co właśnie przyszło z sieci.
   */
  invalidatePredictions(from: number, to: number): void {
    for (let f = Math.max(from, this.oldestRetained); f < to; f++) {
      for (let p = 0; p < this.players; p++) {
        const i = this.#slot(p, f);
        if (this.#stamp[i] === f && this.#origin[i] === InputOrigin.Predicted) {
          this.#origin[i] = InputOrigin.Empty;
          this.#stamp[i] = -1;
        }
      }
    }
  }

  counters(): InputBufferCounters {
    return { ...this.#counters };
  }
}

// ---------------------------------------------------------------------------
// Pełny dziennik wejść meczu — potrzebny do zrzutu desyncu i do replaya.
// Ring rollbacku trzyma ostatnie 256 klatek; zrzut potrzebuje wszystkiego od
// klatki 0. 3600 klatek × 2 gracze × 2 B = 14.4 kB, więc trzymamy wprost.
// ---------------------------------------------------------------------------

export class InputLog {
  #data: Uint16Array;
  #length = 0;

  constructor(initialCapacity = 4096) {
    this.#data = new Uint16Array(Math.max(64, initialCapacity));
  }

  get length(): number {
    return this.#length;
  }

  set(frame: number, value: number): void {
    if (frame < 0) return;
    if (frame >= this.#data.length) {
      let cap = this.#data.length;
      while (cap <= frame) cap *= 2;
      const next = new Uint16Array(cap);
      next.set(this.#data);
      this.#data = next;
    }
    this.#data[frame] = value & 0xffff;
    if (frame >= this.#length) this.#length = frame + 1;
  }

  get(frame: number): number {
    if (frame < 0 || frame >= this.#length) return 0;
    return this.#data[frame]!;
  }

  /** Kopia [0, length) — do zrzutu desyncu i do replaya. */
  toArray(): Uint16Array {
    return this.#data.slice(0, this.#length);
  }

  /** Widok ostatnich `count` klatek kończących się na `endFrame` włącznie. */
  window(endFrame: number, count: number): Uint16Array {
    const start = Math.max(0, endFrame - count + 1);
    const n = endFrame - start + 1;
    const out = new Uint16Array(Math.max(0, n));
    for (let i = 0; i < out.length; i++) out[i] = this.get(start + i);
    return out;
  }
}
