// ZMIANA ROZMIARU — zgłoszenie #12 z `docs/status/T5-content-ui.md`.
//
// To był JEDYNY punkt między potokiem a uczynieniem go domyślną warstwą
// klienta: pierwsza zmiana rozmiaru okna kasowała asercję „brak wyjątków"
// w `npm run e2e`, czyli jedyny test przechodzący cały mecz.
//
//     TypeError: Cannot read properties of null (reading '0')
//       at BindGroup.setResource
//       at PostStack.setSource
//       at Pipeline.rebuildTarget
//       at Pipeline.resize
//
// Ten plik jako jedyny w katalogu dotyka `pipeline.ts` i `post/index.ts`, czyli
// kodu importującego pixi.js — przez MODEL z `pixi-stub.ts`. Powód, dla którego
// nie da się tego sprawdzić inaczej: defekt nie był błędem arytmetyki rozmiarów
// (tę można testować czystymi funkcjami), tylko błędem CYKLU ŻYCIA zasobu GPU.
//
// KONTROLA NEGATYWNA JEST PIERWSZYM TESTEM W PLIKU i nie da się jej pominąć.
// Odtwarza stary wzorzec przebudowy („zniszcz teksturę, stwórz nową, przepnij
// zasób shadera") i WYMAGA, żeby model rzucił. Jeżeli model przestanie rzucać,
// czerwone zapala się tutaj, a nie dopiero wtedy, gdy ktoś zaufa zielonemu.

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const STUB = new URL('./pixi-stub.ts', import.meta.url).href;

// Podmiana `pixi.js` na model. Hak siedzi w tym procesie i działa tylko tutaj —
// `node --test` uruchamia każdy plik testowy w osobnym procesie, więc reszta
// katalogu dalej nie ma z pixi nic wspólnego.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pixi.js') return { url: STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const stub = (await import(STUB)) as typeof import('./pixi-stub.ts');
const { Pipeline } = await import('../src/pipeline.ts');
const { PostStack, POST_ALL } = await import('../src/post/index.ts');
type PostStack = InstanceType<typeof PostStack>;

// `InstanceType` nie działa na klasie z prywatnym konstruktorem, a `Pipeline`
// ma taki celowo (buduje się przez `Pipeline.create()`).
type PipelineT = Awaited<ReturnType<typeof Pipeline.create>>;
type PostStackT = PostStack;

// ---------------------------------------------------------------------------
// KONTROLA NEGATYWNA — czy model w ogóle potrafi się zapalić na czerwono
// ---------------------------------------------------------------------------

test('KONTROLA: stary wzorzec przebudowy (zniszcz + stwórz) rzuca w modelu', () => {
  const rt = stub.RenderTexture.create({ width: 128, height: 64 });
  const shader = stub.Shader.from({
    resources: {
      uTexture: rt.source,
      uSampler: rt.source.style,
      uni: { uTexel: { value: new Float32Array([1 / 128, 1 / 64]), type: 'vec2<f32>' } },
    },
  });

  // Tak wyglądał `rebuildTarget()` do 2026-08-25.
  rt.destroy(true);
  const next = stub.RenderTexture.create({ width: 96, height: 48 });

  assert.throws(
    () => {
      shader.resources.uTexture = next.source;
    },
    /grupa wiązań|null/i,
    'model pixi przestał odwzorowywać defekt #12 — cały ten plik jest wtedy bez wartości',
  );
});

test('KONTROLA: rysowanie ze zniszczonej tekstury rzuca w modelu', () => {
  const rt = stub.RenderTexture.create({ width: 32, height: 32 });
  const shader = stub.Shader.from({ resources: { uTexture: rt.source, uSampler: rt.source.style } });
  const mesh = new stub.Mesh({ geometry: new stub.Geometry({}), shader });
  const app = new stub.Application();
  app.stage.addChild(mesh);

  app.renderer.render({ container: app.stage });
  rt.destroy(true);
  assert.throws(() => app.renderer.render({ container: app.stage }), /zniszcz/i);
});

// ---------------------------------------------------------------------------
// Potok + post, dokładnie tak, jak składa je `view.ts`
// ---------------------------------------------------------------------------

/**
 * Ta funkcja MUSI powtarzać kolejność z `createView()` — łącznie z rejestracją
 * w `onResizeTargets`. Gdyby test składał potok inaczej niż klient, mierzyłby
 * własne rusztowanie.
 */
async function build(width = 1280, height = 720, renderScale = 1): Promise<{
  pipeline: PipelineT;
  post: PostStackT;
}> {
  const pipeline = await Pipeline.create({
    canvas: {} as HTMLCanvasElement,
    width,
    height,
    renderScale,
  });
  const post = new PostStack(pipeline.texture, {
    width: pipeline.width,
    height: pipeline.height,
    internalWidth: pipeline.internalWidth,
    internalHeight: pipeline.internalHeight,
  });
  post.setStages(POST_ALL);
  pipeline.setPost(post.composite, (r) => post.prepass(r));
  pipeline.onResizeTargets.push((w, h) => {
    post.setSource(pipeline.texture, w, h);
    post.setScreenSize(pipeline.width, pipeline.height);
  });
  return { pipeline, post };
}

/** Jedna klatka: scena → RT, łańcuch blooma, composite → ekran. */
function frame(pipeline: PipelineT): void {
  pipeline.render();
}

/** Wszystko, co po zmianie rozmiaru musi się zgadzać — w jednym miejscu. */
function assertConsistent(pipeline: PipelineT, post: PostStackT, w: number, h: number, scale: number): void {
  const iw = Math.max(1, Math.round(w * scale));
  const ih = Math.max(1, Math.round(h * scale));
  assert.equal(pipeline.width, w, 'szerokość CSS');
  assert.equal(pipeline.height, h, 'wysokość CSS');
  assert.equal(pipeline.internalWidth, iw, 'szerokość wewnętrzna');
  assert.equal(pipeline.internalHeight, ih, 'wysokość wewnętrzna');

  const s = post.sizes();
  assert.deepEqual(s.internal, [iw, ih], 'post nie zna nowej rozdzielczości wewnętrznej');
  assert.deepEqual(s.screen, [w, h], 'quad compositu nie zakrywa kadru');
  assert.deepEqual(s.bloom, [Math.max(1, Math.round(iw / 4)), Math.max(1, Math.round(ih / 4))], 'cele blooma');
  // Texel MUSI iść z nowej rozdzielczości — stary texel to rozmyty bright-pass
  // i aberracja o innej sile niż zamierzona, czyli defekt cichy.
  assert.ok(Math.abs((s.texel[0] ?? 0) - 1 / iw) < 1e-9, `texel.x = ${s.texel[0]}, oczekiwane ${1 / iw}`);
  assert.ok(Math.abs((s.texel[1] ?? 0) - 1 / ih) < 1e-9, `texel.y = ${s.texel[1]}, oczekiwane ${1 / ih}`);
}

// ---------------------------------------------------------------------------
// Cztery przypadki wymienione w zgłoszeniu
// ---------------------------------------------------------------------------

test('resize() PRZED pierwszym draw() — dokładnie ta ścieżka, która wywalała klienta', async () => {
  const { pipeline, post } = await build(1280, 720);
  stub.resetStats();

  // `main.ts` woła `resize()` raz po starcie, ZANIM padnie pierwsza klatka.
  pipeline.resize(900, 520);
  assertConsistent(pipeline, post, 900, 520, 1);

  frame(pipeline);
  assert.equal(stub.stats.texturesDestroyed, 0, 'zmiana rozmiaru zniszczyła teksturę');
  assert.ok(stub.stats.renders > 0, 'klatka nie poszła');
});

test('resize() na rozmiar JUŻ OBOWIĄZUJĄCY nie psuje niczego', async () => {
  const { pipeline, post } = await build(1280, 720);
  frame(pipeline);
  stub.resetStats();

  pipeline.resize(1280, 720);
  assertConsistent(pipeline, post, 1280, 720, 1);
  frame(pipeline);

  assert.equal(stub.stats.texturesDestroyed, 0);
  // Przepięcie zasobu shadera przy TYM SAMYM obiekcie tekstury jest zbędną
  // pracą co drgnięcie ramki okna — i to ono było źródłem wyjątku.
  assert.equal(stub.stats.bindGroupRebinds, 0, 'post przepiął zasoby, choć tekstura się nie zmieniła');
});

test('resize() w dół, w górę i z powrotem — po każdym kroku klatka przechodzi', async () => {
  const { pipeline, post } = await build(1280, 720);
  frame(pipeline);
  stub.resetStats();

  const steps: [number, number][] = [
    [900, 520], // mniejszy
    [640, 360], // dużo mniejszy
    [1600, 900], // większy niż startowy
    [1920, 1080], // jeszcze większy
    [1280, 720], // powrót
  ];
  for (const [w, h] of steps) {
    pipeline.resize(w, h);
    assertConsistent(pipeline, post, w, h, 1);
    frame(pipeline);
  }

  assert.equal(stub.stats.texturesDestroyed, 0, 'któraś zmiana rozmiaru zniszczyła teksturę');
  assert.equal(stub.stats.bindGroupRebinds, 0, 'któraś zmiana rozmiaru przepięła zasoby shadera');
  // Tekstura sceny + dwa cele blooma = 3 zasoby na każdą zmianę rozmiaru.
  assert.equal(stub.stats.sourceResizes, steps.length * 3, 'nie wszystkie cele zmieniły rozmiar w miejscu');
});

test('seria drgnięć ramki okna nie tworzy ani jednej tekstury', async () => {
  const { pipeline } = await build(1280, 720);
  frame(pipeline);
  stub.resetStats();

  // Ciągnięcie za róg okna to dziesiątki `resize` na sekundę. Odtwarzanie
  // tekstury przy każdym z nich kosztowałoby więcej niż cała klatka.
  for (let i = 0; i < 60; i++) {
    pipeline.resize(1280 - i, 720 - (i % 7));
    frame(pipeline);
  }
  assert.equal(stub.stats.texturesCreated, 0, 'przeciąganie okna tworzy tekstury');
  assert.equal(stub.stats.texturesDestroyed, 0, 'przeciąganie okna niszczy tekstury');
});

test('rozmiar zdegenerowany (0 i 1 px) nie daje celu o zerowym boku', async () => {
  const { pipeline, post } = await build(1280, 720, 0.5);
  frame(pipeline);

  pipeline.resize(0, 0);
  assertConsistent(pipeline, post, 1, 1, 0.5);
  const s = post.sizes();
  assert.ok((s.bloom[0] ?? 0) >= 1 && (s.bloom[1] ?? 0) >= 1, 'cel blooma o boku 0');
  assert.ok(Number.isFinite(s.texel[0]) && Number.isFinite(s.texel[1]), 'texel z dzielenia przez zero');
  frame(pipeline);

  pipeline.resize(1, 1);
  assertConsistent(pipeline, post, 1, 1, 0.5);
  frame(pipeline);
});

// ---------------------------------------------------------------------------
// `renderScale` — ta sama ścieżka przebudowy, inny wyzwalacz
// ---------------------------------------------------------------------------

test('setRenderScale() przechodzi tą samą ścieżką i też nie niszczy tekstur', async () => {
  const { pipeline, post } = await build(1280, 720, 1);
  frame(pipeline);
  stub.resetStats();

  for (const scale of [0.5, 0.75, 1, 0.5]) {
    pipeline.setRenderScale(scale);
    assertConsistent(pipeline, post, 1280, 720, scale);
    frame(pipeline);
  }
  assert.equal(stub.stats.texturesDestroyed, 0);
  assert.equal(stub.stats.bindGroupRebinds, 0);
});

test('setRenderScale() przycina do 0.5–1.0 i pomija zmianę bez różnicy', async () => {
  const { pipeline, post } = await build(1000, 800, 1);
  pipeline.setRenderScale(0.1);
  assert.equal(pipeline.renderScale, 0.5);
  pipeline.setRenderScale(4);
  assert.equal(pipeline.renderScale, 1);
  assertConsistent(pipeline, post, 1000, 800, 1);

  stub.resetStats();
  pipeline.setRenderScale(1.0004);
  assert.equal(stub.stats.sourceResizes, 0, 'przebudowa przy zmianie poniżej progu');
});

test('resize() + setRenderScale() przeplatane — potok zostaje spójny', async () => {
  const { pipeline, post } = await build(1280, 720, 1);
  frame(pipeline);

  pipeline.resize(900, 520);
  pipeline.setRenderScale(0.5);
  assertConsistent(pipeline, post, 900, 520, 0.5);
  frame(pipeline);

  pipeline.setRenderScale(1);
  pipeline.resize(1600, 900);
  assertConsistent(pipeline, post, 1600, 900, 1);
  frame(pipeline);
});

// ---------------------------------------------------------------------------
// Odczep bufora tła — TRZECI cel, który zmiana rozmiaru musi objąć
// ---------------------------------------------------------------------------

test('bufor tła refrakcji zmienia rozmiar razem z resztą — i też w miejscu', async () => {
  const { pipeline, post } = await build(1280, 720);
  pipeline.setRefraction(true);
  const tex = pipeline.refraction;
  assert.ok(tex !== undefined, 'odczep się nie włączył');
  assert.equal(tex.width, 640, 'bufor tła ma połowę rozdzielczości wewnętrznej');
  assert.equal(tex.height, 360);
  frame(pipeline);
  stub.resetStats();

  for (const [w, h] of [
    [900, 520],
    [1600, 900],
    [1280, 720],
  ] as [number, number][]) {
    pipeline.resize(w, h);
    assertConsistent(pipeline, post, w, h, 1);
    assert.equal(pipeline.refraction, tex, 'odczep dostał NOWY obiekt tekstury zamiast zmienić rozmiar');
    assert.equal(tex.width, Math.round(w / 2), `bufor tła po ${w}x${h}`);
    assert.equal(tex.height, Math.round(h / 2));
    frame(pipeline);
  }
  assert.equal(stub.stats.texturesDestroyed, 0, 'zmiana rozmiaru zniszczyła bufor tła');
  assert.equal(stub.stats.texturesCreated, 0, 'zmiana rozmiaru odtworzyła bufor tła');
});

test('renderScale też przenosi się na bufor tła', async () => {
  const { pipeline } = await build(1280, 720);
  pipeline.setRefraction(true);
  pipeline.setRenderScale(0.5);
  assert.equal(pipeline.refraction?.width, 320, 'bufor tła nie poszedł za renderScale');
  assert.equal(pipeline.refraction?.height, 180);
  frame(pipeline);
});

test('włączenie i wyłączenie odczepu nie zostawia śmieci ani nie psuje klatki', async () => {
  const { pipeline } = await build(1280, 720);
  frame(pipeline);
  stub.resetStats();

  pipeline.setRefraction(true);
  frame(pipeline);
  assert.equal(stub.stats.texturesCreated, 1, 'odczep ma stworzyć DOKŁADNIE jedną teksturę');

  // Powtórne włączenie nie ma prawa niczego tworzyć — `buildActors()` woła to
  // przy każdej zmianie obsady, a większość zmian nie zmienia materiału.
  pipeline.setRefraction(true);
  assert.equal(stub.stats.texturesCreated, 1, 'ponowne włączenie stworzyło drugą teksturę');

  pipeline.setRefraction(false);
  assert.equal(stub.stats.texturesDestroyed, 1);
  assert.equal(pipeline.refraction, undefined);
  frame(pipeline);
});

test('odczep NIE zostawia warstw wyłączonych po klatce — fazy nie mieszają się z profilowaniem', async () => {
  const { pipeline } = await build(1280, 720);
  pipeline.setRefraction(true);
  // Profilowanie wyłącza podłogę; klatka z odczepem nie ma prawa tego cofnąć
  // ani „przy okazji" wyłączyć czegoś jeszcze.
  pipeline.setLayerVisible('far', false);
  frame(pipeline);
  assert.equal(pipeline.layers.far.visible, false, 'faza odczepu włączyła z powrotem wyłączoną warstwę');
  assert.equal(pipeline.layers.bg.visible, true, 'faza odczepu zostawiła tło wyłączone');
  assert.equal(pipeline.layers.scene.visible, true, 'faza odczepu zostawiła postacie wyłączone');

  pipeline.setLayerVisible('far', true);
  frame(pipeline);
  assert.equal(pipeline.layers.far.visible, true);
});

test('post zostaje compositem po zmianie rozmiaru — nie wraca goły blit', async () => {
  const { pipeline, post } = await build(1280, 720);
  const stage = pipeline.app.stage as unknown as { children: unknown[] };
  const before = stage.children[0];
  assert.equal(before, post.composite, 'composite postu nie stoi na dnie stage’u');
  pipeline.resize(800, 600);
  assert.equal(stage.children[0], post.composite, 'zmiana rozmiaru podmieniła composite');
});

// ---------------------------------------------------------------------------
// Arytmetyka rozmiarów — bez modelu, na gołych liczbach
// ---------------------------------------------------------------------------

test('rozmiar wewnętrzny zaokrągla się, a nie ucina — inaczej gubimy kolumnę pikseli', async () => {
  const { pipeline } = await build(1281, 721, 0.5);
  assert.equal(pipeline.internalWidth, Math.round(1281 * 0.5));
  assert.equal(pipeline.internalHeight, Math.round(721 * 0.5));

  pipeline.resize(1279.6, 719.4);
  assert.equal(pipeline.width, 1280, 'szerokość CSS zaokrągla się do całego piksela');
  assert.equal(pipeline.height, 719);
});

test('destroy() niszczy render target — czyli model rozróżnia sprzątanie od zmiany rozmiaru', async () => {
  const { pipeline } = await build(640, 480);
  stub.resetStats();
  pipeline.destroy();
  assert.equal(stub.stats.texturesDestroyed, 1, 'sprzątanie ma zniszczyć teksturę sceny');
});
