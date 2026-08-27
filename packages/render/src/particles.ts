// Cząstki — 05-RENDER §5 (tabela „Cząstki") i §7 (zakaz draw calla na sztukę).
//
// JEDEN INSTANCED DRAW CALL NA TYP. Nie jeden na cząstkę, nie jeden na burst.
// Bufor instancji jest preallokowany na maksimum i nigdy nie rośnie: w pętli
// klatki nie powstaje ani jeden obiekt, a jedyne, co dotyka GPU, to `update()`
// na buforze wierzchołków (jedyna forma zmiennej geometrii, na którą §7
// pozwala — „Mesh z aktualizowanym buforem albo shader").
//
// Dwa typy, bo tyle rozróżnia spec:
//   SPARK — zwykłe trafienie: iskry/rozbryzg, blending addytywny,
//   SHARD — Rend: odłamki materii gatunku, blending normalny, wirują i opadają.
//
// Symulacja cząstek jest CZYSTO KOSMETYCZNA i żyje wyłącznie tutaj. W buforze
// stanu jej nie ma i mieć nie może (01-ARCHITEKTURA §3: „czegokolwiek, co czyta
// tylko render"). Wyzwalaczem nie jest zegar, tylko licznik z symulacji
// (`hitsparkSeq`, `playerFractures`) — dzięki temu ten sam replay sypie iskrami
// w tych samych klatkach.
//
// LIMIT POKRYCIA (§9): przekroczenie ścina ALFĘ, nie liczbę cząstek. Ścinanie
// liczby daje migotanie — cząstka znika w połowie życia i oko to łapie.

import { Buffer, BufferUsage, Geometry, Mesh, Shader } from 'pixi.js';
import { clamp } from './math.ts';

export const ParticleKind = { Spark: 0, Shard: 1 } as const;
export type ParticleKindId = (typeof ParticleKind)[keyof typeof ParticleKind];

/** Pojemność bufora instancji per typ. Preallokowana raz, na maksimum. */
const CAPACITY: Record<number, number> = { [ParticleKind.Spark]: 256, [ParticleKind.Shard]: 128 };

/** Pola jednej cząstki w tablicy stanu CPU. */
const P_X = 0;
const P_Y = 1;
const P_VX = 2;
const P_VY = 3;
const P_LIFE = 4;
const P_LIFE0 = 5;
const P_SIZE = 6;
const P_ROT = 7;
const P_SPIN = 8;
const P_R = 9;
const P_G = 10;
const P_B = 11;
const P_FIELDS = 12;

/** Ile ułamka kadru wolno zakryć cząstkom, zanim alfa zacznie schodzić (§9). */
const COVERAGE_LIMIT = 0.18;

const VERT = /* glsl */ `
in vec2 aCorner;     // róg quada w [-0.5, 0.5]²
in vec4 aInst;       // x, y w ŚWIECIE, rozmiar, obrót
in vec4 aTint;       // r, g, b, alfa

out vec2 vLocal;
out vec4 vTint;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

void main() {
  vLocal = aCorner * 2.0;                 // -1..1, wygodne dla masek radialnych
  vTint = aTint;

  float c = cos(aInst.w);
  float s = sin(aInst.w);
  vec2 p = vec2(aCorner.x * c - aCorner.y * s, aCorner.x * s + aCorner.y * c) * aInst.z;
  vec2 world = aInst.xy + p;

  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(world, 1.0)).xy, 0.0, 1.0);
}
`;

/** Kształt cząstki wypalany w programie — dwa typy, dwa programy, zero gałęzi. */
function buildFragment(kind: number): string {
  const shape =
    kind === ParticleKind.Spark
      ? /* glsl */ `
  // Iskra: jasny rdzeń z miękkim halo. Rdzeń jest OSTRY, bo to on niesie
  // informację „tu doszło trafienie"; halo tylko dokłada ciepła.
  float d = length(vLocal);
  float core = smoothstep(0.55, 0.0, d);
  float halo = smoothstep(1.0, 0.25, d);
  float a = core + halo * 0.35;
  vec3 col = vTint.rgb * (0.6 + 1.4 * core);
`
      : /* glsl */ `
  // Odłamek: kanciasty, z jasną krawędzią natarcia. Kwadrat z rozmytym brzegiem
  // czyta się jako materia, a nie jako iskra — i o to w Rendzie chodzi.
  vec2 q = abs(vLocal);
  float box = 1.0 - max(q.x, q.y);
  float a = smoothstep(0.0, 0.22, box);
  float edge = smoothstep(0.34, 0.0, box);
  vec3 col = mix(vTint.rgb, vTint.rgb * 2.2 + 0.15, edge);
`;

  return /* glsl */ `
in vec2 vLocal;
in vec4 vTint;
out vec4 finalColor;

uniform float uCoverScale;   // ścięcie alfy przy przekroczonym pokryciu (§9)

void main() {
${shape}
  float alpha = clamp(a, 0.0, 1.0) * vTint.a * uCoverScale;
  if (alpha <= 0.002) discard;
  // premultiplied — Pixi miesza (ONE, ONE_MINUS_SRC_ALPHA), a przy blendzie
  // addytywnym alfa i tak wchodzi tylko przez pomnożony kolor
  finalColor = vec4(col * alpha, alpha);
}
`;
}

/** Jeden typ cząstek: stan CPU + bufor instancji + jeden Mesh. */
class ParticleType {
  readonly mesh: Mesh<Geometry, Shader>;

  private readonly state: Float32Array;
  private readonly inst: Float32Array;
  private readonly tint: Float32Array;
  private readonly instBuf: Buffer;
  private readonly tintBuf: Buffer;
  private readonly geometry: Geometry;
  private readonly uniforms: Record<string, unknown>;
  private readonly cap: number;
  /** ile slotów puli jest zajętych — cząstki żywe leżą gęsto od zera */
  private live = 0;

  constructor(kind: number, cap: number) {
    this.cap = cap;
    this.state = new Float32Array(cap * P_FIELDS);
    this.inst = new Float32Array(cap * 4);
    this.tint = new Float32Array(cap * 4);

    const corner = new Float32Array([-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5]);
    this.instBuf = new Buffer({ data: this.inst, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });
    this.tintBuf = new Buffer({ data: this.tint, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });

    this.geometry = new Geometry({
      attributes: {
        aCorner: { buffer: corner, format: 'float32x2' },
        aInst: { buffer: this.instBuf, format: 'float32x4', instance: true },
        aTint: { buffer: this.tintBuf, format: 'float32x4', instance: true },
      },
      indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
      instanceCount: 0,
    });

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: buildFragment(kind), name: `xeno-particles-${kind}` },
      resources: {
        particleUniforms: { uCoverScale: { value: 1, type: 'f32' } },
      },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry: this.geometry, shader });
    this.mesh.blendMode = kind === ParticleKind.Spark ? 'add' : 'normal';
    this.mesh.visible = false;
    this.uniforms = shader.resources.particleUniforms.uniforms as Record<string, unknown>;
  }

  get count(): number {
    return this.live;
  }

  /**
   * Nowa cząstka. Gdy pula jest pełna, NADPISUJEMY NAJSTARSZĄ (slot 0), a nie
   * odrzucamy nową: świeże trafienie ma być widoczne nawet w gęstym combo.
   */
  spawn(
    x: number,
    y: number,
    vx: number,
    vy: number,
    life: number,
    size: number,
    rot: number,
    spin: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const i = this.live < this.cap ? this.live++ : 0;
    const o = i * P_FIELDS;
    this.state[o + P_X] = x;
    this.state[o + P_Y] = y;
    this.state[o + P_VX] = vx;
    this.state[o + P_VY] = vy;
    this.state[o + P_LIFE] = life;
    this.state[o + P_LIFE0] = life;
    this.state[o + P_SIZE] = size;
    this.state[o + P_ROT] = rot;
    this.state[o + P_SPIN] = spin;
    this.state[o + P_R] = r;
    this.state[o + P_G] = g;
    this.state[o + P_B] = b;
  }

  /**
   * Krok warstwy: całkowanie, zwijanie martwych slotów, zapis bufora instancji.
   * Zwraca sumę pól cząstek w jednostkach świata — z niej liczy się pokrycie.
   */
  step(dt: number, gravity: number, drag: number): number {
    let n = 0;
    let area = 0;
    for (let i = 0; i < this.live; i++) {
      const o = i * P_FIELDS;
      const life = (this.state[o + P_LIFE] ?? 0) - dt;
      if (life <= 0) continue;

      const damp = Math.max(0, 1 - drag * dt);
      const vx = (this.state[o + P_VX] ?? 0) * damp;
      const vy = (this.state[o + P_VY] ?? 0) * damp + gravity * dt;
      const x = (this.state[o + P_X] ?? 0) + vx * dt;
      const y = (this.state[o + P_Y] ?? 0) + vy * dt;
      const rot = (this.state[o + P_ROT] ?? 0) + (this.state[o + P_SPIN] ?? 0) * dt;

      // zwijanie w miejscu: żywa cząstka schodzi na slot `n`
      const d = n * P_FIELDS;
      this.state[d + P_X] = x;
      this.state[d + P_Y] = y;
      this.state[d + P_VX] = vx;
      this.state[d + P_VY] = vy;
      this.state[d + P_LIFE] = life;
      const life0 = this.state[o + P_LIFE0] ?? 1;
      this.state[d + P_LIFE0] = life0;
      const size = this.state[o + P_SIZE] ?? 0;
      this.state[d + P_SIZE] = size;
      this.state[d + P_ROT] = rot;
      this.state[d + P_SPIN] = this.state[o + P_SPIN] ?? 0;
      const r = this.state[o + P_R] ?? 1;
      const g = this.state[o + P_G] ?? 1;
      const b = this.state[o + P_B] ?? 1;
      this.state[d + P_R] = r;
      this.state[d + P_G] = g;
      this.state[d + P_B] = b;

      // t = 1 na starcie, 0 przy zgonie
      const t = life / Math.max(1e-4, life0);
      const shown = size * (0.35 + 0.65 * t);
      const io = n * 4;
      this.inst[io] = x;
      this.inst[io + 1] = y;
      this.inst[io + 2] = shown;
      this.inst[io + 3] = rot;
      this.tint[io] = r;
      this.tint[io + 1] = g;
      this.tint[io + 2] = b;
      this.tint[io + 3] = t * t;

      area += shown * shown;
      n++;
    }
    this.live = n;
    this.geometry.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      // JEDEN upload na typ na klatkę, tylko zajęta część bufora
      this.instBuf.update(n * 4 * 4);
      this.tintBuf.update(n * 4 * 4);
    }
    return area;
  }

  setCoverScale(v: number): void {
    this.uniforms.uCoverScale = v;
  }

  clear(): void {
    this.live = 0;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
  }

  /**
   * Jedna instancja o pomijalnym rozmiarze, żeby program shadera skompilował
   * się przy WCZYTANIU, a nie przy pierwszym trafieniu. Patrz `Particles.prewarm`.
   */
  prewarm(): void {
    this.inst.set([0, 0, 0.002, 0], 0);
    this.tint.set([1, 1, 1, 1], 0);
    this.instBuf.update(16);
    this.tintBuf.update(16);
    this.geometry.instanceCount = 1;
    this.mesh.visible = true;
  }
}

export type ParticlesOptions = {
  /** grawitacja areny (AR_ENV_G) — odłamki opadają zgodnie z planetą */
  gravity?: number;
  /** gęstość atmosfery (AR_ENV_RHO) — opór ośrodka */
  rho?: number;
};

export class Particles {
  private readonly types: ParticleType[];
  /** deterministyczne ziarno — ten sam replay ma sypać tak samo */
  private rng = 0x9e3779b9;
  private gravity = 20;
  private drag = 1.2;
  private reduce = false;

  constructor(opts: ParticlesOptions = {}) {
    this.types = [
      new ParticleType(ParticleKind.Spark, CAPACITY[ParticleKind.Spark] ?? 256),
      new ParticleType(ParticleKind.Shard, CAPACITY[ParticleKind.Shard] ?? 128),
    ];
    this.setEnv(opts.gravity ?? 1, opts.rho ?? 1);
  }

  /** Meshe do dołożenia do warstwy `fx` — dwa, po jednym na typ. */
  get meshes(): Mesh<Geometry, Shader>[] {
    return this.types.map((t) => t.mesh);
  }

  get count(): number {
    return (this.types[0]?.count ?? 0) + (this.types[1]?.count ?? 0);
  }

  /** Wektor środowiska areny: odłamki opadają z `G`, a `rho` je hamuje. */
  setEnv(G: number, rho: number): void {
    this.gravity = 20 * Math.max(0.05, G);
    this.drag = 0.6 + 1.4 * Math.max(0, rho);
  }

  setReduceEffects(on: boolean): void {
    this.reduce = on;
  }

  /** Ziarno generatora — ustawiane z licznika symulacji, nie z zegara. */
  seed(v: number): void {
    this.rng = (v * 2654435761) >>> 0 || 1;
  }

  private rand(): number {
    let s = this.rng;
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    this.rng = s;
    return s / 4294967296;
  }

  /**
   * Wysyp cząstek wzdłuż wektora uderzenia. `dirX/dirY` nie musi być
   * znormalizowany; `power` 0..1 skaluje prędkość i rozmiar.
   */
  burst(
    kind: ParticleKindId,
    x: number,
    y: number,
    dirX: number,
    dirY: number,
    power: number,
    r: number,
    g: number,
    b: number,
    count: number,
  ): void {
    const t = this.types[kind];
    if (t === undefined) return;
    const n = this.reduce ? Math.ceil(count * 0.4) : count;
    const len = Math.hypot(dirX, dirY) || 1;
    const ux = dirX / len;
    const uy = dirY / len;
    const p = clamp(power, 0, 1);
    const spark = kind === ParticleKind.Spark;

    for (let i = 0; i < n; i++) {
      // stożek wokół wektora uderzenia — nie kula, bo iskry lecą OD ciosu
      const spread = (this.rand() - 0.5) * (spark ? 1.5 : 2.4);
      const cs = Math.cos(spread);
      const sn = Math.sin(spread);
      const dx = ux * cs - uy * sn;
      const dy = ux * sn + uy * cs;
      const speed = (spark ? 3.5 : 2.0) * (0.35 + 0.65 * this.rand()) * (0.4 + 0.6 * p);
      t.spawn(
        x,
        y,
        dx * speed,
        dy * speed,
        (spark ? 0.18 : 0.5) + this.rand() * (spark ? 0.22 : 0.6),
        (spark ? 0.14 : 0.16) * (0.6 + 0.8 * this.rand()) * (0.7 + 0.5 * p),
        this.rand() * 6.283,
        (this.rand() - 0.5) * (spark ? 2 : 14),
        r,
        g,
        b,
      );
    }
  }

  /**
   * Krok warstwy. `viewArea` to pole kadru w jednostkach świata — dzieli się
   * przez nie sumaryczne pole cząstek, żeby limit pokrycia z §9 był limitem
   * EKRANU, a nie limitem sztuk.
   */
  step(dt: number, viewArea: number): void {
    let area = 0;
    for (const t of this.types) area += t.step(dt, this.gravity, this.drag);
    const cover = viewArea > 0 ? area / viewArea : 0;
    const scale = cover > COVERAGE_LIMIT ? COVERAGE_LIMIT / cover : 1;
    const out = this.reduce ? scale * 0.5 : scale;
    for (const t of this.types) t.setCoverScale(out);
  }

  reset(): void {
    for (const t of this.types) t.clear();
  }

  /**
   * ROZGRZEWKA SHADERÓW. Bez niej program cząstek kompiluje się dopiero
   * w klatce PIERWSZEGO TRAFIENIA — zmierzone na M2: pojedyncza klatka 155 ms
   * dokładnie w momencie ciosu, czyli w najgorszej możliwej chwili. Kompilacja
   * ma się odbyć przy wczytaniu, kiedy i tak stoi ekran ładowania.
   *
   * Wołane RAZ, przez `createView()`, przed pierwszą klatką gry.
   */
  prewarm(): void {
    for (const t of this.types) t.prewarm();
  }
}
