// Parytet arytmetyki Q16.16 z BigIntem.
//
// BigInt jest tu i WYŁĄCZNIE tu — w symulacji jest zakazany (alokuje i jest
// wolny). Ten test istnieje po to, żeby złapać przepełnienie `mulQ`, które
// w grze objawia się teleportacją postaci (docs/02-DETERMINIZM.md pułapka #1).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ONE,
  fromInt,
  toInt,
  toFloat,
  fromFloat,
  mulQ,
  divQ,
  absQ,
  signQ,
  clampQ,
  lerpQ,
  isqrt,
  sqrtQ,
  sinQ,
  cosQ,
  INT32_MIN,
  INT32_MAX,
} from '../src/fixed.ts';

/** xorshift32 — ten sam generator co w symulacji, żeby test był powtarzalny. */
function makeRng(seed: number): () => number {
  let s = seed | 0 || 1;
  return () => {
    s ^= s << 13;
    s |= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s |= 0;
    return s;
  };
}

const PAIRS = 60000;

test('mulQ — parytet z BigInt na 60 000 losowych par', () => {
  const rnd = makeRng(0x1234abcd);
  let checked = 0;
  for (let i = 0; i < PAIRS; i++) {
    // mieszanka: pełny zakres int32 i wartości "grzeczne" (±512.0), bo tam
    // żyje realna symulacja i tam błąd zaokrąglenia boli najbardziej
    const wide = (i & 1) === 0;
    const a = wide ? rnd() : ((rnd() % (512 * ONE)) | 0);
    const b = wide ? rnd() : ((rnd() % (512 * ONE)) | 0);
    const expected = Number(BigInt.asIntN(32, (BigInt(a) * BigInt(b)) / 65536n));
    assert.equal(mulQ(a, b), expected, `mulQ(${a}, ${b})`);
    checked++;
  }
  assert.equal(checked, PAIRS);
});

test('mulQ — przypadki brzegowe i obcięcie w stronę zera', () => {
  assert.equal(mulQ(ONE, ONE), ONE);
  assert.equal(mulQ(-ONE, ONE), -ONE);
  assert.equal(mulQ(0, INT32_MIN), 0);
  // 0.5 × 0.5 = 0.25
  assert.equal(mulQ(ONE >> 1, ONE >> 1), ONE >> 2);
  // −1/65536 × 0.5 = −1/131072 → obcięcie DO ZERA daje 0, nie −1
  assert.equal(mulQ(-1, ONE >> 1), 0);
  assert.equal(mulQ(1, ONE >> 1), 0);
  // symetria znaku (to jest sedno testu lustrzanego)
  const rnd = makeRng(99);
  for (let i = 0; i < 20000; i++) {
    const a = rnd() >> 4;
    const b = rnd() >> 4;
    assert.equal(mulQ(-a, b), -mulQ(a, b), `symetria mulQ(${a}, ${b})`);
    assert.equal(mulQ(a, -b), -mulQ(a, b));
  }
});

test('divQ — parytet z BigInt na 60 000 losowych par', () => {
  const rnd = makeRng(0x0badf00d);
  for (let i = 0; i < PAIRS; i++) {
    const a = (i & 1) === 0 ? rnd() : ((rnd() % (512 * ONE)) | 0);
    let b = (i & 1) === 0 ? rnd() : ((rnd() % (64 * ONE)) | 0);
    if (b === 0) b = ONE;
    const expected = Number(BigInt.asIntN(32, (BigInt(a) * 65536n) / BigInt(b)));
    assert.equal(divQ(a, b), expected, `divQ(${a}, ${b})`);
  }
});

test('divQ — dzielenie przez zero nie rzuca (rollback nie może wybuchnąć)', () => {
  assert.equal(divQ(ONE, 0), 0);
  assert.equal(divQ(0, 0), 0);
});

test('divQ — symetria znaku', () => {
  const rnd = makeRng(7);
  for (let i = 0; i < 20000; i++) {
    const a = rnd() >> 4;
    const b = (rnd() >> 8) || 1;
    assert.equal(divQ(-a, b), -divQ(a, b));
    assert.equal(divQ(a, -b), -divQ(a, b));
  }
});

test('fromInt / toInt / fromFloat — obcięcie zawsze w stronę zera', () => {
  assert.equal(toInt(fromInt(5)), 5);
  assert.equal(toInt(fromInt(-5)), -5);
  assert.equal(toInt(ONE + (ONE >> 1)), 1); // 1.5 → 1
  assert.equal(toInt(-(ONE + (ONE >> 1))), -1); // −1.5 → −1 (NIE −2)
  assert.equal(toInt(INT32_MIN), -32768);
  assert.equal(toInt(INT32_MAX), 32767);
  assert.equal(fromFloat(1.5), ONE + (ONE >> 1));
  assert.equal(fromFloat(-1.5), -(ONE + (ONE >> 1)));
  assert.equal(fromFloat(0.999999), ONE - 1);
  assert.equal(fromFloat(-0.999999), -(ONE - 1));
  assert.equal(toFloat(ONE), 1);
});

test('isqrt — dokładny pierwiastek całkowity', () => {
  assert.equal(isqrt(0), 0);
  assert.equal(isqrt(1), 1);
  assert.equal(isqrt(2), 1);
  assert.equal(isqrt(3), 1);
  assert.equal(isqrt(4), 2);
  assert.equal(isqrt(15), 3);
  assert.equal(isqrt(16), 4);
  assert.equal(isqrt(1 << 30), 32768);
  const rnd = makeRng(31337);
  for (let i = 0; i < 20000; i++) {
    const n = (rnd() >>> 1) % 4294967296;
    const r = isqrt(n);
    assert.ok(r * r <= n, `isqrt(${n}) = ${r} za duży`);
    assert.ok((r + 1) * (r + 1) > n, `isqrt(${n}) = ${r} za mały`);
  }
  // duże wejście — sqrtQ podaje do isqrt wartości do 2^47
  const big = 140737488355328; // 2^47
  const rb = isqrt(big);
  assert.ok(rb * rb <= big && (rb + 1) * (rb + 1) > big);
});

test('sqrtQ — pierwiastek Q16.16', () => {
  assert.equal(sqrtQ(0), 0);
  assert.equal(sqrtQ(-ONE), 0);
  assert.equal(sqrtQ(ONE), ONE);
  assert.equal(sqrtQ(4 * ONE), 2 * ONE);
  assert.equal(sqrtQ(fromInt(9)), fromInt(3));
  // sqrt(2) ≈ 1.41421356 → 92681.9 → obcięcie 92681
  assert.equal(sqrtQ(2 * ONE), 92681);
  // sqrt(0.25) = 0.5
  assert.equal(sqrtQ(ONE >> 2), ONE >> 1);
});

test('pomocnicze: absQ / signQ / clampQ / lerpQ', () => {
  assert.equal(absQ(-ONE), ONE);
  assert.equal(absQ(ONE), ONE);
  assert.equal(signQ(-5), -1);
  assert.equal(signQ(0), 0);
  assert.equal(signQ(5), 1);
  assert.equal(clampQ(5, 0, 3), 3);
  assert.equal(clampQ(-5, 0, 3), 0);
  assert.equal(lerpQ(0, fromInt(10), ONE >> 1), fromInt(5));
  assert.equal(lerpQ(fromInt(-10), fromInt(10), ONE >> 1), 0);
});

test('sinQ / cosQ — zgodność z Math.sin w granicach Q16.16', () => {
  // Math.sin wolno użyć W TEŚCIE, nigdy w symulacji.
  for (let a = 0; a < 4096; a += 7) {
    const expected = Math.sin((a * 2 * Math.PI) / 4096);
    const got = sinQ(a) / ONE;
    assert.ok(Math.abs(got - expected) < 0.002, `sinQ(${a}) = ${got}, oczekiwano ${expected}`);
    const expectedC = Math.cos((a * 2 * Math.PI) / 4096);
    const gotC = cosQ(a) / ONE;
    assert.ok(Math.abs(gotC - expectedC) < 0.002, `cosQ(${a}) = ${gotC}`);
  }
  assert.equal(sinQ(0), 0);
  assert.equal(sinQ(1024), ONE); // π/2
  assert.equal(cosQ(0), ONE);
  // zawijanie kąta
  assert.equal(sinQ(4096), sinQ(0));
  assert.equal(sinQ(-1024), sinQ(3072));
});
