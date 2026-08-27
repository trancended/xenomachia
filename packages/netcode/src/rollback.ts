// Rdzeń rollbacku.
//
// docs/01-ARCHITEKTURA.md §6. Pętla jednej klatki:
//
//   1. przyjęcie potwierdzeń        (już zrobione przez session, tu tylko odczyt)
//   2. wykrycie błędnej predykcji   InputBuffer.firstMispredicted()
//   3. restore do ostatniej pewnej klatki
//   4. resymulacja do teraźniejszości
//   5. tick klatki bieżącej
//
// Jedyne, czego ten plik dotyka po stronie gry, to `SimApi`. Nie ma tu ani jednego
// importu z `@xeno/sim` — i to jest wymóg, nie estetyka: symulacja NIE MOŻE
// wiedzieć, że jest resymulowana, a najprostszym sposobem, żeby przypadkiem jej
// to powiedzieć, jest sięgnięcie po coś spoza `SimApi`.
//
// Koszt snapshotów: ring jest alokowany RAZ, w konstruktorze, po `sim.stateBytes`,
// a gorąca ścieżka używa wyłącznie `sim.snapshotInto(state, out)` (dopisane do
// kontraktu 2026-08-13 na zgłoszenie tego wątku). `sim.snapshot()` alokujące
// świeży `ArrayBuffer` przy każdej zapisanej klatce dawało 60–200 małych alokacji
// na sekundę — czyli pracę GC dokładnie w budżecie 16.6 ms.
//
// Konsekwencja, o której trzeba pamiętać: bufor z ringu jest POŻYCZONY i zostanie
// nadpisany po `ringSize` klatkach. Kod, który chce go zatrzymać, robi kopię —
// publiczne `snapshotAt()` robi ją za dzwoniącego.

import {
  ROLLBACK_FRAMES,
  SNAPSHOT_RING,
  TICK_HZ,
} from '@xeno/proto';
import type { MatchConfig, SimApi, SimState } from '@xeno/proto';

import { InputBuffer, InputLog } from './input-buffer.ts';
import type { InputBufferCounters } from './input-buffer.ts';
import type { Predictor } from './prediction.ts';

export const AdvanceResult = {
  /** Klatka policzona. */
  Ticked: 0,
  /**
   * Klatka NIE policzona: predykcja sięgnęłaby dalej niż ROLLBACK_FRAMES.
   * To jest jedyne miejsce, w którym netcode celowo zwalnia obraz — alternatywą
   * jest cofnięcie głębsze niż ring, czyli desync.
   */
  Stalled: 1,
} as const;
export type AdvanceResult = (typeof AdvanceResult)[keyof typeof AdvanceResult];

export type RollbackOptions = {
  sim: SimApi;
  config: MatchConfig;
  /** Indeks gracza lokalnego (0/1). Jego wejścia są potwierdzone od razu. */
  localPlayer: number;
  /** Maksymalna głębokość cofnięcia. Domyślnie ROLLBACK_FRAMES. */
  maxRollback?: number;
  /** Rozmiar ringu snapshotów. Domyślnie SNAPSHOT_RING. */
  ringSize?: number;
  /** Pojemność ringu wejść w klatkach (potęga dwójki). */
  inputRing?: number;
  predictor?: Predictor;
};

export type RollbackStats = {
  /** Następna klatka do policzenia. */
  frame: number;
  /** Ile razy cofnęliśmy się w tym meczu. */
  rollbacks: number;
  /** Mediana głębokości cofnięcia (klatki). -1 gdy nie było ani jednego. */
  rollbackMedian: number;
  rollbackMax: number;
  /** Średnia głębokość — do porównania z medianą (ogon rozkładu). */
  rollbackMean: number;
  /** Łączna liczba klatek przeliczonych powtórnie. */
  resimulatedFrames: number;
  /** Resymulacje na sekundę czasu gry (a nie ściennego). */
  resimPerSecond: number;
  /** Klatki wstrzymane brakiem potwierdzeń. */
  stalls: number;
  /** Cofnięcia głębsze niż ring — każde jedno to potencjalny desync. */
  overflows: number;
  /** Pierwsza klatka bez kompletu potwierdzeń. */
  confirmedThrough: number;
  /** Jak daleko przed potwierdzeniami zaszła symulacja. */
  predictionDepth: number;
} & InputBufferCounters;

export class RollbackCore {
  readonly sim: SimApi;
  readonly state: SimState;
  readonly localPlayer: number;
  readonly remotePlayer: number;
  readonly maxRollback: number;
  readonly ringSize: number;

  readonly inputs: InputBuffer;
  /** Pełne dzienniki potwierdzonych wejść — replay i zrzut desyncu. */
  readonly log: readonly [InputLog, InputLog];

  /** Następna klatka do policzenia. Stan jest po klatkach [0, frame). */
  #frame = 0;

  #snapFrames: Int32Array;
  /** Preallokowany ring — `ringSize × sim.stateBytes`, nigdy nie realokowany. */
  #snapData: ArrayBuffer[];

  #rollbacks = 0;
  #rollbackSum = 0;
  #rollbackMax = 0;
  /** Histogram głębokości 0..maxRollback — mediana bez sortowania i bez alokacji. */
  #depthHist: Int32Array;
  #resimulated = 0;
  #ticks = 0;
  #stalls = 0;
  #overflows = 0;

  constructor(opts: RollbackOptions) {
    this.sim = opts.sim;
    this.localPlayer = opts.localPlayer;
    this.remotePlayer = 1 - opts.localPlayer;
    this.maxRollback = opts.maxRollback ?? ROLLBACK_FRAMES;
    this.ringSize = opts.ringSize ?? SNAPSHOT_RING;
    if (this.ringSize <= this.maxRollback) {
      throw new Error(
        `ring snapshotów (${this.ringSize}) musi być większy niż maxRollback (${this.maxRollback})`,
      );
    }
    this.state = this.sim.create(opts.config);

    const inputOpts: {
      players: number;
      capacity?: number;
      predictor?: Predictor;
    } = { players: 2 };
    if (opts.inputRing !== undefined) inputOpts.capacity = opts.inputRing;
    if (opts.predictor !== undefined) inputOpts.predictor = opts.predictor;
    this.inputs = new InputBuffer(inputOpts);

    this.log = [new InputLog(), new InputLog()];
    this.#snapFrames = new Int32Array(this.ringSize).fill(-1);
    // Cały ring z góry: 12 × stateBytes. Po tej linijce gorąca ścieżka nie alokuje.
    this.#snapData = new Array<ArrayBuffer>(this.ringSize);
    for (let i = 0; i < this.ringSize; i++) {
      this.#snapData[i] = new ArrayBuffer(this.sim.stateBytes);
    }
    this.#depthHist = new Int32Array(this.maxRollback + 1);
  }

  get frame(): number {
    return this.#frame;
  }

  // -------------------------------------------------------------------------
  // Wejścia
  // -------------------------------------------------------------------------

  /**
   * Wejście gracza lokalnego dla konkretnej klatki. Potwierdzone od razu —
   * sami je wygenerowaliśmy, nie ma czego przewidywać.
   */
  addLocalInput(frame: number, value: number): void {
    this.#confirm(this.localPlayer, frame, value);
  }

  /** Blok wejść peera z ramki INPUT (redundancja: te same klatki przychodzą do 8 razy). */
  addRemoteInputs(startFrame: number, values: Uint16Array): void {
    for (let i = 0; i < values.length; i++) {
      this.#confirm(this.remotePlayer, startFrame + i, values[i]!);
    }
  }

  #confirm(player: number, frame: number, value: number): void {
    if (frame < 0) return;
    this.inputs.setConfirmed(player, frame, value);
    // Dziennik dostaje WYŁĄCZNIE potwierdzone wartości — replay z predykcji
    // odtworzyłby mecz, którego nikt nie zagrał.
    this.log[player === 0 ? 0 : 1].set(frame, value);
  }

  // -------------------------------------------------------------------------
  // Pętla
  // -------------------------------------------------------------------------

  /**
   * Czy najbliższy `advance()` wstrzyma klatkę. Pozwala pętli sesji NIE
   * skonsumować próbki wejścia w klatce, która i tak nie zostanie policzona —
   * inaczej strumień wejść lokalnych ucieka symulacji o każdy stall, a to
   * rozjeżdża numerację klatek między peerami.
   *
   * Korekta wykonywana na początku `advance()` nie zmienia tego warunku:
   * cofnięcie kończy się dokładnie w tej samej klatce, w której się zaczęło,
   * a potwierdzeń nie rusza.
   */
  wouldStall(): boolean {
    return this.#frame - this.inputs.confirmedThrough() >= this.maxRollback;
  }

  /** Jedna klatka: korekta (jeśli trzeba) + tick bieżącej. */
  advance(): AdvanceResult {
    const bad = this.inputs.firstMispredicted();
    if (bad >= 0) {
      this.inputs.clearMispredicted();
      if (bad < this.#frame) this.#rollbackTo(bad);
    }

    if (this.#frame - this.inputs.confirmedThrough() >= this.maxRollback) {
      this.#stalls++;
      return AdvanceResult.Stalled;
    }

    this.#tickCurrent();
    this.#ticks++;
    return AdvanceResult.Ticked;
  }

  #tickCurrent(): void {
    this.#saveSnapshot(this.#frame);
    const in0 = this.inputs.get(0, this.#frame);
    const in1 = this.inputs.get(1, this.#frame);
    this.sim.tick(this.state, in0, in1);
    this.#frame++;
  }

  /**
   * Cofnięcie do klatki `target` i resymulacja do teraźniejszości.
   * Publiczne, bo harness antydesyncowy (docs/02-DETERMINIZM.md §5) wstrzykuje
   * cofnięcia celowo — jeśli wynik przebiegu z cofaniem różni się od przebiegu
   * bez, rollback nie jest przezroczysty i netcode jest do wyrzucenia.
   *
   * @returns rzeczywista głębokość cofnięcia (0 = nic nie zrobiono).
   */
  forceRollback(depth: number): number {
    if (depth <= 0) return 0;
    const target = this.#frame - depth;
    if (target < 0) return 0;
    return this.#rollbackTo(target);
  }

  #rollbackTo(target: number): number {
    const current = this.#frame;
    if (target >= current) return 0;

    const depth = current - target;
    let snapFrame = target;
    let snap = this.#snapshotAt(target);
    if (snap === null) {
      // Ring nie sięga tak daleko. Przy działających stallach nie powinno się
      // zdarzyć nigdy; jeśli się zdarzy, cofamy się tak głęboko, jak możemy,
      // i liczymy zdarzenie osobno — bo od tego momentu stan jest podejrzany.
      this.#overflows++;
      const oldest = this.#oldestSnapshotFrame();
      if (oldest < 0 || oldest >= current) return 0;
      snapFrame = oldest;
      snap = this.#snapshotAt(oldest)!;
    }

    this.sim.restore(this.state, snap);
    this.#frame = snapFrame;
    // Świeże hipotezy dla klatek po korekcie — oparte na tym, co właśnie
    // przyszło z sieci, a nie na predykcji sprzed korekty.
    this.inputs.invalidatePredictions(snapFrame, current);

    while (this.#frame < current) {
      if (this.#frame !== snapFrame) this.#saveSnapshot(this.#frame);
      const in0 = this.inputs.get(0, this.#frame);
      const in1 = this.inputs.get(1, this.#frame);
      this.sim.tick(this.state, in0, in1);
      this.#frame++;
      this.#resimulated++;
    }

    const actual = current - snapFrame;
    this.#rollbacks++;
    this.#rollbackSum += actual;
    if (actual > this.#rollbackMax) this.#rollbackMax = actual;
    const bucket = actual < this.#depthHist.length ? actual : this.#depthHist.length - 1;
    this.#depthHist[bucket] = this.#depthHist[bucket]! + 1;
    return depth;
  }

  // -------------------------------------------------------------------------
  // Snapshoty
  // -------------------------------------------------------------------------

  #saveSnapshot(frame: number): void {
    const i = ((frame % this.ringSize) + this.ringSize) % this.ringSize;
    this.sim.snapshotInto(this.state, this.#snapData[i]!);
    this.#snapFrames[i] = frame;
  }

  /**
   * Snapshot stanu SPRZED ticku klatki `frame`, albo null. Zwraca KOPIĘ, bo
   * oryginał leży w ringu i zostanie nadpisany po `ringSize` klatkach —
   * dzwoniący spoza tego pliku nie ma jak tego przewidzieć. Poza gorącą ścieżką.
   */
  snapshotAt(frame: number): ArrayBuffer | null {
    const borrowed = this.#snapshotAt(frame);
    return borrowed === null ? null : borrowed.slice(0);
  }

  /** Bufor POŻYCZONY z ringu — tylko do odczytu i tylko wewnątrz tej klatki. */
  #snapshotAt(frame: number): ArrayBuffer | null {
    const i = ((frame % this.ringSize) + this.ringSize) % this.ringSize;
    if (this.#snapFrames[i] !== frame) return null;
    return this.#snapData[i] ?? null;
  }

  #oldestSnapshotFrame(): number {
    let best = -1;
    for (let i = 0; i < this.ringSize; i++) {
      const f = this.#snapFrames[i]!;
      if (f < 0) continue;
      if (best < 0 || f < best) best = f;
    }
    return best;
  }

  /** Checksum stanu bieżącego (klatka `frame`). */
  checksum(): number {
    return this.sim.checksum(this.state);
  }

  /**
   * Pierwsza klatka BEZ kompletu potwierdzeń. Granica, do której checksum ma
   * sens — dalej stan jest spekulatywny i porównywanie go z peerem daje
   * fałszywe alarmy. Osobny akcesor, bo `stats()` alokuje.
   */
  confirmedThrough(): number {
    return this.inputs.confirmedThrough();
  }

  /**
   * Checksum stanu SPRZED klatki `frame`, odtworzony z ringu. Zwraca -1, gdy
   * klatka wypadła już z ringu. Używane przez sync.ts, żeby liczyć checksumy
   * wyłącznie dla klatek POTWIERDZONYCH — checksum stanu spekulatywnego nie
   * znaczy nic i porównywanie go z peerem daje fałszywe alarmy.
   */
  checksumAt(frame: number, scratch: SimState | null = null): number {
    if (frame === this.#frame) return this.checksum();
    const snap = this.#snapshotAt(frame);
    if (snap === null) return -1;
    const target = scratch ?? this.#scratch();
    this.sim.restore(target, snap);
    return this.sim.checksum(target);
  }

  #scratchState: SimState | null = null;
  #scratch(): SimState {
    // Osobny stan roboczy, żeby liczenie checksumu historycznej klatki NIGDY
    // nie ruszyło stanu meczu. Alokowany raz, poza gorącą ścieżką.
    if (this.#scratchState === null) {
      const buffer = this.state.buffer.slice(0);
      this.#scratchState = { buffer, words: new Int32Array(buffer) };
    }
    return this.#scratchState;
  }

  // -------------------------------------------------------------------------
  // Diagnostyka
  // -------------------------------------------------------------------------

  #median(): number {
    if (this.#rollbacks === 0) return -1;
    const half = this.#rollbacks / 2;
    let acc = 0;
    for (let d = 0; d < this.#depthHist.length; d++) {
      acc += this.#depthHist[d]!;
      if (acc >= half) return d;
    }
    return this.#depthHist.length - 1;
  }

  stats(): RollbackStats {
    const c = this.inputs.counters();
    const confirmed = this.inputs.confirmedThrough();
    const seconds = this.#ticks / TICK_HZ;
    return {
      frame: this.#frame,
      rollbacks: this.#rollbacks,
      rollbackMedian: this.#median(),
      rollbackMax: this.#rollbackMax,
      rollbackMean: this.#rollbacks === 0 ? 0 : this.#rollbackSum / this.#rollbacks,
      resimulatedFrames: this.#resimulated,
      resimPerSecond: seconds > 0 ? this.#resimulated / seconds : 0,
      stalls: this.#stalls,
      overflows: this.#overflows,
      confirmedThrough: confirmed,
      predictionDepth: this.#frame - confirmed,
      ...c,
    };
  }

  /** Rozkład głębokości cofnięć — kopia, do overlaya. */
  rollbackHistogram(): Int32Array {
    return this.#depthHist.slice();
  }
}
