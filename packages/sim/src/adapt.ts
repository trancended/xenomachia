// Adaptacja planetarna: współczynnik A (GDD §5.2), zasób ADAPT i Acclimation
// (GDD §4.5), Null Chamber (GDD §5.3).
//
// Cały rachunek idzie w Q16.16 z pierwiastkiem CAŁKOWITOLICZBOWYM (`sqrtQ`).
// `Math.sqrt` jest zakazany nie dlatego, że jest niedokładny, tylko dlatego, że
// specyfikacja ECMAScript nie definiuje go co do bitu — dwa silniki mogą zwrócić
// wyniki różniące się ostatnim bitem, a to po przemnożeniu przez prędkość
// chodzenia daje dwie różne pozycje postaci i desync (docs/02-DETERMINIZM.md §2).
//
// Zasada projektowa z GDD §5.2, która jest tu ważniejsza od samego wzoru:
// **A stosuje się tylko do zadeklarowanego podzbioru statystyk**. Globalny
// podzbiór jest w masce `CH_ENV_SENSITIVE`, a podzbiór per ruch w `MV_ENV_SENSITIVE`.
// Zastosowanie A do wszystkiego znaczyłoby płaski mnożnik, przed którym GDD
// wprost ostrzega („inaczej to jest płaski mnożnik i nudy").

import {
  MAX_PLAYERS,
  ADAPT_MAX,
  TICK_HZ,
  playerBase,
  H_FLAGS,
  P_ADAPT,
  P_ADAPT_A,
  CH_NATIVE_G,
  CH_NATIVE_RHO,
  CH_NATIVE_LAMBDA,
  CH_NATIVE_T,
  CH_TOL_G,
  CH_TOL_RHO,
  CH_TOL_LAMBDA,
  CH_TOL_T,
  CH_ENV_SENSITIVE,
  AR_ENV_G,
  AR_ENV_RHO,
  AR_ENV_LAMBDA,
  AR_ENV_T,
  AR_FORCE_ADAPT_ONE,
  MV_ENV_SENSITIVE,
} from '@xeno/proto';

import { ONE, mulQ, divQ, absQ, sqrtQ, clampQ, fromInt } from './fixed.ts';
import { arenaField, charField, moveField, contentLoaded } from './content.ts';
import { charOffOf, arenaOff, HeaderFlag } from './state.ts';
import { P_ADAPT_FRAC, P_ACCLIM_TIMER } from './slots.ts';

// ---------------------------------------------------------------------------
// Stałe wzoru — GDD §5.2. Wszystkie obcięte w stronę zera, tą samą regułą
// co reszta symulacji (0.35 · 65536 = 22937.6 → 22937).
// ---------------------------------------------------------------------------

/** Wagi osi: w = (0.35, 0.25, 0.15, 0.25) dla (G, ρ, Λ, T). */
export const W_G = 22937;
export const W_RHO = 16384;
export const W_LAMBDA = 9830;
export const W_T = 16384;

/** A = clamp(1.15 − 0.15 · Δ, 0.80, 1.15). */
export const A_BASE = 75366; // 1.15
export const A_SLOPE = 9830; // 0.15
export const A_MIN = 52428; // 0.80
export const A_MAX = 75366; // 1.15

/**
 * Górne ograniczenie pojedynczego `z`. Przy tolerancji rzędu 0.1 i rozbieżności
 * rzędu 2.0 `z²` przekracza zakres Q16.16 i mnożenie cicho się zawija. A i tak
 * nie ma to znaczenia mechanicznego: Δ ≥ 2.34 już wysyca A na 0.80.
 */
const Z_CAP = fromInt(16);

/** Klatki Acclimation — GDD §4.5: 8 s z A = 1.0. */
export const ACCLIM_FRAMES = 8 * TICK_HZ;

/** Tempo ładowania ADAPT: (1 − A) · 1.8 na sekundę → na klatkę. */
const ADAPT_RATE = 1966; // 1.8 / 60 w Q16.16 (0.03 → 1966.08 → 1966)

// ---------------------------------------------------------------------------
// Współczynnik A
// ---------------------------------------------------------------------------

/** Jedna oś rozbieżności: z = |E − N| / σ, ograniczone do Z_CAP. */
function axisZ(env: number, native: number, tol: number): number {
  if (tol <= 0) return Z_CAP; // zerowa tolerancja = pełna kara, nie dzielenie przez zero
  const z = divQ(absQ((env - native) | 0), tol);
  return z > Z_CAP ? Z_CAP : z;
}

/**
 * Δ = sqrt(Σ w_i · z_i²) — rozbieżność wektora areny od wektora natywnego.
 * Wyeksportowane, bo pokazuje je tryb treningowy i narzędzia balansowe.
 */
export function adaptDelta(w: Int32Array, p: number): number {
  if (!contentLoaded()) return 0;
  const co = charOffOf(w, p);
  const ao = arenaOff(w);

  const zg = axisZ(arenaField(ao, AR_ENV_G), charField(co, CH_NATIVE_G), charField(co, CH_TOL_G));
  const zr = axisZ(arenaField(ao, AR_ENV_RHO), charField(co, CH_NATIVE_RHO), charField(co, CH_TOL_RHO));
  const zl = axisZ(
    arenaField(ao, AR_ENV_LAMBDA),
    charField(co, CH_NATIVE_LAMBDA),
    charField(co, CH_TOL_LAMBDA),
  );
  const zt = axisZ(arenaField(ao, AR_ENV_T), charField(co, CH_NATIVE_T), charField(co, CH_TOL_T));

  const sum =
    (mulQ(W_G, mulQ(zg, zg)) +
      mulQ(W_RHO, mulQ(zr, zr)) +
      mulQ(W_LAMBDA, mulQ(zl, zl)) +
      mulQ(W_T, mulQ(zt, zt))) |
    0;

  return sqrtQ(sum);
}

/** Czy ta runda ma wymuszone A = 1.00 (Null Chamber albo tryb turniejowy). */
export function adaptNulled(w: Int32Array): boolean {
  if (((w[H_FLAGS] as number) & HeaderFlag.NullAdapt) !== 0) return true;
  return contentLoaded() && arenaField(arenaOff(w), AR_FORCE_ADAPT_ONE) !== 0;
}

/** Surowe A z wektorów, bez Acclimation i bez Null Chamber. */
export function adaptRaw(w: Int32Array, p: number): number {
  return clampQ((A_BASE - mulQ(A_SLOPE, adaptDelta(w, p))) | 0, A_MIN, A_MAX);
}

// ---------------------------------------------------------------------------
// Krok klatkowy
// ---------------------------------------------------------------------------

/**
 * Liczy A obu graczy na tę klatkę i ładuje ADAPT.
 *
 * Wołane PRZED FSM, bo A wchodzi w prędkość chodzenia i wysokość skoku —
 * gdyby leciało po FSM, postać jedną klatkę na klatkę używałaby wartości
 * z poprzedniej ramki, co jest niewidoczne gołym okiem i widoczne w checksumie.
 */
export function adaptTick(w: Int32Array): void {
  const nulled = adaptNulled(w);

  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);

    const acclim = w[b + P_ACCLIM_TIMER] as number;
    if (acclim > 0) {
      w[b + P_ACCLIM_TIMER] = acclim - 1;
      w[b + P_ADAPT_A] = ONE;
      continue;
    }

    if (nulled) {
      w[b + P_ADAPT_A] = ONE;
      w[b + P_ADAPT] = 0;
      w[b + P_ADAPT_FRAC] = 0;
      continue;
    }

    const a = adaptRaw(w, p);
    w[b + P_ADAPT_A] = a;

    // ADAPT ładuje się TYLKO na wrogim środowisku (GDD §4.5) — bonus za dobry
    // counterpick nie może jeszcze dodatkowo napełniać zaworu bezpieczeństwa.
    if (a >= ONE) {
      w[b + P_ADAPT_FRAC] = 0;
      continue;
    }

    const gain = mulQ((ONE - a) | 0, ADAPT_RATE);
    const acc = ((w[b + P_ADAPT_FRAC] as number) + gain) | 0;
    const whole = acc >> 16;
    w[b + P_ADAPT_FRAC] = acc & 0xffff;

    const adapt = ((w[b + P_ADAPT] as number) + whole) | 0;
    if (adapt >= ADAPT_MAX) {
      // Pełny ADAPT → Acclimation: 8 s z A = 1.0 i +10% speed (bonus prędkości
      // czyta `fsm.walkSpeed` z `P_ACCLIM_TIMER`).
      w[b + P_ADAPT] = 0;
      w[b + P_ADAPT_FRAC] = 0;
      w[b + P_ACCLIM_TIMER] = ACCLIM_FRAMES;
      w[b + P_ADAPT_A] = ONE;
    } else {
      w[b + P_ADAPT] = adapt;
    }
  }
}

// ---------------------------------------------------------------------------
// Stosowanie A — per statystyka i per ruch
// ---------------------------------------------------------------------------

/**
 * A dla statystyki globalnej postaci. Zwraca 1.0, gdy postać nie zadeklarowała
 * tej statystyki jako wrażliwej na środowisko (`CH_ENV_SENSITIVE`).
 */
export function envStatA(co: number, a: number, bit: number): number {
  if (!contentLoaded()) return ONE;
  return (charField(co, CH_ENV_SENSITIVE) & bit) !== 0 ? a : ONE;
}

/**
 * A dla własności konkretnego ruchu (`MV_ENV_SENSITIVE`, bitmaska `MoveEnvBit`).
 * GDD §5.2 wymienia pozycje per ruch — „5H range", „Chitin Snap invuln frames".
 */
export function envMoveA(mo: number, a: number, bit: number): number {
  if (!contentLoaded()) return ONE;
  return (moveField(mo, MV_ENV_SENSITIVE) & bit) !== 0 ? a : ONE;
}

/** Skalowanie liczby CAŁKOWITEJ (klatki, trafienia armoru) współczynnikiem A. */
export function scaleCount(n: number, a: number): number {
  if (a === ONE || n === 0) return n;
  const v = mulQ(fromInt(n), a);
  const t = v < 0 ? -((-v) >>> 16) : v >> 16;
  return t;
}
