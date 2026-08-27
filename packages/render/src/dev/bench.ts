// Pomiar czasu klatki — UCZCIWY, na prawdziwym GPU.
//
// Ten plik istnieje, bo poprzedni „pomiar" nim nie był. HUD zrzutu pokazywał
// `render 0.00 ms`, `0.2 fps`. Żadna z tych liczb nie mówiła nic o kodzie.
// Poniżej pięć pułapek, po jednej na każdy sposób, w jaki ten pomiar potrafił
// skłamać. Cztery ostatnie wyszły dopiero przy kolejnych przebiegach na M2 —
// każda z nich najpierw dała ładny wynik, a dopiero potem okazała się fałszem.
//
//  1. SWIFTSHADER. Poprzedni przebieg leciał na rasteryzacji programowej, więc
//     mierzył emulację, nie kod. → Chrome dostaje `--use-angle=metal`, a strona
//     RAPORTUJE `UNMASKED_RENDERER_WEBGL`, żeby nikt nie musiał wierzyć na słowo.
//
//  2. `--virtual-time-budget`. Przyspieszony zegar wirtualny zapada różnice
//     `performance.now()` do zera. → tu nie ma virtual time; strona sama odsyła
//     wynik POST-em, a narzędzie czeka na realny czas.
//
//  3. ZIARNO ZEGARA. Chrome tnie `performance.now()` do 100 µs, a cała scena
//     mieści się w ~0.2 ms. MEDIANA dowolnej konfiguracji wychodzi wtedy 0.1
//     albo 0.2 — dla każdej tak samo, więc ablacja daje same zera. Zero z zegara
//     o ziarnie 100 µs nie znaczy „za darmo", znaczy „poniżej rozdzielczości
//     przyrządu". → etapy liczymy ze ŚREDNIEJ: kwantyzacja o stałym kroku działa
//     jak dither nieskorelowany z czasem renderu (rAF chodzi co 16.7 ms, kwant ma
//     0.1 ms), więc średnia z N próbek jest estymatorem nieobciążonym o błędzie
//     ~kwant/√12/√N. Budżet — dla którego próg 8 ms jest 80× większy od kwantu —
//     zostaje przy medianie i p95.
//
//  4. `gl.finish()` W CIASNEJ PĘTLI NIE SYNCHRONIZUJE. Wersja mierząca etapy
//     „paczkami" (K renderów pod rząd, jeden `finish()` na końcu, wynik przez K)
//     ma świetną rozdzielczość i jest CAŁKOWICIE BŁĘDNA w tym środowisku:
//     kontrola pokazała, że cztery razy więcej pikseli „kosztuje" cztery razy
//     mniej. Praca GPU nie była wliczana. Metoda wyleciała — został pomiar
//     w tempie vsync, gdzie każdą klatkę oddziela realny oddech pętli zdarzeń.
//
//  5. DRYF MASZYNY. Ta sama konfiguracja mierzona na początku przebiegu dała
//     0.066 ms, a 25 s później 0.238 ms — 3.6×. Każde porównanie BLOKOWE
//     („najpierw konfiguracja A przez 200 klatek, potem B") mierzy w takich
//     warunkach głównie moment przebiegu. → wszystkie konfiguracje, łącznie
//     z kontrolną, są PRZEPLATANE klatka po klatce.
//
// Kontrola poprawności jest wbudowana i nie da się jej pominąć — a jej kształt
// zmieniał się dwa razy, bo dwa razy okazała się mierzyć co innego, niż miała.
// Aktualna postać jest w punkcie 6. Jeżeli kontrola nie przejdzie, raport sam
// unieważnia rozbicie na etapy, zamiast czekać, aż ktoś się domyśli.
//
//  6. KONTROLA PRZEZ POWTÓRZENIE PRZEBIEGU NIE DZIAŁA NA TYM GPU. To jest
//     zmierzone, nie wywnioskowane, i kosztowało dwa przebiegi.
//
//     Wersja pierwsza: `pipeline.render()` dwa razy pod rząd. Dawała 1.87×,
//     dopóki nie doszedł post — wtedy spadła do **1.46×**, bo drugie `render()`
//     czyści render target i ekran, więc wynik pierwszego przebiegu nie ma
//     czytelnika i sterownik ma prawo pominąć go w całości.
//     Wersja druga: scena dokładana do TEGO SAMEGO, NIEWYCZYSZCZONEGO celu.
//     Wynik był jeszcze gorszy — drugi przebieg kosztował **0.46 ms zamiast
//     4.65 ms**, czyli 10 % tego, ile kosztuje scena, i to przy draw callach
//     policzonych osobno: 8 → 12, czyli drugi przebieg NAPRAWDĘ poszedł.
//     Bez tego licznika „dubel nic nie kosztuje" dałoby się przeczytać jako
//     „drugi przebieg nie został wysłany", a to są dwie różne diagnozy.
//
//     Wniosek jest o sprzęcie, nie o pomiarze: Apple rasteryzuje kafelkowo
//     i usuwa wypełnienie przykryte nieprzezroczystą geometrią. Tło jest jednym
//     nieprzezroczystym quadem na cały kadr, więc drugi taki quad unieważnia
//     pracę pierwszego, niezależnie od tego, czy ktoś ją wyczyścił. Ta sama
//     własność stoi za `anomaliaPodlogi` (wyłączenie podłogi PODNOSI czas GPU).
//     Żadna kontrola oparta na „narysuj to samo dwa razy" nie ma tu prawa
//     zadziałać i nie ma sensu jej naprawiać.
//
//     KONTROLA, KTÓRA DZIAŁA, mierzy coś, czego wyeliminować się nie da:
//     LICZBĘ PIKSELI. Klatka jest mierzona przy trzech rozdzielczościach
//     wewnętrznych (renderScale 0.5 / 0.707 / 1.0, czyli 1× : 2× : 4× pikseli).
//     Piksela, który musi zostać zacieniowany, nie da się pominąć, więc pomiar
//     widzący pracę GPU MUSI dać koszt liniowy w liczbie pikseli. Kontrola
//     dopasowuje prostą do skrajnych punktów i sprawdza, czy punkt środkowy na
//     niej leży — zegar ślepy na GPU dałby trzy razy to samo, a więc nachylenie
//     zero. To jest przewidywanie o wartości, nie próg wzięty z palca.
//
// Ablacja warstw jest zgodna z 05-RENDER §7 („warstwy wyłączane pojedynczo").

import { createScene, TICK_MS } from './scene.ts';
import { botInput } from './bot.ts';
import type { LayerName } from '../pipeline.ts';
import { POST_ALL, PostStage } from '../post/index.ts';

/** Klatki rozgrzewkowe: kompilacja shaderów, pierwsze użycie buforów, JIT. */
const WARMUP = 240;
/** Klatki przebiegu budżetowego. Co druga jest domknięta `gl.finish()`, więc
 *  próbek budżetowanych jest połowa — 650, czyli powyżej wymaganych 600. */
const FULL_SAMPLES = 1300;
/**
 * Próbek na konfigurację ablacyjną W JEDNEJ RUNDZIE. Rund jest `ABLATION_ROUNDS`,
 * więc łącznie na konfigurację przypada iloczyn.
 *
 * DLACZEGO RUND JEST WIĘCEJ NIŻ JEDNA — to jest poprawka po przebiegu, który
 * dał wynik NIEMOŻLIWY: pięć konfiguracji z JEDNYM włączonym etapem postu
 * wyszło TAŃSZYCH od konfiguracji bez ani jednego etapu, i to „istotnie",
 * bo błąd standardowy liczony wewnątrz bloku wynosił 0.03 ms, a różnice
 * −0.06 do −0.15 ms. Włączenie etapu nie może zmniejszyć pracy GPU, więc
 * błędem był POMIAR: przy jednej rundzie każda konfiguracja ma dokładnie jedną
 * pozycję w przebiegu, a błąd standardowy z próbek wewnątrz bloku nie widzi
 * NICZEGO, co zmienia się między blokami. Przy pięciu przeplecionych rundach
 * każda konfiguracja odwiedza pięć różnych momentów przebiegu, a rozrzut
 * między nimi wchodzi do odchylenia standardowego — czyli do błędu, który
 * potem rozstrzyga, co jest wynikiem, a co szumem.
 */
const ABLATION_SAMPLES = 60;
const ABLATION_ROUNDS = 5;
/** Klatek na rozgrzanie konfiguracji przed liczeniem próbek w bloku. */
const ABLATION_WARM = 18;
/** Próbek po obu stronach przebudowy render targetu. */
const CHURN_SAMPLES = 200;

const BUDGET_MS = 8;

type Config = {
  name: string;
  /** warstwy WYŁĄCZONE w tej konfiguracji */
  off: LayerName[];
  /** ile razy scena leci do render targetu w jednej klatce (kontrola = 2) */
  passes: number;
  /** maska etapów post-processingu; brak = wszystkie */
  post?: number;
  /** odczep bufora tła (refrakcja kryształu); brak = wyłączony */
  refract?: boolean;
  /**
   * Wymuszona aberracja w pikselach. Bez niej etap aberracji byłby mierzony
   * przy wartości 0 — czyli mierzylibyśmy gałąź, która w shaderze się NIE
   * wykonuje, i wyszłoby „aberracja kosztuje zero", co byłoby nieprawdą
   * o efekcie, a prawdą tylko o tej jednej klatce bez trafienia.
   */
  aberr?: number;
};

/** Aberracja w chwili trafienia: §5 mówi „impuls do 3 px". */
const ABERR_PX = 3;

const CONFIGS: Config[] = [
  { name: 'pelna', off: [], passes: 1, aberr: ABERR_PX },
  { name: 'bez_tla', off: ['bg'], passes: 1, aberr: ABERR_PX },
  { name: 'bez_podlogi', off: ['far'], passes: 1, aberr: ABERR_PX },
  { name: 'bez_postaci', off: ['scene'], passes: 1, aberr: ABERR_PX },
  // Cząstki i światła są ZDARZENIOWE: bot ląduje cios mniej więcej co 145
  // klatek, a iskry żyją ~0.4 s. Ich koszt jest więc uśredniony po klatkach
  // z efektem i bez niego — i tak ma być, bo to jest koszt W PRAWDZIWEJ WALCE,
  // a nie koszt najgorszej klatki.
  { name: 'bez_czastek', off: ['fx'], passes: 1, aberr: ABERR_PX },
  { name: 'bez_swiatel', off: ['light'], passes: 1, aberr: ABERR_PX },
  { name: 'pusta', off: ['bg', 'far', 'scene', 'fx', 'light'], passes: 1, post: 0 },
  // KONTROLA — scena dołożona DRUGI RAZ do niewyczyszczonego celu, patrz pkt 6
  { name: 'dubel', off: [], passes: 2, aberr: ABERR_PX },

  // --- ETAPY POSTU ---------------------------------------------------------
  // Baza (`bez_postu`) to pełna scena z compositem BEZ ani jednego etapu —
  // czyli dokładnie ten sam blit, który był tu przed powstaniem `post/`.
  // Koszt etapu = jego konfiguracja minus baza. Każdy etap mierzony OSOBNO,
  // bo w jednym shaderze różnią się wyłącznie gałęzią, a gałąź sterowana
  // uniformem jest koherentna — mierzy się dokładnie ścieżkę wykonaną.
  { name: 'bez_postu', off: [], passes: 1, post: 0 },
  { name: 'post_bloom', off: [], passes: 1, post: PostStage.Bloom },
  { name: 'post_grading', off: [], passes: 1, post: PostStage.Grading },
  { name: 'post_aberracja', off: [], passes: 1, post: PostStage.Aberration, aberr: ABERR_PX },
  { name: 'post_ziarno', off: [], passes: 1, post: PostStage.Grain },
  { name: 'post_winieta', off: [], passes: 1, post: PostStage.Vignette },

  // --- ODCZEP BUFORA TŁA (refrakcja kryształu, 05-RENDER §3) ---------------
  // Mierzymy KOSZT SAMEGO ODCZEPU: klatka rozbita na dwie fazy plus kopia tła
  // w połowie rozdzielczości. Nie wymaga postaci z materiałem crystal —
  // i dobrze, bo to jest właśnie ten koszt, który płaci potok, zanim ktokolwiek
  // przez ten bufor spojrzy.
  { name: 'refrakcja', off: [], passes: 1, refract: true, aberr: ABERR_PX },
];

const ALL_LAYERS: LayerName[] = ['bg', 'far', 'scene', 'fx', 'light'];

/**
 * Deterministyczna permutacja konfiguracji na rundę.
 *
 * Praca GPU jest potokowa: polecenia klatki N potrafią wykonać się wtedy, gdy
 * CPU nagrywa już klatkę N+1, więc zapytanie czasowe klatki N+1 łapie ogon
 * poprzedniej. Przy STAŁEJ kolejności konfiguracji ten ogon jest zawsze ten sam
 * i wchodzi w wynik jako obciążenie systematyczne — konfiguracja stojąca po
 * najdroższej wychodzi droższa, niż jest. Tasowanie sprawia, że każda
 * konfiguracja sąsiaduje ze wszystkimi po równo i ogon się uśrednia.
 */
function roundOrder(round: number): Config[] {
  const a = CONFIGS.slice();
  let s = (round * 2654435761) >>> 0 || 1;
  const rnd = (): number => {
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    return s / 4294967296;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const ai = a[i];
    const aj = a[j];
    if (ai === undefined || aj === undefined) continue;
    a[i] = aj;
    a[j] = ai;
  }
  return a;
}

// ---------------------------------------------------------------------------
// Statystyka
// ---------------------------------------------------------------------------

type Series = {
  n: number;
  /** ŚREDNIA — to ona przebija kwantyzację zegara, patrz pkt 3 w nagłówku. */
  mean: number;
  /** Błąd standardowy średniej. Różnica mniejsza od 2× SE nie jest wynikiem. */
  se: number;
  median: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
};

function stat(values: number[]): Series {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, se: 0, median: 0, p95: 0, p99: 0, min: 0, max: 0 };
  const v = values.slice().sort((a, b) => a - b);
  const at = (q: number): number => v[Math.min(n - 1, Math.floor(n * q))] ?? 0;
  let sum = 0;
  for (const x of v) sum += x;
  const mean = sum / n;
  let sq = 0;
  for (const x of v) sq += (x - mean) * (x - mean);
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  return {
    n,
    mean,
    se: n > 1 ? sd / Math.sqrt(n) : 0,
    median: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    min: v[0] ?? 0,
    max: v[n - 1] ?? 0,
  };
}

/** Zaokrąglenie do mikrosekund — trzy miejsca po przecinku w ms. */
function us(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function brief(s: Series): { n: number; mean: number; se: number; median: number; p95: number; max: number } {
  return { n: s.n, mean: us(s.mean), se: us(s.se), median: us(s.median), p95: us(s.p95), max: us(s.max) };
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

/**
 * Empiryczne ZIARNO zegara — najmniejsza niezerowa różnica dwóch kolejnych
 * `performance.now()`. Bez tej liczby w raporcie „0.00 ms" znowu wyglądałoby
 * jak wynik, a nie jak brak rozdzielczości.
 */
function timerGranularityMs(): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 300000; i++) {
    const a = performance.now();
    const b = performance.now();
    const d = b - a;
    if (d > 0 && d < best) best = d;
  }
  return Number.isFinite(best) ? best : 0;
}

// ---------------------------------------------------------------------------
// Zegar GPU — pomiar niezależny od zegara ściennego i od dryfu CPU
// ---------------------------------------------------------------------------

/**
 * `EXT_disjoint_timer_query_webgl2` mierzy NANOSEKUNDY GPU, więc nie dotyczy go
 * ani ziarno `performance.now()`, ani dryf maszyny. Wynik przychodzi jednak
 * asynchronicznie — zapytania zbieramy do kolejki i odczytujemy w kolejnych
 * klatkach, nigdy nie czekając w miejscu (czekanie zmieniłoby to, co mierzymy).
 */
class GpuClock {
  readonly available: boolean;
  readonly samples = new Map<string, number[]>();
  private readonly ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private readonly pending: { q: WebGLQuery; cfg: string }[] = [];
  private open = false;
  disjoint = 0;

  constructor(private readonly gl: WebGL2RenderingContext | undefined) {
    this.ext =
      gl === undefined
        ? null
        : (gl.getExtension('EXT_disjoint_timer_query_webgl2') as {
            TIME_ELAPSED_EXT: number;
            GPU_DISJOINT_EXT: number;
          } | null);
    this.available = this.ext !== null && gl !== undefined;
  }

  begin(): void {
    if (this.gl === undefined || this.ext === null || this.open) return;
    const q = this.gl.createQuery();
    if (q === null) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.current = q;
    this.open = true;
  }

  private current: WebGLQuery | null = null;

  end(cfg: string): void {
    if (this.gl === undefined || this.ext === null || !this.open || this.current === null) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push({ q: this.current, cfg });
    this.current = null;
    this.open = false;
  }

  /** Odczyt gotowych zapytań. Wołane raz na klatkę, nigdy nie blokuje. */
  drain(): void {
    const gl = this.gl;
    const ext = this.ext;
    if (gl === undefined || ext === null) return;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT) === true) {
      // Sterownik przerwał pomiar — wszystko, co w locie, jest śmieciem.
      this.disjoint++;
      for (const p of this.pending) gl.deleteQuery(p.q);
      this.pending.length = 0;
      return;
    }
    while (this.pending.length > 0) {
      const head = this.pending[0];
      if (head === undefined) break;
      if (gl.getQueryParameter(head.q, gl.QUERY_RESULT_AVAILABLE) !== true) break;
      const ns = gl.getQueryParameter(head.q, gl.QUERY_RESULT) as number;
      gl.deleteQuery(head.q);
      this.pending.shift();
      let bucket = this.samples.get(head.cfg);
      if (bucket === undefined) {
        bucket = [];
        this.samples.set(head.cfg, bucket);
      }
      bucket.push(ns / 1e6);
    }
  }

  stat(cfg: string): Series {
    return stat(this.samples.get(cfg) ?? []);
  }
}

// ---------------------------------------------------------------------------
// Instrumentacja
// ---------------------------------------------------------------------------

/** Licznik draw calli — instrumentacja kontekstu WYŁĄCZNIE na czas pomiaru. */
function installDrawCounter(gl: WebGL2RenderingContext): { read(): number; restore(): void } {
  let calls = 0;
  const orig = {
    drawElements: gl.drawElements.bind(gl),
    drawArrays: gl.drawArrays.bind(gl),
    drawElementsInstanced: gl.drawElementsInstanced.bind(gl),
    drawArraysInstanced: gl.drawArraysInstanced.bind(gl),
  };
  const g = gl as unknown as Record<string, unknown>;
  for (const key of Object.keys(orig) as (keyof typeof orig)[]) {
    g[key] = (...a: unknown[]): void => {
      calls++;
      (orig[key] as (...x: unknown[]) => void)(...a);
    };
  }
  return {
    read(): number {
      const v = calls;
      calls = 0;
      return v;
    },
    restore(): void {
      Object.assign(g, orig);
    },
  };
}

function gpuName(gl: WebGL2RenderingContext | undefined): { renderer: string; version: string } {
  if (gl === undefined) return { renderer: 'BRAK KONTEKSTU', version: '' };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    renderer: ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '(brak rozszerzenia)',
    version: String(gl.getParameter(gl.VERSION)),
  };
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const out = document.getElementById('out') as HTMLElement;
  const say = (t: string): void => {
    out.textContent = t;
  };

  const q = new URLSearchParams(location.search);
  const width = Number(q.get('w') ?? 1280);
  const height = Number(q.get('h') ?? 720);

  say('mierzę ziarno zegara…');
  const granularity = timerGranularityMs();

  say('buduję scenę…');
  const scene = await createScene({ canvas, width, height, renderScale: 1 });
  const view = scene.view;
  const { pipeline } = view;
  const gl = pipeline.gl;
  const gpu = gpuName(gl);
  const clock = new GpuClock(gl);

  // Krok symulacji jest STAŁY i równy jednemu tickowi na klatkę pomiaru —
  // inaczej ablacja porównywałaby przebiegi o różnej liczbie ticków.
  const stepOnce = (): number =>
    scene.advance(
      TICK_MS,
      (f) => botInput(f, 0),
      (f) => botInput(f, 1),
    );

  const setConfig = (cfg: Config): void => {
    for (const n of ALL_LAYERS) pipeline.setLayerVisible(n, !cfg.off.includes(n));
    view.post.setStages(cfg.post ?? POST_ALL);
    // PO `setStages`, bo maska zeruje aberrację, gdy etap jest wyłączony
    view.post.setAberration(cfg.aberr ?? 0);
    pipeline.setRefraction(cfg.refract ?? false);
  };
  const FULL: Config = CONFIGS[0] as Config;

  // --- rozgrzewka -----------------------------------------------------------
  say(`rozgrzewka ${WARMUP} klatek na ${gpu.renderer}…`);
  // Rozgrzewka MUSI przejść przez wszystkie konfiguracje postu, bo każda
  // kompiluje inną ścieżkę shadera dopiero przy pierwszym użyciu. Bez tego
  // pierwsza mierzona klatka etapu zawierałaby kompilację, a nie etap.
  for (let i = 0; i < WARMUP; i++) {
    const alpha = stepOnce();
    view.update(scene.state, alpha);
    const cfg = CONFIGS[i % CONFIGS.length];
    if (cfg !== undefined) setConfig(cfg);
    pipeline.render(true, cfg?.passes ?? 1);
    if (i % 30 === 0) await nextFrame();
  }
  setConfig(FULL);

  // --- draw calle -----------------------------------------------------------
  let drawCalls = 0;
  let drawCallsDubel = 0;
  if (gl !== undefined) {
    const counter = installDrawCounter(gl);
    view.update(scene.state, 0);
    pipeline.render(true);
    drawCalls = counter.read();
    // Ten sam licznik dla konfiguracji kontrolnej. Bez tej liczby „dubel nic
    // nie kosztuje" da się przeczytać na dwa sposoby: „drugi przebieg nie
    // poszedł" albo „poszedł i nic nie kosztował". To są zupełnie różne rzeczy
    // i tylko jedna z nich mówi coś o GPU.
    pipeline.render(true, 2);
    drawCallsDubel = counter.read();
    counter.restore();
  }

  // --- [A] BUDŻET: pętla w tempie vsync -------------------------------------
  const full: number[] = [];
  const fullNoSync: number[] = [];
  const frameGap: number[] = [];
  setConfig(FULL);
  let prev = performance.now();
  for (let i = 0; i < FULL_SAMPLES; i++) {
    const now = await nextFrame();
    frameGap.push(now - prev);
    prev = now;
    clock.drain();

    const alpha = stepOnce();
    view.update(scene.state, alpha);
    // Budżet mierzymy w NAJDROŻSZYM stanie kadru: aberracja w chwili
    // trafienia. Klatka bez trafienia jest tańsza, a budżet ma pokrywać
    // najgorszy przypadek, nie średnią.
    view.post.setAberration(ABERR_PX);

    // Zegar GPU obejmuje KAŻDĄ klatkę budżetową — to z niego bierze się werdykt.
    clock.begin();
    // Co drugą klatkę mierzymy bez domknięcia — po to, żeby różnica
    // „CPU submit" vs „pełna klatka" była w raporcie liczbą, a nie tezą.
    if ((i & 1) === 0) full.push(pipeline.render(true));
    else fullNoSync.push(pipeline.render(false));
    clock.end('budzet');

    if (i % 130 === 0) say(`[A] budżet ${i}/${FULL_SAMPLES}…`);
  }
  for (let i = 0; i < 30; i++) {
    await nextFrame();
    clock.drain();
  }
  const fullS = stat(full);
  const fullGpu = clock.stat('budzet');

  // --- [B] ETAPY: ablacja BLOKOWA na zegarze GPU -----------------------------
  //
  // Blokowa, nie przepleciona — i to jest zmiana wobec pierwotnego zamiaru,
  // podyktowana pomiarem. Przeplot był konieczny, dopóki mierzył zegar ścienny
  // (dryf maszyny, pkt 5). Zegar GPU dryfu nie ma, a przeplot wprowadza własne
  // obciążenie: między tanimi konfiguracjami GPU stoi bezczynnie, więc pełna
  // scena wychodzi 3.55 ms zamiast 4.7 ms mierzonych pod ciągłym obciążeniem
  // w [A] i [C]. Gra rysuje pełną scenę KAŻDĄ klatkę, więc bloki są tu bliższe
  // prawdzie. Kolejność bloków jest tasowana, a każdy blok ma własną rozgrzewkę.
  say('[B] etapy — ablacja…');
  const wall = new Map<string, number[]>();
  for (const c of CONFIGS) wall.set(c.name, []);
  for (let round = 1; round <= ABLATION_ROUNDS; round++)
  for (const cfg of roundOrder(round)) {
    for (let i = 0; i < ABLATION_WARM; i++) {
      await nextFrame();
      clock.drain();
      const alpha = stepOnce();
      view.update(scene.state, alpha);
      setConfig(cfg);
      pipeline.render(true, cfg.passes);
    }
    for (let i = 0; i < ABLATION_SAMPLES; i++) {
      await nextFrame();
      clock.drain();
      const alpha = stepOnce();
      // `update()` nadpisuje aberrację wartością z `Feel`, więc konfigurację
      // trzeba nałożyć PO nim — inaczej mierzylibyśmy stan przypadkowy.
      view.update(scene.state, alpha);
      setConfig(cfg);

      // Jeden odczyt zegara na CAŁĄ mierzoną klatkę (przy `dubel` — na oba
      // przebiegi), żeby kwantyzacja weszła raz, a nie raz na przebieg.
      clock.begin();
      const t0 = performance.now();
      pipeline.render(true, cfg.passes);
      const dt = performance.now() - t0;
      clock.end(cfg.name);

      wall.get(cfg.name)?.push(dt);
    }
    say(`[B] etapy — runda ${round}, ${cfg.name} gotowe`);
  }
  setConfig(FULL);
  for (let i = 0; i < 30; i++) {
    await nextFrame();
    clock.drain();
  }

  const W = (name: string): Series => stat(wall.get(name) ?? []);
  const pelna = W('pelna');
  const dubel = W('dubel');

  // KONTROLA. `dubel` dokłada JEDNĄ scenę do niewyczyszczonego render targetu,
  // więc przyrost musi być bliski kosztowi samej sceny, a ten znamy niezależnie:
  // to `pelna − pusta` (pusta = czyszczenie + composite, bez ani jednej warstwy).
  // Przewidywanie o WARTOŚCI, nie nierówność o progu wziętym z palca.
  const ratioWall = pelna.mean > 0 ? dubel.mean / pelna.mean : 0;
  const ratioGpu = clock.stat('pelna').mean > 0 ? clock.stat('dubel').mean / clock.stat('pelna').mean : 0;

  // Przewidywana wartość przyrostu to koszt SAMEJ sceny, a ten wychodzi
  // z pary `bez_postu` (scena + composite bez etapów) i `pusta` (sam composite
  // bez etapów). Różnica tych dwóch to warstwy i nic poza nimi — dlatego nie
  // bierzemy `pelna − pusta`, bo tamto niosłoby jeszcze koszt postu.
  const przyrostGpu = clock.stat('dubel').mean - clock.stat('pelna').mean;
  const scenaGpu = clock.stat('bez_postu').mean - clock.stat('pusta').mean;
  const trafnoscGpu = scenaGpu > 0 ? przyrostGpu / scenaGpu : 0;
  const przyrostWall = dubel.mean - pelna.mean;
  const scenaWall = W('bez_postu').mean - W('pusta').mean;
  const trafnoscWall = scenaWall > 0 ? przyrostWall / scenaWall : 0;

  // Powtórzenie przebiegu NIE JEST już kontrolą — patrz pkt 6 nagłówka.
  // Zostaje w raporcie jako obserwacja o SPRZĘCIE i jest liczone niżej.
  const inBand = (v: number): boolean => v >= 0.75 && v <= 1.25;
  const powtorzenieDziala = inBand(trafnoscGpu);
  const wallUsable = inBand(trafnoscWall);

  // `gpuUsable` rozstrzyga się dopiero po [C], bo to tam siedzi kontrola
  // liniowości w liczbie pikseli. Do tego czasu zbieramy same liczby.
  let gpuUsable = false;

  /** Koszt etapu = średnia(pełna) − średnia(pełna bez etapu). */
  const stageWall = (name: string): number => us(pelna.mean - W(name).mean);
  const stageSe = (name: string): number => us(Math.sqrt(pelna.se ** 2 + W(name).se ** 2));
  const stageGpu = (name: string): number | null =>
    gpuUsable ? us(clock.stat('pelna').mean - clock.stat(name).mean) : null;

  /** Koszt JEDNEGO etapu postu ponad composite bez etapów. */
  const postStage = (name: string): number => us(clock.stat(name).mean - clock.stat('bez_postu').mean);
  /**
   * Niepewność tej różnicy. BEZ NIEJ liczby etapów postu są nie do odczytania:
   * większość z nich to jedna gałąź w shaderze pełnoekranowym i różnica bywa
   * mniejsza od szumu. Etap, którego koszt nie przekracza 2× SE, trzeba
   * raportować jako „poniżej rozdzielczości", a nie jako zmierzone zero.
   */
  const postStageSe = (name: string): number =>
    us(Math.sqrt(clock.stat(name).se ** 2 + clock.stat('bez_postu').se ** 2));
  /**
   * Etap jest ROZSTRZYGNIĘTY tylko wtedy, gdy wychodzi DODATNI i przekracza
   * 2× SE. Wartość bezwzględna nie wystarcza: włączenie etapu nie może
   * zmniejszyć pracy GPU, więc „istotnie ujemny" nie jest wynikiem o etapie —
   * jest wynikiem o pomiarze. Pierwsza wersja tej reguły brała `Math.abs` i
   * oznaczała gradingowi −0.218 ms jako rozstrzygnięte.
   */
  const postStageRozstrzygalny = (name: string): boolean =>
    clock.stat(name).mean - clock.stat('bez_postu').mean > 2 * postStageSeRaw(name);
  const postStageSeRaw = (name: string): number =>
    Math.sqrt(clock.stat(name).se ** 2 + clock.stat('bez_postu').se ** 2);
  /**
   * EMPIRYCZNA PODŁOGA SZUMU. Każdy ujemny koszt etapu jest niemożliwy, więc
   * jego wartość bezwzględna jest dolnym oszacowaniem błędu systematycznego
   * między blokami — a ten jest większy od błędu standardowego liczonego
   * z próbek. Liczba mówi wprost: różnic MNIEJSZYCH od niej nie wolno czytać.
   */
  const podlogaSzumu = (): number =>
    Math.max(
      0,
      ...['post_bloom', 'post_grading', 'post_aberracja', 'post_ziarno', 'post_winieta'].map((n) =>
        Math.max(0, clock.stat('bez_postu').mean - clock.stat(n).mean),
      ),
    );

  // --- [C] czy `renderScale` naprawdę jest dźwignią? -------------------------
  //
  // 05-RENDER §2 stawia `renderScale` jako PIERWSZE narzędzie przy spadku
  // klatek — przed wyłączaniem efektów. Skoro scena okazała się związana
  // wypełnianiem (tło to ~45 oktaw szumu na piksel), obniżenie rozdzielczości
  // wewnętrznej do 0.5 powinno ściąć czas GPU blisko czterokrotnie. Mierzymy to
  // zegarem GPU, bo tylko on jest odporny na dryf maszyny.
  say('[C] dźwignia renderScale…');
  const scaleGpu = async (scale: number, tag: string): Promise<Series> => {
    pipeline.setRenderScale(scale);
    for (let i = 0; i < 30; i++) {
      await nextFrame();
      clock.drain();
      pipeline.render(true);
    }
    for (let i = 0; i < CHURN_SAMPLES; i++) {
      await nextFrame();
      clock.drain();
      const alpha = stepOnce();
      view.update(scene.state, alpha);
      view.post.setAberration(ABERR_PX);
      clock.begin();
      pipeline.render(true);
      clock.end(tag);
    }
    for (let i = 0; i < 30; i++) {
      await nextFrame();
      clock.drain();
    }
    return clock.stat(tag);
  };
  const atFull = await scaleGpu(1, 'skala10');
  // Punkt ŚRODKOWY: 1/√2 daje dokładnie połowę pikseli pełnego kadru, czyli
  // środek między 0.5 a 1.0 W LICZBIE PIKSELI, a nie w skali. To jest ten
  // punkt, który rozstrzyga o liniowości — i o tym, czy pomiar w ogóle widzi
  // pracę wypełniania.
  const atMid = await scaleGpu(Math.SQRT1_2, 'skala07');
  const atHalf = await scaleGpu(0.5, 'skala05');
  pipeline.setRenderScale(1);

  // --- KONTROLA: koszt musi być liniowy w liczbie pikseli -------------------
  const px = (scale: number): number =>
    Math.max(1, Math.round(width * scale)) * Math.max(1, Math.round(height * scale));
  const pFull = px(1);
  const pMid = px(Math.SQRT1_2);
  const pHalf = px(0.5);
  // prosta przez punkty skrajne: koszt = staly + nachylenie * piksele
  const nachylenie = (atFull.mean - atHalf.mean) / (pFull - pHalf);
  const staly = atHalf.mean - nachylenie * pHalf;
  const midOczekiwany = staly + nachylenie * pMid;
  const midResztaWzgl = midOczekiwany > 0 ? Math.abs(atMid.mean - midOczekiwany) / midOczekiwany : 1;
  // Nachylenie musi być DODATNIE i istotne: 4× pikseli ma dać co najmniej
  // dwukrotność. Zegar ślepy na GPU dałby nachylenie zero.
  const wzrostZPikseli = atHalf.mean > 0 ? atFull.mean / atHalf.mean : 0;
  const pomiarWidziGpu = clock.available && wzrostZPikseli >= 2.0 && midResztaWzgl <= 0.15;
  gpuUsable = pomiarWidziGpu && clock.stat('pelna').n >= 50;

  const result = {
    gpu: gpu.renderer,
    webgl: gpu.version,
    // Bez tej liczby żadna inna z tego raportu nie znaczy tego, co się wydaje.
    ziarnoZegaraMs: us(granularity),
    budzetMs: BUDGET_MS,
    // WERDYKT IDZIE Z ZEGARA GPU, nie ze ściennego. Powód w pkt 4 nagłówka:
    // `gl.finish()` w tym środowisku nie synchronizuje, więc zegar ścienny
    // pokazuje sam koszt składania poleceń po stronie CPU (~0.2 ms) i milczy
    // o tym, co robi GPU (~3.5 ms). Werdykt z zegara ściennego byłby
    // powtórzeniem błędu, przez który poprzedni pomiar pokazywał 0.00 ms.
    mieściSieWBudzecie: fullGpu.n > 0 ? fullGpu.p95 <= BUDGET_MS : null,
    zapasDoBudzetu: fullGpu.p95 > 0 ? Math.round((BUDGET_MS / fullGpu.p95) * 10) / 10 : null,
    rozmiar: {
      css: [width, height],
      wewnetrzny: [pipeline.internalWidth, pipeline.internalHeight],
      renderScale: pipeline.renderScale,
    },
    scena: {
      arena: view.arenaName,
      postacie: view.actors.map((a) => ({ nazwa: a.name, kosci: a.skel.count, tris: a.view.triangleCount })),
      drawCalls,
    },

    // [A] — to jest liczba, którą porównujemy z budżetem 8 ms
    budzet: {
      metoda: `vsync, ${FULL_SAMPLES} klatek pełnej sceny; zegar GPU na każdej, gl.finish() co drugiej`,
      // TO JEST LICZBA BUDŻETOWA — nanosekundy GPU, N ≥ 600
      czasGpu: brief(fullGpu),
      renderSync: brief(fullS),
      renderCpuOnly: brief(stat(fullNoSync)),
      rafGap: brief(stat(frameGap)),
      uwagaOZiarnie: `pojedyncza próbka jest wielokrotnością ${us(granularity)} ms; budżet 8 ms jest ${Math.round(BUDGET_MS / granularity)}× większy od kwantu, więc werdykt budżetowy jest odporny na ziarno`,
    },

    // [B] — rozbicie na etapy. Liczby są ŚREDNIMI, patrz pkt 3 w nagłówku.
    etapy: {
      metoda: `ablacja blokowa na zegarze GPU, tempo vsync, ${ABLATION_ROUNDS} przeplecionych rund po ${ABLATION_WARM} klatek rozgrzewki + ${ABLATION_SAMPLES} próbek`,
      kontrola: {
        opis:
          'koszt klatki musi być LINIOWY w liczbie pikseli (renderScale 0.5 / 0.707 / 1.0 = 1× : 2× : 4×). ' +
          'Piksela, który musi zostać zacieniowany, sterownik nie może pominąć.',
        pikseli: { skala05: pHalf, skala07: pMid, skala10: pFull },
        czasMs: { skala05: us(atHalf.mean), skala07: us(atMid.mean), skala10: us(atFull.mean) },
        // punkt środkowy przewidziany z prostej przez punkty skrajne
        skala07OczekiwaneMs: us(midOczekiwany),
        skala07ResztaWzgl: Math.round(midResztaWzgl * 1000) / 1000,
        wzrost4xPikseli: Math.round(wzrostZPikseli * 100) / 100,
        kosztStalyMs: us(staly),
        msNaMegapiksel: us(nachylenie * 1e6),
        zegarGpuWiarygodny: gpuUsable,
        probekGpu: clock.stat('pelna').n,
        disjointow: clock.disjoint,
      },
      // OBSERWACJA O SPRZĘCIE, nie kontrola — patrz pkt 6 nagłówka.
      // Zostawiona w raporcie, bo tłumaczy `anomaliaPodlogi` i bo bez niej
      // ktoś kiedyś znowu spróbuje zbudować kontrolę na powtórzeniu przebiegu.
      kontrolaPowtorzenia: {
        opis:
          'scena dołożona DRUGI RAZ do niewyczyszczonego celu; gdyby GPU nie eliminowało ' +
          'przykrytego wypełnienia, przyrost byłby równy kosztowi sceny',
        przyrostGpuMs: us(przyrostGpu),
        kosztScenyGpuMs: us(scenaGpu),
        trafnoscGpu: Math.round(trafnoscGpu * 100) / 100,
        trafnoscZegarScienny: Math.round(trafnoscWall * 100) / 100,
        stosunekZegarScienny: Math.round(ratioWall * 100) / 100,
        stosunekZegarGpu: Math.round(ratioGpu * 100) / 100,
        drawCallePelna: drawCalls,
        drawCalleDubel: drawCallsDubel,
        dziala: powtorzenieDziala,
        wniosek:
          powtorzenieDziala
            ? 'powtórzenie przebiegu kosztuje tyle, ile scena'
            : 'GPU eliminuje wypełnienie przykryte nieprzezroczystą geometrią — ' +
              'draw calle się podwoiły, koszt nie; kontrola przez powtórzenie jest tu bezużyteczna',
        zegarSciennyWiarygodny: wallUsable,
      },
      ostrzezenie: gpuUsable
        ? null
        : 'KONTROLA LINIOWOŚCI NIE PRZESZŁA — rozbicie na etapy jest NIEWAŻNE, nie cytować.',
      zegarScienny: {
        klatkaPelnaMs: us(pelna.mean),
        niepewnoscMs: us(pelna.se),
        tlo: stageWall('bez_tla'),
        tloSe: stageSe('bez_tla'),
        podloga: stageWall('bez_podlogi'),
        podlogaSe: stageSe('bez_podlogi'),
        postacie: stageWall('bez_postaci'),
        postacieSe: stageSe('bez_postaci'),
        // „pusta" = czyszczenie RT + blit composite, czyli sam koszt składania
        compositeIClear: us(W('pusta').mean),
        compositeIClearSe: us(W('pusta').se),
      },
      zegarGpu: gpuUsable
        ? {
            klatkaPelnaMs: us(clock.stat('pelna').mean),
            niepewnoscMs: us(clock.stat('pelna').se),
            tlo: stageGpu('bez_tla'),
            podloga: stageGpu('bez_podlogi'),
            postacie: stageGpu('bez_postaci'),
            czastki: stageGpu('bez_czastek'),
            swiatla: stageGpu('bez_swiatel'),
            compositeIClear: us(clock.stat('pusta').mean),
            p95PelnejMs: us(clock.stat('pelna').p95),
          }
        : null,
      // Rozbicie ADDYTYWNE, liczone tak, żeby etapy sumowały się do klatki.
      // Nie używa konfiguracji `bez_podlogi`, bo ta wychodzi DROŻSZA od pełnej
      // sceny (patrz `anomaliaPodlogi` niżej) i psuje odejmowanie.
      rozbicieAddytywne: gpuUsable
        ? {
            compositeIClear: us(clock.stat('pusta').mean),
            tlo: us(clock.stat('pelna').mean - clock.stat('bez_tla').mean),
            podlogaIPostacie: us(clock.stat('bez_tla').mean - clock.stat('pusta').mean),
            zTegoPostacie: us(clock.stat('pelna').mean - clock.stat('bez_postaci').mean),
            sumaMs: us(clock.stat('pelna').mean),
          }
        : null,
      // Zmierzona anomalia, nie interpretacja: WYŁĄCZENIE podłogi PODNOSI czas
      // GPU. Podłoga jest nieprzezroczysta i zasłania dolną część kadru, więc
      // przy niej włączonej część drogiego shadera tła nie musi się policzyć.
      // Dopóki nie wiadomo, skąd dokładnie bierze się różnica, kosztu podłogi
      // NIE WOLNO podawać jako `pelna − bez_podlogi`.
      anomaliaPodlogi: gpuUsable
        ? {
            opis:
              'wyłączenie warstwy, która ZASŁANIA tło, PODNOSI czas GPU — kafelkowy rasteryzator ' +
              'nie musi liczyć drogiego shadera tła pod nieprzezroczystą geometrią',
            pelnaMs: us(clock.stat('pelna').mean),
            bezPodlogiMs: us(clock.stat('bez_podlogi').mean),
            podlogaOszczedzaMs: us(clock.stat('bez_podlogi').mean - clock.stat('pelna').mean),
            // Ten sam mechanizm dotyczy POSTACI i to jest powód, dla którego
            // `zegarGpu.postacie` potrafi wyjść ujemne. Kosztu warstwy
            // zasłaniającej NIE WOLNO podawać jako `pelna − bez_warstwy`.
            bezPostaciMs: us(clock.stat('bez_postaci').mean),
            postacieOszczedzajaMs: us(clock.stat('bez_postaci').mean - clock.stat('pelna').mean),
          }
        : null,
      // ETAPY POSTU — zmierzone, nie oszacowane. Baza to `bez_postu`: pełna
      // scena z compositem bez ani jednego etapu, czyli dokładnie ten sam blit,
      // który stał tu, zanim `post/` powstało.
      post: gpuUsable
        ? {
            metoda:
              'koszt etapu = konfiguracja z JEDNYM etapem minus `bez_postu` (pełna scena, composite bez etapów)',
            bazaBezPostuMs: us(clock.stat('bez_postu').mean),
            pelnyMs: us(clock.stat('pelna').mean - clock.stat('bez_postu').mean),
            pelnySe: us(Math.sqrt(clock.stat('pelna').se ** 2 + clock.stat('bez_postu').se ** 2)),
            bloom: postStage('post_bloom'),
            grading: postStage('post_grading'),
            aberracja: postStage('post_aberracja'),
            ziarno: postStage('post_ziarno'),
            winieta: postStage('post_winieta'),
            niepewnoscEtapuMs: {
              bloom: postStageSe('post_bloom'),
              grading: postStageSe('post_grading'),
              aberracja: postStageSe('post_aberracja'),
              ziarno: postStageSe('post_ziarno'),
              winieta: postStageSe('post_winieta'),
            },
            // Etap poniżej 2× SE NIE jest zmierzonym zerem — jest etapem
            // tańszym niż rozdzielczość przyrządu. To są dwie różne rzeczy.
            rozstrzygalny: {
              bloom: postStageRozstrzygalny('post_bloom'),
              grading: postStageRozstrzygalny('post_grading'),
              aberracja: postStageRozstrzygalny('post_aberracja'),
              ziarno: postStageRozstrzygalny('post_ziarno'),
              winieta: postStageRozstrzygalny('post_winieta'),
            },
            sumaEtapowMs: us(
              postStage('post_bloom') +
                postStage('post_grading') +
                postStage('post_aberracja') +
                postStage('post_ziarno') +
                postStage('post_winieta'),
            ),
            budzetPostuMs: us(BUDGET_MS - (clock.stat('bez_postu').mean)),
            mieściSie: clock.stat('pelna').p95 <= BUDGET_MS,
            podlogaSzumuMs: us(podlogaSzumu()),
            uwagaOSzumie:
              'ETAPY WYCHODZĄCE UJEMNIE SĄ NIEMOŻLIWE — włączenie etapu nie zmniejsza pracy GPU. ' +
              'Ich wartość bezwzględna jest empiryczną podłogą szumu (`podlogaSzumuMs`): różnic ' +
              'mniejszych od niej nie wolno czytać jako kosztu etapu. Wiarygodna jest wyłącznie ' +
              'suma całego postu (`pelnyMs` ± `pelnySe`).',
            uwagaOAberracji: `aberracja mierzona przy ${ABERR_PX} px (§5: impuls do 3 px); przy 0 px shader wchodzi w gałąź bez próbkowania i etap kosztuje ~0`,
          }
        : null,
      // ODCZEP BUFORA TŁA — koszt POTOKU, zanim jakikolwiek materiał przez ten
      // bufor spojrzy. Płaci go wyłącznie obsada, w której ktoś go czyta.
      refrakcja: gpuUsable
        ? {
            opis: 'klatka rozbita na dwie fazy + kopia warstwy tła w połowie rozdzielczości',
            dlaczegoTakDrogo:
              'rozbicie na fazy KASUJE usuwanie powierzchni przykrytych: w fazie tła nic go jeszcze ' +
              'nie zasłania, więc drogi shader tła liczy się na KAŻDYM pikselu. Ta sama oszczędność, ' +
              'którą widać w `anomaliaPodlogi`, przestaje działać. Kopia tła to mniejsza część kosztu.',
            kosztMs: us(clock.stat('refrakcja').mean - clock.stat('pelna').mean),
            niepewnoscMs: us(Math.sqrt(clock.stat('refrakcja').se ** 2 + clock.stat('pelna').se ** 2)),
            rozstrzygalny:
              Math.abs(clock.stat('refrakcja').mean - clock.stat('pelna').mean) >
              2 * Math.sqrt(clock.stat('refrakcja').se ** 2 + clock.stat('pelna').se ** 2),
          }
        : null,
      surowe: {
        scienny: Object.fromEntries(CONFIGS.map((c) => [c.name, brief(W(c.name))])),
        gpu: clock.available ? Object.fromEntries(CONFIGS.map((c) => [c.name, brief(clock.stat(c.name))])) : null,
      },
    },

    // [C] — dźwignia, po którą sięgamy PIERWSZE przy spadku klatek (§2)
    dzwigniaRenderScale: {
      opis: 'czas GPU pełnej sceny przy renderScale 1.0 i 0.5 (4× mniej pikseli)',
      skala10Ms: brief(atFull),
      skala05Ms: brief(atHalf),
      zysk: atHalf.mean > 0 ? Math.round((atFull.mean / atHalf.mean) * 100) / 100 : null,
    },
  };

  say(JSON.stringify(result, null, 2));
  (globalThis as { __bench?: unknown }).__bench = result;
  try {
    await fetch('/__result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(result),
    });
  } catch {
    /* uruchomienie z palca, bez narzędzia — wynik zostaje na stronie */
  }
}

void main();
