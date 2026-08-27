// Konwersja liczb z JSON-a na Q16.16.
//
// docs/04-CONTENT.md §3: „compile() zamienia je na Q16.16 JEDNYM, WSPÓLNYM
// zaokrągleniem (w stronę zera). Zaokrąglanie w dwóch miejscach różnymi
// regułami to gotowy desync."
//
// Dlatego w całym pakiecie istnieje dokładnie jedna funkcja, która wykonuje
// zaokrąglenie: `toQ`. Wszystko, co trafia do bufora jako /*Q*/, przechodzi
// przez nią i przez nic innego.

export const Q_SHIFT = 16;
export const Q_ONE = 1 << Q_SHIFT;

/** Największa i najmniejsza wartość, jaka mieści się w Q16.16 na Int32. */
export const Q_MAX = 32767.999985;
export const Q_MIN = -32768;

/**
 * Liczba zmiennoprzecinkowa → Q16.16, zaokrąglenie W STRONĘ ZERA.
 *
 * `Math.trunc` (a nie `Math.round`, `Math.floor` ani `| 0` na wyniku mnożenia)
 * jest tu jedyną dozwoloną regułą — patrz nagłówek pliku.
 */
export function toQ(v: number): number {
  if (!Number.isFinite(v)) {
    throw new RangeError(`toQ: wartość nie jest skończoną liczbą (${String(v)})`);
  }
  if (v > Q_MAX || v < Q_MIN) {
    throw new RangeError(`toQ: wartość ${v} nie mieści się w Q16.16 (zakres ${Q_MIN}..${Q_MAX})`);
  }
  return Math.trunc(v * Q_ONE) | 0;
}

/** Q16.16 → float. Wyłącznie do testów i do odczytu po stronie UI/renderu. */
export function fromQ(q: number): number {
  return q / Q_ONE;
}

/**
 * Skala autorska kości: `len`/`w0`/`w1` są w pliku JSON zapisane jako liczby
 * całkowite ×100 jednostki świata (packages/proto/src/content-schema.ts,
 * `BoneDef.len`), a w buforze mają być zwykłym Q16.16 w jednostkach świata
 * (pole `BN_LEN`, oznaczone w kontrakcie jako Q). Przeliczenie robimy TU,
 * jeden raz, i dalej idzie już wspólne `toQ`.
 */
export function boneToQ(centiUnits: number): number {
  return toQ(centiUnits / 100);
}
