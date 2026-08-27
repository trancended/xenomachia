// Arytmetyka stałoprzecinkowa Q16.16 — fundament determinizmu.
// docs/02-DETERMINIZM.md §2.
//
// REGUŁA NADRZĘDNA: każde obcięcie idzie W STRONĘ ZERA. Konsekwentnie, bez
// wyjątków. Mieszanka `| 0` (do zera) i `Math.floor` (w dół) daje asymetrię
// znaku: postać idąca w lewo porusza się minimalnie inaczej niż idąca w prawo.
// Wygląda to na błąd balansu, a jest błędem arytmetyki. Pilnuje tego test
// symetrii lustrzanej.
//
// W tym pliku wolno używać `number` jako pojemnika na liczbę całkowitą —
// wszystkie operacje na doublach ograniczone są do wartości całkowitych
// < 2^53, gdzie IEEE-754 `+ - * /` są dokładne i zdefiniowane co do bitu przez
// specyfikację ECMAScript. Zakazane są wyłącznie funkcje o niedookreślonym
// wyniku: Math.sin/cos/tan/sqrt/pow/exp/log.

import { Q_SHIFT, Q_ONE, ANGLE_FULL, ANGLE_MASK, SIN_TABLE_SIZE } from '@xeno/proto';

export const Q = Q_SHIFT;
export const ONE = Q_ONE;
export const HALF = Q_ONE >> 1;
export const INT32_MIN = -2147483648;
export const INT32_MAX = 2147483647;

/** Liczba całkowita → Q16.16. Poza zakresem ±32767 wynik jest bez sensu. */
export function fromInt(n: number): number {
  return (n << Q) | 0;
}

/**
 * Q16.16 → liczba całkowita, obcięcie w stronę zera.
 *
 * `-q` dla q = INT32_MIN nie mieści się w int32, więc przesuwamy `>>>`
 * (operuje na ToUint32, gdzie 2^31 jest reprezentowalne) i dopiero potem
 * negujemy. Wersja z `>>` dawała dla INT32_MIN wynik +32768 zamiast −32768.
 */
export function toInt(q: number): number {
  return q < 0 ? -((-q) >>> Q) : q >> Q;
}

/** Q16.16 → float. WYŁĄCZNIE render i testy. */
export function toFloat(q: number): number {
  return q / ONE;
}

/**
 * Float → Q16.16, obcięcie w stronę zera.
 * WYŁĄCZNIE narzędzia budujące content i testy — nigdy w tick().
 */
export function fromFloat(f: number): number {
  const v = f * ONE;
  return (v < 0 ? -Math.floor(-v) : Math.floor(v)) | 0;
}

/**
 * Mnożenie Q16.16 × Q16.16 → Q16.16.
 *
 * Iloczyn dwóch Q16.16 to Q32.32 — 64 bity, których JS nie ma. Naiwne
 * `(a * b) >> 16` przepełnia się przy |a| > 2^15 i daje teleportujące się
 * postacie (docs/02-DETERMINIZM.md pułapka #1). Stąd rozbicie na połówki
 * i `Math.imul`.
 *
 * Wersja z dokumentu obcina W DÓŁ (człon `al*bl >>> 16` jest nieujemny, więc
 * całość to floor). Tutaj dokładamy korektę: dla iloczynu ujemnego z niezerową
 * resztą dodajemy 1, żeby obcięcie szło w stronę zera — inaczej test symetrii
 * lustrzanej nie ma prawa przejść.
 *
 * Wynik jest zawijany do int32 (jak każda operacja bitowa w JS). Parytet
 * z `BigInt.asIntN(32, (a*b) / 65536n)` pilnuje test.
 */
export function mulQ(a: number, b: number): number {
  const ah = a >> 16;
  const al = a & 0xffff;
  const bh = b >> 16;
  const bl = b & 0xffff;
  const low = Math.imul(al, bl) >>> 0; // al,bl bez znaku → iloczyn < 2^32
  let r = ((Math.imul(ah, bh) << 16) + Math.imul(ah, bl) + Math.imul(al, bh) + (low >>> 16)) | 0;
  // korekta do zera: iloczyn ujemny (różne znaki) i niezerowa część ułamkowa
  if ((a ^ b) < 0 && (low & 0xffff) !== 0) r = (r + 1) | 0;
  return r;
}

/**
 * Dzielenie Q16.16 / Q16.16 → Q16.16, obcięcie w stronę zera.
 *
 * Naiwne `(a * ONE / b) | 0` jest deterministyczne, ale NIE jest dokładne:
 * licznik ma do 2^47, a poprawnie zaokrąglone dzielenie double potrafi przejść
 * przez granicę liczby całkowitej i zmienić wynik obcięcia o 1. Stąd dzielenie
 * długie w dwóch krokach z jawną resztą — każdy iloczyn pośredni mieści się
 * w 2^53, więc wszystko jest dokładne.
 *
 * Dzielenie przez zero zwraca 0 (symulacja nie ma prawa rzucić wyjątku
 * w środku resymulacji rollbacku).
 */
export function divQ(a: number, b: number): number {
  if (b === 0) return 0;
  let neg = false;
  let n = a;
  let d = b;
  if (n < 0) {
    n = -n;
    neg = !neg;
  }
  if (d < 0) {
    d = -d;
    neg = !neg;
  }
  // krok 1: część całkowita ilorazu n/d (n, d < 2^31 → iloczyny dokładne)
  let q0 = Math.floor(n / d);
  let r0 = n - q0 * d;
  if (r0 < 0) {
    q0 -= 1;
    r0 += d;
  } else if (r0 >= d) {
    q0 += 1;
    r0 -= d;
  }
  // krok 2: 16 bitów ułamka z reszty (r0 * 65536 < 2^47 → dokładne)
  const t = r0 * 65536;
  let q1 = Math.floor(t / d);
  const r1 = t - q1 * d;
  if (r1 < 0) q1 -= 1;
  else if (r1 >= d) q1 += 1;

  const q = q0 * 65536 + q1;
  return (neg ? -q : q) | 0;
}

/** Wartość bezwzględna. */
export function absQ(a: number): number {
  return a < 0 ? (-a | 0) : a;
}

export function signQ(a: number): number {
  return a < 0 ? -1 : a > 0 ? 1 : 0;
}

export function clampQ(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function minQ(a: number, b: number): number {
  return a < b ? a : b;
}

export function maxQ(a: number, b: number): number {
  return a > b ? a : b;
}

/** Liniowa interpolacja w Q16.16; `t` w Q16.16 z przedziału [0, 1]. */
export function lerpQ(a: number, b: number, t: number): number {
  return (a + mulQ(b - a, t)) | 0;
}

// ---------------------------------------------------------------------------
// Pierwiastek — Newton/bit-by-bit na liczbach całkowitych.
// ---------------------------------------------------------------------------

/**
 * Pierwiastek całkowity z `n` (n ≥ 0, n < 2^52). Metoda bit-po-bicie: same
 * dodawania, odejmowania i dzielenia przez potęgi dwójki na liczbach
 * całkowitych — dokładne w double i identyczne w każdym silniku.
 */
export function isqrt(n: number): number {
  if (n <= 0) return 0;
  let num = n;
  let res = 0;
  // największa potęga 4 nie większa niż num
  let bit = 4503599627370496; // 2^52
  while (bit > num) bit /= 4;
  // UWAGA: warunek to `bit >= 1`, NIE `bit !== 0`. `bit /= 4` na doublach nigdy
  // nie da dokładnego zera — schodzi w denormale (~537 dodatkowych obrotów),
  // a każdy z nich robi `res /= 2` i kasuje wynik. Wersja z poprzedniej sesji
  // miała `bit !== 0` i zwracała 0 praktycznie zawsze.
  while (bit >= 1) {
    const t = res + bit;
    if (num >= t) {
      num -= t;
      res = res / 2 + bit;
    } else {
      res = res / 2;
    }
    bit /= 4;
  }
  return res;
}

/**
 * Pierwiastek z liczby Q16.16 → Q16.16.
 * sqrt(x/2^16) w Q16.16 = isqrt(x * 2^16). Argument ujemny → 0.
 */
export function sqrtQ(x: number): number {
  if (x <= 0) return 0;
  return isqrt(x * 65536) | 0;
}

// ---------------------------------------------------------------------------
// Trygonometria — tablica lookupowa. docs/02-DETERMINIZM.md pułapka #3.
//
// Kąty są całkowite w Q12: 0..4095 = pełny obrót. Tablica ma SIN_TABLE_SIZE
// wpisów, czyli jeden wpis na ANGLE_FULL/SIN_TABLE_SIZE jednostek kąta;
// pomiędzy wpisami interpolujemy liniowo.
//
// Tablica jest budowana PRZY IMPORCIE MODUŁU, nie leniwie — leniwa
// inicjalizacja sprawia, że pierwszy tick robi coś innego niż tysięczny
// (docs/02-DETERMINIZM.md §6.1).
//
// Wartości liczone szeregiem Taylora na doublach: użyte są wyłącznie `+ - * /`,
// które specyfikacja ECMAScript definiuje co do bitu (w przeciwieństwie do
// Math.sin, który jest zależny od implementacji). Test porównuje tablicę
// z Math.sin z tolerancją — Math.sin wolno użyć w teście, nie w symulacji.
// ---------------------------------------------------------------------------

const ANGLE_PER_ENTRY = ANGLE_FULL / SIN_TABLE_SIZE;

/** sin dla x ∈ [−π/4, π/4] — szereg Taylora do x^13/13!. */
function sinPoly(x: number): number {
  const x2 = x * x;
  let t = x;
  let s = x;
  t = (-t * x2) / 6; // x^3/3!
  s += t;
  t = (-t * x2) / 20; // x^5/5!
  s += t;
  t = (-t * x2) / 42; // x^7/7!
  s += t;
  t = (-t * x2) / 72; // x^9/9!
  s += t;
  t = (-t * x2) / 110; // x^11/11!
  s += t;
  t = (-t * x2) / 156; // x^13/13!
  s += t;
  return s;
}

/** cos dla x ∈ [−π/4, π/4] — szereg Taylora do x^12/12!. */
function cosPoly(x: number): number {
  const x2 = x * x;
  let t = 1;
  let s = 1;
  t = (-t * x2) / 2; // x^2/2!
  s += t;
  t = (-t * x2) / 12; // x^4/4!
  s += t;
  t = (-t * x2) / 30; // x^6/6!
  s += t;
  t = (-t * x2) / 56; // x^8/8!
  s += t;
  t = (-t * x2) / 90; // x^10/10!
  s += t;
  t = (-t * x2) / 132; // x^12/12!
  s += t;
  return s;
}

/** π z dokładnością double — stała, nie wynik obliczenia. */
const PI = 3.141592653589793;

function buildSinTable(): Int32Array {
  const tab = new Int32Array(SIN_TABLE_SIZE);
  for (let i = 0; i < SIN_TABLE_SIZE; i++) {
    // kąt w radianach dla wpisu i
    const a = (i * 2 * PI) / SIN_TABLE_SIZE;
    // redukcja do [−π/4, π/4] + ćwiartka
    const quad = ((i * 4) / SIN_TABLE_SIZE) | 0; // 0..3
    const rem = a - (quad * PI) / 2;
    let v: number;
    switch (quad) {
      case 0:
        v = sinPoly(rem);
        break;
      case 1:
        v = cosPoly(rem);
        break;
      case 2:
        v = -sinPoly(rem);
        break;
      default:
        v = -cosPoly(rem);
        break;
    }
    const s = v * ONE;
    tab[i] = (s < 0 ? -Math.floor(-s) : Math.floor(s)) | 0;
  }
  return tab;
}

/** Tablica sinusa w Q16.16 dla kątów Q12. Budowana przy imporcie. */
export const SIN_TABLE: Int32Array = buildSinTable();

/** sin(kąt Q12) w Q16.16. Kąt jest zawijany do 0..ANGLE_FULL−1. */
export function sinQ(angle: number): number {
  const a = angle & ANGLE_MASK;
  const idx = (a / ANGLE_PER_ENTRY) | 0;
  const frac = a - idx * ANGLE_PER_ENTRY;
  const s0 = SIN_TABLE[idx] as number;
  if (frac === 0) return s0;
  const s1 = SIN_TABLE[(idx + 1) & (SIN_TABLE_SIZE - 1)] as number;
  // interpolacja liniowa: s0 + (s1−s0)·frac/ANGLE_PER_ENTRY, obcięcie do zera
  const d = (s1 - s0) * frac;
  const step = (d < 0 ? -Math.floor(-d / ANGLE_PER_ENTRY) : Math.floor(d / ANGLE_PER_ENTRY)) | 0;
  return (s0 + step) | 0;
}

/** cos(kąt Q12) w Q16.16. */
export function cosQ(angle: number): number {
  return sinQ(angle + (ANGLE_FULL >> 2));
}
