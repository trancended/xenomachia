// Fizyka: grawitacja z wektora areny, ściany, sufit, pushboxy.
// GDD §3.1 i §5.1.
//
// Układ współrzędnych (kontrakt z `proto/layout.ts`):
//   X rośnie w prawo, środek areny to 0,
//   Y = 0 to podłoga, wartości UJEMNE są w górę.
// Stąd grawitacja jest dodatnia, a prędkość skoku ujemna. Wygląda to odwrotnie
// niż w matematyce szkolnej i jest to celowe: tak samo liczy render, więc nie
// ma miejsca, w którym trzeba by odwracać znak (a każde takie miejsce prędzej
// czy później zostanie odwrócone tylko po jednej stronie).
//
// Wszystkie prędkości w stanie są w u/klatkę (Q16.16). Content podaje je
// w u/sekundę — przeliczenie jest w `content.perFrame`.

import {
  P_POS_X,
  P_POS_Y,
  P_VEL_X,
  P_VEL_Y,
  P_PUSH_W,
  P_PUSH_H,
  P_STATE,
  P_STATE_FLAGS,
  P_WALL_DIST,
  PlayerState,
  StateFlag,
  MAX_PLAYERS,
  playerBase,
  AR_ENV_G,
  AR_ENV_RHO,
  AR_CEILING,
} from '@xeno/proto';

import { ONE, mulQ, fromInt, absQ } from './fixed.ts';
import { arenaField, contentLoaded, perFrame, FALLBACK_CEILING } from './content.ts';
import { arenaOff, arenaWidth } from './state.ts';

/**
 * Bazowa grawitacja w u/s². Dobrana tak, żeby skok TZAR-EKHA (v0 = 14.2 u/s)
 * przy G = 1.0 trwał ~50 klatek — czyli tyle, ile trwa skok w bijatyce, w której
 * anti-air ma być reakcją, a nie zgadywanką. Cała reszta wynika z GDD §3.1:
 * h_apex = v0² / (2 · g_base · G).
 */
export const G_BASE = fromInt(34);

/** Prędkość graniczna opadania (u/s). Zastępuje tanh z GDD §3.1 — patrz raport. */
export const TERMINAL_VEL = fromInt(26);

/** Tarcie podłoża dla poślizgu po knockbacku (mnożnik na klatkę). */
export const GROUND_FRICTION = 60293; // 0.92

/** Współczynnik oporu powietrza na jednostkę ρ (mnożnik na klatkę). */
export const AIR_DRAG_K = 655; // 0.01

/** Ściany: 0 twarde, 1 ring-out, 2 mieszane (AR_WALLS). */
export const WallKind = { Hard: 0, RingOut: 1, Mixed: 2 } as const;

/** Wektor środowiska areny — G. */
export function envG(w: Int32Array): number {
  const v = contentLoaded() ? arenaField(arenaOff(w), AR_ENV_G) : 0;
  return v > 0 ? v : ONE;
}

/** Wektor środowiska areny — ρ. */
export function envRho(w: Int32Array): number {
  const v = contentLoaded() ? arenaField(arenaOff(w), AR_ENV_RHO) : 0;
  return v > 0 ? v : ONE;
}

/** Sufit areny (wartość dodatnia; pozycja sufitu to −ceiling). */
export function arenaCeiling(w: Int32Array): number {
  const v = contentLoaded() ? arenaField(arenaOff(w), AR_CEILING) : 0;
  return v > 0 ? v : FALLBACK_CEILING;
}

/**
 * Przyspieszenie grawitacyjne na klatkę² dla tej areny.
 *
 * Liczone co klatkę z contentu zamiast raz przy starcie rundy: to jedno
 * mnożenie i dwa dzielenia, a dzięki temu w buforze stanu nie ma pola
 * pochodnego, które rollback musiałby cofać.
 */
export function gravityPerFrame(w: Int32Array): number {
  return perFrame(perFrame(mulQ(G_BASE, envG(w))));
}

/** Prędkość graniczna opadania na klatkę (skaluje się pierwiastkowo z G). */
export function terminalPerFrame(w: Int32Array): number {
  return perFrame(TERMINAL_VEL);
}

// ---------------------------------------------------------------------------
// Całkowanie ruchu
// ---------------------------------------------------------------------------

/**
 * Jeden krok fizyki gracza: grawitacja, opór, całkowanie, podłoga, sufit.
 * Zwraca 1, jeśli w tej klatce nastąpiło lądowanie (przejście przez y = 0).
 */
export function stepPhysics(w: Int32Array, b: number, gravity: number, terminal: number, rho: number): number {
  const state = w[b + P_STATE] as number;
  const airborne = ((w[b + P_STATE_FLAGS] as number) & StateFlag.Airborne) !== 0;

  if (airborne) {
    let vy = ((w[b + P_VEL_Y] as number) + gravity) | 0;
    if (vy > terminal) vy = terminal;
    w[b + P_VEL_Y] = vy;
    // opór powietrza — na Tal-Ophyr (ρ 3.2) dryf w powietrzu praktycznie znika
    const drag = (ONE - mulQ(AIR_DRAG_K, rho)) | 0;
    w[b + P_VEL_X] = mulQ(w[b + P_VEL_X] as number, drag);
  } else if (
    state === PlayerState.Hitstun ||
    state === PlayerState.Blockstun ||
    state === PlayerState.Knockdown
  ) {
    // poślizg po knockbacku; w pozostałych stanach prędkość ustawia FSM
    w[b + P_VEL_X] = mulQ(w[b + P_VEL_X] as number, GROUND_FRICTION);
    w[b + P_VEL_Y] = 0;
  }

  w[b + P_POS_X] = ((w[b + P_POS_X] as number) + (w[b + P_VEL_X] as number)) | 0;
  w[b + P_POS_Y] = ((w[b + P_POS_Y] as number) + (w[b + P_VEL_Y] as number)) | 0;

  let landed = 0;
  if ((w[b + P_POS_Y] as number) >= 0) {
    if (airborne) landed = 1;
    w[b + P_POS_Y] = 0;
    if ((w[b + P_VEL_Y] as number) > 0) w[b + P_VEL_Y] = 0;
  }
  return landed;
}

/** Sufit: postać nie wylatuje poza arenę górą. */
export function clampCeiling(w: Int32Array, b: number, ceiling: number): void {
  const top = -ceiling;
  if ((w[b + P_POS_Y] as number) < top) {
    w[b + P_POS_Y] = top;
    if ((w[b + P_VEL_Y] as number) < 0) w[b + P_VEL_Y] = 0;
  }
}

/**
 * Ściany areny. Zapisuje też `P_WALL_DIST` (potrzebne wallsplatowi) i flagę
 * `Cornered`, którą czyta UI trybu treningowego.
 */
export function clampWalls(w: Int32Array, b: number, halfWidth: number): void {
  const half = (w[b + P_PUSH_W] as number) >> 1;
  const lo = (-halfWidth + half) | 0;
  const hi = (halfWidth - half) | 0;
  let x = w[b + P_POS_X] as number;
  let hitWall = false;
  if (x < lo) {
    x = lo;
    hitWall = true;
  } else if (x > hi) {
    x = hi;
    hitWall = true;
  }
  if (hitWall && absQ(w[b + P_VEL_X] as number) > 0) w[b + P_VEL_X] = 0;
  w[b + P_POS_X] = x;

  const dl = (x - lo) | 0;
  const dr = (hi - x) | 0;
  w[b + P_WALL_DIST] = dl < dr ? dl : dr;
  const flags = w[b + P_STATE_FLAGS] as number;
  w[b + P_STATE_FLAGS] = hitWall ? flags | StateFlag.Cornered : flags & ~StateFlag.Cornered;
}

/**
 * Rozpychanie pushboxów. Kolejność jest narzucona indeksem gracza, nie tym,
 * „kto pierwszy" — docs/02-DETERMINIZM.md §6 punkt 2.
 *
 * Gdy jeden z graczy stoi pod ścianą, całe rozepchnięcie bierze drugi. Bez tego
 * postać przy ścianie byłaby wypychana poza arenę i wracała clampem, co daje
 * jednoklatkowe drgania widoczne w renderze.
 */
export function resolvePush(w: Int32Array, halfWidth: number): void {
  const b0 = playerBase(0);
  const b1 = playerBase(1);

  const x0 = w[b0 + P_POS_X] as number;
  const x1 = w[b1 + P_POS_X] as number;
  const y0 = w[b0 + P_POS_Y] as number;
  const y1 = w[b1 + P_POS_Y] as number;
  const h0 = w[b0 + P_PUSH_H] as number;
  const h1 = w[b1 + P_PUSH_H] as number;

  // pionowo: pudełka od (y − h) do y
  if (y0 - h0 >= y1 || y1 - h1 >= y0) return;

  const halfSum = (((w[b0 + P_PUSH_W] as number) + (w[b1 + P_PUSH_W] as number)) >> 1) | 0;
  const dx = (x1 - x0) | 0;
  const dist = absQ(dx);
  if (dist >= halfSum) return;

  const overlap = (halfSum - dist) | 0;
  // Przy idealnym nałożeniu (dx = 0) rozstrzyga indeks gracza: 0 idzie w lewo.
  const dir = dx === 0 ? 1 : dx > 0 ? 1 : -1;
  // OBAJ dostają tyle samo, zaokrąglone w GÓRĘ. Podział „połowa i reszta"
  // oddawał nieparzystą jednostkę zawsze graczowi 1 — czyli o wyniku decydował
  // indeks, a nie reguła gry, i przy nieparzystej sumie półszerokości pushboxów
  // ten sam mecz rozgrywany po zamianie stron wychodził inaczej.
  const halfPush = (overlap + 1) >> 1;
  const rest = halfPush;

  const halfW0 = (w[b0 + P_PUSH_W] as number) >> 1;
  const halfW1 = (w[b1 + P_PUSH_W] as number) >> 1;
  const lo0 = (-halfWidth + halfW0) | 0;
  const hi0 = (halfWidth - halfW0) | 0;
  const lo1 = (-halfWidth + halfW1) | 0;
  const hi1 = (halfWidth - halfW1) | 0;

  let n0 = (x0 - dir * halfPush) | 0;
  let n1 = (x1 + dir * rest) | 0;

  if (n0 < lo0) {
    n1 = (n1 + (lo0 - n0)) | 0;
    n0 = lo0;
  } else if (n0 > hi0) {
    n1 = (n1 - (n0 - hi0)) | 0;
    n0 = hi0;
  }
  if (n1 < lo1) {
    n0 = (n0 + (lo1 - n1)) | 0;
    n1 = lo1;
  } else if (n1 > hi1) {
    n0 = (n0 - (n1 - hi1)) | 0;
    n1 = hi1;
  }

  w[b0 + P_POS_X] = n0 < lo0 ? lo0 : n0 > hi0 ? hi0 : n0;
  w[b1 + P_POS_X] = n1 < lo1 ? lo1 : n1 > hi1 ? hi1 : n1;
}

/** Połowa szerokości areny — arena jest wyśrodkowana na x = 0. */
export function halfArena(w: Int32Array): number {
  return arenaWidth(w) >> 1;
}

/** Pełny krok fizyki obu graczy. Zwraca maskę bitową lądowań (bit gracza). */
export function stepAllPhysics(w: Int32Array): number {
  const gravity = gravityPerFrame(w);
  const terminal = terminalPerFrame(w);
  const rho = envRho(w);
  const ceiling = arenaCeiling(w);
  const half = halfArena(w);

  let landedMask = 0;
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    if (stepPhysics(w, b, gravity, terminal, rho) === 1) landedMask |= 1 << p;
    clampCeiling(w, b, ceiling);
    clampWalls(w, b, half);
  }
  resolvePush(w, half);
  for (let p = 0; p < MAX_PLAYERS; p++) clampWalls(w, playerBase(p), half);
  return landedMask;
}
