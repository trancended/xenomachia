// PĘTLA POLIGONU — i tylko ona.
//
// Do 2026-08-25 ten plik robił dwie rzeczy naraz: budował całą scenę renderu
// ORAZ tworzył i taktował symulację (`createSim()`, `advance()`). Przez to
// `@xeno/render` nie dawało się podłączyć do klienta, w którym właścicielem
// `SimState` jest `main.ts` — poligon zacierał granicę, którą render ma
// pilnować (01-ARCHITEKTURA §2: render czyta snapshot i nie ma prawa go zmienić).
//
// Budowa widoku wyprowadziła się do `../view.ts` i jest publicznym API pakietu
// (`createView`). Tutaj zostało to, czego klient mieć nie może i nie powinien:
// własna symulacja poligonu, akumulator kroku stałego i bot.
//
// Poligon interaktywny (`harness.ts`) i pomiar (`bench.ts`) dalej korzystają
// z JEDNEGO tego pliku. Powód bez zmian: pomiar, który mierzy INNĄ scenę niż
// ta, którą się ogląda, nie jest pomiarem tej sceny.

import { createSim, type SimApi } from '@xeno/sim';
import { buildDefaultDetailedAsync } from '@xeno/content';
import { TICK_HZ, type SimState } from '@xeno/proto';

import { createView, type View } from '../view.ts';

export const TICK_MS = 1000 / TICK_HZ;
/** Nie nadrabiamy więcej niż tyle ticków po długiej przerwie (zakładka w tle). */
export const MAX_CATCHUP = 5;

export type SceneOptions = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  arenaId?: number;
  chars?: [number, number];
  renderScale?: number;
  boxes?: boolean;
  /** podgląd materiału gatunku spoza rostera — patrz `ViewOptions.debugMaterial` */
  debugMaterial?: number;
};

export type Scene = {
  /** Widok — dokładnie ten sam obiekt, który dostaje klient z `createView()`. */
  view: View;
  sim: SimApi;
  state: SimState;
  /** ostatni pomiar kroku symulacji, ms */
  simMs: number;
  ticks: number;
  /** Kroki symulacji o STAŁYM kroku; zwraca ułamek klatki do interpolacji. */
  advance(dtMs: number, input0: (frame: number) => number, input1: (frame: number) => number): number;
  resize(width: number, height: number): void;
};

export async function createScene(opts: SceneOptions): Promise<Scene> {
  const arenaId = opts.arenaId ?? 0;
  const chars: [number, number] = opts.chars ?? [2, 0];

  const compiled = await buildDefaultDetailedAsync();

  const sim = createSim();
  sim.init(compiled.buffer);
  const state: SimState = sim.create({ seed: 0x5eed, arenaId, chars });

  // `compiled` wchodzi tu WPROST: `ViewContent` jest celowo strukturalnie
  // zgodne z `Compiled`, więc między contentem a widokiem nie ma adaptera,
  // który mógłby coś po drodze przekłamać.
  const viewOpts: Parameters<typeof createView>[2] = {
    width: opts.width,
    height: opts.height,
    arenaId,
    chars,
    renderScale: opts.renderScale ?? 1,
    boxes: opts.boxes ?? false,
  };
  if (opts.debugMaterial !== undefined) viewOpts.debugMaterial = opts.debugMaterial;
  const view = await createView(opts.canvas, compiled, viewOpts);

  /** reszta akumulatora kroku stałego, przenoszona między klatkami */
  let leftover = 0;

  const scene: Scene = {
    view,
    sim,
    state,
    simMs: 0,
    ticks: 0,

    advance(dtMs, input0, input1) {
      let acc = leftover + dtMs;
      let n = 0;
      const t0 = performance.now();
      while (acc >= TICK_MS && n < MAX_CATCHUP) {
        const f = view.read.frame(state);
        sim.tick(state, input0(f), input1(f));
        acc -= TICK_MS;
        n++;
      }
      if (n >= MAX_CATCHUP) acc = 0;
      scene.simMs = performance.now() - t0;
      scene.ticks = n;
      leftover = acc;
      return Math.min(1, acc / TICK_MS);
    },

    resize(width, height) {
      view.resize(width, height);
    },
  };

  return scene;
}
