// Sesja meczu — jedyne miejsce, w którym transport, opóźnienie, rollback
// i checksumy się spotykają. Wszystko poniżej jest napisane przeciw `SimApi`
// i przeciw `Transport`; ani jednego importu z `@xeno/sim`.
//
// Kolejność w klatce jest CZĘŚCIĄ KONTRAKTU, nie kwestią gustu:
//
//   1. wejścia z sieci      — już zaaplikowane przez handler transportu
//   2. próbka lokalna       → scheduler → core (klatka `sample + delay`)
//   3. wysyłka INPUT        — z redundancją ostatnich INPUT_REDUNDANCY klatek
//   4. advance()            — korekta + tick
//   5. checksum             — tylko dla klatek POTWIERDZONYCH
//   6. opóźnienie i ping    — diagnostyka, nigdy nie wchodzi do symulacji
//
// Punkt 3 PRZED 4 jest celowy: wejście lokalne ma wyjść w świat najwcześniej,
// jak się da, bo każda klatka jego zwłoki to klatka głębszej predykcji u peera.
// Odwrotna kolejność kosztuje jedną klatkę RTT za darmo.
//
// Czas ścienny wchodzi tu wyłącznie przez `now()` i wyłącznie do estymacji RTT
// (PING/PONG). Do symulacji nie trafia ani razu — docs/02-DETERMINIZM.md §6.6.

import {
  INPUT_REDUNDANCY,
  LAYOUT_VERSION,
  MatchEndReason,
  MsgType,
  SIM_VERSION,
  WIRE_VERSION,
  encodeInputFrame,
} from '@xeno/proto';
import type { MatchConfig, SimApi } from '@xeno/proto';

import { DelayController, InputScheduler } from './delay.ts';
import type { DelayOptions } from './delay.ts';
import { AdvanceResult, RollbackCore } from './rollback.ts';
import type { RollbackStats } from './rollback.ts';
import { SyncTracker } from './sync.ts';
import type { ChecksumPoint, DesyncReport, SyncStats } from './sync.ts';
import type { Transport, TransportStats } from './transport.ts';
import {
  decodeFrame,
  encodeChecksum,
  encodeHello,
  encodeMatchEnd,
  encodePing,
  encodePong,
  encodeText,
} from './wire-codec.ts';
import type { HelloFrame, NetMessage } from './wire-codec.ts';

export const SessionPhase = {
  /** Przed WELCOME — nie ma jeszcze konfiguracji meczu. */
  Handshake: 0,
  Running: 1,
  /** Rozjazd checksumów. Symulacja zamrożona, zrzut gotowy. */
  Desynced: 2,
  Ended: 3,
} as const;
export type SessionPhase = (typeof SessionPhase)[keyof typeof SessionPhase];

export type SessionOptions = {
  transport: Transport;
  sim: SimApi;
  config: MatchConfig;
  localPlayer: number;
  /** Hash skompilowanego contentu — wchodzi do handshake'u. */
  contentHash?: number;
  /** Zegar ścienny w ms. WYŁĄCZNIE do RTT. Testy wstrzykują zegar wirtualny. */
  now?: () => number;
  /** Co ile klatek PING. Domyślnie 30 (2×/s). */
  pingIntervalFrames?: number;
  /** Co ile klatek checksum. Domyślnie CHECKSUM_INTERVAL. */
  checksumInterval?: number;
  redundancy?: number;
  delay?: DelayOptions;
  /** Startowe opóźnienie wejścia; domyślnie z DelayController. */
  inputDelay?: number;
  onDesync?: (report: DesyncReport) => void;
  onMatchEnd?: (reason: number) => void;
  /**
   * Każdy policzony punkt kontrolny. Ta sama wartość leci do peera w ramce
   * CHECKSUM i do Elixira jako telemetria (docs/02-DETERMINIZM.md §4).
   */
  onChecksum?: (point: ChecksumPoint) => void;
};

export type SessionStats = {
  phase: SessionPhase;
  frame: number;
  /** Mediana głębokości cofnięcia w klatkach; -1 gdy nie było cofnięcia. */
  rollbackMedian: number;
  rollbackMax: number;
  rollbacks: number;
  resimulatedFrames: number;
  /** Resymulacje na sekundę CZASU GRY (klatki/TICK_HZ), nie ściennego. */
  resimPerSecond: number;
  /** Szacowany RTT w ms z PING/PONG. 0 przed pierwszą próbką. */
  rttMs: number;
  jitterMs: number;
  inputDelay: number;
  /** Ramki porzucone: transport + nieparsowalne + spoza okna. */
  droppedFrames: number;
  stalls: number;
  desyncFrame: number;
  rollback: RollbackStats;
  sync: SyncStats;
  transport: TransportStats;
};

export class NetSession {
  readonly core: RollbackCore;
  readonly sync: SyncTracker;
  readonly delayCtl: DelayController;
  readonly scheduler: InputScheduler;
  readonly localPlayer: number;
  readonly redundancy: number;
  readonly pingIntervalFrames: number;

  #transport: Transport;
  #now: () => number;
  #phase: SessionPhase = SessionPhase.Running;
  #seed: number;

  /** Numer kolejnej PRÓBKI wejścia (nie klatki symulacji). */
  #sample = 0;
  /** Klatki, w których advance() nie policzył nic. */
  #stallFrames = 0;
  #malformed = 0;
  #outOfWindow = 0;
  #pings = 0;
  #pongs = 0;

  #onDesync: ((r: DesyncReport) => void) | undefined;
  #onMatchEnd: ((reason: number) => void) | undefined;
  #onChecksum: ((p: ChecksumPoint) => void) | undefined;

  /** Bufor wysyłkowy wejść — reużywany, żeby klatka nie alokowała. */
  #sendScratch: Uint16Array;

  constructor(opts: SessionOptions) {
    this.#transport = opts.transport;
    this.localPlayer = opts.localPlayer;
    this.redundancy = opts.redundancy ?? INPUT_REDUNDANCY;
    this.pingIntervalFrames = opts.pingIntervalFrames ?? 30;
    this.#now = opts.now ?? (() => Date.now());
    this.#seed = opts.config.seed >>> 0;
    this.#onDesync = opts.onDesync;
    this.#onMatchEnd = opts.onMatchEnd;
    this.#onChecksum = opts.onChecksum;

    this.core = new RollbackCore({
      sim: opts.sim,
      config: opts.config,
      localPlayer: opts.localPlayer,
    });
    this.sync = new SyncTracker(
      opts.checksumInterval === undefined ? {} : { interval: opts.checksumInterval },
    );
    this.delayCtl = new DelayController(opts.delay ?? {});
    this.scheduler = new InputScheduler(0, opts.inputDelay ?? this.delayCtl.delay);
    this.#sendScratch = new Uint16Array(this.redundancy);

    this.#transport.onMessage((data) => this.#receive(data));
  }

  get phase(): SessionPhase {
    return this.#phase;
  }

  get frame(): number {
    return this.core.frame;
  }

  // -------------------------------------------------------------------------
  // Odbiór
  // -------------------------------------------------------------------------

  #receive(data: Uint8Array): void {
    const msg = decodeFrame(data);
    if (msg === null) {
      // Ramka obcięta albo nieznanego typu. Liczymy i idziemy dalej — jedna
      // popsuta ramka nie ma prawa przewrócić meczu, a przy redundancji
      // wejście z niej i tak przyjdzie jeszcze siedem razy.
      this.#malformed++;
      return;
    }
    this.handle(msg);
  }

  /** Publiczne, żeby dało się podać ramkę z pominięciem transportu (testy, replay). */
  handle(msg: NetMessage): void {
    switch (msg.kind) {
      case 'input': {
        if (this.#phase !== SessionPhase.Running) return;
        // Redundancja: te same klatki przychodzą do INPUT_REDUNDANCY razy.
        // Powtórzenie zgodne z zapisem jest ciche (InputBuffer liczy duplikaty),
        // a klatka starsza niż okno ringu przepada — i tak jest już potwierdzona.
        const before = this.core.inputs.counters().stale;
        this.core.addRemoteInputs(msg.startFrame, msg.inputs);
        this.#outOfWindow += this.core.inputs.counters().stale - before;
        return;
      }
      case 'checksum': {
        this.sync.receiveRemote(msg.frame, msg.fnv1a);
        this.#checkDesync();
        return;
      }
      case 'ping': {
        // Odbicie znacznika NADAWCY — własnego zegara tu nie dokładamy, bo
        // różnica zegarów peerów nie ma nic wspólnego z RTT.
        this.#transport.send(encodePong({ stamp: msg.stamp }));
        return;
      }
      case 'pong': {
        this.#pongs++;
        const rtt = (this.#now() >>> 0) - msg.stamp;
        if (rtt >= 0 && rtt < 60_000) this.delayCtl.sample(rtt);
        return;
      }
      case 'desync': {
        // Peer wykrył rozjazd pierwszy. Zamrażamy się bez dyskusji: dalsze
        // klatki liczone po rozjeździe to praca wykonana na złym stanie.
        if (this.#phase === SessionPhase.Running) {
          this.#phase = SessionPhase.Desynced;
          this.#onMatchEnd?.(MatchEndReason.Desync);
        }
        return;
      }
      case 'match_end': {
        if (this.#phase !== SessionPhase.Ended) {
          this.#phase = SessionPhase.Ended;
          this.#onMatchEnd?.(msg.reason);
        }
        return;
      }
      case 'hello':
      case 'welcome':
      case 'signal':
        // Ramki handshake'u i sygnalizacji nie mają nic do roboty w trwającym
        // meczu. Nie są błędem (peer mógł je powtórzyć), więc tylko je pomijamy.
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Pętla
  // -------------------------------------------------------------------------

  /**
   * Jedna klatka meczu.
   *
   * @param rawInput surowe wejście gracza lokalnego (16 bitów, bez SOCD —
   *        rozstrzyga je symulacja, docs/03-PROTOKOL.md §2)
   * @returns AdvanceResult.Stalled, gdy klatka NIE została policzona
   */
  step(rawInput: number): AdvanceResult {
    if (this.#phase !== SessionPhase.Running) return AdvanceResult.Stalled;

    // 2. próbka lokalna → scheduler → core. Scheduler pilnuje, żeby strumień
    //    klatek był ciągły także w klatce, w której zmieniło się opóźnienie.
    //
    //    Próbki NIE konsumujemy, gdy klatka i tak zostanie wstrzymana. Inaczej
    //    strumień wejść lokalnych ucieka symulacji o każdy stall i po kilku
    //    zacięciach obaj peerowie mają inne wejście pod tym samym numerem klatki.
    if (!this.core.wouldStall()) {
      this.scheduler.submit(this.#sample++, rawInput, (frame, value) => {
        this.core.addLocalInput(frame, value);
      });
    }

    // 3. wysyłka PRZED advance() — patrz nagłówek pliku
    this.#sendInputs();

    // 4. korekta + tick
    const result = this.core.advance();
    if (result === AdvanceResult.Stalled) this.#stallFrames++;

    // 5. checksum wyłącznie dla klatek potwierdzonych
    const point = this.sync.update(this.core);
    if (point !== null) {
      this.#transport.send(encodeChecksum({ frame: point.frame, fnv1a: point.fnv1a }));
      this.#onChecksum?.(point);
    }
    this.#checkDesync();

    // 6. opóźnienie i ping — diagnostyka
    if (this.delayCtl.update()) this.scheduler.setDelay(this.delayCtl.delay);
    if (this.#sample % this.pingIntervalFrames === 0) {
      this.#pings++;
      this.#transport.send(encodePing({ stamp: this.#now() >>> 0 }));
    }

    return result;
  }

  #sendInputs(): void {
    const end = this.scheduler.lastFrame;
    if (end < 0) return;
    const n = Math.min(this.redundancy, end + 1);
    const log = this.core.log[this.localPlayer === 0 ? 0 : 1];
    const start = end - n + 1;
    const out = this.#sendScratch.subarray(0, n);
    for (let i = 0; i < n; i++) out[i] = log.get(start + i);
    this.#transport.send(encodeInputFrame(start, out));
  }

  #checkDesync(): void {
    if (this.#phase !== SessionPhase.Running || !this.sync.desynced) return;
    this.#phase = SessionPhase.Desynced;
    const report = this.sync.report(this.#seed, this.core.log[0], this.core.log[1]);
    if (report !== null) {
      // Zrzut leci do peera i do serwera — docs/02-DETERMINIZM.md §4 punkt 3.
      this.#transport.send(SyncTracker.encodeReport(report));
      this.#onDesync?.(report);
    }
    this.#onMatchEnd?.(MatchEndReason.Desync);
  }

  /** Koniec meczu z naszej strony. */
  end(reason: number = MatchEndReason.Normal, wins: [number, number] = [0, 0]): void {
    if (this.#phase === SessionPhase.Ended) return;
    this.#transport.send(
      encodeMatchEnd({
        reason,
        wins0: wins[0],
        wins1: wins[1],
        frames: this.core.frame,
      }),
    );
    this.#phase = SessionPhase.Ended;
    this.#onMatchEnd?.(reason);
  }

  close(): void {
    this.#transport.close();
    if (this.#phase !== SessionPhase.Ended) this.#phase = SessionPhase.Ended;
  }

  // -------------------------------------------------------------------------
  // Diagnostyka
  // -------------------------------------------------------------------------

  stats(): SessionStats {
    const rb = this.core.stats();
    const sy = this.sync.stats();
    const tr = this.#transport.stats();
    return {
      phase: this.#phase,
      frame: rb.frame,
      rollbackMedian: rb.rollbackMedian,
      rollbackMax: rb.rollbackMax,
      rollbacks: rb.rollbacks,
      resimulatedFrames: rb.resimulatedFrames,
      resimPerSecond: rb.resimPerSecond,
      rttMs: this.delayCtl.rttMs,
      jitterMs: this.delayCtl.jitterMs,
      inputDelay: this.scheduler.delay,
      droppedFrames: tr.dropped + this.#malformed + this.#outOfWindow,
      stalls: this.#stallFrames,
      desyncFrame: sy.desyncFrame,
      rollback: rb,
      sync: sy,
      transport: tr,
    };
  }

  /** Liczniki ruchu PING/PONG — do overlaya sieci. */
  pingCounters(): { sent: number; answered: number } {
    return { sent: this.#pings, answered: this.#pongs };
  }
}

// ---------------------------------------------------------------------------
// Handshake
//
// Odmowa startu przy rozjeździe wersji jest FUNKCJĄ, nie awarią
// (docs/02-DETERMINIZM.md §7). Alternatywą jest desync w połowie rundy
// i gracz, który nie wie, dlaczego przegrał.
// ---------------------------------------------------------------------------

export function buildHello(roomCode: string, contentHash: number): Uint8Array {
  return encodeHello({
    wire_version: WIRE_VERSION,
    layout_version: LAYOUT_VERSION,
    sim_version: SIM_VERSION,
    content_hash: contentHash >>> 0,
    room_code: encodeText(roomCode),
  });
}

/**
 * Umowna wartość „content jeszcze nie skompilowany" (build deweloperski).
 *
 * Mieszka TUTAJ, a nie w `proto`, bo `proto` takiej stałej nie ma — zgłoszone
 * do kontraktu (docs/status/T3-netcode.md). Dopóki jej tam nie ma, ta stała jest
 * konwencją WYŁĄCZNIE po stronie netcode'u i nie wolno na niej opierać niczego
 * po stronie Elixira.
 */
export const CONTENT_HASH_UNSET = 0;

export const HelloCheck = {
  Ok: 0,
  WireMismatch: 1,
  LayoutMismatch: 2,
  SimMismatch: 3,
  ContentMismatch: 4,
} as const;
export type HelloCheck = (typeof HelloCheck)[keyof typeof HelloCheck];

/**
 * Weryfikacja HELLO peera. Każda wersja osobno, bo komunikat „zaktualizuj grę"
 * i „masz inny content pack" to dla gracza dwie różne instrukcje.
 *
 * `contentHash === CONTENT_HASH_UNSET` po którejkolwiek stronie oznacza build
 * bez skompilowanego contentu (dev) — wtedy hash pomijamy, ale wersje nie.
 */
export function checkHello(f: HelloFrame, contentHash: number): HelloCheck {
  if (f.wire_version !== WIRE_VERSION) return HelloCheck.WireMismatch;
  if (f.layout_version !== LAYOUT_VERSION) return HelloCheck.LayoutMismatch;
  if (f.sim_version !== SIM_VERSION) return HelloCheck.SimMismatch;
  const unset = CONTENT_HASH_UNSET >>> 0;
  if ((contentHash >>> 0) === unset || f.content_hash === unset) return HelloCheck.Ok;
  if (f.content_hash !== (contentHash >>> 0)) return HelloCheck.ContentMismatch;
  return HelloCheck.Ok;
}

/** Powód MATCH_END odpowiadający odmowie handshake'u. */
export function helloCheckToReason(c: HelloCheck): number {
  return c === HelloCheck.Ok ? MatchEndReason.Normal : MatchEndReason.VersionMismatch;
}

export { MsgType };
