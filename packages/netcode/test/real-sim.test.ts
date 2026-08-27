// KRYTERIA KAMIENIA M4 NA PRAWDZIWEJ SYMULACJI.
//
// Wszystko poniżej działa na `createSim()` z `@xeno/sim` i skompilowanym
// contencie z `@xeno/content` — nie na poligonie. Poligon (`src/dev/toy-sim.ts`)
// zostaje dla testów samego mechanizmu, bo jest szybszy i krzyczy natychmiast,
// ale kryteria milowe muszą paść na rdzeniu, który pojedzie do graczy.
//
// Trzy pytania, na które ten plik odpowiada:
//   1. czy rollback jest PRZEZROCZYSTY na 2624 bajtach stanu z FSM, hitstopem,
//      adaptacją i morfologią (bit w bit, 3600 klatek, losowe cofanie),
//   2. jak głęboko realnie cofamy się przy 120 ms pingu (kryterium M4),
//   3. czy `tick()` i osiem resymulacji mieszczą się w budżecie klatki
//      z docs/05-RENDER.md §7 (sim ≤ 1 ms, 8 resymulacji ≤ 4 ms).
//
// Pomiar czasu jest tu WYJĄTKIEM od zasady „zero czasu ściennego w testach
// netcode'u". Reguła mówi, że czas ścienny nie ma prawa wpływać na PRZEBIEG —
// i nie wpływa: wszystkie asercje o determinizmie liczą się z checksumów,
// a `hrtime` czytamy wyłącznie w teście 4, który niczego nie symuluje na czas.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECKSUM_INTERVAL,
  H_PHASE,
  MatchPhase,
  ROLLBACK_FRAMES,
  SNAPSHOT_RING,
  TICK_HZ,
} from '@xeno/proto';

import { AdvanceResult, RollbackCore } from '../src/rollback.ts';
import { NetSession } from '../src/session.ts';
import type { SessionStats } from '../src/session.ts';
import type { ChecksumPoint } from '../src/sync.ts';
import { LoopbackLink } from '../src/transport/loopback.ts';
import { FRAME_MS, makeInputStream, TestRng } from './helpers.ts';
import { loadRealSim, realMatchConfig } from './real-sim.ts';

const { sim, contentHash } = await loadRealSim();

const FRAMES = 3600; // pełny mecz trzyrundowy przy 60 Hz
const SEED = 0x5e17ba11;

function newCore(seed = SEED): RollbackCore {
  return new RollbackCore({ sim, config: realMatchConfig(seed), localPlayer: 0 });
}

/** Przebieg odniesienia: oba strumienie znane z góry, zero predykcji, zero sieci. */
function baseline(
  a: Uint16Array,
  b: Uint16Array,
  frames: number,
): { sum: number; marks: number[] } {
  const core = newCore();
  const marks: number[] = [];
  for (let f = 0; f < frames; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));
    assert.equal(core.advance(), AdvanceResult.Ticked, `odniesienie: stall na klatce ${f}`);
    if ((f + 1) % CHECKSUM_INTERVAL === 0) marks.push(core.checksum());
  }
  return { sum: core.checksum(), marks };
}

// ---------------------------------------------------------------------------
// 1. Czy test w ogóle ma o czym mówić
//
// Test rollbacku na symulacji, która stoi w miejscu albo ma checksum niewrażliwy
// na wejście, przechodzi zawsze i nie znaczy nic. To jest ta sama asercja, którą
// ma poligon — tyle że tutaj sprawdza content, FSM i układ stanu naraz.
// ---------------------------------------------------------------------------

test('prawdziwa symulacja: różne wejścia dają różne checksumy (inaczej reszta pliku jest pusta)', () => {
  const a = makeInputStream(0xa1, 900);
  const b = makeInputStream(0xb2, 900);

  const seen = new Set<number>();
  const s1 = sim.create(realMatchConfig(SEED));
  for (let f = 0; f < 900; f++) {
    sim.tick(s1, a[f]!, b[f]!);
    if (f % 60 === 0) seen.add(sim.checksum(s1) >>> 0);
  }
  assert.ok(seen.size >= 10, `stan nie ewoluuje: ${seen.size} różnych checksumów na 15 próbek`);

  // Zamiana graczy stronami to inny mecz — jeśli checksum tego nie widzi,
  // nie zobaczy też rozjazdu rollbacku.
  const s2 = sim.create(realMatchConfig(SEED));
  for (let f = 0; f < 900; f++) sim.tick(s2, b[f]!, a[f]!);
  assert.notEqual(sim.checksum(s1) >>> 0, sim.checksum(s2) >>> 0);

  // To samo ziarno i te same wejścia — bit w bit ten sam wynik.
  const s3 = sim.create(realMatchConfig(SEED));
  for (let f = 0; f < 900; f++) sim.tick(s3, a[f]!, b[f]!);
  assert.equal(sim.checksum(s3) >>> 0, sim.checksum(s1) >>> 0);
});

// ---------------------------------------------------------------------------
// 2. Rollback przezroczysty na prawdziwym rdzeniu
//
// TEN test broni netcode'u. Jeśli padnie, nie ma sensu patrzeć na pozostałe:
// znaczy, że symulacja w jakiś sposób WIE, że jest resymulowana — trzyma stan
// poza buforem, czyta zegar, alokuje leniwie albo cache'uje między klatkami.
// ---------------------------------------------------------------------------

test('PRAWDZIWA symulacja: 3600 klatek z wstrzykiwanym cofaniem == przebieg bez cofania', () => {
  const a = makeInputStream(0x1111, FRAMES);
  const b = makeInputStream(0x2222, FRAMES);
  const ref = baseline(a, b, FRAMES);

  const rng = new TestRng(0x51de51de);
  const core = newCore();
  const marks: number[] = [];
  let injected = 0;
  let deepest = 0;

  for (let f = 0; f < FRAMES; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));

    // Co ~7 klatek cofnij się o losowe k ∈ [1, ROLLBACK_FRAMES]. Nierówny okres
    // jest celowy: cofanie zawsze o tyle samo i zawsze w tej samej fazie
    // przepuściłoby błąd zależny od parzystości klatki.
    if (f > 0 && f % 7 === 0) {
      const done = core.forceRollback(1 + rng.int(ROLLBACK_FRAMES));
      if (done > 0) {
        injected++;
        if (done > deepest) deepest = done;
      }
    }
    assert.equal(core.advance(), AdvanceResult.Ticked, `stall na klatce ${f}`);
    if ((f + 1) % CHECKSUM_INTERVAL === 0) marks.push(core.checksum());
  }

  assert.ok(injected > 400, `za mało wstrzykniętych cofnięć: ${injected}`);
  assert.equal(deepest, ROLLBACK_FRAMES, 'nie osiągnięto maksymalnej głębokości');

  // Każdy punkt kontrolny po drodze, nie tylko końcowy: rozjazd, który sam się
  // „naprawia", jest gorszy niż trwały, bo znaczy, że stan gubi się i wraca.
  assert.equal(marks.length, ref.marks.length);
  for (let i = 0; i < marks.length; i++) {
    assert.equal(
      marks[i]! >>> 0,
      ref.marks[i]! >>> 0,
      `rozjazd na punkcie kontrolnym #${i} (klatka ${(i + 1) * CHECKSUM_INTERVAL})`,
    );
  }
  assert.equal(core.checksum() >>> 0, ref.sum >>> 0, 'końcowy checksum się rozjechał');

  const s = core.stats();
  assert.equal(s.frame, FRAMES);
  assert.equal(s.overflows, 0, 'cofnięcie głębsze niż ring');
  assert.ok(s.resimulatedFrames > 1000, `za mało resymulacji: ${s.resimulatedFrames}`);
  console.log(
    `[prawdziwy rdzeń] cofnięć=${injected} resim=${s.resimulatedFrames} ` +
      `punktów kontrolnych=${marks.length} stateBytes=${sim.stateBytes} ` +
      `contentHash=0x${contentHash.toString(16)}`,
  );
});

test('PRAWDZIWA symulacja: ring odtwarza checksum klatki historycznej bez ruszania meczu', () => {
  const a = makeInputStream(0x31, 200);
  const b = makeInputStream(0x32, 200);
  const core = newCore();
  const seen: number[] = [];
  for (let f = 0; f < 60; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));
    core.advance();
    seen.push(core.checksum());
  }
  const now = core.checksum();
  assert.equal(core.checksumAt(55), seen[54], 'checksum sprzed klatki 55 != checksum po 54');
  assert.equal(core.checksum(), now, 'checksumAt ruszył stan meczu');
  assert.equal(core.checksumAt(3), -1, 'klatka poza ringiem powinna dać -1');
});

// ---------------------------------------------------------------------------
// 3. Kryterium M4 — głębokość cofnięcia przy 120 ms, prawdziwa symulacja
//
// Dwie sesje w jednym procesie, ale z OSOBNYMI stanami symulacji, osobnymi
// ringami i osobnymi buforami wejść. `SimApi` jest wobec `SimState` bezstanowe,
// więc wspólna instancja `sim` niczego nie zbliża do siebie — a gdyby zbliżała,
// test 2 by tego nie przepuścił.
// ---------------------------------------------------------------------------

type Run = {
  a: NetSession;
  b: NetSession;
  cpA: ChecksumPoint[];
  cpB: ChecksumPoint[];
};

function runSessions(steps: number, inA: Uint16Array, inB: Uint16Array, link: LoopbackLink): Run {
  const cpA: ChecksumPoint[] = [];
  const cpB: ChecksumPoint[] = [];
  const config = realMatchConfig(SEED);
  const now = (): number => link.now;

  const a = new NetSession({
    transport: link.a,
    sim,
    config,
    localPlayer: 0,
    now,
    onChecksum: (p) => cpA.push(p),
  });
  const b = new NetSession({
    transport: link.b,
    sim,
    config,
    localPlayer: 1,
    now,
    onChecksum: (p) => cpB.push(p),
  });

  for (let i = 0; i < steps; i++) {
    // Najpierw doręczenia, potem klatka — tak jak w przeglądarce, gdzie callbacki
    // gniazda odpalają się MIĘDZY klatkami, a nie w środku pętli.
    link.advance(FRAME_MS);
    a.step(inA[i] ?? 0);
    b.step(inB[i] ?? 0);
  }
  link.flush();
  return { a, b, cpA, cpB };
}

/** Kryterium rozstrzygające: czy peerowie zgadzają się co do klatki. */
function assertPeersAgree(pa: readonly ChecksumPoint[], pb: readonly ChecksumPoint[]): number {
  const byFrame = new Map(pb.map((p) => [p.frame, p.fnv1a >>> 0]));
  let checked = 0;
  for (const p of pa) {
    const other = byFrame.get(p.frame);
    if (other === undefined) continue;
    assert.equal(p.fnv1a >>> 0, other, `peerowie rozjechani na klatce ${p.frame}`);
    checked++;
  }
  assert.ok(checked >= 20, `za mało wspólnych punktów kontrolnych (${checked})`);
  return checked;
}

function report(label: string, st: SessionStats, hist: Int32Array): void {
  console.log(
    `[${label}] cofnięcia=${st.rollbacks} mediana=${st.rollbackMedian} max=${st.rollbackMax} ` +
      `średnia=${st.rollback.rollbackMean.toFixed(3)} resim=${st.resimulatedFrames} ` +
      `resim/s=${st.resimPerSecond.toFixed(2)} rtt=${st.rttMs.toFixed(1)}ms ` +
      `jitter=${st.jitterMs.toFixed(2)}ms delay=${st.inputDelay} stalls=${st.stalls} ` +
      `histogram=[${Array.from(hist).join(',')}]`,
  );
}

test('M4 na prawdziwej symulacji: przy 120 ms mediana cofnięcia < 3, maksimum ≤ ROLLBACK_FRAMES', () => {
  const inA = makeInputStream(0x1337, FRAMES);
  const inB = makeInputStream(0x7331, FRAMES);

  // 120 ms RTT = 60 ms w jedną stronę. Jitter ±8 ms — realny dla łącza domowego.
  const link = new LoopbackLink({ latencyMs: 60, jitterMs: 8, seed: 0x4444 });
  const run = runSessions(FRAMES, inA, inB, link);

  const st = run.a.stats();
  report('M4 120 ms · prawdziwy rdzeń', st, run.a.core.rollbackHistogram());

  assert.ok(st.rollbacks > 500, `za mało cofnięć, pomiar nieistotny: ${st.rollbacks}`);
  assert.ok(st.rollbackMedian < 3, `mediana cofnięcia ${st.rollbackMedian} ≥ 3`);
  assert.ok(
    st.rollbackMax <= ROLLBACK_FRAMES,
    `maksimum cofnięcia ${st.rollbackMax} > ROLLBACK_FRAMES=${ROLLBACK_FRAMES}`,
  );
  assert.equal(st.rollback.overflows, 0, 'cofnięcie głębsze niż ring');
  assert.equal(st.desyncFrame, -1, 'rozjazd przy 120 ms');
  assert.ok(Math.abs(st.rttMs - 120) < 20, `zły szacunek RTT: ${st.rttMs}`);
  assert.ok(
    st.resimPerSecond < TICK_HZ * 3,
    `resymulacje/s = ${st.resimPerSecond}, budżet klatki nie wytrzyma`,
  );

  const checked = assertPeersAgree(run.cpA, run.cpB);
  assert.ok(checked >= 100, `za mało porównanych punktów kontrolnych: ${checked}`);
});

test('M4 na prawdziwej symulacji: 5% straty pakietów nie zacina klatki ani nie rozjeżdża peerów', () => {
  const STEPS = 1800;
  const inA = makeInputStream(0x51055, STEPS);
  const inB = makeInputStream(0x55010, STEPS);

  const link = new LoopbackLink({
    latencyMs: 60,
    jitterMs: 8,
    lossRate: 0.05,
    seed: 0x9911,
  });
  const run = runSessions(STEPS, inA, inB, link);
  const st = run.a.stats();
  report('5% straty · prawdziwy rdzeń', st, run.a.core.rollbackHistogram());

  assert.ok(link.lost > 100, `łącze nie zgubiło nic istotnego: ${link.lost}`);
  assert.equal(st.stalls, 0, `redundancja nie wystarczyła: ${st.stalls} zaciętych klatek`);
  assert.equal(st.desyncFrame, -1, 'rozjazd przy 5% straty');
  assert.ok(st.rollbackMax <= ROLLBACK_FRAMES, `maksimum cofnięcia ${st.rollbackMax}`);
  assertPeersAgree(run.cpA, run.cpB);
});

// ---------------------------------------------------------------------------
// 3b. To samo kryterium na DWUNASTU ziarnach
//
// Test wyżej mierzy jeden mecz na jednym ziarnie symulacji i jednym ziarnie
// łącza. „Mediana < 3" z jednej próbki to anegdota: wystarczyłby jeden
// szczęśliwy przebieg jittera, żeby kryterium kamienia M4 wyglądało na
// spełnione, gdy nie jest. Tu zamiatamy po ziarnach OBU generatorów naraz
// (mecz i łącze) i wymagamy, żeby kryterium trzymało w KAŻDYM przebiegu,
// a nie średnio.
// ---------------------------------------------------------------------------

test('M4 na prawdziwej symulacji: mediana < 3 i max ≤ ROLLBACK_FRAMES na 12 ziarnach', () => {
  const RUNS = 12;
  const medians: number[] = [];
  const maxima: number[] = [];
  const agg = new Int32Array(ROLLBACK_FRAMES + 1);
  let totalRollbacks = 0;

  for (let s = 0; s < RUNS; s++) {
    const inA = makeInputStream(0x1337 + s * 0x2b, FRAMES);
    const inB = makeInputStream(0x7331 + s * 0x5f, FRAMES);
    const link = new LoopbackLink({ latencyMs: 60, jitterMs: 8, seed: 0x4444 + s * 7 });
    const run = runSessions(FRAMES, inA, inB, link);
    const st = run.a.stats();

    assert.ok(st.rollbacks > 500, `ziarno ${s}: za mało cofnięć, pomiar nieistotny (${st.rollbacks})`);
    assert.ok(st.rollbackMedian < 3, `ziarno ${s}: mediana cofnięcia ${st.rollbackMedian} ≥ 3`);
    assert.ok(
      st.rollbackMax <= ROLLBACK_FRAMES,
      `ziarno ${s}: maksimum cofnięcia ${st.rollbackMax} > ROLLBACK_FRAMES=${ROLLBACK_FRAMES}`,
    );
    assert.equal(st.rollback.overflows, 0, `ziarno ${s}: cofnięcie głębsze niż ring`);
    assert.equal(st.stalls, 0, `ziarno ${s}: zacięta klatka`);
    assert.equal(st.desyncFrame, -1, `ziarno ${s}: rozjazd`);
    assertPeersAgree(run.cpA, run.cpB);

    medians.push(st.rollbackMedian);
    maxima.push(st.rollbackMax);
    totalRollbacks += st.rollbacks;
    const h = run.a.core.rollbackHistogram();
    for (let i = 0; i < h.length && i < agg.length; i++) agg[i] = agg[i]! + h[i]!;
  }

  const worstMedian = Math.max(...medians);
  const worstMax = Math.max(...maxima);
  console.log(
    `[M4 · 12 ziaren] cofnięć łącznie=${totalRollbacks} najgorsza mediana=${worstMedian} ` +
      `maksimum globalne=${worstMax} (ROLLBACK_FRAMES=${ROLLBACK_FRAMES}) ` +
      `histogram zbiorczy=[${Array.from(agg).join(',')}]`,
  );
  assert.ok(worstMedian < 3, `najgorsza mediana ${worstMedian} ≥ 3`);
  assert.ok(worstMax <= ROLLBACK_FRAMES, `maksimum globalne ${worstMax} > ${ROLLBACK_FRAMES}`);
});

// ---------------------------------------------------------------------------
// 4. Budżet klatki — docs/05-RENDER.md §7: sim ≤ 1 ms, 8 resymulacji ≤ 4 ms
//
// ==========================================================================
// PUŁAPKA POMIARU, W KTÓRĄ TEN TEST WPADŁ ZA PIERWSZYM RAZEM
// ==========================================================================
// Pierwsza wersja mierzyła `tick()` na JEDNYM stanie przez 140 000 powtórzeń
// i wychodziło 0.00003 ms — dwadzieścia razy mniej niż w rzeczywistości.
// Powód: runda trwa ROUND_TIME_FRAMES = 5940 klatek, mecz kończy się po dwóch
// wygranych, a po `MatchPhase.MatchEnd` `tick()` wychodzi PIERWSZYM `if`-em
// (`roundTick` zwraca „nie żyje" → sam `frame++`). Pętla pomiarowa dłuższa niż
// mecz mierzy więc głównie ścieżkę pustą — i pokazuje wydajność, której nigdy
// nie zobaczymy w grze.
//
// Stąd konstrukcja niżej: każda próbka to ŚWIEŻY stan i okno krótsze niż runda,
// a na końcu **asercja, że stan nadal jest w fazie Fight**. Jeśli zmiana
// contentu skróci rundę, ten test powie o tym wprost, zamiast po cichu zacząć
// mierzyć `frame++`.
//
// Mierzymy cztery rzeczy, bo to cztery różne pytania:
//   * `tick()` w ŻYWEJ rundzie   — czy rdzeń symulacji mieści się w 1 ms,
//   * PEŁNA klatka z cofnięciem  — restore + 8 × (snapshotInto + tick) + narzut
//                                  `RollbackCore`, czyli najgorsza realna klatka,
//   * snapshotInto / restore     — czy wąskim gardłem nie jest kopiowanie stanu,
//   * `checksum()`               — najdroższa pojedyncza operacja `SimApi`,
//                                  ale liczona raz na CHECKSUM_INTERVAL klatek.
//
// Wynik idzie na konsolę ZAWSZE, także gdy test przechodzi. Liczba, której nikt
// nie widzi, nie uruchomi rozmowy o porcie rdzenia do Rusta w momencie, w którym
// trzeba by ją zacząć (docs/00-PLAN.md §7 ryzyko 3).
// ---------------------------------------------------------------------------

/** Kwantyl metodą „nearest rank" — bez interpolacji, bo próbki są całkowite w ns. */
function quantileOf(xs: readonly number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
}

/** Mediana z pomiarów — odporna na jedno zatrzymanie GC w środku serii. */
function medianOf(xs: readonly number[]): number {
  return quantileOf(xs, 0.5);
}

/** Jedna próbka = `reps` powtórzeń `fn`; zwraca ms na powtórzenie. */
function msPerOp(reps: number, fn: (i: number) => void): number {
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < reps; i++) fn(i);
  return Number(process.hrtime.bigint() - t0) / 1e6 / reps;
}

/**
 * Narzut samej pary `hrtime.bigint()`, w ms.
 *
 * Przy ticku rzędu 1 µs to ~4% odczytu — za dużo, żeby to przemilczeć przy
 * pomiarze per-klatkowym, i za mało, żeby zmienić wniosek. Odejmujemy go
 * od każdej próbki, a wartość idzie na konsolę, żeby dało się ją zweryfikować.
 */
const TIMER_OVERHEAD_MS = ((): number => {
  const n = 20_000;
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint();
    xs.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return medianOf(xs);
})();

/** Okno pomiaru krótsze niż runda (ROUND_TIME_FRAMES = 5940) z zapasem na KO. */
const LIVE_FRAMES = 2400;
const SAMPLES = 7;
/** 6 × 2400 = 14 400 klatek — powyżej progu 10 000 z docs/00-PLAN.md §1. */
const PER_FRAME_STATES = 6;

test('budżet klatki: tick() ≤ 1 ms, klatka z ośmioma resymulacjami ≤ 4 ms', () => {
  const a = makeInputStream(0xc0ffee, FRAMES);
  const b = makeInputStream(0xdecaf, FRAMES);

  // Rozgrzewka na stanie jednorazowym: bez niej mierzy się interpreter,
  // a nie kod skompilowany przez JIT.
  const warm = sim.create(realMatchConfig(SEED));
  for (let f = 0; f < LIVE_FRAMES; f++) sim.tick(warm, a[f]!, b[f]!);

  // --- tick() w żywej rundzie, KAŻDA KLATKA OSOBNO -------------------------
  // Mediana i p95 z ≥10 000 klatek. Uśrednienie po serii ukryłoby ogon,
  // a w budżecie klatki liczy się właśnie ogon: 60 razy na sekundę trafiamy
  // w p95 mniej więcej trzy razy.
  const tickSamples: number[] = [];
  let livePhase = -1;
  for (let s = 0; s < PER_FRAME_STATES; s++) {
    const st = sim.create(realMatchConfig(SEED + s));
    for (let f = 0; f < LIVE_FRAMES; f++) {
      const t0 = process.hrtime.bigint();
      sim.tick(st, a[f]!, b[f]!);
      const dt = Number(process.hrtime.bigint() - t0) / 1e6 - TIMER_OVERHEAD_MS;
      tickSamples.push(dt > 0 ? dt : 0);
    }
    livePhase = st.words[H_PHASE]!;
  }
  assert.ok(
    tickSamples.length >= 10_000,
    `za mało próbek tick(): ${tickSamples.length} < 10 000`,
  );
  assert.equal(
    livePhase,
    MatchPhase.Fight,
    `okno pomiaru wyszło poza rundę (faza ${livePhase}) — mierzylibyśmy pustą ścieżkę tick()`,
  );
  const tickMs = medianOf(tickSamples);
  const tickP95 = quantileOf(tickSamples, 0.95);

  // Ten sam tick zmierzony JEDNYM zegarem na całe okno — bez narzutu `hrtime`
  // na wywołanie. Podajemy obie liczby, bo różnica między nimi to koszt
  // pomiaru, a nie symulacji, i bez tej pary nie da się tego rozróżnić.
  const tickAmortMs = medianOf(
    Array.from({ length: SAMPLES }, (_unused, s) => {
      const st = sim.create(realMatchConfig(SEED + 100 + s));
      return msPerOp(LIVE_FRAMES, (f) => sim.tick(st, a[f]!, b[f]!));
    }),
  );

  // --- kopiowanie stanu ----------------------------------------------------
  const snap = new ArrayBuffer(sim.stateBytes);
  const COPY_REPS = 20_000;
  const snapMs = medianOf(
    Array.from({ length: SAMPLES }, () => msPerOp(COPY_REPS, () => sim.snapshotInto(warm, snap))),
  );
  const restoreMs = medianOf(
    Array.from({ length: SAMPLES }, () => msPerOp(COPY_REPS, () => sim.restore(warm, snap))),
  );
  const checksumMs = medianOf(
    Array.from({ length: SAMPLES }, () => msPerOp(COPY_REPS >> 2, () => sim.checksum(warm))),
  );

  // --- rozbiór ośmiu resymulacji: ile z tego to snapshot, a ile sam tick ----
  //
  // PUŁAPKA: wariantu „samych ośmiu ticków bez restore" tu NIE MA celowo.
  // Pętla bez `restore` przesuwa stan o 8 klatek za każdym powtórzeniem,
  // więc po kilkuset powtórzeniach jest już za końcem rundy i mierzy pustą
  // ścieżkę `tick()`. Zmierzone: taki wariant pokazuje 0.025 µs na tick,
  // czterdzieści razy mniej niż prawda. `restore` na początku każdej iteracji
  // jest tu więc warunkiem POPRAWNOŚCI pomiaru, nie tylko wiernością scenariusza.
  const stResim = sim.create(realMatchConfig(SEED));
  for (let f = 0; f < 600; f++) sim.tick(stResim, a[f]!, b[f]!);
  const base = new ArrayBuffer(sim.stateBytes);
  sim.snapshotInto(stResim, base);
  const ring = Array.from({ length: ROLLBACK_FRAMES }, () => new ArrayBuffer(sim.stateBytes));
  const RESIM_REPS = 4000;

  const resimNoSnapMs = medianOf(
    Array.from({ length: SAMPLES }, () =>
      msPerOp(RESIM_REPS, () => {
        sim.restore(stResim, base);
        for (let j = 0; j < ROLLBACK_FRAMES; j++) sim.tick(stResim, a[600 + j]!, b[600 + j]!);
      }),
    ),
  );
  const resimWithSnapMs = medianOf(
    Array.from({ length: SAMPLES }, () =>
      msPerOp(RESIM_REPS, () => {
        sim.restore(stResim, base);
        for (let j = 0; j < ROLLBACK_FRAMES; j++) {
          sim.snapshotInto(stResim, ring[j]!);
          sim.tick(stResim, a[600 + j]!, b[600 + j]!);
        }
      }),
    ),
  );
  const snapShare = (resimWithSnapMs - resimNoSnapMs) / resimWithSnapMs;

  // --- najgorsza klatka, mierzona CAŁA przez RollbackCore ------------------
  // Nie sumą składników: suma pominęłaby narzut samego rdzenia (unieważnianie
  // predykcji, ring, liczniki, histogram) — czyli dokładnie tę część, którą
  // napisał ten wątek i której nie wolno mu sobie odpuścić w pomiarze.
  const worstSamples: number[] = [];
  let worstPhase = -1;
  for (let s = 0; s < PER_FRAME_STATES && worstSamples.length < 12_000; s++) {
    const core = newCore(SEED + s);
    for (let f = 0; f < 300; f++) {
      core.addLocalInput(f, a[f]!);
      core.addRemoteInputs(f, b.subarray(f, f + 1));
      core.advance();
    }
    for (let f = 300; f < LIVE_FRAMES && worstSamples.length < 12_000; f++) {
      core.addLocalInput(f, a[f]!);
      core.addRemoteInputs(f, b.subarray(f, f + 1));
      const t0 = process.hrtime.bigint();
      // Każda klatka z maksymalnym cofnięciem — najgorszy możliwy przypadek,
      // nie średni. Realnie mediana przy 120 ms to 2 (test 3), a taka klatka
      // zdarza się przy pojedynczym skoku jittera.
      core.forceRollback(ROLLBACK_FRAMES);
      core.advance();
      const dt = Number(process.hrtime.bigint() - t0) / 1e6 - TIMER_OVERHEAD_MS;
      worstSamples.push(dt > 0 ? dt : 0);
    }
    worstPhase = core.state.words[H_PHASE]!;
  }
  assert.equal(worstPhase, MatchPhase.Fight, `okno pomiaru wyszło poza rundę (faza ${worstPhase})`);
  const worstFrameMs = medianOf(worstSamples);
  const worstP95 = quantileOf(worstSamples, 0.95);
  const worstMax = Math.max(...worstSamples);

  const eightTicksMs = tickMs * ROLLBACK_FRAMES;
  const us = (ms: number): string => `${(ms * 1000).toFixed(2)} µs`;

  console.log(
    `[budżet] tick: mediana=${tickMs.toFixed(5)} ms (${us(tickMs)}) ` +
      `p95=${tickP95.toFixed(5)} ms (${us(tickP95)}) n=${tickSamples.length} · ` +
      `amortyzowany=${us(tickAmortMs)} (narzut zegara ${us(TIMER_OVERHEAD_MS)})`,
  );
  console.log(
    `[budżet] pełna klatka z cofnięciem o ${ROLLBACK_FRAMES}: ` +
      `mediana=${worstFrameMs.toFixed(5)} ms (${us(worstFrameMs)}) ` +
      `p95=${worstP95.toFixed(5)} ms (${us(worstP95)}) ` +
      `max=${worstMax.toFixed(5)} ms n=${worstSamples.length} · 8×tick=${us(eightTicksMs)}`,
  );
  console.log(
    `[budżet] osiem resymulacji: restore+8×tick=${us(resimNoSnapMs)} · ` +
      `restore+8×(snapshotInto+tick)=${us(resimWithSnapMs)} → ` +
      `snapshotInto to ${(snapShare * 100).toFixed(1)}% kosztu, tick ${((1 - snapShare) * 100).toFixed(1)}%`,
  );
  console.log(
    `[budżet] snapshotInto=${us(snapMs)} · restore=${us(restoreMs)} · ` +
      `checksum=${us(checksumMs)} (raz na ${CHECKSUM_INTERVAL} klatek) · ` +
      `stateBytes=${sim.stateBytes} · ring=${SNAPSHOT_RING}×${sim.stateBytes} B = ` +
      `${SNAPSHOT_RING * sim.stateBytes} B`,
  );
  console.log(
    `[budżet] zapas: tick ${(1 / tickP95).toFixed(0)}× pod limitem 1 ms (licząc p95), ` +
      `najgorsza klatka ${(4 / worstP95).toFixed(0)}× pod limitem 4 ms (licząc p95)`,
  );

  // Budżet z docs/00-PLAN.md §1 sprawdzamy na p95, nie na medianie: mediana
  // mówi, jak jest zwykle, a klatka gubi się na ogonie.
  assert.ok(tickP95 <= 1, `tick() p95 = ${tickP95} ms > 1 ms (budżet docs/00-PLAN.md §1)`);
  assert.ok(
    worstP95 <= 4,
    `klatka z cofnięciem o ${ROLLBACK_FRAMES}: p95 = ${worstP95} ms > 4 ms ` +
      `(budżet docs/00-PLAN.md §1) — patrz docs/00-PLAN.md §7 ryzyko 3`,
  );

  // Klatka z cofnięciem nie może być dramatycznie droższa niż osiem ticków plus
  // kopiowanie stanu. Gdyby była, wąskim gardłem jest rdzeń rollbacku albo
  // snapshot — a wtedy port symulacji do Rusta nie naprawiłby niczego, bo
  // problem leżałby po stronie, która i tak zostaje w JS.
  const modelled = eightTicksMs + ROLLBACK_FRAMES * snapMs + restoreMs;
  assert.ok(
    worstFrameMs < modelled * 3 + 0.05,
    `narzut poza samą symulacją za duży: klatka ${worstFrameMs.toFixed(4)} ms ` +
      `vs model ${modelled.toFixed(4)} ms (8 ticków + 8 snapshotów + restore)`,
  );

  // Snapshot NIE MOŻE być wąskim gardłem resymulacji. Gdyby był, to nie
  // symulacja jest za wolna, tylko układ stanu — i wniosek byłby odwrotny
  // niż „port do Rusta".
  assert.ok(
    snapShare < 0.5,
    `snapshotInto to ${(snapShare * 100).toFixed(1)}% kosztu resymulacji — wąskim gardłem jest kopiowanie stanu, nie tick`,
  );
});
