// Czysta matematyka warstwy graficznej: kąty Q12, krzywe ease, sprężyny, szum.
//
// Wszystko tutaj liczy się bez GPU i bez DOM-u. Jeżeli ten plik przestanie się
// importować w Node, znaczy to, że do `math.ts` wszedł pixi.js — i to jest błąd
// sam w sobie (05-RENDER §10).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  angleDelta,
  angleToRad,
  applyEase,
  clamp,
  dampingFor,
  expApproach,
  hash01,
  hash2,
  lerp,
  lerpAngle,
  q16,
  Q12_TO_RAD,
  radToAngle,
  remap,
  smoothstep,
  springStep,
  toQ16,
  wrapAngle,
} from '../src/math.ts';

// ---------------------------------------------------------------------------
// Kąty Q12
// ---------------------------------------------------------------------------

test('wrapAngle sprowadza do 0..4095 dla ujemnych i wielokrotności obrotu', () => {
  assert.equal(wrapAngle(0), 0);
  assert.equal(wrapAngle(4095), 4095);
  // pełny obrót to ZERO, nie 4096 — inaczej porównania kątów przestają działać
  assert.equal(wrapAngle(4096), 0);
  assert.equal(wrapAngle(4096 * 3), 0);
  assert.equal(wrapAngle(-1), 4095);
  assert.equal(wrapAngle(-4096), 0);
  assert.equal(wrapAngle(-4097), 4095);
});

test('angleDelta wybiera KRÓTSZY łuk i mieści się w [-2048, 2048)', () => {
  assert.equal(angleDelta(0, 100), 100);
  // 3072 „w przód" to 1024 „w tył" — kończyna ma się obrócić w tę drugą stronę
  assert.equal(angleDelta(0, 3072), -1024);
  assert.equal(angleDelta(3072, 0), 1024);
  // przejście przez zero: z 4000 do 100 to +196, nie −3900
  assert.equal(angleDelta(4000, 100), 196);
  // pół obrotu ma jednoznaczną reprezentację, zawsze tę samą
  assert.equal(angleDelta(0, 2048), -2048);

  for (let a = 0; a < 4096; a += 37) {
    for (let b = 0; b < 4096; b += 53) {
      const d = angleDelta(a, b);
      assert.ok(d >= -2048 && d < 2048, `delta(${a},${b}) = ${d} poza zakresem`);
      assert.equal(wrapAngle(a + d), wrapAngle(b), `delta(${a},${b}) nie prowadzi do celu`);
    }
  }
});

test('lerpAngle interpoluje po krótszym łuku i normalizuje wynik', () => {
  assert.equal(lerpAngle(0, 1000, 0), 0);
  assert.equal(lerpAngle(0, 1000, 1), 1000);
  assert.equal(lerpAngle(0, 1000, 0.5), 500);

  // KLUCZOWY przypadek: przez zero. Wynik ma być ~50, nie ~2050.
  const mid = lerpAngle(4000, 100, 0.5);
  assert.ok(mid > 4090 || mid < 60, `lerpAngle(4000,100,0.5) = ${mid} — poszło dłuższą drogą`);

  // nigdy nie wychodzi poza 0..4095
  for (let t = 0; t <= 1.0001; t += 0.05) {
    const v = lerpAngle(3900, 300, t);
    assert.ok(v >= 0 && v < 4096, `lerpAngle poza zakresem: ${v}`);
  }
});

test('konwersja Q12 ↔ radiany jest wzajemnie odwrotna', () => {
  assert.equal(angleToRad(0), 0);
  assert.ok(Math.abs(angleToRad(1024) - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(angleToRad(2048) - Math.PI) < 1e-9);
  assert.ok(Math.abs(Q12_TO_RAD * 4096 - Math.PI * 2) < 1e-12);
  for (const a of [0, 1, 511, 1024, 2048, 3072, 4095]) {
    assert.equal(radToAngle(angleToRad(a)), a, `nie wróciło: ${a}`);
  }
});

// ---------------------------------------------------------------------------
// Krzywe interpolacji poz
// ---------------------------------------------------------------------------

test('applyEase: linear jest tożsamością, ease jest smoothstepem, snap jest schodkiem', () => {
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    assert.equal(applyEase('linear', t), t);
    assert.equal(applyEase('ease', t), smoothstep(t));
  }

  // `snap` trzyma 0 do samego końca — bijatyka żyje na nagłych zmianach,
  // a nie na płynności (04-CONTENT §4). To wymaganie, nie uproszczenie.
  assert.equal(applyEase('snap', 0), 0);
  assert.equal(applyEase('snap', 0.5), 0);
  assert.equal(applyEase('snap', 0.999), 0);
  assert.equal(applyEase('snap', 1), 1);

  // ease jest symetryczny wokół 0.5 i wolniejszy na końcach niż linear
  assert.equal(applyEase('ease', 0.5), 0.5);
  assert.ok(applyEase('ease', 0.25) < 0.25);
  assert.ok(applyEase('ease', 0.75) > 0.75);
});

test('applyEase przycina wejście spoza [0,1] — próbkowanie poza ścieżką nie eksploduje', () => {
  for (const kind of ['linear', 'ease', 'snap'] as const) {
    assert.equal(applyEase(kind, -3), 0);
    assert.equal(applyEase(kind, 7), 1);
  }
});

// ---------------------------------------------------------------------------
// Sprężyny
// ---------------------------------------------------------------------------

test('springStep dochodzi do celu i tam zostaje', () => {
  const st = new Float32Array(2);
  const k = 150;
  const d = dampingFor(k, 1);
  for (let i = 0; i < 400; i++) springStep(st, 0, 1, 10, k, d, 1 / 60);
  assert.ok(Math.abs((st[0] ?? 0) - 10) < 0.01, `nie doszła: ${st[0]}`);
  assert.ok(Math.abs(st[1] ?? 0) < 0.01, `nie stanęła: ${st[1]}`);
});

test('tłumienie krytyczne nie przeregulowuje, a podkrytyczne odbija', () => {
  const k = 150;

  const crit = new Float32Array(2);
  let critMax = 0;
  for (let i = 0; i < 300; i++) {
    springStep(crit, 0, 1, 1, k, dampingFor(k, 1), 1 / 120);
    critMax = Math.max(critMax, crit[0] ?? 0);
  }
  // margines na błąd całkowania półjawnego — ma nie skakać PONAD cel
  assert.ok(critMax <= 1.02, `krytyczna przeregulowała do ${critMax}`);

  const soft = new Float32Array(2);
  let softMax = 0;
  for (let i = 0; i < 300; i++) {
    springStep(soft, 0, 1, 1, k, dampingFor(k, 0.35), 1 / 120);
    softMax = Math.max(softMax, soft[0] ?? 0);
  }
  assert.ok(softMax > 1.1, `podkrytyczna nie odbiła: ${softMax}`);
});

test('springStep jest STABILNY przy długiej klatce — podkroki robią swoje', () => {
  // Jawny Euler przy k = 150 i dt = 0.25 s eksploduje. Długa klatka zdarza się
  // dokładnie wtedy, gdy scena jest ciężka, czyli w najgorszym momencie —
  // sprężyna nie ma prawa wtedy strzelić kończyną w kosmos.
  const st = new Float32Array(2);
  const k = 150;
  const d = dampingFor(k, 0.85);
  for (let i = 0; i < 60; i++) {
    springStep(st, 0, 1, 1, k, d, 0.25);
    assert.ok(Number.isFinite(st[0] ?? NaN), 'położenie przestało być liczbą');
    assert.ok(Math.abs(st[0] ?? 0) < 50, `eksplozja: ${st[0]}`);
  }
  assert.ok(Math.abs((st[0] ?? 0) - 1) < 0.2, `nie zbiegła przy długiej klatce: ${st[0]}`);
});

test('springStep czyta i zapisuje TE indeksy, które dostał', () => {
  // Stan wszystkich kości siedzi w jednej tablicy — pomyłka w indeksie
  // przeniosłaby drgania z jednej kończyny na drugą.
  const st = new Float32Array(6);
  st[4] = 3;
  springStep(st, 4, 5, 3, 100, dampingFor(100, 1), 1 / 60);
  assert.equal(st[0], 0);
  assert.equal(st[1], 0);
  assert.equal(st[2], 0);
  assert.equal(st[3], 0);
  assert.ok(Math.abs((st[4] ?? 0) - 3) < 1e-6, 'stojąca w celu sprężyna drgnęła');
});

test('dampingFor rośnie z pierwiastkiem sztywności', () => {
  assert.ok(Math.abs(dampingFor(100, 1) - 20) < 1e-9);
  assert.ok(Math.abs(dampingFor(400, 1) - 40) < 1e-9);
  assert.ok(Math.abs(dampingFor(100, 0.5) - 10) < 1e-9);
});

// ---------------------------------------------------------------------------
// Pozostałe pomocnicze
// ---------------------------------------------------------------------------

test('expApproach jest niezależne od kroku czasu', () => {
  // Klatka renderowania NIE jest stała, więc wygaszanie musi dawać ten sam
  // wynik niezależnie od tego, na ile kawałków podzielimy ten sam odcinek czasu.
  const one = expApproach(0, 1, 5, 0.2);
  let many = 0;
  for (let i = 0; i < 20; i++) many = expApproach(many, 1, 5, 0.01);
  assert.ok(Math.abs(one - many) < 1e-9, `${one} vs ${many}`);
});

test('expApproach nigdy nie przeskakuje celu', () => {
  let v = 0;
  for (let i = 0; i < 200; i++) {
    v = expApproach(v, 1, 40, 1 / 30);
    assert.ok(v <= 1 + 1e-12, `przeskoczyło cel: ${v}`);
  }
  assert.ok(v > 0.99);
});

test('clamp, lerp, remap, smoothstep', () => {
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(-5, 0, 1), 0);
  assert.equal(clamp(0.5, 0, 1), 0.5);

  assert.equal(lerp(0, 10, 0.25), 2.5);
  assert.equal(lerp(10, 0, 0.25), 7.5);

  assert.equal(remap(5, 0, 10, 0, 100), 50);
  // przycięcie działa też przy odwróconym zakresie wyjściowym
  assert.equal(remap(20, 0, 10, 0, 100), 100);
  assert.equal(remap(-5, 0, 10, 100, 0), 100);
  // zdegenerowany zakres wejściowy nie dzieli przez zero
  assert.equal(remap(3, 5, 5, 7, 9), 7);

  assert.equal(smoothstep(0), 0);
  assert.equal(smoothstep(1), 1);
  assert.equal(smoothstep(0.5), 0.5);
  assert.equal(smoothstep(-2), 0);
  assert.equal(smoothstep(2), 1);
});

test('q16 i toQ16 zamykają obieg dla wartości wyrażalnych w Q16.16', () => {
  for (const v of [0, 1, -1, 0.5, -0.25, 123.75]) {
    assert.equal(q16(toQ16(v)), v);
  }
  assert.equal(q16(65536), 1);
  assert.equal(toQ16(1), 65536);
});

test('hash01 i hash2 są deterministyczne i mieszczą się w [0,1)', () => {
  // Render może losować, ale MUSI być powtarzalny: replay ma wyglądać tak samo,
  // więc ziarno idzie z numeru klatki, nie z Math.random (01-ARCHITEKTURA §5).
  for (let i = 0; i < 2000; i++) {
    const a = hash01(i);
    assert.equal(a, hash01(i), 'ten sam argument dał inny wynik');
    assert.ok(a >= 0 && a < 1, `poza zakresem: ${a}`);
  }
  assert.equal(hash2(7, 9), hash2(7, 9));
  assert.notEqual(hash2(7, 9), hash2(9, 7));

  // rozkład ma być z grubsza równomierny — inaczej „szum" jest stałą
  let sum = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) sum += hash01(i * 2654435761);
  const mean = sum / N;
  assert.ok(Math.abs(mean - 0.5) < 0.02, `średnia szumu = ${mean}`);
});
