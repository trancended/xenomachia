// Budowa siatki postaci (`skin-build.ts`) — wypalana RAZ, przy wczytaniu.
//
// Siatka jest jedyną rzeczą w renderze, której NIE da się poprawić w czasie gry:
// bufor wierzchołków powstaje przy wczytaniu i do końca meczu się go nie dotyka
// (05-RENDER §3, §7). Błąd tutaj zostaje na cały mecz, a wychodzi wyłącznie na
// oczy — dlatego te testy istnieją.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSkinArrays,
  segmentsFor,
  SHADE_BACK,
  SHADE_FRONT,
  SHADE_MID,
} from '../src/skin-build.ts';
import { applyXf, chain, humanoid, makeSkeleton, sameArray } from './helpers.ts';

// ---------------------------------------------------------------------------
// Segmentacja
// ---------------------------------------------------------------------------

test('segmentsFor trzyma się przedziału 4..12 i rośnie z długością kości', () => {
  assert.equal(segmentsFor(0), 4);
  assert.equal(segmentsFor(-5), 4, 'ujemna długość nie może dać ujemnej liczby segmentów');
  assert.equal(segmentsFor(1000), 12);
  let prev = 0;
  for (let len = 0; len <= 3; len += 0.05) {
    const s = segmentsFor(len);
    assert.ok(s >= 4 && s <= 12, `poza przedziałem: ${s}`);
    assert.ok(s >= prev, 'liczba segmentów zmalała przy dłuższej kości');
    prev = s;
  }
});

// ---------------------------------------------------------------------------
// Spójność buforów
// ---------------------------------------------------------------------------

test('długości wszystkich atrybutów zgadzają się z liczbą wierzchołków', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  assert.equal(a.position.length, a.vertexCount * 2);
  assert.equal(a.parentPosition.length, a.vertexCount * 2);
  assert.equal(a.uv.length, a.vertexCount * 2);
  assert.equal(a.skin.length, a.vertexCount * 4);
  assert.equal(a.shade.length, a.vertexCount * 2);
  assert.equal(a.index.length, a.triangleCount * 3);
  assert.equal(a.order.length, skel.count);
});

test('każdy indeks wskazuje na istniejący wierzchołek', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  for (let i = 0; i < a.index.length; i++) {
    const v = a.index[i] ?? -1;
    assert.ok(v >= 0 && v < a.vertexCount, `indeks ${v} poza siatką (${a.vertexCount} wierzchołków)`);
  }
});

test('liczba wierzchołków wynika z liczby segmentów każdej kości', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  let expected = 0;
  for (let i = 0; i < skel.count; i++) expected += (segmentsFor(skel.len[i] ?? 0) + 1) * 2;
  assert.equal(a.vertexCount, expected);
});

// ---------------------------------------------------------------------------
// TA SAMA KOŚĆ → TA SAMA SIATKA
// ---------------------------------------------------------------------------

test('ten sam szkielet zbudowany dwa razy daje siatkę identyczną co do bitu', () => {
  const a = buildSkinArrays(humanoid(), humanoid().names);
  const b = buildSkinArrays(humanoid(), humanoid().names);
  assert.ok(sameArray(a.position, b.position), 'pozycje się różnią');
  assert.ok(sameArray(a.parentPosition, b.parentPosition), 'pozycje w przestrzeni rodzica się różnią');
  assert.ok(sameArray(a.uv, b.uv), 'UV się różnią');
  assert.ok(sameArray(a.skin, b.skin), 'wagi skinningu się różnią');
  assert.ok(sameArray(a.shade, b.shade), 'przyciemnienia się różnią');
  assert.ok(sameArray(a.index, b.index), 'indeksy się różnią');
  assert.deepEqual(a.order, b.order);
});

test('dwie kości o tych samych wymiarach mają IDENTYCZNĄ geometrię lokalną', () => {
  // To jest sedno wymagania „ta sama kość → ta sama siatka": geometria kości
  // zależy WYŁĄCZNIE od jej wymiarów, nie od miejsca w łańcuchu ani od tego,
  // która jest po drodze. Gdyby zależała, dwie identyczne kończyny wyglądałyby
  // różnie i nikt by nie wiedział dlaczego.
  const skel = makeSkeleton([
    { name: 'root', parent: -1, len: 0.5, halfW0: 0.1, halfW1: 0.08 },
    { name: 'x_one', parent: 0, len: 0.37, halfW0: 0.07, halfW1: 0.05 },
    { name: 'x_two', parent: 1, len: 0.37, halfW0: 0.07, halfW1: 0.05 },
  ]);
  const a = buildSkinArrays(skel, skel.names);

  const vertsPerBone = (i: number): number => (segmentsFor(skel.len[i] ?? 0) + 1) * 2;
  // order = [] + [root, x_one, x_two] + [] — bez prefiksów l_/r_ kolejność jest wejściowa
  assert.deepEqual(a.order, [0, 1, 2]);

  const start1 = vertsPerBone(0);
  const start2 = start1 + vertsPerBone(1);
  const n = vertsPerBone(1);
  assert.equal(n, vertsPerBone(2));

  for (let v = 0; v < n; v++) {
    assert.equal(a.position[(start1 + v) * 2], a.position[(start2 + v) * 2], `x wierzchołka ${v}`);
    assert.equal(a.position[(start1 + v) * 2 + 1], a.position[(start2 + v) * 2 + 1], `y wierzchołka ${v}`);
    assert.equal(a.uv[(start1 + v) * 2], a.uv[(start2 + v) * 2], `u wierzchołka ${v}`);
    assert.equal(a.uv[(start1 + v) * 2 + 1], a.uv[(start2 + v) * 2 + 1], `v wierzchołka ${v}`);
    // szerokość w tym punkcie też musi się zgadzać
    assert.equal(a.shade[(start1 + v) * 2 + 1], a.shade[(start2 + v) * 2 + 1], `grubość w ${v}`);
  }
});

// ---------------------------------------------------------------------------
// BRAK ZDEGENEROWANYCH TRÓJKĄTÓW
// ---------------------------------------------------------------------------

/** Podwojone pole trójkąta w przestrzeni kości. */
function area2(a: Float32Array, i0: number, i1: number, i2: number): number {
  const ax = a[i0 * 2] ?? 0;
  const ay = a[i0 * 2 + 1] ?? 0;
  const bx = a[i1 * 2] ?? 0;
  const by = a[i1 * 2 + 1] ?? 0;
  const cx = a[i2 * 2] ?? 0;
  const cy = a[i2 * 2 + 1] ?? 0;
  return Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay));
}

test('siatka nie zawiera ANI JEDNEGO trójkąta o zerowym polu', () => {
  // Trójkąt o zerowym polu nie rysuje niczego, a przechodzi przez cały potok:
  // transformację wierzchołków, skinning, setup rasteryzatora. To czysty koszt
  // bez obrazu. Zaokrąglony czubek kości to miejsce, w którym takie trójkąty
  // powstają najłatwiej — obie krawędzie schodzą się tam do jednego punktu.
  for (const skel of [humanoid(), chain(4), makeSkeleton([{ name: 'solo', parent: -1, len: 2.4 }])]) {
    const a = buildSkinArrays(skel, skel.names);
    for (let t = 0; t < a.triangleCount; t++) {
      const i0 = a.index[t * 3] ?? 0;
      const i1 = a.index[t * 3 + 1] ?? 0;
      const i2 = a.index[t * 3 + 2] ?? 0;
      assert.notEqual(i0, i1, `trójkąt ${t}: powtórzony indeks`);
      assert.notEqual(i1, i2, `trójkąt ${t}: powtórzony indeks`);
      assert.notEqual(i0, i2, `trójkąt ${t}: powtórzony indeks`);
      assert.ok(area2(a.position, i0, i1, i2) > 1e-9, `trójkąt ${t} ma zerowe pole`);
    }
  }
});

test('każdy wierzchołek należy do co najmniej jednego trójkąta', () => {
  // Wierzchołek osierocony to bajty przesyłane na GPU bez powodu.
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  const used = new Uint8Array(a.vertexCount);
  for (let i = 0; i < a.index.length; i++) used[a.index[i] ?? 0] = 1;
  for (let v = 0; v < a.vertexCount; v++) {
    assert.equal(used[v], 1, `wierzchołek ${v} nie należy do żadnego trójkąta`);
  }
});

test('sylwetka mieści się w wymiarach kości — czubek zwężony, nasada pełna', () => {
  const skel = makeSkeleton([{ name: 'solo', parent: -1, len: 1, halfW0: 0.2, halfW1: 0.1 }]);
  const a = buildSkinArrays(skel, skel.names);
  for (let v = 0; v < a.vertexCount; v++) {
    const u = a.uv[v * 2] ?? 0;
    const x = a.position[v * 2] ?? 0;
    const y = a.position[v * 2 + 1] ?? 0;
    assert.ok(u >= 0 && u <= 1, `u poza zakresem: ${u}`);
    assert.ok(Math.abs(x - u * 1) < 1e-6, 'x nie leży wzdłuż kości');
    // szerokość interpoluje 0.2 → 0.1 i nigdzie jej nie przekracza
    assert.ok(Math.abs(y) <= 0.2 + 1e-6, `kość szersza niż zadano: ${y}`);
  }
  // nasada zostaje PEŁNEJ szerokości — zwężenie w stawie zrobiłoby dziurę
  const baseHalf = Math.max(Math.abs(a.position[1] ?? 0), Math.abs(a.position[3] ?? 0));
  assert.ok(Math.abs(baseHalf - 0.2) < 1e-6, `nasada zwężona do ${baseHalf}`);
});

// ---------------------------------------------------------------------------
// Kolejność rysowania i głębia
// ---------------------------------------------------------------------------

test('kolejność rysowania: kończyny `l_` na spodzie, tors w środku, `r_` na wierzchu', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  const nameAt = (i: number): string => skel.names[i] ?? '';
  const kind = (i: number): number => (nameAt(i).startsWith('l_') ? 0 : nameAt(i).startsWith('r_') ? 2 : 1);

  let prev = -1;
  for (const bi of a.order) {
    const k = kind(bi);
    assert.ok(k >= prev, `kość ${nameAt(bi)} wypadła poza swoją grupą`);
    prev = k;
  }
  assert.equal(a.order.length, skel.count);
  assert.equal(new Set(a.order).size, skel.count, 'kość powtórzona albo zgubiona w kolejności');
});

test('przyciemnienie głębi wynika z prefiksu nazwy kości', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  let v = 0;
  for (const bi of a.order) {
    const name = skel.names[bi] ?? '';
    const want = name.startsWith('l_') ? SHADE_BACK : name.startsWith('r_') ? SHADE_FRONT : SHADE_MID;
    const verts = (segmentsFor(skel.len[bi] ?? 0) + 1) * 2;
    for (let i = 0; i < verts; i++, v++) {
      assert.equal(a.shade[v * 2], want, `kość ${name}: złe przyciemnienie`);
    }
  }
  assert.ok(SHADE_BACK < SHADE_MID && SHADE_MID <= SHADE_FRONT, 'skala głębi nie rośnie ku widzowi');
});

test('bez nazw kości wszystko idzie w kolejności wejściowej i z głębią środkową', () => {
  const skel = chain(3);
  const a = buildSkinArrays(skel);
  assert.deepEqual(a.order, [0, 1, 2]);
  for (let v = 0; v < a.vertexCount; v++) assert.equal(a.shade[v * 2], SHADE_MID);
});

// ---------------------------------------------------------------------------
// Skinning dwukościowy
// ---------------------------------------------------------------------------

test('atrybut skin niesie własną kość, rodzica i indeks segmentu', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  let v = 0;
  for (const bi of a.order) {
    const parent = skel.parent[bi] ?? -1;
    const verts = (segmentsFor(skel.len[bi] ?? 0) + 1) * 2;
    for (let i = 0; i < verts; i++, v++) {
      assert.equal(a.skin[v * 4], bi, 'zły indeks kości');
      // root wskazuje sam na siebie — shader indeksuje uBones[pi] bezwarunkowo
      assert.equal(a.skin[v * 4 + 1], parent < 0 ? bi : parent, 'zły indeks rodzica');
      assert.ok((a.skin[v * 4 + 2] ?? 0) >= 0 && (a.skin[v * 4 + 2] ?? 0) <= 1, 'waga poza 0..1');
      assert.equal(a.skin[v * 4 + 3], skel.segment[bi], 'zły segment morfologii');
    }
  }
});

test('kości bez rodzica mają wagę 1 i pozycję rodzica równą własnej', () => {
  const skel = chain(2);
  const a = buildSkinArrays(skel, skel.names);
  const rootVerts = (segmentsFor(skel.len[0] ?? 0) + 1) * 2;
  for (let v = 0; v < rootVerts; v++) {
    assert.equal(a.skin[v * 4 + 2], 1, 'root nie ma pełnej wagi');
    assert.equal(a.position[v * 2], a.parentPosition[v * 2]);
    assert.equal(a.position[v * 2 + 1], a.parentPosition[v * 2 + 1]);
  }
});

test('waga rośnie wzdłuż kości: przy nasadzie mieszamy z rodzicem, dalej już nie', () => {
  const skel = makeSkeleton([
    { name: 'root', parent: -1, len: 1 },
    { name: 'child', parent: 0, len: 1 },
  ]);
  const a = buildSkinArrays(skel, skel.names);
  const start = (segmentsFor(1) + 1) * 2;
  let prev = -1;
  for (let v = start; v < a.vertexCount; v++) {
    const w = a.skin[v * 4 + 2] ?? 0;
    assert.ok(w >= prev - 1e-6, 'waga zmalała wzdłuż kości');
    prev = w;
  }
  assert.ok((a.skin[start * 4 + 2] ?? 1) < 1, 'nasada nie miesza się z rodzicem');
  assert.equal(a.skin[(a.vertexCount - 1) * 4 + 2], 1, 'koniec kości nie ma pełnej wagi własnej');
});

test('pozycja w przestrzeni RODZICA opisuje TEN SAM punkt co pozycja własna', () => {
  // To jest niezmiennik, bez którego staw rozjeżdża się przy każdym zgięciu:
  // ten sam wierzchołek policzony przez macierz własnej kości i przez macierz
  // rodzica MUSI w bind pose wypaść w tym samym miejscu. Shader miesza te dwa
  // wyniki wagą — gdyby opisywały różne punkty, mieszanie rozerwałoby siatkę.
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  let v = 0;
  for (const bi of a.order) {
    const parent = skel.parent[bi] ?? -1;
    const verts = (segmentsFor(skel.len[bi] ?? 0) + 1) * 2;
    for (let i = 0; i < verts; i++, v++) {
      if (parent < 0) continue;
      const self = applyXf(skel.bind, bi, a.position[v * 2] ?? 0, a.position[v * 2 + 1] ?? 0);
      const viaParent = applyXf(skel.bind, parent, a.parentPosition[v * 2] ?? 0, a.parentPosition[v * 2 + 1] ?? 0);
      assert.ok(
        Math.abs(self.x - viaParent.x) < 1e-4 && Math.abs(self.y - viaParent.y) < 1e-4,
        `kość ${skel.names[bi]}, wierzchołek ${i}: (${self.x},${self.y}) != (${viaParent.x},${viaParent.y})`,
      );
    }
  }
});

test('siatka nie zawiera NaN ani nieskończoności', () => {
  const skel = humanoid();
  const a = buildSkinArrays(skel, skel.names);
  for (const [name, arr] of [
    ['position', a.position],
    ['parentPosition', a.parentPosition],
    ['uv', a.uv],
    ['skin', a.skin],
    ['shade', a.shade],
  ] as const) {
    for (let i = 0; i < arr.length; i++) {
      assert.ok(Number.isFinite(arr[i] ?? NaN), `${name}[${i}] = ${arr[i]}`);
    }
  }
});

test('kość o zerowej długości nie psuje siatki', () => {
  // Content potrafi przysłać zdegenerowaną kość (np. pomocniczy punkt
  // zaczepienia). Ma zniknąć z obrazu, a nie zatruć bufora NaN-ami.
  const skel = makeSkeleton([
    { name: 'root', parent: -1, len: 1 },
    { name: 'zero', parent: 0, len: 0, halfW0: 0, halfW1: 0 },
  ]);
  const a = buildSkinArrays(skel, skel.names);
  for (let i = 0; i < a.position.length; i++) assert.ok(Number.isFinite(a.position[i] ?? NaN));
  for (let t = 0; t < a.triangleCount; t++) {
    const i0 = a.index[t * 3] ?? 0;
    const i1 = a.index[t * 3 + 1] ?? 0;
    const i2 = a.index[t * 3 + 2] ?? 0;
    assert.ok(area2(a.position, i0, i1, i2) > 1e-9, `trójkąt ${t} ma zerowe pole`);
  }
});
