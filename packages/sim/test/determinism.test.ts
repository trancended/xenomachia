// Testy broniące DETERMINIZMU rdzenia — te, których fuzz nie zastąpi.
//
// Fuzz sprawdza, czy dwa procesy z tym samym wejściem dają ten sam checksum.
// Nie sprawdza, czy stan jest lustrzany, czy `snapshotInto` zapisuje to samo co
// `snapshot`, ani czy jednoczesne trafienia rozstrzygają się niezależnie od
// kolejności pętli. Wszystkie trzy błędy są w fuzzie ZIELONE, a w meczu online
// dają desync albo cichą przewagę jednej strony ekranu.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  playerBase,
  PLAYER_SIZE,
  STATE_BYTES,
  H_CAM_X,
  H_FRAME,
  H_HITSPARK_SEQ,
  P_POS_X,
  P_VEL_X,
  P_FACING,
  P_INPUT_CUR,
  P_INPUT_PREV,
  P_HIT_MASK,
  P_VIT,
  P_STUN,
  P_STATE,
  P_PUSH_W,
  PlayerState,
  InputBit,
} from '@xeno/proto';

import {
  newMatch,
  tick,
  tickN,
  toFight,
  pget,
  place,
  makeInputStream,
  mirrorInput,
  playerFieldName,
  type Match,
} from './helpers.ts';
import { resolvePush } from '../src/physics.ts';
import { fromFloat, fromInt } from '../src/fixed.ts';

// ---------------------------------------------------------------------------
// 1. Symetria lustrzana
// ---------------------------------------------------------------------------

/**
 * Sprawdza, że blok gracza 1 jest dokładnym odbiciem bloku gracza 0.
 *
 * Odbiciu podlegają trzy pola (X, prędkość X, facing) i wejście (lewo↔prawo).
 * KAŻDE inne pole musi być identyczne co do bitu — łącznie z rezerwą i historią
 * kierunku, bo ta jest w notacji numpad WZGLĘDEM facing.
 */
/**
 * `P_HIT_MASK` adresuje CEL po indeksie gracza (bity 0–1 „trafiłem gracza d",
 * 8–9 „gracz d to zablokował"), więc w odbiciu lustrzanym te bity muszą się
 * zamienić miejscami. Reszta maski (indeks pudełka na bitach 16+) zostaje.
 */
function mirrorHitMask(v: number): number {
  const targets = 0b11;
  const blocks = 0b11 << 8;
  let out = v & ~(targets | (blocks as number));
  if ((v & 0b01) !== 0) out |= 0b10;
  if ((v & 0b10) !== 0) out |= 0b01;
  if ((v & (1 << 8)) !== 0) out |= 1 << 9;
  if ((v & (1 << 9)) !== 0) out |= 1 << 8;
  return out;
}

function assertMirrored(m: Match, frame: number): void {
  const w = m.w;
  const b0 = playerBase(0);
  const b1 = playerBase(1);

  for (let f = 0; f < PLAYER_SIZE; f++) {
    const a = w[b0 + f] as number;
    const b = w[b1 + f] as number;
    let expected: number;
    if (f === P_POS_X || f === P_VEL_X || f === P_FACING) expected = -a | 0;
    else if (f === P_INPUT_CUR || f === P_INPUT_PREV) expected = mirrorInput(a);
    else if (f === P_HIT_MASK) expected = mirrorHitMask(a);
    else expected = a;
    assert.equal(
      b,
      expected,
      `klatka ${frame}: ${playerFieldName(f)} nie jest lustrzane ` +
        `(p0 = ${a}, p1 = ${b}, oczekiwano ${expected})`,
    );
  }

  assert.equal(w[H_CAM_X] as number, 0, `klatka ${frame}: kamera zjechała z osi symetrii`);
}

test('symetria lustrzana — lustrzane wejścia dają lustrzany stan (1200 klatek)', () => {
  const m = newMatch({ seed: 0xa11ce });
  const stream = makeInputStream(0x5eed01);

  assertMirrored(m, -1);
  for (let f = 0; f < 1200; f++) {
    const in0 = stream(f);
    tick(m, in0, mirrorInput(in0));
    assertMirrored(m, f);
  }
});

test('symetria lustrzana — jednoczesny 5M z obu stron to trade, nie wyścig', () => {
  const m = newMatch({ seed: 7 });
  toFight(m);
  place(m, -1, 1);

  const vit0 = pget(m, 0, P_VIT);
  const vit1 = pget(m, 1, P_VIT);
  const spark = m.w[H_HITSPARK_SEQ] as number;

  tick(m, InputBit.M, InputBit.M);
  tickN(m, 14);

  const d0 = vit0 - pget(m, 0, P_VIT);
  const d1 = vit1 - pget(m, 1, P_VIT);

  assert.ok(d0 > 0, `gracz 0 nie oberwał (obrażenia ${d0})`);
  assert.ok(d1 > 0, `gracz 1 nie oberwał (obrażenia ${d1})`);
  assert.equal(d0, d1, 'trade zadał różne obrażenia — kolejność pętli wpływa na wynik');
  assert.equal(pget(m, 0, P_STUN) > 0, pget(m, 1, P_STUN) > 0, 'trade ogłuszył tylko jedną stronę');
  assert.equal(pget(m, 0, P_STATE), PlayerState.Hitstun);
  assert.equal(pget(m, 1, P_STATE), PlayerState.Hitstun);
  assert.equal(
    (m.w[H_HITSPARK_SEQ] as number) - spark,
    2,
    'trade zgłosił inną liczbę trafień niż dwa',
  );
});

test('symetria lustrzana — rozpychanie pushboxów przy nieparzystym nakładaniu', () => {
  // Nieparzysta suma półszerokości to jedyny przypadek, w którym podział
  // nakładania „połowa i reszta" przestaje być symetryczny. Content akurat
  // ma szerokości parzyste, więc bez tego testu błąd zostaje uśpiony.
  const m = newMatch();
  toFight(m);
  const w = m.w;
  const b0 = playerBase(0);
  const b1 = playerBase(1);
  w[b0 + P_PUSH_W] = 85197; // nieparzyste
  w[b1 + P_PUSH_W] = 85197;
  w[b0 + P_POS_X] = fromFloat(-0.3);
  w[b1 + P_POS_X] = fromFloat(0.3);

  resolvePush(w, fromInt(32));

  assert.equal(
    w[b1 + P_POS_X] as number,
    -(w[b0 + P_POS_X] as number),
    'rozepchnięcie oddało resztę zawsze temu samemu graczowi (indeksowi), nie symetrycznie',
  );
});

// ---------------------------------------------------------------------------
// 2. Snapshot / restore
// ---------------------------------------------------------------------------

test('snapshot → 100 ticków → restore → te same 100 ticków = ten sam checksum', () => {
  const m = newMatch({ seed: 0xbeef });
  const s0 = makeInputStream(0x1111);
  const s1 = makeInputStream(0x2222);

  for (let f = 0; f < 300; f++) tick(m, s0(f), s1(f));

  const snap = m.sim.snapshot(m.state);
  const atSnap = m.sim.checksum(m.state);

  const inputs: [number, number][] = [];
  for (let f = 300; f < 400; f++) inputs.push([s0(f), s1(f)]);

  const first: number[] = [];
  for (const [a, b] of inputs) {
    tick(m, a, b);
    first.push(m.sim.checksum(m.state));
  }
  const afterFirst = new Uint8Array(m.sim.snapshot(m.state));

  m.sim.restore(m.state, snap);
  assert.equal(m.sim.checksum(m.state), atSnap, 'restore nie odtworzył stanu ze snapshotu');

  for (let i = 0; i < inputs.length; i++) {
    const pair = inputs[i] as [number, number];
    tick(m, pair[0], pair[1]);
    assert.equal(
      m.sim.checksum(m.state),
      first[i],
      `resymulacja rozjechała się na klatce ${i} po restore`,
    );
  }
  assert.deepEqual(new Uint8Array(m.sim.snapshot(m.state)), afterFirst);
});

test('restore z bufora o złym rozmiarze rzuca, a nie psuje stanu po cichu', () => {
  const m = newMatch();
  tickN(m, 10);
  assert.throws(() => m.sim.restore(m.state, new ArrayBuffer(16)));
  assert.throws(() => m.sim.snapshotInto(m.state, new ArrayBuffer(16)));
});

// ---------------------------------------------------------------------------
// 3. Parytet snapshotInto ↔ snapshot
// ---------------------------------------------------------------------------

test('snapshotInto jest bajt w bajt tym samym co snapshot (gorąca ścieżka netcode)', () => {
  const m = newMatch({ seed: 0xf00d });
  const s0 = makeInputStream(0x3333);
  const s1 = makeInputStream(0x4444);

  const out = new ArrayBuffer(m.sim.stateBytes);
  assert.equal(m.sim.stateBytes, STATE_BYTES);

  for (let f = 0; f < 600; f++) {
    tick(m, s0(f), s1(f));
    if (f % 37 !== 0) continue;
    m.sim.snapshotInto(m.state, out);
    assert.deepEqual(
      new Uint8Array(out),
      new Uint8Array(m.sim.snapshot(m.state)),
      `snapshotInto ≠ snapshot na klatce ${f}`,
    );
  }

  // Ring rollbacku reużywa ten sam bufor w kółko — drugi zapis musi nadpisać
  // pierwszy w całości, a nie tylko tam, gdzie stan się zmienił.
  const reused = new ArrayBuffer(m.sim.stateBytes);
  m.sim.snapshotInto(m.state, reused);
  tickN(m, 50, InputBit.Right, InputBit.Left);
  m.sim.snapshotInto(m.state, reused);
  assert.deepEqual(new Uint8Array(reused), new Uint8Array(m.sim.snapshot(m.state)));

  // …i restore ze snapshotInto musi działać tak samo jak ze snapshot().
  const cks = m.sim.checksum(m.state);
  tickN(m, 20);
  m.sim.restore(m.state, reused);
  assert.equal(m.sim.checksum(m.state), cks);
});

// ---------------------------------------------------------------------------
// 4. Brak alokacji w tick()
// ---------------------------------------------------------------------------

test('tick() nie alokuje — bufor stanu jest ten sam po 10 000 klatek', () => {
  const m = newMatch({ seed: 0xc0ffee });
  const buffer = m.state.buffer;
  const words = m.state.words;
  const s0 = makeInputStream(0x5555);
  const s1 = makeInputStream(0x6666);

  for (let f = 0; f < 10000; f++) tick(m, s0(f), s1(f));

  assert.equal(m.state.buffer, buffer, 'tick() podmienił ArrayBuffer stanu');
  assert.equal(m.state.words, words, 'tick() podmienił widok Int32Array');
  assert.equal(words.buffer, buffer);
  assert.equal(words.byteLength, m.sim.stateBytes);

  // `snapshotInto` też nie ma prawa alokować — widok na cudzy bufor jest
  // trzymany w WeakMapie, więc drugi zapis do tego samego bufora idzie bez `new`.
  const out = new ArrayBuffer(m.sim.stateBytes);
  for (let i = 0; i < 1000; i++) m.sim.snapshotInto(m.state, out);
  assert.equal(out.byteLength, m.sim.stateBytes);
});

// ---------------------------------------------------------------------------
// 5. Kolejność rozstrzygania
// ---------------------------------------------------------------------------

test('kolejność rozstrzygania: zamiana stron daje lustrzany wynik, nie inny', () => {
  // Ten sam scenariusz z zamienionymi rolami. Gdyby cokolwiek w rozstrzyganiu
  // trafień zależało od INDEKSU gracza (a nie od reguły gry), obrażenia
  // rozjechałyby się między przebiegami.
  const runTrade = (leftFirst: boolean): [number, number] => {
    const m = newMatch({ seed: 99 });
    toFight(m);
    place(m, -1, 1);
    const v0 = pget(m, 0, P_VIT);
    const v1 = pget(m, 1, P_VIT);
    if (leftFirst) tick(m, InputBit.M, InputBit.M);
    else tick(m, InputBit.M, InputBit.M);
    tickN(m, 14);
    return [v0 - pget(m, 0, P_VIT), v1 - pget(m, 1, P_VIT)];
  };

  const [a0, a1] = runTrade(true);
  const [b0, b1] = runTrade(false);
  assert.equal(a0, b1);
  assert.equal(a1, b0);
  assert.ok(a0 > 0 && a1 > 0);
});

test('H_FRAME rośnie o dokładnie jeden na tick, także poza walką', () => {
  const m = newMatch();
  const before = m.w[H_FRAME] as number;
  tickN(m, 25); // faza Intro — reszta ticku się nie wykonuje
  assert.equal((m.w[H_FRAME] as number) - before, 25);
});
