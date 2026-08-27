// Fazy meczu, rundy, warunki zwycięstwa. GDD §3 (format walki) i §7 (zwycięstwo).
//
// Ten moduł jest jedynym miejscem, które zmienia `H_PHASE`. Reszta symulacji
// tylko go czyta. Powód: faza decyduje, czy w ogóle wykonuje się reszta ticku,
// więc rozproszenie jej zapisów po kilku plikach kończy się rundą, która nie
// chce się skończyć — a to jest błąd widoczny dopiero w meczu, nie w teście
// jednostkowym.
//
// Symetria lustrzana jest tu wymogiem, nie ozdobą: każde rozstrzygnięcie remisu
// musi być symetryczne względem zamiany graczy, inaczej test symetrii pada,
// a wraz z nim determinizm przy zamianie stron.

import {
  H_FRAME,
  H_PHASE,
  H_PHASE_TIMER,
  H_ROUND_TIMER,
  H_ROUND_INDEX,
  H_RNG,
  H_WINS_P0,
  H_WINS_P1,
  H_HITSTOP,
  H_SLOWMO,
  P_VIT,
  P_VIT_MAX,
  P_EXCISION_READY,
  P_STATE,
  MatchPhase,
  PlayerState,
  MAX_PLAYERS,
  ROUNDS_TO_WIN,
  playerBase,
} from '@xeno/proto';
import type { SimState } from '@xeno/proto';

import { resetRound, foe } from './state.ts';
import { regenIntegrity, fractureCount } from './morphology.ts';
import { ONE } from './fixed.ts';

// ---------------------------------------------------------------------------
// Długości faz (klatki)
// ---------------------------------------------------------------------------

/** Zatrzymanie po KO — kamera zdąża pokazać, co się stało. */
export const KO_FRAMES = 90;

/** Oprawa EXCISION (GDD §7.4). Dłuższa, bo to jest nagroda za cały mecz. */
export const EXCISION_FRAMES = 120;

/** Przerwa między rundami. */
export const ROUND_END_FRAMES = 60;

/** Spowolnienie symulacji w trakcie EXCISION (Q16.16). docs/05-RENDER.md §5. */
export const EXCISION_SLOWMO = 4915; // 0.075… ≈ 0.15× przy dwóch klatkach na krok

/** Ile sfrakturowanych segmentów przeciwnika odblokowuje EXCISION (GDD §7.4). */
export const EXCISION_MIN_FRACTURES = 3;

/** Próg VIT przeciwnika dla EXCISION: 20% maksimum (GDD §7.4). */
export const EXCISION_VIT_NUM = 1;
export const EXCISION_VIT_DEN = 5;

// ---------------------------------------------------------------------------
// Odczyt
// ---------------------------------------------------------------------------

/** Czy trwa właściwa walka (a nie intro, KO, przerwa czy koniec meczu). */
export function isRoundLive(state: SimState): boolean {
  return (state.words[H_PHASE] as number) === MatchPhase.Fight;
}

/** To samo, ale na surowych słowach — dla wnętrza symulacji. */
function phaseIsFight(w: Int32Array): boolean {
  return (w[H_PHASE] as number) === MatchPhase.Fight;
}

// ---------------------------------------------------------------------------
// Przejścia faz
// ---------------------------------------------------------------------------

function enterPhase(w: Int32Array, phase: number, frames: number): void {
  w[H_PHASE] = phase;
  w[H_PHASE_TIMER] = frames;
  w[H_HITSTOP] = 0;
}

/**
 * EXCISION — wołane przez `combat.ts`, gdy `H` z bliska trafia rozmontowanego
 * przeciwnika. VIT ofiary jest już wyzerowane przez stronę wywołującą.
 *
 * Nie zapisujemy tu wygranej rundy: robi to `settleRound` po wygaśnięciu fazy,
 * tą samą ścieżką co zwykłe KO. Dwie ścieżki przyznawania punktu to dwa miejsca,
 * w których można zapomnieć o warunku końca meczu.
 */
export function triggerExcision(w: Int32Array, _p: number): void {
  enterPhase(w, MatchPhase.Excision, EXCISION_FRAMES);
  w[H_SLOWMO] = EXCISION_SLOWMO;
}

/**
 * Przyznaje punkt(y) za rundę i decyduje, czy mecz trwa dalej.
 *
 * Remis (podwójne KO albo timeout przy równym VIT) daje punkt OBU graczom.
 * To jest zgodne ze standardem FGC i — co ważniejsze tutaj — jest symetryczne:
 * jakikolwiek tie-break „na korzyść gracza 0" wywala test symetrii lustrzanej.
 */
function settleRound(w: Int32Array): void {
  const b0 = playerBase(0);
  const b1 = playerBase(1);
  const v0 = w[b0 + P_VIT] as number;
  const v1 = w[b1 + P_VIT] as number;

  // Porównanie ułamków VIT bez dzielenia: v0/max0 vs v1/max1.
  const m0 = w[b0 + P_VIT_MAX] as number;
  const m1 = w[b1 + P_VIT_MAX] as number;
  const left = Math.imul(v0 > 0 ? v0 : 0, m1);
  const right = Math.imul(v1 > 0 ? v1 : 0, m0);

  if (left > right) w[H_WINS_P0] = ((w[H_WINS_P0] as number) + 1) | 0;
  else if (right > left) w[H_WINS_P1] = ((w[H_WINS_P1] as number) + 1) | 0;
  else {
    w[H_WINS_P0] = ((w[H_WINS_P0] as number) + 1) | 0;
    w[H_WINS_P1] = ((w[H_WINS_P1] as number) + 1) | 0;
  }

  const done =
    (w[H_WINS_P0] as number) >= ROUNDS_TO_WIN || (w[H_WINS_P1] as number) >= ROUNDS_TO_WIN;

  if (done) {
    enterPhase(w, MatchPhase.MatchEnd, 0);
    w[H_SLOWMO] = ONE;
    return;
  }

  // Regeneracja Integrity między rundami (GDD §4.2): przegrany 40%, wygrany 20%.
  // Przy remisie obaj dostają stawkę przegranego — znowu: symetria.
  const p0Lost = left <= right;
  const p1Lost = right <= left;
  regenIntegrity(w, 0, p0Lost);
  regenIntegrity(w, 1, p1Lost);

  const nextRound = ((w[H_ROUND_INDEX] as number) + 1) | 0;
  // Ziarno kolejnej rundy wyprowadzamy ze stanu RNG, nie z ziarna meczu:
  // ziarno meczu nie mieści się w nagłówku (16 słów, komplet zajęty), a stan
  // RNG jest w buforze, więc rollback go cofa i determinizm jest zachowany.
  resetRound(w, w[H_RNG] as number, nextRound);
  w[H_SLOWMO] = ONE;

  // `resetRound` ustawia H_FRAME na 0, ale `tick()` inkrementuje licznik na
  // KAŻDEJ ścieżce wyjścia — także tej, w której właśnie rozliczyliśmy rundę.
  // Bez tej korekty pierwsza klatka nowej rundy miałaby numer 1, czyli inny niż
  // stan tuż po `createState`. Numer klatki wchodzi do checksumu i do replaya,
  // więc niespójność byłaby cicha i trwała.
  w[H_FRAME] = -1;
}

/**
 * Warunek EXCISION (GDD §7.4): przeciwnik ma ≥3 sfrakturowane segmenty
 * **i** VIT < 20%. Liczone co klatkę, bo obie wartości zmieniają się w walce.
 */
function updateExcisionReady(w: Int32Array): void {
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const f = foe(p);
    const fb = playerBase(f);
    const vit = w[fb + P_VIT] as number;
    const max = w[fb + P_VIT_MAX] as number;
    const lowVit = Math.imul(vit, EXCISION_VIT_DEN) < Math.imul(max, EXCISION_VIT_NUM);
    const ready = lowVit && fractureCount(w, f) >= EXCISION_MIN_FRACTURES;
    w[playerBase(p) + P_EXCISION_READY] = ready ? 1 : 0;
  }
}

/** Czy któryś gracz stracił całe VIT. */
function anyoneDown(w: Int32Array): boolean {
  for (let p = 0; p < MAX_PLAYERS; p++) {
    if ((w[playerBase(p) + P_VIT] as number) <= 0) return true;
  }
  return false;
}

function markDead(w: Int32Array): void {
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    if ((w[b + P_VIT] as number) <= 0) w[b + P_STATE] = PlayerState.Dead;
  }
}

// ---------------------------------------------------------------------------
// Krok fazy
// ---------------------------------------------------------------------------

/**
 * Bramka faz (krok 2 ticku). Zwraca `true`, jeśli reszta ticku ma się wykonać.
 *
 * Tu wyłącznie ODLICZANIE faz niebojowych: intro, KO, Excision i przerwa między
 * rundami zjadają klatkę i wychodzą. Warunki zwycięstwa liczy `roundConditions`
 * na KOŃCU ticku — patrz komentarz tam.
 *
 * Znane uproszczenie v1: w fazach KO i Excision zwracamy `false`, więc obraz
 * zamiera zamiast pokazać upadek przegranego. Do zmiany razem z animacjami
 * knockdownu — wymaga rozdzielenia „czy liczyć fizykę" od „czy przyjmować
 * wejście", czego `index.ts` na razie nie rozróżnia.
 */
export function roundTick(w: Int32Array): boolean {
  const phase = w[H_PHASE] as number;

  if (phase === MatchPhase.MatchEnd) return false;

  if (phase === MatchPhase.Intro) {
    const t = ((w[H_PHASE_TIMER] as number) - 1) | 0;
    w[H_PHASE_TIMER] = t;
    if (t <= 0) enterPhase(w, MatchPhase.Fight, 0);
    return false;
  }

  if (phase === MatchPhase.KO || phase === MatchPhase.Excision) {
    const t = ((w[H_PHASE_TIMER] as number) - 1) | 0;
    w[H_PHASE_TIMER] = t;
    if (t <= 0) {
      w[H_SLOWMO] = ONE;
      enterPhase(w, MatchPhase.RoundEnd, ROUND_END_FRAMES);
    }
    return false;
  }

  if (phase === MatchPhase.RoundEnd) {
    const t = ((w[H_PHASE_TIMER] as number) - 1) | 0;
    w[H_PHASE_TIMER] = t;
    if (t <= 0) settleRound(w);
    return false;
  }

  return true;
}

/**
 * Warunki rundy (krok 10 ticku, po combat i morfologii): KO, timeout, EXCISION.
 *
 * MUSI iść PO `morphologyTick`, a nie razem z bramką faz na początku klatki.
 * `P_EXCISION_READY` i flaga `Dead` są polami POCHODNYMI — liczonymi z VIT
 * i z liczby fraktur. VIT zmienia `combatTick` (krok 8), a fraktury podnosi
 * `morphologyTick` (krok 9), oba w TEJ SAMEJ klatce. Liczone na początku ticku
 * opisywały stan sprzed tych dwóch kroków, więc na granicy klatki bufor stanu
 * przeczył sam sobie: „przeciwnik ma 3 fraktury i 12% VIT, ale EXCISION nie jest
 * gotowe" albo „gracz ma 0 VIT, żyje, a runda trwa". Bufor stanu jest jedynym
 * wyjściem symulacji — czyta go render, HUD, checksum i replay — więc pole
 * pochodne niezgodne ze swoimi składnikami to błąd widoczny na zewnątrz, nie
 * kosmetyka.
 *
 * Kolejność jest ta sama, którą `index.ts` opisuje jako część kontraktu
 * determinizmu (krok 10). Wcześniej kod jej nie realizował.
 */
export function roundConditions(w: Int32Array): void {
  // Combat mógł już w tej klatce wejść w fazę Excision (`triggerExcision`).
  // Wtedy runda jest rozstrzygnięta i nie ma czego liczyć.
  if (!phaseIsFight(w)) return;

  if (anyoneDown(w)) {
    markDead(w);
    enterPhase(w, MatchPhase.KO, KO_FRAMES);
    return;
  }

  // Timer rundy nie leci w hitstopie — inaczej długie komba skracają rundę
  // przeciwnikowi, co jest cichą przewagą postaci comboujących.
  if ((w[H_HITSTOP] as number) <= 0) {
    const t = ((w[H_ROUND_TIMER] as number) - 1) | 0;
    w[H_ROUND_TIMER] = t;
    if (t <= 0) {
      // Timeout (GDD §7.2): wygrywa wyższy % VIT. Rozstrzyga `settleRound`.
      enterPhase(w, MatchPhase.KO, KO_FRAMES);
      return;
    }
  }

  updateExcisionReady(w);
}

/** Numer bieżącej rundy (0-indeksowany) — dla UI i telemetrii. */
export function roundIndex(w: Int32Array): number {
  return w[H_ROUND_INDEX] as number;
}

/** Czy mecz jest rozstrzygnięty. */
export function isMatchDecided(w: Int32Array): boolean {
  return (w[H_PHASE] as number) === MatchPhase.MatchEnd;
}

export { phaseIsFight };
