// Poligon musi być deterministyczny, zanim zacznie na nim stać rollback.
// Jeśli toy-sim się rozjeżdża, każdy test wyżej mierzy szum.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toySim, toyRead, toyMatchConfig, toyContent, TOY_BYTES } from '../src/dev/toy-sim.ts';
import { makeInputStream } from './helpers.ts';

toySim.init(toyContent());

function runToFrame(seed: number, a: Uint16Array, b: Uint16Array, frames: number): number {
  const s = toySim.create(toyMatchConfig(seed));
  for (let f = 0; f < frames; f++) toySim.tick(s, a[f]!, b[f]!);
  return toySim.checksum(s);
}

test('toy-sim: ten sam seed i te same wejścia dają ten sam checksum', () => {
  const a = makeInputStream(11, 600);
  const b = makeInputStream(22, 600);
  assert.equal(runToFrame(7, a, b, 600), runToFrame(7, a, b, 600));
});

test('toy-sim: różne wejście = inny checksum (inaczej testy rollbacku są puste)', () => {
  const a = makeInputStream(11, 600);
  const b = makeInputStream(22, 600);
  const b2 = b.slice();
  b2[300] = b2[300]! ^ 0x08; // jeden bit kierunku w jednej klatce
  assert.notEqual(runToFrame(7, a, b, 600), runToFrame(7, a, b2, 600));
});

test('toy-sim: snapshot → N ticków → restore → te same N ticków = ten sam stan', () => {
  const a = makeInputStream(3, 400);
  const b = makeInputStream(4, 400);
  const s = toySim.create(toyMatchConfig(99));
  for (let f = 0; f < 200; f++) toySim.tick(s, a[f]!, b[f]!);

  const snap = toySim.snapshot(s);
  assert.equal(snap.byteLength, TOY_BYTES);

  for (let f = 200; f < 400; f++) toySim.tick(s, a[f]!, b[f]!);
  const first = toySim.checksum(s);

  toySim.restore(s, snap);
  assert.equal(toyRead.frame(s), 200);
  for (let f = 200; f < 400; f++) toySim.tick(s, a[f]!, b[f]!);
  assert.equal(toySim.checksum(s), first);
});

test('toy-sim: snapshot jest kopią, nie widokiem', () => {
  const s = toySim.create(toyMatchConfig(1));
  const snap = toySim.snapshot(s);
  const before = new Int32Array(snap).slice();
  for (let f = 0; f < 30; f++) toySim.tick(s, 0x08, 0x04);
  assert.deepEqual(new Int32Array(snap), before);
});

test('toy-sim: symulacja faktycznie coś robi (kolizje, trafienia, RNG)', () => {
  const a = makeInputStream(101, 1200);
  const b = makeInputStream(202, 1200);
  const s = toySim.create(toyMatchConfig(5));
  for (let f = 0; f < 1200; f++) toySim.tick(s, a[f]!, b[f]!);
  assert.ok(toyRead.collisions(s) > 0, 'brak zderzeń — pushbox nie działa');
  assert.ok(toyRead.hits(s) > 0, 'brak trafień — rollback nie cofałby RNG');
  assert.ok(toyRead.rngDraws(s) > 0, 'RNG nietknięty');
  assert.ok(toyRead.hp(s, 0) < 1000 || toyRead.hp(s, 1) < 1000);
});
