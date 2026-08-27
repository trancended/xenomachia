// Skinning: siatka postaci generowana RAZ, deformacja w vertex shaderze.
//
// Reguła z 05-RENDER §3, której ten plik pilnuje: w czasie gry NIE dotykamy
// bufora wierzchołków. Co klatkę zmienia się wyłącznie tablica macierzy kości
// w uniformie (`uBones`, max 32 kości) — 128 floatów na postać. Wszystko inne
// (pozycje, wagi, grubości, indeksy) jest wypalone przy wczytaniu.
//
// Macierz kości mieści się w JEDNYM vec4 (cos, sin, tx, ty), bo transformacja
// jest sztywna: obrót + przesunięcie, bez skalowania i bez ścinania. Odbicie
// facing robi transform Mesh-a (`scale.x`), nie macierze.
//
// Skinning jest dwukościowy: wierzchołek blisko stawu jest ważony między kością
// a jej rodzicem, przy czym pozycja w przestrzeni rodzica jest policzona z BIND
// POSE (rig.ts: `invApply` na `skel.bind`). Bez tego staw się rozjeżdża.

import { Geometry, Mesh, Shader, Texture, type TextureSource } from 'pixi.js';
import { MAX_BONES, type Skeleton, computeBones } from './rig.ts';
import { buildSkinArrays } from './skin-build.ts';
import { GLSL_NOISE, GLSL_LIGHTING } from './materials/common.ts';
import {
  materialSource,
  materialNeedsBlend,
  materialNeedsRefraction,
  PALETTES,
  type MaterialPalette,
} from './materials/index.ts';
import { clamp } from './math.ts';

const MAX_SEG_UNIFORM = 8;

const VERT = /* glsl */ `
in vec2 aPosition;   // punkt w przestrzeni KOŚCI (x wzdłuż, y w poprzek)
in vec2 aParentPos;  // ten sam punkt w przestrzeni RODZICA (z bind pose)
in vec2 aUV;         // u = 0..1 wzdłuż kości, v = -1..1 w poprzek
in vec4 aSkin;       // bone, parent, waga kości, indeks segmentu
in vec2 aShade;      // x = przyciemnienie głębi, y = połowa grubości

out vec2 vUV;
out vec2 vModel;
out vec3 vNormal;
out float vThick;
out float vInteg;
out float vBone;
out float vShade;
out float vFlash;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

uniform vec4 uBones[${MAX_BONES}];        // cos, sin, tx, ty
uniform float uSegInteg[${MAX_SEG_UNIFORM}];
uniform float uSegFlash[${MAX_SEG_UNIFORM}];

vec2 boneApply(vec4 m, vec2 p) {
  return vec2(m.z + m.x * p.x - m.y * p.y, m.w + m.y * p.x + m.x * p.y);
}

void main() {
  int bi = int(aSkin.x);
  int pi = int(aSkin.y);
  float w = aSkin.z;

  vec4 mb = uBones[bi];
  vec4 mp = uBones[pi];

  vec2 posSelf = boneApply(mb, aPosition);
  vec2 posPar = boneApply(mp, aParentPos);
  vec2 model = mix(posPar, posSelf, w);

  // styczna kości po zmieszaniu — z niej wynika normalna walca (§6)
  vec2 tan = normalize(mix(mp.xy, mb.xy, w));
  vec2 perp = vec2(-tan.y, tan.x);
  float v = aUV.y;
  float nz = sqrt(max(0.0, 1.0 - v * v));

  vUV = aUV;
  vModel = model;
  vNormal = vec3(perp * v, nz);
  vThick = aShade.y;
  vBone = aSkin.x;
  vShade = aShade.x;

  int si = int(aSkin.w);
  vInteg = si < 0 ? 1.0 : uSegInteg[si];
  vFlash = si < 0 ? 0.0 : uSegFlash[si];

  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(model, 1.0)).xy, 0.0, 1.0);
}
`;

function buildFragment(materialId: number): string {
  /**
   * Uniformy bufora tła dokładają się WYŁĄCZNIE materiałom, które go czytają.
   * Materiał bez refrakcji nie ma po co trzymać próbnika — a przy okazji nie
   * ma jak przypadkiem sięgnąć po nieistniejący zasób.
   */
  const refract = materialNeedsRefraction(materialId)
    ? /* glsl */ `
uniform sampler2D uRefract;   // KOPIA WARSTWY TŁA, połowa rozdzielczości
uniform vec2 uRefractTexel;   // 1 / rozdzielczość WEWNĘTRZNA (gl_FragCoord → UV)
uniform float uRefractStrength;
uniform float uRefractOn;
`
    : '';
  return /* glsl */ `
${refract}
in vec2 vUV;
in vec2 vModel;
in vec3 vNormal;
in float vThick;
in float vInteg;
in float vBone;
in float vShade;
in float vFlash;

out vec4 finalColor;

uniform vec3 uBaseA;
uniform vec3 uBaseB;
uniform vec3 uSubsurface;
uniform vec3 uFractureCol;
uniform vec3 uFlashCol;
uniform vec3 uInvulnCol;   // CYJAN — informacja mechaniczna, nigdy dekoracja (§9)
uniform float uInvuln;
uniform float uRimStrength;
uniform float uTime;
uniform float uAlpha;

${GLSL_NOISE}
${GLSL_LIGHTING}
${materialSource(materialId)}

void main() {
  vec3 n = normalize(vNormal);
  vec4 c = surface(vUV, n, vModel, vThick, vInteg, vBone);

  // Rim light — najtańszy i najskuteczniejszy mechanizm czytelności sylwetki
  // w grach 2D (§6). Włączony ZAWSZE, na obu postaciach.
  //
  // BŁĄD PIERWSZEJ WERSJI: pas liczony jako pow(1 − |n.z|, p) ma maksimum
  // dokładnie na konturze kości (|v| = 1) — czyli tam, gdzie edge niżej
  // sprowadza alfę do zera, a wyjście jest premultiplied. Rim był policzony
  // poprawnie i pomnożony przez ~0. Pas musi leżeć WEWNĄTRZ sylwetki.
  float av = abs(vUV.y);
  float rim = smoothstep(uRimInner, 0.965, av) * smoothstep(1.0, 0.965, av * 0.985);
  // strona kości: mocniej od strony źródła (uRimDir), słabiej z przeciwnej
  vec2 nd = n.xy / max(1e-4, length(n.xy));
  float side = 0.42 + 0.58 * clamp(dot(nd, uRimDir) * 0.5 + 0.5, 0.0, 1.0);
  rim *= side;
  c.rgb += uRimCol * rim * uRimStrength;

  // kończyny dalszej strony ciała są ciemniejsze — darmowa informacja o głębi
  c.rgb *= vShade;

  // błysk trafienia w segment morfologii (§5): kolor segmentu, krótki zanik
  c.rgb = mix(c.rgb, uFlashCol, clamp(vFlash, 0.0, 1.0));

  // klatki nietykalności: cyjanowa obwódka (§9 — kolor mechaniczny)
  c.rgb += uInvulnCol * uInvuln * (0.15 + 0.85 * rim);

  // miękka krawędź w poprzek kości: darmowy antyaliasing sylwetki
  float edge = smoothstep(1.0, 0.90, abs(vUV.y));
  float a = c.a * edge * uAlpha;

  // wyjście premultiplied — Pixi miesza (ONE, ONE_MINUS_SRC_ALPHA)
  finalColor = vec4(c.rgb * a, a);
}
`;
}

export type SkinOptions = {
  /** nazwy kości — z prefiksu `l_`/`r_` wynika kolejność rysowania i głębia */
  boneNames?: string[];
  /**
   * Bufor tła dla refrakcji (`Pipeline.refraction`). Wymagany przez materiały,
   * dla których `materialNeedsRefraction()` jest prawdą; dla pozostałych
   * ignorowany. Brak bufora przy materiale, który go czyta, NIE jest awarią —
   * materiał schodzi wtedy na barwę własną (`uRefractOn = 0`), bo wolimy
   * kryształ bez refrakcji niż czarny kadr.
   */
  refraction?: TextureSource;
  /** siła załamania w PIKSELACH kadru na krawędzi kości */
  refractStrength?: number;
  palette?: MaterialPalette;
  rimColor?: [number, number, number];
  rimStrength?: number;
  /** |v|, od którego zaczyna się pas rim lightu (0 = całe ciało, 1 = kontur) */
  rimInner?: number;
  /** kierunek światła obrysowego w przestrzeni modelu */
  rimDir?: [number, number];
};

/**
 * Widok postaci: siatka + shader + bufor macierzy kości.
 * Jedna instancja na gracza, tworzona raz na mecz.
 */
export class CharacterView {
  readonly mesh: Mesh<Geometry, Shader>;
  readonly skel: Skeleton;
  /** transformacje kości (cos, sin, tx, ty) — wypełniane co klatkę */
  readonly xf: Float32Array;
  /** kąty lokalne w Q12 — wejście do `computeBones` */
  readonly local: Float32Array;

  private readonly boneUniform: Float32Array;
  private readonly segInteg: Float32Array;
  private readonly segFlash: Float32Array;
  private readonly lightUniforms: Record<string, unknown>;
  private readonly matUniforms: Record<string, unknown>;
  /** `undefined`, gdy materiał nie czyta bufora tła. */
  private readonly refractUniforms: Record<string, unknown> | undefined;
  /** Czy ten widok w ogóle patrzy przez bufor tła — czyta `view.ts`. */
  readonly usesRefraction: boolean;
  readonly vertexCount: number;
  readonly triangleCount: number;

  constructor(skel: Skeleton, opts: SkinOptions = {}) {
    this.skel = skel;
    this.xf = new Float32Array(skel.count * 4);
    this.local = new Float32Array(skel.count);
    this.boneUniform = new Float32Array(MAX_BONES * 4);
    this.segInteg = new Float32Array(MAX_SEG_UNIFORM).fill(1);
    this.segFlash = new Float32Array(MAX_SEG_UNIFORM);

    this.usesRefraction = materialNeedsRefraction(skel.material) && opts.refraction !== undefined;
    const built = buildSkinGeometry(skel, opts.boneNames);
    this.vertexCount = built.vertexCount;
    this.triangleCount = built.triangleCount;

    const pal = opts.palette ?? PALETTES[skel.material] ?? PALETTES[0];
    if (!pal) throw new Error('skin: brak palety materiału');
    const rim = opts.rimColor ?? [0.55, 0.78, 1.0];

    // Bufor tła tylko tam, gdzie materiał go czyta. `Texture.WHITE.source` jest
    // zaślepką na wypadek materiału refrakcyjnego bez włączonego odczepu:
    // WebGL musi mieć CO związać, nawet jeśli shader mnoży to przez zero.
    const chceRefrakcji = materialNeedsRefraction(skel.material);
    // `Texture.WHITE` dotykamy WYŁĄCZNIE dla materiału refrakcyjnego bez
    // odczepu — reszta obsady nie ma powodu budzić statycznej tekstury Pixi.
    const refractSrc = chceRefrakcji ? (opts.refraction ?? Texture.WHITE.source) : undefined;
    const refractRes: Record<string, unknown> = chceRefrakcji && refractSrc !== undefined
      ? {
          uRefract: refractSrc,
          uRefractSampler: refractSrc.style,
          refractUniforms: {
            uRefractTexel: { value: new Float32Array([1 / 1280, 1 / 720]), type: 'vec2<f32>' },
            uRefractStrength: { value: opts.refractStrength ?? 26, type: 'f32' },
            uRefractOn: { value: opts.refraction !== undefined ? 1 : 0, type: 'f32' },
          },
        }
      : {};

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: buildFragment(skel.material), name: `xeno-skin-${skel.material}` },
      resources: {
        ...refractRes,
        skinUniforms: {
          uBones: { value: this.boneUniform, type: 'vec4<f32>', size: MAX_BONES },
          uSegInteg: { value: this.segInteg, type: 'f32', size: MAX_SEG_UNIFORM },
          uSegFlash: { value: this.segFlash, type: 'f32', size: MAX_SEG_UNIFORM },
        },
        matUniforms: {
          uBaseA: { value: new Float32Array(pal.baseA), type: 'vec3<f32>' },
          uBaseB: { value: new Float32Array(pal.baseB), type: 'vec3<f32>' },
          uSubsurface: { value: new Float32Array(pal.subsurface), type: 'vec3<f32>' },
          uFractureCol: { value: new Float32Array(pal.fracture), type: 'vec3<f32>' },
          uFlashCol: { value: new Float32Array([1, 0.95, 0.85]), type: 'vec3<f32>' },
          uInvulnCol: { value: new Float32Array([0.0, 0.85, 1.0]), type: 'vec3<f32>' },
          uInvuln: { value: 0, type: 'f32' },
          uRimStrength: { value: opts.rimStrength ?? 1, type: 'f32' },
          uTime: { value: 0, type: 'f32' },
          uAlpha: { value: 1, type: 'f32' },
        },
        lightUniforms: {
          uLights: { value: new Float32Array(8 * 4), type: 'vec4<f32>', size: 8 },
          uLightCol: { value: new Float32Array(8 * 3), type: 'vec3<f32>', size: 8 },
          uLightCount: { value: 0, type: 'i32' },
          uKeyDir: { value: new Float32Array([-0.35, -0.55, 0.76]), type: 'vec3<f32>' },
          uKeyCol: { value: new Float32Array([1.0, 0.94, 0.86]), type: 'vec3<f32>' },
          uAmbient: { value: new Float32Array([0.16, 0.2, 0.28]), type: 'vec3<f32>' },
          uRimCol: { value: new Float32Array(rim), type: 'vec3<f32>' },
          uRimInner: { value: opts.rimInner ?? 0.42, type: 'f32' },
          uRimDir: { value: new Float32Array(opts.rimDir ?? [-0.85, -0.53]), type: 'vec2<f32>' },
        },
      },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry: built.geometry, shader });
    if (materialNeedsBlend(skel.material)) this.mesh.blendMode = 'normal';
    this.lightUniforms = shader.resources.lightUniforms.uniforms as Record<string, unknown>;
    this.matUniforms = shader.resources.matUniforms.uniforms as Record<string, unknown>;
    this.refractUniforms = chceRefrakcji
      ? (shader.resources.refractUniforms.uniforms as Record<string, unknown>)
      : undefined;

    // bind pose od razu, żeby postać istniała jeszcze przed pierwszym tickiem
    this.local.set(intToFloat(skel.rest));
    this.applyBones(0, 0);
  }

  /** Liczy kinematykę z bieżących `local` i wysyła macierze do uniformu. */
  applyBones(rootX: number, rootY: number): void {
    computeBones(this.skel, this.local, rootX, rootY, this.xf);
    this.boneUniform.set(this.xf.subarray(0, Math.min(this.xf.length, MAX_BONES * 4)));
  }

  /**
   * Rozdzielczość WEWNĘTRZNA render targetu — z niej `gl_FragCoord` zamienia się
   * na UV bufora tła. Wołane przy każdej zmianie rozmiaru; bez tego refrakcja
   * po zmianie okna próbkowałaby nie ten piksel, co trzeba, i to CICHO.
   */
  setTargetSize(width: number, height: number): void {
    const u = this.refractUniforms;
    if (u === undefined) return;
    (u.uRefractTexel as Float32Array).set([1 / Math.max(1, width), 1 / Math.max(1, height)]);
  }

  setPosition(x: number, y: number, facing: number): void {
    this.mesh.position.set(x, y);
    this.mesh.scale.set(facing >= 0 ? 1 : -1, 1);
  }

  setSegment(seg: number, integrity01: number, flash: number): void {
    if (seg < 0 || seg >= MAX_SEG_UNIFORM) return;
    this.segInteg[seg] = clamp(integrity01, 0, 1);
    this.segFlash[seg] = clamp(flash, 0, 1);
  }

  setInvuln(v: number): void {
    this.matUniforms.uInvuln = clamp(v, 0, 1);
  }

  setTime(t: number): void {
    this.matUniforms.uTime = t;
  }

  setAlpha(a: number): void {
    this.matUniforms.uAlpha = clamp(a, 0, 1);
  }

  /** Kolor rim light — przeciwny do tła areny (§6). */
  setRim(r: number, g: number, b: number, strength: number): void {
    const c = this.lightUniforms.uRimCol as Float32Array;
    c[0] = r;
    c[1] = g;
    c[2] = b;
    this.matUniforms.uRimStrength = strength;
  }

  /** Kierunek światła obrysowego w przestrzeni modelu (nie musi być znormalizowany). */
  setRimDir(x: number, y: number): void {
    const len = Math.hypot(x, y) || 1;
    const d = this.lightUniforms.uRimDir as Float32Array;
    d[0] = x / len;
    d[1] = y / len;
  }

  setAmbient(r: number, g: number, b: number): void {
    const c = this.lightUniforms.uAmbient as Float32Array;
    c[0] = r;
    c[1] = g;
    c[2] = b;
  }

  setKeyLight(dir: [number, number, number], col: [number, number, number]): void {
    (this.lightUniforms.uKeyDir as Float32Array).set(dir);
    (this.lightUniforms.uKeyCol as Float32Array).set(col);
  }

  /**
   * Światła punktowe w przestrzeni MODELU postaci (max 8, §6).
   * `data` = [x, y, zasięg, moc] × n, `cols` = [r, g, b] × n.
   */
  setLights(data: Float32Array, cols: Float32Array, count: number): void {
    (this.lightUniforms.uLights as Float32Array).set(data.subarray(0, count * 4));
    (this.lightUniforms.uLightCol as Float32Array).set(cols.subarray(0, count * 3));
    this.lightUniforms.uLightCount = count;
  }
}

function intToFloat(src: Int32Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] ?? 0;
  return out;
}

export type SkinGeometry = {
  geometry: Geometry;
  vertexCount: number;
  triangleCount: number;
};

/**
 * Siatka postaci jako obiekt GPU. Cała matematyka siedzi w `skin-build.ts`
 * (bez pixi, z testami) — tu zostaje wyłącznie opakowanie w `Geometry`.
 * Wołane RAZ, przy wczytaniu postaci.
 */
export function buildSkinGeometry(skel: Skeleton, names?: string[]): SkinGeometry {
  const a = buildSkinArrays(skel, names);
  const geometry = new Geometry({
    attributes: {
      aPosition: { buffer: a.position, format: 'float32x2' },
      aParentPos: { buffer: a.parentPosition, format: 'float32x2' },
      aUV: { buffer: a.uv, format: 'float32x2' },
      aSkin: { buffer: a.skin, format: 'float32x4' },
      aShade: { buffer: a.shade, format: 'float32x2' },
    },
    indexBuffer: a.index,
  });
  return { geometry, vertexCount: a.vertexCount, triangleCount: a.triangleCount };
}
