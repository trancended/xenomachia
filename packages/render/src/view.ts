// PUBLICZNE WEJŚCIE WARSTWY OBRAZU — `createView()`.
//
// To jest ta granica, którą 01-ARCHITEKTURA §2 rysuje między `sim` a `render`:
//
//     render CZYTA snapshot i nie ma prawa go zmienić.
//
// Widok NIE TWORZY symulacji, NIE prowadzi pętli klatki i NIE zna zegara
// ściennego. Dostaje gotowy `SimState` w `draw()` i tyle o nim wie. Właścicielem
// stanu jest ten, kto woła — `apps/client/src/main.ts` w grze, `dev/scene.ts`
// na poligonie.
//
// CZAS WIDOKU IDZIE ZE STANU, NIE Z `performance.now()`. Warstwy kosmetyczne
// (sprężyny ruchu wtórnego, zanik aberracji, cząstki) potrzebują `dt`, ale
// branie go z zegara ściennego zrobiłoby z widoku drugi zegar gry — a wtedy
// ten sam replay wyglądałby inaczej przy innym fps. `dt` liczy się więc
// z różnicy `(frame + alpha) / TICK_HZ` między wywołaniami `draw()`.
// Skutek uboczny jest pożądany: po rollbacku klatka cofa się, `dt` wychodzi
// ujemne i warstwy kosmetyczne po prostu stoją tę jedną klatkę, zamiast
// szarpnąć.
//
// Poprzednia wersja tego kodu mieszkała w `dev/scene.ts` i sama wołała
// `createSim()` + `advance()`. Nazwa `dev/` była uczciwa — to poligon, nie
// adapter — ale przez to `@xeno/render` nie dawało się podłączyć do klienta,
// w którym właścicielem `SimState` jest `main.ts`. Pętla poligonu została
// w `dev/scene.ts` i woła dokładnie to samo API, co klient.

import {
  AR_ENV_G,
  AR_ENV_LAMBDA,
  AR_ENV_RHO,
  AR_ENV_T,
  AR_FORCE_ADAPT_ONE,
  AR_VISUAL_PALETTE,
  AR_VISUAL_SEED,
  AR_WIDTH,
  CH_MATERIAL,
  TICK_HZ,
  arenaOffset,
  charOffset,
  findArenaIndex,
  findCharIndex,
  type SimRead,
  type SimState,
} from '@xeno/proto';
import { createRead } from '@xeno/sim';

import { Pipeline, WORLD_VIEW_HEIGHT, type LayerName } from './pipeline.ts';
import { Background, type EnvVector } from './background.ts';
import { Floor } from './floor.ts';
import { Camera } from './camera.ts';
import { Feel } from './feel.ts';
import { Actor, type CharacterSource } from './character.ts';
import { Lights } from './lights.ts';
import { Particles, ParticleKind } from './particles.ts';
import { DebugOverlay } from './debug-overlay.ts';
import { PostStack, POST_ALL, POST_REDUCED } from './post/index.ts';
import { PALETTES, materialNeedsRefraction } from './materials/index.ts';
import { q16 } from './math.ts';

/**
 * Content potrzebny widokowi. Struktura jest CELOWO minimalna i CELOWO zgodna
 * z `Compiled` z `@xeno/content` — klient przekazuje wprost to, co dostał
 * z `buildDefaultDetailedAsync()`, bez adaptera po drodze.
 *
 * Dane areny (środowisko, szerokość, ziarno, paleta) czytają się WPROST
 * Z BUFORA przez `findArenaIndex` / `arenaOffset` z kontraktu — nie z metadanych
 * i nie z offsetów liczonych z palca. Ta druga droga istniała tu do 2026-08-24
 * i była dokładnie tym wzorcem, przed którym ostrzega nagłówek `content-buffer.ts`.
 */
export type ViewContent = {
  words: Int32Array;
  characters: readonly CharacterSource[];
  /** wyłącznie do etykiety w HUD-zie; widok nie potrzebuje nazw do rysowania */
  arenas?: readonly { id: number; name: string }[];
};

export type ViewOptions = {
  width: number;
  height: number;
  arenaId?: number;
  chars?: [number, number];
  /** rozdzielczość wewnętrzna = ekran × renderScale (0.5–1.0) */
  renderScale?: number;
  /** tryb czytelności / turniejowy (§9) */
  reduceEffects?: boolean;
  /** overlay pudełek treningowych (§8) */
  boxes?: boolean;
  /**
   * PODGLĄD MATERIAŁU gatunku spoza rostera — wyłącznie do zrzutów z poligonu
   * (`?mat=crystal`). Patrz `ActorOptions.debugMaterial`. W grze zostaje pusty:
   * materiał jest danymi postaci.
   */
  debugMaterial?: number;
  /**
   * Gotowa powierzchnia odczytu. Klient ma już jedną (`createRead()`), a dwie
   * instancje to dwa komplety buforów wyjściowych bez żadnego zysku.
   */
  read?: SimRead;
};

/** Rim light per gracz — kolory PRZECIWNE do siebie, żeby sylwetki się różniły (§6). */
const RIM: [number, number, number][] = [
  [0.42, 0.68, 1.0],
  [1.0, 0.6, 0.36],
];
const RIM_STRENGTH = [1.35, 1.25];

/** Najdłuższy krok warstw kosmetycznych. Powyżej — po prostu stoją. */
const MAX_DT = 0.1;

export type View = {
  readonly pipeline: Pipeline;
  readonly bg: Background;
  readonly floor: Floor;
  readonly camera: Camera;
  readonly feel: Feel;
  readonly lights: Lights;
  readonly particles: Particles;
  readonly overlay: DebugOverlay;
  readonly post: PostStack;
  readonly read: SimRead;
  readonly actors: Actor[];
  readonly arenaName: string;
  readonly arenaId: number;
  readonly chars: readonly [number, number];

  /**
   * Jedna klatka obrazu nad ISTNIEJĄCYM stanem. Nie tyka stanu, nie liczy
   * ticków, nie zna zegara ściennego. `alpha` to ułamek klatki symulacji
   * i jest wyłącznie kosmetyczna (01-ARCHITEKTURA §2).
   */
  draw(state: SimState, alpha: number): void;

  /** Sama aktualizacja warstw, bez rysowania — rozdzielone dla POMIARU. */
  update(state: SimState, alpha: number): void;
  /** Samo rysowanie. `sync` domyka potok `gl.finish()` — tylko w pomiarze. */
  render(sync?: boolean): number;

  /**
   * Zmiana obsady i areny bez odbudowy potoku. Siatka postaci jest WYPALANA
   * z bind pose przy wczytaniu, więc zmiana obsady buduje aktorów od nowa —
   * ale dzieje się to przy starcie meczu, nie w pętli klatki.
   */
  setMatch(chars: [number, number], arenaId: number): void;

  resize(width: number, height: number): void;

  /**
   * Rozdzielczość wewnętrzna = kadr × `renderScale` (0.5–1.0). ZAWÓR, po który
   * §2 każe sięgać PIERWSZY przy spadku klatek — przed wyłączeniem
   * czegokolwiek, co niesie informację o trafieniu.
   *
   * Zmierzona dźwignia, nie deklarowana: 1.0 → 4.971 ms, 0.5 → 1.597 ms na
   * zegarze GPU, czyli **3.11×** przy 4× mniej pikseli (`docs/shots/bench.json`).
   * Scena jest związana wypełnianiem — tło zjada 77 % klatki — więc to jest
   * jedyne narzędzie o takim zakresie.
   *
   * Do 2026-08-25 dało się to ustawić WYŁĄCZNIE przy budowie widoku. Zgłoszenie
   * #13 z `docs/status/T5-content-ui.md`: na SwiftShaderze pełny mecz dobija do
   * `catchup = 3` przy limicie 4, a zawór był poza zasięgiem po starcie.
   * Przebudowa idzie tą samą ścieżką co `resize()` — render targety zmieniają
   * rozmiar w miejscu, żadna tekstura nie ginie (`test/resize.test.ts`).
   *
   * Parametr adresu (`?scale=`) należy do klienta; tu jest tylko dźwignia.
   */
  setRenderScale(scale: number): void;
  /** Aktualna skala — po przycięciu do 0.5–1.0, więc niekoniecznie ta zadana. */
  readonly renderScale: number;

  setReduceEffects(on: boolean): void;
  setBoxes(on: boolean): void;
  setLayerVisible(name: LayerName, visible: boolean): void;
  /** Nowa runda / nowy mecz: zerowanie warstw kosmetycznych. */
  reset(): void;
  destroy(): void;
};

export async function createView(
  canvas: HTMLCanvasElement,
  content: ViewContent,
  opts: ViewOptions,
): Promise<View> {
  const words = content.words;
  const arenaId = opts.arenaId ?? 0;
  const chars: [number, number] = opts.chars ?? [2, 0];
  const read = opts.read ?? createRead();

  const arena = readArena(words, arenaId);
  const arenaName = content.arenas?.find((a) => a.id === arenaId)?.name ?? `arena ${arenaId}`;

  const pipeline = await Pipeline.create({
    canvas,
    width: opts.width,
    height: opts.height,
    renderScale: opts.renderScale ?? 1,
    reduceEffects: opts.reduceEffects ?? false,
  });

  // [1] tło — poza transformacją kamery, parallaks liczy shader
  const bg = new Background(pipeline.internalWidth, pipeline.internalHeight);
  bg.setArena(arena.env, arena.seed, arena.palette, arena.isNull);
  pipeline.layers.bg.addChild(bg.mesh);
  pipeline.onResizeTargets.push((w, h) => bg.resize(w, h));

  // [2] podłoga — W PRZESTRZENI ŚWIATA, na y = 0, czyli tam, gdzie ma ją symulacja
  const floor = new Floor({ width: arena.width > 0 ? arena.width : 64, seed: arena.seed });
  floor.setArena(arena.env, arena.palette);
  pipeline.layers.far.addChild(floor.mesh);

  // [3] postacie
  //
  // ODCZEP BUFORA TŁA WŁĄCZA SIĘ PRZED BUDOWĄ AKTORÓW i tylko dla obsady, która
  // przez ten bufor patrzy. Kolejność nie jest dowolna: shader postaci dostaje
  // teksturę jako zasób W KONSTRUKTORZE, więc musi ona istnieć wcześniej.
  const actors: Actor[] = [];
  const buildActors = (ids: readonly [number, number]): void => {
    for (const a of actors) {
      a.view.mesh.removeFromParent();
      a.view.mesh.destroy();
    }
    actors.length = 0;
    const matOf = (id: number): number => opts.debugMaterial ?? materialOf(words, id);
    pipeline.setRefraction(ids.some((id) => materialNeedsRefraction(matOf(id))));
    const refraction = pipeline.refraction?.source;
    for (let p = 0; p < 2; p++) {
      const id = ids[p] ?? 0;
      const meta = content.characters.find((c) => c.id === id);
      if (meta === undefined) throw new Error(`render/view: brak postaci ${id} w contencie`);
      const actorOpts: ConstructorParameters<typeof Actor>[3] = {
        rimColor: RIM[p] ?? [1, 1, 1],
        rimStrength: RIM_STRENGTH[p] ?? 1,
      };
      if (opts.debugMaterial !== undefined) actorOpts.debugMaterial = opts.debugMaterial;
      if (refraction !== undefined && materialNeedsRefraction(matOf(id))) {
        actorOpts.refraction = refraction;
      }
      const actor = new Actor(words, meta, p, actorOpts);
      actor.view.setTargetSize(pipeline.internalWidth, pipeline.internalHeight);
      // Światło obrysowe pada od TYŁU-GÓRY względem kierunku patrzenia.
      actor.view.setRimDir(-0.85, -0.53);
      actor.setEnv(arena.env.G, arena.env.rho);
      actor.addTo(pipeline.layers.scene);
      actors.push(actor);
    }
  };
  buildActors(chars);

  // Refrakcja próbkuje bufor tła po `gl_FragCoord`, więc MUSI znać rozdzielczość
  // wewnętrzną. Bez tego wpisu zmiana rozmiaru okna przesunęłaby próbkowanie
  // i nie zapaliłaby niczego na czerwono — kryształ po prostu załamywałby nie
  // ten fragment tła, co trzeba.
  pipeline.onResizeTargets.push((w, h) => {
    for (const a of actors) a.view.setTargetSize(w, h);
  });

  // [4] cząstki i [5] światła
  const particles = new Particles({ gravity: arena.env.G, rho: arena.env.rho });
  for (const m of particles.meshes) pipeline.layers.fx.addChild(m);
  const lights = new Lights({ width: arena.width > 0 ? arena.width : 64 });
  pipeline.layers.light.addChild(lights.mesh);

  // overlay treningowy — nad postaciami, ale pod HUD-em
  const overlay = new DebugOverlay();
  pipeline.layers.fx.addChild(overlay.mesh);
  overlay.setEnabled(opts.boxes ?? false);

  // [6] post — PODMIENIA composite, nie dokłada się do niego
  const post = new PostStack(pipeline.texture, {
    width: pipeline.width,
    height: pipeline.height,
    internalWidth: pipeline.internalWidth,
    internalHeight: pipeline.internalHeight,
  });
  post.setPalette(arena.palette);
  pipeline.setPost(post.composite, (r) => post.prepass(r));
  pipeline.onResizeTargets.push((w, h) => {
    post.setSource(pipeline.texture, w, h);
    post.setScreenSize(pipeline.width, pipeline.height);
  });

  const camera = new Camera({ viewHeight: WORLD_VIEW_HEIGHT });
  const focus = new Float32Array(4);
  const horizonUV = new Float32Array(2);
  const feel = new Feel();
  const fractures = [0, 0];
  let lastTime = Number.NaN;
  let currentArena = arenaId;
  let currentChars: [number, number] = [chars[0], chars[1]];
  let reduce = opts.reduceEffects ?? false;

  // --- ROZGRZEWKA SHADERÓW ------------------------------------------------
  //
  // Zmierzone na M2: bez tego pierwsza klatka z cząstkami kosztowała 155 ms,
  // a padała dokładnie w momencie PIERWSZEGO TRAFIENIA — bo dopiero wtedy
  // sterownik kompilował programy cząstek i poświaty. Kompilacja ma się odbyć
  // tutaj, przy wczytaniu, a nie w środku walki.
  //
  // Rysujemy JEDNĄ klatkę z każdą warstwą włączoną i po wszystkich etapach
  // postu (łańcuch blooma też ma swoje trzy programy), a potem czyścimy.
  particles.prewarm();
  lights.prewarm();
  overlay.prewarm();
  post.setStages(POST_ALL);
  pipeline.render();
  particles.reset();
  lights.reset();
  overlay.setEnabled(opts.boxes ?? false);

  const applyReduce = (): void => {
    pipeline.reduceEffects = reduce;
    bg.setReduceEffects(reduce);
    floor.setReduceEffects(reduce);
    lights.setReduceEffects(reduce);
    particles.setReduceEffects(reduce);
    post.setStages(reduce ? POST_REDUCED : POST_ALL);
  };
  applyReduce();

  const view: View = {
    pipeline,
    bg,
    floor,
    camera,
    feel,
    lights,
    particles,
    overlay,
    post,
    read,
    actors,
    arenaName,
    get arenaId(): number {
      return currentArena;
    },
    get chars(): readonly [number, number] {
      return currentChars;
    },

    update(state: SimState, alpha: number): void {
      // --- czas i krok warstw kosmetycznych, WYŁĄCZNIE ze stanu -------------
      const time = (read.frame(state) + alpha) / TICK_HZ;
      let dt = Number.isNaN(lastTime) ? 0 : time - lastTime;
      if (!(dt > 0)) dt = 0;
      else if (dt > MAX_DT) dt = MAX_DT;
      lastTime = time;

      // --- pudełka Z SYMULACJI: overlay ORAZ szerokość cienia ---------------
      // Jeden odczyt, dwóch odbiorców. Druga ścieżka do tej samej informacji
      // to dokładnie ten rozjazd, który zamknęliśmy po stronie klienta.
      overlay.sample(read, state);

      // --- kamera -----------------------------------------------------------
      const cam = read.camera(state);
      const p0 = read.playerPos(state, 0);
      const x0 = p0.x;
      const y0 = p0.y;
      const p1 = read.playerPos(state, 1);
      const x1 = p1.x;
      const y1 = p1.y;
      camera.update(cam.x, cam.y - 1.2, Math.abs(x0 - x1), dt, pipeline.pixelsPerUnit);

      // --- wrażenie uderzenia: hitstop, trząśnięcie, iskry, światło ---------
      feel.update(read, state, camera, dt, (player, dx, dy, power) => {
        actors[player]?.secondary.impulse(dx, dy, power, read.playerFacing(state, player));
        const px = player === 0 ? x0 : x1;
        const py = (player === 0 ? y0 : y1) - overlay.pushHeight(player) * 0.55;
        particles.seed(read.hitsparkSeq(state) * 31 + player);
        particles.burst(ParticleKind.Spark, px, py, dx, dy, power, 1.0, 0.86, 0.6, 10 + Math.round(power * 12));
        lights.add(px, py, 2.6 + power * 1.8, 0.7 + power * 1.1, 1.0, 0.78, 0.5, 0.22 + power * 0.16);
      });
      camera.applyTo(pipeline.world, pipeline.internalWidth, pipeline.internalHeight);

      // --- odłamki Rendu: wyzwalane FRAKTURĄ z symulacji, nie zegarem -------
      for (let p = 0; p < 2; p++) {
        const f = read.playerFractures(state, p);
        if (f > (fractures[p] ?? 0)) {
          const pal = PALETTES[actors[p]?.skel.material ?? 0];
          const col = pal?.fracture ?? [1, 0.6, 0.25];
          const px = p === 0 ? x0 : x1;
          const py = (p === 0 ? y0 : y1) - overlay.pushHeight(p) * 0.6;
          particles.seed(read.hitsparkSeq(state) * 17 + p * 7);
          particles.burst(
            ParticleKind.Shard,
            px,
            py,
            read.playerFacing(state, p) * -1,
            -0.55,
            1,
            col[0],
            col[1],
            col[2],
            14,
          );
          lights.add(px, py, 3.6, 1.5, col[0], col[1], col[2], 0.45);
        }
        fractures[p] = f;
      }

      // --- postacie ---------------------------------------------------------
      for (const a of actors) a.update(read, state, dt, alpha, time);

      // --- światła: pula → uniformy → shadery postaci -----------------------
      lights.step(dt);
      for (let p = 0; p < 2; p++) {
        const a = actors[p];
        if (a === undefined) continue;
        lights.applyTo(
          (data, cols, count) => a.view.setLights(data, cols, count),
          p === 0 ? x0 : x1,
          p === 0 ? y0 : y1,
          read.playerFacing(state, p),
        );
      }

      // --- cząstki: limit pokrycia liczy się z POLA KADRU (§9) --------------
      const viewH = WORLD_VIEW_HEIGHT / Math.max(0.01, camera.zoom);
      const viewW = (viewH * pipeline.internalWidth) / Math.max(1, pipeline.internalHeight);
      particles.step(dt, viewW * viewH);

      // --- podłoga: cień o szerokości PRAWDZIWEGO pushboxa ------------------
      for (let p = 0; p < 2; p++) {
        floor.setShadow(p, p === 0 ? x0 : x1, p === 0 ? y0 : y1, overlay.pushHalfWidth(p), 0.75);
      }
      floor.update(time);

      // --- tło: maska czytelności (§9) + horyzont na linii podłogi ŚWIATA ---
      camera.worldToScreenUV(x0, y0 - 1.1, pipeline.internalWidth, pipeline.internalHeight, focus, 0);
      camera.worldToScreenUV(x1, y1 - 1.1, pipeline.internalWidth, pipeline.internalHeight, focus, 2);
      camera.worldToScreenUV(0, 0, pipeline.internalWidth, pipeline.internalHeight, horizonUV, 0);
      bg.setHorizon(horizonUV[1] ?? 0.62);
      bg.update(time, camera.x, camera.y, camera.zoom, focus);

      // --- post: aberracja z `Feel`, monochrom z fazy Excision (§5) ---------
      post.setTime(time);
      post.setAberration(feel.state.aberration * 3);
      // slowmo < 1 znaczy Excision: paleta schodzi do monochromu z akcentem
      post.setMono(reduce ? 0 : Math.max(0, Math.min(1, (1 - feel.state.slowmo) * 1.3)));

      overlay.upload();
    },

    setMatch(next: [number, number], nextArena: number): void {
      currentChars = [next[0], next[1]];
      currentArena = nextArena;
      const ar = readArena(words, nextArena);
      bg.setArena(ar.env, ar.seed, ar.palette, ar.isNull);
      floor.setArena(ar.env, ar.palette);
      post.setPalette(ar.palette);
      particles.setEnv(ar.env.G, ar.env.rho);
      buildActors(currentChars);
      for (const a of actors) a.setEnv(ar.env.G, ar.env.rho);
      view.reset();
    },

    render(sync = false): number {
      return pipeline.render(sync);
    },

    draw(state: SimState, alpha: number): void {
      view.update(state, alpha);
      pipeline.render();
    },

    resize(width: number, height: number): void {
      pipeline.resize(width, height);
    },

    setRenderScale(scale: number): void {
      pipeline.setRenderScale(scale);
    },

    get renderScale(): number {
      return pipeline.renderScale;
    },

    setReduceEffects(on: boolean): void {
      reduce = on;
      applyReduce();
    },

    setBoxes(on: boolean): void {
      overlay.setEnabled(on);
    },

    setLayerVisible(name: LayerName, visible: boolean): void {
      pipeline.setLayerVisible(name, visible);
    },

    reset(): void {
      for (const a of actors) a.reset();
      lights.reset();
      particles.reset();
      fractures[0] = 0;
      fractures[1] = 0;
      lastTime = Number.NaN;
    },

    destroy(): void {
      post.destroy();
      pipeline.destroy();
    },
  };

  return view;
}

type ArenaData = {
  env: EnvVector;
  width: number;
  seed: number;
  palette: number;
  isNull: boolean;
};

/**
 * Odczyt rekordu areny Z BUFORA CONTENTU. Adresowanie idzie przez helpery
 * z kontraktu (`findArenaIndex`, `arenaOffset`) — do 2026-08-24 ten kod
 * przemiatał tablicę aren ręcznie, tak samo jak `packages/sim/src/content.ts`,
 * czyli dwa wątki pisały ten sam wzorzec adresowania z palca.
 */
/**
 * Materiał postaci Z BUFORA CONTENTU. Potrzebny ZANIM powstanie `Skeleton`,
 * bo od niego zależy, czy potok w ogóle ma odczepiać bufor tła — a odczep musi
 * istnieć, zanim shader postaci go sobie przypnie.
 */
function materialOf(words: Int32Array, charId: number): number {
  const idx = findCharIndex(words, charId);
  if (idx < 0) return 0;
  return words[charOffset(words, idx) + CH_MATERIAL] ?? 0;
}

function readArena(words: Int32Array, arenaId: number): ArenaData {
  const idx = findArenaIndex(words, arenaId);
  const off = arenaOffset(words, Math.max(0, idx));
  return {
    env: {
      G: q16(words[off + AR_ENV_G] ?? 65536),
      rho: q16(words[off + AR_ENV_RHO] ?? 65536),
      lambda: q16(words[off + AR_ENV_LAMBDA] ?? 65536),
      T: q16(words[off + AR_ENV_T] ?? 65536),
    },
    width: q16(words[off + AR_WIDTH] ?? 0),
    seed: (words[off + AR_VISUAL_SEED] ?? 0) % 100000,
    palette: words[off + AR_VISUAL_PALETTE] ?? 0,
    // Null Chamber poznajemy po TYM, co ją definiuje (wymuszone A = 1.00),
    // a nie po `id === 7`. Numer areny jest danymi, nie regułą.
    isNull: (words[off + AR_FORCE_ADAPT_ONE] ?? 0) !== 0,
  };
}
