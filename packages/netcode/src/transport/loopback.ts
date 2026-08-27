// Loopback — dwie instancje w jednym procesie, ze sterowaną latencją, jitterem
// i utratą pakietów. To jest środowisko, w którym powstaje i testuje się
// rollback (docs/00-PLAN.md §1). Jeśli rollback nie działa tutaj, nie zadziała
// nigdzie; jeśli działa tutaj, na relayu zmienia się tylko liczba w RTT.
//
// Dwie decyzje projektowe:
//
//  1. ZEGAR JEST WIRTUALNY. Żadnego `setTimeout`, żadnego `Date.now()`. Test
//     przesuwa czas jawnie (`advance(dt)`), więc przebieg jest powtarzalny co do
//     ramki. Testy netcode'u oparte na prawdziwym zegarze są niedeterministyczne
//     i po tygodniu zaczyna się je wyłączać.
//  2. JITTER MOŻE PRZESTAWIĆ KOLEJNOŚĆ. Kolejka jest sortowana po czasie
//     doręczenia, nie po czasie nadania — bo tak działa sieć. Kod, który zakłada
//     kolejność, wywali się tutaj, a nie u gracza.

import type { MessageHandler, Transport, TransportStats } from '../transport.ts';
import { emptyTransportStats } from '../transport.ts';

export type LoopbackOptions = {
  /** Opóźnienie jednostronne w ms (czyli połowa pingu). */
  latencyMs?: number;
  /** Rozrzut ± w ms, rozkład jednostajny. */
  jitterMs?: number;
  /** Prawdopodobieństwo utraty ramki, 0..1. */
  lossRate?: number;
  /** Prawdopodobieństwo zdublowania ramki, 0..1. */
  duplicateRate?: number;
  /** Ziarno RNG łącza — ten sam seed daje ten sam przebieg strat. */
  seed?: number;
};

type Packet = {
  at: number;
  seq: number;
  /** 0 → doręcz do endpointu b, 1 → do a. */
  to: number;
  data: Uint8Array;
};

/** RNG łącza. Osobny od RNG symulacji i NIGDY z nim nie mieszany. */
function xorshift32(s: number): number {
  let x = s | 0;
  x ^= x << 13;
  x |= 0;
  x ^= x >>> 17;
  x ^= x << 5;
  x |= 0;
  return x | 0;
}

class LoopbackEndpoint implements Transport {
  #link: LoopbackLink;
  #index: number;
  #handler: MessageHandler | null = null;
  #closed = false;
  #stats: TransportStats = emptyTransportStats();

  constructor(link: LoopbackLink, index: number) {
    this.#link = link;
    this.#index = index;
  }

  send(data: Uint8Array): void {
    if (this.#closed) {
      this.#stats.dropped++;
      return;
    }
    this.#stats.sent++;
    this.#stats.bytesSent += data.byteLength;
    // kopia — nadawca może reużyć swój bufor zaraz po send()
    const copy = data.slice();
    if (!this.#link._enqueue(1 - this.#index, copy)) this.#stats.dropped++;
  }

  onMessage(handler: MessageHandler): void {
    this.#handler = handler;
  }

  close(): void {
    this.#closed = true;
  }

  stats(): TransportStats {
    return { ...this.#stats };
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Wołane przez łącze przy doręczeniu. */
  _deliver(data: Uint8Array): void {
    if (this.#closed) {
      this.#stats.dropped++;
      return;
    }
    this.#stats.received++;
    this.#stats.bytesReceived += data.byteLength;
    this.#handler?.(data);
  }
}

export class LoopbackLink {
  readonly a: Transport;
  readonly b: Transport;

  #ea: LoopbackEndpoint;
  #eb: LoopbackEndpoint;
  #queue: Packet[] = [];
  #now = 0;
  #seq = 0;
  #rng: number;

  latencyMs: number;
  jitterMs: number;
  lossRate: number;
  duplicateRate: number;

  /** Ramki utracone celowo — diagnostyka testów. */
  lost = 0;
  /** Ramki doręczone poza kolejnością nadania. */
  reordered = 0;

  constructor(opts: LoopbackOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 0;
    this.jitterMs = opts.jitterMs ?? 0;
    this.lossRate = opts.lossRate ?? 0;
    this.duplicateRate = opts.duplicateRate ?? 0;
    this.#rng = (opts.seed ?? 0x5eed1234) | 0 || 0x5eed1234;
    this.#ea = new LoopbackEndpoint(this, 0);
    this.#eb = new LoopbackEndpoint(this, 1);
    this.a = this.#ea;
    this.b = this.#eb;
  }

  configure(opts: LoopbackOptions): void {
    if (opts.latencyMs !== undefined) this.latencyMs = opts.latencyMs;
    if (opts.jitterMs !== undefined) this.jitterMs = opts.jitterMs;
    if (opts.lossRate !== undefined) this.lossRate = opts.lossRate;
    if (opts.duplicateRate !== undefined) this.duplicateRate = opts.duplicateRate;
    if (opts.seed !== undefined) this.#rng = opts.seed | 0 || 0x5eed1234;
  }

  get now(): number {
    return this.#now;
  }

  get pending(): number {
    return this.#queue.length;
  }

  /** Losowa liczba 0..1 z RNG łącza. */
  #random(): number {
    this.#rng = xorshift32(this.#rng);
    return (this.#rng >>> 8) / 0x01000000;
  }

  /** @returns false, gdy ramka została utracona. */
  _enqueue(to: number, data: Uint8Array): boolean {
    if (this.lossRate > 0 && this.#random() < this.lossRate) {
      this.lost++;
      return false;
    }
    this.#push(to, data);
    if (this.duplicateRate > 0 && this.#random() < this.duplicateRate) {
      this.#push(to, data.slice());
    }
    return true;
  }

  #push(to: number, data: Uint8Array): void {
    let delay = this.latencyMs;
    if (this.jitterMs > 0) delay += (this.#random() * 2 - 1) * this.jitterMs;
    if (delay < 0) delay = 0;
    const at = this.#now + delay;
    const seq = this.#seq++;
    const pkt: Packet = { at, seq, to, data };
    // wstawienie z zachowaniem porządku (at, seq); kolejki są krótkie
    let i = this.#queue.length;
    while (i > 0) {
      const prev = this.#queue[i - 1]!;
      if (prev.at < at || (prev.at === at && prev.seq < seq)) break;
      i--;
    }
    if (i !== this.#queue.length) this.reordered++;
    this.#queue.splice(i, 0, pkt);
  }

  /** Przesuwa zegar o `dtMs` i doręcza wszystko, czego czas nadszedł. */
  advance(dtMs: number): void {
    this.#now += dtMs;
    this.#drain(this.#now);
  }

  /** Doręcza wszystko natychmiast, nie ruszając zegara (przebieg bazowy). */
  flush(): void {
    this.#drain(Number.POSITIVE_INFINITY);
  }

  #drain(until: number): void {
    while (this.#queue.length > 0) {
      const head = this.#queue[0]!;
      if (head.at > until) break;
      this.#queue.shift();
      const target = head.to === 0 ? this.#ea : this.#eb;
      target._deliver(head.data);
    }
  }
}
