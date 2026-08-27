// Poligon renderu — samodzielna strona, PRAWDZIWA symulacja, PRAWDZIWY content.
//
// Scena powstaje w `scene.ts` — tym samym pliku, którego używa benchmark
// (`bench.ts`). Ten plik dokłada wyłącznie to, czego benchmark mieć nie może:
// klawiaturę, HUD i przełączanie warstw.
//
// Odpalenie:  node --experimental-strip-types packages/render/tools/capture.ts serve
// (albo `npx vite --config packages/render/vite.config.ts`, port 5176).
//
// Sterowanie: strzałki / WASD = ruch, J/K/L = L/M/H, I = R, Space = Brace,
//             P = pauza, O = krok o klatkę, B = demo bota, F1 = warstwy,
//             F2 = pudełka treningowe (§8), F3 = tryb czytelności (§9).

import { InputBit, MatchPhase } from '@xeno/proto';
import { createScene, TICK_MS, type Scene } from './scene.ts';
import { botInput } from './bot.ts';
import type { Pipeline } from '../pipeline.ts';
import type { Actor } from '../character.ts';
import type { Camera } from '../camera.ts';
import type { Feel } from '../feel.ts';
import type { SimRead } from '@xeno/proto';

// ---------------------------------------------------------------------------
// Wejście
// ---------------------------------------------------------------------------

const KEYMAP: Record<string, number> = {
  ArrowUp: InputBit.Up,
  ArrowDown: InputBit.Down,
  ArrowLeft: InputBit.Left,
  ArrowRight: InputBit.Right,
  KeyW: InputBit.Up,
  KeyS: InputBit.Down,
  KeyA: InputBit.Left,
  KeyD: InputBit.Right,
  KeyJ: InputBit.L,
  KeyK: InputBit.M,
  KeyL: InputBit.H,
  KeyI: InputBit.R,
  Space: InputBit.Brace,
};

const held = new Set<string>();
let paused = false;
let stepOnce = false;
let botOn = true;
let boxesOn = false;
let reduceOn = false;

function humanInput(): number {
  let v = 0;
  for (const code of held) v |= KEYMAP[code] ?? 0;
  return v;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const hud = document.getElementById('hud') as HTMLElement;
  const banner = document.getElementById('banner') as HTMLElement;

  // `?boxes=1` / `?reduce=1` — żeby zrzut overlaya i trybu czytelności dało się
  // zrobić bez klikania, tym samym narzędziem co zrzut podstawowy.
  const params = new URLSearchParams(location.search);
  boxesOn = params.get('boxes') === '1';
  reduceOn = params.get('reduce') === '1';

  // `?mat=crystal|gas|swarm|mycelium|parasite|chitin` — podgląd shadera gatunku,
  // którego nie ma jeszcze w rosterze. Roster ma dwie postacie i obie są
  // z chityny, więc bez tego `materials/crystal` nie da się ani zobaczyć,
  // ani zmierzyć.
  const MATERIALS: Record<string, number> = {
    chitin: 0,
    crystal: 1,
    gas: 2,
    swarm: 3,
    mycelium: 4,
    parasite: 5,
  };
  const matName = params.get('mat');
  const debugMaterial = matName !== null ? MATERIALS[matName] : undefined;

  const sceneOpts: Parameters<typeof createScene>[0] = {
    canvas,
    width: canvas.clientWidth || 1280,
    height: canvas.clientHeight || 720,
    boxes: boxesOn,
  };
  if (debugMaterial !== undefined) sceneOpts.debugMaterial = debugMaterial;
  const scene = await createScene(sceneOpts);
  const view = scene.view;
  const { pipeline, read, actors, camera, feel } = view;

  if (reduceOn) view.setReduceEffects(true);
  banner.textContent = `${actors[0]?.name ?? '?'} vs ${actors[1]?.name ?? '?'} — ${view.arenaName}`;

  addEventListener('keydown', (e) => {
    if (e.code === 'KeyP') paused = !paused;
    else if (e.code === 'KeyO') stepOnce = true;
    else if (e.code === 'KeyB') botOn = !botOn;
    else if (e.code === 'F1') {
      e.preventDefault();
      cycleLayer(pipeline);
    } else if (e.code === 'F2') {
      e.preventDefault();
      boxesOn = !boxesOn;
      view.setBoxes(boxesOn);
    } else if (e.code === 'F3') {
      e.preventDefault();
      reduceOn = !reduceOn;
      view.setReduceEffects(reduceOn);
    }
    if (KEYMAP[e.code] !== undefined) e.preventDefault();
    held.add(e.code);
  });
  addEventListener('keyup', (e) => held.delete(e.code));
  addEventListener('resize', () => scene.resize(canvas.clientWidth, canvas.clientHeight));

  let last = performance.now();
  let hudAt = 0;
  let alpha = 0;
  let frames = 0;

  // Tryb zrzutu (`?shot=1`): po SHOT_FRAMES klatek REALNEGO czasu strona
  // zgłasza narzędziu, że HUD ma już sensowne próbki i można robić zdjęcie.
  // Bez tego zrzut łapie pierwszą klatkę, w której nic jeszcze nie zmierzono —
  // dokładnie to pokazywał poprzedni `docs/shots/harness.png`.
  //
  // ORAZ, od 2026-08-25, zrzut ŁAPIE KLATKĘ HITSTOPU. Pierwszy cios bota pada
  // dopiero w klatce 674, więc zrzut po 420 klatkach pokazywał scenę bez ani
  // jednej cząstki, bez ani jednego światła i z zerową aberracją — czyli obraz,
  // z którego nie dało się sprawdzić połowy warstw.
  //
  // Warunkiem jest `hitstop > 0`, a nie „N klatek po zmianie hitsparkSeq".
  // Hitstop TRWA (3–14 klatek) i jest dokładnie tym oknem, w którym iskry są
  // świeże, światło trafienia najmocniejsze, a aberracja na szczycie. Wersja
  // z odliczaniem łapała klatkę 10 ticków później, kiedy wszystko już zgasło.
  const shotMode = params.has('shot');
  const SHOT_FRAMES = 420;
  /** `?quiet=1` — zrzut bez czekania na cios (scena spokojna, do porównań) */
  const shotQuiet = params.get('quiet') === '1';
  let reported = false;

  (globalThis as { __xeno?: unknown }).__xeno = { scene };

  function frame(now: number): void {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;

    const run = !paused || stepOnce;
    if (run) {
      const dtMs = stepOnce ? TICK_MS : dt * 1000;
      stepOnce = false;
      alpha = scene.advance(
        dtMs,
        (f) => humanInput() | (botOn ? botInput(f, 0) : 0),
        (f) => (botOn ? botInput(f, 1) : 0),
      );
    }

    // Widok dostaje STAN i alfę — dokładnie to samo wywołanie, które robi
    // klient. `dt` liczy sobie sam z klatki symulacji, nie z zegara ściennego.
    view.draw(scene.state, alpha);

    // HUD idzie do DOM-u, nie do sceny: tekst w Pixi kosztowałby atlas i draw
    // call w budżecie, a poligon ma mierzyć RENDER, nie własny licznik.
    if (now - hudAt > 250) {
      hudAt = now;
      hud.textContent = formatHud(scene);
    }

    frames++;
    const shotReady =
      shotMode && !reported && frames >= SHOT_FRAMES && (shotQuiet || read.hitstop(scene.state) > 0);
    if (shotReady) {
      reported = true;
      hud.textContent = formatHud(scene);
      void fetch('/__result', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gotowe: true, klatki: frames, hud: hud.textContent }),
      }).catch(() => {});
    }

    requestAnimationFrame(frame);
  }

  requestAnimationFrame((t) => {
    last = t;
    pipeline.resetStats();
    requestAnimationFrame(frame);
  });
}

// ---------------------------------------------------------------------------
// Pomoc
// ---------------------------------------------------------------------------

const PHASE_NAME: Record<number, string> = {
  [MatchPhase.Intro]: 'INTRO',
  [MatchPhase.Fight]: 'FIGHT',
  [MatchPhase.KO]: 'KO',
  [MatchPhase.RoundEnd]: 'ROUND END',
  [MatchPhase.MatchEnd]: 'MATCH END',
  [MatchPhase.Excision]: 'EXCISION',
};

function formatHud(scene: Scene): string {
  const view = scene.view;
  const s = view.pipeline.stats();
  const read: SimRead = view.read;
  const w = scene.state;
  const actors: Actor[] = view.actors;
  const camera: Camera = view.camera;
  const feel: Feel = view.feel;

  const f2 = (v: number): string => v.toFixed(2);
  const lines: string[] = [];
  lines.push(
    `render  ${f2(s.renderMs)} ms   med ${f2(s.renderMedian)}   p95 ${f2(s.renderP95)}   max ${f2(s.renderMax)}   [budżet 8.00]`,
  );
  lines.push(
    `klatka  ${f2(s.frameMs)} ms   ${s.fps.toFixed(1)} fps   sim ${f2(scene.simMs)} ms / ${scene.ticks} tick`,
  );
  lines.push(
    `RT      ${s.internalW}×${s.internalH}   scale ${s.renderScale.toFixed(2)}   próbek ${s.samples}` +
      `   post 0x${view.post.stageMask.toString(16)}   cząstki ${view.particles.count}   światła ${view.lights.count}`,
  );
  lines.push(
    `mecz    f${read.frame(w)}  ${PHASE_NAME[read.phase(w)] ?? '?'}  hitstop ${read.hitstop(w)}  zoom ${camera.zoom.toFixed(3)}  aberr ${feel.state.aberration.toFixed(2)}`,
  );
  for (let p = 0; p < 2; p++) {
    const a = actors[p];
    const vit = read.playerVit(w, p);
    const pos = read.playerPos(w, p);
    lines.push(
      `P${p} ${(a?.name ?? '?').padEnd(9)} VIT ${String(vit.cur).padStart(3)}/${vit.max}` +
        `  st ${String(read.playerState(w, p)).padStart(2)}  mv ${String(read.playerMove(w, p).id).padStart(3)}` +
        `  x ${pos.x.toFixed(2)}  y ${pos.y.toFixed(2)}  inv ${read.playerInvuln(w, p)}` +
        `  kości ${a?.skel.count ?? 0}  tris ${a?.view.triangleCount ?? 0}`,
    );
  }
  return lines.join('\n');
}

/** Profilowanie warstwami (05-RENDER §7) — F1 przełącza kolejną warstwę. */
let layerIdx = 0;
const CYCLE = ['bg', 'far', 'scene', 'fx', 'light'] as const;
function cycleLayer(pipeline: Pipeline): void {
  const name = CYCLE[layerIdx % CYCLE.length];
  if (name !== undefined) {
    const layer = pipeline.layers[name];
    layer.visible = !layer.visible;
  }
  layerIdx++;
}

void main();
