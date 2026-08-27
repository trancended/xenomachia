// MODEL pixi.js na potrzeby jednego testu: `resize.test.ts`.
//
// PO CO TO ISTNIEJE
//
// Reszta `packages/render/test/` celowo NIE dotyka pixi.js — dzięki temu chodzi
// w gołym `node --test`, bez GPU i bez DOM-u. Ale defekt, przez który potok nie
// mógł zostać domyślną warstwą, mieszkał dokładnie na styku z pixi:
//
//     TypeError: Cannot read properties of null (reading '0')
//       at BindGroup.setResource
//       at PostStack.setSource
//       at Pipeline.rebuildTarget
//       at Pipeline.resize
//
// Żaden test nad czystymi funkcjami tego nie widzi, bo to nie jest defekt
// arytmetyki rozmiarów — to jest defekt CYKLU ŻYCIA zasobu GPU. Ten plik
// modeluje więc dokładnie tę jedną rzecz z pixi, którą trzeba modelować:
//
//     zniszczenie `TextureSource` UNIEWAŻNIA grupy wiązań, które go trzymają,
//     a każde późniejsze użycie takiej grupy rzuca.
//
// UCZCIWOŚĆ MODELU JEST SPRAWDZANA W TEŚCIE. `resize.test.ts` zaczyna się od
// KONTROLI NEGATYWNEJ: odtwarza wprost stary wzorzec („zniszcz teksturę, stwórz
// nową, przepnij zasób shadera") i wymaga, żeby model rzucił. Gdyby model
// przestał rzucać, kontrola pada i cały plik unieważnia się sam, zamiast
// świecić na zielono nad niczym. Model, którego nie da się zapalić na czerwono,
// nie jest testem — jest dekoracją.
//
// Model NIE odwzorowuje rasteryzacji, mieszania, kolejności rysowania ani
// niczego, co widać na ekranie. Do tego jest `tools/capture.ts resize`, który
// robi to samo w prawdziwym Chrome na prawdziwym GPU.

/** Zliczanie do asercji „nic nie zostało zniszczone przy zmianie rozmiaru". */
export const stats = {
  texturesCreated: 0,
  texturesDestroyed: 0,
  sourceResizes: 0,
  bindGroupRebinds: 0,
  renders: 0,
};

export function resetStats(): void {
  stats.texturesCreated = 0;
  stats.texturesDestroyed = 0;
  stats.sourceResizes = 0;
  stats.bindGroupRebinds = 0;
  stats.renders = 0;
}

// ---------------------------------------------------------------------------
// Zasoby
// ---------------------------------------------------------------------------

/**
 * Grupa wiązań. Trzyma zasoby w TABLICY — i to jest cała istota defektu:
 * `destroy()` zasobu zeruje tę tablicę, a `setResource()` czyta z niej indeks.
 */
class BindGroup {
  resources: unknown[] | null = [];

  setResource(value: unknown, index: number): void {
    stats.bindGroupRebinds++;
    // DOKŁADNIE ta linia rzuca w prawdziwym pixi: `resources` jest `null`,
    // bo tekstura, którą grupa trzymała, została zniszczona. Rzutowanie jest
    // celowe — modelujemy pole, które w pixi NIE jest deklarowane jako
    // nullowalne, a mimo to bywa `null` po zniszczeniu zasobu.
    const live = this.resources as unknown as unknown[];
    void live[index];
    live[index] = value;
  }

  invalidate(): void {
    this.resources = null as unknown as unknown[];
  }
}

export class TextureSource {
  static defaultOptions: { scaleMode: string } = { scaleMode: 'linear' };

  width: number;
  height: number;
  scaleMode = 'linear';
  destroyed = false;
  readonly style = { id: 'style' };
  /** grupy wiązań, które trzymają ten zasób — pixi robi to samo przez `_onSourceDestroy` */
  readonly boundTo: BindGroup[] = [];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  resize(width: number, height: number): void {
    if (this.destroyed) throw new Error('TextureSource.resize na zniszczonym zasobie');
    stats.sourceResizes++;
    this.width = width;
    this.height = height;
  }

  destroy(): void {
    this.destroyed = true;
    stats.texturesDestroyed++;
    for (const bg of this.boundTo) bg.invalidate();
    this.boundTo.length = 0;
  }
}

export class RenderTexture {
  readonly source: TextureSource;

  private constructor(width: number, height: number) {
    this.source = new TextureSource(width, height);
    stats.texturesCreated++;
  }

  static create(opts: { width: number; height: number; antialias?: boolean; dynamic?: boolean }): RenderTexture {
    return new RenderTexture(opts.width, opts.height);
  }

  get width(): number {
    return this.source.width;
  }
  get height(): number {
    return this.source.height;
  }

  resize(width: number, height: number): void {
    this.source.resize(width, height);
  }

  destroy(_deep?: boolean): void {
    this.source.destroy();
  }
}

// ---------------------------------------------------------------------------
// Shader
// ---------------------------------------------------------------------------

type UniformGroup = { uniforms: Record<string, unknown> };

export class Shader {
  readonly bindGroup = new BindGroup();
  readonly resources: Record<string, unknown>;

  private constructor(resources: Record<string, unknown>) {
    // Uniformy zostają zwykłymi obiektami; tekstury i style idą przez grupę
    // wiązań i dostają w niej swój indeks — ten sam, po który sięga
    // `setResource()` przy przepięciu.
    const own: Record<string, unknown> = {};
    const slots = new Map<string, number>();
    let slot = 0;
    for (const [key, value] of Object.entries(resources)) {
      const group = asUniformGroup(value);
      if (group !== null) {
        // pixi zamienia opis `{ uSize: { value, type } }` na grupę uniformów
        // z płaskim `.uniforms` — kod postu pisze potem wprost do niego
        own[key] = group;
        continue;
      }
      own[key] = value;
      slots.set(key, slot);
      this.bind(value, slot);
      slot++;
    }
    const bindGroup = this.bindGroup;
    this.resources = new Proxy(own, {
      set(target, prop: string, value: unknown): boolean {
        const idx = slots.get(prop);
        if (idx !== undefined) {
          // TU rzuca prawdziwe pixi, gdy grupa została unieważniona.
          bindGroup.setResource(value, idx);
          if (value instanceof TextureSource) {
            if (value.destroyed) throw new Error('przypięcie ZNISZCZONEGO TextureSource do shadera');
            value.boundTo.push(bindGroup);
          }
        }
        target[prop] = value;
        return true;
      },
    });
  }

  static from(desc: { gl?: unknown; resources: Record<string, unknown> }): Shader {
    return new Shader(desc.resources);
  }

  private bind(value: unknown, index: number): void {
    this.bindGroup.resources![index] = value;
    if (value instanceof TextureSource) value.boundTo.push(this.bindGroup);
  }

  /** Czy shader nadaje się do rysowania — czyli czy żaden jego zasób nie zginął. */
  assertUsable(where: string): void {
    if (this.bindGroup.resources === null) {
      throw new Error(`${where}: grupa wiązań unieważniona (zasób zniszczony)`);
    }
    for (const r of this.bindGroup.resources) {
      if (r instanceof TextureSource && r.destroyed) {
        throw new Error(`${where}: shader rysuje ze ZNISZCZONEJ tekstury`);
      }
    }
  }
}

/**
 * Opis uniformów (`{ uSize: { value, type } }`) → grupa uniformów z płaskim
 * `.uniforms`. Zwraca `null` dla wszystkiego innego — tekstur i stylów, które
 * idą do grupy wiązań.
 */
function asUniformGroup(v: unknown): UniformGroup | null {
  if (typeof v !== 'object' || v === null) return null;
  if (v instanceof TextureSource) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0) return null;
  const uniforms: Record<string, unknown> = {};
  for (const [key, decl] of entries) {
    if (typeof decl !== 'object' || decl === null) return null;
    const d = decl as { value?: unknown; type?: unknown };
    if (!('value' in d) || typeof d.type !== 'string') return null;
    uniforms[key] = d.value;
  }
  return { uniforms };
}

// ---------------------------------------------------------------------------
// Scena
// ---------------------------------------------------------------------------

export class Container {
  readonly children: Container[] = [];
  parent: Container | null = null;
  visible = true;
  sortableChildren = false;
  destroyed = false;

  addChild(...kids: Container[]): void {
    for (const k of kids) {
      k.parent = this;
      this.children.push(k);
    }
  }

  addChildAt(kid: Container, index: number): void {
    kid.parent = this;
    this.children.splice(index, 0, kid);
  }

  removeChild(kid: Container): void {
    const i = this.children.indexOf(kid);
    if (i >= 0) this.children.splice(i, 1);
    kid.parent = null;
  }

  removeFromParent(): void {
    this.parent?.removeChild(this);
  }

  destroy(_opts?: unknown): void {
    this.destroyed = true;
  }
}

export class Sprite extends Container {
  width = 0;
  height = 0;
  readonly texture: RenderTexture;

  constructor(texture: RenderTexture) {
    super();
    this.texture = texture;
  }

  setSize(w: number, h: number): void {
    this.width = w;
    this.height = h;
  }
}

export class Geometry {
  readonly desc: unknown;

  constructor(desc: unknown) {
    this.desc = desc;
  }

  destroy(): void {}
}

export class Mesh extends Container {
  readonly geometry: Geometry;
  readonly shader: Shader;

  constructor(opts: { geometry: Geometry; shader: Shader }) {
    super();
    this.geometry = opts.geometry;
    this.shader = opts.shader;
  }
}

// ---------------------------------------------------------------------------
// Aplikacja
// ---------------------------------------------------------------------------

class StubRenderer {
  width = 0;
  height = 0;

  resize(w: number, h: number): void {
    this.width = w;
    this.height = h;
  }

  render(opts: { container: Container; target?: RenderTexture; clear?: boolean }): void {
    stats.renders++;
    if (opts.target !== undefined && opts.target.source.destroyed) {
      throw new Error('render do ZNISZCZONEGO render targetu');
    }
    walk(opts.container);
  }
}

function walk(node: Container): void {
  if (!node.visible) return;
  if (node instanceof Mesh) node.shader.assertUsable('render');
  for (const k of node.children) walk(k);
}

export class Application {
  readonly stage = new Container();
  readonly renderer = new StubRenderer();
  readonly ticker = {
    stop(): void {},
  };

  async init(opts: { width: number; height: number }): Promise<void> {
    this.renderer.resize(opts.width, opts.height);
    await Promise.resolve();
  }

  destroy(_a?: unknown, _b?: unknown): void {}
}

export type Renderer = StubRenderer;
