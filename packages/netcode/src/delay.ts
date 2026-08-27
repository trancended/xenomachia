// Opóźnienie wejścia — INPUT_DELAY_BASE → INPUT_DELAY_MAX.
//
// Rollback i opóźnienie wejścia to nie alternatywy, tylko dwie ręce tego samego
// mechanizmu. Opóźnienie kosztuje odczucie (2 klatki = 33 ms), ale za każdą
// klatkę opóźnienia dostajemy klatkę mniej predykcji, czyli płytsze cofnięcia
// i mniej resymulacji. Przy stabilnym łączu bierzemy BASE; przy jitterze
// powyżej 8 ms dokładamy, bo inaczej korekta przychodzi po każdej klatce.
//
// ==========================================================================
// PUŁAPKA, DLA KTÓREJ TEN PLIK JEST OSOBNY
// ==========================================================================
// Naiwna zmiana opóźnienia w trakcie meczu GUBI albo DUBLUJE klatkę wejścia:
//
//   delay d → d+1:  próbka z klatki t idzie na t+d, próbka z t+1 na t+d+2
//                   → klatka t+d+1 nie dostaje NICZEGO (dziura),
//   delay d → d-1:  próbka z t idzie na t+d, próbka z t+1 też na t+d
//                   → klatka t+d dostaje DWA wejścia (dublet).
//
// Dziura w strumieniu wejść to zawieszona klatka albo — gorzej — cicha
// podmiana na predykcję, która nigdy nie zostanie skorygowana. Dublet to
// rozjazd numeracji klatek między peerami, czyli desync.
//
// Rozwiązanie: numer klatki wyjściowej jest LICZNIKIEM MONOTONICZNYM, a nie
// funkcją `sampleFrame + delay`. Scheduler emituje klatki po kolei, bez luk;
// zmiana opóźnienia zmienia tylko to, ile próbek przypada na klatkę:
//   * wzrost   → jedna klatka wypełniona powtórzeniem poprzedniej wartości,
//   * spadek   → jedna próbka scalona (klatka i tak już poszła).
// Strumień klatek pozostaje ciągły i każda klatka ma dokładnie jedno wejście.

import { INPUT_DELAY_BASE, INPUT_DELAY_MAX, TICK_HZ } from '@xeno/proto';

const FRAME_MS = 1000 / TICK_HZ;

// ---------------------------------------------------------------------------
// Estymator RTT i jittera
// ---------------------------------------------------------------------------

export type DelayOptions = {
  base?: number;
  max?: number;
  /** Powyżej tego jittera dokładamy klatki. docs/00-PLAN.md: 8 ms. */
  jitterThresholdMs?: number;
  /** Ile klatek spokoju przed OBNIŻENIEM opóźnienia (histereza). */
  cooldownFrames?: number;
};

export class DelayController {
  readonly base: number;
  readonly max: number;
  readonly jitterThresholdMs: number;
  readonly cooldownFrames: number;

  #rtt = -1;
  #prevRtt = -1;
  /** Wygładzony jitter, RFC 3550: J += (|D| - J)/16. */
  #jitter = 0;
  #delay: number;
  #pendingLower = 0;
  #samples = 0;
  #changes = 0;

  constructor(opts: DelayOptions = {}) {
    this.base = opts.base ?? INPUT_DELAY_BASE;
    this.max = opts.max ?? INPUT_DELAY_MAX;
    this.jitterThresholdMs = opts.jitterThresholdMs ?? 8;
    this.cooldownFrames = opts.cooldownFrames ?? 180; // 3 s — nie skacz co chwilę
    this.#delay = this.base;
  }

  /** Próbka RTT w ms (z PING/PONG). Czas ścienny NIE wchodzi do symulacji. */
  sample(rttMs: number): void {
    if (!(rttMs >= 0) || !Number.isFinite(rttMs)) return;
    this.#samples++;
    if (this.#rtt < 0) {
      this.#rtt = rttMs;
      this.#prevRtt = rttMs;
      return;
    }
    const d = rttMs - this.#prevRtt;
    const dev = d < 0 ? -d : d;
    this.#jitter += (dev - this.#jitter) / 16;
    this.#prevRtt = rttMs;
    // EWMA RTT — wolniejsza niż jitter, bo od niej zależy tylko diagnostyka
    this.#rtt += (rttMs - this.#rtt) / 8;
  }

  get rttMs(): number {
    return this.#rtt < 0 ? 0 : this.#rtt;
  }

  get jitterMs(): number {
    return this.#jitter;
  }

  get delay(): number {
    return this.#delay;
  }

  get changes(): number {
    return this.#changes;
  }

  /** Opóźnienie, jakie wynika z bieżącego jittera. */
  target(): number {
    const excess = this.#jitter - this.jitterThresholdMs;
    if (excess <= 0) return this.base;
    const extra = Math.ceil(excess / FRAME_MS);
    const t = this.base + extra;
    return t > this.max ? this.max : t;
  }

  /**
   * Wołane raz na klatkę. Podniesienie jest natychmiastowe (spóźnione boli),
   * obniżenie dopiero po `cooldownFrames` klatek spokoju (migotanie boli bardziej).
   * @returns true, gdy opóźnienie się zmieniło.
   */
  update(): boolean {
    if (this.#samples === 0) return false;
    const t = this.target();
    if (t > this.#delay) {
      this.#delay = t;
      this.#pendingLower = 0;
      this.#changes++;
      return true;
    }
    if (t < this.#delay) {
      this.#pendingLower++;
      if (this.#pendingLower >= this.cooldownFrames) {
        this.#delay -= 1;
        this.#pendingLower = 0;
        this.#changes++;
        return true;
      }
      return false;
    }
    this.#pendingLower = 0;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Scheduler wejść — miejsce, w którym opóźnienie faktycznie działa
// ---------------------------------------------------------------------------

export type SchedulerCounters = {
  /** Klatki wyemitowane łącznie (musi równać się lastFrame - startFrame + 1). */
  emitted: number;
  /** Klatki wypełnione powtórzeniem — skutek WZROSTU opóźnienia i rozbiegu. */
  filled: number;
  /** Próbki scalone — skutek SPADKU opóźnienia. Klatka już poszła, nie cofniemy jej. */
  coalesced: number;
};

export type EmitFn = (frame: number, value: number) => void;

export class InputScheduler {
  readonly startFrame: number;
  #next: number;
  #delay: number;
  #last = 0;
  #counters: SchedulerCounters = { emitted: 0, filled: 0, coalesced: 0 };

  constructor(startFrame = 0, delay = INPUT_DELAY_BASE) {
    this.startFrame = startFrame;
    this.#next = startFrame;
    this.#delay = delay;
  }

  get delay(): number {
    return this.#delay;
  }

  /** Następna klatka do wyemitowania. Rośnie WYŁĄCZNIE o 1. */
  get nextFrame(): number {
    return this.#next;
  }

  /** Ostatnia wyemitowana klatka, -1 przed pierwszą emisją. */
  get lastFrame(): number {
    return this.#next - 1;
  }

  setDelay(delay: number): void {
    if (delay < 0) return;
    this.#delay = delay;
  }

  /**
   * Próbka pada z klatki `sampleFrame`. Emituje wszystkie klatki od bieżącej
   * pozycji licznika do `sampleFrame + delay` włącznie — czyli zwykle jedną.
   *
   * @returns ile klatek wyemitowano (0 = próbka scalona po obniżeniu opóźnienia)
   */
  submit(sampleFrame: number, value: number, emit: EmitFn): number {
    const v = value & 0xffff;
    const target = sampleFrame + this.#delay;
    if (target < this.#next) {
      // Opóźnienie właśnie zmalało: klatka docelowa już poszła w świat.
      // Nie wolno jej nadpisać (peer ma starą wartość) ani pominąć klatki.
      this.#counters.coalesced++;
      this.#last = v;
      return 0;
    }
    let n = 0;
    while (this.#next < target) {
      // Dziura po wzroście opóźnienia (albo rozbieg na starcie meczu):
      // trzymamy ostatnią wartość. To ta sama hipoteza, którą stosuje predyktor.
      emit(this.#next, this.#last);
      this.#next++;
      this.#counters.emitted++;
      this.#counters.filled++;
      n++;
    }
    emit(this.#next, v);
    this.#next++;
    this.#counters.emitted++;
    this.#last = v;
    return n + 1;
  }

  counters(): SchedulerCounters {
    return { ...this.#counters };
  }
}
