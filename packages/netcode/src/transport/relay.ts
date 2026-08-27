// Transport przez relay Elixira — kanał Phoenixa `match:<kod>`.
// docs/03-PROTOKOL.md §4, serwer w `apps/vault` (port 4003).
//
// ==========================================================================
// DLACZEGO SUROWY WebSocket, A NIE PAKIET npm `phoenix`
// ==========================================================================
// Klient `phoenix` z npm dokłada zależność, którą trzeba trzymać w wersji
// zgodnej z serwerem, wnosi własną pętlę reconnectu i własne kolejkowanie —
// czyli dokładnie to, czego transport netcode'u mieć NIE MOŻE (patrz nagłówek
// `transport.ts`: ma gubić, a nie kolejkować). Potrzebujemy z niego trzech
// rzeczy: `phx_join`, ramek binarnych i heartbeatu. To jest ~150 linii, które
// tu widać, zamiast zależności, której zachowania nie widać.
//
// ==========================================================================
// SERIALIZACJA — ŹRÓDŁEM PRAWDY JEST PLIK SERWERA
// ==========================================================================
// Poniższe układy bajtów są przepisane z
// `apps/vault/deps/phoenix/lib/phoenix/socket/serializers/v2_json_serializer.ex`.
// Uwaga na ASYMETRIĘ, na której łatwo się przejechać: ramka wysyłana przez
// klienta ma pole `ref`, a ramka `push` z serwera **go nie ma**. Nagłówki mają
// więc różną długość w każdą stronę:
//
//   klient → serwer (kind 0):  0 | joinRefLen | refLen | topicLen | eventLen | …
//   serwer → klient (kind 0):  0 | joinRefLen | topicLen | eventLen | …
//   serwer → klient (kind 1):  1 | joinRefLen | refLen | topicLen | statusLen | …
//   serwer → klient (kind 2):  2 | topicLen | eventLen | …
//
// Ramki tekstowe (JSON) w obie strony to tablica `[join_ref, ref, topic, event,
// payload]`. Uścisk dłoni idzie tekstem, bo `phx_join` niesie mapę parametrów;
// gorąca ścieżka idzie binarnie, bo to 22 bajty 60 razy na sekundę.
//
// Wersja serializatora jest negocjowana parametrem `?vsn=2.0.0`. Bez niego
// Phoenix bierze `1.0.0` (patrz `phoenix/lib/phoenix/socket.ex`: `params["vsn"]
// || "1.0.0"`), a serializator V1 **nie umie ramek binarnych** — objaw jest
// mylący, bo połączenie i `phx_join` działają, a padają dopiero dane meczu.

import { LAYOUT_VERSION, SIM_VERSION, WIRE_VERSION } from '@xeno/proto';

import type { MessageHandler, Transport, TransportStats } from '../transport.ts';
import { emptyTransportStats } from '../transport.ts';

/** Wersja protokołu transportowego Phoenixa. Niżej niż 2.0.0 = brak binarek. */
export const PHX_VSN = '2.0.0';

/** Jedyne zdarzenie kanału meczu. `MatchChannel` ma `@event "f"`. */
export const MATCH_EVENT = 'f';

const KIND_PUSH = 0;
const KIND_REPLY = 1;
const KIND_BROADCAST = 2;

/** WebSocket.readyState — nie importujemy DOM-owego enuma, żeby działać i w Node. */
const WS_OPEN = 1;

const TEXT_ENC = new TextEncoder();
const TEXT_DEC = new TextDecoder();

// ---------------------------------------------------------------------------
// Minimalny kształt gniazda. Wstrzykiwalny, żeby dało się testować bez sieci.
// ---------------------------------------------------------------------------

export type SocketMessage = { readonly data: unknown };
export type SocketCloseInfo = { readonly code?: number; readonly reason?: string };

export type SocketLike = {
  binaryType: string;
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((ev: SocketMessage) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: SocketCloseInfo) => void) | null;
};

export type SocketFactory = (url: string) => SocketLike;

/**
 * Zegar heartbeatu, wstrzykiwalny. Nie po to, żeby było „elastycznie", tylko
 * dlatego, że inaczej test wykrycia martwego gniazda musiałby czekać na
 * prawdziwy `setInterval` — a test transportu oparty na prawdziwym zegarze to
 * ten sam gatunek błędu, co test netcode'u oparty na `Date.now()`.
 */
export type TimerApi = {
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export const systemTimers: TimerApi = {
  setInterval(cb, ms) {
    const h = setInterval(cb, ms);
    // Heartbeat nie ma prawa trzymać procesu Node przy życiu (testy, narzędzia).
    const maybe: { unref?: () => void } = h as unknown as { unref?: () => void };
    maybe.unref?.();
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

/**
 * Domyślna fabryka. Jedyne miejsce z rzutowaniem w tym pliku — granica FFI
 * (docs/06-KONWENCJE.md §2). `WebSocket` z DOM i z Node różnią się typami
 * zdarzeń, ale nie tym, co z nich czytamy: `data`, `code`, `reason`.
 */
export const defaultSocketFactory: SocketFactory = (url) => {
  const ctor = (globalThis as { WebSocket?: new (u: string) => unknown }).WebSocket;
  if (ctor === undefined) {
    throw new Error('brak globalnego WebSocket — podaj socketFactory (Node < 22 albo test)');
  }
  return new ctor(url) as SocketLike;
};

// ---------------------------------------------------------------------------
// Serializacja V2
// ---------------------------------------------------------------------------

/** Ramka binarna klient → serwer. Kolejność pól wg `decode_binary/1` serwera. */
export function encodeBinaryPush(
  joinRef: string,
  ref: string,
  topic: string,
  event: string,
  payload: Uint8Array,
): Uint8Array {
  const j = TEXT_ENC.encode(joinRef);
  const r = TEXT_ENC.encode(ref);
  const t = TEXT_ENC.encode(topic);
  const e = TEXT_ENC.encode(event);
  if (j.length > 255 || r.length > 255 || t.length > 255 || e.length > 255) {
    throw new Error('pole nagłówka Phoenixa dłuższe niż 255 bajtów');
  }
  const out = new Uint8Array(5 + j.length + r.length + t.length + e.length + payload.length);
  out[0] = KIND_PUSH;
  out[1] = j.length;
  out[2] = r.length;
  out[3] = t.length;
  out[4] = e.length;
  let o = 5;
  out.set(j, o);
  o += j.length;
  out.set(r, o);
  o += r.length;
  out.set(t, o);
  o += t.length;
  out.set(e, o);
  o += e.length;
  out.set(payload, o);
  return out;
}

export type PhxBinary = {
  kind: number;
  topic: string;
  /** Dla `reply` to jest STATUS ("ok"/"error"), nie nazwa zdarzenia — tak jak u serwera. */
  event: string;
  payload: Uint8Array;
};

/** Ramka binarna serwer → klient. `null` przy obciętym albo nieznanym nagłówku. */
export function decodeBinary(buf: Uint8Array): PhxBinary | null {
  if (buf.length < 1) return null;
  const kind = buf[0]!;
  const str = (o: number, n: number): string => TEXT_DEC.decode(buf.subarray(o, o + n));

  if (kind === KIND_PUSH) {
    if (buf.length < 4) return null;
    const jl = buf[1]!;
    const tl = buf[2]!;
    const el = buf[3]!;
    const head = 4 + jl + tl + el;
    if (buf.length < head) return null;
    return {
      kind,
      topic: str(4 + jl, tl),
      event: str(4 + jl + tl, el),
      payload: buf.subarray(head),
    };
  }
  if (kind === KIND_REPLY) {
    if (buf.length < 5) return null;
    const jl = buf[1]!;
    const rl = buf[2]!;
    const tl = buf[3]!;
    const sl = buf[4]!;
    const head = 5 + jl + rl + tl + sl;
    if (buf.length < head) return null;
    return {
      kind,
      topic: str(5 + jl + rl, tl),
      event: str(5 + jl + rl + tl, sl),
      payload: buf.subarray(head),
    };
  }
  if (kind === KIND_BROADCAST) {
    if (buf.length < 3) return null;
    const tl = buf[1]!;
    const el = buf[2]!;
    const head = 3 + tl + el;
    if (buf.length < head) return null;
    return { kind, topic: str(3, tl), event: str(3 + tl, el), payload: buf.subarray(head) };
  }
  return null;
}

export type PhxText = {
  joinRef: string | null;
  ref: string | null;
  topic: string;
  event: string;
  payload: unknown;
};

/** Ramka tekstowa (JSON) w obie strony: `[join_ref, ref, topic, event, payload]`. */
export function decodeText(raw: string): PhxText | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length < 5) return null;
  const [joinRef, ref, topic, event, payload] = parsed as unknown[];
  if (typeof topic !== 'string' || typeof event !== 'string') return null;
  return {
    joinRef: typeof joinRef === 'string' ? joinRef : null,
    ref: typeof ref === 'string' ? ref : null,
    topic,
    event,
    payload,
  };
}

function encodeTextPush(
  joinRef: string | null,
  ref: string,
  topic: string,
  event: string,
  payload: unknown,
): string {
  return JSON.stringify([joinRef, ref, topic, event, payload]);
}

// ---------------------------------------------------------------------------
// RelayLink
// ---------------------------------------------------------------------------

export const RelayState = {
  Idle: 0,
  Connecting: 1,
  /** Gniazdo otwarte, `phx_join` wysłany, czekamy na odpowiedź. */
  Joining: 2,
  Joined: 3,
  Closed: 4,
  /** Odmowa dołączenia (zły token, rozjazd wersji) — ponowna próba nic nie da. */
  Rejected: 5,
} as const;
export type RelayState = (typeof RelayState)[keyof typeof RelayState];

export type RelayOptions = {
  /** Adres gniazda BEZ `/websocket`, np. `ws://127.0.0.1:4003/socket`. */
  url: string;
  /** Temat kanału: `match:<kod>`. */
  topic: string;
  /** Token z `POST /api/match`. Bez niego kanał odmawia dołączenia. */
  token: string;
  /** Hash skompilowanego contentu; 0 = build deweloperski (serwer to dopuszcza). */
  contentHash?: number;
  /** Heartbeat kanału `phoenix`. 0 wyłącza. Domyślnie 30 s — serwer tnie po 60 s. */
  heartbeatMs?: number;
  socketFactory?: SocketFactory;
  /** Zegar heartbeatu. Domyślnie `systemTimers`; testy wstrzykują własny. */
  timers?: TimerApi;
  /** Dołączyliśmy; `playerIndex` z odpowiedzi na `phx_join`. */
  onJoin?: (playerIndex: number) => void;
  /** Odmowa dołączenia albo błąd kanału — `reason` prosto od serwera. */
  onError?: (reason: string) => void;
  onClose?: (info: SocketCloseInfo) => void;
  /** Serwer dławi nasze tempo (kubełek żetonów, 90 ramek/s/gracz). */
  onThrottled?: (info: { dropped: number; limit: number }) => void;
};

export type RelayStats = TransportStats & {
  state: RelayState;
  /** Ramki odrzucone przez serwer z powodu limitu tempa (z jego licznika). */
  throttled: number;
  /** Ramki nie do rozszyfrowania (zły nagłówek Phoenixa, obcięty ładunek). */
  malformed: number;
  /** Wysłane heartbeaty. */
  heartbeats: number;
  /** Indeks gracza z `phx_join`; -1 przed dołączeniem. */
  playerIndex: number;
};

/**
 * Klient kanału `match:<kod>`.
 *
 * Świadomie NIE MA tu automatycznego reconnectu. Serwer trzyma mecz 30 s po
 * rozłączeniu (docs/03-PROTOKOL.md §4), ale decyzja „wracamy do meczu czy
 * pokazujemy ekran porażki" należy do warstwy aplikacji, nie do transportu —
 * a transport, który sam wstaje i sam dołącza, potrafi wrócić do meczu, który
 * z punktu widzenia gracza już się skończył. `connect()` można zawołać
 * ponownie po `close()`.
 */
export class RelayLink implements Transport {
  readonly topic: string;
  readonly heartbeatMs: number;

  #url: string;
  #token: string;
  #contentHash: number;
  #factory: SocketFactory;
  #socket: SocketLike | null = null;
  #handler: MessageHandler | null = null;
  #state: RelayState = RelayState.Idle;

  #ref = 0;
  #joinRef = '';
  #playerIndex = -1;
  #timers: TimerApi;
  #heartbeatTimer: unknown = null;
  /** Ref ostatniego heartbeatu bez odpowiedzi — pilnuje, żeby nie wisieć w próżni. */
  #pendingHeartbeat: string | null = null;

  #stats: RelayStats = {
    ...emptyTransportStats(),
    state: RelayState.Idle,
    throttled: 0,
    malformed: 0,
    heartbeats: 0,
    playerIndex: -1,
  };

  #onJoin: ((i: number) => void) | undefined;
  #onError: ((reason: string) => void) | undefined;
  #onClose: ((info: SocketCloseInfo) => void) | undefined;
  #onThrottled: ((info: { dropped: number; limit: number }) => void) | undefined;

  constructor(opts: RelayOptions) {
    this.#url = opts.url;
    this.topic = opts.topic;
    this.#token = opts.token;
    this.#contentHash = (opts.contentHash ?? 0) >>> 0;
    this.heartbeatMs = opts.heartbeatMs ?? 30_000;
    this.#factory = opts.socketFactory ?? defaultSocketFactory;
    this.#timers = opts.timers ?? systemTimers;
    this.#onJoin = opts.onJoin;
    this.#onError = opts.onError;
    this.#onClose = opts.onClose;
    this.#onThrottled = opts.onThrottled;
  }

  get state(): RelayState {
    return this.#state;
  }

  get joined(): boolean {
    return this.#state === RelayState.Joined;
  }

  get playerIndex(): number {
    return this.#playerIndex;
  }

  /** Pełny adres gniazda razem z negocjacją wersji serializatora. */
  get socketUrl(): string {
    const sep = this.#url.includes('?') ? '&' : '?';
    return `${this.#url}/websocket${sep}vsn=${PHX_VSN}`;
  }

  // -------------------------------------------------------------------------
  // Cykl życia
  // -------------------------------------------------------------------------

  connect(): void {
    if (this.#state === RelayState.Connecting || this.#state === RelayState.Joining) return;
    if (this.#state === RelayState.Joined) return;

    this.#state = RelayState.Connecting;
    const socket = this.#factory(this.socketUrl);
    // Bez tego przeglądarka daje `Blob`, którego nie da się przeczytać
    // synchronicznie — a ramka wejścia musi trafić do rollbacku w tej klatce,
    // w której przyszła, nie po `await blob.arrayBuffer()`.
    socket.binaryType = 'arraybuffer';
    socket.onopen = (): void => this.#join();
    socket.onmessage = (ev): void => this.#onSocketMessage(ev.data);
    socket.onerror = (): void => this.#fail('błąd gniazda');
    socket.onclose = (info): void => this.#onSocketClose(info ?? {});
    this.#socket = socket;
  }

  #nextRef(): string {
    this.#ref = (this.#ref + 1) | 0;
    return String(this.#ref);
  }

  #join(): void {
    this.#state = RelayState.Joining;
    this.#joinRef = this.#nextRef();
    // Wersje jadą w parametrach `phx_join`, a nie ramką HELLO — tak chce kanał
    // (`MatchChannel.join/3`), bo odmowa musi paść PRZED wpuszczeniem do meczu.
    // Ramka HELLO wysłana później i tak jest przez serwer pochłaniana.
    this.#sendText(
      encodeTextPush(this.#joinRef, this.#joinRef, this.topic, 'phx_join', {
        token: this.#token,
        wire_version: WIRE_VERSION,
        layout_version: LAYOUT_VERSION,
        sim_version: SIM_VERSION,
        content_hash: this.#contentHash,
      }),
    );
    this.#startHeartbeat();
  }

  #startHeartbeat(): void {
    if (this.heartbeatMs <= 0 || this.#heartbeatTimer !== null) return;
    this.#heartbeatTimer = this.#timers.setInterval(() => this.#beat(), this.heartbeatMs);
  }

  #beat(): void {
    if (this.#pendingHeartbeat !== null) {
      // Poprzedni heartbeat bez odpowiedzi = gniazdo jest martwe, tylko jeszcze
      // o tym nie wie. Zamykamy sami, zamiast wysyłać w próżnię przez minutę.
      this.#fail('brak odpowiedzi na heartbeat');
      this.close();
      return;
    }
    const ref = this.#nextRef();
    this.#pendingHeartbeat = ref;
    this.#stats.heartbeats++;
    this.#sendText(encodeTextPush(null, ref, 'phoenix', 'heartbeat', {}));
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer === null) return;
    this.#timers.clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#pendingHeartbeat = null;
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  /**
   * Ramka gry (INPUT/CHECKSUM/PING/...) → binarny push zdarzenia `f`.
   *
   * Przed dołączeniem ramka PRZEPADA i jest liczona jako porzucona. To jest
   * celowe: kolejka „na potem" doręczyłaby wejścia sprzed sekundy pod numerami
   * klatek, których peer dawno nie potrzebuje, a redundancja i tak wyśle
   * ostatnie INPUT_REDUNDANCY klatek jeszcze siedem razy.
   */
  send(data: Uint8Array): void {
    const socket = this.#socket;
    if (socket === null || this.#state !== RelayState.Joined || socket.readyState !== WS_OPEN) {
      this.#stats.dropped++;
      return;
    }
    // `ref` pusty: kanał odpowiada na `f` zawsze `{:noreply, socket}`, więc numer
    // do skorelowania odpowiedzi byłby trzema bajtami na klatkę bez odbiorcy.
    const frame = encodeBinaryPush(this.#joinRef, '', this.topic, MATCH_EVENT, data);
    this.#stats.sent++;
    this.#stats.bytesSent += data.byteLength;
    socket.send(toArrayBuffer(frame));
  }

  /** Ramka sterująca (uścisk dłoni, heartbeat) — tekstem, poza gorącą ścieżką. */
  #sendText(raw: string): void {
    const socket = this.#socket;
    if (socket === null || socket.readyState !== WS_OPEN) {
      this.#stats.dropped++;
      return;
    }
    this.#stats.sent++;
    this.#stats.bytesSent += raw.length;
    socket.send(raw);
  }

  /**
   * Odbiorca ramek. Ostatni zarejestrowany wygrywa.
   *
   * UWAGA: `data` przekazane do handlera to WIDOK na bufor odebranej ramki
   * Phoenixa (`subarray`, bez kopii — 22-bajtowa ramka INPUT 60 razy na sekundę
   * nie ma prawa alokować dwa razy). Jest ważny wyłącznie na czas wywołania.
   * Kod, który chce go zatrzymać, robi `slice()`. Dekodery z `wire-codec.ts`
   * i tak budują własne tablice, więc ścieżka meczu jest tu bezpieczna.
   */
  onMessage(handler: MessageHandler): void {
    this.#handler = handler;
  }

  close(): void {
    this.#stopHeartbeat();
    const socket = this.#socket;
    this.#socket = null;
    if (this.#state !== RelayState.Rejected) this.#state = RelayState.Closed;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(1000, 'koniec meczu');
    }
  }

  stats(): RelayStats {
    return { ...this.#stats, state: this.#state, playerIndex: this.#playerIndex };
  }

  // -------------------------------------------------------------------------
  // Odbiór
  // -------------------------------------------------------------------------

  #onSocketMessage(data: unknown): void {
    if (typeof data === 'string') {
      this.#handleText(data);
      return;
    }
    const bytes = asBytes(data);
    if (bytes === null) {
      // Najczęstsza przyczyna: `binaryType` nie ustawiony i przyszedł Blob.
      this.#stats.malformed++;
      return;
    }
    const msg = decodeBinary(bytes);
    if (msg === null) {
      this.#stats.malformed++;
      return;
    }
    if (msg.topic !== this.topic) return;
    // `reply` binarny nie niesie ramki gry (kanał odpowiada tekstem), a
    // `broadcast` serwer wysyła przez `push/3`, czyli jako `push`. Przyjmujemy
    // wszystkie trzy rodzaje: ładunek jest ten sam, a wybór rodzaju to szczegół
    // Phoenixa, na którym nie chcemy wisieć.
    if (msg.kind === KIND_PUSH && msg.event !== MATCH_EVENT) return;
    this.#stats.received++;
    this.#stats.bytesReceived += msg.payload.byteLength;
    this.#handler?.(msg.payload);
  }

  #handleText(raw: string): void {
    const msg = decodeText(raw);
    if (msg === null) {
      this.#stats.malformed++;
      return;
    }
    if (msg.event === 'phx_reply') {
      this.#handleReply(msg);
      return;
    }
    if (msg.topic !== this.topic) return;
    switch (msg.event) {
      case 'throttled': {
        const p = msg.payload;
        const dropped = readInt(p, 'dropped');
        const limit = readInt(p, 'limit');
        this.#stats.throttled = dropped;
        this.#onThrottled?.({ dropped, limit });
        return;
      }
      case 'phx_error':
      case 'phx_close': {
        // Kanał padł albo został zamknięty, ale GNIAZDO nadal jest otwarte —
        // `readyState` dalej mówi OPEN. Bez przestawienia stanu `send()`
        // pchałby ramki w kanał, którego nie ma, i liczył je jako wysłane.
        // Ramki mają przepadać JAWNIE, z licznikiem porzuceń.
        if (this.#state !== RelayState.Rejected) this.#state = RelayState.Closed;
        this.#fail(msg.event === 'phx_error' ? 'kanał padł' : 'kanał zamknięty przez serwer');
        return;
      }
      default:
        return;
    }
  }

  #handleReply(msg: PhxText): void {
    if (msg.ref !== null && msg.ref === this.#pendingHeartbeat) {
      this.#pendingHeartbeat = null;
      return;
    }
    if (msg.topic !== this.topic || msg.ref !== this.#joinRef) return;

    const payload = msg.payload;
    const status = readString(payload, 'status');
    const response = readObject(payload, 'response');
    if (status !== 'ok') {
      this.#state = RelayState.Rejected;
      // Serwer podaje powód wprost („version_mismatch (…)", „bad_token", „full") —
      // przepisujemy go bez tłumaczenia, bo to jest komunikat dla gracza.
      this.#fail(readString(response, 'reason') ?? 'odmowa dołączenia');
      return;
    }
    this.#state = RelayState.Joined;
    this.#playerIndex = readInt(response, 'player_index');
    this.#onJoin?.(this.#playerIndex);
  }

  #onSocketClose(info: SocketCloseInfo): void {
    this.#stopHeartbeat();
    this.#socket = null;
    if (this.#state !== RelayState.Rejected) this.#state = RelayState.Closed;
    this.#onClose?.(info);
  }

  #fail(reason: string): void {
    this.#onError?.(reason);
  }
}

// ---------------------------------------------------------------------------
// Drobiazgi
// ---------------------------------------------------------------------------

/** Kopia bez podkładki — `send()` na widoku z offsetem wysłałby cały bufor. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function asBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function readObject(v: unknown, key: string): unknown {
  if (typeof v !== 'object' || v === null) return undefined;
  return (v as Record<string, unknown>)[key];
}

function readString(v: unknown, key: string): string | null {
  const raw = readObject(v, key);
  return typeof raw === 'string' ? raw : null;
}

function readInt(v: unknown, key: string): number {
  const raw = readObject(v, key);
  return typeof raw === 'number' && Number.isFinite(raw) ? raw | 0 : -1;
}

// ---------------------------------------------------------------------------
// REST — token do kanału
//
// `POST /api/match` bez `code` TWORZY mecz, z `code` DOŁĄCZA do istniejącego.
// Token wychodzi wyłącznie stąd i wyłącznie raz (`MatchController`), więc kod
// pokoju sam w sobie nie wystarcza do przejęcia slotu.
// ---------------------------------------------------------------------------

export type MatchSlot = {
  code: string;
  token: string;
  playerIndex: number;
  /** Ścieżka gniazda podana przez serwer, np. `/socket`. */
  socketPath: string;
  topic: string;
};

export type MatchRequest = {
  /** Baza REST, np. `http://127.0.0.1:4003`. */
  baseUrl: string;
  /** Kod pokoju — brak oznacza „utwórz nowy mecz". */
  code?: string;
  /** Parametry konfiguracji meczu (tylko przy tworzeniu). */
  config?: Record<string, number>;
  fetchImpl?: typeof fetch;
};

export async function requestMatchSlot(req: MatchRequest): Promise<MatchSlot> {
  const f = req.fetchImpl ?? fetch;
  const body: Record<string, unknown> =
    req.code === undefined ? { ...(req.config ?? {}) } : { code: req.code };

  const res = await f(`${req.baseUrl}/api/match`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`POST /api/match: ${res.status} ${readString(json, 'error') ?? ''}`.trim());
  }
  const code = readString(json, 'code');
  const token = readString(json, 'token');
  const topic = readString(json, 'topic');
  if (code === null || token === null) {
    throw new Error('odpowiedź /api/match bez kodu albo tokenu');
  }
  return {
    code,
    token,
    playerIndex: readInt(json, 'player_index'),
    socketPath: readString(json, 'socket') ?? '/socket',
    topic: topic ?? `match:${code}`,
  };
}

/** `http://host:4003` + `/socket` → `ws://host:4003/socket`. */
export function socketUrlFromHttp(baseUrl: string, socketPath = '/socket'): string {
  const ws = baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
  return `${ws}${socketPath}`;
}
