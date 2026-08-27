// Overlay treningowy — pudełka, 05-RENDER §8.
//
// JEDNA RZECZ, KTÓRA JEST TU WAŻNIEJSZA OD WSZYSTKIEGO INNEGO:
//
//     ten plik NIE LICZY pudełek. Bierze je z `SimRead.boxes()`.
//
// `packages/sim/src/read.ts` woła `buildHitBoxes` i `buildHurtBoxes` z
// `combat.ts` — te same funkcje, po których w tej samej klatce chodzi
// rozstrzyganie trafień, udowodnione przemiatem progowym po siatce 1/256 u
// i siedmioma mutacjami. Każda kopia tej logiki po stronie renderu byłaby
// TRZECIĄ implementacją czytania tego samego bufora, a overlay wygląda tak samo,
// kiedy kłamie. Klient miał już taką kopię (`greybox.collectBoxes()`, kłamała
// w dwóch miejscach) i została usunięta — nie wracamy do niej tutaj.
//
// Rysowanie: JEDEN instanced draw call na wszystkie pudełka obu graczy.
// Bufor instancji preallokowany, `Graphics` nie ma w tym pakiecie w ogóle (§7).
//
// Czego tu NIE MA i być nie powinno: licznika klatek, wykresu A, listy wejść.
// To jest tekst i wykresy, czyli robota `packages/ui` (Svelte, DOM) — tekst
// w Pixi kosztowałby atlas i draw call w budżecie, a informacja jest ta sama.

import { Buffer, BufferUsage, Geometry, Mesh, Shader } from 'pixi.js';
import { BoxKind, type BoxList, type SimRead, type SimState } from '@xeno/proto';

/** Ile pudełek na gracza mieści bufor. Pushbox + hurtboxy + hitboxy z zapasem. */
const PER_PLAYER = 24;
const PLAYERS = 2;

/** Grubość obrysu w jednostkach ŚWIATA — stała, niezależna od rozmiaru pudełka. */
const BORDER = 0.022;

/**
 * Kolory z §8. Czerwony/niebieski/żółty/fiolet nie są tu ozdobą — to jest
 * konwencja, którą każdy gracz bijatyki zna z innych gier, a overlay ma być
 * czytelny bez legendy.
 */
const COLORS: Record<number, [number, number, number]> = {
  [BoxKind.Hit]: [1.0, 0.22, 0.2],
  [BoxKind.Hurt]: [0.28, 0.55, 1.0],
  [BoxKind.Push]: [1.0, 0.85, 0.2],
  [BoxKind.Throw]: [0.78, 0.32, 1.0],
};

const VERT = /* glsl */ `
in vec2 aCorner;   // -0.5..0.5
in vec4 aBox;      // środek x, y oraz PEŁNE w, h — dokładnie format BoxList
in vec4 aColor;

out vec2 vLocal;
out vec2 vHalf;
out vec4 vColor;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

void main() {
  vLocal = aCorner * 2.0;
  vHalf = abs(aBox.zw) * 0.5;
  vColor = aColor;
  vec2 world = aBox.xy + aCorner * aBox.zw;
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(world, 1.0)).xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
in vec2 vLocal;
in vec2 vHalf;
in vec4 vColor;
out vec4 finalColor;

uniform float uBorder;   // grubość obrysu w jednostkach świata

void main() {
  // Odległość od krawędzi pudełka w jednostkach ŚWIATA — dzięki temu obrys ma
  // tę samą grubość na pushboxie i na maleńkim hitboxie kosy.
  vec2 d = (1.0 - abs(vLocal)) * vHalf;
  float edge = min(d.x, d.y);
  float border = 1.0 - smoothstep(0.0, uBorder, edge);

  // Wypełnienie ledwie widoczne, obrys mocny: overlay ma pokazywać ZASIĘG,
  // a nie zasłaniać postać, na którą gracz właśnie patrzy (§9).
  float a = mix(0.16, 0.9, border);
  vec3 col = vColor.rgb * mix(0.85, 1.35, border);
  a *= vColor.a;
  finalColor = vec4(col * a, a);
}
`;

export class DebugOverlay {
  readonly mesh: Mesh<Geometry, Shader>;

  /** Listy pudełek per gracz — wypełniane przez `sample()`, czytelne z zewnątrz. */
  readonly lists: BoxList[];

  private readonly box: Float32Array;
  private readonly color: Float32Array;
  private readonly boxBuf: Buffer;
  private readonly colorBuf: Buffer;
  private readonly geometry: Geometry;
  private readonly cap = PER_PLAYER * PLAYERS;
  private enabled = false;

  constructor() {
    this.lists = [];
    for (let p = 0; p < PLAYERS; p++) {
      this.lists.push({ count: 0, data: new Float32Array(PER_PLAYER * 6) });
    }

    this.box = new Float32Array(this.cap * 4);
    this.color = new Float32Array(this.cap * 4);
    this.boxBuf = new Buffer({ data: this.box, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });
    this.colorBuf = new Buffer({ data: this.color, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });

    this.geometry = new Geometry({
      attributes: {
        aCorner: { buffer: new Float32Array([-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5]), format: 'float32x2' },
        aBox: { buffer: this.boxBuf, format: 'float32x4', instance: true },
        aColor: { buffer: this.colorBuf, format: 'float32x4', instance: true },
      },
      indexBuffer: new Uint32Array([0, 1, 2, 0, 2, 3]),
      instanceCount: 0,
    });

    const shader = Shader.from({
      gl: { vertex: VERT, fragment: FRAG, name: 'xeno-boxes' },
      resources: { boxUniforms: { uBorder: { value: BORDER, type: 'f32' } } },
    });

    this.mesh = new Mesh<Geometry, Shader>({ geometry: this.geometry, shader });
    this.mesh.visible = false;
  }

  /** Czy overlay jest rysowany. Listy pudełek wypełniają się NIEZALEŻNIE od tego. */
  setEnabled(on: boolean): void {
    this.enabled = on;
    this.mesh.visible = on && this.geometry.instanceCount > 0;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Pobranie pudełek z symulacji. Wołane KAŻDĄ klatkę, także przy wyłączonym
   * overlayu — bo z pushboxa (pudełko [0] każdej listy) korzysta też cień
   * pod postacią, a druga ścieżka odczytu tej samej rzeczy to dokładnie ten
   * rodzaj rozjazdu, który ten plik ma likwidować.
   */
  sample(read: SimRead, state: SimState): void {
    for (let p = 0; p < PLAYERS; p++) {
      const list = this.lists[p];
      if (list !== undefined) read.boxes(state, p, list);
    }
  }

  /** Połowa szerokości pushboxa gracza — dla cienia-bloba (`floor.setShadow`). */
  pushHalfWidth(player: number): number {
    const list = this.lists[player];
    if (list === undefined || list.count === 0) return 0.5;
    // pushbox jest zawsze pierwszy — kontrakt `SimRead.boxes()`
    return (list.data[3] ?? 1) * 0.5;
  }

  /**
   * ROZGRZEWKA SHADERA — jedno pudełko o pomijalnym rozmiarze, rysowane raz
   * przy wczytaniu. Bez niej program kompiluje się w klatce, w której gracz
   * włącza overlay, i tryb treningowy zacina się na wejściu.
   *
   * To NIE JEST pudełko wymyślone przez render: jest zerowe, rysowane jeden
   * raz poza meczem i natychmiast czyszczone. Wszystkie pudełka, które kiedykolwiek
   * coś pokazują, pochodzą z `SimRead.boxes()`.
   */
  prewarm(): void {
    this.box.set([0, 0, 0.002, 0.002], 0);
    this.color.set([1, 1, 1, 1], 0);
    this.boxBuf.update(16);
    this.colorBuf.update(16);
    this.geometry.instanceCount = 1;
    this.mesh.visible = true;
  }

  /** Wysokość pushboxa gracza — cień i pozycja błysku liczą się z niej. */
  pushHeight(player: number): number {
    const list = this.lists[player];
    if (list === undefined || list.count === 0) return 1.8;
    return list.data[4] ?? 1.8;
  }

  /** Zapis pudełek do bufora instancji. Nic nie robi, gdy overlay jest wyłączony. */
  upload(): void {
    if (!this.enabled) {
      this.geometry.instanceCount = 0;
      this.mesh.visible = false;
      return;
    }
    let n = 0;
    for (let p = 0; p < PLAYERS; p++) {
      const list = this.lists[p];
      if (list === undefined) continue;
      for (let i = 0; i < list.count && n < this.cap; i++) {
        const o = i * 6;
        const kind = list.data[o] ?? 0;
        const col = COLORS[kind] ?? COLORS[BoxKind.Hurt];
        if (col === undefined) continue;
        const d = n * 4;
        this.box[d] = list.data[o + 1] ?? 0;
        this.box[d + 1] = list.data[o + 2] ?? 0;
        this.box[d + 2] = list.data[o + 3] ?? 0;
        this.box[d + 3] = list.data[o + 4] ?? 0;
        this.color[d] = col[0];
        this.color[d + 1] = col[1];
        this.color[d + 2] = col[2];
        // Gracz 1 lekko przygaszony — dwa komplety pudełek na sobie są
        // nieczytelne, a to na SWOJE pudełka gracz patrzy w treningu.
        this.color[d + 3] = p === 0 ? 1 : 0.72;
        n++;
      }
    }
    this.geometry.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.boxBuf.update(n * 4 * 4);
      this.colorBuf.update(n * 4 * 4);
    }
  }
}
