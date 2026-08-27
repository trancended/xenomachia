// packages/sim — deterministyczny rdzeń XENOMACHII.
//
// Jedyne wejście do symulacji to bufor wejść graczy; jedyne wyjście to bufor
// stanu. Nikt poza tym pakietem nie zapisuje ani jednego bajtu stanu
// (docs/01-ARCHITEKTURA.md §2).
//
// `createSim()` zwraca obiekt zgodny z `SimApi`. Fabryka zamiast modułu
// z funkcjami, bo tak wczytuje symulację `tools/headless/src/load-sim.ts`
// i tak netcode może mieć dwie niezależne instancje (mecz + podgląd replaya)
// bez współdzielonego stanu modułu.

import {
  MAX_PLAYERS,
  playerBase,
  H_FRAME,
  H_PHASE,
  H_HITSTOP,
  H_CAM_X,
  H_CAM_Y,
  H_CAM_ZOOM,
  P_HITSTOP,
  P_VEL_X,
  P_VEL_Y,
  P_POS_X,
  P_POS_Y,
  P_ADAPT_A,
  MatchPhase,
  STATE_BYTES,
  type SimApi,
  type SimRead,
  type SimState,
  type MatchConfig,
  type BoxList,
} from '@xeno/proto';

import { setContent } from './content.ts';
import {
  createState,
  snapshotState,
  snapshotIntoState,
  restoreState,
  checksumState,
} from './state.ts';
import { stepAllPhysics } from './physics.ts';
import { fsmTick, applyLanding, writeInput, updateFacing } from './fsm.ts';
import { combatTick } from './combat.ts';
import { roundTick, roundConditions, isRoundLive } from './round.ts';
import { morphologyTick } from './morphology.ts';
import { adaptTick } from './adapt.ts';
import { ONE } from './fixed.ts';

/** Jak szybko kamera dochodzi do środka między graczami (Q16.16 na klatkę). */
const CAM_LERP = 13107; // 0.2

/**
 * Jeden krok symulacji, in place.
 *
 * Kolejność jest częścią kontraktu determinizmu i nie wolno jej zmieniać bez
 * bumpa SIM_VERSION:
 *   1. wejścia          — zawsze, także w fazach niebojowych i w hitstopie
 *   2. faza rundy       — intro/KO/koniec rundy zjadają klatkę i wychodzą
 *   3. adaptacja        — A na tę klatkę (GDD §5.2), zanim ktokolwiek go użyje
 *   4. facing           — z pozycji SPRZED ruchu, dla obu graczy naraz
 *   5. FSM              — decyzje i prędkości
 *   6. fizyka           — całkowanie, ściany, pushboxy
 *   7. lądowania        — dopiero fizyka wie, że postać dotknęła ziemi
 *   8. combat           — trafienia, w kolejności indeks gracza → indeks hitboxa
 *   9. morfologia       — fraktury z Rendu zadanego w tej klatce
 *  10. warunki rundy    — KO, timeout, EXCISION
 */
function tickSim(state: SimState, in0: number, in1: number): void {
  const w = state.words;

  writeInput(w, playerBase(0), in0);
  writeInput(w, playerBase(1), in1);

  const live = roundTick(w);
  if (!live) {
    w[H_FRAME] = ((w[H_FRAME] as number) + 1) | 0;
    return;
  }

  adaptTick(w);

  // Hitstop zamraża postać, ale NIE wejście: bufor wejść ma działać w hitstopie,
  // inaczej combo z buforowanym cancelem gubi się przy każdym trafieniu.
  let anyHitstop = 0;
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    const hs = w[b + P_HITSTOP] as number;
    if (hs > 0) {
      w[b + P_HITSTOP] = hs - 1;
      if (hs > anyHitstop) anyHitstop = hs;
    }
  }
  w[H_HITSTOP] = anyHitstop;

  updateFacing(w);

  for (let p = 0; p < MAX_PLAYERS; p++) {
    if ((w[playerBase(p) + P_HITSTOP] as number) > 0) continue;
    fsmTick(w, p, w[playerBase(p) + P_ADAPT_A] as number);
  }

  const landed = stepAllPhysicsFrozen(w);
  for (let p = 0; p < MAX_PLAYERS; p++) {
    if ((landed & (1 << p)) !== 0) applyLanding(w, p);
  }

  combatTick(w);
  morphologyTick(w);
  roundConditions(w);
  updateCamera(w);

  w[H_FRAME] = ((w[H_FRAME] as number) + 1) | 0;
}

/**
 * Fizyka z pominięciem graczy w hitstopie. Zamiast rozgałęziać `stepAllPhysics`
 * zerujemy im prędkość na czas kroku — wynik jest identyczny, a fizyka nie musi
 * znać pojęcia hitstopu.
 */
function stepAllPhysicsFrozen(w: Int32Array): number {
  let frozen = 0;
  const vx: number[] = FROZEN_VX;
  const vy: number[] = FROZEN_VY;
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    if ((w[b + P_HITSTOP] as number) > 0) {
      frozen |= 1 << p;
      vx[p] = w[b + P_VEL_X] as number;
      vy[p] = w[b + P_VEL_Y] as number;
      w[b + P_VEL_X] = 0;
      w[b + P_VEL_Y] = 0;
    }
  }
  const landed = stepAllPhysics(w);
  for (let p = 0; p < MAX_PLAYERS; p++) {
    if ((frozen & (1 << p)) !== 0) {
      const b = playerBase(p);
      w[b + P_VEL_X] = vx[p] as number;
      w[b + P_VEL_Y] = vy[p] as number;
    }
  }
  return landed;
}

/**
 * Bufor na prędkości zamrożonych graczy. Zapisywany i odczytywany W CAŁOŚCI
 * w obrębie jednej klatki, więc nie jest stanem symulacji — rollback nie ma
 * czego tu cofać. Istnieje wyłącznie po to, żeby `tick()` nie alokował.
 */
const FROZEN_VX: number[] = [0, 0];
const FROZEN_VY: number[] = [0, 0];

/** Kamera jest w symulacji, bo ogranicza ruch graczy (layout.ts H_CAM_*). */
function updateCamera(w: Int32Array): void {
  const b0 = playerBase(0);
  const b1 = playerBase(1);
  const mid = (((w[b0 + P_POS_X] as number) + (w[b1 + P_POS_X] as number)) / 2) | 0;
  const midY = (((w[b0 + P_POS_Y] as number) + (w[b1 + P_POS_Y] as number)) / 2) | 0;
  const cx = w[H_CAM_X] as number;
  const cy = w[H_CAM_Y] as number;
  w[H_CAM_X] = (cx + (((mid - cx) * CAM_LERP) / 65536 | 0)) | 0;
  w[H_CAM_Y] = (cy + (((midY - cy) * CAM_LERP) / 65536 | 0)) | 0;
  if ((w[H_CAM_ZOOM] as number) === 0) w[H_CAM_ZOOM] = ONE;
}

// ---------------------------------------------------------------------------
// SimApi
// ---------------------------------------------------------------------------

export function createSim(): SimApi {
  return {
    init(content: ArrayBuffer): void {
      setContent(content);
    },

    create(config: MatchConfig): SimState {
      return createState(config);
    },

    tick(state: SimState, in0: number, in1: number): void {
      tickSim(state, in0, in1);
    },

    stateBytes: STATE_BYTES,

    snapshot(state: SimState): ArrayBuffer {
      return snapshotState(state);
    },

    snapshotInto(state: SimState, out: ArrayBuffer): void {
      snapshotIntoState(state, out);
    },

    restore(state: SimState, snap: ArrayBuffer): void {
      restoreState(state, snap);
    },

    checksum(state: SimState): number {
      return checksumState(state);
    },

    reloadContent(content: ArrayBuffer): void {
      setContent(content);
    },
  };
}

/** Czy mecz się skończył (UI/headless pyta o to po każdym ticku). */
export function isMatchOver(state: SimState): boolean {
  return (state.words[H_PHASE] as number) === MatchPhase.MatchEnd;
}

export { isRoundLive };

/**
 * Strona odczytowa (`SimRead`) — jedyne wsparcie dla renderu, HUD-u i trybu
 * treningowego. `createBoxList()` alokuje bufor pudełek RAZ; `boxes()` tylko go
 * wypełnia (docs/05-RENDER.md §8).
 */
export { createRead, createBoxList } from './read.ts';

export * from './fixed.ts';
export type { SimApi, SimRead, SimState, MatchConfig, BoxList };
