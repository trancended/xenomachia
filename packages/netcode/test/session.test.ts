// Testy obowiązkowe netcode'u — docs/00-PLAN.md §5 (M4).
//
// Każdy z nich odpowiada na inne pytanie:
//   * predykcja i korekta  — czy latencja zmienia WYNIK meczu (nie może),
//   * strata pakietów      — czy redundancja naprawdę zastępuje retransmisję,
//   * desync               — czy złapiemy rozjazd i czy zrzut nadaje się do debugu,
//   * głębokość cofnięcia  — czy przy 120 ms mieścimy się w budżecie GDD §11.3,
//   * zmiana opóźnienia    — czy przestawienie w locie gubi albo dubluje klatkę,
//   * adaptacja opóźnienia — czy `DelayController` w locie nie rozjeżdża peerów.
//
// Wszystkie jadą na ZEGARZE WIRTUALNYM z `LoopbackLink`. Ani jednego `Date.now()`,
// ani jednego `setTimeout` — test netcode'u oparty na prawdziwym zegarze zaczyna
// migać i po dwóch tygodniach ktoś go wyłącza.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECKSUM_INTERVAL,
  INPUT_DELAY_MAX,
  INPUT_REDUNDANCY,
  ROLLBACK_FRAMES,
  TICK_HZ,
} from '@xeno/proto';
import type { SimApi, SimState } from '@xeno/proto';

import { AdvanceResult, RollbackCore } from '../src/rollback.ts';
import { NetSession, SessionPhase } from '../src/session.ts';
import type { ChecksumPoint } from '../src/sync.ts';
import { InputScheduler } from '../src/delay.ts';
import type { DelayOptions } from '../src/delay.ts';
import { LoopbackLink } from '../src/transport/loopback.ts';
import { bytesToInputs } from '../src/wire-codec.ts';
import {
  T_COLLISIONS,
  T_FRAME,
  toyContent,
  toyMatchConfig,
  toySim,
} from '../src/dev/toy-sim.ts';
import { FRAME_MS, makeInputStream, scheduledStream } from './helpers.ts';

toySim.init(toyContent());

const SEED = 0x7ea51de;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type RunOptions = {
  steps: number;
  inA: Uint16Array;
  inB: Uint16Array;
  link: LoopbackLink;
  inputDelay: number;
  /** Nastawy `DelayController`. Domyślnie PRZYPIĘTE — patrz `pinned()` niżej. */
  delay?: DelayOptions;
  simA?: SimApi;
  simB?: SimApi;
};

/**
 * Nastawy, przy których `DelayController` NIE RUSZA opóźnienia wejścia.
 *
 * ==========================================================================
 * DLACZEGO TO TU JEST (przyczyna dwóch porażek z sesji 3)
 * ==========================================================================
 * Testy 1 i 2 porównują mecz z latencją z przebiegiem ODNIESIENIA zbudowanym
 * przez `scheduledStream(raw, delay)`, czyli z założeniem „próbka i ląduje na
 * klatce i + delay". Tymczasem `DelayController` reaguje na jitter i podnosi
 * opóźnienie W TRAKCIE przebiegu (2 → 3 przy jitterze > 8 ms), a każda taka
 * zmiana wstawia do strumienia jedną klatkę WYPEŁNIONĄ powtórzeniem. Od tego
 * miejsca „i + delay" przestaje być prawdą, mecz jest inny — i to jest
 * poprawne działanie, nie desync: obaj peerowie widzą ten sam strumień, bo
 * wejście lokalne każdego z nich jedzie po drucie z własnym numerem klatki.
 *
 * Rozstrzygnął to pomiar: checksumy A i B były identyczne we WSZYSTKICH
 * punktach kontrolnych (40/60/120 na przebieg), a rozjeżdżały się wyłącznie
 * z modelem odniesienia. Winny był model, nie netcode.
 *
 * Stąd podział: testy 1 i 2 przypinają opóźnienie, bo pytają o predykcję
 * i redundancję, a nie o heurystykę opóźnienia. Sama heurystyka ma własny
 * test (6), gdzie odniesieniem jest replay FAKTYCZNIE wyemitowanych strumieni.
 */
function pinned(delay: number): DelayOptions {
  return { base: delay, max: delay };
}

type Run = {
  a: NetSession;
  b: NetSession;
  cpA: ChecksumPoint[];
  cpB: ChecksumPoint[];
  desyncA: number;
  desyncB: number;
  reportA: ReturnType<NetSession['sync']['report']>;
};

function runSessions(opts: RunOptions): Run {
  const { link } = opts;
  const cpA: ChecksumPoint[] = [];
  const cpB: ChecksumPoint[] = [];
  const now = (): number => link.now;
  const config = toyMatchConfig(SEED);
  const delay = opts.delay ?? pinned(opts.inputDelay);

  const a = new NetSession({
    transport: link.a,
    sim: opts.simA ?? toySim,
    config,
    localPlayer: 0,
    inputDelay: opts.inputDelay,
    delay,
    now,
    onChecksum: (p) => cpA.push(p),
  });
  const b = new NetSession({
    transport: link.b,
    sim: opts.simB ?? toySim,
    config,
    localPlayer: 1,
    inputDelay: opts.inputDelay,
    delay,
    now,
    onChecksum: (p) => cpB.push(p),
  });

  for (let i = 0; i < opts.steps; i++) {
    // Najpierw doręczenia, potem klatka — tak jak w przeglądarce, gdzie callbacki
    // WebSocketu odpalają się MIĘDZY klatkami, a nie w środku pętli.
    link.advance(FRAME_MS);
    a.step(opts.inA[i] ?? 0);
    b.step(opts.inB[i] ?? 0);
  }
  link.flush();

  return {
    a,
    b,
    cpA,
    cpB,
    desyncA: a.sync.desyncFrame,
    desyncB: b.sync.desyncFrame,
    reportA: a.sync.report(SEED, a.core.log[0], a.core.log[1]),
  };
}

/**
 * Przebieg ODNIESIENIA: jeden rdzeń, oba strumienie wejść znane z góry, zero
 * predykcji i zero sieci. To jest „prawda" — mecz, który MIAŁ się wydarzyć.
 */
function baselineChecksums(
  sa: Uint16Array,
  sb: Uint16Array,
  frames: number,
  interval = CHECKSUM_INTERVAL,
): Map<number, number> {
  const core = new RollbackCore({ sim: toySim, config: toyMatchConfig(SEED), localPlayer: 0 });
  const out = new Map<number, number>();
  for (let f = 0; f < frames; f++) {
    if (f % interval === 0) out.set(f, core.checksum());
    core.addLocalInput(f, sa[f] ?? 0);
    core.addRemoteInputs(f, sb.subarray(f, f + 1));
    assert.equal(core.advance(), AdvanceResult.Ticked, `odniesienie: stall na klatce ${f}`);
  }
  if (frames % interval === 0) out.set(frames, core.checksum());
  return out;
}

/** Porównuje punkty kontrolne sesji z przebiegiem odniesienia. */
function assertMatchesBaseline(
  points: readonly ChecksumPoint[],
  base: Map<number, number>,
  label: string,
): number {
  let checked = 0;
  for (const p of points) {
    const want = base.get(p.frame);
    if (want === undefined) continue; // punkt poza zakresem odniesienia
    assert.equal(
      p.fnv1a >>> 0,
      want >>> 0,
      `${label}: rozjazd z przebiegiem odniesienia na klatce ${p.frame}`,
    );
    checked++;
  }
  assert.ok(checked >= 5, `${label}: za mało porównanych punktów (${checked})`);
  return checked;
}

/**
 * Kryterium ROZSTRZYGAJĄCE: czy obie sesje zgadzają się ze sobą klatka po klatce.
 *
 * Rozjazd z przebiegiem odniesienia przy zgodnych peerach oznacza błąd modelu
 * odniesienia; rozjazd MIĘDZY peerami oznacza błąd netcode'u. To są dwie różne
 * diagnozy i mylenie ich kosztowało tu już jedną sesję, więc sprawdzamy oba.
 */
function assertPeersAgree(
  pa: readonly ChecksumPoint[],
  pb: readonly ChecksumPoint[],
  label: string,
): number {
  const byFrame = new Map(pb.map((p) => [p.frame, p.fnv1a >>> 0]));
  let checked = 0;
  for (const p of pa) {
    const other = byFrame.get(p.frame);
    if (other === undefined) continue;
    assert.equal(p.fnv1a >>> 0, other, `${label}: peerowie rozjechani na klatce ${p.frame}`);
    checked++;
  }
  assert.ok(checked >= 5, `${label}: za mało wspólnych punktów kontrolnych (${checked})`);
  return checked;
}

// ---------------------------------------------------------------------------
// 1. Predykcja i korekta
// ---------------------------------------------------------------------------

test('predykcja i korekta: 6 klatek opóźnienia sieci + jitter == przebieg bez opóźnienia', () => {
  const STEPS = 1200;
  // Opóźnienie WEJŚCIA (INPUT_DELAY_BASE) — w obu przebiegach to samo i PRZYPIĘTE
  // (patrz `pinned()`): pytamy o predykcję, nie o heurystykę opóźnienia.
  const DELAY = 2;
  const inA = makeInputStream(0xa11, STEPS);
  const inB = makeInputStream(0xb22, STEPS);

  // 6 klatek jednostronnej latencji = 100 ms, RTT 200 ms, plus ±1.5 klatki jittera.
  const link = new LoopbackLink({
    latencyMs: 6 * FRAME_MS,
    jitterMs: 1.5 * FRAME_MS,
    seed: 0x1111,
  });
  const run = runSessions({ steps: STEPS, inA, inB, link, inputDelay: DELAY });

  const sa = scheduledStream(inA, DELAY, STEPS);
  const sb = scheduledStream(inB, DELAY, STEPS);

  const stA = run.a.stats();
  const stB = run.b.stats();
  assert.equal(stA.stalls, 0, 'strona A zacięła klatkę — mapowanie próbka→klatka się przesunęło');
  assert.equal(stB.stalls, 0, 'strona B zacięła klatkę');
  assert.equal(run.a.frame, STEPS);
  assert.equal(run.b.frame, STEPS);

  const base = baselineChecksums(sa, sb, STEPS);
  assertPeersAgree(run.cpA, run.cpB, 'predykcja');
  assertMatchesBaseline(run.cpA, base, 'A');
  assertMatchesBaseline(run.cpB, base, 'B');

  // Test bez cofnięć nie testowałby predykcji, tylko przepisywanie bajtów.
  assert.ok(stA.rollbacks > 100, `za mało cofnięć, test jest pusty: ${stA.rollbacks}`);
  assert.equal(stA.desyncFrame, -1);
  assert.equal(stB.desyncFrame, -1);
  assert.equal(stA.rollback.overflows, 0, 'cofnięcie głębsze niż ring');
});

// ---------------------------------------------------------------------------
// 2. Strata pakietów
// ---------------------------------------------------------------------------

test('5% straty pakietów przy INPUT_REDUNDANCY=8: bez zacięcia klatki i bez rozjazdu', () => {
  const STEPS = 1800;
  const DELAY = 2;
  const inA = makeInputStream(0xc33, STEPS);
  const inB = makeInputStream(0xd44, STEPS);

  const link = new LoopbackLink({
    latencyMs: 3 * FRAME_MS,
    jitterMs: FRAME_MS,
    lossRate: 0.05,
    seed: 0x2222,
  });
  const run = runSessions({ steps: STEPS, inA, inB, link, inputDelay: DELAY });

  assert.ok(link.lost > 100, `łącze nie zgubiło nic sensownego: ${link.lost}`);
  assert.equal(INPUT_REDUNDANCY, 8, 'test zakłada redundancję 8 klatek');

  const stA = run.a.stats();
  const stB = run.b.stats();
  assert.equal(stA.stalls, 0, `strata pakietu zacięła klatkę u A (${stA.stalls}×)`);
  assert.equal(stB.stalls, 0, `strata pakietu zacięła klatkę u B (${stB.stalls}×)`);

  const base = baselineChecksums(
    scheduledStream(inA, DELAY, STEPS),
    scheduledStream(inB, DELAY, STEPS),
    STEPS,
  );
  assertPeersAgree(run.cpA, run.cpB, 'strata');
  assertMatchesBaseline(run.cpA, base, 'A/strata');
  assertMatchesBaseline(run.cpB, base, 'B/strata');
  assert.equal(stA.desyncFrame, -1);
  assert.equal(stB.desyncFrame, -1);

  // Redundancja ma się objawiać duplikatami — bez nich nie byłoby czym łatać strat.
  assert.ok(stA.rollback.duplicates > 1000, `brak duplikatów: ${stA.rollback.duplicates}`);
  // Żadnego dwuznacznego potwierdzenia: dwa różne wejścia tej samej klatki to
  // błąd protokołu, nie zguba pakietu.
  assert.equal(stA.rollback.conflicts, 0);
  assert.equal(stB.rollback.conflicts, 0);
});

// ---------------------------------------------------------------------------
// 3. Desync
// ---------------------------------------------------------------------------

/**
 * Symulacja z jednym popsutym bitem od klatki `at`. Popsucie jest DETERMINISTYCZNE
 * i idempotentne względem resymulacji (xor po ticku klatki `at`), więc cofnięcie
 * go nie „naprawia" — dokładnie tak zachowuje się peer z innym buildem.
 * Losowe popsucie stanu naprawiłby pierwszy rollback i test nic by nie wykrył.
 */
function corruptingSim(at: number): SimApi {
  return {
    ...toySim,
    tick(state: SimState, in0: number, in1: number): void {
      toySim.tick(state, in0, in1);
      if (state.words[T_FRAME] === at + 1) {
        state.words[T_COLLISIONS] = state.words[T_COLLISIONS]! ^ 1;
      }
    },
  };
}

test('desync: jeden popsuty bit wykryty w ≤ CHECKSUM_INTERVAL klatek + poprawny zrzut', () => {
  const STEPS = 400;
  const DELAY = 2;
  const CORRUPT_AT = 100;
  const inA = makeInputStream(0xe55, STEPS);
  const inB = makeInputStream(0xf66, STEPS);

  const link = new LoopbackLink({ latencyMs: 2 * FRAME_MS, seed: 0x3333 });
  const run = runSessions({
    steps: STEPS,
    inA,
    inB,
    link,
    inputDelay: DELAY,
    simB: corruptingSim(CORRUPT_AT),
  });

  assert.notEqual(run.desyncA, -1, 'rozjazd nie został wykryty w ogóle');
  assert.ok(
    run.desyncA > CORRUPT_AT,
    `zgłoszona klatka ${run.desyncA} jest przed popsuciem ${CORRUPT_AT}`,
  );
  assert.ok(
    run.desyncA - CORRUPT_AT <= CHECKSUM_INTERVAL,
    `wykrycie po ${run.desyncA - CORRUPT_AT} klatkach, limit ${CHECKSUM_INTERVAL}`,
  );
  // Obie strony wiedzą — jednostronny alarm zostawiłby jedną grającą dalej.
  assert.notEqual(run.desyncB, -1, 'strona B nie zauważyła rozjazdu');
  assert.equal(run.a.phase, SessionPhase.Desynced, 'A gra dalej po rozjeździe');
  assert.equal(run.b.phase, SessionPhase.Desynced, 'B gra dalej po rozjeździe');

  // Zrzut: musi wystarczyć, żeby apps/vault odtworzyło mecz OD KLATKI 0.
  const rep = run.reportA;
  assert.notEqual(rep, null, 'brak zrzutu');
  assert.equal(rep!.frame, run.desyncA);
  assert.equal(rep!.seed, SEED >>> 0);
  assert.notEqual(rep!.localChecksum, rep!.remoteChecksum, 'zrzut z równymi checksumami');
  assert.ok(rep!.inputs0.length >= run.desyncA, `zrzut wejść P0 urwany: ${rep!.inputs0.length}`);
  assert.ok(rep!.inputs1.length >= run.desyncA, `zrzut wejść P1 urwany: ${rep!.inputs1.length}`);

  // Wejścia w zrzucie to POTWIERDZONE wartości, nie predykcje.
  const sa = scheduledStream(inA, DELAY, STEPS);
  for (let f = 0; f < run.desyncA; f++) {
    assert.equal(rep!.inputs0[f], sa[f], `zrzut P0 różni się od strumienia na klatce ${f}`);
  }
});

test('desync: ramka DESYNC koduje i dekoduje oba strumienie wejść bez straty', async () => {
  const { SyncTracker } = await import('../src/sync.ts');
  const { decodeFrame } = await import('../src/wire-codec.ts');

  const inputs0 = makeInputStream(0x111, 500);
  const inputs1 = makeInputStream(0x222, 500);
  const bytes = SyncTracker.encodeReport({
    frame: 330,
    seed: SEED >>> 0,
    localChecksum: 1,
    remoteChecksum: 2,
    inputs0,
    inputs1,
  });

  const msg = decodeFrame(bytes);
  assert.notEqual(msg, null);
  assert.equal(msg!.kind, 'desync');
  const d = msg as { kind: 'desync'; frame: number; seed: number; inputs0: Uint8Array; inputs1: Uint8Array };
  assert.equal(d.frame, 330);
  assert.equal(d.seed, SEED >>> 0);
  assert.deepEqual(Array.from(bytesToInputs(d.inputs0)), Array.from(inputs0));
  assert.deepEqual(Array.from(bytesToInputs(d.inputs1)), Array.from(inputs1));
});

// ---------------------------------------------------------------------------
// 4. Głębokość cofnięcia przy 120 ms pingu — kryterium M4
// ---------------------------------------------------------------------------

test('przy 120 ms pingu mediana cofnięcia < 3 klatki, maksimum ≤ ROLLBACK_FRAMES', () => {
  const STEPS = 3600; // pełny mecz trzyrundowy
  const DELAY = 2;
  const inA = makeInputStream(0x1337, STEPS);
  const inB = makeInputStream(0x7331, STEPS);

  // 120 ms RTT = 60 ms w jedną stronę. Jitter ±8 ms — realny dla łącza domowego.
  const link = new LoopbackLink({ latencyMs: 60, jitterMs: 8, seed: 0x4444 });
  const run = runSessions({ steps: STEPS, inA, inB, link, inputDelay: DELAY });

  const st = run.a.stats();
  const hist = run.a.core.rollbackHistogram();

  // Liczby idą do raportu — chcemy je widzieć nawet gdy test przechodzi.
  console.log(
    `[120 ms] cofnięcia=${st.rollbacks} mediana=${st.rollbackMedian} max=${st.rollbackMax} ` +
      `średnia=${st.rollback.rollbackMean.toFixed(3)} resim=${st.resimulatedFrames} ` +
      `resim/s=${st.resimPerSecond.toFixed(2)} rtt=${st.rttMs.toFixed(1)}ms ` +
      `jitter=${st.jitterMs.toFixed(2)}ms delay=${st.inputDelay} stalls=${st.stalls} ` +
      `histogram=[${Array.from(hist).join(',')}]`,
  );

  assert.ok(st.rollbacks > 500, `za mało cofnięć, pomiar nieistotny: ${st.rollbacks}`);
  assert.ok(st.rollbackMedian < 3, `mediana cofnięcia ${st.rollbackMedian} ≥ 3`);
  assert.ok(
    st.rollbackMax <= ROLLBACK_FRAMES,
    `maksimum cofnięcia ${st.rollbackMax} > ROLLBACK_FRAMES=${ROLLBACK_FRAMES}`,
  );
  assert.equal(st.rollback.overflows, 0, 'cofnięcie głębsze niż ring');
  assert.equal(st.desyncFrame, -1, 'rozjazd przy 120 ms');

  // RTT estymowane z PING/PONG musi trafiać w rzeczywiste 120 ms.
  assert.ok(Math.abs(st.rttMs - 120) < 20, `zły szacunek RTT: ${st.rttMs}`);

  // Kryterium GDD §11.3 dla budżetu klatki: resymulacja nie może zjeść ramki.
  assert.ok(
    st.resimPerSecond < TICK_HZ * 3,
    `resymulacje/s = ${st.resimPerSecond}, budżet klatki nie wytrzyma`,
  );
});

// ---------------------------------------------------------------------------
// 5. Zmiana opóźnienia w locie
// ---------------------------------------------------------------------------

test('zmiana opóźnienia w locie nie gubi ani nie dubluje klatki', () => {
  const sched = new InputScheduler(0, 2);
  const seen = new Map<number, number>();
  let duplicates = 0;
  const emit = (frame: number, value: number): void => {
    if (seen.has(frame)) duplicates++;
    seen.set(frame, value);
  };

  const SAMPLES = 600;
  const raw = makeInputStream(0x5150, SAMPLES);
  for (let i = 0; i < SAMPLES; i++) {
    // Opóźnienie skacze w obie strony, także wielokrotnie w tę samą.
    if (i === 100) sched.setDelay(3);
    if (i === 200) sched.setDelay(4);
    if (i === 300) sched.setDelay(2);
    if (i === 400) sched.setDelay(4);
    if (i === 500) sched.setDelay(1);
    sched.submit(i, raw[i]!, emit);
  }

  const last = sched.lastFrame;
  assert.equal(duplicates, 0, `klatka wyemitowana dwa razy (${duplicates}×)`);
  // Ciągłość: każda klatka od 0 do lastFrame wyemitowana dokładnie raz.
  for (let f = 0; f <= last; f++) {
    assert.ok(seen.has(f), `dziura w strumieniu wejść na klatce ${f}`);
  }
  assert.equal(seen.size, last + 1, 'liczba klatek nie zgadza się z zakresem');

  const c = sched.counters();
  assert.equal(c.emitted, last + 1);
  assert.ok(c.filled > 0, 'wzrost opóźnienia nie wypełnił żadnej klatki — test pusty');
  assert.ok(c.coalesced > 0, 'spadek opóźnienia nie scalił żadnej próbki — test pusty');
  // Bilans: każda próbka albo wyemitowała klatkę, albo została scalona.
  assert.equal(c.emitted - c.filled + c.coalesced, SAMPLES);
});

// ---------------------------------------------------------------------------
// 6. Adaptacja opóźnienia w pełnej sesji
// ---------------------------------------------------------------------------

/** Strumień z dziennika potwierdzeń, dopełniony zerami do `frames`. */
function logStream(log: { get(f: number): number }, frames: number): Uint16Array {
  const out = new Uint16Array(frames);
  for (let f = 0; f < frames; f++) out[f] = log.get(f);
  return out;
}

/**
 * Test dopisany po sesji 3. Testy 1 i 2 przypinają opóźnienie, więc ścieżka
 * adaptacji — ta, która wyglądała jak błąd netcode'u — nie byłaby pokryta niczym.
 *
 * Odniesieniem NIE jest tu `scheduledStream`: przy zmiennym opóźnieniu odwzorowanie
 * „próbka → klatka" nie jest funkcją `i + delay`. Odniesieniem jest replay
 * FAKTYCZNIE wyemitowanych strumieni na czystym rdzeniu, bez sieci i bez predykcji.
 * To wciąż mocne twierdzenie: rollback ma dać dokładnie to, co dałoby offline'owe
 * przeliczenie tych samych wejść. Twierdzenia „latencja nie zmienia meczu" pilnują
 * testy 1 i 2, a tego, że peerowie się nie rozjeżdżają — `assertPeersAgree` niżej.
 */
test('adaptacja opóźnienia pod jitterem: peerowie zgodni, strumień ciągły', () => {
  const STEPS = 1200;
  const DELAY = 2;
  const inA = makeInputStream(0xada7, STEPS);
  const inB = makeInputStream(0x7ada, STEPS);

  // Jitter ±25 ms przy progu 8 ms — kontroler MUSI podnieść opóźnienie.
  const link = new LoopbackLink({
    latencyMs: 6 * FRAME_MS,
    jitterMs: 1.5 * FRAME_MS,
    seed: 0x5555,
  });
  const run = runSessions({
    steps: STEPS,
    inA,
    inB,
    link,
    inputDelay: DELAY,
    delay: {}, // domyślne nastawy = adaptacja WŁĄCZONA
  });

  assert.ok(run.a.delayCtl.changes > 0, 'opóźnienie się nie zmieniło — test pusty');
  assert.ok(run.a.scheduler.delay > DELAY, `opóźnienie nie wzrosło: ${run.a.scheduler.delay}`);
  assert.ok(
    run.a.scheduler.delay <= INPUT_DELAY_MAX,
    `opóźnienie ponad INPUT_DELAY_MAX: ${run.a.scheduler.delay}`,
  );

  // Peerowie muszą się zgadzać ze sobą — to jest właściwe kryterium zdrowia.
  assertPeersAgree(run.cpA, run.cpB, 'adaptacja');

  // ...a każdy z nich musi zgadzać się z offline'owym replayem swoich wejść.
  for (const [label, s] of [
    ['A/adaptacja', run.a],
    ['B/adaptacja', run.b],
  ] as const) {
    const base = baselineChecksums(
      logStream(s.core.log[0], STEPS),
      logStream(s.core.log[1], STEPS),
      STEPS,
    );
    assertMatchesBaseline(label === 'A/adaptacja' ? run.cpA : run.cpB, base, label);
  }

  // Ciągłość strumienia wejść: zero dziur i zero dubletów mimo zmian opóźnienia.
  for (const [label, s] of [
    ['A', run.a],
    ['B', run.b],
  ] as const) {
    const c = s.scheduler.counters();
    assert.equal(c.emitted, s.scheduler.lastFrame + 1, `${label}: dziura albo dublet w strumieniu`);
    const st = s.stats();
    assert.equal(st.stalls, 0, `${label}: zacięta klatka przy zmianie opóźnienia`);
    assert.equal(st.desyncFrame, -1, `${label}: rozjazd przy zmianie opóźnienia`);
    assert.equal(st.rollback.conflicts, 0, `${label}: dwa różne wejścia tej samej klatki`);
    assert.equal(st.rollback.overflows, 0, `${label}: cofnięcie głębsze niż ring`);
  }
});
