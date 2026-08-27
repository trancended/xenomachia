// Budowa siatki z kości — CZYSTE tablice, bez pixi.js.
//
// Wydzielone z `skin.ts` z jednego konkretnego powodu: `new Geometry(...)`
// wymaga WebGL-a, a poprawność siatki (kolejność rysowania, wagi skinningu,
// pozycja w przestrzeni rodzica, zaokrąglenie czubka, liczba trójkątów) jest
// czystą matematyką i ma test w `node --test` bez GPU (05-RENDER §10).
// Gdyby te dwie rzeczy zostały w jednym pliku, siatka byłaby testowalna
// wyłącznie przez zrzut ekranu — czyli w praktyce wcale.
//
// Siatka powstaje RAZ, przy wczytaniu postaci. W czasie gry NIE dotykamy
// bufora wierzchołków — co klatkę zmienia się wyłącznie tablica macierzy kości
// w uniformie (05-RENDER §3, §7).

import type { Skeleton } from './rig.ts';

/** Ile segmentów wzdłuż kości — 4..12 zależnie od długości (§3). */
export function segmentsFor(len: number): number {
  return Math.max(4, Math.min(12, Math.round(4 + len * 5)));
}

/**
 * Przyciemnienie kończyn po dalszej stronie ciała — cała „głębia" rzutu bocznego.
 *
 * `Math.fround` nie jest ozdobnikiem: te wartości trafiają do `Float32Array`
 * i wracają z niego zaokrąglone do binary32. Bez domknięcia stała `0.92`
 * (double) nigdy nie jest równa temu, co przeczyta się z bufora
 * (`0.9200000166893005`), więc żaden test głębi nie może przejść na równości,
 * a każde porównanie musi udawać, że pracuje z tolerancją. Domknięcie tutaj
 * sprawia, że stała opisuje DOKŁADNIE tę liczbę, która pojedzie na GPU.
 */
export const SHADE_BACK = Math.fround(0.58);
export const SHADE_MID = Math.fround(0.92);
export const SHADE_FRONT = Math.fround(1.0);

/**
 * Od jakiego `u` zaczyna się zwężanie czubka i jaka jest jego MINIMALNA
 * szerokość względna.
 *
 * `TIP_MIN > 0` jest wymogiem poprawności, nie stylu. Przy `TIP_MIN = 0`
 * (pierwsza wersja) oba wierzchołki ostatniego pierścienia lądowały w jednym
 * punkcie `(len, 0)`, więc drugi trójkąt ostatniego quada miał ZEROWE POLE —
 * jeden taki trójkąt na każdą kość, zmierzone 8.0 % siatki. Trójkąt o zerowym
 * polu przechodzi całą transformację i skinning, a nie daje ani jednego
 * piksela. Czubek o szerokości 18 % i tak znika pod wygaszeniem alfy krawędzi
 * w `skin.ts`, więc sylwetka wygląda tak samo — tyle że bez odpadu.
 */
const TAPER_FROM = 0.86;
const TIP_MIN = 0.18;

/**
 * Poniżej tych wymiarów kość nie ma jak wyprodukować trójkąta o dodatnim polu:
 * przy zerowej długości wszystkie wierzchołki leżą na jednej prostej `x = 0`.
 * Content potrafi przysłać taką kość jako pomocniczy punkt zaczepienia — ma
 * zniknąć z obrazu, a nie zasypać bufor zdegenerowanymi trójkątami.
 */
const MIN_LEN = 1e-6;
const MIN_HALF_W = 1e-6;

export type SkinArrays = {
  /** punkt w przestrzeni KOŚCI (x wzdłuż, y w poprzek), 2 floaty na wierzchołek */
  position: Float32Array;
  /** ten sam punkt w przestrzeni RODZICA, policzony z bind pose */
  parentPosition: Float32Array;
  /** u = 0..1 wzdłuż kości, v = −1..1 w poprzek */
  uv: Float32Array;
  /** bone, parent, waga kości, indeks segmentu morfologii */
  skin: Float32Array;
  /** x = przyciemnienie głębi, y = połowa grubości w tym punkcie */
  shade: Float32Array;
  index: Uint32Array;
  vertexCount: number;
  triangleCount: number;
  /**
   * Kolejność rysowania kości: dalsze kończyny → tors → bliższe kończyny.
   *
   * NIEZMIENNIK, na którym stoi cały odczyt tej struktury: wierzchołki leżą
   * w buforze dokładnie w kolejności `order`, po `(segmentsFor(len) + 1) * 2`
   * na kość. Dlatego `order` listuje TYLKO kości, które wyemitowały geometrię —
   * kość zdegenerowana (patrz `MIN_LEN`) wypada stąd razem ze swoimi
   * wierzchołkami. Gdyby zostawała, każdy przebieg po buforze „po kolejności"
   * rozjechałby się o dziesięć wierzchołków na każdej takiej kości.
   */
  order: number[];
};

/**
 * Quad strip na kość.
 *
 * Kolejność rysowania wynika z NAZW: kończyny `l_` (dalsza strona ciała) idą
 * pierwsze i są przyciemnione, tors w środku, kończyny `r_` na wierzchu.
 * To jest cała głębia rzutu bocznego i kosztuje zero — żadnego sortowania
 * per klatka, żadnego bufora głębi.
 */
export function buildSkinArrays(skel: Skeleton, names?: readonly string[]): SkinArrays {
  const back: number[] = [];
  const mid: number[] = [];
  const front: number[] = [];
  const shadeOf = new Float32Array(skel.count).fill(SHADE_MID);

  for (let i = 0; i < skel.count; i++) {
    const n = names?.[i] ?? '';
    // Głębia wynika z NAZWY i przysługuje kości niezależnie od tego, czy coś
    // narysuje — klasyfikujemy najpierw, odsiewamy dopiero potem.
    if (n.startsWith('l_')) shadeOf[i] = SHADE_BACK;
    else if (n.startsWith('r_')) shadeOf[i] = SHADE_FRONT;

    if (!emitsGeometry(skel, i)) continue;
    if (n.startsWith('l_')) back.push(i);
    else if (n.startsWith('r_')) front.push(i);
    else mid.push(i);
  }
  const order = [...back, ...mid, ...front];

  const pos: number[] = [];
  const parentPos: number[] = [];
  const uv: number[] = [];
  const skin: number[] = [];
  const shade: number[] = [];
  const idx: number[] = [];
  const tmp = { x: 0, y: 0 };

  for (const bi of order) {
    const len = skel.len[bi] ?? 0;
    const w0 = skel.halfW0[bi] ?? 0;
    const w1 = skel.halfW1[bi] ?? 0;
    const parent = skel.parent[bi] ?? -1;
    const seg = skel.segment[bi] ?? -1;
    const segs = segmentsFor(len);
    const base = pos.length / 2;

    for (let j = 0; j <= segs; j++) {
      const u = j / segs;
      // Zaokrąglenie samego CZUBKA. Nasada zostaje pełnej szerokości, bo tam
      // kość wchodzi w rodzica i każde zwężenie zrobiłoby dziurę w stawie.
      // Czubek NIE schodzi do zera — patrz `TIP_MIN`.
      let cap = 1;
      if (u > TAPER_FROM) {
        const k = (u - TAPER_FROM) / (1 - TAPER_FROM);
        cap = Math.max(TIP_MIN, Math.sqrt(Math.max(0, 1 - k * k)));
      }
      const halfW = (w0 + (w1 - w0) * u) * cap;
      // Waga: przy nasadzie mieszamy z rodzicem, dalej niż ~30% długości już nie.
      const w = parent < 0 ? 1 : Math.min(1, 0.45 + u * 1.9);

      for (let s = -1; s <= 1; s += 2) {
        const x = u * len;
        const y = s * halfW;
        pos.push(x, y);
        uv.push(u, s);
        skin.push(bi, parent < 0 ? bi : parent, w, seg);
        shade.push(shadeOf[bi] ?? 1, Math.max(0.001, halfW));

        // Ten sam punkt w przestrzeni RODZICA, policzony z BIND POSE.
        // Bez tego staw się rozjeżdża przy każdym zgięciu.
        if (parent < 0) {
          parentPos.push(x, y);
        } else {
          const c = skel.bind[bi * 4] ?? 1;
          const sn = skel.bind[bi * 4 + 1] ?? 0;
          const tx = skel.bind[bi * 4 + 2] ?? 0;
          const ty = skel.bind[bi * 4 + 3] ?? 0;
          const wx = tx + c * x - sn * y;
          const wy = ty + sn * x + c * y;
          invApplyInto(skel.bind, parent, wx, wy, tmp);
          parentPos.push(tmp.x, tmp.y);
        }
      }

      if (j < segs) {
        const a = base + j * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
  }

  return {
    position: new Float32Array(pos),
    parentPosition: new Float32Array(parentPos),
    uv: new Float32Array(uv),
    skin: new Float32Array(skin),
    shade: new Float32Array(shade),
    index: new Uint32Array(idx),
    vertexCount: pos.length / 2,
    triangleCount: idx.length / 3,
    order,
  };
}

/**
 * Czy kość jest w stanie wyprodukować choć jeden trójkąt o dodatnim polu.
 *
 * Quad strip rozciąga się wzdłuż `len` i w poprzek o `halfW`. Zeruje się
 * którekolwiek z nich — wszystkie wierzchołki lądują na jednej prostej i cała
 * emisja to sam odpad.
 */
function emitsGeometry(skel: Skeleton, i: number): boolean {
  const len = skel.len[i] ?? 0;
  const w0 = skel.halfW0[i] ?? 0;
  const w1 = skel.halfW1[i] ?? 0;
  return len > MIN_LEN && Math.max(w0, w1) > MIN_HALF_W;
}

/** Odwrotność sztywnej transformacji (cos, sin, tx, ty) zastosowana do punktu. */
function invApplyInto(xf: Float32Array, i: number, x: number, y: number, out: { x: number; y: number }): void {
  const c = xf[i * 4] ?? 1;
  const s = xf[i * 4 + 1] ?? 0;
  const dx = x - (xf[i * 4 + 2] ?? 0);
  const dy = y - (xf[i * 4 + 3] ?? 0);
  out.x = c * dx + s * dy;
  out.y = -s * dx + c * dy;
}
