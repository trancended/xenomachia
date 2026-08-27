// Kompilacja i próbkowanie poz + kinematyka prosta (`rig.ts`).
//
// To jest warstwa, w której content zamienia się w kąty kości. Błąd tutaj nie
// wywala niczego — po prostu postać animuje się „trochę nie tak", a to najdroższy
// rodzaj błędu, bo nikt go nie zauważa przez pięć sesji.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  boneTip,
  compilePoseTrack,
  computeBones,
  invApply,
  loopFrame,
  samplePose,
  type PoseKeySrc,
  type PoseSample,
} from '../src/rig.ts';
import { wrapAngle } from '../src/math.ts';
import { applyXf, chain, humanoid, makeSkeleton } from './helpers.ts';

const NAMES = new Map<string, number>([
  ['a', 0],
  ['b', 1],
  ['c', 2],
]);
const REST = Int32Array.from([100, 200, 300]);

function compile(keys: PoseKeySrc[]): ReturnType<typeof compilePoseTrack> {
  return compilePoseTrack(keys, 3, NAMES, REST);
}

function sampleAt(track: ReturnType<typeof compilePoseTrack>, frame: number): { out: Float32Array; root: PoseSample } {
  const out = new Float32Array(3);
  const root: PoseSample = { rx: 0, ry: 0 };
  samplePose(track, frame, out, root);
  return { out, root };
}

// ---------------------------------------------------------------------------
// Kompilacja
// ---------------------------------------------------------------------------

test('kość nieobecna w kluczu dziedziczy wartość z klucza POPRZEDNIEGO', () => {
  // To jest cały sens rozwijania kluczy przy wczytaniu: runtime robi potem
  // zwykły lerp po tablicy, zamiast szukać wstecz „ostatniej kości, która
  // miała ten kąt".
  const t = compile([
    { f: 0, angles: { a: 1000 } },
    { f: 10, angles: { b: 2000 } }, // `a` milczy → ma zostać 1000
    { f: 20, angles: { c: 3000 } }, // `a` i `b` milczą → 1000 i 2000
  ]);

  assert.deepEqual(Array.from(t.angles.subarray(0, 3)), [1000, 200, 300]);
  assert.deepEqual(Array.from(t.angles.subarray(3, 6)), [1000, 2000, 300]);
  assert.deepEqual(Array.from(t.angles.subarray(6, 9)), [1000, 2000, 3000]);
});

test('kości nietknięte przez ŻADEN klucz zostają w pozie spoczynkowej', () => {
  const t = compile([{ f: 0, angles: { b: 999 } }]);
  assert.equal(t.angles[0], 100, 'kość `a` nie wzięła kąta spoczynkowego');
  assert.equal(t.angles[1], 999);
  assert.equal(t.angles[2], 300, 'kość `c` nie wzięła kąta spoczynkowego');
});

test('kompilacja normalizuje kąty i zapisuje przesunięcie roota oraz czas trwania', () => {
  const t = compile([
    { f: 0, angles: { a: -100 }, rx: 0, ry: 0 },
    { f: 12, angles: { a: 4196 }, rx: 0.5, ry: -0.25 },
  ]);
  assert.equal(t.angles[0], 3996, 'ujemny kąt nie został zawinięty');
  assert.equal(t.angles[3], 100, 'kąt > 4095 nie został zawinięty');
  assert.equal(t.duration, 12);
  assert.equal(t.keyCount, 2);
  assert.equal(t.root[2], 0.5);
  assert.equal(t.root[3], -0.25);
});

test('nieznane nazwy kości są pomijane, a nie wywalają kompilacji', () => {
  // Content i rig rozjeżdżają się w praktyce — brakująca kość ma zniknąć
  // po cichu, a nie zabić wczytywanie postaci.
  const t = compile([{ f: 0, angles: { a: 500, nie_ma_takiej: 1234 } }]);
  assert.equal(t.angles[0], 500);
  assert.equal(t.angles.length, 3);
});

test('pusta lista kluczy daje ścieżkę o jednym kluczu w pozie spoczynkowej', () => {
  const t = compile([]);
  assert.equal(t.keyCount, 1);
  assert.equal(t.duration, 0);
  assert.deepEqual(Array.from(t.angles), [100, 200, 300]);
});

// ---------------------------------------------------------------------------
// Próbkowanie
// ---------------------------------------------------------------------------

test('próbkowanie liniowe trafia w klucze i w połowę odcinka', () => {
  const t = compile([
    { f: 0, angles: { a: 0 } },
    { f: 10, angles: { a: 1000 }, ease: 'linear' },
  ]);
  assert.equal(sampleAt(t, 0).out[0], 0);
  assert.equal(sampleAt(t, 5).out[0], 500);
  assert.equal(sampleAt(t, 10).out[0], 1000);
});

test('próbkowanie idzie po KRÓTSZYM łuku przez zero', () => {
  const t = compile([
    { f: 0, angles: { a: 4000 } },
    { f: 10, angles: { a: 100 }, ease: 'linear' },
  ]);
  const v = sampleAt(t, 5).out[0] ?? -1;
  assert.ok(v > 4090 || v < 60, `poszło dłuższą drogą: ${v}`);
  // wynik zawsze znormalizowany
  for (let f = 0; f <= 10; f += 0.5) {
    const s = sampleAt(t, f).out[0] ?? -1;
    assert.ok(s >= 0 && s < 4096, `poza zakresem przy f=${f}: ${s}`);
  }
});

test('ease brany jest z klucza DOCELOWEGO, nie źródłowego', () => {
  // `snap` na drugim kluczu ma trzymać pozę pierwszego aż do samego końca.
  const t = compile([
    { f: 0, angles: { a: 0 } },
    { f: 10, angles: { a: 1000 }, ease: 'snap' },
  ]);
  assert.equal(sampleAt(t, 0).out[0], 0);
  assert.equal(sampleAt(t, 5).out[0], 0, 'snap nie utrzymał pozy źródłowej');
  assert.equal(sampleAt(t, 9.99).out[0], 0, 'snap puścił przed końcem');
  assert.equal(sampleAt(t, 10).out[0], 1000, 'snap nie przeskoczył na końcu');
});

test('ease różni się od linear w środku, a zgadza na końcach', () => {
  const mk = (ease: 'linear' | 'ease'): ReturnType<typeof compilePoseTrack> =>
    compile([
      { f: 0, angles: { a: 0 } },
      { f: 100, angles: { a: 1000 }, ease },
    ]);
  const lin = mk('linear');
  const ez = mk('ease');
  assert.equal(sampleAt(lin, 0).out[0], sampleAt(ez, 0).out[0]);
  assert.equal(sampleAt(lin, 100).out[0], sampleAt(ez, 100).out[0]);
  assert.ok((sampleAt(ez, 25).out[0] ?? 0) < (sampleAt(lin, 25).out[0] ?? 0), 'ease nie zwolnił na wejściu');
  assert.ok((sampleAt(ez, 75).out[0] ?? 0) > (sampleAt(lin, 75).out[0] ?? 0), 'ease nie dogonił na wyjściu');
  assert.equal(sampleAt(ez, 50).out[0], 500);
});

test('próbkowanie poza końcem ścieżki przytrzymuje ostatni klucz', () => {
  const t = compile([
    { f: 0, angles: { a: 0 } },
    { f: 10, angles: { a: 1000 }, rx: 2, ry: 3 },
  ]);
  const far = sampleAt(t, 9999);
  assert.equal(far.out[0], 1000);
  assert.equal(far.root.rx, 2);
  assert.equal(far.root.ry, 3);
});

test('klucze o zerowej rozpiętości nie dzielą przez zero', () => {
  const t = compile([
    { f: 5, angles: { a: 0 } },
    { f: 5, angles: { a: 1000 } },
  ]);
  const v = sampleAt(t, 5).out[0] ?? NaN;
  assert.ok(Number.isFinite(v), `NaN przy zerowej rozpiętości: ${v}`);
});

test('przesunięcie roota interpoluje się liniowo, także przy ease', () => {
  const t = compile([
    { f: 0, angles: {}, rx: 0, ry: 0 },
    { f: 10, angles: {}, rx: 1, ry: -2, ease: 'linear' },
  ]);
  const mid = sampleAt(t, 5).root;
  assert.ok(Math.abs(mid.rx - 0.5) < 1e-6);
  assert.ok(Math.abs(mid.ry + 1) < 1e-6);
});

test('samePose nie alokuje — pisze do podanych buforów i zwraca ten sam obiekt', () => {
  const t = compile([{ f: 0, angles: { a: 7 } }]);
  const out = new Float32Array(3);
  const root: PoseSample = { rx: 9, ry: 9 };
  const got = samplePose(t, 0, out, root);
  assert.equal(got, root, 'zwrócił inny obiekt niż dostał');
  assert.equal(out[0], 7);
});

test('loopFrame zawija w obrębie ścieżki, także dla ujemnych', () => {
  const t = compile([
    { f: 0, angles: {} },
    { f: 10, angles: {} },
  ]);
  assert.equal(loopFrame(t, 0), 0);
  assert.equal(loopFrame(t, 9), 9);
  assert.equal(loopFrame(t, 10), 0);
  assert.equal(loopFrame(t, 23), 3);
  assert.equal(loopFrame(t, -1), 9);
  // ścieżka o zerowym czasie trwania nie dzieli przez zero
  assert.equal(loopFrame(compile([{ f: 0, angles: {} }]), 5), 0);
});

// ---------------------------------------------------------------------------
// Kinematyka prosta
// ---------------------------------------------------------------------------

test('root siada dokładnie tam, gdzie każe pozycja postaci', () => {
  const skel = chain(1);
  const out = new Float32Array(4);
  computeBones(skel, Float32Array.from([0]), 3, -7, out);
  assert.ok(Math.abs((out[2] ?? 0) - 3) < 1e-6);
  assert.ok(Math.abs((out[3] ?? 0) + 7) < 1e-6);
});

test('kąt 0 patrzy w +X, 1024 w +Y (czyli w dół) — zgodnie z osią Y symulacji', () => {
  const skel = chain(1);
  const out = new Float32Array(4);

  computeBones(skel, Float32Array.from([0]), 0, 0, out);
  assert.ok(Math.abs((out[0] ?? 0) - 1) < 1e-6, 'cos(0) != 1');
  assert.ok(Math.abs(out[1] ?? 0) < 1e-6, 'sin(0) != 0');

  computeBones(skel, Float32Array.from([1024]), 0, 0, out);
  assert.ok(Math.abs(out[0] ?? 0) < 1e-6);
  assert.ok(Math.abs((out[1] ?? 0) - 1) < 1e-6, '1024 nie wskazuje w dół');
});

test('dziecko zaczepia się na końcu rodzica przy attach = 1, a u nasady przy 0', () => {
  const skel = makeSkeleton([
    { name: 'root', parent: -1, len: 2, rest: 0 },
    { name: 'tip', parent: 0, len: 1, attach: 1 },
    { name: 'base', parent: 0, len: 1, attach: 0 },
    { name: 'mid', parent: 0, len: 1, attach: 0.5 },
  ]);
  const out = new Float32Array(4 * 4);
  computeBones(skel, new Float32Array(4), 0, 0, out);

  assert.ok(Math.abs((out[1 * 4 + 2] ?? 0) - 2) < 1e-6, 'attach=1 nie trafił w koniec rodzica');
  assert.ok(Math.abs(out[2 * 4 + 2] ?? 0) < 1e-6, 'attach=0 nie trafił w nasadę rodzica');
  assert.ok(Math.abs((out[3 * 4 + 2] ?? 0) - 1) < 1e-6, 'attach=0.5 nie trafił w środek rodzica');
});

test('kąt dziecka jest LOKALNY — składa się z kątem rodzica', () => {
  const skel = makeSkeleton([
    { name: 'root', parent: -1, len: 1 },
    { name: 'child', parent: 0, len: 1 },
  ]);
  const out = new Float32Array(8);
  // rodzic 512 (45°), dziecko +512 lokalnie → świat 1024 (90°, czyli w dół)
  computeBones(skel, Float32Array.from([512, 512]), 0, 0, out);
  assert.ok(Math.abs(out[4] ?? 0) < 1e-5, `cos świata dziecka = ${out[4]}, oczekiwano 0`);
  assert.ok(Math.abs((out[5] ?? 0) - 1) < 1e-5, `sin świata dziecka = ${out[5]}, oczekiwano 1`);
});

test('łańcuch kości sumuje kąty przez całą głębokość', () => {
  const skel = chain(5);
  const local = Float32Array.from([256, 256, 256, 256, 256]);
  const out = new Float32Array(5 * 4);
  computeBones(skel, local, 0, 0, out);
  for (let i = 0; i < 5; i++) {
    const expected = wrapAngle(256 * (i + 1)) * ((Math.PI * 2) / 4096);
    assert.ok(Math.abs((out[i * 4] ?? 0) - Math.cos(expected)) < 1e-5, `kość ${i}: zły cos`);
    assert.ok(Math.abs((out[i * 4 + 1] ?? 0) - Math.sin(expected)) < 1e-5, `kość ${i}: zły sin`);
  }
});

test('boneTip trafia w koniec kości', () => {
  const skel = makeSkeleton([{ name: 'root', parent: -1, len: 2.5 }]);
  const out = new Float32Array(4);
  computeBones(skel, Float32Array.from([1024]), 1, 1, out);
  const tip = { x: 0, y: 0 };
  boneTip(skel, out, 0, tip);
  // kąt 1024 = w dół, więc koniec jest 2.5 poniżej nasady
  assert.ok(Math.abs(tip.x - 1) < 1e-5, `tip.x = ${tip.x}`);
  assert.ok(Math.abs(tip.y - 3.5) < 1e-5, `tip.y = ${tip.y}`);
});

test('invApply jest odwrotnością transformacji kości', () => {
  const skel = humanoid();
  const out = new Float32Array(skel.count * 4);
  const local = new Float32Array(skel.count);
  for (let i = 0; i < skel.count; i++) local[i] = (i * 377) % 4096;
  computeBones(skel, local, 1.5, -2.25, out);

  const back = { x: 0, y: 0 };
  for (let i = 0; i < skel.count; i++) {
    for (const [x, y] of [
      [0, 0],
      [0.3, -0.2],
      [-1.1, 4.4],
    ] as const) {
      const world = applyXf(out, i, x, y);
      invApply(out, i, world.x, world.y, back);
      assert.ok(Math.abs(back.x - x) < 1e-4, `kość ${i}: x ${back.x} != ${x}`);
      assert.ok(Math.abs(back.y - y) < 1e-4, `kość ${i}: y ${back.y} != ${y}`);
    }
  }
});

test('computeBones jest czystą funkcją wejścia — te same kąty, te same macierze', () => {
  const skel = humanoid();
  const local = new Float32Array(skel.count);
  for (let i = 0; i < skel.count; i++) local[i] = (i * 911) % 4096;
  const a = new Float32Array(skel.count * 4);
  const b = new Float32Array(skel.count * 4);
  computeBones(skel, local, 0.5, -1, a);
  computeBones(skel, local, 0.5, -1, b);
  assert.deepEqual(Array.from(a), Array.from(b));

  // i nie zależy od zawartości bufora wyjściowego z poprzedniej klatki
  const dirty = new Float32Array(skel.count * 4).fill(7);
  computeBones(skel, local, 0.5, -1, dirty);
  assert.deepEqual(Array.from(dirty), Array.from(a));
});
