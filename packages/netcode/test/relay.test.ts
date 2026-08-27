// Transport relayowy BEZ SIECI — serializator V2 i maszyna stanów `RelayLink`.
//
// Podział jest celowy i wynika z tego, co każdy test potrafi udowodnić:
//
//   * ten plik  — układ bajtów Phoenixa i zachowanie klienta w sytuacjach,
//     których na żywym serwerze nie da się wywołać na żądanie: odmowa
//     dołączenia, martwe gniazdo, obcięta ramka, dławienie. Zero I/O, zero
//     prawdziwego zegara, więc chodzi zawsze i wszędzie;
//   * `live-relay.test.ts` — te same bajty przeciw PRAWDZIWEMU Elixirowi na
//     :4003. Pomija się sam, gdy serwera nie ma.
//
// Jedno bez drugiego nie wystarcza: test z atrapą gniazda udowadnia wyłącznie,
// że kod zgadza się SAM ZE SOBĄ (dokładnie ta klasa błędu, którą opisuje
// docs/03-PROTOKOL.md §1 — obie strony kompilują się i wysyłają śmieci),
// a test na żywym serwerze nie umie wymusić błędnych ścieżek.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LAYOUT_VERSION, SIM_VERSION, WIRE_VERSION, encodeInputFrame } from '@xeno/proto';

import {
  MATCH_EVENT,
  PHX_VSN,
  RelayLink,
  RelayState,
  decodeBinary,
  decodeText,
  encodeBinaryPush,
  socketUrlFromHttp,
} from '../src/transport/relay.ts';
import type { SocketLike, TimerApi } from '../src/transport/relay.ts';

const TEXT_ENC = new TextEncoder();

// ---------------------------------------------------------------------------
// Atrapy
// ---------------------------------------------------------------------------

/** Gniazdo bez sieci. Zapisuje wszystko, co wysłane; wstrzykuje odebrane. */
class FakeSocket implements SocketLike {
  binaryType = 'blob';
  readyState = 1;
  readonly url: string;
  readonly sentText: string[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  onopen: (() => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | ArrayBuffer): void {
    if (typeof data === 'string') this.sentText.push(data);
    else this.sentBinary.push(new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) };
  }

  // --- sterowanie z testu ---
  open(): void {
    this.onopen?.();
  }
  recvText(raw: string): void {
    this.onmessage?.({ data: raw });
  }
  recvBinary(bytes: Uint8Array): void {
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    this.onmessage?.({ data: copy });
  }

  /** Ostatni `phx_join` rozłożony na części. */
  lastText(): unknown[] {
    const raw = this.sentText.at(-1);
    assert.ok(raw !== undefined, 'nic nie wysłano tekstem');
    return JSON.parse(raw) as unknown[];
  }
}

/** Zegar bez zegara: test woła `fire()`, kiedy chce „upływu czasu". */
class FakeTimers implements TimerApi {
  #next = 1;
  readonly active = new Map<number, () => void>();
  lastMs = -1;

  setInterval(cb: () => void, ms: number): unknown {
    this.lastMs = ms;
    const id = this.#next++;
    this.active.set(id, cb);
    return id;
  }
  clearInterval(handle: unknown): void {
    this.active.delete(handle as number);
  }
  /** Jeden „tik" wszystkich aktywnych interwałów. */
  fire(): void {
    for (const cb of [...this.active.values()]) cb();
  }
}

type Harness = {
  link: RelayLink;
  socket: FakeSocket;
  timers: FakeTimers;
  events: string[];
  received: Uint8Array[];
  joinRef: string;
};

/** `RelayLink` podłączony do atrapy, doprowadzony do stanu `Joining`. */
function harness(opts: { heartbeatMs?: number } = {}): Harness {
  const timers = new FakeTimers();
  const events: string[] = [];
  const received: Uint8Array[] = [];
  let socket: FakeSocket | null = null;

  const link = new RelayLink({
    url: 'ws://127.0.0.1:4003/socket',
    topic: 'match:ABC123',
    token: 'tok-en',
    contentHash: 0x2dae10a0,
    heartbeatMs: opts.heartbeatMs ?? 30_000,
    timers,
    socketFactory: (url) => {
      socket = new FakeSocket(url);
      return socket;
    },
    onJoin: (i) => events.push(`join:${i}`),
    onError: (r) => events.push(`error:${r}`),
    onClose: (info) => events.push(`close:${info.code ?? '-'}`),
    onThrottled: (t) => events.push(`throttled:${t.dropped}/${t.limit}`),
  });
  link.onMessage((data) => received.push(data.slice()));
  link.connect();
  assert.ok(socket !== null, 'fabryka gniazda nie została wywołana');
  const s: FakeSocket = socket;
  s.open();

  const joinRef = String(s.lastText()[0]);
  return { link, socket: s, timers, events, received, joinRef };
}

/** Odpowiedź serwera na `phx_join`, tekstem — tak jak robi to Phoenix. */
function replyOk(h: Harness, playerIndex: number): void {
  h.socket.recvText(
    JSON.stringify([
      h.joinRef,
      h.joinRef,
      'match:ABC123',
      'phx_reply',
      { status: 'ok', response: { player_index: playerIndex } },
    ]),
  );
}

/** Ramka `push` SERWERA — bez pola `ref`. To jest ta asymetria, o którą chodzi. */
function serverPush(joinRef: string, topic: string, event: string, payload: Uint8Array): Uint8Array {
  const j = TEXT_ENC.encode(joinRef);
  const t = TEXT_ENC.encode(topic);
  const e = TEXT_ENC.encode(event);
  const out = new Uint8Array(4 + j.length + t.length + e.length + payload.length);
  out[0] = 0;
  out[1] = j.length;
  out[2] = t.length;
  out[3] = e.length;
  out.set(j, 4);
  out.set(t, 4 + j.length);
  out.set(e, 4 + j.length + t.length);
  out.set(payload, 4 + j.length + t.length + e.length);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Serializator V2
// ---------------------------------------------------------------------------

test('relay: adres gniazda negocjuje serializator 2.0.0 (bez tego nie ma ramek binarnych)', () => {
  const h = harness();
  assert.equal(h.socket.url, `ws://127.0.0.1:4003/socket/websocket?vsn=${PHX_VSN}`);
  assert.equal(h.link.socketUrl, h.socket.url);
  // Bez `vsn` Phoenix bierze serializator 1.0.0, który binarek NIE UMIE, a objaw
  // jest mylący: `phx_join` przechodzi, padają dopiero dane meczu.
  assert.ok(h.socket.url.includes('vsn=2.0.0'));
  assert.equal(socketUrlFromHttp('http://127.0.0.1:4003'), 'ws://127.0.0.1:4003/socket');
  assert.equal(socketUrlFromHttp('https://vault.example', '/sock'), 'wss://vault.example/sock');
});

test('relay: ramka klient → serwer ma pięciobajtowy nagłówek z `ref`', () => {
  const payload = encodeInputFrame(100, new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.equal(payload.byteLength, 22, 'ramka INPUT przy count=8 ma 22 bajty');

  const enc = encodeBinaryPush('7', '', 'match:ABC123', MATCH_EVENT, payload);
  assert.equal(enc[0], 0, 'kind = push');
  assert.equal(enc[1], 1, 'joinRefLen');
  assert.equal(enc[2], 0, 'refLen — pusty, kanał na `f` nie odpowiada');
  assert.equal(enc[3], 'match:ABC123'.length);
  assert.equal(enc[4], 1, 'eventLen — "f"');
  assert.equal(enc.byteLength, 5 + 1 + 0 + 12 + 1 + 22);
  assert.deepEqual(enc.subarray(enc.byteLength - 22), payload, 'ładunek przeszedł bit w bit');
});

test('relay: ramka serwer → klient NIE ma `ref` — nagłówek jest o bajt krótszy', () => {
  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const push = serverPush('7', 'match:ABC123', MATCH_EVENT, payload);

  const dec = decodeBinary(push);
  assert.ok(dec !== null);
  assert.equal(dec.kind, 0);
  assert.equal(dec.topic, 'match:ABC123');
  assert.equal(dec.event, MATCH_EVENT);
  assert.deepEqual([...dec.payload], [...payload]);

  // Kontrola negatywna: gdyby dekoder czytał nagłówek klienta (5 bajtów),
  // temat i zdarzenie wyszłyby przesunięte. Ten test ma paść przy takim błędzie.
  const wrong = encodeBinaryPush('7', '', 'match:ABC123', MATCH_EVENT, payload);
  const decWrong = decodeBinary(wrong);
  assert.ok(decWrong !== null);
  assert.notEqual(decWrong.topic, 'match:ABC123', 'układy klienta i serwera muszą się różnić');
});

test('relay: obcięta i nieznana ramka binarna dają null, nie wyjątek', () => {
  assert.equal(decodeBinary(new Uint8Array(0)), null);
  assert.equal(decodeBinary(new Uint8Array([0])), null);
  assert.equal(decodeBinary(new Uint8Array([0, 40, 3, 1])), null, 'nagłówek dłuższy niż bufor');
  assert.equal(decodeBinary(new Uint8Array([1, 1, 1])), null);
  assert.equal(decodeBinary(new Uint8Array([2, 90, 1])), null);
  assert.equal(decodeBinary(new Uint8Array([9, 0, 0, 0])), null, 'nieznany kind');
  assert.equal(decodeText('to nie jest json'), null);
  assert.equal(decodeText('[1,2,3]'), null, 'ramka tekstowa ma pięć pól');
  assert.equal(decodeText('[null,null,7,"ev",{}]'), null, 'temat musi być tekstem');
});

// ---------------------------------------------------------------------------
// 2. Uścisk dłoni
// ---------------------------------------------------------------------------

test('relay: phx_join niesie token i WSZYSTKIE trzy wersje kontraktu', () => {
  const h = harness();
  const [joinRef, ref, topic, event, params] = h.socket.lastText();
  assert.equal(joinRef, ref, 'przy dołączeniu joinRef i ref są tym samym numerem');
  assert.equal(topic, 'match:ABC123');
  assert.equal(event, 'phx_join');
  assert.deepEqual(params, {
    token: 'tok-en',
    wire_version: WIRE_VERSION,
    layout_version: LAYOUT_VERSION,
    sim_version: SIM_VERSION,
    content_hash: 0x2dae10a0,
  });
  assert.equal(h.link.state, RelayState.Joining);
  assert.equal(h.socket.binaryType, 'arraybuffer', 'bez tego przeglądarka daje Blob');
});

test('relay: udane dołączenie daje playerIndex i przepuszcza ramki meczu', () => {
  const h = harness();
  replyOk(h, 1);

  assert.equal(h.link.state, RelayState.Joined);
  assert.equal(h.link.joined, true);
  assert.equal(h.link.playerIndex, 1);
  assert.deepEqual(h.events, ['join:1']);

  const input = encodeInputFrame(7, new Uint16Array([9, 9]));
  h.link.send(input);
  const sent = h.socket.sentBinary.at(-1)!;
  assert.deepEqual([...sent.subarray(sent.byteLength - input.byteLength)], [...input]);

  h.socket.recvBinary(serverPush(h.joinRef, 'match:ABC123', MATCH_EVENT, input));
  assert.equal(h.received.length, 1);
  assert.deepEqual([...h.received[0]!], [...input]);

  const st = h.link.stats();
  assert.equal(st.received, 1);
  assert.equal(st.bytesReceived, input.byteLength);
  assert.equal(st.dropped, 0);
  assert.equal(st.malformed, 0);
});

test('relay: odmowa dołączenia to stan Rejected z powodem od serwera, nie wyjątek', () => {
  const h = harness();
  h.socket.recvText(
    JSON.stringify([
      h.joinRef,
      h.joinRef,
      'match:ABC123',
      'phx_reply',
      { status: 'error', response: { reason: 'version_mismatch (sim_version: serwer 1, klient 2)' } },
    ]),
  );

  assert.equal(h.link.state, RelayState.Rejected);
  assert.deepEqual(h.events, ['error:version_mismatch (sim_version: serwer 1, klient 2)']);

  // Ponowne `connect()` po odmowie nie ma prawa nic zdziałać: powód jest trwały,
  // a pętla ponowień na rozjeździe wersji to nieskończona pętla.
  h.link.send(encodeInputFrame(0, new Uint16Array([1])));
  assert.equal(h.link.stats().dropped, 1);
});

test('relay: ramka przed dołączeniem PRZEPADA i jest policzona (kolejka byłaby gorsza)', () => {
  const h = harness();
  h.link.send(encodeInputFrame(0, new Uint16Array([1, 2])));
  assert.equal(h.socket.sentBinary.length, 0, 'transport nie ma prawa kolejkować');
  assert.equal(h.link.stats().dropped, 1);

  replyOk(h, 0);
  h.link.send(encodeInputFrame(0, new Uint16Array([1, 2])));
  assert.equal(h.socket.sentBinary.length, 1);
  assert.equal(h.link.stats().dropped, 1, 'po dołączeniu nic już nie przepada');
});

// ---------------------------------------------------------------------------
// 3. Ścieżki błędne
// ---------------------------------------------------------------------------

test('relay: ramka z obcego tematu i obcego zdarzenia nie dociera do sesji', () => {
  const h = harness();
  replyOk(h, 0);

  const payload = encodeInputFrame(1, new Uint16Array([1]));
  h.socket.recvBinary(serverPush(h.joinRef, 'match:INNY1', MATCH_EVENT, payload));
  h.socket.recvBinary(serverPush(h.joinRef, 'match:ABC123', 'inne_zdarzenie', payload));
  assert.equal(h.received.length, 0);

  h.socket.recvBinary(serverPush(h.joinRef, 'match:ABC123', MATCH_EVENT, payload));
  assert.equal(h.received.length, 1);
});

test('relay: śmieci binarne są liczone jako malformed i nie przewracają meczu', () => {
  const h = harness();
  replyOk(h, 0);

  h.socket.recvBinary(new Uint8Array([9, 9, 9]));
  h.socket.recvText('}{ to nie jest json');
  // `Blob` zamiast ArrayBuffer — objaw nieustawionego `binaryType`.
  h.socket.onmessage?.({ data: { nieznany: 'kształt' } });

  assert.equal(h.link.stats().malformed, 3);
  assert.equal(h.received.length, 0);
  assert.equal(h.link.state, RelayState.Joined, 'popsuta ramka nie zamyka kanału');
});

test('relay: `throttled` z serwera trafia do wołającego z licznikiem', () => {
  const h = harness();
  replyOk(h, 0);
  h.socket.recvText(
    JSON.stringify([null, null, 'match:ABC123', 'throttled', { dropped: 12, limit: 90 }]),
  );
  assert.deepEqual(h.events, ['join:0', 'throttled:12/90']);
  assert.equal(h.link.stats().throttled, 12);
});

test('relay: phx_error zamyka kanał, żeby ramki przestały wyciekać w próżnię', () => {
  const h = harness();
  replyOk(h, 0);
  h.socket.recvText(JSON.stringify([null, null, 'match:ABC123', 'phx_error', {}]));

  // Gniazdo nadal raportuje OPEN — to jest cały problem. Gdyby stan został
  // `Joined`, `send()` liczyłby ramki jako wysłane w kanał, którego nie ma.
  assert.equal(h.socket.readyState, 1);
  assert.equal(h.link.state, RelayState.Closed);
  h.link.send(encodeInputFrame(0, new Uint16Array([1])));
  assert.equal(h.link.stats().dropped, 1);
  assert.ok(h.events.includes('error:kanał padł'));
});

test('relay: heartbeat bez odpowiedzi = gniazdo martwe, zamykamy sami', () => {
  const h = harness({ heartbeatMs: 30_000 });
  assert.equal(h.timers.lastMs, 30_000);
  replyOk(h, 0);

  h.timers.fire();
  const beat = JSON.parse(h.socket.sentText.at(-1)!) as unknown[];
  assert.deepEqual([beat[0], beat[2], beat[3]], [null, 'phoenix', 'heartbeat']);
  assert.equal(h.link.stats().heartbeats, 1);

  // Odpowiedź na heartbeat rozbraja licznik.
  h.socket.recvText(JSON.stringify([null, beat[1], 'phoenix', 'phx_reply', { status: 'ok' }]));
  h.timers.fire();
  assert.equal(h.link.stats().heartbeats, 2);
  assert.equal(h.link.state, RelayState.Joined);

  // Drugi z rzędu bez odpowiedzi — koniec. Serwer tnie po 60 s, ale my nie mamy
  // po co czekać na jego decyzję, skoro nic nie dociera.
  h.timers.fire();
  assert.equal(h.link.state, RelayState.Closed);
  assert.ok(h.events.includes('error:brak odpowiedzi na heartbeat'));
  assert.equal(h.timers.active.size, 0, 'zegar heartbeatu został posprzątany');
  assert.equal(h.socket.closedWith?.code, 1000);
});

test('relay: heartbeatMs = 0 nie zakłada zegara (mecz i tak ma ruch 60×/s)', () => {
  const h = harness({ heartbeatMs: 0 });
  replyOk(h, 0);
  assert.equal(h.timers.active.size, 0);
});

test('relay: close() sprząta zegar, odpina callbacki i zamyka gniazdo', () => {
  const h = harness();
  replyOk(h, 0);
  h.link.close();

  assert.equal(h.link.state, RelayState.Closed);
  assert.equal(h.timers.active.size, 0);
  assert.equal(h.socket.closedWith?.code, 1000);
  assert.equal(h.socket.onmessage, null, 'odpięte callbacki — spóźniona ramka nic nie zrobi');
});
