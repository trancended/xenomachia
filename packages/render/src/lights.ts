// Światła punktowe areny i walki — 05-RENDER §6.
//
// Spec mówi: „max 8 aktywnych: pociski, wyładowania Surge, hazardy areny,
// emisja tła". Ósemka nie jest tu okrągłą liczbą z sufitu — tyle wchodzi
// w uniform `uLights[8]` shadera postaci (`materials/common.ts`), więc każde
// światło ponad ósme i tak nie miałoby jak dojść do sylwetki.
//
// DWA ODBIORCY, JEDEN BUFOR:
//   1. shader postaci — `applyTo()` przelicza światło do przestrzeni MODELU
//      danego aktora i wysyła przez `CharacterView.setLights()`,
//      dzięki czemu światło modeluje kończynę jako walec (§6),
//   2. `mesh` tej klasy — JEDEN quad w przestrzeni świata, blending addytywny,
//      rysujący poświatę w powietrzu. Jeden draw call na wszystkie 8 świateł,
//      nie osiem quadów (§7 zakazuje draw calla na sztukę).
//
// Quad jest ukrywany przy zerowej liczbie świateł (`mesh.visible = false`) —
// scena jest związana wypełnianiem, więc pełnoekranowy quad „na wszelki wypadek"
// kosztowałby tyle samo, co quad z pracą.
//
// Ten plik trzyma WŁASNY stan (dogasające światła trafień). To jest stan
// wyłącznie kosmetyczny, którego w buforze symulacji nie ma i mieć nie może
// (01-ARCHITEKTURA §3) — wejściem jest licznik `hitsparkSeq`, nie zegar.

import { Geometry, Mesh, Shader } from 'pixi.js';

/** Ile świateł jednocześnie dochodzi do shaderów. Limit z `uLights[8]`. */
export const MAX_LIGHTS = 8;

/** Ile świateł chwilowych trzymamy w puli, zanim zaczniemy wypychać najsłabsze. */
const POOL = 24;

/** Pola jednego wpisu puli. */
const F_X = 0;
const F_Y = 1;
const F_RANGE = 2;
const F_POWER = 3;
const F_R = 4;
const F_G = 5;
const F_B = 6;
/** pozostały czas życia w sekundach; ≤ 0 = wpis wolny */
const F_LIFE = 7;
/** pełny czas życia — z niego liczy się krzywa zaniku */
const F_LIFE0 = 8;
const FIELDS = 9;

const VERT = /* glsl */ `
in vec2 aPosition;
out vec2 vWorld;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

void main() {
  vWorld = aPosition;
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
in vec2 vWorld;
out vec4 finalColor;

uniform vec4 uLights[${MAX_LIGHTS}];    // xy = pozycja w świecie, z = zasięg, w = moc
uniform vec3 uLightCol[${MAX_LIGHTS}];
uniform int uLightCount;
uniform float uReduce;

/**
 * Ile z mocy światła idzie w POŚWIATĘ W POWIETRZU. Reszta pracy należy do
 * shadera postaci (accumLights w materials/common.ts), który modeluje kończynę
 * jako walec — i to jest właściwe miejsce na oświetlenie sylwetki (§6).
 *
 * Ta liczba była pierwotnie 1.0 i zrzut natychmiast pokazał, dlaczego to błąd:
 * warstwa light leży NAD scene, więc addytywna poświata o pełnej mocy
 * zamalowała całą sylwetkę VOR'KALA jednym białym kleksem. §9 rozstrzyga to
 * bez dyskusji — efekt, który zasłania sylwetkę, idzie za postać albo wcale.
 * Poświata ma mówić "tu jest gorąco", a nie zastępować postać.
 */
const float AIR_GLOW = 0.22;

void main() {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec4 L = uLights[i];
    // Poświata w powietrzu: kwadratowe wygaszenie z twardym zerem na zasięgu.
    // Bez twardego zera quad musiałby być nieskończony, żeby nie było widać,
    // gdzie się kończy.
    float d = length(vWorld - L.xy) / max(0.001, L.z);
    float att = max(0.0, 1.0 - d);
    att = att * att * att;                 // sześcian — rdzeń jasny, brzeg miękki
    sum += uLightCol[i] * (att * L.w);
  }
  sum *= AIR_GLOW;
  // Tryb czytelności (§9) ścina poświatę, bo to ona najłatwiej zasłania sylwetkę.
  sum *= 1.0 - 0.75 * uReduce;
  // Wyjście addytywne — alfa nieużywana, blend ustawiony na 'add' w Mesh-u.
  finalColor = vec4(sum, 1.0);
}
`;

export type LightsOptions = {
  /** szerokość areny w jednostkach świata (AR_WIDTH) */
  width: number;
  /** ile jednostek nad podłogą sięga quad poświaty */
  ceiling?: number;
};

export class Lights {
  readonly mesh: Mesh<Geometry, Shader>;

  /** [x, y, zasięg, moc] × MAX_LIGHTS — bufor wysyłany do shaderów */
  readonly data = new Float32Array(MAX_LIGHTS * 4);
  /** [r, g, b] × MAX_LIGHTS */
  readonly cols = new Float32Array(MAX_LIGHTS * 3);
  count = 0;

  /** pula świateł chwilowych; preallokowana, nigdy nie rośnie */
  private readonly pool = new Float32Array(POOL * FIELDS);
  /** wybór ósemki najmocniejszych — bufory robocze, żeby `step()` nie alokował */
  private readonly bestBuf = new Int32Array(MAX_LIGHTS);
  private readonly scoreBuf = new Float32Array(MAX_LIGHTS);
  /** bufor przeliczony do przestrzeni modelu aktora — jeden na klasę, per aktor zużywany od razu */
  private readonly modelData = new Float32Array(MAX_LIGHTS * 4);
  private readonly uniforms: Record<string, unknown>;

  constructor(opts: LightsOptions) {
    const half = opts.width * 0.5 + 8;
    const up = opts.ceiling ?? 16;
    // Quad obejmuje arenę i powietrze nad nią. Nie jest pełnoekranowy: poświata
    // poza ścianami areny nie ma czego oświetlać.
    const pos = new Float32Array([-half, -up, half, -up, half, 4, -half, 4]);

    const geometry = new Geometry({
      attributes: { aPosition: { buffer: pos, format: 'float32x2' } },
      indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
    });

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG, name: 'xeno-lights' },
      resources: {
        lightsUniforms: {
          uLights: { value: new Float32Array(MAX_LIGHTS * 4), type: 'vec4<f32>', size: MAX_LIGHTS },
          uLightCol: { value: new Float32Array(MAX_LIGHTS * 3), type: 'vec3<f32>', size: MAX_LIGHTS },
          uLightCount: { value: 0, type: 'i32' },
          uReduce: { value: 0, type: 'f32' },
        },
      },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry, shader });
    this.mesh.blendMode = 'add';
    this.mesh.visible = false;
    this.uniforms = shader.resources.lightsUniforms.uniforms as Record<string, unknown>;
  }

  setReduceEffects(on: boolean): void {
    this.uniforms.uReduce = on ? 1 : 0;
  }

  /**
   * Światło chwilowe — błysk trafienia, wyładowanie Surge, iskra hazardu.
   * `life` w sekundach. Gdy pula jest pełna, wypada NAJSŁABSZE, nie najstarsze:
   * mocny błysk trafienia ma wygrać z dogasającą resztką sprzed pół sekundy.
   */
  add(x: number, y: number, range: number, power: number, r: number, g: number, b: number, life: number): void {
    let slot = -1;
    let weakest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < POOL; i++) {
      const o = i * FIELDS;
      const l = this.pool[o + F_LIFE] ?? 0;
      if (l <= 0) {
        slot = i;
        break;
      }
      const strength = (this.pool[o + F_POWER] ?? 0) * (l / Math.max(1e-4, this.pool[o + F_LIFE0] ?? 1));
      if (strength < weakest) {
        weakest = strength;
        slot = i;
      }
    }
    if (slot < 0) return;
    const o = slot * FIELDS;
    this.pool[o + F_X] = x;
    this.pool[o + F_Y] = y;
    this.pool[o + F_RANGE] = range;
    this.pool[o + F_POWER] = power;
    this.pool[o + F_R] = r;
    this.pool[o + F_G] = g;
    this.pool[o + F_B] = b;
    this.pool[o + F_LIFE] = life;
    this.pool[o + F_LIFE0] = life;
  }

  /**
   * Krok warstwy: dogaszenie puli i wybór ÓSEMKI NAJMOCNIEJSZYCH do uniformów.
   *
   * Wybór, nie obcięcie do pierwszych ośmiu: pula jest indeksowana slotami,
   * a nie kolejnością zdarzeń, więc „pierwsze osiem" znaczyłoby „osiem
   * przypadkowych". Sortowanie przez wstawianie po ośmioelementowej liście —
   * bez alokacji, bo `sort()` na tablicy obiektów byłaby alokacją co klatkę.
   */
  step(dt: number): void {
    // najmocniejsze na wierzchu: `best` trzyma indeksy puli
    const best = this.bestBuf;
    const score = this.scoreBuf;
    let n = 0;

    for (let i = 0; i < POOL; i++) {
      const o = i * FIELDS;
      let life = this.pool[o + F_LIFE] ?? 0;
      if (life <= 0) continue;
      life -= dt;
      if (life <= 0) {
        this.pool[o + F_LIFE] = 0;
        continue;
      }
      this.pool[o + F_LIFE] = life;

      // zanik kwadratowy — błysk gaśnie szybko, ale nie skokowo
      const t = life / Math.max(1e-4, this.pool[o + F_LIFE0] ?? 1);
      const s = (this.pool[o + F_POWER] ?? 0) * t * t;
      if (s <= 0.0005) continue;

      let at = n;
      while (at > 0 && (score[at - 1] ?? 0) < s) {
        if (at < MAX_LIGHTS) {
          best[at] = best[at - 1] ?? 0;
          score[at] = score[at - 1] ?? 0;
        }
        at--;
      }
      if (at < MAX_LIGHTS) {
        best[at] = i;
        score[at] = s;
        if (n < MAX_LIGHTS) n++;
      }
    }

    for (let k = 0; k < n; k++) {
      const o = (best[k] ?? 0) * FIELDS;
      const d = k * 4;
      this.data[d] = this.pool[o + F_X] ?? 0;
      this.data[d + 1] = this.pool[o + F_Y] ?? 0;
      this.data[d + 2] = this.pool[o + F_RANGE] ?? 1;
      this.data[d + 3] = score[k] ?? 0;
      const c = k * 3;
      this.cols[c] = this.pool[o + F_R] ?? 1;
      this.cols[c + 1] = this.pool[o + F_G] ?? 1;
      this.cols[c + 2] = this.pool[o + F_B] ?? 1;
    }
    this.count = n;

    (this.uniforms.uLights as Float32Array).set(this.data);
    (this.uniforms.uLightCol as Float32Array).set(this.cols);
    this.uniforms.uLightCount = n;
    this.mesh.visible = n > 0;
  }


  /**
   * Wysłanie świateł do shadera JEDNEJ postaci. Pozycje idą do przestrzeni
   * MODELU aktora: `mesh.position` przesuwa, a `mesh.scale.x = facing` odbija —
   * więc światło świata musi wejść do shadera już przesunięte i odbite,
   * inaczej postać patrząca w lewo byłaby oświetlona z drugiej strony.
   */
  applyTo(
    setLights: (data: Float32Array, cols: Float32Array, count: number) => void,
    actorX: number,
    actorY: number,
    facing: number,
  ): void {
    const n = this.count;
    for (let i = 0; i < n; i++) {
      const d = i * 4;
      this.modelData[d] = ((this.data[d] ?? 0) - actorX) * (facing >= 0 ? 1 : -1);
      this.modelData[d + 1] = (this.data[d + 1] ?? 0) - actorY;
      this.modelData[d + 2] = this.data[d + 2] ?? 1;
      this.modelData[d + 3] = this.data[d + 3] ?? 0;
    }
    setLights(this.modelData, this.cols, n);
  }

  /**
   * ROZGRZEWKA SHADERA — jedno światło o zerowej mocy, rysowane raz przy
   * wczytaniu. Ten sam powód, co w `Particles.prewarm()`: program poświaty
   * kompilowałby się w klatce pierwszego trafienia.
   */
  prewarm(): void {
    this.data.set([0, 0, 1, 0.001], 0);
    this.cols.set([1, 1, 1], 0);
    (this.uniforms.uLights as Float32Array).set(this.data);
    (this.uniforms.uLightCol as Float32Array).set(this.cols);
    this.uniforms.uLightCount = 1;
    this.mesh.visible = true;
  }

  /** Zerowanie — start rundy, rollback, zmiana meczu. */
  reset(): void {
    this.pool.fill(0);
    this.count = 0;
    this.uniforms.uLightCount = 0;
    this.mesh.visible = false;
  }
}
