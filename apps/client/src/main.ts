// Bootstrap klienta XENOMACHII — składa content + sim + ui + grey-box
// i prowadzi pętlę klatki z docs/01-ARCHITEKTURA.md §2.
//
// Pętla (i powody, dla których jest właśnie taka):
//   1. wejście  — `InputReader.poll()` raz na ramkę (pady), `sample()` TUŻ przed
//                 każdym tickiem. Handler klawiatury nigdy nie zapisuje stanu gry;
//                 odkłada bit do edge buffera, a konsumuje go `sample()`.
//   2. netcode  — offline (hot seat) nie ma tego kroku; wejścia idą wprost do `tick()`.
//   3. sim.tick × K — K z akumulatora czasu, krok STAŁY 60 Hz. Renderowanie
//                 nigdy nie napędza symulacji.
//   4. render   — WARSTWA OBRAZU dostaje α = reszta akumulatora / krok. α jest
//                 wyłącznie kosmetyczna i NIGDY nie wraca do symulacji.
//   5. ui.sync  — Svelte dostaje MODEL WIDOKU (`ViewModel.read`), nie bufor.
//
// Ten plik NIE WIE, która warstwa obrazu za nim stoi. Trzyma `View` z `view.ts`
// (`draw` / `resize` / `stats` + haki cyklu życia meczu), a wyboru dokonuje
// parametr adresu `?render=` — domyślnie grey-box, `?render=pixi` sięga po
// potok `@xeno/render`. Dopóki pakiet nie eksportuje `createView()`, przełącznik
// mówi to wprost i wraca na grey-box; klient wstaje w obu przypadkach.

import {
  H_PHASE,
  H_ROUND_INDEX,
  H_SLOWMO,
  H_WINS_P0,
  H_WINS_P1,
  MAX_PLAYERS,
  MatchPhase,
  P_FACING,
  P_POS_X,
  P_POS_Y,
  P_VIT,
  P_VIT_MAX,
  Q_ONE,
  ROUNDS_TO_WIN,
  TICK_HZ,
  playerBase,
  type MatchConfig,
  type SimState,
} from '@xeno/proto';
import { buildDefaultDetailedAsync } from '@xeno/content';
import { createRead, createSim } from '@xeno/sim';
import {
  FrameMeter,
  ViewModel,
  fromQ,
  mountUi,
  type ContentInfo,
  type KeymapRow,
  type Selection,
  type UiHandle,
  type UiScreen,
  type UiState,
} from '@xeno/ui';

import { ACTIONS, InputReader, defaultBindings, loadBindings, type Action } from './input.ts';
import { createViewLayer, parseLayer, type RenderLayer, type View } from './view.ts';

// ---------------------------------------------------------------------------
// Stałe pętli
// ---------------------------------------------------------------------------

/** Krok symulacji w milisekundach czasu ściennego. Stały, z definicji. */
const STEP_MS = 1000 / TICK_HZ;

/**
 * Ile ticków wolno nadrobić w jednej ramce. Dokument mówi „K = 0..2"; limit
 * jest wyżej, bo pierwsza ramka po `requestAnimationFrame` przy 30 Hz monitora
 * legalnie potrzebuje dwóch, a trzeci to zapas. Powyżej limitu akumulator jest
 * ZERUJEMY zamiast kolejkować dług: nadrabianie sekundy po powrocie z karty
 * w tle to jest właśnie ta pułapka, o której mówi §2 („zegar akumulowany
 * nie dobija do końca fazy przy dławionych klatkach").
 */
const MAX_CATCHUP = 4;

/** Delta powyżej tej wartości to przełączenie karty, nie zacięcie. */
const DT_CLAMP_MS = 250;

/** Polskie etykiety akcji w tabeli przypisań. */
const ACTION_LABEL: Readonly<Record<Action, string>> = {
  up: 'góra / skok',
  down: 'dół / kucanie',
  left: 'lewo',
  right: 'prawo',
  L: 'L (lekki)',
  M: 'M (średni)',
  H: 'H (ciężki)',
  R: 'R (Rend)',
  grab: 'chwyt (L+M)',
  brace: 'BRACE (M+H)',
  taunt: 'taunt',
};

// ---------------------------------------------------------------------------
// Parametry z adresu — wyłącznie do diagnostyki i zrzutów headless
// ---------------------------------------------------------------------------

type BootParams = {
  auto: boolean;
  training: boolean;
  chars: [number, number] | null;
  arenaId: number | null;
  seed: number | null;
  /** Warstwa obrazu (`?render=greybox|pixi`). Domyślnie grey-box. */
  layer: RenderLayer;
  /** Wyjaśnienie, gdy `?render=` było literówką. */
  layerNote: string | null;
  /** `?scale=` — rozdzielczość wewnętrzna potoku, 0.5–1.0. `null` = domyślna. */
  renderScale: number | null;
};

function readParams(): BootParams {
  const q = new URLSearchParams(globalThis.location?.search ?? '');
  const num = (k: string): number | null => {
    const v = q.get(k);
    if (v === null) return null;
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  };
  const p1 = num('p1');
  const p2 = num('p2');
  // `?scale=` przyjmuje ułamek (0.5) albo procent (50) — obie formy widziałem
  // w adresach ręcznie sklejanych przy diagnostyce.
  const rawScale = q.get('scale');
  const parsedScale = rawScale === null ? null : Number.parseFloat(rawScale);
  const renderScale =
    parsedScale === null || !Number.isFinite(parsedScale)
      ? null
      : Math.min(1, Math.max(0.5, parsedScale > 1 ? parsedScale / 100 : parsedScale));
  const layer = parseLayer(q.get('render'));
  return {
    auto: q.get('auto') === '1',
    training: q.get('training') === '1',
    chars: p1 !== null && p2 !== null ? [p1, p2] : null,
    arenaId: num('arena'),
    seed: num('seed'),
    layer: layer.layer,
    layerNote: layer.note,
    renderScale,
  };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  const bootEl = document.getElementById('boot');
  const canvas = document.getElementById('scene');
  const uiEl = document.getElementById('ui');
  if (!(canvas instanceof HTMLCanvasElement) || !(uiEl instanceof HTMLElement)) {
    throw new Error('client: brak #scene albo #ui w index.html');
  }

  const compiled = await buildDefaultDetailedAsync();

  // Symulacja dostaje WŁASNĄ kopię bajtów. Bufor contentu jest w obu miejscach
  // tylko do odczytu, ale jeden `ArrayBuffer` z dwoma właścicielami to jest
  // dokładnie ten rodzaj współdzielenia, który później nikogo nie dziwi
  // (patrz komentarz przy `buildDefault()` w packages/content/src/index.ts).
  const sim = createSim();
  sim.init(compiled.buffer.slice(0));

  const contentWords = new Int32Array(compiled.buffer);
  const info: ContentInfo = { characters: compiled.characters, arenas: compiled.arenas };
  const vm = new ViewModel(contentWords, info);
  const meter = new FrameMeter(vm);
  // Odczyt symulacji dla warstwy obrazu. Overlay treningowy bierze pudełka
  // STĄD (`SimRead.boxes()` — te same listy, po których chodzi rozstrzyganie
  // trafień), a nie z własnej kopii `combat.ts`.
  const simRead = createRead();

  const reader = new InputReader(loadBindings());
  reader.attach();

  const params = readParams();

  // -------------------------------------------------------------------------
  // Stan klienta (NIE stan gry — ten jest wyłącznie w buforze symulacji)
  // -------------------------------------------------------------------------

  const firstChar = compiled.characters[0]?.id ?? 0;
  const secondChar = compiled.characters[1]?.id ?? firstChar;
  const defaultArena = compiled.arenas.find((a) => a.name === 'Slag Foundry')?.id ?? compiled.arenas[0]?.id ?? 0;

  let selection: Selection = {
    chars: params.chars ?? [firstChar, secondChar],
    arenaId: params.arenaId ?? defaultArena,
  };
  let training = params.training;

  // Warstwa obrazu. Powstaje PO wyborze obsady, bo potok buduje scenę pod
  // konkretną parę postaci i arenę. Powstaje też DOKŁADNIE RAZ: canvas ma jeden
  // kontekst na całe życie, więc gdyby grey-box wziął kontekst 2D „na wszelki
  // wypadek", `?render=pixi` nie miałby już gdzie postawić WebGL-a.
  const chosen = await createViewLayer(params.layer, {
    ...(params.renderScale === null ? {} : { renderScale: params.renderScale }),
    canvas,
    content: { words: contentWords, characters: compiled.characters, arenas: compiled.arenas },
    read: simRead,
    chars: [selection.chars[0], selection.chars[1]],
    arenaId: selection.arenaId,
    boxes: training,
  });
  const view: View = chosen.view;
  /** Nie-null tylko wtedy, gdy gramy na INNEJ warstwie, niż prosił adres. */
  const layerNote = params.layerNote ?? chosen.note;
  let screen: UiScreen = 'menu';
  let state: SimState | null = null;
  let seedCounter = params.seed ?? 0x5eed1234;

  const keymap = (): KeymapRow[] => {
    const [b0, b1] = reader.getBindings();
    return ACTIONS.map((a) => ({
      action: a,
      label: ACTION_LABEL[a],
      p0: (b0[a][0] ?? '—').replace(/^Key|^Digit/, ''),
      p1: (b1[a][0] ?? '—').replace(/^Key|^Digit/, ''),
    }));
  };

  const initial: UiState = {
    screen: 'menu',
    status: layerNote ?? '',
    layer: view.layer,
    fps: 0,
    training,
    match: null,
    meter: null,
    characters: info.characters,
    arenas: info.arenas,
    selection,
    keymap: keymap(),
    awaitingBind: null,
    padCount: 0,
  };

  let ui!: UiHandle;

  // Stan pętli klatki. Zadeklarowany PRZED `startMatch()`, bo restart meczu
  // zeruje akumulator — a `let` po użyciu to martwa strefa czasowa.
  let accumulator = 0;
  let last = performance.now();
  let fps = 0;
  let ticks = 0;
  let lastCatchup = 0;

  function startMatch(): void {
    const config: MatchConfig = {
      seed: seedCounter | 0,
      arenaId: selection.arenaId,
      chars: [selection.chars[0], selection.chars[1]],
    };
    seedCounter = (Math.imul(seedCounter, 1664525) + 1013904223) | 0;
    state = sim.create(config);
    view.setMatch(selection.chars, selection.arenaId);
    view.reset(state.words);
    meter.reset();
    accumulator = 0;
    screen = 'match';
    // Notatka o warstwie przeżywa start meczu: „gram na grey-boxie, choć
    // prosiłeś o pixi" jest prawdą przez cały czas życia strony, a nie tylko
    // do pierwszego wciśnięcia Entera.
    ui.patch({ screen, status: layerNote ?? '' });
  }

  function toScreen(next: UiScreen): void {
    screen = next;
    ui.patch({ screen });
  }

  ui = mountUi(uiEl, initial, {
    onScreen(next: UiScreen): void {
      if (next === 'match') startMatch();
      else toScreen(next);
    },
    onSelection(sel: Selection): void {
      selection = { chars: [sel.chars[0], sel.chars[1]], arenaId: sel.arenaId };
      ui.patch({ selection });
    },
    onStart(): void {
      startMatch();
    },
    onToggleTraining(): void {
      training = !training;
      ui.patch({ training });
    },
    onBind(player: number, action: string): void {
      ui.patch({ awaitingBind: { player, action } });
      reader.captureNext((code) => {
        reader.bind(player, action as Action, code);
        ui.patch({ awaitingBind: null, keymap: keymap() });
      });
    },
    onResetBindings(): void {
      reader.setBindings(defaultBindings());
      ui.patch({ keymap: keymap(), awaitingBind: null });
    },
  });

  bootEl?.remove();

  // -------------------------------------------------------------------------
  // Skróty spoza gry. Nie są przypisane do żadnej akcji, więc nie przechodzą
  // przez edge buffer — to jest sterowanie klientem, nie postacią.
  // -------------------------------------------------------------------------

  globalThis.addEventListener('keydown', (e: KeyboardEvent) => {
    if (reader.capturing) return; // trwa przypisywanie klawisza
    if (e.code === 'Escape') {
      e.preventDefault();
      toScreen('menu');
    } else if (e.code === 'F1') {
      e.preventDefault();
      training = !training;
      ui.patch({ training });
    } else if (e.code === 'F2') {
      e.preventDefault();
      startMatch();
    } else if (e.code === 'Enter' && screen !== 'match') {
      e.preventDefault();
      startMatch();
    }
  });

  const onResize = (): void => view.resize();
  globalThis.addEventListener('resize', onResize);
  view.resize();

  // -------------------------------------------------------------------------
  // Pętla klatki
  // -------------------------------------------------------------------------

  function frame(now: number): void {
    requestAnimationFrame(frame);

    let dt = now - last;
    last = now;
    if (!(dt > 0)) dt = STEP_MS;
    if (dt > DT_CLAMP_MS) dt = DT_CLAMP_MS;
    // Wygładzone fps do rogu HUD-u. Do niczego więcej — pomiar wydajności
    // wymaga profilera, nie licznika w UI.
    fps = fps === 0 ? 1000 / dt : fps * 0.9 + (1000 / dt) * 0.1;

    reader.poll();

    const s = state;
    if (s === null || screen !== 'match') {
      // Poza meczem nie ma czego tickować; akumulator nie może rosnąć,
      // bo po powrocie wystrzeliłby serią ticków.
      accumulator = 0;
      ui.sync(null, null, fps);
      return;
    }

    // Spowolnienie EXCISION (docs/05-RENDER.md §5) skaluje CZAS ŚCIENNY, nie krok
    // symulacji: tick zostaje 60 Hz, po prostu rzadziej wypada. Działa tylko
    // offline — w meczu sieciowym tempo ticków narzuca netcode, więc slowmo
    // musiałoby wtedy wejść do symulacji.
    const slowmo = s.words[H_SLOWMO] ?? Q_ONE;
    accumulator += slowmo > 0 && slowmo < Q_ONE ? (dt * slowmo) / Q_ONE : dt;

    let steps = 0;
    while (accumulator >= STEP_MS && steps < MAX_CATCHUP) {
      // Wejście czytane TUŻ przed tickiem, raz na tick — konsumuje edge buffer.
      const in0 = reader.sample(0);
      const in1 = reader.sample(1);
      sim.tick(s, in0, in1);
      view.sample(s.words);
      meter.tick(s.words);
      accumulator -= STEP_MS;
      steps++;
      ticks++;
    }
    if (steps >= MAX_CATCHUP) accumulator = 0;
    lastCatchup = steps;

    // α jest resztą akumulatora. Wchodzi wyłącznie do rysowania.
    const alpha = accumulator / STEP_MS;
    view.draw(s, alpha, { boxes: training });
    ui.sync(vm.read(s.words), training ? meter.view(s.words) : null, fps);
  }

  requestAnimationFrame(frame);

  // -------------------------------------------------------------------------
  // Sonda diagnostyczna. TYLKO ODCZYT i tylko liczby — bufor stanu nie wychodzi
  // na `globalThis`, żeby nikt (łącznie z testem E2E) nie mógł go zapisać.
  // -------------------------------------------------------------------------

  const probe = (): Record<string, unknown> => {
    const s = state;
    if (s === null) return { screen, ready: true, match: null };
    const w = s.words;
    const snapshot = vm.read(w);
    const vit: number[] = [];
    const vitMax: number[] = [];
    const players: Record<string, unknown>[] = [];
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const b = playerBase(p);
      vit.push(w[b + P_VIT] ?? 0);
      vitMax.push(w[b + P_VIT_MAX] ?? 0);
      const pv = snapshot.players[p];
      players.push({
        x: Number((fromQ(w[b + P_POS_X] ?? 0)).toFixed(3)),
        y: Number((fromQ(w[b + P_POS_Y] ?? 0)).toFixed(3)),
        facing: w[b + P_FACING] ?? 0,
        state: pv?.stateName ?? '?',
        stateFrame: pv?.stateFrame ?? 0,
        move: pv?.move?.id ?? null,
        moveFrame: pv?.move?.frame ?? 0,
        stun: pv?.stun ?? 0,
        combo: pv?.combo.hits ?? 0,
        fractures: pv?.fractures ?? 0,
        a: Number((pv?.adapt.a ?? 0).toFixed(3)),
      });
    }
    return {
      screen,
      ready: true,
      training,
      fps: Math.round(fps),
      ticks,
      catchup: lastCatchup,
      frame: w[0] ?? 0,
      phase: w[H_PHASE] ?? 0,
      phaseName: PHASE_NAMES[w[H_PHASE] ?? 0] ?? '?',
      roundIndex: w[H_ROUND_INDEX] ?? 0,
      wins: [w[H_WINS_P0] ?? 0, w[H_WINS_P1] ?? 0],
      roundsToWin: ROUNDS_TO_WIN,
      // Kadr — po to, żeby „postacie są malutkie" dało się rozstrzygnąć liczbą,
      // a nie wrażeniem ze zrzutu. `layer` jest w tym samym obiekcie, bo liczba
      // kadru bez nazwy warstwy, która ją policzyła, nic nie znaczy.
      camera: view.stats(),
      layer: view.layer,
      layerWanted: chosen.wanted,
      layerNote,
      vit,
      vitMax,
      players,
      over: (w[H_PHASE] ?? 0) === MatchPhase.MatchEnd,
    };
  };

  (globalThis as unknown as { __xeno?: unknown }).__xeno = { probe };

  if (params.auto) startMatch();
}

const PHASE_NAMES: Readonly<Record<number, string>> = {
  [MatchPhase.Intro]: 'INTRO',
  [MatchPhase.Fight]: 'FIGHT',
  [MatchPhase.KO]: 'KO',
  [MatchPhase.RoundEnd]: 'ROUND_END',
  [MatchPhase.MatchEnd]: 'MATCH_END',
  [MatchPhase.Excision]: 'EXCISION',
};

boot().catch((err: unknown) => {
  // Błąd startu ma być WIDOCZNY, a nie tylko w konsoli: bez tego pusty czarny
  // ekran wygląda identycznie jak brak contentu i jak wywalony shader.
  //
  // `#boot` bywa już USUNIĘTY, gdy start wywali się PO zamontowaniu UI — a taki
  // właśnie jest pierwszy start potoku `@xeno/render`: `createView()` przechodzi,
  // wywala się dopiero `resize()`. Poprzednia wersja tego handlera cicho nie
  // robiła wtedy nic i awaria wyglądała identycznie jak czarny ekran bez powodu.
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const bootEl = document.getElementById('boot') ?? document.createElement('div');
  if (bootEl.parentNode === null) {
    bootEl.id = 'boot';
    document.getElementById('stage')?.appendChild(bootEl);
  }
  bootEl.textContent = msg;
  bootEl.setAttribute(
    'style',
    'position:absolute; inset:0; display:grid; place-items:center; color:#e05fd6; ' +
      'padding:24px; text-align:center; white-space:pre-wrap; background:rgba(6,7,10,0.86)',
  );
  (globalThis as unknown as { __xeno?: unknown }).__xeno = { probe: () => ({ ready: false, error: msg }) };
  console.error(err);
});
