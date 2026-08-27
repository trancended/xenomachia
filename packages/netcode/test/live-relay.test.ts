// KRYTERIUM M5 — PRAWDZIWY MECZ PRZEZ ŻYWY SERWER.
//
// Dwa niezależne klienty w Node, każdy z własnym gniazdem WebSocket, własnym
// `RelayLink`, własną `NetSession` i własnym stanem prawdziwej symulacji,
// grają ten sam mecz przez Elixira na :4003 i porównują checksumy.
//
// ==========================================================================
// DLACZEGO TEN TEST POMIJA SIĘ SAM ZAMIAST PADAĆ
// ==========================================================================
// Serwer jest osobnym procesem, w osobnym języku, pod kontrolą innego wątku.
// Test, który wywala cały zestaw, gdy Elixir akurat nie stoi, uczy uruchamiać
// zestaw z pominięciem — i wtedy przestaje pilnować czegokolwiek. Więc:
// nieosiągalny serwer to POMINIĘCIE Z POWODEM, a osiągalny serwer, który
// zachowuje się źle, to PORAŻKA. Powód pominięcia jest wypisany, żeby nie dało
// się go pomylić z sukcesem.
//
//   cd apps/vault && PORT=4003 mix phx.server
//
// ==========================================================================
// CZEGO TEN TEST NIE MIERZY
// ==========================================================================
// Na pętli lokalnej RTT to ułamek milisekundy, więc głębokość cofnięcia będzie
// bliska zeru — i to NIE JEST kryterium M4. M4 mierzy się na `LoopbackLink`
// z wirtualnym zegarem (`real-sim.test.ts`), bo tam 120 ms jest zadane, a nie
// wyproszone od systemu operacyjnego. Tutaj chodzi o coś innego: czy te same
// bajty, które w tamtym teście jeżdżą po pamięci, przechodzą przez prawdziwy
// serializator Phoenixa, prawdziwy kanał, prawdziwy limit tempa — i czy po
// drugiej stronie druta powstaje ten sam stan gry.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CHECKSUM_INTERVAL, MsgType, encodeInputFrame } from '@xeno/proto';
import type { MatchConfig } from '@xeno/proto';

import { NetSession, SessionPhase } from '../src/session.ts';
import { RelayLink, RelayState, requestMatchSlot, socketUrlFromHttp } from '../src/transport/relay.ts';
import type { MatchSlot } from '../src/transport/relay.ts';
import { decodeFrame, encodePing } from '../src/wire-codec.ts';
import { FRAME_MS, makeInputStream, median } from './helpers.ts';
import { loadRealSim } from './real-sim.ts';

const BASE = process.env['XENO_VAULT_URL'] ?? 'http://127.0.0.1:4003';
const STEPS = Number(process.env['XENO_LIVE_FRAMES'] ?? 600);

/** Konfiguracja meczu zamawiana przez REST — sprawdzamy potem, że wróciła w WELCOME. */
const WANT = { seed: 0x0badcafe, arena_id: 0, char0: 0, char1: 1, input_delay: 2 } as const;

// ---------------------------------------------------------------------------
// Czy serwer stoi
// ---------------------------------------------------------------------------

async function probeServer(): Promise<string | null> {
  try {
    const res = await fetch(`${BASE}/api/stats`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? null : `serwer na ${BASE} odpowiedział HTTP ${res.status}`;
  } catch (err) {
    return `serwer na ${BASE} nieosiągalny (${(err as Error).message}) — ` +
      'uruchom `cd apps/vault && PORT=4003 mix phx.server`';
  }
}

const unreachable = await probeServer();
if (unreachable !== null) console.log(`[live] POMINIĘTE: ${unreachable}`);
const gate = unreachable === null ? {} : { skip: unreachable };

const { sim } = await loadRealSim();

// ---------------------------------------------------------------------------
// Narzędzia
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Czeka, aż warunek będzie prawdziwy; rzuca z opisem zamiast wisieć. */
async function waitFor(what: string, cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`przekroczony czas oczekiwania: ${what}`);
    await sleep(10);
  }
}

type Client = {
  slot: MatchSlot;
  link: RelayLink;
  /** Ramki odebrane, ZANIM sesja przejęła handler transportu. */
  early: ReturnType<typeof decodeFrame>[];
  errors: string[];
};

function connectClient(slot: MatchSlot): Client {
  const early: ReturnType<typeof decodeFrame>[] = [];
  const errors: string[] = [];
  const link = new RelayLink({
    url: socketUrlFromHttp(BASE, slot.socketPath),
    topic: slot.topic,
    token: slot.token,
    // Mecz sam w sobie jest ruchem 60×/s, a test trwa kilkanaście sekund —
    // heartbeat niczego by tu nie sprawdził, a mógłby zamazać pomiar.
    heartbeatMs: 0,
    onError: (r) => errors.push(r),
  });
  link.onMessage((data) => early.push(decodeFrame(data)));
  link.connect();
  return { slot, link, early, errors };
}

/** Konfiguracja meczu z ramki WELCOME — to serwer jest jej źródłem, nie klient. */
function configFromWelcome(c: Client): { config: MatchConfig; inputDelay: number } {
  const welcome = c.early.find((m) => m !== null && m.kind === 'welcome');
  assert.ok(welcome !== undefined && welcome !== null, `gracz ${c.slot.playerIndex}: brak WELCOME`);
  assert.equal(welcome.kind, 'welcome');
  return {
    config: {
      seed: welcome.seed >>> 0,
      arenaId: welcome.arena_id,
      chars: [welcome.char0, welcome.char1],
    },
    inputDelay: welcome.input_delay,
  };
}

/** Tworzy mecz i dołącza drugi slot; oba klienty czekają na WELCOME. */
async function openMatch(): Promise<[Client, Client]> {
  const s0 = await requestMatchSlot({ baseUrl: BASE, config: { ...WANT } });
  const s1 = await requestMatchSlot({ baseUrl: BASE, code: s0.code });
  assert.equal(s0.playerIndex, 0);
  assert.equal(s1.playerIndex, 1);
  assert.notEqual(s0.token, s1.token, 'każdy slot ma własny token');

  const a = connectClient(s0);
  const b = connectClient(s1);
  await waitFor('dołączenie obu klientów', () => a.link.joined && b.link.joined);
  await waitFor(
    'WELCOME dla obu klientów',
    () => a.early.some((m) => m?.kind === 'welcome') && b.early.some((m) => m?.kind === 'welcome'),
  );
  return [a, b];
}

// ---------------------------------------------------------------------------
// 1. Uścisk dłoni i pojedyncza ramka tam i z powrotem
// ---------------------------------------------------------------------------

test('ŻYWY SERWER: phx_join, WELCOME i ramka INPUT 22 B przez prawdziwy kanał', gate, async () => {
  const [a, b] = await openMatch();
  try {
    assert.equal(a.link.state, RelayState.Joined);
    assert.equal(a.link.playerIndex, 0);
    assert.equal(b.link.playerIndex, 1);
    assert.deepEqual(a.errors, []);
    assert.deepEqual(b.errors, []);

    // WELCOME oddaje DOKŁADNIE to, co zamówił REST — inaczej dwaj gracze
    // startowaliby z różną konfiguracją i rozjechali się w pierwszej klatce.
    const wa = configFromWelcome(a);
    const wb = configFromWelcome(b);
    assert.equal(wa.config.seed, WANT.seed);
    assert.equal(wa.config.arenaId, WANT.arena_id);
    assert.deepEqual(wa.config.chars, [WANT.char0, WANT.char1]);
    assert.equal(wa.inputDelay, WANT.input_delay);
    assert.deepEqual(wb.config, wa.config, 'obaj gracze dostali tę samą konfigurację');

    // --- INPUT: A → serwer → B, bajt w bajt ---
    const inputs = new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const frame = encodeInputFrame(1234, inputs);
    assert.equal(frame.byteLength, 22, 'ramka INPUT przy count=8 ma 22 bajty');

    b.early.length = 0;
    a.link.send(frame);
    await waitFor('INPUT u gracza 1', () => b.early.some((m) => m?.kind === 'input'));
    const got = b.early.find((m) => m?.kind === 'input');
    assert.ok(got !== undefined && got !== null && got.kind === 'input');
    assert.equal(got.startFrame, 1234);
    assert.deepEqual([...got.inputs], [...inputs]);

    // --- i z powrotem: B → serwer → A ---
    a.early.length = 0;
    b.link.send(encodeInputFrame(4321, inputs));
    await waitFor('INPUT u gracza 0', () => a.early.some((m) => m?.kind === 'input'));
    const back = a.early.find((m) => m?.kind === 'input');
    assert.ok(back !== undefined && back !== null && back.kind === 'input');
    assert.equal(back.startFrame, 4321);

    // --- nadawca NIE dostaje echa własnej ramki ---
    assert.ok(
      !b.early.some((m) => m?.kind === 'input' && m.startFrame === 4321),
      'serwer odbił ramkę nadawcy — rollback dostałby własne wejście jako zdalne',
    );

    // --- PING: odpowiada SERWER, znacznikiem NIEZMIENIONYM ---
    a.early.length = 0;
    const stamp = 0x1234abcd;
    a.link.send(encodePing({ stamp }));
    await waitFor('PONG od serwera', () => a.early.some((m) => m?.kind === 'pong'));
    const pong = a.early.find((m) => m?.kind === 'pong');
    assert.ok(pong !== undefined && pong !== null && pong.kind === 'pong');
    assert.equal(pong.stamp, stamp, 'serwer podmienił znacznik — RTT byłby fikcją');
    assert.ok(
      !b.early.some((m) => m?.kind === 'ping'),
      'PING nie ma prawa iść do przeciwnika (docs/03-PROTOKOL.md §3)',
    );

    const st = a.link.stats();
    console.log(
      `[live · uścisk] kod=${a.slot.code} playerIndex=${a.link.playerIndex}/${b.link.playerIndex} ` +
        `wysłano=${st.sent} odebrano=${st.received} malformed=${st.malformed} ` +
        `porzucone=${st.dropped} bajtów=${st.bytesSent}↑/${st.bytesReceived}↓`,
    );
    assert.equal(st.malformed, 0);
    assert.equal(st.dropped, 0);
  } finally {
    a.link.close();
    b.link.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Kryterium M5 — pełny mecz dwóch klientów przez żywy serwer
// ---------------------------------------------------------------------------

test('M5 ŻYWY SERWER: dwa klienty grają ten sam mecz i zgadzają się co do checksumu', gate, async () => {
  const [a, b] = await openMatch();
  const { config, inputDelay } = configFromWelcome(a);

  const cpA: { frame: number; fnv1a: number }[] = [];
  const cpB: { frame: number; fnv1a: number }[] = [];
  const desyncs: string[] = [];

  // Osobne stany symulacji, osobne ringi, osobne bufory wejść. Wspólna jest
  // wyłącznie instancja `SimApi`, która wobec `SimState` jest bezstanowa.
  const sa = new NetSession({
    transport: a.link,
    sim,
    config,
    localPlayer: 0,
    inputDelay,
    onChecksum: (p) => cpA.push({ frame: p.frame, fnv1a: p.fnv1a >>> 0 }),
    onDesync: (r) => desyncs.push(`A@${r.frame}`),
  });
  const sb = new NetSession({
    transport: b.link,
    sim,
    config,
    localPlayer: 1,
    inputDelay,
    onChecksum: (p) => cpB.push({ frame: p.frame, fnv1a: p.fnv1a >>> 0 }),
    onDesync: (r) => desyncs.push(`B@${r.frame}`),
  });

  const inA = makeInputStream(0xf00d, STEPS);
  const inB = makeInputStream(0xbeef, STEPS);

  try {
    // Tempo prawdziwe, 60 Hz. Nie da się inaczej: serwer ma kubełek żetonów
    // 90 ramek/s/gracz i szybsza pętla zostałaby ZDŁAWIONA — czyli mierzylibyśmy
    // limit tempa, a nie netcode. `await` między klatkami jest tu funkcją,
    // a nie kosztem: to on wpuszcza callbacki gniazda pomiędzy kroki, dokładnie
    // tak, jak zrobi to pętla animacji w przeglądarce.
    const t0 = performance.now();
    let late = 0;
    for (let f = 0; f < STEPS; f++) {
      const due = t0 + f * FRAME_MS;
      const wait = due - performance.now();
      if (wait > 1) await sleep(wait);
      else if (wait < -FRAME_MS) late++;
      sa.step(inA[f] ?? 0);
      sb.step(inB[f] ?? 0);
    }
    const wallMs = performance.now() - t0;

    // Ostatnie ramki są jeszcze w drodze — bez tego ostatni punkt kontrolny
    // po jednej stronie nie ma pary po drugiej i test „gubiłby" checksum.
    await sleep(300);

    const stA = sa.stats();
    const stB = sb.stats();
    console.log(
      `[live · M5] kod=${a.slot.code} klatek=${STEPS} czas=${(wallMs / 1000).toFixed(2)}s ` +
        `(${(STEPS / (wallMs / 1000)).toFixed(1)} kl/s, spóźnionych ${late}) ` +
        `punkty kontrolne A=${cpA.length} B=${cpB.length}`,
    );
    console.log(
      `[live · M5 · A] cofnięcia=${stA.rollbacks} mediana=${stA.rollbackMedian} ` +
        `max=${stA.rollbackMax} resim=${stA.resimulatedFrames} stalls=${stA.stalls} ` +
        `rtt=${stA.rttMs.toFixed(2)}ms jitter=${stA.jitterMs.toFixed(2)}ms delay=${stA.inputDelay} ` +
        `porzucone=${stA.droppedFrames} transport=${stA.transport.sent}↑/${stA.transport.received}↓ ` +
        `bajtów=${stA.transport.bytesSent}↑/${stA.transport.bytesReceived}↓`,
    );
    console.log(
      `[live · M5 · B] cofnięcia=${stB.rollbacks} mediana=${stB.rollbackMedian} ` +
        `max=${stB.rollbackMax} resim=${stB.resimulatedFrames} stalls=${stB.stalls} ` +
        `rtt=${stB.rttMs.toFixed(2)}ms porzucone=${stB.droppedFrames}`,
    );

    // --- KRYTERIUM M5 ---
    assert.deepEqual(desyncs, [], 'rozjazd checksumów w meczu przez żywy serwer');
    assert.equal(stA.phase, SessionPhase.Running);
    assert.equal(stB.phase, SessionPhase.Running);
    assert.equal(stA.desyncFrame, -1);
    assert.equal(stB.desyncFrame, -1);

    const byFrame = new Map(cpB.map((p) => [p.frame, p.fnv1a]));
    const shared: number[] = [];
    for (const p of cpA) {
      const other = byFrame.get(p.frame);
      if (other === undefined) continue;
      assert.equal(p.fnv1a, other, `peerowie rozjechani na klatce ${p.frame}`);
      shared.push(p.frame);
    }
    const wantPoints = Math.floor((STEPS - 60) / CHECKSUM_INTERVAL);
    assert.ok(
      shared.length >= wantPoints,
      `za mało wspólnych punktów kontrolnych: ${shared.length} < ${wantPoints} ` +
        `(A=${cpA.length}, B=${cpB.length})`,
    );

    // Stan MUSI ewoluować — mecz, w którym nic się nie dzieje, zgadza się zawsze.
    const distinct = new Set(cpA.map((p) => p.fnv1a));
    assert.ok(distinct.size > cpA.length / 2, `stan stoi w miejscu: ${distinct.size} wartości`);

    // Ani jednej zaciętej klatki i ani jednej ramki porzuconej przez transport:
    // przy 64 ramkach/s mieścimy się w limicie 90/s z zapasem, więc dławienie
    // po stronie serwera znaczyłoby, że sesja wysyła więcej, niż powinna.
    assert.equal(stA.stalls, 0, 'zacięcie klatki na łączu lokalnym');
    assert.equal(stB.stalls, 0);
    assert.equal(a.link.stats().throttled, 0, 'serwer dławił gracza 0');
    assert.equal(b.link.stats().throttled, 0, 'serwer dławił gracza 1');
    assert.equal(a.link.stats().malformed, 0);

    // Rzeczywisty ruch: 22 B na ramkę INPUT, 60×/s. Sprawdzamy rząd wielkości,
    // bo to jest liczba z docs/03-PROTOKOL.md §3, na której stoi cały budżet pasma.
    const perFrameBytes = stA.transport.bytesSent / STEPS;
    console.log(
      `[live · M5] pasmo: ${perFrameBytes.toFixed(1)} B/klatkę → ` +
        `${((perFrameBytes * 60) / 1024).toFixed(2)} kB/s na gracza`,
    );
    assert.ok(perFrameBytes > 20 && perFrameBytes < 60, `dziwne pasmo: ${perFrameBytes} B/klatkę`);

    // --- koniec meczu przez drut: MATCH_END → serwer zapisuje replay ---
    sa.end();
    await waitFor('koniec meczu u gracza 1', () => sb.phase === SessionPhase.Ended, 3000);

    const info = (await (await fetch(`${BASE}/api/match/${a.slot.code}`)).json()) as {
      status: string;
      frames: number;
      replay_id: string | null;
      seed: number;
    };
    console.log(
      `[live · M5] serwer: status=${info.status} klatek=${info.frames} ` +
        `replay=${info.replay_id ?? '(brak)'} seed=${info.seed}`,
    );
    assert.equal(info.seed, WANT.seed);
    assert.equal(info.status, 'ended');
    assert.ok(info.replay_id !== null, 'serwer nie zapisał replaya z meczu');
    // Serwer liczy klatki z KOPERT ramek INPUT, które sam przepuścił — jeśli
    // ta liczba jest daleko od naszej, po drodze ginęły wejścia.
    assert.ok(
      info.frames >= STEPS - 30,
      `serwer widział ${info.frames} klatek, my zagraliśmy ${STEPS}`,
    );

    const medianRtt = median([stA.rttMs, stB.rttMs]);
    assert.ok(medianRtt >= 0 && medianRtt < 200, `RTT do serwera poza skalą: ${medianRtt} ms`);
    // Na pętli lokalnej cofnięcia są płytkie z definicji — asercja jest po to,
    // żeby wyłapać sytuację odwrotną: gdyby tu było głęboko, coś zatyka kanał.
    assert.ok(stA.rollbackMax <= 3, `nieoczekiwanie głębokie cofnięcie: ${stA.rollbackMax}`);
  } finally {
    sa.close();
    sb.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Odmowa dołączenia — na żywym serwerze, nie na atrapie
// ---------------------------------------------------------------------------

test('ŻYWY SERWER: zły token to odmowa dołączenia z powodem, nie zerwane gniazdo', gate, async () => {
  const s0 = await requestMatchSlot({ baseUrl: BASE, config: { ...WANT } });
  const errors: string[] = [];
  const link = new RelayLink({
    url: socketUrlFromHttp(BASE, s0.socketPath),
    topic: s0.topic,
    token: 'to-nie-jest-token',
    heartbeatMs: 0,
    onError: (r) => errors.push(r),
  });
  link.connect();
  try {
    await waitFor('odmowa dołączenia', () => link.state === RelayState.Rejected, 5000);
    console.log(`[live · odmowa] powód od serwera: ${errors.join(' | ')}`);
    assert.equal(link.state, RelayState.Rejected);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]!.length > 0, 'serwer nie podał powodu odmowy');
    // Ramki po odmowie mają przepadać, a nie lecieć w gniazdo.
    link.send(encodeInputFrame(0, new Uint16Array([1])));
    assert.equal(link.stats().dropped, 1);
  } finally {
    link.close();
  }
});

test('ŻYWY SERWER: rozjazd wersji jest odmową połączenia, nie desyncem w połowie rundy', gate, async () => {
  // Ten sam mecz, ale klient udaje inną `sim_version`. Serwer ma powiedzieć
  // „nie" PRZED wpuszczeniem do meczu — to jest funkcja, nie awaria
  // (docs/02-DETERMINIZM.md §7).
  const s0 = await requestMatchSlot({
    baseUrl: BASE,
    config: { ...WANT, sim_version: 1 },
  });
  const res = await fetch(`${BASE}/api/match/${s0.code}`);
  const info = (await res.json()) as { sim_version: number };
  assert.equal(info.sim_version, 1, 'serwer zapamiętał wersję symulacji z REST');

  // Surowy `phx_join` z podmienioną wersją — `RelayLink` zawsze wysyła własne
  // stałe z `proto`, więc tej ścieżki nie da się przez niego wywołać. I dobrze:
  // to znaczy, że klient nie potrafi skłamać o swojej wersji przez przypadek.
  const ws = new WebSocket(`${socketUrlFromHttp(BASE, s0.socketPath)}/websocket?vsn=2.0.0`);
  const replies: unknown[] = [];
  ws.onmessage = (ev): void => {
    if (typeof ev.data === 'string') replies.push(JSON.parse(ev.data));
  };
  await new Promise<void>((r) => {
    ws.onopen = (): void => r();
  });
  ws.send(
    JSON.stringify([
      '1',
      '1',
      s0.topic,
      'phx_join',
      { token: s0.token, wire_version: 1, layout_version: 1, sim_version: 999, content_hash: 0 },
    ]),
  );
  await waitFor('odpowiedź na phx_join', () => replies.length > 0, 5000);

  const reply = replies[0] as [string, string, string, string, { status: string; response: { reason?: string } }];
  console.log(`[live · wersje] ${reply[4].status}: ${reply[4].response.reason ?? '(bez powodu)'}`);
  assert.equal(reply[4].status, 'error');
  assert.match(reply[4].response.reason ?? '', /version_mismatch/);
  assert.match(reply[4].response.reason ?? '', /sim_version/);
  ws.close();
});

// Ramka INPUT ma być tym, czym mówi kontrakt — także wtedy, gdy serwer nie stoi.
test('kontrakt: ramka INPUT przy count=8 ma 22 bajty (1 typ + 4 + 1 + 16)', () => {
  const f = encodeInputFrame(100, new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.equal(f.byteLength, 22);
  assert.equal(f[0], MsgType.Input);
});
