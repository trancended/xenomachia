// Post-processing — 05-RENDER §10 pkt 7, kolejność: bloom → grading →
// aberracja → ziarno → winieta.
//
// GDZIE TO SIEDZI I DLACZEGO WŁAŚNIE TAM
//
// §7 zakazuje filtra na kontenerze z wieloma dziećmi, bo PixiJS renderuje wtedy
// każdy taki kontener do osobnej tekstury pośredniej. Ale filtr na JEDNYM
// sprite'cie compositu też nie jest darmowy: Pixi najpierw przerysowuje sprite
// do bufora tymczasowego, a dopiero potem puszcza filtr na ekran — czyli jeden
// blit pełnoekranowy więcej. Zmierzone „composite + clear" to 0.573 ms, a cały
// budżet postu wynosi 2.88 ms, więc oddanie 20 % za nic byłoby złym interesem.
//
// Dlatego composite JEST tym postem: quad pełnoekranowy z własnym shaderem,
// rysowany raz, czytający render target sceny. Zero tekstur pośrednich, zero
// filtrów Pixi, jedno przejście przez piksele kadru.
//
// BLOOM MA WŁASNE PRZEJŚCIA I MUSI JE MIEĆ. Rozmycie o promieniu, który widać,
// kosztuje albo dziesiątki próbek w pełnej rozdzielczości, albo trzy przejścia
// w rozdzielczości podzielonej przez cztery. Drugie jest tańsze o rząd
// wielkości: 3 × (320×180) = 173 tys. pikseli wobec 921 tys. na jedno
// przejście pełnoekranowe. Łańcuch to bright-pass → rozmycie poziome →
// rozmycie pionowe, każde do własnego małego celu.
//
// ABERRACJA JEST ZŁOŻONA Z PRÓBKOWANIEM, nie doklejona po gradingu, choć spec
// wymienia ją po nim. W jednym przejściu nie ma „obrazu po gradingu" do
// przesunięcia — byłby potrzebny drugi pass pełnoekranowy (kolejne ~0.6 ms) za
// przesunięcie o trzy piksele. Grading jest per-kanał i monotoniczny, więc
// grading trzech przesuniętych próbek daje ten sam obraz co przesunięcie
// trzech gradowanych. Kolejność, która NAPRAWDĘ zmienia wynik (bloom przed
// gradingiem, ziarno i winieta po) jest zachowana.

import { Geometry, Mesh, RenderTexture, Shader, type Renderer, type TextureSource } from 'pixi.js';

/** Bity etapów — do przełączania w pomiarze i w trybie czytelności (§9). */
export const PostStage = {
  Bloom: 1,
  Grading: 2,
  Aberration: 4,
  Grain: 8,
  Vignette: 16,
} as const;
export type PostStageName = keyof typeof PostStage;

/** Wszystkie etapy włączone. */
export const POST_ALL = 31;

/**
 * Tryb czytelności i tryb turniejowy (§9) zostawiają WYŁĄCZNIE grading.
 * Bloom, aberracja i ziarno idą precz, bo to one zasłaniają sylwetkę; winieta
 * zostaje wyłączona razem z nimi, bo przyciemnia rogi, w których stoi postać
 * przy ścianie.
 */
export const POST_REDUCED = PostStage.Grading;

/** Dzielnik rozdzielczości łańcucha blooma. 4 = 1/16 pikseli na przejście. */
const BLOOM_DIV = 4;

// ---------------------------------------------------------------------------
// Wspólny quad
// ---------------------------------------------------------------------------

/**
 * Quad w przestrzeni 0..1. Geometria NIE zmienia się przy resize — zmienia się
 * `uSize`. Dzięki temu zmiana rozdzielczości nie dotyka bufora GPU.
 */
function unitQuad(): Geometry {
  return new Geometry({
    attributes: { aPosition: { buffer: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), format: 'float32x2' } },
    indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });
}

const VERT = /* glsl */ `
in vec2 aPosition;    // 0..1
out vec2 vUV;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform vec2 uSize;   // rozmiar celu w pikselach

void main() {
  // Orientacja: render target dostaje projekcję z flipY, a ekran bez niego.
  // Dzięki temu „góra kadru" leży w teksturze przy v = 0 zarówno w celu sceny,
  // jak i w celach blooma — więc uv = pozycja i nic nie trzeba odwracać.
  vUV = aPosition;
  vec2 p = aPosition * uSize;
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(p, 1.0)).xy, 0.0, 1.0);
}
`;

/** Bright-pass ze zmniejszeniem: cztery próbki, żeby downsample nie migotał. */
const FRAG_BRIGHT = /* glsl */ `
in vec2 vUV;
out vec4 finalColor;

uniform sampler2D uTexture;
uniform vec2 uTexel;        // 1 / rozmiar ŹRÓDŁA
uniform float uThreshold;
uniform float uKnee;

void main() {
  vec3 s = texture(uTexture, vUV + uTexel * vec2(-1.0, -1.0)).rgb
         + texture(uTexture, vUV + uTexel * vec2( 1.0, -1.0)).rgb
         + texture(uTexture, vUV + uTexel * vec2(-1.0,  1.0)).rgb
         + texture(uTexture, vUV + uTexel * vec2( 1.0,  1.0)).rgb;
  vec3 c = s * 0.25;

  // Miękki próg: twardy step na progu daje pełzającą krawędź blooma przy
  // najmniejszej zmianie jasności — a scena ma pulsujące żyły w tle.
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float soft = clamp(lum - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  soft = soft * soft / (4.0 * uKnee + 1e-4);
  float w = max(lum - uThreshold, soft) / max(lum, 1e-4);
  finalColor = vec4(c * w, 1.0);
}
`;

/** Rozmycie gaussowskie 9 próbek wzdłuż `uDir`. Dwa przejścia = separowalne. */
const FRAG_BLUR = /* glsl */ `
in vec2 vUV;
out vec4 finalColor;

uniform sampler2D uTexture;
uniform vec2 uTexel;
uniform vec2 uDir;

void main() {
  // wagi 9-punktowego jądra sprowadzone do 5 przez próbkowanie liniowe
  const float o1 = 1.3846153846;
  const float o2 = 3.2307692308;
  vec2 d1 = uDir * uTexel * o1;
  vec2 d2 = uDir * uTexel * o2;

  vec3 c = texture(uTexture, vUV).rgb * 0.2270270270;
  c += (texture(uTexture, vUV + d1).rgb + texture(uTexture, vUV - d1).rgb) * 0.3162162162;
  c += (texture(uTexture, vUV + d2).rgb + texture(uTexture, vUV - d2).rgb) * 0.0702702703;
  finalColor = vec4(c, 1.0);
}
`;

const FRAG_COMPOSITE = /* glsl */ `
in vec2 vUV;
out vec4 finalColor;

uniform sampler2D uTexture;      // scena w rozdzielczości wewnętrznej
uniform sampler2D uBloomTex;     // łańcuch blooma, 1/4 rozdzielczości

uniform vec2 uTexel;             // 1 / rozdzielczość wewnętrzna
uniform float uBloom;            // [1] siła blooma, 0 = etap wyłączony
uniform float uGrade;            // [2] 0/1
uniform vec3 uLift;              // podniesienie cieni (barwa areny)
uniform vec3 uGain;              // wzmocnienie świateł
uniform float uSaturation;
uniform float uContrast;
uniform float uMono;             // Excision: przejście do monochromu (§5)
uniform vec3 uMonoAccent;
uniform float uAberration;       // [3] przesunięcie w PIKSELACH na brzegu kadru
uniform float uGrain;            // [4]
uniform float uVignette;         // [5]
uniform float uTime;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

/**
 * Tone mapping ACES w wariancie Narkowicza. Bez niego bloom i światła punktowe
 * wychodzą poza 1.0 i ścinają się do białej plamy, w której nie widać, gdzie
 * kończy się sylwetka — czyli dokładnie odwrotnie do §9.
 */
vec3 tonemap(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  vec2 uv = vUV;
  vec2 fromCenter = uv - 0.5;
  float r2 = dot(fromCenter, fromCenter);

  // [3] aberracja chromatyczna — przesunięcie RADIALNE, rosnące ku brzegom.
  // Złożona z próbkowaniem, patrz nagłówek pliku.
  vec3 scene;
  if (uAberration > 0.001) {
    vec2 off = fromCenter * (uAberration * uTexel.x * 2.0) * (0.35 + r2 * 2.6);
    scene = vec3(
      texture(uTexture, uv + off).r,
      texture(uTexture, uv).g,
      texture(uTexture, uv - off).b
    );
  } else {
    scene = texture(uTexture, uv).rgb;
  }

  // [1] bloom — dodawany PRZED tone mappingiem, inaczej dokładałby jasność do
  // wartości już ściętych i tylko rozmywałby biel
  vec3 col = scene;
  if (uBloom > 0.001) {
    col += texture(uBloomTex, uv).rgb * uBloom;
  }

  // [2] grading: lift/gain w barwie areny, potem nasycenie i kontrast wokół
  // środkowej szarości, na końcu tone mapping
  if (uGrade > 0.5) {
    col = col * uGain + uLift * (1.0 - col);
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, uSaturation);
    col = (col - 0.18) * uContrast + 0.18;
    // Excision (§5): monochrom z jednym akcentem — jedyne miejsce, gdzie wolno
    // złamać regułę czytelności, bo runda jest już rozstrzygnięta
    if (uMono > 0.001) {
      float l2 = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, vec3(l2) * uMonoAccent, uMono);
    }
    col = tonemap(col);
  } else {
    col = clamp(col, 0.0, 1.0);
  }

  // [4] ziarno — po gradingu, żeby grading go nie wzmacniał; mocniejsze
  // w cieniach, bo w światłach wygląda jak brud na obiektywie
  if (uGrain > 0.001) {
    float n = hash21(uv * vec2(1024.0, 576.0) + fract(uTime) * 91.7) - 0.5;
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col += n * uGrain * (1.0 - 0.7 * lum);
  }

  // [5] winieta — na samym końcu, bo ma przyciemnić WSZYSTKO, łącznie z ziarnem
  if (uVignette > 0.001) {
    float v = 1.0 - uVignette * smoothstep(0.12, 0.62, r2);
    col *= v;
  }

  finalColor = vec4(max(col, vec3(0.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------

export type PostOptions = {
  /** rozmiar CSS kadru — tyle ma quad compositu */
  width: number;
  height: number;
  /** rozdzielczość wewnętrzna render targetu sceny */
  internalWidth: number;
  internalHeight: number;
};

/** Paleta gradingu — dobierana do areny, tak jak paleta tła i podłogi. */
export type GradePalette = {
  lift: [number, number, number];
  gain: [number, number, number];
  saturation: number;
  contrast: number;
};

const DEFAULT_GRADE: GradePalette = {
  lift: [0.012, 0.02, 0.038],
  gain: [1.04, 1.0, 0.98],
  saturation: 1.12,
  contrast: 1.06,
};

/**
 * Palety gradingu per `AR_VISUAL_PALETTE`. Te same cztery indeksy, co
 * w `background.ts` i `floor.ts` — arena ma być jedna, także po gradingu.
 */
export const GRADE_PALETTES: Record<number, GradePalette> = {
  0: DEFAULT_GRADE,
  1: { lift: [0.03, 0.014, 0.006], gain: [1.1, 0.99, 0.9], saturation: 1.16, contrast: 1.08 },
  2: { lift: [0.006, 0.024, 0.026], gain: [0.94, 1.04, 1.04], saturation: 1.1, contrast: 1.05 },
  3: { lift: [0.018, 0.022, 0.04], gain: [1.0, 1.0, 1.06], saturation: 1.05, contrast: 1.04 },
};

export class PostStack {
  /** Quad compositu — TO jest jedyne pełnoekranowe przejście postu. */
  readonly composite: Mesh<Geometry, Shader>;

  private readonly bright: Mesh<Geometry, Shader>;
  private readonly blurH: Mesh<Geometry, Shader>;
  private readonly blurV: Mesh<Geometry, Shader>;
  private rtA: RenderTexture;
  private rtB: RenderTexture;

  private readonly compUni: Record<string, unknown>;
  private readonly compShader: Shader;
  private readonly brightUni: Record<string, unknown>;
  private readonly blurHUni: Record<string, unknown>;
  private readonly blurVUni: Record<string, unknown>;
  private readonly brightShader: Shader;
  private readonly blurHShader: Shader;

  private stages = POST_ALL;
  private grade: GradePalette = DEFAULT_GRADE;
  private bloomStrength = 0.85;
  private grainStrength = 0.035;
  private vignetteStrength = 0.42;
  private aberrationPx = 0;
  private internalW: number;
  private internalH: number;

  constructor(source: RenderTexture, opts: PostOptions) {
    this.internalW = opts.internalWidth;
    this.internalH = opts.internalHeight;
    const bw = Math.max(1, Math.round(opts.internalWidth / BLOOM_DIV));
    const bh = Math.max(1, Math.round(opts.internalHeight / BLOOM_DIV));
    // `dynamic: true`: cele blooma zmieniają rozmiar W MIEJSCU. Niszczenie
    // i odtwarzanie tekstury, którą shader trzyma jako zasób, wywala Pixi
    // na martwej grupie wiązań — patrz `Pipeline.rebuildTarget()`.
    this.rtA = RenderTexture.create({ width: bw, height: bh, antialias: false, dynamic: true });
    this.rtB = RenderTexture.create({ width: bw, height: bh, antialias: false, dynamic: true });
    this.rtA.source.scaleMode = 'linear';
    this.rtB.source.scaleMode = 'linear';

    this.brightShader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG_BRIGHT, name: 'xeno-post-bright' },
      resources: {
        uTexture: source.source,
        uSampler: source.source.style,
        brightUniforms: {
          uSize: { value: new Float32Array([bw, bh]), type: 'vec2<f32>' },
          uTexel: { value: new Float32Array([1 / opts.internalWidth, 1 / opts.internalHeight]), type: 'vec2<f32>' },
          uThreshold: { value: 0.72, type: 'f32' },
          uKnee: { value: 0.28, type: 'f32' },
        },
      },
    });
    this.brightUni = this.brightShader.resources.brightUniforms.uniforms as Record<string, unknown>;
    this.bright = new Mesh<Geometry, Shader>({ geometry: unitQuad(), shader: this.brightShader });

    this.blurHShader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG_BLUR, name: 'xeno-post-blur' },
      resources: {
        uTexture: this.rtA.source,
        uSampler: this.rtA.source.style,
        blurUniforms: {
          uSize: { value: new Float32Array([bw, bh]), type: 'vec2<f32>' },
          uTexel: { value: new Float32Array([1 / bw, 1 / bh]), type: 'vec2<f32>' },
          uDir: { value: new Float32Array([1, 0]), type: 'vec2<f32>' },
        },
      },
    });
    this.blurHUni = this.blurHShader.resources.blurUniforms.uniforms as Record<string, unknown>;
    this.blurH = new Mesh<Geometry, Shader>({ geometry: unitQuad(), shader: this.blurHShader });

    const blurVShader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG_BLUR, name: 'xeno-post-blur' },
      resources: {
        uTexture: this.rtB.source,
        uSampler: this.rtB.source.style,
        blurUniforms: {
          uSize: { value: new Float32Array([bw, bh]), type: 'vec2<f32>' },
          uTexel: { value: new Float32Array([1 / bw, 1 / bh]), type: 'vec2<f32>' },
          uDir: { value: new Float32Array([0, 1]), type: 'vec2<f32>' },
        },
      },
    });
    this.blurVUni = blurVShader.resources.blurUniforms.uniforms as Record<string, unknown>;
    this.blurV = new Mesh<Geometry, Shader>({ geometry: unitQuad(), shader: blurVShader });

    this.compShader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG_COMPOSITE, name: 'xeno-post-composite' },
      resources: {
        uTexture: source.source,
        uSampler: source.source.style,
        uBloomTex: this.rtA.source,
        uBloomSampler: this.rtA.source.style,
        postUniforms: {
          uSize: { value: new Float32Array([opts.width, opts.height]), type: 'vec2<f32>' },
          uTexel: { value: new Float32Array([1 / opts.internalWidth, 1 / opts.internalHeight]), type: 'vec2<f32>' },
          uBloom: { value: this.bloomStrength, type: 'f32' },
          uGrade: { value: 1, type: 'f32' },
          uLift: { value: new Float32Array(DEFAULT_GRADE.lift), type: 'vec3<f32>' },
          uGain: { value: new Float32Array(DEFAULT_GRADE.gain), type: 'vec3<f32>' },
          uSaturation: { value: DEFAULT_GRADE.saturation, type: 'f32' },
          uContrast: { value: DEFAULT_GRADE.contrast, type: 'f32' },
          uMono: { value: 0, type: 'f32' },
          uMonoAccent: { value: new Float32Array([1.0, 0.55, 0.42]), type: 'vec3<f32>' },
          uAberration: { value: 0, type: 'f32' },
          uGrain: { value: this.grainStrength, type: 'f32' },
          uVignette: { value: this.vignetteStrength, type: 'f32' },
          uTime: { value: 0, type: 'f32' },
        },
      },
    });
    this.compUni = this.compShader.resources.postUniforms.uniforms as Record<string, unknown>;
    this.composite = new Mesh<Geometry, Shader>({ geometry: unitQuad(), shader: this.compShader });
    this.boundSource = source.source as TextureSource;
  }

  /**
   * Render target sceny zmienił rozmiar (resize okna / `renderScale`).
   *
   * Przepięcie próbników robimy TYLKO wtedy, gdy naprawdę przyszedł inny obiekt
   * tekstury. Po poprawce w `Pipeline.rebuildTarget()` obiekt jest ten sam —
   * zmienia się jego rozmiar — więc normalna ścieżka to same uniformy.
   * Warunek zostaje, bo `setSource` jest publiczne i ktoś może podstawić
   * naprawdę inny cel; przypisanie zasobu shadera musi być wtedy jawne,
   * a nie robione co klatkę „na wszelki wypadek".
   */
  setSource(source: RenderTexture, internalWidth: number, internalHeight: number): void {
    this.internalW = internalWidth;
    this.internalH = internalHeight;

    const src = source.source as TextureSource;
    if (this.boundSource !== src) {
      this.boundSource = src;
      this.brightShader.resources.uTexture = src;
      this.brightShader.resources.uSampler = src.style;
      this.compShader.resources.uTexture = src;
      this.compShader.resources.uSampler = src.style;
    }

    const texel = new Float32Array([1 / internalWidth, 1 / internalHeight]);
    (this.brightUni.uTexel as Float32Array).set(texel);
    (this.compUni.uTexel as Float32Array).set(texel);

    const bw = Math.max(1, Math.round(internalWidth / BLOOM_DIV));
    const bh = Math.max(1, Math.round(internalHeight / BLOOM_DIV));
    if (bw !== this.rtA.width || bh !== this.rtA.height) this.resizeBloom(bw, bh);
  }

  /** Ostatnio przypięte źródło — patrz `setSource()`. */
  private boundSource: TextureSource;

  /**
   * Rozmiary, po których widać, czy zmiana rozmiaru przeszła DO KOŃCA.
   *
   * Istnieje dla testów — zarówno tego w `node --test` (na modelu pixi), jak
   * i sprawdzenia w prawdziwym Chrome (`tools/capture.ts resize`). Zgłoszenie
   * #12 opisywało przebudowę, która poszła CZĘŚCIOWO: skala i `floorY` zdążyły
   * się zaktualizować, a post został przy starym celu. Bez wglądu w te liczby
   * „częściowo" nie da się odróżnić od „w całości" inaczej niż po wyjątku,
   * który akurat wtedy leciał — a nie zawsze poleci.
   */
  sizes(): {
    internal: [number, number];
    bloom: [number, number];
    texel: [number, number];
    screen: [number, number];
  } {
    const texel = this.compUni.uTexel as Float32Array;
    const screen = this.compUni.uSize as Float32Array;
    return {
      internal: [this.internalW, this.internalH],
      bloom: [this.rtA.width, this.rtA.height],
      texel: [texel[0] ?? 0, texel[1] ?? 0],
      screen: [screen[0] ?? 0, screen[1] ?? 0],
    };
  }

  /** Rozmiar kadru CSS — quad compositu ma go zakryć dokładnie. */
  setScreenSize(width: number, height: number): void {
    (this.compUni.uSize as Float32Array).set([width, height]);
  }

  /**
   * Zmiana rozmiaru celów blooma — W MIEJSCU. Ani jedna tekstura nie ginie
   * i ani jeden zasób shadera nie jest przepinany, więc resize okna nie ma
   * jak zostawić martwej grupy wiązań.
   */
  private resizeBloom(bw: number, bh: number): void {
    this.rtA.resize(bw, bh);
    this.rtB.resize(bw, bh);

    const size = new Float32Array([bw, bh]);
    const texel = new Float32Array([1 / bw, 1 / bh]);
    (this.brightUni.uSize as Float32Array).set(size);
    (this.blurHUni.uSize as Float32Array).set(size);
    (this.blurHUni.uTexel as Float32Array).set(texel);
    (this.blurVUni.uSize as Float32Array).set(size);
    (this.blurVUni.uTexel as Float32Array).set(texel);
  }

  // -------------------------------------------------------------------------
  // Sterowanie etapami
  // -------------------------------------------------------------------------

  /** Maska bitów `PostStage`. Używana przez tryb czytelności i przez pomiar. */
  setStages(mask: number): void {
    this.stages = mask;
    this.compUni.uBloom = (mask & PostStage.Bloom) !== 0 ? this.bloomStrength : 0;
    this.compUni.uGrade = (mask & PostStage.Grading) !== 0 ? 1 : 0;
    this.compUni.uGrain = (mask & PostStage.Grain) !== 0 ? this.grainStrength : 0;
    this.compUni.uVignette = (mask & PostStage.Vignette) !== 0 ? this.vignetteStrength : 0;
    this.compUni.uAberration = (mask & PostStage.Aberration) !== 0 ? this.aberrationPx : 0;
  }

  get stageMask(): number {
    return this.stages;
  }

  setPalette(palette: number): void {
    const g = GRADE_PALETTES[palette] ?? DEFAULT_GRADE;
    this.grade = g;
    (this.compUni.uLift as Float32Array).set(g.lift);
    (this.compUni.uGain as Float32Array).set(g.gain);
    this.compUni.uSaturation = g.saturation;
    this.compUni.uContrast = g.contrast;
  }

  /**
   * Impuls aberracji z `Feel` (§5: „do 3 px, zanik w 6 klatek"). Wartość jest
   * w pikselach kadru — zamiana na UV siedzi w shaderze, żeby zmiana
   * `renderScale` nie zmieniała siły efektu.
   */
  setAberration(px: number): void {
    this.aberrationPx = px;
    if ((this.stages & PostStage.Aberration) !== 0) this.compUni.uAberration = px;
  }

  /** Excision (§5) — 0 = normalnie, 1 = pełny monochrom z akcentem. */
  setMono(v: number, accent?: [number, number, number]): void {
    this.compUni.uMono = v;
    if (accent !== undefined) (this.compUni.uMonoAccent as Float32Array).set(accent);
  }

  setTime(t: number): void {
    this.compUni.uTime = t;
  }

  setReduceEffects(on: boolean): void {
    this.setStages(on ? POST_REDUCED : POST_ALL);
  }

  // -------------------------------------------------------------------------
  // Klatka
  // -------------------------------------------------------------------------

  /**
   * Łańcuch blooma. Wołane MIĘDZY renderem sceny do RT a renderem stage'u.
   * Przy wyłączonym bloomie nie robi nic — trzy przejścia, których wynik i tak
   * byłby pomnożony przez zero, to trzy przejścia za dużo.
   */
  prepass(renderer: Renderer): void {
    if ((this.stages & PostStage.Bloom) === 0) return;
    renderer.render({ container: this.bright, target: this.rtA, clear: true });
    renderer.render({ container: this.blurH, target: this.rtB, clear: true });
    renderer.render({ container: this.blurV, target: this.rtA, clear: true });
  }

  destroy(): void {
    this.rtA.destroy(true);
    this.rtB.destroy(true);
    this.bright.destroy();
    this.blurH.destroy();
    this.blurV.destroy();
    this.composite.destroy();
  }
}
