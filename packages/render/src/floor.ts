// Podłoga areny: JEDEN mesh w przestrzeni ŚWIATA (05-RENDER §2 warstwa [2], §6).
//
// Po co w ogóle. Bez linii podłogi rzut boczny nie niesie dwóch informacji,
// bez których bijatyka jest nieczytelna: JAK DALEKO jest przeciwnik i JAK
// WYSOKO jest postać w skoku. Tło (`background.ts`) jest w przestrzeni EKRANU
// i o świecie nie wie nic — nie potrafi więc narysować podłogi w miejscu, gdzie
// symulacja naprawdę ją ma. Ten plik rysuje ją tam, gdzie jest: y = 0.
//
// Kontrakt geometryczny: symulacja ma podłogę na y = 0, +Y w dół, arena
// szeroka na `AR_WIDTH` jednostek wokół x = 0. Quad idzie od y = 0 W DÓŁ
// (w stronę widza), więc horyzont tła zostaje nad linią podłogi.
//
// Koszt: jeden draw call, geometria budowana RAZ, co klatkę zmieniają się
// wyłącznie skalary uniformów (§7 — żadnego `Graphics`, żadnej przebudowy
// bufora). Cienie-blob obu graczy (§6) liczą się w TYM SAMYM fragmencie,
// więc nie kosztują ani jednego draw calla więcej.

import { Geometry, Mesh, Shader } from 'pixi.js';
import { GLSL_NOISE } from './materials/common.ts';
import type { EnvVector } from './background.ts';

/** Ile jednostek świata podłoga schodzi w dół (w stronę widza) od linii y = 0. */
const FLOOR_DEPTH = 16;
/** Margines poza ściany areny — kamera przy ścianie nie ma widzieć krawędzi quada. */
const SIDE_MARGIN = 8;

const VERT = /* glsl */ `
in vec2 aPosition;   // pozycja w jednostkach ŚWIATA — quad leży w świecie, nie na ekranie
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

uniform vec4 uEnv;       // G, rho, lambda, T
uniform vec3 uBaseCol;   // barwa skały areny (spójna z paletą tła)
uniform vec3 uVeinCol;   // barwa emisji — steruje nią Lambda
uniform vec4 uShadow0;   // x, y stóp, połowa szerokości, siła 0..1
uniform vec4 uShadow1;
uniform vec2 uBounds;    // -halfWidth, +halfWidth (twarde ściany areny)
uniform float uTime;
uniform float uSeed;
uniform float uReduce;

${GLSL_NOISE}

/**
 * Cień-blob pod postacią (§6): elipsa, szersza i słabsza im wyżej postać.
 * s = (x, y stóp, połowa szerokości, siła). y stóp jest DODATNIE nad podłogą
 * mierząc w dół, więc wysokość w skoku to −y.
 */
float blob(vec2 p, vec4 s) {
  if (s.w <= 0.001) return 0.0;
  float height = max(0.0, -s.y);              // ile jednostek nad podłogą
  float spread = 1.0 + height * 0.22;         // cień rozmywa się z wysokością
  float rx = max(0.05, s.z * spread);
  float ry = rx * 0.34;                       // spłaszczenie = rzut boczny
  vec2 d = vec2((p.x - s.x) / rx, p.y / ry);
  float e = length(d);
  return s.w * smoothstep(1.0, 0.15, e) / spread;
}

void main() {
  float G = uEnv.x;
  float rho = uEnv.y;
  float lam = uEnv.z;

  float y = vWorld.y;                          // 0 na linii podłogi, rośnie ku widzowi
  float x = vWorld.x;

  // Pseudo-perspektywa: im bliżej widza, tym większa skala detalu. Bez tego
  // podłoga czyta się jak pionowa ściana, a nie jak płaszczyzna pod nogami.
  float persp = 1.0 / (1.0 + y * 0.16);
  vec2 p = vec2(x * persp, y * persp * 1.9) + vec2(uSeed * 0.011, 0.0);

  float rock = fbm(p * 0.55, 5);
  float grit = ridged(p * 2.7 + 11.0, 3);

  vec3 col = uBaseCol * (0.34 + 0.85 * rock);
  col = mix(col, col * 1.45, grit * 0.35);

  // Podziałka odległości: to jest ta informacja, dla której podłoga w bijatyce
  // istnieje — gracz ma czytać dystans, a nie go zgadywać.
  //
  // DWIE RZECZY, KTÓRE MUSZĄ BYĆ TAK, A NIE INACZEJ:
  //
  // 1. Linie liczą się we współrzędnej PERSPEKTYWICZNEJ (x * persp), nie
  //    w surowym x. Przy surowym x linia stałego x jest na ekranie PIONOWA —
  //    bo świat mapuje się na ekran zwykłą afiniczną transformacją kamery —
  //    i podłoga czyta się jak ściana w paski. Podzielone przez persp linie
  //    rozbiegają się ku widzowi dokładnie tak, jak rozbiega się płaszczyzna
  //    pod nogami, i dopiero to sprzedaje "to jest ziemia".
  // 2. Kolor idzie z uVeinCol (jasny), nie z uBaseCol (barwa skały).
  //    Dokładanie barwy skały do skały daje kontrast bliski zeru — podziałka
  //    była policzona poprawnie i domalowana kolorem, którego nie widać.
  //
  // Co 1 u kreska cienka, co 2 u gruba — gruba daje skalę, cienka rozdzielczość.
  //
  // Siła jest CELOWO niska. Pierwsza wersja miała 0.16 / 0.34 i podłoga
  // wygrywała z postaciami — a §9 rozstrzyga to w drugą stronę: podziałka ma
  // dać się odczytać, kiedy gracz jej szuka, i zniknąć, kiedy patrzy na
  // przeciwnika. Jasna siatka na pierwszym planie to dokładnie ten rodzaj
  // „ładnego", który kosztuje czytelność.
  float gx = x * persp;
  float minor = abs(fract(gx) - 0.5) * 2.0;
  float major = abs(fract(gx * 0.5) - 0.5) * 2.0;
  float markFade = smoothstep(9.0, 0.0, y);
  float mark = smoothstep(0.035, 0.0, minor) * 0.05 + smoothstep(0.07, 0.0, major) * 0.12;
  col += uVeinCol * mark * markFade;

  // Krawędź kontaktu na y = 0 — najjaśniejszy element podłogi, bo to ona
  // mówi, gdzie kończy się skok.
  float contact = smoothstep(0.16, 0.0, abs(y)) ;
  col += uVeinCol * contact * (0.22 + 0.55 * lam);

  // Żyły emisyjne (Lambda) — te same, co w skale tła, żeby arena była jedna.
  float veinMap = ridged(p * 1.6 + vec2(0.0, uSeed * 0.003), 4);
  float vein = smoothstep(0.74, 0.96, veinMap);
  float pulse = 0.75 + 0.25 * sin(uTime * 1.6 + veinMap * 9.0);
  col += uVeinCol * vein * lam * 0.5 * pulse * smoothstep(9.0, 0.5, y);

  // Cienie obu graczy. Mnożenie, nie mieszanie — cień ma ciemnić podłoże,
  // a nie malować na nim szarą plamę.
  float sh = clamp(blob(vWorld, uShadow0) + blob(vWorld, uShadow1), 0.0, 0.92);
  // przy wysokim G cień jest twardszy i ciemniejszy — postać stoi ciężej
  sh *= 0.62 + 0.20 * clamp(G, 0.0, 3.0);
  col *= 1.0 - sh;

  // Ściana areny: poza granicami podłoga gaśnie, żeby ring-out miał krawędź.
  float wall = smoothstep(0.0, 1.6, x - uBounds.x) * smoothstep(0.0, 1.6, uBounds.y - x);
  col *= 0.18 + 0.82 * wall;

  // Zawiesina (rho) zjada kontrast bliskiego planu tak samo jak w tle.
  float fogAmt = clamp((rho - 0.35) * 0.30, 0.0, 0.7);
  col = mix(col, uBaseCol * 0.55, fogAmt * smoothstep(0.0, 12.0, y));

  // Ciemnienie ku dołowi kadru — pierwszy plan nie może konkurować z sylwetką (§9).
  float vign = 1.0 - smoothstep(2.0, 15.0, y) * 0.72;
  col *= vign;

  if (uReduce > 0.5) col = mix(col, uBaseCol * 0.5, 0.35);

  finalColor = vec4(col, 1.0);
}
`;

export type FloorOptions = {
  /** szerokość areny w jednostkach świata (AR_WIDTH) */
  width: number;
  /** barwa skały — dobierana do palety areny */
  base?: [number, number, number];
  /** barwa emisji/kontaktu */
  vein?: [number, number, number];
  seed?: number;
};

/** Palety podłogi per `AR_VISUAL_PALETTE` — zgodne z `arenaPalette()` w tle. */
const FLOOR_PALETTES: Record<number, { base: [number, number, number]; vein: [number, number, number] }> = {
  0: { base: [0.085, 0.095, 0.125], vein: [0.35, 0.6, 0.95] }, // neutralna
  1: { base: [0.155, 0.085, 0.055], vein: [1.0, 0.42, 0.14] }, // Slag Foundry / magma
  2: { base: [0.055, 0.105, 0.115], vein: [0.3, 0.85, 0.8] }, // Trench Vent
  3: { base: [0.09, 0.105, 0.15], vein: [0.6, 0.75, 1.0] }, // Prism Flats
};

export class Floor {
  readonly mesh: Mesh<Geometry, Shader>;

  constructor(opts: FloorOptions) {
    const half = opts.width * 0.5 + SIDE_MARGIN;
    const pos = new Float32Array([
      -half, 0,
      half, 0,
      half, FLOOR_DEPTH,
      -half, FLOOR_DEPTH,
    ]);

    const geometry = new Geometry({
      attributes: { aPosition: { buffer: pos, format: 'float32x2' } },
      indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
    });

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG, name: 'xeno-floor' },
      resources: {
        floorUniforms: {
          uEnv: { value: new Float32Array([1, 1, 1, 1]), type: 'vec4<f32>' },
          uBaseCol: { value: new Float32Array(opts.base ?? [0.09, 0.1, 0.13]), type: 'vec3<f32>' },
          uVeinCol: { value: new Float32Array(opts.vein ?? [0.4, 0.62, 0.95]), type: 'vec3<f32>' },
          uShadow0: { value: new Float32Array([0, 0, 0.6, 0]), type: 'vec4<f32>' },
          uShadow1: { value: new Float32Array([0, 0, 0.6, 0]), type: 'vec4<f32>' },
          uBounds: { value: new Float32Array([-opts.width * 0.5, opts.width * 0.5]), type: 'vec2<f32>' },
          uTime: { value: 0, type: 'f32' },
          uSeed: { value: (opts.seed ?? 0) % 100000, type: 'f32' },
          uReduce: { value: 0, type: 'f32' },
        },
      },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry, shader });
  }

  private get uniforms(): Record<string, unknown> {
    return (this.mesh.shader as Shader).resources.floorUniforms.uniforms as Record<string, unknown>;
  }

  /** Raz na mecz — arena się w trakcie nie zmienia. */
  setArena(env: EnvVector, palette: number): void {
    const u = this.uniforms;
    const e = u.uEnv as Float32Array;
    e[0] = env.G;
    e[1] = env.rho;
    e[2] = env.lambda;
    e[3] = env.T;
    const pal = FLOOR_PALETTES[palette] ?? FLOOR_PALETTES[0];
    if (pal !== undefined) {
      (u.uBaseCol as Float32Array).set(pal.base);
      (u.uVeinCol as Float32Array).set(pal.vein);
    }
  }

  setReduceEffects(on: boolean): void {
    this.uniforms.uReduce = on ? 1 : 0;
  }

  /**
   * Cień gracza. `y` to pozycja stóp w świecie (0 = na podłodze, ujemne = skok),
   * `halfWidth` to połowa pushboxa. Same skalary — zero alokacji.
   */
  setShadow(player: number, x: number, y: number, halfWidth: number, strength: number): void {
    const u = this.uniforms[player === 0 ? 'uShadow0' : 'uShadow1'] as Float32Array;
    u[0] = x;
    u[1] = y;
    u[2] = halfWidth;
    u[3] = strength;
  }

  update(time: number): void {
    this.uniforms.uTime = time;
  }
}
