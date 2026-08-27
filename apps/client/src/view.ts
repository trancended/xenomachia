// Warstwa obrazu klienta — JEDEN interfejs, dwie implementacje.
//
// Po co ten plik istnieje: `main.ts` jest właścicielem symulacji i pętli klatki
// (01-ARCHITEKTURA §2). Warstwa obrazu ma tylko RYSOWAĆ to, co już policzone.
// Dopóki `main.ts` trzymał konkretną klasę `Greybox`, „podmiana warstwy obrazu"
// znaczyła przepisanie pętli. Od teraz trzyma `View` i nie wie, co za nim stoi —
// podmiana jest PRZEŁĄCZNIKIEM (`?render=pixi`), a nie zmianą w pętli.
//
// DWIE WARSTWY: grey-box (canvas 2D, bez zależności) i potok `@xeno/render`
// (`createView(canvas, content, options)` — widok nad ISTNIEJĄCYM `SimState`,
// z `draw(state, alpha)`, bez własnej pętli i bez `createSim()`).
//
// GREY-BOX ZOSTAJE DOMYŚLNY, dopóki potok nie przejdzie `npm run e2e`.
// Przełącznik jest po to, żeby dało się to sprawdzić bez zmiany w pętli klatki.
//
// Gdyby `createView()` z pakietu zniknął albo zmienił nazwę, `?render=pixi`
// mówi to WPROST i wraca na grey-box, zamiast pokazywać czarny ekran.

import type { ArenaMeta, CharacterMeta } from '@xeno/content';
import type { SimRead, SimState } from '@xeno/sim';

import { Greybox } from './greybox.ts';

// ---------------------------------------------------------------------------
// Kontrakt warstwy obrazu
// ---------------------------------------------------------------------------

/** Nazwy warstw. `as const` zamiast `enum` — docs/06-KONWENCJE.md §2. */
export const RENDER_LAYERS = {
  /** Canvas 2D, bez zależności od `pixi.js`. Wyjście awaryjne. */
  greybox: 'greybox',
  /** Potok `@xeno/render` (pixi 8, WebGL2). Domyślny od 2026-08-25. */
  pixi: 'pixi',
} as const;

export type RenderLayer = (typeof RENDER_LAYERS)[keyof typeof RENDER_LAYERS];

/**
 * Warstwa domyślna.
 *
 * Do 2026-08-25 był to grey-box, i to była właściwa decyzja: potok nie miał
 * testów, nie miał zmierzonego budżetu, a `Pipeline.resize()` rzucał przy
 * pierwszej zmianie rozmiaru okna. Grey-box był jedyną rzeczą grywalną od
 * początku do końca i wymiana go na coś nieprzetestowanego byłaby złym interesem.
 *
 * Przełączone na potok dopiero, gdy wszystkie trzy powody zniknęły:
 *   * `packages/render` ma 104 testy, w tym strażnika granicy sim↔render
 *     i 17 testów `resize()` na modelu pixi,
 *   * budżet zmierzony na prawdziwym GPU: p95 6.616 ms przy limicie 8.00,
 *   * `npm run e2e` z `E2E_RENDER=pixi` przechodzi PEŁNY mecz i asertuje, że
 *     warstwą naprawdę jest pixi — ciche zejście na grey-box liczy się jako
 *     porażka testu, nie jako sukces.
 *
 * Grey-box zostaje jako wyjście awaryjne (`?render=greybox`) i jako automatyczny
 * fallback, gdy import potoku padnie. Fallback ZAWSZE mówi, dlaczego.
 */
export const DEFAULT_LAYER: RenderLayer = RENDER_LAYERS.pixi;

/** Co dorysować poza sceną. Dziś jedno pole; rośnie razem z trybem treningowym. */
export type DrawFlags = {
  /** Pudełka z SYMULACJI (`SimRead.boxes()`), nie z własnej kopii `combat.ts`. */
  boxes: boolean;
};

/**
 * Kadr warstwy — wyłącznie do sondy `__xeno.probe()`. Dzięki temu „postacie są
 * malutkie" da się rozstrzygnąć liczbą, a nie wrażeniem ze zrzutu, i to dla
 * KAŻDEJ warstwy tak samo.
 */
export type ViewStats = {
  layer: RenderLayer;
  /** Zoom kadru po przycięciu (05-RENDER §5: pasmo 0.85–1.25). */
  zoom: number;
  /** Piksele urządzenia na jednostkę świata. */
  scale: number;
  /** Linia podłogi w pikselach bufora canvasu. */
  floorY: number;
};

/**
 * Warstwa obrazu widziana przez `main.ts`.
 *
 * Trzy metody z zadania (`draw`, `resize`, `stats`) plus trzy haki cyklu życia,
 * bez których pętla nie ma jak oddać warstwie tego, co wie tylko ona:
 *
 *   * `setMatch()` — RAZ na mecz: para postaci i arena. Warstwa wiąże sobie
 *     rekordy contentu, bo bufor stanu trzyma indeksy, nie definicje.
 *   * `reset()`    — restart rundy/meczu: kadr ma SKOCZYĆ, nie dojechać.
 *     Bez tego kadr jedzie ze starej rundy do nowej kilkanaście ramek i przez
 *     ten czas jeden z graczy jest poza ekranem.
 *   * `sample()`   — po KAŻDYM ticku: snapshot do interpolacji α. Warstwa,
 *     która interpoluje sama z `alpha`, zostawia to puste.
 */
export type View = {
  readonly layer: RenderLayer;
  setMatch(charIds: readonly [number, number], arenaId: number): void;
  reset(words: Int32Array): void;
  sample(words: Int32Array): void;
  /** α to reszta akumulatora kroku stałego. Wchodzi WYŁĄCZNIE do rysowania. */
  draw(state: SimState, alpha: number, flags: DrawFlags): void;
  resize(): void;
  stats(): ViewStats;
};

/**
 * Content w kształcie, w jakim wychodzi z `buildDefaultDetailedAsync()`.
 * Grey-box potrzebuje wyłącznie `words`; potok bierze też metadane, bo z nich
 * buduje rig i ścieżki poz.
 */
export type ViewContentSource = {
  words: Int32Array;
  characters: readonly CharacterMeta[];
  arenas: readonly ArenaMeta[];
};

/** Wszystko, czego warstwa potrzebuje do powstania. */
export type ViewDeps = {
  canvas: HTMLCanvasElement;
  content: ViewContentSource;
  /**
   * Odczyt symulacji — TE SAME listy, po których chodzi rozstrzyganie trafień.
   * Jedna instancja na klienta: `SimRead` trzyma bufory wyjściowe, a druga
   * kopia to drugi komplet buforów bez żadnego zysku.
   */
  read: SimRead;
  chars: readonly [number, number];
  arenaId: number;
  /** Czy tryb treningowy jest włączony już przy starcie (`?training=1`). */
  boxes: boolean;
  /**
   * Rozdzielczość wewnętrzna = kadr × `renderScale` (0.5–1.0), `?scale=`.
   *
   * ZAWÓR, nie ozdoba: zmierzona dźwignia **3.11×** (1.0 → 4.971 ms,
   * 0.5 → 1.597 ms na Apple M2). `docs/05-RENDER.md` §2 mówi, że przy spadku
   * klatek obniżamy rozdzielczość ZANIM wyłączymy efekty — utrata ostrości jest
   * mniej szkodliwa niż zniknięcie efektu niosącego informację o trafieniu.
   *
   * Grey-box tego nie używa (canvas 2D nie ma bufora pośredniego).
   */
  renderScale?: number;
};

/** Wynik przełącznika: warstwa + ewentualne wyjaśnienie, czemu jest inna niż żądana. */
export type ViewChoice = {
  view: View;
  /** Żądana warstwa — to, co było w adresie. */
  wanted: RenderLayer;
  /** Nie-null, gdy warstwa jest INNA niż żądana. Do pokazania graczowi. */
  note: string | null;
};

// ---------------------------------------------------------------------------
// Parametr adresu
// ---------------------------------------------------------------------------

/**
 * `?render=pixi` / `?render=greybox`. Nieznana wartość NIE jest cicho ignorowana:
 * literówka w parametrze diagnostycznym, która po cichu daje domyślne zachowanie,
 * to godzina szukania „czemu potok się nie włączył".
 */
export function parseLayer(raw: string | null): { layer: RenderLayer; note: string | null } {
  if (raw === null || raw === '') return { layer: DEFAULT_LAYER, note: null };
  if (raw === RENDER_LAYERS.greybox || raw === RENDER_LAYERS.pixi) return { layer: raw, note: null };
  return {
    layer: DEFAULT_LAYER,
    note: `nieznana warstwa obrazu "${raw}" — dozwolone: ${Object.values(RENDER_LAYERS).join(', ')}`,
  };
}

// ---------------------------------------------------------------------------
// Kształt, którego klient OCZEKUJE od `@xeno/render`
// ---------------------------------------------------------------------------
//
// Te typy są zadeklarowane TUTAJ, a nie zaimportowane z `@xeno/render`, i to
// jest świadomy kompromis. Import statyczny dałby kontrolę typów, ale WIĄZAŁBY
// `tsc` klienta ze stanem pakietu, który jest przebudowywany — a to już
// kosztowało: w trakcie tej sesji `@xeno/render` był przez chwilę
// niekompilowalny, i tylko dlatego, że sprawdzenie jest STRUKTURALNE i dzieje
// się w czasie wykonania, klient dalej wstawał, a `npm run e2e` przechodził.
// Cenę widać w drugą stronę: zmiana kształtu `createView()` nie odbije się
// o `tsc`, tylko o sondę `__xeno.probe()` i o E2E.

type RenderViewOptions = {
  width: number;
  height: number;
  arenaId: number;
  chars: [number, number];
  /** Zawór na SwiftShader: mniejszy bufor wewnętrzny, ta sama scena. */
  renderScale?: number;
  /** Overlay pudełek treningowych (05-RENDER §8). */
  boxes?: boolean;
  /** Gotowa powierzchnia odczytu — żeby nie było dwóch kompletów buforów. */
  read?: SimRead;
};

/**
 * Widok zwracany przez `createView()`. Wymagane jest wyłącznie `draw()`;
 * reszta jest opcjonalna, bo adapter ma przeżyć również uboższą wersję potoku
 * i powiedzieć czego brakuje, zamiast wywalić klienta na `undefined is not
 * a function`.
 */
type RenderView = {
  /** Jedna klatka nad ISTNIEJĄCYM stanem. Bez własnej pętli, bez `sim.tick()`. */
  draw(state: SimState, alpha: number): void;
  setMatch?(chars: [number, number], arenaId: number): void;
  resize?(width: number, height: number): void;
  /** Nowa runda / nowy mecz: zerowanie warstw kosmetycznych. */
  reset?(): void;
  setBoxes?(on: boolean): void;
  /** Do `stats()` — kadr liczy potok, klient go tylko odczytuje. */
  camera?: { zoom: number; worldToScreenUV(wx: number, wy: number, iw: number, ih: number, out: Float32Array, i: number): void };
  pipeline?: { pixelsPerUnit: number; internalWidth: number; internalHeight: number };
};

type RenderViewFactory = (
  canvas: HTMLCanvasElement,
  content: ViewContentSource,
  options: RenderViewOptions,
) => RenderView | Promise<RenderView>;

// ---------------------------------------------------------------------------
// Adapter potoku
// ---------------------------------------------------------------------------

/**
 * `RenderView` ubrany w `View`. Cała różnica między potokiem a grey-boxem, o
 * której `main.ts` nie ma prawa wiedzieć, mieszka w tej klasie.
 */
class PipelineView implements View {
  readonly layer = RENDER_LAYERS.pixi;

  private readonly inner: RenderView;
  private readonly canvas: HTMLCanvasElement;
  /** Ostatnio ustawiony stan overlaya — `setBoxes()` wołamy tylko przy ZMIANIE. */
  private boxesOn = false;
  /** Ostrzeżenia lecą RAZ, nie co restart rundy i nie co klatkę. */
  private warnedMatch = false;
  private warnedBoxes = false;
  /** Bufor na wynik `worldToScreenUV` — alokowany raz, `stats()` bywa co klatkę. */
  private readonly uv = new Float32Array(2);
  /** Rozmiar, z jakim widok już jest zbudowany. Patrz `resize()`. */
  private lastW: number;
  private lastH: number;

  constructor(inner: RenderView, canvas: HTMLCanvasElement, boxes: boolean, width: number, height: number) {
    this.inner = inner;
    this.canvas = canvas;
    this.boxesOn = boxes;
    this.lastW = width;
    this.lastH = height;
  }

  setMatch(charIds: readonly [number, number], arenaId: number): void {
    if (this.inner.setMatch !== undefined) {
      this.inner.setMatch([charIds[0], charIds[1]], arenaId);
      return;
    }
    // Widok zbudowany na jedną parę postaci: zmiana obsady wymagałaby wtedy
    // przeładowania strony. Mówimy o tym raz i wprost, bo objawem inaczej byłaby
    // postać rysowana cudzym rigiem — czyli błąd wyglądający na błąd danych.
    if (!this.warnedMatch) {
      this.warnedMatch = true;
      console.warn(
        '@xeno/render: widok nie ma setMatch() — scena zostaje przy obsadzie z chwili budowy. ' +
          'Zmiana postaci/areny wymaga przeładowania strony (?p1=&p2=&arena=).',
      );
    }
  }

  /** Restart rundy zeruje warstwy kosmetyczne potoku (sprężyny, cząstki, aberracja). */
  reset(_words: Int32Array): void {
    this.inner.reset?.();
  }

  /** Potok interpoluje z `alpha` sam — snapshot per tick jest mu niepotrzebny. */
  sample(_words: Int32Array): void {}

  draw(state: SimState, alpha: number, flags: DrawFlags): void {
    if (flags.boxes !== this.boxesOn) {
      this.boxesOn = flags.boxes;
      if (this.inner.setBoxes !== undefined) {
        this.inner.setBoxes(flags.boxes);
      } else if (flags.boxes && !this.warnedBoxes) {
        // Zamiast udawać, że overlay działa. Pudełka mają iść z `SimRead.boxes()`
        // — te same listy, po których chodzi rozstrzyganie trafień.
        this.warnedBoxes = true;
        console.warn('@xeno/render: widok nie ma setBoxes() — tryb treningowy nie pokaże pudełek.');
      }
    }
    this.inner.draw(state, alpha);
  }

  /**
   * Zmiana rozmiaru — tylko przy FAKTYCZNEJ zmianie.
   *
   * `main.ts` woła `resize()` raz zaraz po starcie, żeby grey-box dostał bufor
   * canvasu w pikselach urządzenia; potok dostał swój rozmiar już w
   * `createView()`. Dla grey-boxa powtórka jest darmowa, dla potoku NIE JEST:
   * `Pipeline.resize()` przebudowuje render targety i wszystko, co od nich
   * zależy. Przebudowa do rozmiaru, który już obowiązuje, to czysty koszt.
   */
  resize(): void {
    const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 2);
    const w = Math.max(320, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(240, Math.floor(this.canvas.clientHeight * dpr));
    if (w === this.lastW && h === this.lastH) return;
    this.lastW = w;
    this.lastH = h;
    this.inner.resize?.(w, h);
  }

  /**
   * Kadr POLICZONY PRZEZ POTOK, nie przez klienta. Skala i linia podłogi idą
   * z tych samych wzorów, którymi potok ustawia kontener świata
   * (`Camera.applyTo`), więc liczba z sondy opisuje to, co naprawdę widać.
   */
  stats(): ViewStats {
    const cam = this.inner.camera;
    const pipe = this.inner.pipeline;
    if (cam === undefined || pipe === undefined) {
      return { layer: this.layer, zoom: 0, scale: 0, floorY: 0 };
    }
    cam.worldToScreenUV(0, 0, pipe.internalWidth, pipe.internalHeight, this.uv, 0);
    return {
      layer: this.layer,
      zoom: cam.zoom,
      scale: pipe.pixelsPerUnit * cam.zoom,
      floorY: (this.uv[1] ?? 0) * pipe.internalHeight,
    };
  }
}

// ---------------------------------------------------------------------------
// Przełącznik
// ---------------------------------------------------------------------------

/**
 * Buduje żądaną warstwę. Grey-box jest tworzony DOPIERO wtedy, gdy wiadomo, że
 * potoku nie będzie — canvas ma jeden kontekst na całe życie, więc pobranie
 * kontekstu 2D „na wszelki wypadek" zamknęłoby drogę WebGL-owi na zawsze.
 *
 * Rozróżnienie, które jest tu ważne:
 *
 *   * pakiet NIE MA `createView()` → stan przejściowy, wracamy na grey-box
 *     z komunikatem. Klient wstaje, `npm run e2e` przechodzi.
 *   * `createView()` JEST i rzuca → prawdziwa awaria potoku (brak WebGL2,
 *     wywalony shader). Wyjątek leci dalej i ląduje na ekranie startowym.
 *     Cichy powrót na grey-box zamieniłby zepsuty potok w „działa, tylko
 *     jakoś brzydko" — a to jest awaria, której nikt by nie zauważył.
 */
export async function createViewLayer(want: RenderLayer, deps: ViewDeps): Promise<ViewChoice> {
  if (want === RENDER_LAYERS.pixi) {
    let factory: RenderViewFactory | null = null;
    let why = '';
    try {
      // Specyfikator bare — alias `@xeno/render` jest w OBU configach Vite
      // (`vite.config.ts` i `vite.shot.config.ts`). Import jest DYNAMICZNY,
      // więc przy domyślnym grey-boksie `pixi.js` nie wchodzi do wykonania.
      const mod: unknown = await import('@xeno/render');
      const candidate = (mod as { createView?: unknown }).createView;
      if (typeof candidate === 'function') {
        factory = candidate as RenderViewFactory;
      } else {
        // Liczba eksportów, nie ich lista: chodzi o rozróżnienie „moduł się
        // wczytał, ale nie ma tej jednej funkcji" od „importu nie było wcale".
        const names = Object.keys(mod as object);
        why =
          'pakiet @xeno/render nie eksportuje createView() — widoku nad ISTNIEJĄCYM ' +
          `SimState, z draw(state, alpha). Moduł wczytał się poprawnie (${names.length} eksportów).`;
      }
    } catch (err: unknown) {
      why = `import @xeno/render nie powiódł się: ${err instanceof Error ? err.message : String(err)}`;
    }

    if (factory !== null) {
      const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 2);
      const width = Math.max(320, Math.floor(deps.canvas.clientWidth * dpr));
      const height = Math.max(240, Math.floor(deps.canvas.clientHeight * dpr));
      const inner = await factory(deps.canvas, deps.content, {
        width,
        height,
        arenaId: deps.arenaId,
        chars: [deps.chars[0], deps.chars[1]],
        boxes: deps.boxes,
        // Ta sama powierzchnia odczytu, której używa overlay klienta.
        read: deps.read,
        ...(deps.renderScale === undefined ? {} : { renderScale: deps.renderScale }),
      });
      return { view: new PipelineView(inner, deps.canvas, deps.boxes, width, height), wanted: want, note: null };
    }

    console.warn(`warstwa obrazu "pixi" niedostępna — ${why}`);
    return {
      view: new Greybox(deps.canvas, deps.content.words, deps.read),
      wanted: want,
      note: `warstwa "pixi" niedostępna, gram na grey-boxie — ${why}`,
    };
  }

  return { view: new Greybox(deps.canvas, deps.content.words, deps.read), wanted: want, note: null };
}
