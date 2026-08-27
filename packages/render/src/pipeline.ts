// Szkielet potoku renderowania (05-RENDER §2).
//
// Jedna rzecz, której ten plik pilnuje ponad wszystko: SCENA JEST RYSOWANA DO
// RENDER TARGETU o rozdzielczości wewnętrznej, a dopiero on trafia na ekran.
// Dzięki temu (a) spadek klatek leczymy `renderScale`, zanim wyłączymy efekty,
// (b) post-processing jest JEDEN filtr na JEDNYM sprite'cie, a nie filtr na
// kontenerze z wieloma dziećmi (twardy zakaz z §7).
//
// Kolejność warstw jest kontraktem — indeksy dzieci odpowiadają numeracji z §2.
//
// Pomiar: `render()` mierzy czas WŁASNY (submit + rysowanie po stronie CPU),
// osobno od kroku symulacji. Metoda z aa/docs/08-WYDAJNOSC-RENDEROWANIA-2D.md §2:
// najpierw pomiar, potem optymalizacja, warstwy wyłączane pojedynczo.

import { Application, Container, RenderTexture, Sprite, TextureSource, type Renderer } from 'pixi.js';

/** Warstwy z 05-RENDER §2. `hud` jest poza RT — zawsze ostry, bez postu. */
export const LAYERS = ['bg', 'far', 'scene', 'fx', 'light', 'hud'] as const;
export type LayerName = (typeof LAYERS)[number];

/** Ile jednostek świata mieści się w pionie kadru przy zoomie 1.0. */
export const WORLD_VIEW_HEIGHT = 13.5;

/** Dzielnik rozdzielczości bufora tła dla refrakcji. 2 = 1/4 pikseli. */
const REFRACT_DIV = 2;

export type PipelineOptions = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  /** rozdzielczość wewnętrzna = ekran × renderScale (0.5–1.0) */
  renderScale?: number;
  /** tryb czytelności (05-RENDER §9) — wyłącza bloom, ziarno, aberrację, trząsanie */
  reduceEffects?: boolean;
};

export type RenderStats = {
  /** średni czas renderowania z okna pomiarowego, ms */
  renderMs: number;
  /** mediana — odporna na pojedynczy zryw, w przeciwieństwie do średniej */
  renderMedian: number;
  /** 95. percentyl — pojedyncza długa klatka jest widoczna, średnia ją ukrywa */
  renderP95: number;
  renderMax: number;
  /** pełna klatka (od RAF do RAF), ms */
  frameMs: number;
  fps: number;
  internalW: number;
  internalH: number;
  renderScale: number;
  samples: number;
};

const WINDOW = 120;

export class Pipeline {
  readonly app: Application;
  /** Korzeń rysowany DO render targetu (tło + świat). Nie leży na `app.stage`. */
  readonly root = new Container();
  /** Kontener z transformacją kamery — wszystko w jednostkach świata. */
  readonly world = new Container();
  readonly layers: Record<LayerName, Container>;

  private rt: RenderTexture;
  /**
   * BUFOR TŁA dla refrakcji screen-space (05-RENDER §3, wiersz „kryształ").
   * `undefined`, dopóki żaden materiał na scenie go nie potrzebuje — a to jest
   * większość meczów, bo dziś crystal ma tylko KHRYSOL.
   */
  private refractTex: RenderTexture | undefined;
  /** Sprite przepisujący `rt` do `refractTex` — tworzony razem z teksturą. */
  private refractBlit: Sprite | undefined;
  /**
   * Widoczność ŻĄDANA przez profilowanie (`setLayerVisible`), osobno od
   * `.visible` używanego wewnątrz klatki do rozbicia na fazy. Bez tego
   * rozdzielenia faza tła zostawiałaby wyłączone warstwy trwale wyłączone,
   * a ablacja mierzyłaby coś innego, niż prosiła.
   */
  private readonly wanted: Record<LayerName, boolean> = {
    bg: true,
    far: true,
    scene: true,
    fx: true,
    light: true,
    hud: true,
  };
  /** Domyślny composite: goły blit RT na ekran. Post go PODMIENIA (`setPost`). */
  private readonly blit: Sprite;
  private composite: Container;
  /** Przejścia pomocnicze postu (łańcuch blooma) — między sceną a stage'em. */
  private prepass: ((renderer: Renderer) => void) | undefined;
  private scale: number;
  private w: number;
  private h: number;

  reduceEffects: boolean;

  private readonly renderTimes = new Float32Array(WINDOW);
  private readonly frameTimes = new Float32Array(WINDOW);
  private cursor = 0;
  private filled = 0;
  private lastFrameAt = 0;

  private constructor(app: Application, opts: PipelineOptions) {
    this.app = app;
    this.w = opts.width;
    this.h = opts.height;
    this.scale = clampScale(opts.renderScale ?? 1);
    this.reduceEffects = opts.reduceEffects ?? false;

    const mk = (): Container => {
      const c = new Container();
      c.sortableChildren = false;
      return c;
    };
    this.layers = {
      bg: mk(),
      far: mk(),
      scene: mk(),
      fx: mk(),
      light: mk(),
      hud: mk(),
    };

    // [1] tło jest POZA transformacją kamery — shader tła sam liczy parallaks
    this.root.addChild(this.layers.bg);
    this.root.addChild(this.world);
    // [2..5] w przestrzeni świata
    this.world.addChild(this.layers.far, this.layers.scene, this.layers.fx, this.layers.light);

    // `dynamic: true` — render target ZMIENIA ROZMIAR W MIEJSCU zamiast być
    // niszczony i tworzony od nowa. Powód niżej, przy `rebuildTarget()`.
    this.rt = RenderTexture.create({
      width: Math.max(1, Math.round(this.w * this.scale)),
      height: Math.max(1, Math.round(this.h * this.scale)),
      antialias: false,
      dynamic: true,
    });
    this.rt.source.scaleMode = 'linear';

    // [6] composite: JEDEN sprite z całą sceną. Post-processing wchodzi tu jako
    // filtr — na jednym dziecku, nie na kontenerze (§7).
    this.blit = new Sprite(this.rt);
    this.blit.setSize(this.w, this.h);
    this.composite = this.blit;

    // [8] HUD nad compositem, poza postem
    app.stage.addChild(this.composite, this.layers.hud);
  }

  static async create(opts: PipelineOptions): Promise<Pipeline> {
    const app = new Application();
    // WebGL, nie WebGPU: wszystkie shadery gatunków i tła są w GLSL, a WebGL
    // jest jedynym backendem dostępnym wszędzie tam, gdzie zrzuty robi headless.
    await app.init({
      canvas: opts.canvas,
      width: opts.width,
      height: opts.height,
      preference: 'webgl',
      antialias: false,
      autoStart: false,
      resolution: 1,
      backgroundColor: 0x05070a,
      powerPreference: 'high-performance',
    });
    app.ticker.stop();
    TextureSource.defaultOptions.scaleMode = 'linear';
    return new Pipeline(app, opts);
  }

  // -------------------------------------------------------------------------
  // Rozdzielczość
  // -------------------------------------------------------------------------

  get internalWidth(): number {
    return this.rt.width;
  }
  get internalHeight(): number {
    return this.rt.height;
  }
  get width(): number {
    return this.w;
  }
  get height(): number {
    return this.h;
  }
  get renderScale(): number {
    return this.scale;
  }

  /** Piksele wewnętrzne na jednostkę świata przy zoomie 1.0. */
  get pixelsPerUnit(): number {
    return this.internalHeight / WORLD_VIEW_HEIGHT;
  }

  resize(width: number, height: number): void {
    this.w = Math.max(1, Math.round(width));
    this.h = Math.max(1, Math.round(height));
    this.app.renderer.resize(this.w, this.h);
    this.rebuildTarget();
  }

  /**
   * Zmiana rozdzielczości wewnętrznej. Wołana przy spadku klatek ZANIM
   * wyłączymy jakikolwiek efekt (§2) — utrata ostrości jest mniej szkodliwa niż
   * zniknięcie efektu niosącego informację o trafieniu.
   */
  setRenderScale(scale: number): void {
    const s = clampScale(scale);
    if (Math.abs(s - this.scale) < 0.001) return;
    this.scale = s;
    this.rebuildTarget();
  }

  /**
   * Zmiana rozmiaru render targetu — W MIEJSCU, bez tworzenia nowej tekstury.
   *
   * DLACZEGO NIE „stwórz nową, zniszcz starą" (tak było do 2026-08-25):
   * kto trzyma tę teksturę jako zasób shadera — a post trzyma ją jako
   * `uTexture` — dostawał po `destroy()` martwą grupę wiązań i pierwsza zmiana
   * rozmiaru okna wywalała potok wyjątkiem z wnętrza Pixi
   * (`BindGroup.setResource` na `resources === null`). Zgłoszenie #12 z
   * `docs/status/T5-content-ui.md`: to była JEDYNA rzecz między potokiem
   * a uczynieniem go domyślnym w kliencie, bo pierwszy resize okna kasował
   * asercję „brak wyjątków" w `npm run e2e`.
   *
   * `source.resize()` zachowuje TEN SAM obiekt tekstury i tę samą `TextureStyle`,
   * więc żaden zasób shadera nie wymaga przepięcia — a przy okazji nie ma
   * odtwarzania tekstury na GPU przy każdym drgnięciu ramki okna.
   */
  private rebuildTarget(): void {
    const iw = Math.max(1, Math.round(this.w * this.scale));
    const ih = Math.max(1, Math.round(this.h * this.scale));
    this.rt.resize(iw, ih);
    this.blit.setSize(this.w, this.h);
    if (this.refractTex !== undefined) {
      const [rw, rh] = this.refractSize();
      // W MIEJSCU, tak samo jak `rt` — shadery postaci trzymają ten zasób
      // jako `uRefract` i przepięcie byłoby powtórzeniem defektu #12.
      this.refractTex.resize(rw, rh);
      this.refractBlit?.setSize(rw, rh);
    }
    this.onResizeTargets.forEach((fn) => fn(iw, ih));
  }

  /** Rejestracja zależności od rozmiaru RT (tło, post) — wołane przy zmianie. */
  readonly onResizeTargets: Array<(w: number, h: number) => void> = [];

  // -------------------------------------------------------------------------
  // Bufor tła dla refrakcji (05-RENDER §3)
  // -------------------------------------------------------------------------

  /**
   * Włącza odczep bufora tła. Klatka rozpada się wtedy na dwie fazy:
   *
   *     [1] warstwa `bg` → render target        (tło, jeden quad na cały kadr)
   *     [2] blit render targetu → `refractTex`  (połowa rozdzielczości)
   *     [3] reszta warstw → render target, BEZ czyszczenia
   *
   * §3 mówi wprost „screen-space refraction Z BUFORA TŁA", nie z całej sceny —
   * i to jest tańsze o rząd wielkości, bo tło jest już policzone i wystarczy je
   * PRZEPISAĆ, zamiast liczyć drugi raz. Kopia idzie w połowie rozdzielczości:
   * refrakcja i tak rozmywa, a 1/4 pikseli to 1/4 kosztu.
   *
   * WŁĄCZAMY TO TYLKO WTEDY, GDY KTOŚ TEGO UŻYWA. Dziś kryształ ma jedna postać
   * z rostera (KHRYSOL), a budżet klatki jest ciasny — każda inna obsada nie ma
   * powodu płacić za odczep, którego nikt nie czyta.
   */
  setRefraction(on: boolean): void {
    if (on === (this.refractTex !== undefined)) return;
    if (on) {
      const [rw, rh] = this.refractSize();
      // `dynamic: true` z tego samego powodu, co przy `rt`: zmiana rozmiaru
      // okna ma iść W MIEJSCU, żeby shadery postaci nie dostały martwego zasobu.
      this.refractTex = RenderTexture.create({ width: rw, height: rh, antialias: false, dynamic: true });
      this.refractTex.source.scaleMode = 'linear';
      this.refractBlit = new Sprite(this.rt);
      this.refractBlit.setSize(rw, rh);
    } else {
      this.refractBlit?.destroy();
      this.refractBlit = undefined;
      this.refractTex?.destroy(true);
      this.refractTex = undefined;
    }
  }

  /** Bufor tła — `undefined`, gdy odczep jest wyłączony. */
  get refraction(): RenderTexture | undefined {
    return this.refractTex;
  }

  private refractSize(): [number, number] {
    return [
      Math.max(1, Math.round(this.internalWidth / REFRACT_DIV)),
      Math.max(1, Math.round(this.internalHeight / REFRACT_DIV)),
    ];
  }

  /**
   * Widoczność warstw na czas JEDNEJ fazy klatki. Zawsze wychodzi z `wanted`,
   * więc faza nie ma jak nadpisać tego, co ustawiło profilowanie.
   */
  private setPhase(phase: 'bg' | 'reszta' | 'all'): void {
    for (const name of LAYERS) {
      if (name === 'hud') continue;
      const want = this.wanted[name];
      this.layers[name].visible =
        phase === 'all' ? want : phase === 'bg' ? want && name === 'bg' : want && name !== 'bg';
    }
  }

  // -------------------------------------------------------------------------
  // Klatka
  // -------------------------------------------------------------------------

  /**
   * Kontekst WebGL — potrzebny WYŁĄCZNIE do `gl.finish()` w pomiarze.
   * `undefined`, gdy backend nie jest WebGL-em.
   */
  get gl(): WebGL2RenderingContext | undefined {
    return (this.app.renderer as unknown as { gl?: WebGL2RenderingContext }).gl;
  }

  /**
   * Jedno przejście: scena → RT (rozdzielczość wewnętrzna), potem stage
   * (composite + HUD) → ekran. Dwa `render()`, ani jednego więcej.
   *
   * `sync` domyka potok przez `gl.finish()`. W GRZE NIGDY tego nie robimy —
   * to zabija równoległość CPU/GPU. W POMIARZE bez tego mierzymy wyłącznie
   * czas składania poleceń po stronie CPU, a nie koszt klatki: GPU kończy
   * pracę „kiedyś później" i cały koszt shaderów znika ze statystyki.
   * To jest dokładnie ten błąd, przez który poprzedni pomiar pokazywał 0.00 ms.
   */
  render(sync = false, scenePasses = 1): number {
    const t0 = performance.now();
    const r = this.app.renderer;
    if (this.refractTex !== undefined && this.refractBlit !== undefined) {
      this.setPhase('bg');
      r.render({ container: this.root, target: this.rt, clear: true });
      r.render({ container: this.refractBlit, target: this.refractTex, clear: true });
      this.setPhase('reszta');
      r.render({ container: this.root, target: this.rt, clear: false });
      this.setPhase('all');
    } else {
      r.render({ container: this.root, target: this.rt, clear: true });
    }
    // `scenePasses > 1` ISTNIEJE WYŁĄCZNIE DLA POMIARU i nigdy nie jest używane
    // w grze: dokłada tę samą scenę do TEGO SAMEGO celu, bez czyszczenia.
    //
    // I NIE, TO TEŻ NIE JEST KONTROLA POMIARU — była nią przez jeden przebieg
    // i wypadła, bo zmierzyła coś innego, niż zakładała. Liczby są w
    // `docs/shots/bench.json` (`etapy.kontrolaPowtorzenia`): drugi przebieg
    // podwaja draw calle (8 → 12) i podnosi czas GPU o **0.169 ms przy koszcie
    // sceny 4.666 ms**, czyli o 4 %. Apple rasteryzuje kafelkowo i usuwa
    // wypełnienie przykryte nieprzezroczystą geometrią — a tło jest jednym
    // nieprzezroczystym quadem na cały kadr, więc drugi taki quad unieważnia
    // pracę pierwszego niezależnie od czyszczenia. Ta sama własność stoi za
    // `anomaliaPodlogi`: wyłączenie podłogi PODNOSI czas GPU o 0.9 ms.
    //
    // Zostaje jako OBSERWACJA O SPRZĘCIE, którą raport cytuje po to, żeby nikt
    // nie zbudował kontroli na powtórzeniu przebiegu po raz trzeci.
    for (let p = 1; p < scenePasses; p++) {
      r.render({ container: this.root, target: this.rt, clear: false });
    }
    // Post ma tu swoje MAŁE cele (łańcuch blooma w 1/4 rozdzielczości).
    // Pełnoekranowe przejście postu jest jedno i robi je composite niżej.
    this.prepass?.(r as Renderer);
    r.render({ container: this.app.stage, clear: true });
    if (sync) this.gl?.finish();
    const dt = performance.now() - t0;

    this.renderTimes[this.cursor] = dt;
    const now = t0;
    this.frameTimes[this.cursor] = this.lastFrameAt > 0 ? now - this.lastFrameAt : 0;
    this.lastFrameAt = now;
    this.cursor = (this.cursor + 1) % WINDOW;
    if (this.filled < WINDOW) this.filled++;
    return dt;
  }

  /** Statystyki z okna pomiarowego. Bez alokacji poza zwracanym obiektem. */
  stats(): RenderStats {
    const n = this.filled;
    if (n === 0) {
      return {
        renderMs: 0,
        renderMedian: 0,
        renderP95: 0,
        renderMax: 0,
        frameMs: 0,
        fps: 0,
        internalW: this.internalWidth,
        internalH: this.internalHeight,
        renderScale: this.scale,
        samples: 0,
      };
    }
    let sum = 0;
    let max = 0;
    let fsum = 0;
    let fcount = 0;
    const sorted = this.sortBuf.length === n ? this.sortBuf : (this.sortBuf = new Float32Array(n));
    for (let i = 0; i < n; i++) {
      const v = this.renderTimes[i] ?? 0;
      sorted[i] = v;
      sum += v;
      if (v > max) max = v;
      const f = this.frameTimes[i] ?? 0;
      if (f > 0) {
        fsum += f;
        fcount++;
      }
    }
    sorted.sort();
    const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0;
    const med = sorted[n >> 1] ?? 0;
    const frameMs = fcount > 0 ? fsum / fcount : 0;
    return {
      renderMs: sum / n,
      renderMedian: med,
      renderP95: p95,
      renderMax: max,
      frameMs,
      fps: frameMs > 0 ? 1000 / frameMs : 0,
      internalW: this.internalWidth,
      internalH: this.internalHeight,
      renderScale: this.scale,
      samples: n,
    };
  }

  private sortBuf = new Float32Array(0);

  resetStats(): void {
    this.cursor = 0;
    this.filled = 0;
    this.lastFrameAt = 0;
  }

  /** Render target sceny — post czyta z niego, nikt inny nie ma prawa. */
  get texture(): RenderTexture {
    return this.rt;
  }

  /**
   * Podmiana compositu na węzeł postu. `node` MUSI być pojedynczym obiektem
   * rysującym cały kadr — filtr na kontenerze z wieloma dziećmi jest zakazany
   * (§7), a osobny sprite pod filtrem kosztowałby dodatkowy blit pełnoekranowy.
   *
   * `undefined` wraca do gołego blitu (tryb bez postu, pomiar bazowy).
   */
  setPost(node: Container | undefined, prepass?: (renderer: Renderer) => void): void {
    const next = node ?? this.blit;
    if (next === this.composite) {
      this.prepass = node === undefined ? undefined : prepass;
      return;
    }
    this.app.stage.removeChild(this.composite);
    this.composite = next;
    this.app.stage.addChildAt(next, 0);
    this.prepass = node === undefined ? undefined : prepass;
  }

  /**
   * Profilowanie warstwami (§7): wyłączamy JEDNĄ warstwę i patrzymy, ile
   * ubyło. W minutę wskazuje winowajcę, zamiast tygodnia zgadywania.
   */
  setLayerVisible(name: LayerName, visible: boolean): void {
    this.wanted[name] = visible;
    this.layers[name].visible = visible;
  }

  destroy(): void {
    this.setRefraction(false);
    this.rt.destroy(true);
    this.app.destroy(true, { children: true });
  }
}

function clampScale(s: number): number {
  return s < 0.5 ? 0.5 : s > 1 ? 1 : s;
}
