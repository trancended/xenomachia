// Tło areny: JEDEN fullscreen mesh z fragment shaderem (05-RENDER §4).
//
// Nie ma tu warstw bitmapowych ani parallaxowych sprite'ów — cała struktura
// geologiczna powstaje z fBm z domain warpingiem, a jej charakter wynika
// z wektora środowiska `E = (G, ρ, Λ, T)` areny. Ta sama arena z tym samym
// ziarnem wygląda tak samo w replayu, bo ziarno idzie z contentu (AR_VISUAL_SEED),
// nie z zegara.
//
// Reakcja na E (§4):
//   ρ — mgła i rozproszenie, spadek kontrastu, przesunięcie w sine
//   Λ — emisja żył w skale, jasność bloomu
//   T — gradient barwny, >1.5 drgania powietrza, <0.3 szron
//   G — kierunek i prędkość opadu pyłu
//
// Null Chamber (E = 1,1,1,1) jest CELOWO ascetyczna: neutralna siatka, brak
// parallaxu, maksymalny kontrast sylwetek. To projekt pod czytelność turniejową.

import { Geometry, Mesh, Shader } from 'pixi.js';
import { GLSL_NOISE } from './materials/common.ts';

const VERT = /* glsl */ `
in vec2 aPosition;
in vec2 aUV;
out vec2 vUV;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

void main() {
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
  vUV = aUV;
}
`;

const FRAG = /* glsl */ `
in vec2 vUV;
out vec4 finalColor;

uniform vec4 uEnv;        // G, rho, lambda, T
uniform vec3 uCam;        // x, y (jednostki świata), zoom
uniform vec2 uResolution; // rozdzielczość WEWNĘTRZNA
uniform vec4 uFocus;      // pozycje graczy w uv ekranu (xy = P0, zw = P1)
uniform float uTime;
uniform float uSeed;
uniform float uPalette;
uniform float uNull;      // 1.0 = Null Chamber
uniform float uReduce;    // tryb czytelności
// Ekranowe V linii podłogi ŚWIATA (y = 0). Bez tego tło rysowało horyzont
// w stałym miejscu kadru, a podłoga symulacji jeździła z kamerą — czyli obraz
// mówił dwie różne rzeczy o tym, gdzie jest ziemia.
uniform float uHorizon;

${GLSL_NOISE}

// Domain warping: fBm liczony na współrzędnych przesuniętych innym fBm.
// To jest ta jedna sztuczka, która odróżnia "chmurkę szumu" od struktury
// geologicznej — warstwy zaczynają płynąć wzdłuż siebie.
float warped(vec2 p, int oct, float amt) {
  vec2 q = vec2(fbm(p + vec2(uSeed * 0.017, 0.0), 3), fbm(p + vec2(5.2, 1.3), 3));
  vec2 r = vec2(fbm(p + amt * q + vec2(1.7, 9.2), 3), fbm(p + amt * q + vec2(8.3, 2.8), 3));
  return fbm(p + amt * r, oct);
}

// Paleta bazowa areny — desaturowana, w dolnych 30% luminancji (§1).
vec3 arenaPalette(float t, float palette) {
  vec3 cold = vec3(0.05, 0.08, 0.12);
  vec3 warm = vec3(0.14, 0.07, 0.05);
  vec3 base = mix(cold, warm, clamp(t * 0.55, 0.0, 1.0));
  if (palette > 2.5) base = mix(base, vec3(0.07, 0.09, 0.14), 0.6);   // Prism Flats
  else if (palette > 1.5) base = mix(base, vec3(0.04, 0.09, 0.10), 0.7); // Trench Vent
  else if (palette > 0.5) base = mix(base, vec3(0.16, 0.08, 0.04), 0.5); // Slag Foundry
  return base;
}

void main() {
  float G = uEnv.x;
  float rho = uEnv.y;
  float lam = uEnv.z;
  float T = uEnv.w;

  float aspect = uResolution.x / max(1.0, uResolution.y);
  vec2 uv = vUV;

  // --- Null Chamber: ascetycznie i maksymalnie kontrastowo ------------------
  if (uNull > 0.5) {
    vec2 g = (uv - 0.5) * vec2(aspect, 1.0) * 13.5 + vec2(uCam.x, uCam.y) * 0.25;
    // szerokość linii stała w przestrzeni komórki — bez fwidth, żeby shader
    // kompilował się także na WebGL1 (brak standard_derivatives)
    vec2 cell = abs(fract(g * 0.5) - 0.5);
    float grid = smoothstep(0.045, 0.0, min(cell.x, cell.y));
    float horizon = smoothstep(clamp(uHorizon - 0.30, 0.0, 0.95), clamp(uHorizon, 0.05, 1.0), uv.y);
    vec3 col = vec3(0.018, 0.021, 0.028) + grid * 0.055 * (0.35 + 0.65 * horizon);
    col += vec3(0.010, 0.012, 0.018) * (1.0 - uv.y);
    finalColor = vec4(col, 1.0);
    return;
  }

  // --- warstwa daleka: grzbiety skalne --------------------------------------
  // Parallaks: dalsze warstwy przesuwają się WOLNIEJ od kamery.
  vec2 far = (uv - 0.5) * vec2(aspect, 1.0) * 2.6 + vec2(uCam.x * 0.012, uCam.y * 0.02);
  float heat = max(0.0, T - 1.5);
  // Drgania powietrza przy wysokiej temperaturze (§4) — zniekształcenie UV
  far += heat * 0.006 * vec2(
    vnoise(vec2(uv.y * 26.0, uTime * 1.7)) - 0.5,
    vnoise(vec2(uv.x * 18.0, uTime * 1.3)) - 0.5
  );

  float ridgeH = warped(far * 1.35 + uSeed * 0.001, 6, 1.6);
  // Horyzont siedzi NAD linią podłogi: między nim a podłogą zostaje pas
  // dalekiego planu, i to on daje wrażenie głębi. Grzbiety wyrastają w górę.
  float hbase = clamp(uHorizon - 0.055, 0.10, 0.92);
  float horizon = hbase - 0.17 * (ridgeH - 0.15);
  float land = smoothstep(horizon - 0.012, horizon + 0.012, uv.y);

  vec3 sky = arenaPalette(T, uPalette);
  sky *= 0.55 + 0.9 * pow(1.0 - uv.y, 1.6);
  // niska temperatura: kryształy szronu jako drobny, zimny połysk w górze
  float frost = max(0.0, 0.3 - T) * 3.0;
  sky += frost * 0.05 * smoothstep(0.6, 1.0, vnoise(far * 26.0)) * vec3(0.6, 0.8, 1.0);

  vec2 rockP = (uv - 0.5) * vec2(aspect, 1.0) * 4.2 + vec2(uCam.x * 0.05, uCam.y * 0.05);
  float rock = warped(rockP * 1.8 + 3.0, 5, 1.1);
  float strata = ridged(rockP * vec2(1.2, 7.0) + uSeed * 0.002, 4);

  vec3 ground = arenaPalette(T, uPalette) * (0.55 + 0.9 * rock);
  ground = mix(ground, ground * 1.5, strata * 0.5);
  ground *= 0.5 + 0.5 * smoothstep(0.0, 0.35, uv.y - horizon);

  // Λ: świecące żyły — gracz ma widzieć, że SURGE ładuje się szybciej (§4)
  float veinMap = ridged(rockP * 3.1 + vec2(0.0, uSeed * 0.003), 4);
  float vein = smoothstep(0.72, 0.95, veinMap) * land;
  vec3 veinCol = mix(vec3(0.9, 0.35, 0.12), vec3(0.35, 0.75, 1.0), clamp(T * 0.4, 0.0, 1.0));
  float pulse = 0.75 + 0.25 * sin(uTime * 1.6 + veinMap * 9.0);
  ground += veinCol * vein * lam * 0.85 * pulse;

  vec3 col = mix(sky, ground, land);

  // ρ: mgła / zawiesina. Przy ρ = 3.2 dalszy plan ginie, kontrast spada,
  // kolor przesuwa się w sine (§4).
  float fogAmt = clamp((rho - 0.35) * 0.42, 0.0, 0.85);
  vec3 fogCol = mix(vec3(0.10, 0.13, 0.16), vec3(0.06, 0.12, 0.15), clamp(rho * 0.3, 0.0, 1.0));
  float depth = smoothstep(1.0, 0.15, abs(uv.y - horizon) * 2.4);
  col = mix(col, fogCol, fogAmt * (0.35 + 0.65 * depth));

  // zawiesina w ruchu — widoczna dopiero przy gęstej atmosferze
  float mote = vnoise(rockP * 8.0 + vec2(uTime * 0.15 * rho, uTime * 0.05));
  col += fogCol * smoothstep(0.62, 0.95, mote) * fogAmt * 0.5;

  // G: pył opada szybciej i bardziej pionowo przy wysokiej grawitacji (§4)
  vec2 dustP = uv * vec2(aspect, 1.0) * 30.0;
  dustP.y += uTime * (0.35 + G * 0.55);
  dustP.x += uTime * 0.12 / max(0.35, G) + uCam.x * 0.08;
  float dust = smoothstep(0.955, 1.0, vnoise(dustP));
  col += vec3(0.55, 0.60, 0.72) * dust * 0.10 * (0.4 + 0.6 * rho);

  // §9: tło desaturuje się w promieniu wokół postaci — sylwetka ma wygrywać
  // z każdym pięknym tłem, jakie ten shader potrafi zrobić.
  if (uReduce < 0.5) {
    vec2 d0 = (uv - uFocus.xy) * vec2(aspect, 1.0);
    vec2 d1 = (uv - uFocus.zw) * vec2(aspect, 1.0);
    float m = max(smoothstep(0.34, 0.05, length(d0)), smoothstep(0.34, 0.05, length(d1)));
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(col, mix(col, vec3(lum), 0.25) * 0.82, m);
  }

  finalColor = vec4(col, 1.0);
}
`;

export type EnvVector = { G: number; rho: number; lambda: number; T: number };

export class Background {
  readonly mesh: Mesh<Geometry, Shader>;
  private readonly geometry: Geometry;
  private readonly pos: Float32Array;

  constructor(width: number, height: number) {
    this.pos = new Float32Array(8);
    this.geometry = new Geometry({
      attributes: {
        aPosition: { buffer: this.pos, format: 'float32x2' },
        aUV: { buffer: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), format: 'float32x2' },
      },
      indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
    });

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG, name: 'xeno-bg' },
      resources: {
        bgUniforms: {
          uEnv: { value: new Float32Array([1, 1, 1, 1]), type: 'vec4<f32>' },
          uCam: { value: new Float32Array([0, 0, 1]), type: 'vec3<f32>' },
          uResolution: { value: new Float32Array([width, height]), type: 'vec2<f32>' },
          uFocus: { value: new Float32Array([0.35, 0.6, 0.65, 0.6]), type: 'vec4<f32>' },
          uTime: { value: 0, type: 'f32' },
          uSeed: { value: 0, type: 'f32' },
          uPalette: { value: 0, type: 'f32' },
          uNull: { value: 0, type: 'f32' },
          uReduce: { value: 0, type: 'f32' },
          uHorizon: { value: 0.62, type: 'f32' },
        },
      },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry: this.geometry, shader });
    this.resize(width, height);
  }

  /** Wołane tylko przy zmianie rozmiaru RT — nigdy w pętli. */
  resize(width: number, height: number): void {
    const p = this.pos;
    p[0] = 0;
    p[1] = 0;
    p[2] = width;
    p[3] = 0;
    p[4] = width;
    p[5] = height;
    p[6] = 0;
    p[7] = height;
    this.geometry.getBuffer('aPosition').update();
    const u = this.uniforms;
    (u.uResolution as Float32Array)[0] = width;
    (u.uResolution as Float32Array)[1] = height;
  }

  private get uniforms(): Record<string, unknown> {
    return (this.mesh.shader as Shader).resources.bgUniforms.uniforms as Record<string, unknown>;
  }

  /** Ustawienie areny — raz na mecz, nie co klatkę. */
  setArena(env: EnvVector, seed: number, palette: number, isNull: boolean): void {
    const u = this.uniforms;
    const e = u.uEnv as Float32Array;
    e[0] = env.G;
    e[1] = env.rho;
    e[2] = env.lambda;
    e[3] = env.T;
    u.uSeed = seed % 100000;
    u.uPalette = palette;
    u.uNull = isNull ? 1 : 0;
  }

  setReduceEffects(on: boolean): void {
    this.uniforms.uReduce = on ? 1 : 0;
  }

  /**
   * Ekranowe V linii podłogi świata. Woła to pętla, bo kamera jeździ —
   * jeden skalar, zero alokacji.
   */
  setHorizon(v: number): void {
    this.uniforms.uHorizon = v;
  }

  /**
   * Aktualizacja per klatka — same skalary, zero alokacji, zero przebudowy
   * bufora. `focus` to pozycje graczy w UV ekranu (maska czytelności §9).
   */
  update(time: number, camX: number, camY: number, zoom: number, focus: Float32Array): void {
    const u = this.uniforms;
    u.uTime = time;
    const c = u.uCam as Float32Array;
    c[0] = camX;
    c[1] = camY;
    c[2] = zoom;
    (u.uFocus as Float32Array).set(focus);
  }
}
