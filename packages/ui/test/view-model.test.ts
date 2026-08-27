// Testy modelu widoku. Do tej pory `packages/ui` nie miał ANI JEDNEGO testu,
// choć `view-model.ts` to 780 linii czystej logiki odczytu bufora — czyli
// dokładnie ten rodzaj kodu, w którym błąd nie wywala niczego, tylko pokazuje
// graczowi nieprawdę.
//
// Metoda: bierzemy PRAWDZIWY bufor contentu (`buildDefaultDetailed()`)
// i PRAWDZIWY stan meczu z `createSim().create()`, a scenariusze faz ustawiamy
// wpisując pola nagłówka wprost. Zapis do bufora jest tu legalny, bo to test
// CZYTNIKA — nikt nie udaje, że symuluje. Gdyby scenariusze trzeba było
// wygrywać ticking-iem, test mierzyłby symulację, a nie HUD.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  H_ARENA,
  H_PHASE,
  H_ROUND_INDEX,
  H_ROUND_TIMER,
  H_WINS_P0,
  H_WINS_P1,
  MatchPhase,
  P_SEG_INTEGRITY,
  P_VIT,
  ROUNDS_TO_WIN,
  SegmentFlag,
  P_SEG_FLAGS,
  TICK_HZ,
  playerBase,
} from '@xeno/proto';
import { buildDefaultDetailed } from '@xeno/content';
import { createSim } from '@xeno/sim';

import { ViewModel, type ContentInfo } from '../src/view-model.ts';

const compiled = buildDefaultDetailed();
const contentWords = new Int32Array(compiled.buffer);
const info: ContentInfo = { characters: compiled.characters, arenas: compiled.arenas };
const vm = new ViewModel(contentWords, info);

const byName = (name: string): number => {
  const c = compiled.characters.find((x) => x.name === name);
  assert.ok(c !== undefined, `brak postaci ${name} w contencie`);
  return c.id;
};
const arenaByName = (name: string): number => {
  const a = compiled.arenas.find((x) => x.name === name);
  assert.ok(a !== undefined, `brak areny ${name} w contencie`);
  return a.id;
};

const VOR_KAL = byName("VOR'KAL");
const TZAR_EKH = byName('TZAR-EKH');
const SLAG = arenaByName('Slag Foundry');
const NULL_CHAMBER = arenaByName('Null Chamber');

/**
 * Świeży stan meczu. Każdy test dostaje własny — bufory nie mogą się dzielić.
 *
 * `ticks` przepuszcza symulację przez INTRO do FIGHT. Ma znaczenie dla wszystkiego,
 * co czytamy z bufora, a nie liczymy z contentu: `P_ADAPT_A` tuż po `create()`
 * to jeszcze 1.00, bo symulacja nie policzyła A ani razu.
 */
function fresh(arenaId = SLAG, ticks = 0): Int32Array {
  const sim = createSim();
  sim.init(compiled.buffer.slice(0));
  const st = sim.create({ seed: 1, arenaId, chars: [VOR_KAL, TZAR_EKH] });
  for (let i = 0; i < ticks; i++) sim.tick(st, 0, 0);
  return st.words;
}

// ---------------------------------------------------------------------------
// Komunikaty faz — ROUND / KO / TIME / koniec meczu
// ---------------------------------------------------------------------------

test('komunikat: INTRO numeruje rundy od 1, nie od 0', () => {
  const w = fresh();
  w[H_PHASE] = MatchPhase.Intro;
  w[H_ROUND_INDEX] = 0;
  assert.equal(vm.read(w).message, 'ROUND 1');
  w[H_ROUND_INDEX] = 1;
  assert.equal(vm.read(w).message, 'ROUND 2');
});

test('komunikat: KO przy zerowym VIT, TIME przy wyczerpanym zegarze', () => {
  const w = fresh();
  w[H_PHASE] = MatchPhase.KO;

  // Ktoś zszedł do zera → to jest KO, nawet jeśli zegar też akurat dobiegł końca.
  w[H_ROUND_TIMER] = 0;
  w[playerBase(1) + P_VIT] = 0;
  assert.equal(vm.read(w).message, 'KO');

  // Obaj żyją, a zegar na zerze → TIME. To rozróżnienie widzi gracz i musi się
  // zgadzać z warunkiem zwycięstwa (GDD §7) — inaczej HUD tłumaczy inną zasadę
  // niż ta, którą rozstrzyga symulacja.
  const w2 = fresh();
  w2[H_PHASE] = MatchPhase.KO;
  w2[H_ROUND_TIMER] = 0;
  assert.equal(vm.read(w2).message, 'TIME');

  // Zegar jeszcze idzie, ktoś padł → nadal KO.
  const w3 = fresh();
  w3[H_PHASE] = MatchPhase.KO;
  w3[H_ROUND_TIMER] = 30 * TICK_HZ;
  w3[playerBase(0) + P_VIT] = 0;
  assert.equal(vm.read(w3).message, 'KO');
});

test('komunikat: koniec meczu nazywa ZWYCIĘZCĘ, a remis nazywa remisem', () => {
  const w = fresh();
  w[H_PHASE] = MatchPhase.MatchEnd;

  w[H_WINS_P0] = ROUNDS_TO_WIN;
  w[H_WINS_P1] = 0;
  assert.equal(vm.read(w).message, "VOR'KAL WINS");

  w[H_WINS_P0] = 0;
  w[H_WINS_P1] = ROUNDS_TO_WIN;
  assert.equal(vm.read(w).message, 'TZAR-EKH WINS');

  // Podwójne KO daje punkt obu, więc remis jest osiągalny i musi mieć nazwę.
  w[H_WINS_P0] = ROUNDS_TO_WIN;
  w[H_WINS_P1] = ROUNDS_TO_WIN;
  assert.equal(vm.read(w).message, 'DRAW');
});

test('komunikat: pozostałe fazy mają swoje napisy, FIGHT nie ma żadnego', () => {
  const w = fresh();
  w[H_PHASE] = MatchPhase.RoundEnd;
  assert.equal(vm.read(w).message, 'ROUND END');
  w[H_PHASE] = MatchPhase.Excision;
  assert.equal(vm.read(w).message, 'EXCISION');
  // W trakcie walki komunikat MUSI być pusty — napis na środku ekranu w czasie
  // wymiany ciosów zasłania dokładnie to, na co gracz patrzy.
  w[H_PHASE] = MatchPhase.Fight;
  assert.equal(vm.read(w).message, '');
});

// ---------------------------------------------------------------------------
// Licznik rund i zegar
// ---------------------------------------------------------------------------

test('rundy: wins idą z bufora, a nie z liczenia po stronie HUD-u', () => {
  const w = fresh();
  w[H_WINS_P0] = 1;
  w[H_WINS_P1] = 0;
  w[H_ROUND_INDEX] = 1;
  const v = vm.read(w);
  assert.deepEqual(v.wins, [1, 0]);
  assert.equal(v.roundIndex, 1);
});

test('zegar: sekundy zaokrąglają się W GÓRĘ', () => {
  const w = fresh();
  // 1 klatka to nadal „1 s" na wyświetlaczu. Zaokrąglenie w dół pokazałoby 0
  // przez całą ostatnią sekundę rundy, czyli kłamałoby przez 60 klatek.
  w[H_ROUND_TIMER] = 1;
  assert.equal(vm.read(w).roundTimerSeconds, 1);
  w[H_ROUND_TIMER] = TICK_HZ;
  assert.equal(vm.read(w).roundTimerSeconds, 1);
  w[H_ROUND_TIMER] = TICK_HZ + 1;
  assert.equal(vm.read(w).roundTimerSeconds, 2);
  w[H_ROUND_TIMER] = 0;
  assert.equal(vm.read(w).roundTimerSeconds, 0);
});

// ---------------------------------------------------------------------------
// Wskaźnik ADAPT — GDD §5.2 / §5.3, ryzyko 5 z §13
// ---------------------------------------------------------------------------

test('ADAPT: VOR’KAL na arenie domowej ma Δ = 0, czyli A = 1.15 — nie 1.00', () => {
  // Rozbieżność, którą ten test przybija: wzór §5.2 to clamp(1.15 − 0.15·Δ, …),
  // więc Δ = 0 daje GÓRNY kraniec skali, a nie jej środek. „A = 1.00 na arenie
  // domowej" jest intuicją, nie zasadą — 1.00 jest twarde tylko na Null Chamber
  // (§5.3) i wynika z `forceAdaptOne`, a nie z liczenia.
  const a = vm.read(fresh(SLAG, 120)).players[0]?.adapt;
  assert.ok(a !== undefined);
  assert.equal(Number(a.delta.toFixed(4)), 0);
  assert.equal(Number(a.a.toFixed(4)), 1.15);
  assert.equal(a.forced, false);
  for (const ax of a.axes) assert.equal(Number(ax.z.toFixed(4)), 0);
});

test('ADAPT: A z symulacji zgadza się ze wzorem §5.2 policzonym z contentu', () => {
  // To jest test STYKU, nie arytmetyki: `delta` i `aIfOnly` liczy `view-model.ts`
  // we floatach z contentu, a `a` przychodzi z bufora, gdzie symulacja policzyła
  // je w Q16.16. Rozjazd między tymi dwoma drogami to jest dokładnie ta usterka,
  // której wskaźnik z GDD §13 (ryzyko 5) ma NIE mieć — inaczej HUD tłumaczy
  // graczowi liczbę, której gra nie używa.
  const a = vm.read(fresh(SLAG, 120)).players[1]?.adapt;
  assert.ok(a !== undefined);

  assert.ok(a.delta > 0, 'Δ musi być dodatnia poza areną domową');
  assert.equal(Number(a.delta.toFixed(3)), 0.97);

  const fromFormula = 1.15 - 0.15 * a.delta; // §5.2, clamp 0.80..1.15
  assert.ok(
    Math.abs(a.a - fromFormula) < 0.002,
    `A z symulacji ${a.a} vs wzór ${fromFormula}`,
  );
  assert.equal(Number(a.a.toFixed(3)), 1.005);

  assert.equal(a.axes.length, 4);
  assert.deepEqual(
    a.axes.map((x) => x.axis),
    ['G', 'rho', 'lambda', 'T'],
  );
  const shareSum = a.axes.reduce((s, x) => s + x.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-6, `udziały osi sumują się do ${shareSum}`);
});

test('ADAPT: Null Chamber wymusza A = 1.00 i OZNACZA to jako wymuszone', () => {
  const v = vm.read(fresh(NULL_CHAMBER, 120));
  // Regresja: `H_ARENA` trzyma INDEKS rekordu, a `read()` szukał areny po `id`.
  // Null Chamber ma id 7 i indeks 2, więc arena w ogóle się nie znajdowała —
  // HUD gubił jej nazwę, a wskaźnik ADAPT pokazywał Δ = 0 „bo brak areny",
  // co jest nieodróżnialne od „jesteś u siebie". Na arenach o id 0 i 1 błąd
  // był niewidoczny, bo tam indeks równa się identyfikatorowi.
  assert.equal(v.arena?.name, 'Null Chamber');
  assert.equal(v.arena?.id, 7);
  assert.notEqual(v.arena?.index, v.arena?.id);

  for (const p of v.players) {
    assert.equal(p.adapt.a, 1);
    // Rozróżnienie „A = 1, bo jesteś u siebie" od „A = 1, bo tak stanowi arena"
    // jest informacją mechaniczną (GDD §5.3), a nie szczegółem implementacji.
    assert.equal(p.adapt.forced, true);
    assert.equal(p.adapt.delta, 0);
    // Osie zostają wypełnione mimo wymuszenia: gracz ma widzieć, ILE by go
    // ta arena kosztowała, gdyby nie była komorą turniejową.
    assert.equal(p.adapt.axes.length, 4);
  }
});

// ---------------------------------------------------------------------------
// Segmenty morfologii
// ---------------------------------------------------------------------------

test('segmenty: nazwy i komplet idą z contentu, a nie z liczby stałej w HUD-zie', () => {
  const v = vm.read(fresh());
  assert.deepEqual(
    v.players[0]?.segments.map((s) => s.id),
    ['r_gauntlet', 'l_gauntlet', 'carapace', 'legs', 'crest'],
  );
  assert.deepEqual(
    v.players[1]?.segments.map((s) => s.id),
    ['r_scythe', 'l_scythe', 'abdomen', 'legs', 'head'],
  );
  for (const s of v.players[0]?.segments ?? []) {
    assert.equal(s.pct, 1, 'na starcie rundy każdy segment jest pełny');
    assert.equal(s.fractured, false);
    assert.equal(s.severed, false);
  }
});

test('segmenty: fraktura i odrzucenie czytają się z flag, integrity z liczby', () => {
  const w = fresh();
  const b = playerBase(1);
  w[b + P_SEG_INTEGRITY + 3] = Math.floor((w[b + P_SEG_INTEGRITY + 3] ?? 90) / 2);
  w[b + P_SEG_FLAGS + 3] = SegmentFlag.Fractured;
  w[b + P_SEG_FLAGS + 4] = SegmentFlag.Severed;

  const segs = vm.read(w).players[1]?.segments ?? [];
  const legs = segs[3];
  const head = segs[4];
  assert.ok(legs !== undefined && head !== undefined);
  assert.equal(legs.fractured, true);
  assert.ok(Math.abs(legs.pct - 0.5) < 0.02, `legs.pct = ${legs.pct}`);
  assert.equal(head.severed, true);
  // `fractures` to LICZNIK z bufora (`P_FRACTURES`), a nie suma flag segmentów.
  // HUD nie ma prawa go sobie wyprowadzać: symulacja liczy fraktury na potrzeby
  // progu EXCISION (GDD §7.4) i to jej liczba jest tą, która decyduje o rundzie.
  assert.equal(vm.read(w).players[1]?.fractures, 0);
});

// ---------------------------------------------------------------------------
// Arena i tożsamość postaci
// ---------------------------------------------------------------------------

test('arena i postacie: HUD dostaje nazwy z contentu, nie identyfikatory', () => {
  const w = fresh(SLAG);
  const v = vm.read(w);
  assert.equal(v.arena?.name, 'Slag Foundry');
  assert.equal(v.arena?.planet, 'Khaal-9');
  assert.equal(v.players[0]?.name, "VOR'KAL");
  assert.equal(v.players[1]?.name, 'TZAR-EKH');
  assert.equal(w[H_ARENA], SLAG);
});

test('VIT: procent liczy się z maksimum POSTACI, nie ze wspólnej stałej', () => {
  const w = fresh();
  const v0 = vm.read(w).players[0];
  const v1 = vm.read(w).players[1];
  assert.ok(v0 !== undefined && v1 !== undefined);
  // VOR'KAL 1150, TZAR-EKH 900 — gdyby HUD dzielił przez wspólne maksimum,
  // pełny pasek jednej z postaci nie byłby pełny.
  assert.notEqual(v0.vitMax, v1.vitMax);
  assert.equal(v0.vitPct, 1);
  assert.equal(v1.vitPct, 1);

  w[playerBase(0) + P_VIT] = Math.floor(v0.vitMax / 4);
  assert.ok(Math.abs((vm.read(w).players[0]?.vitPct ?? 0) - 0.25) < 0.001);
});
