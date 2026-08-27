// Testy strony ODCZYTOWEJ (`SimRead`) — a właściwie jednego pytania:
//
//   czy `boxes()` pokazuje TE SAME pudełka, na które reaguje `combat.ts`?
//
// Bez tego testu overlay treningowy jest ozdobą. `docs/05-RENDER.md` §8 chce
// pudełek „z bufora symulacji, nie z pozy" właśnie po to, żeby rozjazd między
// grafiką a walką był widoczny gołym okiem — a druga implementacja tych samych
// pudełek (jak `collectBoxes()` w `apps/client/src/greybox.ts`) ten rozjazd
// UKRYWA: obie strony liczą osobno, więc zawsze zgadzają się ze sobą i nigdy
// z symulacją.
//
// METODA. Trafienie rozstrzyga się w kroku 8 ticku, a `boxes()` czytamy PO
// ticku. Żeby porównanie było uczciwe, każdy scenariusz sprawdza najpierw, że
// geometria nie zmieniła się między rozstrzygnięciem a odczytem:
//
//   * pozycje i facing obu graczy są takie same przed i po ticku (nikt się nie
//     ruszył — knockback ustawia PRĘDKOŚĆ, pozycja idzie dopiero w następnym),
//   * atakujący nadal jest w Attack z tym samym `P_MOVE_ID` (klatkę ruchu
//     podbija FSM w kroku 5, czyli przed walką, i nic po walce jej nie rusza),
//   * broniący nie ma aktywnego ruchu ani przed, ani po (żadnych nadpisań
//     hurtboxa, które trafienie mogłoby skasować).
//
// Przy tych warunkach pudełka odczytane po ticku są co do bitu tymi, po których
// chodziło `detect()`.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  playerBase,
  BoxKind,
  MatchPhase,
  PlayerState,
  StateFlag,
  MV_HITBOX_COUNT,
  InputBit,
  P_PUSH_W,
  P_PUSH_H,
  P_POS_X,
  P_POS_Y,
  P_FACING,
  P_STATE,
  P_STATE_FLAGS,
  P_MOVE_ID,
  P_HIT_MASK,
  P_VIT,
  P_VIT_MAX,
  P_LAST_HIT_SEG,
  P_COMBO_HITS,
  P_SEG_INTEGRITY,
  P_SEG_FLAGS,
  H_FRAME,
  type BoxList,
  type SimRead,
  type SimState,
} from '@xeno/proto';

import { newMatch, tick, toFight, pget, pset, place, type Match } from './helpers.ts';
import { createRead, createBoxList } from '../src/index.ts';
import { startMove } from '../src/fsm.ts';
import { charOffOf } from '../src/state.ts';
import { moveCount, moveField, moveRecord } from '../src/content.ts';
import { HIT_MASK_BOX_SHIFT } from '../src/combat.ts';

/** Indeksy ruchów TZAR-EKHA w zaślepce contentu — jak w `rules.test.ts`. */
const MV_5M = 1;
const MV_2M = 5;

/** Segmenty TZAR-EKHA: 0 R.Kosa · 1 L.Kosa · 2 Odwłok · 3 Nogi · 4 Głowogruź. */
const SEG_ODWLOK = 2;
const SEG_NOGI = 3;

type Box = { kind: number; x: number; y: number; w: number; h: number; seg: number };

function readBoxes(read: SimRead, s: SimState, p: number, list: BoxList): Box[] {
  read.boxes(s, p, list);
  const out: Box[] = [];
  for (let i = 0; i < list.count; i++) {
    const o = i * 6;
    out.push({
      kind: list.data[o] as number,
      x: list.data[o + 1] as number,
      y: list.data[o + 2] as number,
      w: list.data[o + 3] as number,
      h: list.data[o + 4] as number,
      seg: list.data[o + 5] as number,
    });
  }
  return out;
}

/** Ta sama reguła co `overlaps()` w `combat.ts`: nakładanie ostre, dotyk to pudło. */
function overlap(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
}

type Geom = { x: number; y: number; facing: number; move: number; state: number };

function geom(m: Match, p: number): Geom {
  return {
    x: pget(m, p, P_POS_X),
    y: pget(m, p, P_POS_Y),
    facing: pget(m, p, P_FACING),
    move: pget(m, p, P_MOVE_ID),
    state: pget(m, p, P_STATE),
  };
}

/**
 * Wykonuje ruch `mv` gracza 0 z dystansu `dist` i zatrzymuje się na klatce
 * trafienia. Zwraca `null`, gdy ruch whiffnął albo gdy scenariusz nie spełnia
 * warunków porównania (patrz nagłówek).
 */
function hitFrame(m: Match, mv: number, dist: number): { before: Geom[]; after: Geom[] } | null {
  place(m, -dist / 2, dist / 2);
  startMove(m.w, playerBase(0), charOffOf(m.w, 0), mv);

  for (let f = 0; f < 90; f++) {
    const before = [geom(m, 0), geom(m, 1)];
    tick(m);
    const after = [geom(m, 0), geom(m, 1)];

    if (pget(m, 0, P_HIT_MASK) !== 0) {
      // Warunki uczciwego porównania — jawnie, nie „ufamy, że się nie ruszyli".
      for (let p = 0; p < 2; p++) {
        const b = before[p] as Geom;
        const a = after[p] as Geom;
        if (b.x !== a.x || b.y !== a.y || b.facing !== a.facing) return null;
      }
      if ((after[0] as Geom).state !== PlayerState.Attack) return null;
      if ((after[0] as Geom).move !== mv) return null;
      if ((before[1] as Geom).move !== -1 || (after[1] as Geom).move !== -1) return null;
      return { before, after };
    }
    if (pget(m, 0, P_STATE) !== PlayerState.Attack) return null;
  }
  return null;
}

/**
 * Sedno: pudełko, które według `boxes()` zadało cios, MUSI być tym, po którym
 * `combat.ts` rozpoznał trafienie — i tym samym segmentem.
 */
function assertBoxesExplainHit(m: Match, read: SimRead, list: BoxList, expectSeg: number): void {
  const attacker = readBoxes(read, m.state, 0, list);
  const defender = readBoxes(read, m.state, 1, list);

  const hits = attacker.filter((x) => x.kind === BoxKind.Hit || x.kind === BoxKind.Throw);
  assert.equal(hits.length, 1, `atakujący ma ${hits.length} pudełek ataku zamiast jednego`);

  // Indeks hitboxa, który zdaniem symulacji trafił (bity 16..23 `P_HIT_MASK`).
  const boxIndex = (pget(m, 0, P_HIT_MASK) >>> HIT_MASK_BOX_SHIFT) - 1;
  assert.equal(boxIndex, 0, 'trafił inny hitbox niż jedyny, który ruch ma w danych');

  const hurts = defender.filter((x) => x.kind === BoxKind.Hurt);
  assert.ok(hurts.length >= 3, `broniący ma ${hurts.length} hurtboxów, sylwetka ma trzy pasy`);

  const first = hurts.findIndex((x) => overlap(hits[0] as Box, x));
  assert.ok(
    first >= 0,
    `pudełko ataku ${JSON.stringify(hits[0])} nie nakłada się na ŻADEN hurtbox ` +
      `z boxes(), a symulacja zaliczyła trafienie w segment ${pget(m, 1, P_LAST_HIT_SEG)}`,
  );

  // `detect()` bierze PIERWSZY nakładający się hurtbox — kolejność też jest
  // częścią zgodności, nie tylko sam fakt nakładania.
  const seg = (hurts[first] as Box).seg;
  assert.equal(
    seg,
    pget(m, 1, P_LAST_HIT_SEG),
    `boxes() wskazuje segment ${seg}, a Rend poszedł w ${pget(m, 1, P_LAST_HIT_SEG)}`,
  );
  assert.equal(seg, expectSeg, 'trafiony segment nie jest tym, który wynika z wysokości ciosu');
}

// ===========================================================================
// 1. Zgodność `boxes()` z `combat.ts`
// ===========================================================================

test('boxes(): pudełko z SimRead jest TYM, które wywołało trafienie (5M → Odwłok)', () => {
  const m = newMatch({ seed: 0x8a11 });
  toFight(m);
  const read = createRead();
  const list = createBoxList();

  const at = hitFrame(m, MV_5M, 2.0);
  assert.ok(at !== null, '5M nie trafiło albo scenariusz nie nadaje się do porównania');
  assert.equal(pget(m, 0, P_COMBO_HITS), 1, 'trafienie nie zostało zaliczone');
  assertBoxesExplainHit(m, read, list, SEG_ODWLOK);
});

test('boxes(): niski cios trafia w inny pas sylwetki i boxes() to pokazuje (2M → Nogi)', () => {
  const m = newMatch({ seed: 0x8a12 });
  toFight(m);
  const read = createRead();
  const list = createBoxList();

  const at = hitFrame(m, MV_2M, 2.0);
  assert.ok(at !== null, '2M nie trafiło albo scenariusz nie nadaje się do porównania');
  assertBoxesExplainHit(m, read, list, SEG_NOGI);
});

test('boxes(): zgodność trzyma się na WSZYSTKICH ruchach z hitboxem, nie na dwóch', () => {
  const read = createRead();
  const list = createBoxList();
  const co = charOffOf(newMatch().w, 0);
  const total = moveCount(co);

  let checked = 0;
  const skipped: number[] = [];
  for (let mv = 0; mv < total; mv++) {
    const m = newMatch({ seed: 0x8a13 + mv });
    toFight(m);
    if (moveField(moveRecord(charOffOf(m.w, 0), mv), MV_HITBOX_COUNT) !== 1) continue;

    let hit: ReturnType<typeof hitFrame> = null;
    for (const dist of [1.6, 2.0, 2.6, 3.2]) {
      const fresh = newMatch({ seed: 0x8a13 + mv });
      toFight(fresh);
      hit = hitFrame(fresh, mv, dist);
      if (hit !== null) {
        const expect = pget(fresh, 1, P_LAST_HIT_SEG);
        assertBoxesExplainHit(fresh, read, list, expect);
        checked++;
        break;
      }
    }
    if (hit === null) skipped.push(mv);
  }

  assert.ok(
    checked >= 6,
    `sprawdzono tylko ${checked} ruchów (pominięte: ${skipped.join(', ')}) — ` +
      'test przestał cokolwiek znaczyć',
  );
});

/**
 * Przebieg jednego ruchu z zadanego dystansu. Zwraca klatkę, na której padło
 * trafienie, i klatkę, na której `boxes()` PIERWSZY RAZ pokazał nakładanie.
 */
function sweep(
  read: SimRead,
  list: BoxList,
  mv: number,
  dist: number,
): { hit: number; overlap: number } {
  const m = newMatch({ seed: 0x8a20 });
  toFight(m);
  place(m, -dist / 2, dist / 2);
  startMove(m.w, playerBase(0), charOffOf(m.w, 0), mv);

  let hit = -1;
  let over = -1;
  for (let f = 0; f < 60 && pget(m, 0, P_STATE) === PlayerState.Attack; f++) {
    tick(m);
    if (hit < 0 && pget(m, 0, P_HIT_MASK) !== 0) hit = f;
    if (over < 0) {
      const atk = readBoxes(read, m.state, 0, list);
      const def = readBoxes(read, m.state, 1, list);
      for (const h of atk) {
        if (h.kind !== BoxKind.Hit && h.kind !== BoxKind.Throw) continue;
        for (const t of def) {
          if (t.kind === BoxKind.Hurt && overlap(h, t)) {
            over = f;
            break;
          }
        }
        if (over >= 0) break;
      }
    }
  }
  return { hit, overlap: over };
}

/**
 * NAJOSTRZEJSZY z tych testów, i jedyny, który nie da się oszukać „mniej więcej
 * tym samym pudełkiem".
 *
 * Zamiast pytać „czy pudełka na siebie zachodzą" (na co wystarczy pudełko
 * przesunięte o pół jednostki — nadal zachodzi na ten sam pas sylwetki),
 * przesuwamy przeciwnika po siatce 1/256 u przez PRÓG zasięgu i wymagamy, żeby
 * `boxes()` przewidywał trafienie DOKŁADNIE tam, gdzie zalicza je symulacja.
 * Każdy błąd geometrii — przesunięcie, skala, zgubiony `A` zasięgu, mylne
 * lustrzane odbicie po facing — przewraca kilkanaście próbek przy progu.
 */
test('boxes(): próg zasięgu z boxes() to CO DO PRÓBKI próg trafienia w symulacji', () => {
  const read = createRead();
  const list = createBoxList();

  for (const mv of [MV_5M, MV_2M]) {
    let hits = 0;
    let misses = 0;
    const disagreed: string[] = [];

    for (let i = 0; i <= 768; i++) {
      const dist = 2.0 + i / 256;
      const r = sweep(read, list, mv, dist);
      if (r.hit >= 0) hits++;
      else misses++;
      if ((r.hit >= 0) !== (r.overlap >= 0) || r.hit !== r.overlap) {
        disagreed.push(`${dist.toFixed(4)} u: trafienie ${r.hit}, nakładanie ${r.overlap}`);
      }
    }

    assert.equal(
      disagreed.length,
      0,
      `ruch ${mv}: boxes() rozjeżdża się z walką na ${disagreed.length} próbkach ` +
        `(pierwsze: ${disagreed.slice(0, 3).join(' | ')})`,
    );
    assert.ok(hits > 20 && misses > 20, `ruch ${mv}: próg nie został przekroczony w zakresie testu`);
  }
});

/**
 * To samo, ale w PIONIE. Zamiast odsuwać przeciwnika, zmieniamy wysokość jego
 * sylwetki (`P_PUSH_H`) — pasy hurtboxa są jej ułamkami, więc granice pasów
 * przesuwają się płynnie przez nieruchomy hitbox 5M. Sprawdzamy trzy rzeczy
 * naraz: próg trafienia w pionie, klatkę trafienia i KTÓRY pas dostał cios.
 *
 * Sam poziomy przemiat tego nie łapie: pudełko przesunięte w pionie o 0.02 u
 * nadal zachodzi na ten sam pas przy każdym dystansie.
 */
test('boxes(): próg PIONOWY i wybór pasa sylwetki też zgadzają się co do próbki', () => {
  const read = createRead();
  const list = createBoxList();

  const disagreed: string[] = [];
  const segsSeen = new Set<number>();
  let hits = 0;
  let misses = 0;

  for (let i = 0; i <= 768; i++) {
    const pushH = 2.0 + i / 256;
    const m = newMatch({ seed: 0x8a21 });
    toFight(m);
    pset(m, 1, P_PUSH_H, Math.floor(pushH * 65536));
    place(m, -1.0, 1.0);
    startMove(m.w, playerBase(0), charOffOf(m.w, 0), MV_5M);

    let hit = -1;
    let over = -1;
    let overSeg = -99;
    for (let f = 0; f < 60 && pget(m, 0, P_STATE) === PlayerState.Attack; f++) {
      tick(m);
      if (hit < 0 && pget(m, 0, P_HIT_MASK) !== 0) hit = f;
      if (over < 0) {
        const atk = readBoxes(read, m.state, 0, list);
        const def = readBoxes(read, m.state, 1, list);
        for (const h of atk) {
          if (h.kind !== BoxKind.Hit) continue;
          for (const t of def) {
            if (t.kind === BoxKind.Hurt && overlap(h, t)) {
              over = f;
              overSeg = t.seg;
              break;
            }
          }
          if (over >= 0) break;
        }
      }
    }

    if (hit >= 0) {
      hits++;
      segsSeen.add(pget(m, 1, P_LAST_HIT_SEG));
    } else {
      misses++;
    }
    const simSeg = hit >= 0 ? pget(m, 1, P_LAST_HIT_SEG) : -99;
    if (hit !== over || simSeg !== overSeg) {
      disagreed.push(`H=${pushH.toFixed(4)} u: walka (${hit}, seg ${simSeg}), boxes() (${over}, seg ${overSeg})`);
    }
  }

  assert.equal(
    disagreed.length,
    0,
    `boxes() rozjeżdża się z walką na ${disagreed.length} próbkach ` +
      `(pierwsze: ${disagreed.slice(0, 3).join(' | ')})`,
  );
  assert.ok(hits > 20 && misses > 20, 'próg pionowy nie został przekroczony w zakresie testu');
  assert.ok(
    segsSeen.size >= 2,
    `cios trafił zawsze w ten sam segment (${[...segsSeen].join(', ')}) — ` +
      'wybór pasa nie został sprawdzony',
  );
});

test('boxes(): brak nakładania w boxes() = brak trafienia w symulacji (whiff)', () => {
  const m = newMatch({ seed: 0x8a14 });
  toFight(m);
  const read = createRead();
  const list = createBoxList();

  place(m, -3.0, 3.0); // 6 u — poza zasięgiem 5M (hitbox sięga ~1.9 u przed postać)
  startMove(m.w, playerBase(0), charOffOf(m.w, 0), MV_5M);

  let framesWithHitbox = 0;
  for (let f = 0; f < 60 && pget(m, 0, P_STATE) === PlayerState.Attack; f++) {
    tick(m);
    const attacker = readBoxes(read, m.state, 0, list);
    const defender = readBoxes(read, m.state, 1, list);
    for (const h of attacker) {
      if (h.kind !== BoxKind.Hit && h.kind !== BoxKind.Throw) continue;
      framesWithHitbox++;
      for (const t of defender) {
        if (t.kind !== BoxKind.Hurt) continue;
        assert.ok(!overlap(h, t), 'boxes() rysuje nakładanie, którego walka nie widzi');
      }
    }
  }

  assert.ok(framesWithHitbox > 0, 'ruch nie wystawił ani jednego hitboxa — test nic nie sprawdził');
  assert.equal(pget(m, 0, P_HIT_MASK), 0, 'ruch jednak trafił — zły dystans w teście');
  assert.equal(pget(m, 1, P_VIT), pget(m, 1, P_VIT_MAX), 'przeciwnik oberwał mimo whiffa');
});

// ===========================================================================
// 2. Kontrakt samej powierzchni
// ===========================================================================

test('boxes(): pushbox jest TYM, którym rozpycha physics.ts (surowe P_PUSH_H)', () => {
  const m = newMatch({ seed: 0x8a15 });
  toFight(m);
  const read = createRead();
  const list = createBoxList();

  const standing = readBoxes(read, m.state, 0, list);
  const stand = standing.filter((x) => x.kind === BoxKind.Push);
  assert.equal(stand.length, 1, 'gracz ma dokładnie jeden pushbox');
  const push = stand[0] as Box;

  // physics.ts: pudełko od (y − P_PUSH_H) do y, pełna szerokość P_PUSH_W.
  const y = pget(m, 0, P_POS_Y) / 65536;
  const h = pget(m, 0, P_PUSH_H) / 65536;
  const wd = pget(m, 0, P_PUSH_W) / 65536;
  assert.equal(push.w, wd);
  assert.equal(push.h, h);
  assert.equal(push.y, y - h / 2);
  assert.equal(push.seg, -1, 'pushbox nie należy do żadnego segmentu');

  // Czubek sylwetki na stojąco — `y` rośnie w dół, więc górna krawędź to
  // najmniejsze `y − h/2`.
  const topStand = Math.min(...standing.filter((x) => x.kind === BoxKind.Hurt).map((x) => x.y - x.h / 2));

  // Kucanie obniża hurtboxy, ale NIE pushbox — bo fizyka czyta surowe P_PUSH_H.
  for (let f = 0; f < 6; f++) tick(m, InputBit.Down, 0);
  assert.notEqual(
    pget(m, 0, P_STATE_FLAGS) & StateFlag.Crouching,
    0,
    'gracz nie kuca — reszta testu nic nie sprawdza',
  );
  const crouched = readBoxes(read, m.state, 0, list);
  const pushC = crouched.find((x) => x.kind === BoxKind.Push) as Box;
  assert.equal(pushC.h, h, 'pushbox skurczył się przy kucaniu, a physics.ts o tym nie wie');
  const hurtC = crouched.filter((x) => x.kind === BoxKind.Hurt);
  assert.ok(hurtC.length >= 3);
  assert.ok(
    Math.min(...hurtC.map((x) => x.y - x.h / 2)) > topStand,
    'kucanie nie obniżyło sylwetki — overhead nie ma czego karać',
  );
});

test('boxes(): wypełnia CUDZY bufor i nie alokuje przy każdym wywołaniu', () => {
  const m = newMatch({ seed: 0x8a16 });
  toFight(m);
  const read = createRead();
  const list = createBoxList();
  const data = list.data;

  for (let f = 0; f < 200; f++) {
    tick(m, 0, 0);
    read.boxes(m.state, 0, list);
    read.boxes(m.state, 1, list);
  }
  assert.equal(list.data, data, 'boxes() podmienił bufor zamiast go wypełnić');
  assert.ok(list.count > 0);
});

test('boxes(): bufor mniejszy niż liczba pudełek jest ucinany, nie przepełniany', () => {
  const m = newMatch({ seed: 0x8a17 });
  toFight(m);
  const read = createRead();
  const tiny = createBoxList(2);

  read.boxes(m.state, 0, tiny);
  assert.equal(tiny.count, 2, 'count musi opisywać to, co REALNIE zmieściło się w buforze');
});

test('SimRead: nagłówek i pola gracza zgadzają się z buforem stanu', () => {
  const m = newMatch({ seed: 0x8a18 });
  toFight(m);
  const read = createRead();

  assert.equal(read.frame(m.state), m.w[H_FRAME]);
  assert.equal(read.phase(m.state), MatchPhase.Fight);
  assert.equal(read.playerState(m.state, 0), pget(m, 0, P_STATE));
  assert.equal(read.playerVit(m.state, 1).max, pget(m, 1, P_VIT_MAX));
  assert.equal(read.playerFacing(m.state, 0), 1, 'gracz 0 startuje zwrócony w prawo');
  assert.equal(read.playerFacing(m.state, 1), -1);
  assert.equal(read.playerPos(m.state, 0).x, pget(m, 0, P_POS_X) / 65536);
  assert.equal(read.segmentIntegrity(m.state, 0, 0), pget(m, 0, P_SEG_INTEGRITY));
  assert.equal(read.segmentFlags(m.state, 0, 0), pget(m, 0, P_SEG_FLAGS));

  // Odczyt poza zakresem ma zwrócić zero, a nie sąsiednie pole bufora.
  assert.equal(read.segmentIntegrity(m.state, 0, -1), 0);
  assert.equal(read.segmentIntegrity(m.state, 0, 99), 0);

  // A = 1.00 na Null Chamber (GDD §5.3) — po stronie odczytu jako float.
  assert.equal(read.playerAdapt(m.state, 0).a, 1);

  const cam = read.camera(m.state);
  assert.ok(cam.zoom > 0, 'zoom 0 zwinąłby cały kadr do punktu');
});

test('SimRead: dwie instancje read nie dzielą buforów wyjściowych', () => {
  const m = newMatch({ seed: 0x8a19 });
  toFight(m);
  const a = createRead();
  const b = createRead();
  assert.notEqual(a.playerPos(m.state, 0), b.playerPos(m.state, 0));
});
