// TEST, KTÓRY REALNIE BRONI NETCODE'U (docs/02-DETERMINIZM.md §5):
// przebieg z losowo wstrzykiwanym cofaniem musi dać BIT W BIT ten sam wynik,
// co przebieg bez cofania. Jeśli ten test padnie, rollback nie jest
// przezroczysty i nie ma sensu patrzeć na pozostałe.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ROLLBACK_FRAMES, SNAPSHOT_RING, CHECKSUM_INTERVAL } from '@xeno/proto';

import { RollbackCore, AdvanceResult } from '../src/rollback.ts';
import { toySim, toyMatchConfig, toyContent } from '../src/dev/toy-sim.ts';
import { makeInputStream, TestRng } from './helpers.ts';

toySim.init(toyContent());

const FRAMES = 3600;
const SEED = 0xbadf00d;

function newCore(): RollbackCore {
  return new RollbackCore({ sim: toySim, config: toyMatchConfig(SEED), localPlayer: 0 });
}

/** Przebieg odniesienia: wszystkie wejścia znane z góry, zero predykcji. */
function baseline(a: Uint16Array, b: Uint16Array, frames: number): { sum: number; marks: number[] } {
  const core = newCore();
  const marks: number[] = [];
  for (let f = 0; f < frames; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));
    assert.equal(core.advance(), AdvanceResult.Ticked, `stall na klatce ${f}`);
    if ((f + 1) % CHECKSUM_INTERVAL === 0) marks.push(core.checksum());
  }
  return { sum: core.checksum(), marks };
}

test('rollback jest przezroczysty: 3600 klatek z wstrzykiwanym cofaniem == bez cofania', () => {
  const a = makeInputStream(1234, FRAMES);
  const b = makeInputStream(5678, FRAMES);
  const ref = baseline(a, b, FRAMES);

  const rng = new TestRng(0x51de51de);
  const core = newCore();
  const marks: number[] = [];
  let injected = 0;
  let deepest = 0;

  for (let f = 0; f < FRAMES; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));

    // co ~7 klatek cofnij się o k ∈ [1, ROLLBACK_FRAMES]
    if (f > 0 && f % 7 === 0) {
      const k = 1 + rng.int(ROLLBACK_FRAMES);
      const done = core.forceRollback(k);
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

  // Nie tylko końcowy checksum — każdy punkt kontrolny po drodze. Rozjazd,
  // który sam się „naprawia", jest gorszy niż rozjazd trwały.
  assert.equal(marks.length, ref.marks.length);
  for (let i = 0; i < marks.length; i++) {
    assert.equal(marks[i], ref.marks[i], `rozjazd na punkcie kontrolnym #${i}`);
  }
  assert.equal(core.checksum(), ref.sum, 'końcowy checksum się rozjechał');

  const s = core.stats();
  assert.equal(s.frame, FRAMES);
  assert.equal(s.overflows, 0, 'cofnięcie głębsze niż ring');
  assert.ok(s.resimulatedFrames > 1000);
});

test('rollback: cofnięcie do klatki spoza ringu jest liczone i nie psuje stanu', () => {
  const a = makeInputStream(9, 400);
  const b = makeInputStream(10, 400);
  const core = newCore();
  for (let f = 0; f < 100; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));
    core.advance();
  }
  // ring ma SNAPSHOT_RING wpisów — żądanie głębsze musi być odnotowane
  const depth = SNAPSHOT_RING + 5;
  core.forceRollback(depth);
  assert.equal(core.stats().overflows, 1);
  assert.equal(core.frame, 100, 'po awaryjnym cofnięciu i tak wracamy do teraźniejszości');
});

test('rollback: ring odtwarza checksum historycznej klatki bez ruszania stanu meczu', () => {
  const a = makeInputStream(31, 200);
  const b = makeInputStream(32, 200);
  const core = newCore();
  const seen: number[] = [];
  for (let f = 0; f < 60; f++) {
    core.addLocalInput(f, a[f]!);
    core.addRemoteInputs(f, b.subarray(f, f + 1));
    core.advance();
    seen.push(core.checksum());
  }
  const now = core.checksum();
  // stan sprzed ticku klatki 55 == checksum zaraz po klatce 54
  assert.equal(core.checksumAt(55), seen[54]);
  assert.equal(core.checksum(), now, 'checksumAt ruszył stan meczu');
  assert.equal(core.checksumAt(3), -1, 'klatka dawno poza ringiem powinna dać -1');
});
