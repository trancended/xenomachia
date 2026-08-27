// Checksumy i wykrywanie desyncu. docs/02-DETERMINIZM.md §4.
//
// Reguła, na której stoi cały plik: CHECKSUMUJEMY WYŁĄCZNIE KLATKI POTWIERDZONE.
// Stan klatki, dla której wejście peera jest jeszcze przewidziane, jest hipotezą
// — u nas i u peera hipotezy są różne, więc porównanie ich checksumów daje
// rozjazd, którego nie ma. Fałszywy alarm desyncu jest gorszy niż jego brak:
// zamraża mecz, który był w porządku, i uczy wyłączać alarm.
//
// Druga reguła: nie wolno czekać z checksumem, aż klatka wypadnie z ringu.
// Ring ma SNAPSHOT_RING = 12 wpisów, a interwał to CHECKSUM_INTERVAL = 30, więc
// checksum liczymy w momencie, w którym granica potwierdzeń MIJA wielokrotność
// interwału — wtedy klatka jest jeszcze w ringu (potwierdzenia zostają najwyżej
// ROLLBACK_FRAMES = 8 klatek za teraźniejszością, a 8 < 12). Gdy mimo to nie ma
// jej w ringu (długi stall, burst potwierdzeń), liczymy to jako `missed` zamiast
// zgadywać — checksum policzony ze złej klatki to desync zgłoszony po fakcie.

import { CHECKSUM_INTERVAL } from '@xeno/proto';

import type { InputLog } from './input-buffer.ts';
import { encodeDesync, inputsToBytes } from './wire-codec.ts';

/**
 * Minimum, jakiego `SyncTracker` potrzebuje od rdzenia. Napisane jako typ
 * strukturalny, a nie `RollbackCore`, żeby dało się testować sam tracker.
 */
export type ChecksumSource = {
  /** Następna klatka do policzenia. */
  readonly frame: number;
  /** Pierwsza klatka bez kompletu potwierdzeń. */
  confirmedThrough(): number;
  /** Checksum stanu SPRZED klatki `f`; -1 gdy klatka wypadła z ringu. */
  checksumAt(f: number): number;
};

export type ChecksumPoint = {
  frame: number;
  fnv1a: number;
};

export type SyncOptions = {
  interval?: number;
  /** Ile punktów kontrolnych trzymamy po każdej stronie (okno na spóźnienia peera). */
  history?: number;
};

export type SyncStats = {
  /** Punkty kontrolne policzone lokalnie (czyli oddane do wysłania). */
  produced: number;
  /** Punkty odebrane od peera. */
  received: number;
  /** Pary faktycznie porównane. */
  compared: number;
  matched: number;
  /** Klatki, dla których checksum nie dał się policzyć (wypadła z ringu). */
  missed: number;
  /** Punkty peera, do których nasz odpowiednik już wypadł z okna. */
  orphaned: number;
  /** Ostatnia sprawdzona klatka; -1 gdy jeszcze żadnej. */
  lastVerified: number;
  /** Klatka rozjazdu; -1 gdy czysto. */
  desyncFrame: number;
};

/** Zrzut do diagnozy — to samo, co leci w ramce DESYNC. */
export type DesyncReport = {
  frame: number;
  seed: number;
  localChecksum: number;
  remoteChecksum: number;
  inputs0: Uint16Array;
  inputs1: Uint16Array;
};

const EMPTY = -1;

export class SyncTracker {
  readonly interval: number;
  readonly history: number;

  // Dwa równoległe okna kołowe, indeksowane numerem punktu (frame / interval).
  // Int32Array zamiast Map: zero alokacji i zero rehashowania w gorącej pętli.
  #localFrames: Int32Array;
  #localSums: Int32Array;
  #remoteFrames: Int32Array;
  #remoteSums: Int32Array;

  /** Ostatni punkt, dla którego policzyliśmy checksum. */
  #lastProduced = EMPTY;
  #desyncFrame = EMPTY;
  #desyncLocal = 0;
  #desyncRemote = 0;

  #stats = {
    produced: 0,
    received: 0,
    compared: 0,
    matched: 0,
    missed: 0,
    orphaned: 0,
    lastVerified: EMPTY,
  };

  constructor(opts: SyncOptions = {}) {
    this.interval = opts.interval ?? CHECKSUM_INTERVAL;
    if (this.interval <= 0) throw new Error('interwał checksumu musi być dodatni');
    this.history = opts.history ?? 32;
    this.#localFrames = new Int32Array(this.history).fill(EMPTY);
    this.#localSums = new Int32Array(this.history);
    this.#remoteFrames = new Int32Array(this.history).fill(EMPTY);
    this.#remoteSums = new Int32Array(this.history);
  }

  get desyncFrame(): number {
    return this.#desyncFrame;
  }

  get desynced(): boolean {
    return this.#desyncFrame !== EMPTY;
  }

  #slot(frame: number): number {
    const point = Math.floor(frame / this.interval);
    return ((point % this.history) + this.history) % this.history;
  }

  /**
   * Wołane raz na klatkę, po `advance()`. Liczy checksum dla każdej
   * wielokrotności interwału, którą właśnie objęły potwierdzenia.
   *
   * @returns punkt do wysłania peerowi, albo null. Zwracamy JEDEN punkt na
   * wywołanie — granica potwierdzeń rusza się o klatkę na klatkę, więc zaległość
   * większa niż jeden punkt oznacza burst, a wtedy i tak nadrobimy w kolejnych
   * klatkach; wysyłanie paczki punktów naraz tylko dokłada do zatoru.
   */
  update(source: ChecksumSource): ChecksumPoint | null {
    // Kandydat: pierwsza nieprzeliczona wielokrotność interwału, która jest już
    // potwierdzona ORAZ faktycznie policzona (frame <= source.frame).
    const limit = Math.min(source.confirmedThrough(), source.frame);
    let next = this.#lastProduced === EMPTY ? 0 : this.#lastProduced + this.interval;
    if (next > limit) return null;

    // Zaległość większa niż jeden punkt: przeskakujemy do najświeższego, który
    // jeszcze da się policzyć. Punkt sprzed ringu i tak zwróciłby -1.
    while (next + this.interval <= limit) {
      this.#stats.missed++;
      next += this.interval;
    }

    const sum = source.checksumAt(next);
    this.#lastProduced = next;
    if (sum === EMPTY) {
      // Klatka wypadła z ringu — nie zgadujemy. Punkt przepada, kolejny za interwał.
      this.#stats.missed++;
      return null;
    }

    const i = this.#slot(next);
    this.#localFrames[i] = next;
    this.#localSums[i] = sum;
    this.#stats.produced++;

    // Peer mógł już przysłać ten punkt, zanim my go policzyliśmy.
    if (this.#remoteFrames[i] === next) this.#compare(next, sum, this.#remoteSums[i]!);

    return { frame: next, fnv1a: sum >>> 0 };
  }

  /** Punkt kontrolny od peera (ramka CHECKSUM). */
  receiveRemote(frame: number, fnv1a: number): void {
    if (frame < 0 || frame % this.interval !== 0) return;
    this.#stats.received++;
    const i = this.#slot(frame);
    const sum = fnv1a >>> 0;
    this.#remoteFrames[i] = frame;
    this.#remoteSums[i] = sum | 0;

    if (this.#localFrames[i] === frame) {
      this.#compare(frame, this.#localSums[i]!, sum | 0);
      return;
    }
    // Nasz punkt dla tej klatki albo jeszcze nie powstał (peer nas wyprzedza —
    // porównamy w update()), albo już wypadł z okna. Rozróżnia je numer klatki.
    if (this.#lastProduced !== EMPTY && frame < this.#lastProduced - this.interval * this.history) {
      this.#stats.orphaned++;
    }
  }

  #compare(frame: number, local: number, remote: number): void {
    this.#stats.compared++;
    if ((local >>> 0) === (remote >>> 0)) {
      this.#stats.matched++;
      if (frame > this.#stats.lastVerified) this.#stats.lastVerified = frame;
      return;
    }
    // Pierwszy rozjazd wygrywa: późniejsze są jego skutkiem, nie przyczyną.
    if (this.#desyncFrame === EMPTY || frame < this.#desyncFrame) {
      this.#desyncFrame = frame;
      this.#desyncLocal = local >>> 0;
      this.#desyncRemote = remote >>> 0;
    }
  }

  /**
   * Zrzut rozjazdu. Wejścia idą Z DZIENNIKÓW POTWIERDZONYCH, od klatki 0 —
   * `apps/vault` musi umieć odtworzyć mecz headlessowo od początku, a nie od
   * ostatniego snapshotu, którego i tak nie ma po swojej stronie.
   */
  report(seed: number, log0: InputLog, log1: InputLog): DesyncReport | null {
    if (this.#desyncFrame === EMPTY) return null;
    return {
      frame: this.#desyncFrame,
      seed: seed >>> 0,
      localChecksum: this.#desyncLocal,
      remoteChecksum: this.#desyncRemote,
      inputs0: log0.toArray(),
      inputs1: log1.toArray(),
    };
  }

  /** Ten sam zrzut jako ramka DESYNC gotowa do wysłania. */
  static encodeReport(r: DesyncReport): Uint8Array {
    return encodeDesync({
      frame: r.frame,
      seed: r.seed,
      inputs0: inputsToBytes(r.inputs0),
      inputs1: inputsToBytes(r.inputs1),
    });
  }

  stats(): SyncStats {
    return { ...this.#stats, desyncFrame: this.#desyncFrame };
  }
}
