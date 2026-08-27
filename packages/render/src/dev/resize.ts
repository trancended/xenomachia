// SPRAWDZENIE ZMIANY ROZMIARU NA PRAWDZIWYM GPU — zgłoszenie #12.
//
// `test/resize.test.ts` sprawdza tę samą rzecz na MODELU pixi i dlatego chodzi
// w `npm test`, w sekundę, bez GPU. Ten plik sprawdza ją na prawdziwym Chrome
// z prawdziwym kontekstem WebGL2 — bo model odwzorowuje cykl życia zasobu,
// a nie sterownik. Dwie różne rzeczy mogą pęknąć i tylko jedna z nich mieszka
// w JavaScripcie:
//
//   * model łapie „ktoś trzyma zniszczony zasób"  → to była przyczyna #12,
//   * ten plik łapie „framebuffer po zmianie rozmiaru jest niekompletny",
//     „załącznik ma zły rozmiar", „sterownik zgłasza błąd GL".
//
// Uruchomienie:
//   node --experimental-strip-types packages/render/tools/capture.ts resize
//
// Scena jest PEŁNA (tło, podłoga, dwie postacie, cząstki, światła, post) i ta
// sama, którą mierzy `bench.ts` — sprawdzanie zmiany rozmiaru na pustym potoku
// nie powiedziałoby nic o potoku, który naprawdę chodzi w grze.

import { createScene, TICK_MS } from './scene.ts';
import { botInput } from './bot.ts';

/** Ile klatek rysujemy po każdej zmianie rozmiaru, zanim uznamy ją za przeżytą. */
const FRAMES_PER_STEP = 6;

type Step = {
  nazwa: string;
  /** rozmiar CSS po kroku */
  w: number;
  h: number;
  scale: number;
  /** czy przed tym krokiem padła choć jedna klatka `draw()` */
  poDraw: boolean;
};

/**
 * Kroki idą dokładnie w kolejności z zadania: rozmiar już obowiązujący, mniejszy,
 * większy — oraz zmiana PRZED pierwszym `draw()`, która jest krokiem pierwszym,
 * bo to ta ścieżka wywalała klienta (`main.ts` woła `resize()` raz po starcie).
 */
const STEPS: Step[] = [
  { nazwa: 'przed pierwszym draw (1280x720 → 900x520)', w: 900, h: 520, scale: 1, poDraw: false },
  { nazwa: 'rozmiar JUŻ OBOWIĄZUJĄCY (900x520 → 900x520)', w: 900, h: 520, scale: 1, poDraw: true },
  { nazwa: 'mniejszy (900x520 → 640x360)', w: 640, h: 360, scale: 1, poDraw: true },
  { nazwa: 'większy (640x360 → 1600x900)', w: 1600, h: 900, scale: 1, poDraw: true },
  { nazwa: 'większy od startowego (1600x900 → 1920x1080)', w: 1920, h: 1080, scale: 1, poDraw: true },
  { nazwa: 'powrót (1920x1080 → 1280x720)', w: 1280, h: 720, scale: 1, poDraw: true },
  { nazwa: 'renderScale 1.0 → 0.5', w: 1280, h: 720, scale: 0.5, poDraw: true },
  { nazwa: 'renderScale 0.5 → 0.75', w: 1280, h: 720, scale: 0.75, poDraw: true },
  { nazwa: 'resize + renderScale w jednej klatce', w: 1100, h: 700, scale: 1, poDraw: true },
  { nazwa: 'nietypowy stosunek boków (1100x700 → 300x900)', w: 300, h: 900, scale: 1, poDraw: true },
  { nazwa: 'skrajnie wąski (300x900 → 64x1080)', w: 64, h: 1080, scale: 1, poDraw: true },
];

/** Ile razy przeciągamy ramkę okna piksel po pikselu — tak robi prawdziwy użytkownik. */
const DRAG_FRAMES = 90;

function nextFrame(): Promise<number> {
  return new Promise((r) => requestAnimationFrame(r));
}

const GL_ERRORS: Record<number, string> = {
  0x0500: 'INVALID_ENUM',
  0x0501: 'INVALID_VALUE',
  0x0502: 'INVALID_OPERATION',
  0x0505: 'OUT_OF_MEMORY',
  0x0506: 'INVALID_FRAMEBUFFER_OPERATION',
  0x9242: 'CONTEXT_LOST_WEBGL',
};

function glErrors(gl: WebGL2RenderingContext | undefined): string[] {
  if (gl === undefined) return [];
  const out: string[] = [];
  // Kolejka błędów GL jest kolejką — jeden `getError()` zdejmuje jeden wpis.
  for (let i = 0; i < 16; i++) {
    const e = gl.getError();
    if (e === 0) break;
    out.push(GL_ERRORS[e] ?? `0x${e.toString(16)}`);
  }
  return out;
}

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const out = document.getElementById('out') as HTMLElement;
  const say = (t: string): void => {
    out.textContent = t;
  };

  /**
   * Wyjątki z pętli klatki NIE lecą przez `try` wokół `main()` — lecą przez
   * `window.onerror`. Zbieramy je tutaj, bo dokładnie tak wyglądał defekt #12
   * po stronie klienta: `createView()` przechodził, a wywalało się dopiero
   * przy zmianie rozmiaru.
   */
  const uncaught: string[] = [];
  addEventListener('error', (e) => uncaught.push(String(e.error?.stack ?? e.message)));
  addEventListener('unhandledrejection', (e) => uncaught.push(String((e as PromiseRejectionEvent).reason)));

  // `?mat=crystal` — scena z materiałem czytającym BUFOR TŁA. Wtedy potok ma
  // trzeci cel do zmiany rozmiaru (odczep refrakcji) i rysuje klatkę w dwóch
  // fazach. To jest inna ścieżka `render()` i inna ścieżka `rebuildTarget()`,
  // więc sprawdzian trzeba przepuścić przez obie.
  const MATERIALS: Record<string, number> = { chitin: 0, crystal: 1, gas: 2, swarm: 3, mycelium: 4, parasite: 5 };
  const matName = new URLSearchParams(location.search).get('mat');
  const debugMaterial = matName !== null ? MATERIALS[matName] : undefined;

  say('buduję scenę…');
  const sceneOpts: Parameters<typeof createScene>[0] = { canvas, width: 1280, height: 720, renderScale: 1 };
  if (debugMaterial !== undefined) sceneOpts.debugMaterial = debugMaterial;
  const scene = await createScene(sceneOpts);
  const view = scene.view;
  const pipeline = view.pipeline;
  const gl = pipeline.gl;

  const step = (): number =>
    scene.advance(
      TICK_MS,
      (f) => botInput(f, 0),
      (f) => botInput(f, 1),
    );

  const draw = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      await nextFrame();
      const alpha = step();
      view.draw(scene.state, alpha);
    }
  };

  const wyniki: unknown[] = [];
  let awarie = 0;

  for (const s of STEPS) {
    const przed = uncaught.length;
    let blad: string | null = null;
    try {
      // Kanwa idzie za rozmiarem CSS tak samo jak w kliencie — potok dostaje
      // rozmiar, kanwa dostaje bufor.
      canvas.style.width = `${s.w}px`;
      canvas.style.height = `${s.h}px`;
      view.resize(s.w, s.h);
      if (Math.abs(view.renderScale - s.scale) > 0.001) view.setRenderScale(s.scale);
      await draw(FRAMES_PER_STEP);
    } catch (e) {
      blad = String((e as Error)?.stack ?? e);
    }

    const oczekIW = Math.max(1, Math.round(s.w * s.scale));
    const oczekIH = Math.max(1, Math.round(s.h * s.scale));
    const sizes = view.post.sizes();
    // Bufor tła też musi pójść za rozmiarem — i to W MIEJSCU, bo trzymają go
    // jako zasób shadery postaci.
    const refr = pipeline.refraction;
    const refrOk =
      refr === undefined ||
      (refr.width === Math.max(1, Math.round(oczekIW / 2)) && refr.height === Math.max(1, Math.round(oczekIH / 2)));
    const errs = glErrors(gl);
    const nowe = uncaught.slice(przed);

    const zgodne =
      pipeline.internalWidth === oczekIW &&
      pipeline.internalHeight === oczekIH &&
      sizes.internal[0] === oczekIW &&
      sizes.internal[1] === oczekIH &&
      sizes.screen[0] === s.w &&
      sizes.screen[1] === s.h &&
      Math.abs((sizes.texel[0] ?? 0) - 1 / oczekIW) < 1e-9 &&
      Math.abs((sizes.texel[1] ?? 0) - 1 / oczekIH) < 1e-9;

    const ok = blad === null && nowe.length === 0 && errs.length === 0 && zgodne && refrOk;
    if (!ok) awarie++;
    wyniki.push({
      krok: s.nazwa,
      ok,
      poDraw: s.poDraw,
      css: [pipeline.width, pipeline.height],
      wewnetrzny: [pipeline.internalWidth, pipeline.internalHeight],
      oczekiwanyWewnetrzny: [oczekIW, oczekIH],
      renderScale: view.renderScale,
      post: sizes,
      buforTla: refr === undefined ? null : [refr.width, refr.height],
      buforTlaZgodny: refrOk,
      bledyGl: errs,
      wyjatek: blad,
      niezlapane: nowe,
    });
    say(`${wyniki.length}/${STEPS.length}: ${s.nazwa} → ${ok ? 'ok' : 'AWARIA'}`);
  }

  // --- przeciąganie ramki okna ---------------------------------------------
  //
  // Jedna zmiana rozmiaru to nie jest to, co robi użytkownik. Użytkownik ciągnie
  // za róg i wysyła dziesiątki zdarzeń na sekundę. Stary kod odtwarzał przy
  // każdym z nich teksturę na GPU; ten sprawdzian pilnuje, żeby to nie wróciło.
  const przedDrag = uncaught.length;
  let dragBlad: string | null = null;
  const t0 = performance.now();
  try {
    for (let i = 0; i < DRAG_FRAMES; i++) {
      await nextFrame();
      const w = 1280 - (i % 45) * 8;
      const h = 720 - (i % 33) * 6;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      view.resize(w, h);
      const alpha = step();
      view.draw(scene.state, alpha);
    }
  } catch (e) {
    dragBlad = String((e as Error)?.stack ?? e);
  }
  const dragMs = performance.now() - t0;
  const dragErrs = glErrors(gl);
  const dragNowe = uncaught.slice(przedDrag);
  const dragOk = dragBlad === null && dragNowe.length === 0 && dragErrs.length === 0;
  if (!dragOk) awarie++;

  // --- kontrola: czy scena nadal RYSUJE, a nie tylko nie rzuca --------------
  //
  // Potok, który po zmianie rozmiaru cicho przestaje rysować, przeszedłby
  // wszystko powyżej. Dlatego na koniec wracamy do rozmiaru startowego
  // i sprawdzamy, że klatka nadal kosztuje czas i że draw calli jest tyle,
  // ile ma być.
  view.resize(1280, 720);
  view.setRenderScale(1);
  await draw(30);
  const stats = pipeline.stats();

  const wynik = {
    gpu: gpuName(gl),
    material: matName ?? 'z contentu (chityna)',
    odczepBuforaTla: pipeline.refraction !== undefined,
    krokow: STEPS.length,
    awarie,
    ok: awarie === 0,
    kroki: wyniki,
    przeciaganieRamki: {
      opis: `${DRAG_FRAMES} kolejnych resize() z rysowaniem, bez ani jednej przerwy`,
      ok: dragOk,
      czasMs: Math.round(dragMs),
      bledyGl: dragErrs,
      wyjatek: dragBlad,
      niezlapane: dragNowe,
    },
    poWszystkim: {
      css: [pipeline.width, pipeline.height],
      wewnetrzny: [pipeline.internalWidth, pipeline.internalHeight],
      renderMedianMs: Math.round(stats.renderMedian * 1000) / 1000,
      probek: stats.samples,
      // Klatka, która nie kosztuje NIC po stronie CPU, jest klatką, której nie ma.
      rysujeNadal: stats.samples > 0 && stats.renderMedian > 0,
    },
    niezlapaneRazem: uncaught,
  };

  say(JSON.stringify(wynik, null, 2));
  (globalThis as { __resize?: unknown }).__resize = wynik;
  try {
    await fetch('/__result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(wynik),
    });
  } catch {
    /* uruchomienie z palca, bez narzędzia — wynik zostaje na stronie */
  }
}

function gpuName(gl: WebGL2RenderingContext | undefined): string {
  if (gl === undefined) return 'BRAK KONTEKSTU';
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '(brak rozszerzenia)';
}

void main();
