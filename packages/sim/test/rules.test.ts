// Testy ZASAD GRY — te, których fuzz nie zastąpi.
//
// Fuzz sprawdza POWTARZALNOŚĆ: dwa procesy z tym samym wejściem dają ten sam
// checksum. Nie sprawdza POPRAWNOŚCI: runda może się deterministycznie nigdy
// nie kończyć, formuła obrażeń może deterministycznie liczyć bzdury, a Sever
// Art może deterministycznie nie istnieć. Wszystkie trzy są w fuzzie ZIELONE.
//
// Odniesienie: GDD §3 (format), §4.2–4.3 (morfologia, Adrenaline), §5.2–5.3
// (adaptacja), §6 (formuła obrażeń), §7 (zwycięstwo), §8.2 (karta TZAR-EKH).
//
// Kilka testów ustawia stan wprost (VIT, Integrity) i kilka wywołuje `startMove`
// zamiast klepać wejścia. To jest świadome: doprowadzenie meczu do „przeciwnik
// ma 3 fraktury i 19% VIT" samymi przyciskami trwałoby kilkanaście tysięcy
// klatek i testowałoby przy okazji dwadzieścia innych rzeczy naraz, a test
// formuły obrażeń ma padać na formule, nie na spacingu.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  playerBase,
  STATE_WORDS,
  H_FRAME,
  H_PHASE,
  H_PHASE_TIMER,
  H_ROUND_TIMER,
  H_ROUND_INDEX,
  H_WINS_P0,
  H_WINS_P1,
  H_SLOWMO,
  P_VIT,
  P_VIT_MAX,
  P_STATE,
  P_ADAPT,
  P_ADAPT_A,
  P_HIT_MASK,
  P_MOVE_ID,
  P_MOVE_FRAME,
  P_SURGE,
  P_INPUT_CUR,
  P_INPUT_PREV,
  P_FRACTURES,
  P_ADRENALINE,
  P_SEVER_USED,
  P_EXCISION_READY,
  P_SEG_FLAGS,
  P_SEG_INTEGRITY,
  P_SURGE_STACK_MAX,
  MatchPhase,
  PlayerState,
  SegmentFlag,
  InputBit,
  ROUND_TIME_FRAMES,
  ROUNDS_TO_WIN,
  ADAPT_MAX,
  CH_NATIVE_G,
  CH_NATIVE_RHO,
  CH_NATIVE_LAMBDA,
  CH_NATIVE_T,
  CH_TOL_G,
  CH_TOL_RHO,
  CH_TOL_LAMBDA,
  CH_TOL_T,
  AR_ENV_G,
  AR_ENV_RHO,
  AR_ENV_LAMBDA,
  AR_ENV_T,
} from '@xeno/proto';

import {
  newMatch,
  tick,
  tickN,
  toFight,
  phase,
  pget,
  pset,
  place,
  breakSegments,
  makeInputStream,
  TEST_CHAR_TZAR,
  TEST_CHAR_VORKAL,
  TEST_ARENA_NULL,
  TEST_ARENA_SLAG,
  TEST_ARENA_CANOPY,
  type Match,
} from './helpers.ts';

import { ONE, toFloat } from '../src/fixed.ts';
import { comboScale, COMBO_FREE_HITS } from '../src/combat.ts';
import { rendScale, REND_SCALE_MIN, SEVER_VIT_GAIN, ADRENALINE_STACK_AT } from '../src/morphology.ts';
import { startMove, moveStartup, PREJUMP_FRAMES } from '../src/fsm.ts';
import { charOffOf, INTRO_FRAMES, arenaOff } from '../src/state.ts';
import { moveRecord, charField, arenaField } from '../src/content.ts';
import { KO_FRAMES, ROUND_END_FRAMES, EXCISION_FRAMES } from '../src/round.ts';

// ---------------------------------------------------------------------------
// Indeksy ruchów TZAR-EKHA w zaślepce contentu (kolejność z GDD §8.2).
// ---------------------------------------------------------------------------

const MV_5L = 0;
const MV_5M = 1;
const MV_5H = 2;
const MV_5R = 3;
const MV_2M = 5;
const MV_236M = 8;
const MV_SEVER = 14;

/** Segmenty TZAR-EKHA: 0 R.Kosa · 1 L.Kosa · 2 Odwłok · 3 Nogi · 4 Głowogruź. */
const SEG_RKOSA = 0;
const SEG_NOGI = 3;

// ---------------------------------------------------------------------------
// Pomocniki lokalne
// ---------------------------------------------------------------------------

/** Wymusza ruch z pominięciem rozpoznawania wejścia (testy formuły, nie inputu). */
function forceMove(m: Match, p: number, idx: number): void {
  startMove(m.w, playerBase(p), charOffOf(m.w, p), idx);
}

/**
 * Tyka, aż wymuszony ruch gracza `p` w coś trafi. Zwraca numer klatki ruchu,
 * na której padło trafienie, albo −1, jeśli ruch skończył się whiffem.
 */
function tickUntilHit(m: Match, p: number, limit = 90): number {
  for (let f = 0; f < limit; f++) {
    const frameBefore = pget(m, p, P_MOVE_FRAME);
    tick(m);
    if (pget(m, p, P_HIT_MASK) !== 0) return frameBefore + 1;
    if (pget(m, p, P_STATE) !== PlayerState.Attack) return -1;
  }
  return -1;
}

/** Tyka, aż warunek będzie spełniony. Rzuca, gdy limit minie — brak cichych pass. */
function advanceUntil(m: Match, what: string, pred: (m: Match) => boolean, limit: number): number {
  for (let f = 0; f < limit; f++) {
    if (pred(m)) return f;
    tick(m);
  }
  throw new Error(`${what}: nie nastąpiło w ${limit} klatkach (faza ${phase(m)})`);
}

/** Kończy bieżącą rundę zabiciem gracza `loser` i przewija do następnej fazy. */
function koRound(m: Match, loser: number): void {
  pset(m, loser, P_VIT, 0);
  advanceUntil(m, 'KO', (g) => phase(g) === MatchPhase.KO, 10);
  advanceUntil(
    m,
    'wyjście z KO',
    (g) => phase(g) === MatchPhase.RoundEnd || phase(g) === MatchPhase.MatchEnd,
    KO_FRAMES + 5,
  );
  if (phase(m) === MatchPhase.MatchEnd) return;
  advanceUntil(
    m,
    'rozliczenie rundy',
    (g) => phase(g) !== MatchPhase.RoundEnd,
    ROUND_END_FRAMES + 5,
  );
}

/** Sekwencja wejść 214214 + przycisk, dla gracza patrzącego w prawo. */
const MOTION_214214 = [
  InputBit.Down,
  InputBit.Down | InputBit.Left,
  InputBit.Left,
  InputBit.Down,
  InputBit.Down | InputBit.Left,
  InputBit.Left,
];

/** Wykonuje 214214 + `button` gracza 0 realnymi wejściami. */
function inputSever(m: Match, button: number): void {
  for (const d of MOTION_214214) tick(m, d, 0);
  tick(m, InputBit.Left | button, 0);
}

// ===========================================================================
// 1. Runda faktycznie się kończy
// ===========================================================================

test('runda: neutralne wejście dobija do timeoutu i przechodzi KO → RoundEnd → runda 2', () => {
  const m = newMatch({ seed: 0x10de });
  const intro = toFight(m);
  assert.equal(intro, INTRO_FRAMES, 'intro trwało inaczej niż INTRO_FRAMES');
  assert.equal(m.w[H_ROUND_INDEX] as number, 0);

  // Nikt nikogo nie dotyka — jedyne wyjście z fazy Fight to timeout.
  const toKo = advanceUntil(m, 'timeout rundy', (g) => phase(g) !== MatchPhase.Fight, ROUND_TIME_FRAMES + 120);
  assert.equal(phase(m), MatchPhase.KO, 'timeout nie wszedł w fazę KO');
  assert.equal(m.w[H_ROUND_TIMER] as number, 0, 'timer rundy nie doszedł do zera');
  assert.ok(
    toKo >= ROUND_TIME_FRAMES && toKo <= ROUND_TIME_FRAMES + 2,
    `timeout padł po ${toKo} klatkach, a timer rundy to ${ROUND_TIME_FRAMES}`,
  );

  const toEnd = advanceUntil(m, 'koniec KO', (g) => phase(g) !== MatchPhase.KO, KO_FRAMES + 5);
  assert.equal(phase(m), MatchPhase.RoundEnd);
  assert.equal(toEnd, KO_FRAMES, 'faza KO trwała inaczej niż KO_FRAMES');

  const toNext = advanceUntil(m, 'rozliczenie', (g) => phase(g) !== MatchPhase.RoundEnd, ROUND_END_FRAMES + 5);
  assert.equal(toNext, ROUND_END_FRAMES, 'przerwa między rundami trwała inaczej');

  // Timeout przy równym VIT to remis: punkt dla obu (symetria, patrz round.ts).
  assert.equal(m.w[H_WINS_P0] as number, 1);
  assert.equal(m.w[H_WINS_P1] as number, 1);

  assert.equal(phase(m), MatchPhase.Intro, 'nowa runda nie zaczęła się od intra');
  assert.equal(m.w[H_ROUND_INDEX] as number, 1, 'licznik rund nie ruszył');
  assert.equal(m.w[H_ROUND_TIMER] as number, ROUND_TIME_FRAMES, 'timer nowej rundy nie wrócił na 99 s');
  assert.equal(pget(m, 0, P_VIT), pget(m, 0, P_VIT_MAX), 'VIT nie wrócił na start rundy');
  assert.equal(m.w[H_FRAME] as number, 0, 'licznik klatek nie wyzerował się na nowej rundzie');
});

test('runda: wyzerowane VIT kończy rundę przez KO, a nie czeka na timer', () => {
  const m = newMatch({ seed: 0x11de });
  toFight(m);
  pset(m, 1, P_VIT, 0);

  tick(m);
  assert.equal(phase(m), MatchPhase.KO, 'zerowe VIT nie wywołało KO w tej samej klatce');
  assert.equal(pget(m, 1, P_STATE), PlayerState.Dead, 'przegrany nie został oznaczony jako Dead');
  assert.ok((m.w[H_ROUND_TIMER] as number) > ROUND_TIME_FRAMES - 100, 'KO poszło dopiero po timerze');

  advanceUntil(m, 'RoundEnd', (g) => phase(g) === MatchPhase.RoundEnd, KO_FRAMES + 5);
  advanceUntil(m, 'nowa runda', (g) => phase(g) === MatchPhase.Intro, ROUND_END_FRAMES + 5);
  assert.equal(m.w[H_WINS_P0] as number, 1, 'punkt nie poszedł do żywego gracza');
  assert.equal(m.w[H_WINS_P1] as number, 0);
});

test('runda: ciągły atak też kończy rundę — VIT spada do zera i zapada KO', () => {
  const m = newMatch({ seed: 0x12de });
  toFight(m);
  // Gracz 0 klepie 5M z bliska; gracz 1 stoi. Bez wymuszania stanu — to ma
  // pokazać, że runda kończy się GRĄ, nie tylko ustawieniem VIT z testu.
  //
  // Przycisk musi być PUSZCZANY co drugą klatkę. Ataki wchodzą na zboczu
  // (`pressed = cur & ~prev` w fsm.ts), więc TRZYMANY `M` to jedno 5M i cisza
  // do końca rundy — tak ma być, inaczej trzymanie przycisku byłoby autocombem.
  let guard = 0;
  while (phase(m) === MatchPhase.Fight && guard < ROUND_TIME_FRAMES) {
    place(m, -1.2, 1.2);
    tick(m, guard % 2 === 0 ? InputBit.M : 0, 0);
    guard++;
  }
  assert.equal(phase(m), MatchPhase.KO, `runda nie skończyła się KO (faza ${phase(m)})`);
  assert.equal(pget(m, 1, P_VIT), 0, 'KO padło, a przegrany ma jeszcze VIT');
  assert.ok(guard < ROUND_TIME_FRAMES, 'zabicie przeciwnika zajęło całą rundę');
});

test('runda: żadna sekwencja wejść nie zawiesza fazy — mecz kończy się zawsze', () => {
  // Fuzz pilnuje, żeby dwa procesy liczyły to samo. Ten test pilnuje, żeby to,
  // co liczą, w ogóle kiedyś się skończyło.
  const LIMIT = 30000;
  for (const seed of [1, 0x5eed, 0xbadd1e]) {
    const m = newMatch({ seed });
    const s0 = makeInputStream(seed ^ 0x1111);
    const s1 = makeInputStream(seed ^ 0x2222);

    let streak = 0;
    let streakPhase = phase(m);
    let f = 0;
    for (; f < LIMIT && phase(m) !== MatchPhase.MatchEnd; f++) {
      tick(m, s0(f), s1(f));
      if (phase(m) === streakPhase) streak++;
      else {
        streak = 0;
        streakPhase = phase(m);
      }
      const cap =
        streakPhase === MatchPhase.Fight
          ? ROUND_TIME_FRAMES * 2
          : streakPhase === MatchPhase.Intro
            ? INTRO_FRAMES + 2
            : streakPhase === MatchPhase.KO
              ? KO_FRAMES + 2
              : streakPhase === MatchPhase.Excision
                ? EXCISION_FRAMES + 2
                : ROUND_END_FRAMES + 2;
      assert.ok(streak <= cap, `ziarno ${seed}: faza ${streakPhase} trwa ${streak} klatek (limit ${cap})`);
    }
    assert.equal(phase(m), MatchPhase.MatchEnd, `ziarno ${seed}: mecz nie skończył się w ${LIMIT} klatkach`);
    assert.ok(f < LIMIT);
  }
});

// ===========================================================================
// 2. FT2 (GDD §3)
// ===========================================================================

test('FT2: dwie wygrane rundy kończą mecz fazą MatchEnd', () => {
  const m = newMatch({ seed: 0x2f72 });
  toFight(m);

  koRound(m, 1);
  assert.equal(m.w[H_WINS_P0] as number, 1);
  assert.equal(phase(m), MatchPhase.Intro, 'po pierwszej wygranej mecz już się skończył');

  toFight(m);
  koRound(m, 1);

  assert.equal(m.w[H_WINS_P0] as number, ROUNDS_TO_WIN);
  assert.equal(phase(m), MatchPhase.MatchEnd, 'FT2 nie zakończyło meczu');
  assert.equal(m.w[H_SLOWMO] as number, ONE, 'MatchEnd zostawił spowolnienie symulacji');
});

test('FT2: po MatchEnd tick() nie zmienia już nic poza licznikiem klatek i wejściem', () => {
  const m = newMatch({ seed: 0x2f73 });
  toFight(m);
  koRound(m, 1);
  toFight(m);
  koRound(m, 1);
  assert.equal(phase(m), MatchPhase.MatchEnd);

  const before = Int32Array.from(m.w);
  const s0 = makeInputStream(0x777);
  for (let f = 0; f < 300; f++) tick(m, s0(f), s0(f + 7));

  // H_FRAME rośnie dalej (netcode potrzebuje monotonicznego licznika), a wejścia
  // są zapisywane w każdej fazie — patrz kolejność kroków w index.ts. Cała
  // reszta stanu musi być bit w bit ta sama.
  const skip = new Set<number>([
    H_FRAME,
    playerBase(0) + P_INPUT_CUR,
    playerBase(0) + P_INPUT_PREV,
    playerBase(1) + P_INPUT_CUR,
    playerBase(1) + P_INPUT_PREV,
  ]);
  for (let i = 0; i < STATE_WORDS; i++) {
    if (skip.has(i)) continue;
    assert.equal(m.w[i] as number, before[i] as number, `słowo ${i} zmieniło się po MatchEnd`);
  }
  assert.equal((m.w[H_FRAME] as number) - (before[H_FRAME] as number), 300);
});

// ===========================================================================
// 3. Formuła obrażeń — GDD §6
// ===========================================================================

test('formuła: BnB TZAR-EKHA 2M > 5M > 236M mieści się w widełkach GDD §8.2', () => {
  const m = newMatch({ seed: 0x6d0f });
  toFight(m);

  const vit0 = pget(m, 1, P_VIT);
  const seg0: number[] = [];
  for (let s = 0; s < 5; s++) seg0.push(pget(m, 1, P_SEG_INTEGRITY + s));

  const perHit: number[] = [];
  for (const idx of [MV_2M, MV_5M, MV_236M]) {
    const v = pget(m, 1, P_VIT);
    place(m, -1.0, 1.0);
    forceMove(m, 0, idx);
    const at = tickUntilHit(m, 0);
    assert.ok(at > 0, `ruch ${idx} nie trafił`);
    perHit.push(v - pget(m, 1, P_VIT));
  }

  const total = perHit.reduce((a, b) => a + b, 0);
  assert.equal(pget(m, 0, 17 /* P_COMBO_HITS */), 3, 'BnB nie policzyło się jako jedno combo');

  // GDD §8.2 podaje 148. Symulacja obcina KAŻDE trafienie osobno (reguła
  // „zawsze w stronę zera"), GDD sumuje przed mnożeniem przez defense — stąd
  // dopuszczalna jest różnica rzędu jednego punktu na trafienie.
  assert.ok(
    total >= 140 && total <= 156,
    `BnB zadało ${total} obrażeń (${perHit.join(' + ')}), GDD §8.2 mówi 148`,
  );

  // Pierwsze trzy trafienia nie skalują się (S(n) = 1 dla n ≤ 3), więc każdy
  // człon to D_base · P_start(2M) · M_def, bez żadnego dodatkowego mnożnika.
  const proration = 0.8; // starter 2M
  const defense = 1.06; // TZAR-EKH
  const base = [50, 55, 70];
  for (let i = 0; i < 3; i++) {
    const expect = Math.floor((base[i] as number) * proration * defense);
    assert.ok(
      Math.abs((perHit[i] as number) - expect) <= 1,
      `trafienie ${i + 1}: ${perHit[i]} zamiast ~${expect}`,
    );
  }

  let rend = 0;
  for (let s = 0; s < 5; s++) rend += (seg0[s] as number) - pget(m, 1, P_SEG_INTEGRITY + s);
  // Rend BnB liczony z danych GDD §8.2: 8 · 1.0 + 4 · 0.9 + 10 · 0.81 = 19.
  // GDD podaje 14 — patrz raport wątku, to jest niezgodność SAMEGO GDD z jego
  // własną tabelą ruchów, nie symulacji ze wzorem.
  assert.equal(rend, 19, 'Rend BnB rozjechał się z krzywą max(0.5, 0.9^(n−1))');
  assert.ok(vit0 - pget(m, 1, P_VIT) === total);
});

test('formuła: S(n) rusza od CZWARTEGO trafienia, nie wcześniej', () => {
  assert.equal(COMBO_FREE_HITS, 3, 'GDD §6: pierwsze trzy trafienia bez skalowania');
  assert.equal(comboScale(1), ONE);
  assert.equal(comboScale(2), ONE);
  assert.equal(comboScale(3), ONE);
  assert.ok(comboScale(4) < ONE, 'czwarte trafienie nie zostało przeskalowane');
  assert.ok(Math.abs(toFloat(comboScale(4)) - 0.92) < 0.001);
  assert.ok(Math.abs(toFloat(comboScale(5)) - 0.92 * 0.92) < 0.001);
  for (let n = 1; n < 60; n++) assert.ok(comboScale(n + 1) <= comboScale(n), `S(n) rośnie na n = ${n}`);
  assert.ok(toFloat(comboScale(200)) >= 0.099, 'S(n) zeszło poniżej podłogi 0.10');
  assert.ok(toFloat(comboScale(200)) <= 0.101);

  // …i to samo w prawdziwym combie: cztery razy ten sam ruch, więc jedyną
  // zmienną jest S(n).
  const m = newMatch({ seed: 0x5c41 });
  toFight(m);
  const dmg: number[] = [];
  for (let i = 0; i < 4; i++) {
    const v = pget(m, 1, P_VIT);
    place(m, -1.0, 1.0);
    forceMove(m, 0, MV_5M);
    assert.ok(tickUntilHit(m, 0) > 0, `trafienie ${i + 1} nie doszło`);
    assert.equal(pget(m, 0, 17 /* P_COMBO_HITS */), i + 1, 'combo się zerwało');
    dmg.push(v - pget(m, 1, P_VIT));
  }
  assert.equal(dmg[0], dmg[1], 'drugie trafienie zostało przeskalowane');
  assert.equal(dmg[1], dmg[2], 'trzecie trafienie zostało przeskalowane');
  assert.ok((dmg[3] as number) < (dmg[2] as number), 'czwarte trafienie NIE zostało przeskalowane');
});

test('formuła: Rend ma własną krzywą max(0.5, 0.9^(n−1)) — GDD §6', () => {
  assert.equal(rendScale(1), ONE);
  assert.ok(Math.abs(toFloat(rendScale(2)) - 0.9) < 0.001, 'drugie trafienie nie skaluje Rendu');
  assert.ok(Math.abs(toFloat(rendScale(3)) - 0.81) < 0.001);
  for (let n = 1; n < 60; n++) assert.ok(rendScale(n + 1) <= rendScale(n), `R(n) rośnie na n = ${n}`);
  assert.equal(rendScale(40), REND_SCALE_MIN, 'Rend nie wysycił się na 0.5');
  assert.ok(Math.abs(toFloat(REND_SCALE_MIN) - 0.5) < 0.001);
});

test('formuła: długie combo nie jest optymalne jednocześnie pod VIT i pod Rend', () => {
  // To jest cała pointa rozdzielenia krzywych (GDD §6). Mierzalnie znaczy ona
  // tyle: przy krótkim combie karany jest Rend, a VIT nie, a przy długim jest
  // odwrotnie. Gdyby obie krzywe były tą samą funkcją, obu warunków nie dałoby
  // się spełnić naraz.
  for (let n = 2; n <= COMBO_FREE_HITS; n++) {
    assert.equal(comboScale(n), ONE, `S(${n}) już skaluje`);
    assert.ok(rendScale(n) < ONE, `R(${n}) jeszcze nie skaluje — krzywe są tą samą funkcją`);
  }

  let crossover = -1;
  for (let n = COMBO_FREE_HITS + 1; n <= 40; n++) {
    if (comboScale(n) < rendScale(n)) {
      crossover = n;
      break;
    }
  }
  assert.ok(crossover > 0, 'krzywa VIT nigdy nie schodzi poniżej krzywej Rendu — brak wyboru ścieżki');
  assert.ok(crossover >= 8, `punkt przecięcia wypadł na ${crossover} — za wcześnie, żeby był wyborem`);
});

// ===========================================================================
// 4. Fraktura zmienia movelistę — GDD §4.2
// ===========================================================================

test('fraktura: ruch ze zbitego segmentu ma −25% dmg i +2f startupu', () => {
  const measure = (fracture: boolean): { dmg: number; at: number; startup: number } => {
    const m = newMatch({ seed: 0x4a2 });
    toFight(m);
    if (fracture) {
      breakSegments(m, 0, SEG_RKOSA + 1); // 5M wychodzi z segmentu 0 (R.Kosa)
      tick(m);
      assert.ok(pget(m, 0, P_FRACTURES) >= 1, 'segment nie sfrakturował się');
    }
    place(m, -1.0, 1.0);
    const v = pget(m, 1, P_VIT);
    const mo = moveRecord(charOffOf(m.w, 0), MV_5M);
    const startup = moveStartup(m.w, playerBase(0), mo);
    forceMove(m, 0, MV_5M);
    const at = tickUntilHit(m, 0);
    return { dmg: v - pget(m, 1, P_VIT), at, startup };
  };

  const full = measure(false);
  const broken = measure(true);

  assert.ok(full.at > 0 && broken.at > 0, 'jeden z wariantów w ogóle nie trafił');
  assert.equal(broken.startup - full.startup, 2, 'fraktura nie dołożyła +2f startupu');
  assert.equal(broken.at - full.at, 2, 'hitboxy nie przesunęły się razem ze startupem');

  const ratio = broken.dmg / full.dmg;
  assert.ok(
    Math.abs(ratio - 0.75) <= 0.02,
    `fraktura dała mnożnik ${ratio.toFixed(3)} zamiast 0.75 (${broken.dmg} / ${full.dmg})`,
  );
});

test('fraktura: dotyka WYŁĄCZNIE ruchów z tego segmentu, a kary są z contentu', () => {
  const m = newMatch({ seed: 0x4a3 });
  toFight(m);
  place(m, -1.0, 1.0);
  const v0 = pget(m, 1, P_VIT);
  forceMove(m, 0, MV_5R); // 5R Scythe Sweep — segment 1 (L.Kosa)
  assert.ok(tickUntilHit(m, 0) > 0);
  const clean = v0 - pget(m, 1, P_VIT);

  const n = newMatch({ seed: 0x4a3 });
  toFight(n);
  breakSegments(n, 0, SEG_RKOSA + 1); // psujemy segment 0, 5R go NIE używa
  tick(n);
  place(n, -1.0, 1.0);
  const v1 = pget(n, 1, P_VIT);
  forceMove(n, 0, MV_5R);
  assert.ok(tickUntilHit(n, 0) > 0);
  assert.equal(v1 - pget(n, 1, P_VIT), clean, 'fraktura obcięła obrażenia obcego segmentu');

  // Nogi (segment 3) mają w contencie walkPenalty 0.2 — kara ma wyjść z danych,
  // nie z liczby wpisanej w symulacji.
  const g = newMatch({ seed: 0x4a4 });
  toFight(g);
  place(g, -6, 6);
  tickN(g, 1, InputBit.Right, 0);
  const x0 = pget(g, 0, 0 /* P_POS_X */);
  tickN(g, 10, InputBit.Right, 0);
  const fast = pget(g, 0, 0) - x0;

  const h = newMatch({ seed: 0x4a4 });
  toFight(h);
  for (let s = 0; s <= SEG_NOGI; s++) pset(h, 0, P_SEG_INTEGRITY + s, s === SEG_NOGI ? 0 : pget(h, 0, P_SEG_INTEGRITY + s));
  tick(h);
  place(h, -6, 6);
  tickN(h, 1, InputBit.Right, 0);
  const y0 = pget(h, 0, 0);
  tickN(h, 10, InputBit.Right, 0);
  const slow = pget(h, 0, 0) - y0;

  assert.ok(slow < fast, 'fraktura Nóg nie zabrała prędkości chodzenia');
  assert.ok(
    Math.abs(slow / fast - 0.8) <= 0.02,
    `walk speed po frakturze Nóg to ${(slow / fast).toFixed(3)} zamiast 0.80`,
  );
});

// ===========================================================================
// 5. Adaptacja planetarna — GDD §5.2 i §5.3
// ===========================================================================

/** Referencja zmiennoprzecinkowa wzoru z GDD §5.2 — liczona z tego samego contentu. */
function adaptReference(m: Match, p: number): number {
  const co = charOffOf(m.w, p);
  const ao = arenaOff(m.w);
  const axis = (env: number, nat: number, tol: number): number => {
    const t = toFloat(charField(co, tol));
    if (t <= 0) return 16;
    return Math.abs(toFloat(arenaField(ao, env)) - toFloat(charField(co, nat))) / t;
  };
  const zg = axis(AR_ENV_G, CH_NATIVE_G, CH_TOL_G);
  const zr = axis(AR_ENV_RHO, CH_NATIVE_RHO, CH_TOL_RHO);
  const zl = axis(AR_ENV_LAMBDA, CH_NATIVE_LAMBDA, CH_TOL_LAMBDA);
  const zt = axis(AR_ENV_T, CH_NATIVE_T, CH_TOL_T);
  const delta = Math.sqrt(0.35 * zg * zg + 0.25 * zr * zr + 0.15 * zl * zl + 0.25 * zt * zt);
  return Math.min(1.15, Math.max(0.8, 1.15 - 0.15 * delta));
}

test('adaptacja: Null Chamber daje A = 1.00 co do bitu (GDD §5.3)', () => {
  const m = newMatch({ arena: TEST_ARENA_NULL });
  toFight(m);
  tickN(m, 5);
  for (const p of [0, 1]) {
    assert.equal(pget(m, p, P_ADAPT_A), ONE, `gracz ${p}: A ≠ 1.00 na Null Chamber`);
    assert.equal(pget(m, p, P_ADAPT), 0, 'ADAPT ładuje się na arenie neutralnej');
  }
});

test('adaptacja: na obcej arenie A liczy się ze wzoru §5.2 i schodzi poniżej 1.00', () => {
  // VOR'KAL (natywne G 2.4) na arenie o G 0.4 — to jest przykład z GDD §5.2.
  const m = newMatch({ arena: TEST_ARENA_CANOPY, chars: [TEST_CHAR_VORKAL, TEST_CHAR_VORKAL] });
  toFight(m);
  tickN(m, 5);
  const a = toFloat(pget(m, 0, P_ADAPT_A));
  assert.ok(a < 1.0, `VOR'KAL na arenie o G 0.4 dostał A = ${a.toFixed(4)} — brak kary za obce środowisko`);
  assert.ok(
    Math.abs(a - adaptReference(m, 0)) < 0.001,
    `A = ${a.toFixed(5)} rozjechało się z referencją zmiennoprzecinkową ${adaptReference(m, 0).toFixed(5)}`,
  );

  // ADAPT ładuje się TYLKO na wrogim środowisku (GDD §4.5) — tu więc rośnie.
  //
  // Okno musi być LICZONE, nie zgadnięte. Tempo z GDD §4.5 to `(1 − A) · 1.8/s`,
  // a `P_ADAPT` jest całkowite, więc przy A = 0.963 jeden punkt narasta przez
  // ~905 klatek. Poprzednia wersja testu tykała 120 klatek i sprawdzała
  // `> before` — to jest 0.13 punktu, czyli zero po obcięciu. Test padał na
  // własnej arytmetyce, a nie na symulacji.
  const CHARGE_FRAMES = 1800; // 30 s
  const before = pget(m, 0, P_ADAPT);
  tickN(m, CHARGE_FRAMES);
  const gained = pget(m, 0, P_ADAPT) - before;
  assert.ok(gained > 0, `ADAPT nie ładuje się mimo A = ${a.toFixed(4)} < 1.00`);
  assert.ok(pget(m, 0, P_ADAPT) <= ADAPT_MAX);

  // …i ładuje się DOKŁADNIE tempem z GDD §4.5. Tolerancja 1 punktu pokrywa
  // obcięcie przyrostu do zera w każdej z 1800 klatek.
  const expected = Math.floor((CHARGE_FRAMES * (1 - a) * 1.8) / 60);
  assert.ok(
    Math.abs(gained - expected) <= 1,
    `ADAPT urósł o ${gained} w ${CHARGE_FRAMES} klatkach, a tempo (1 − ${a.toFixed(4)}) · 1.8/s daje ${expected}`,
  );

  // Ta sama arena, ale postać u siebie w domu: A ≥ 1.00 i ADAPT stoi.
  const home = newMatch({ arena: TEST_ARENA_SLAG, chars: [TEST_CHAR_VORKAL, TEST_CHAR_VORKAL] });
  toFight(home);
  tickN(home, 120);
  assert.ok(pget(home, 0, P_ADAPT_A) >= ONE, 'postać na własnej planecie dostała karę');
  assert.equal(pget(home, 0, P_ADAPT), 0, 'ADAPT ładuje się na przyjaznym środowisku');
});

test('adaptacja: forceAdaptOne wymusza 1.00 niezależnie od areny (GDD §5.3)', () => {
  for (const arena of [TEST_ARENA_NULL, TEST_ARENA_SLAG, TEST_ARENA_CANOPY]) {
    for (const chars of [
      [TEST_CHAR_TZAR, TEST_CHAR_TZAR],
      [TEST_CHAR_VORKAL, TEST_CHAR_VORKAL],
    ] as [number, number][]) {
      const m = newMatch({ arena, chars, nullAdapt: true });
      toFight(m);
      tickN(m, 60);
      for (const p of [0, 1]) {
        assert.equal(pget(m, p, P_ADAPT_A), ONE, `arena ${arena}, gracz ${p}: nullAdapt nie wymusił A = 1.00`);
        assert.equal(pget(m, p, P_ADAPT), 0);
      }
    }
  }

  // …a bez flagi turniejowej arena ma znaczenie — inaczej test wyżej niczego
  // nie dowodzi.
  const casual = newMatch({ arena: TEST_ARENA_CANOPY, chars: [TEST_CHAR_VORKAL, TEST_CHAR_VORKAL] });
  toFight(casual);
  tickN(casual, 5);
  assert.notEqual(pget(casual, 0, P_ADAPT_A), ONE, 'arena nie wpływa na A nawet bez trybu turniejowego');
});

// ===========================================================================
// 6. EXCISION — GDD §7.4
// ===========================================================================

test('EXCISION: gotowość zapada dokładnie przy ≥3 frakturach I VIT < 20%', () => {
  const setup = (fractures: number, vit: number): number => {
    const m = newMatch({ seed: 0x3c15 });
    toFight(m);
    breakSegments(m, 1, fractures);
    pset(m, 1, P_VIT, vit);
    tick(m);
    assert.equal(pget(m, 1, P_FRACTURES), fractures, 'fraktury nie zapadły');
    return pget(m, 0, P_EXCISION_READY);
  };

  const max = 900; // TZAR-EKH, GDD §8.2
  assert.equal(setup(0, 100), 0, 'EXCISION gotowe bez fraktur');
  assert.equal(setup(2, 100), 0, 'EXCISION gotowe przy DWÓCH frakturach');
  assert.equal(setup(3, max), 0, 'EXCISION gotowe przy pełnym VIT');
  assert.equal(setup(3, Math.floor(max / 4)), 0, 'EXCISION gotowe przy 25% VIT');
  assert.equal(setup(3, Math.floor(max / 5)), 0, 'EXCISION gotowe dokładnie na progu 20% (ma być ostro <)');
  assert.equal(setup(3, Math.floor(max / 5) - 1, ), 1, 'EXCISION nie zapaliło się tuż pod progiem 20%');
  assert.equal(setup(4, 1), 1, 'EXCISION nie zapaliło się przy czterech frakturach i 1 VIT');
});

test('EXCISION: `H` z bliska przy gotowości kończy rundę fazą Excision, nie zwykłym KO', () => {
  const m = newMatch({ seed: 0x3c16 });
  toFight(m);
  breakSegments(m, 1, 3);
  pset(m, 1, P_VIT, 150); // < 20% z 900
  tick(m);
  assert.equal(pget(m, 0, P_EXCISION_READY), 1);

  place(m, -1.0, 1.0);
  forceMove(m, 0, MV_5H); // 5H Cleave — przycisk H
  assert.ok(tickUntilHit(m, 0) > 0, '5H nie trafiło');

  assert.equal(pget(m, 1, P_VIT), 0, 'EXCISION nie wyzerowało VIT ofiary');
  assert.equal(phase(m), MatchPhase.Excision, 'trafienie nie weszło w fazę Excision');
  assert.ok((m.w[H_SLOWMO] as number) < ONE, 'Excision nie zwolniło symulacji');

  advanceUntil(m, 'koniec Excision', (g) => phase(g) === MatchPhase.RoundEnd, EXCISION_FRAMES + 5);
  assert.equal(m.w[H_SLOWMO] as number, ONE, 'spowolnienie zostało po fazie Excision');
  advanceUntil(m, 'rozliczenie', (g) => phase(g) !== MatchPhase.RoundEnd, ROUND_END_FRAMES + 5);
  assert.equal(m.w[H_WINS_P0] as number, 1, 'EXCISION nie przyznało punktu za rundę');
  assert.equal(m.w[H_WINS_P1] as number, 0);
});

// ===========================================================================
// 7. Sever Art — GDD §4.3 i §8.2
// ===========================================================================

test('Sever Art: 214214 R przy ≥1 frakturze odrzuca segment i oddaje +180 VIT', () => {
  const m = newMatch({ seed: 0x5e7e });
  toFight(m);
  place(m, -6, 6);
  breakSegments(m, 0, 1);
  tick(m);
  assert.equal(pget(m, 0, P_FRACTURES), 1);

  pset(m, 0, P_VIT, 400);
  inputSever(m, InputBit.R);
  assert.equal(pget(m, 0, P_MOVE_ID), MV_SEVER, 'Sever: Molt nie wystartował z 214214 R');
  assert.equal(pget(m, 0, P_SEVER_USED), 1, 'zużycie Severa nie zostało zapisane');

  advanceUntil(
    m,
    'efekt Severa',
    (g) => (pget(g, 0, P_SEG_FLAGS + SEG_RKOSA) & SegmentFlag.Severed) !== 0,
    20,
  );
  assert.equal(pget(m, 0, P_VIT), 400 + SEVER_VIT_GAIN, 'Sever nie oddał +180 VIT');
  assert.equal(
    pget(m, 0, P_SEG_FLAGS + SEG_RKOSA) & SegmentFlag.Fractured,
    SegmentFlag.Fractured,
    'Sever skasował frakturę — Adrenaline przestałaby być monotoniczna',
  );
  assert.equal(pget(m, 0, P_FRACTURES), 1, 'liczba fraktur spadła po odrzuceniu segmentu');
  assert.equal(pget(m, 0, P_ADRENALINE), 1, 'Adrenaline zabrała stack po odrzuceniu segmentu');

  // +180 VIT to leczenie, nie podniesienie maksimum.
  const full = newMatch({ seed: 0x5e7f });
  toFight(full);
  place(full, -6, 6);
  breakSegments(full, 0, 1);
  tick(full);
  inputSever(full, InputBit.R);
  advanceUntil(full, 'efekt Severa', (g) => (pget(g, 0, P_SEG_FLAGS) & SegmentFlag.Severed) !== 0, 20);
  assert.equal(pget(full, 0, P_VIT), pget(full, 0, P_VIT_MAX), 'Sever przebił maksimum VIT');
});

test('Sever Art: bez fraktury nie wychodzi, a z frakturą tylko RAZ na rundę', () => {
  const m = newMatch({ seed: 0x5e80 });
  toFight(m);
  place(m, -6, 6);
  inputSever(m, InputBit.R);
  assert.notEqual(pget(m, 0, P_MOVE_ID), MV_SEVER, 'Sever wyszedł bez ani jednej fraktury');
  assert.equal(pget(m, 0, P_SEVER_USED), 0);
  tickN(m, 60);

  breakSegments(m, 0, 1);
  tick(m);
  inputSever(m, InputBit.R);
  assert.equal(pget(m, 0, P_MOVE_ID), MV_SEVER, 'Sever nie wyszedł mimo fraktury');
  advanceUntil(m, 'efekt Severa', (g) => (pget(g, 0, P_SEG_FLAGS) & SegmentFlag.Severed) !== 0, 20);
  tickN(m, 60);

  inputSever(m, InputBit.R);
  assert.notEqual(pget(m, 0, P_MOVE_ID), MV_SEVER, 'Sever wyszedł drugi raz w tej samej rundzie');

  // Druga fraktura też nie odblokowuje drugiego użycia w tej samej rundzie.
  breakSegments(m, 0, 2);
  tickN(m, 2);
  assert.equal(pget(m, 0, P_FRACTURES), 2);
  inputSever(m, InputBit.R);
  assert.notEqual(pget(m, 0, P_MOVE_ID), MV_SEVER, 'druga fraktura odblokowała drugi Sever w rundzie');
});

test('Sever Art: odrzucenie gasi debuffy segmentu, ale nie fraktury (GDD §4.3 vs §8.2)', () => {
  // Prędkość chodzenia z fraktury Nóg (segment 3) — mierzalny debuff.
  const walkOver = (m: Match, frames: number): number => {
    place(m, -6, 6);
    tickN(m, 1, InputBit.Right, 0);
    const x = pget(m, 0, 0 /* P_POS_X */);
    tickN(m, frames, InputBit.Right, 0);
    return pget(m, 0, 0) - x;
  };

  const m = newMatch({ seed: 0x5e81 });
  toFight(m);
  const clean = walkOver(m, 10);

  // Zbijamy WYŁĄCZNIE Nogi, żeby to one były pierwszym (i jedynym) celem Severa.
  pset(m, 0, P_SEG_INTEGRITY + SEG_NOGI, 0);
  tick(m);
  assert.equal(pget(m, 0, P_FRACTURES), 1);
  const lame = walkOver(m, 10);
  assert.ok(lame < clean, 'fraktura Nóg nie spowolniła chodzenia');

  // Ruch z Nóg (2M) też ma być osłabiony…
  place(m, -1.0, 1.0);
  const v = pget(m, 1, P_VIT);
  const moBroken = moveStartup(m.w, playerBase(0), moveRecord(charOffOf(m.w, 0), MV_2M));
  forceMove(m, 0, MV_2M);
  assert.ok(tickUntilHit(m, 0) > 0);
  const dmgBroken = v - pget(m, 1, P_VIT);
  tickN(m, 60);

  // …a po odrzuceniu segmentu obie kary mają zniknąć.
  place(m, -6, 6);
  inputSever(m, InputBit.R);
  advanceUntil(m, 'efekt Severa', (g) => (pget(g, 0, P_SEG_FLAGS + SEG_NOGI) & SegmentFlag.Severed) !== 0, 20);
  tickN(m, 40);

  assert.equal(walkOver(m, 10), clean, 'odrzucony segment nadal zabiera walk speed');

  place(m, -1.0, 1.0);
  const v2 = pget(m, 1, P_VIT);
  const moSevered = moveStartup(m.w, playerBase(0), moveRecord(charOffOf(m.w, 0), MV_2M));
  forceMove(m, 0, MV_2M);
  assert.ok(tickUntilHit(m, 0) > 0);
  const dmgSevered = v2 - pget(m, 1, P_VIT);

  assert.equal(moBroken - moSevered, 2, 'odrzucenie nie zdjęło +2f startupu');
  assert.ok(dmgSevered > dmgBroken, 'odrzucenie nie zdjęło kary −25% obrażeń');

  // Adrenaline zostaje: fraktura się liczy dalej (GDD §4.3 „permanentnie na mecz").
  assert.equal(pget(m, 0, P_FRACTURES), 1);
  assert.equal(pget(m, 0, P_SEG_INTEGRITY + SEG_NOGI), 0, 'odrzucony segment odzyskał Integrity');
});

test('Sever Art: odrzucenie przeżywa rundę, a prawo do użycia wraca', () => {
  const m = newMatch({ seed: 0x5e82 });
  toFight(m);
  place(m, -6, 6);
  breakSegments(m, 0, 2); // dwie fraktury: R.Kosa i L.Kosa
  tick(m);
  assert.equal(pget(m, 0, P_SURGE_STACK_MAX), 4, `GDD §4.3: ${ADRENALINE_STACK_AT} fraktury podnoszą cap do 4`);

  inputSever(m, InputBit.R);
  advanceUntil(m, 'efekt Severa', (g) => (pget(g, 0, P_SEG_FLAGS) & SegmentFlag.Severed) !== 0, 20);
  assert.equal(pget(m, 0, P_SEG_FLAGS + 0) & SegmentFlag.Severed, SegmentFlag.Severed);
  assert.equal(pget(m, 0, P_SEG_FLAGS + 1) & SegmentFlag.Severed, 0, 'Sever odrzucił dwa segmenty naraz');

  koRound(m, 1);
  toFight(m);

  assert.equal(pget(m, 0, P_SEVER_USED), 0, 'prawo do Severa nie wróciło w nowej rundzie');
  assert.equal(
    pget(m, 0, P_SEG_FLAGS + 0) & (SegmentFlag.Fractured | SegmentFlag.Severed),
    SegmentFlag.Fractured | SegmentFlag.Severed,
    'odrzucenie nie przeżyło rundy',
  );
  assert.equal(pget(m, 0, P_SEG_INTEGRITY + 0), 0, 'odrzucony segment zregenerował Integrity między rundami');
  assert.equal(pget(m, 0, P_FRACTURES), 2, 'fraktury nie przeżyły rundy');

  // Drugi Sever w nowej rundzie bierze KOLEJNY sfrakturowany segment.
  place(m, -6, 6);
  inputSever(m, InputBit.R);
  advanceUntil(m, 'efekt Severa', (g) => (pget(g, 0, P_SEG_FLAGS + 1) & SegmentFlag.Severed) !== 0, 20);
  assert.equal(pget(m, 0, P_SEG_FLAGS + 1) & SegmentFlag.Severed, SegmentFlag.Severed);
});

// ===========================================================================
// 8. Regresja wejścia: motion 214 kontra podwójne tapnięcie tyłu
// ===========================================================================

test('wejście: 214 nie zamienia się w backdash, a podwójne tapnięcie nadal daje dash', () => {
  // Znaleziony przy testowaniu Severa: okno double-tapa uzbrajało się na
  // przekątnej 1, więc 214 (Blade Guard, Silent Step) i 214214 (Sever: Molt)
  // wywoływały backdash na trzeciej klatce sekwencji i ruch nigdy nie wychodził.
  const m = newMatch({ seed: 0x214 });
  toFight(m);
  place(m, -6, 6);
  for (const d of [InputBit.Down, InputBit.Down | InputBit.Left, InputBit.Left]) {
    tick(m, d, 0);
    assert.notEqual(pget(m, 0, P_STATE), PlayerState.Backdash, 'motion 214 wywołał backdash');
  }
  tick(m, InputBit.Left | InputBit.M, 0); // 214M Blade Guard
  assert.equal(pget(m, 0, P_STATE), PlayerState.Attack, '214M nie wystartował');
  assert.equal(pget(m, 0, P_MOVE_ID), 9, '214M wywołał inny ruch niż Blade Guard');

  const back = newMatch({ seed: 0x215 });
  toFight(back);
  place(back, -6, 6);
  tick(back, InputBit.Left, 0);
  tick(back, 0, 0);
  tick(back, InputBit.Left, 0);
  assert.equal(pget(back, 0, P_STATE), PlayerState.Backdash, 'podwójne tapnięcie tyłu nie daje backdasha');

  const fwd = newMatch({ seed: 0x216 });
  toFight(fwd);
  place(fwd, -6, 6);
  tick(fwd, InputBit.Right, 0);
  tick(fwd, 0, 0);
  tick(fwd, InputBit.Right, 0);
  assert.equal(pget(fwd, 0, P_STATE), PlayerState.DashFwd, 'podwójne tapnięcie przodu nie daje dasha');

  // 236 też ma zostać motionem, nie dashem: przekątna kasuje uzbrojone okno.
  const qcf = newMatch({ seed: 0x236 });
  toFight(qcf);
  place(qcf, -6, 6);
  for (const d of [InputBit.Down, InputBit.Down | InputBit.Right, InputBit.Right]) {
    tick(qcf, d, 0);
    assert.notEqual(pget(qcf, 0, P_STATE), PlayerState.DashFwd, 'motion 236 wywołał dash');
  }
  tick(qcf, InputBit.Right | InputBit.M, 0); // 236M Mantis Lunge
  assert.equal(pget(qcf, 0, P_MOVE_ID), MV_236M, '236M nie wyszedł');

  assert.equal(PREJUMP_FRAMES, 4, 'GDD §3.1: pre-jump ma 4 klatki');
});
