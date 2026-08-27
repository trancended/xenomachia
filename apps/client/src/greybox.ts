// ZAŚLEPKA — TYMCZASOWA. IDZIE DO KOSZA, GDY POTOK STANIE SIĘ WARSTWĄ DOMYŚLNĄ.
//
// ~2D grey-box na `<canvas>`: dwa prostokąty z pozycji z bufora stanu, podłoga,
// ściany i — w trybie treningowym — pudełka z SYMULACJI (docs/05-RENDER.md §8:
// hitbox czerwony, hurtbox niebieski, pushbox żółty, throwbox fioletowy).
//
// STAN NA 2026-08-25: `@xeno/render` dowiózł `createView()` i klient umie się
// na niego przełączyć (`?render=pixi`, patrz `view.ts`). Grey-box zostaje
// warstwą DOMYŚLNĄ z dwóch powodów, które są od siebie niezależne:
//
//   1. `Pipeline.resize()` wywala `PostStack` (zgłoszone wątkowi renderu).
//   2. Jest to JEDYNA warstwa nierzucająca zależności od WebGL-a — a więc
//      jedyna, która na pewno wstanie tam, gdzie kontekstu nie ma.
//
// SPŁACONE 2026-08-24: pudełka overlaya NIE są już liczone tutaj. `packages/sim`
// dostarczyło implementację `SimRead` (`createRead()`), więc `draw()` woła
// `read.boxes()` — te same listy, po których chodzi rozstrzyganie trafień
// (`buildHurtBoxes` / `buildHitBoxes`). Kopia tej logiki, która tu była, kłamałaby
// przy pierwszej zmianie w `combat.ts` — a zmiana właśnie idzie: postacie dostały
// jawny zestaw `hurtboxes` i heurystyka „segment z karą do chodzenia to Nogi"
// wychodzi z użycia.
//
// DŁUG, KTÓRY TU ZOSTAJE I MUSI ZNIKNĄĆ RAZEM Z TYM PLIKIEM:
//   1. Kadr liczony jest TUTAJ, a nie brany w całości z `H_CAM_*`. Środek i pion
//      idą z bufora (`H_CAM_X`, `H_CAM_Y` — kamera jest w symulacji, bo ogranicza
//      ruch graczy), `H_CAM_ZOOM` jest MNOŻNIKIEM, a krzywa zoomu od dystansu
//      i pasmo 0.85–1.25 są przepisane z `packages/render/src/camera.ts`
//      (05-RENDER §5). Przepisane, nie zaimportowane: `render` ciągnie `pixi.js`,
//      a grey-box istnieje właśnie po to, żeby nie zależeć od potoku. Gdy
//      `@xeno/render` wejdzie do klienta, ten plik ma zniknąć w CAŁOŚCI — nie
//      da się go „scalić" z prawdziwą kamerą i nie należy próbować.

import {
  AR_CEILING,
  AR_WIDTH,
  BoxKind,
  MatchPhase,
  P_FACING,
  P_HITSTOP,
  P_MOVE_FRAME,
  P_MOVE_ID,
  P_POS_X,
  P_POS_Y,
  P_PUSH_H,
  P_PUSH_W,
  P_STATE,
  P_STATE_FLAGS,
  P_VIT,
  P_VIT_MAX,
  PlayerState,
  Q_SHIFT,
  StateFlag,
  H_CAM_X,
  H_CAM_Y,
  H_FRAME,
  H_CAM_ZOOM,
  H_PHASE,
  MAX_PLAYERS,
  arenaOffset,
  charOffset,
  findArenaIndex,
  findCharIndex,
  playerBase,
  type BoxList,
} from '@xeno/proto';
import { createBoxList, type SimRead, type SimState } from '@xeno/sim';

import type { DrawFlags, View, ViewStats } from './view.ts';

const ONE = 1 << Q_SHIFT;
const q = (v: number): number => v / ONE;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => clamp(v, 0, 1);

/** Ile z pushboxa zostaje przy kucaniu — sylwetka, nie pudełka (te są z sim). */
const CROUCH_HEIGHT = 0.65;

// --- Kadr ---------------------------------------------------------------
//
// Poprzednia wersja mieściła w pionie 9 jednostek świata i to ONA, nie
// szerokość, ograniczała skalę. Postać ma 2.3–2.6 u, a apeks skoku na Slag
// Foundry to ~1.24 u (`jumpVel² / 2g` = 14.2² / (2·34·2.4)), więc cztery piąte
// kadru zostawały czarne, a sylwetki wychodziły na ~140 px z 633. Stąd
// „postacie są malutkie" — wina była w pionie, nie w zoomie.

/** Ile jednostek świata mieści się w PIONIE całego kadru przy zoomie 1.0. */
const VIEW_H_BASE = 7.2;

/**
 * Gdzie w kadrze leży linia podłogi (0 = góra, 1 = dół). Przy najciaśniejszym
 * zoomie (1.25) zostaje nad nią `VIEW_H_BASE / 1.25 × FLOOR_FRAC` ≈ 4.4 u —
 * sylwetka 2.6 u plus apeks 1.24 u plus zapas, czyli skok mieści się w kadrze
 * także wtedy, gdy kamera jest maksymalnie dojechana.
 * Pas pod podłogą nie jest marginesem: to on daje horyzont, bez którego rzut
 * boczny nie niesie informacji o wysokości.
 */
const FLOOR_FRAC = 0.76;

/** Granice zoomu z 05-RENDER §5 — te same liczby co `render/src/camera.ts`. */
const MIN_ZOOM = 0.85;
const MAX_ZOOM = 1.25;
/** Dystans między graczami, przy którym zoom osiąga skrajne wartości (u). */
const DIST_TIGHT = 3.5;
const DIST_WIDE = 15;

/**
 * Zapas po bokach pary graczy. Twarde ograniczenie: przy żadnym zoomie żaden
 * gracz nie ma prawa wyjść z kadru, bo w bijatyce ekran bez przeciwnika to
 * nie jest efekt, tylko utrata gry.
 */
const PAIR_MARGIN = 6;

/**
 * Martwa strefa pionu (u). `H_CAM_Y` to wygładzony środek pary (ujemny nad
 * podłogą). Dopóki mieści się w tej strefie, kadr NIE rusza się w pionie:
 * kamera podskakująca przy każdym skoku odbiera jedyny punkt odniesienia,
 * po którym da się ocenić wysokość.
 */
const DEAD_Y = 1.2;

/** Wygładzenie kadru na ramkę renderowania. */
const VIEW_LERP = 0.12;

/**
 * Jak mocno szwy gruntu rozbiegają się od horyzontu ku dolnej krawędzi.
 * Czysta perspektywa dwupunktowa byłaby tu przesadą — wystarczy, żeby oko
 * odczytało płaszczyznę zamiast plamy.
 */
const GROUND_SPREAD = 1.1;

const COLOR = {
  bg: '#080a0e',
  /** Linia podłogi. Jasna celowo: to jedyne odniesienie do wysokości skoku. */
  floor: '#7b8a9e',
  /** Wypełnienie POD podłogą. Musi się odcinać od nieba, inaczej horyzontu nie ma. */
  ground: '#1a2029',
  groundFar: '#232b36',
  /** Poświata tuż nad linią podłogi — rozdziela niebo od gruntu. */
  haze: 'rgba(90, 108, 132, 0.16)',
  /** Bruzdy w gruncie (perspektywa) i cień pod postacią. */
  furrow: 'rgba(96, 116, 142, 0.22)',
  shadow: 'rgba(0, 0, 0, 0.45)',
  tick: '#4c5666',
  grid: '#161b23',
  wall: '#5c6675',
  p0: '#4fa3c7',
  p1: '#c77a4f',
  dead: '#3a3f47',
  hit: 'rgba(226, 64, 64, 0.42)',
  hitEdge: '#ff5a5a',
  hurt: 'rgba(64, 120, 226, 0.24)',
  hurtEdge: '#5f8fe0',
  push: 'rgba(226, 200, 64, 0.10)',
  pushEdge: '#c8b040',
  throwBox: 'rgba(180, 64, 226, 0.34)',
  throwEdge: '#c56ae0',
  text: '#98a2b3',
} as const;

/** Pozycje do interpolacji α. α NIGDY nie wraca do symulacji — jest kosmetyką. */
type Snap = { x: number; y: number };

export class Greybox implements View {
  /** Nazwa warstwy — wchodzi do `stats()` i do sondy diagnostycznej. */
  readonly layer = 'greybox' as const;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly content: Int32Array;
  private readonly read: SimRead;
  /** Bufor pudełek overlaya. Alokowany raz — `boxes()` tylko go wypełnia. */
  private readonly boxList: BoxList = createBoxList(24);

  private charOff: [number, number] = [0, 0];
  private arenaOff = 0;
  private arenaW = 64;
  private ceiling = 40;

  private readonly prev: Snap[] = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  private readonly cur: Snap[] = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];

  /** px na jednostkę świata; przeliczane co ramkę w `updateView()`. */
  private scale = 16;
  private originX = 0;
  private floorY = 0;

  /** Rozmiar bufora canvasu w pikselach urządzenia. */
  private cw = 320;
  private chh = 240;

  /**
   * Wygładzone skala, środek i podniesienie pionu. Wygładzanie jest po stronie
   * KLIENTA i liczone na ramkę renderowania, nie na tick — kadr nie jest stanem
   * gry, więc nie ma go w buforze i nie wolno mu wpływać na symulację.
   */
  private viewScale = 48;
  private viewCx = 0;
  private viewLift = 0;
  private viewReady = false;

  /** Ostatni zastosowany zoom — wyłącznie do sondy diagnostycznej. */
  private lastZoom = 1;

  /** Numer klatki z poprzedniego ticku — do wykrycia restartu rundy. */
  private lastFrame = 0;

  constructor(canvas: HTMLCanvasElement, content: Int32Array, read: SimRead) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (ctx === null) throw new Error('greybox: brak kontekstu 2D');
    this.ctx = ctx;
    this.content = content;
    this.read = read;
  }

  /** Wołane przy starcie meczu — wiąże postacie i arenę z rekordami contentu. */
  setMatch(charIds: readonly [number, number], arenaId: number): void {
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const ci = findCharIndex(this.content, charIds[p] ?? 0);
      this.charOff[p === 0 ? 0 : 1] = charOffset(this.content, ci < 0 ? 0 : ci);
    }
    this.arenaOff = this.arenaRecord(arenaId);
    this.arenaW = q(this.content[this.arenaOff + AR_WIDTH] ?? 64 * ONE) || 64;
    this.ceiling = q(this.content[this.arenaOff + AR_CEILING] ?? 40 * ONE) || 40;
    this.resize();
  }

  /**
   * Rekord areny po jej `arenaId`. Adresowanie idzie przez helpery kontraktu
   * (`findArenaIndex` + `arenaOffset`, dopisane do `proto/content-buffer.ts`
   * 2026-08-24) — wcześniej ten sam wzorzec liczyły z palca trzy wątki, a
   * pomyłka w arytmetyce offsetu nie daje błędu, tylko odczyt sąsiedniego pola.
   *
   * Fallback na indeks 0: brak areny to sprawa walidatora contentu, a nie
   * powód, żeby klient nie miał czego narysować.
   */
  private arenaRecord(arenaId: number): number {
    const i = findArenaIndex(this.content, arenaId);
    return arenaOffset(this.content, i < 0 ? 0 : i);
  }

  resize(): void {
    const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 2);
    const w = Math.max(320, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(240, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.cw = w;
    this.chh = h;
    // Wartość startowa; `updateView()` nadpisuje ją co ramkę. Musi być sensowna
    // sama z siebie, bo `resize()` wołane jest też spoza pętli rysowania.
    this.floorY = h * FLOOR_FRAC;
    this.viewReady = false;
  }

  /** Kadr tej warstwy — do sondy `__xeno.probe()`. Część interfejsu `View`. */
  stats(): ViewStats {
    return { layer: this.layer, zoom: this.lastZoom, scale: this.scale, floorY: this.floorY };
  }

  /**
   * Kadr na tę ramkę — 05-RENDER §5.
   *
   * Kolejność jest istotna i wynika z jednej twardej reguły: ŻADEN gracz nie ma
   * prawa wyjść z kadru. Najpierw więc liczymy zoom, jakiego chce dokument
   * (krzywa od dystansu, pasmo 0.85–1.25, mnożnik `H_CAM_ZOOM` z symulacji),
   * a potem przycinamy go skalą, przy której para wciąż się mieści. Zoom może
   * tylko ODDALIĆ kadr względem tego, czego chce §5 — nigdy przybliżyć.
   */
  private updateView(w: Int32Array): void {
    const x0 = (this.cur[0] as Snap).x;
    const x1 = (this.cur[1] as Snap).x;
    const camX = q(w[H_CAM_X] ?? 0);
    const camY = q(w[H_CAM_Y] ?? 0);
    // `H_CAM_ZOOM` symulacja na razie trzyma na 1.0 (sim/index.ts updateCamera
    // ustawia je tylko wtedy, gdy pole jest zerowe). Mnożnik zostaje, bo gdy
    // symulacja zacznie zoom liczyć — np. najazd przy KO — ma wygrać bez zmiany
    // w tym pliku. Zero traktujemy jak brak wartości, nie jak zoom 0.
    const simZoom = q(w[H_CAM_ZOOM] ?? 0) || 1;

    const dist = Math.abs(x1 - x0);

    // Krzywa §5: blisko = ciaśniej, daleko = szerzej.
    const t = clamp01((dist - DIST_TIGHT) / (DIST_WIDE - DIST_TIGHT));
    const zoom = (MAX_ZOOM + (MIN_ZOOM - MAX_ZOOM) * t) * simZoom;
    this.lastZoom = zoom;

    // Skala, jakiej chce zoom, i skala, przy której para jeszcze się mieści.
    const wantScale = (this.chh / VIEW_H_BASE) * zoom;
    const fitScale = this.cw / Math.max(dist + PAIR_MARGIN, 1);
    const target = Math.min(wantScale, fitScale);

    // Pion: martwa strefa wokół `H_CAM_Y`. Poza nią kadr jedzie za akcją,
    // w niej stoi — patrz komentarz przy DEAD_Y.
    const liftTarget = Math.max(0, -camY - DEAD_Y);

    if (!this.viewReady) {
      this.viewScale = target;
      this.viewCx = camX;
      this.viewLift = liftTarget;
      this.viewReady = true;
    } else {
      this.viewScale += (target - this.viewScale) * VIEW_LERP;
      this.viewCx += (camX - this.viewCx) * VIEW_LERP;
      this.viewLift += (liftTarget - this.viewLift) * VIEW_LERP;
    }
    this.scale = this.viewScale;

    // Podłoga schodzi w dół ekranu o tyle, o ile kadr podjechał w górę.
    // Nie pozwalamy jej zejść całkiem poniżej dolnej krawędzi: horyzont, który
    // wyjechał z kadru, to znowu obraz bez odniesienia do wysokości.
    this.floorY = Math.min(this.chh * FLOOR_FRAC + this.viewLift * this.scale, this.chh - 2);

    // Kamera nie wyjeżdża poza ściany areny — pusty pas za ścianą wygląda
    // jak błąd rysowania, a nie jak koniec planszy.
    const halfView = this.cw / this.scale / 2;
    const halfArena = this.arenaW / 2;
    const cx = halfView >= halfArena ? 0 : clamp(this.viewCx, -halfArena + halfView, halfArena - halfView);
    this.originX = this.cw / 2 - cx * this.scale;
  }

  /** Po KAŻDYM ticku: przesuwa historię pozycji pod interpolację. */
  sample(w: Int32Array): void {
    // Restart rundy: `H_FRAME` wraca do zera, a gracze teleportują się na pozycje
    // startowe. Bez tego wykrycia kadr JECHAŁ ze starej rundy do nowej przez
    // kilkanaście ramek — i przez ten czas jeden z graczy był poza ekranem
    // (widoczne na zrzucie „ROUND 2": VOR'KAL nie mieścił się w kadrze).
    // Interpolacja α też musi być ucięta, inaczej sylwetka przez jedną ramkę
    // rozmazuje się przez pół areny.
    const frame = w[H_FRAME] ?? 0;
    const restarted = frame < this.lastFrame;
    this.lastFrame = frame;

    for (let p = 0; p < MAX_PLAYERS; p++) {
      const b = playerBase(p);
      const i = p === 0 ? 0 : 1;
      const cur = this.cur[i] as Snap;
      const prev = this.prev[i] as Snap;
      prev.x = cur.x;
      prev.y = cur.y;
      cur.x = q(w[b + P_POS_X] ?? 0);
      cur.y = q(w[b + P_POS_Y] ?? 0);
      if (restarted) {
        prev.x = cur.x;
        prev.y = cur.y;
      }
    }
    if (restarted) this.viewReady = false;
  }

  /** Ustawia obie próbki na bieżący stan (start meczu — bez „wjazdu" z zera). */
  reset(w: Int32Array): void {
    this.lastFrame = 0;
    this.sample(w);
    this.sample(w);
    this.viewReady = false; // nowy mecz nie ma prawa „dojeżdżać" kadrem ze starego
  }

  private sx(worldX: number): number {
    return this.originX + worldX * this.scale;
  }

  /** y świata rośnie W DÓŁ ekranu? Nie: 0 = podłoga, ujemne = w górę (layout.ts). */
  private sy(worldY: number): number {
    return this.floorY + worldY * this.scale;
  }

  draw(s: SimState, alpha: number, flags: DrawFlags): void {
    const w = s.words;
    const ctx = this.ctx;
    const cw = this.cw;
    const ch = this.chh;

    this.updateView(w);

    ctx.fillStyle = COLOR.bg;
    ctx.fillRect(0, 0, cw, ch);

    this.drawArena(ctx, cw, ch);

    const a = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
    // Cienie OBU graczy przed sylwetkami — inaczej bliższa postać zasłania
    // cień dalszej i wysokość jednej z nich znika.
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const i = p === 0 ? 0 : 1;
      const prev = this.prev[i] as Snap;
      const cur = this.cur[i] as Snap;
      this.drawShadow(
        ctx,
        prev.x + (cur.x - prev.x) * a,
        prev.y + (cur.y - prev.y) * a,
        q(w[playerBase(p) + P_PUSH_W] ?? 0),
      );
    }
    for (let p = 0; p < MAX_PLAYERS; p++) this.drawPlayer(ctx, w, p, a);
    if (flags.boxes) {
      // Pudełka idą z SYMULACJI (`SimRead.boxes`), nie z kopii jej logiki
      // po tej stronie. Overlay treningowy, który liczy pudełka sam, jest
      // wart tyle, co nic: kłamie dokładnie wtedy, gdy zmienia się `combat.ts`,
      // czyli wtedy, gdy jest najbardziej potrzebny.
      for (let p = 0; p < MAX_PLAYERS; p++) {
        this.read.boxes(s, p, this.boxList);
        this.drawBoxes(ctx, this.boxList);
      }
    }
  }

  /**
   * Arena: niebo, GRUNT i horyzont, ściany, sufit, podziałka odległości.
   *
   * Po co grunt zamiast samej kreski. W rzucie bocznym linia podłogi niesie dwie
   * informacje, bez których bijatyka jest nieczytelna: jak wysoko jest postać
   * w skoku i jak daleko jest przeciwnik. Poprzednia wersja rysowała wypełnienie
   * `#0d1015` na tle `#080a0e` — różnica luminancji poniżej progu widzialności
   * na zrzucie, więc horyzontu faktycznie NIE BYŁO, choć kod go „rysował".
   * Ta sama uwaga padła przy zrzucie z poligonu renderu.
   */
  private drawArena(ctx: CanvasRenderingContext2D, cw: number, ch: number): void {
    const half = this.arenaW / 2;
    const left = this.sx(-half);
    const right = this.sx(half);
    const top = this.sy(-this.ceiling);
    const fy = this.floorY;

    // --- niebo: ciemniejsze u góry, rozjaśnione przy horyzoncie -------------
    if (fy > 0) {
      const sky = ctx.createLinearGradient(0, 0, 0, fy);
      sky.addColorStop(0, COLOR.bg);
      sky.addColorStop(1, '#0e131a');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, cw, fy);
      // pasmo mgły tuż nad linią — to ono „przykleja" postacie do gruntu
      const haze = ctx.createLinearGradient(0, fy - this.scale * 1.6, 0, fy);
      haze.addColorStop(0, 'rgba(90, 108, 132, 0)');
      haze.addColorStop(1, COLOR.haze);
      ctx.fillStyle = haze;
      ctx.fillRect(0, Math.max(0, fy - this.scale * 1.6), cw, Math.min(fy, this.scale * 1.6));
    }

    // --- grunt --------------------------------------------------------------
    if (fy < ch) {
      const g = ctx.createLinearGradient(0, fy, 0, ch);
      g.addColorStop(0, COLOR.groundFar);
      g.addColorStop(1, COLOR.ground);
      ctx.fillStyle = g;
      ctx.fillRect(0, fy, cw, ch - fy);

      // Perspektywa gruntu na dwa sposoby, oba w jednym `stroke()`:
      //
      //   [a] szwy pionowe rozbiegające się od horyzontu — te same linie co
      //       siatka nad podłogą (co 4 u), więc szew i słupek siatki spotykają
      //       się na horyzoncie i płaszczyzna czyta się od razu;
      //   [b] bruzdy poziome ze ZWIĘKSZAJĄCYM SIĘ odstępem w dół ekranu.
      //
      // Bez tego grunt jest jednolitą plamą i nie odróżnia się od nieba niczym
      // poza jasnością — a wtedy horyzont znów przestaje nieść wysokość.
      ctx.strokeStyle = COLOR.furrow;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const mid = cw / 2;
      for (let x = -half; x <= half + 0.001; x += 4) {
        const px = this.sx(x);
        const spread = px + (px - mid) * GROUND_SPREAD;
        if (Math.max(px, spread) < -8 || Math.min(px, spread) > cw + 8) continue;
        ctx.moveTo(px, fy);
        ctx.lineTo(spread, ch);
      }
      for (let i = 1, step = this.scale * 0.14; fy + step < ch; i++, step *= 1.5) {
        ctx.moveTo(0, Math.round(fy + step) + 0.5);
        ctx.lineTo(cw, Math.round(fy + step) + 0.5);
        if (i > 12) break;
      }
      ctx.stroke();
    }

    // --- podziałka odległości na linii podłogi ------------------------------
    // Znaczniki co 1 u, wyższe co 5 u. Dystans w bijatyce jest wielkością
    // mierzalną (zasięgi ruchów są w tych samych jednostkach), więc podziałka
    // jest informacją, nie ozdobą.
    ctx.strokeStyle = COLOR.tick;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const firstTick = Math.ceil(-half);
    for (let x = firstTick; x <= half + 0.001; x += 1) {
      const px = this.sx(x);
      if (px < -4 || px > cw + 4) continue;
      const big = Math.round(x) % 5 === 0;
      const len = big ? 10 : 4;
      ctx.moveTo(Math.round(px) + 0.5, fy);
      ctx.lineTo(Math.round(px) + 0.5, fy + len);
    }
    ctx.stroke();

    // --- siatka pionowa nad podłogą (co 4 u) --------------------------------
    ctx.strokeStyle = COLOR.grid;
    ctx.beginPath();
    for (let x = -half; x <= half + 0.001; x += 4) {
      ctx.moveTo(this.sx(x), fy);
      ctx.lineTo(this.sx(x), Math.max(top, 0));
    }
    ctx.stroke();

    // --- horyzont -----------------------------------------------------------
    ctx.fillStyle = COLOR.floor;
    ctx.fillRect(0, Math.round(fy) - 1, cw, 2);

    // --- ściany + podziałka wysokości ---------------------------------------
    // Kreski co 1 u na ścianie: bez nich wysokość skoku jest nie do odczytania,
    // a różni się między arenami (G 2.4 na Slag Foundry vs 0.6 na Null Chamber).
    ctx.strokeStyle = COLOR.wall;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(left, fy);
    ctx.lineTo(left, Math.max(top, 0));
    ctx.moveTo(right, fy);
    ctx.lineTo(right, Math.max(top, 0));
    ctx.stroke();

    ctx.strokeStyle = COLOR.tick;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let h = 1; h <= this.ceiling; h++) {
      const y = this.sy(-h);
      if (y < 0) break;
      const big = h % 5 === 0;
      const len = big ? 12 : 5;
      if (left > -len) {
        ctx.moveTo(left, Math.round(y) + 0.5);
        ctx.lineTo(left + len, Math.round(y) + 0.5);
      }
      if (right < cw + len) {
        ctx.moveTo(right - len, Math.round(y) + 0.5);
        ctx.lineTo(right, Math.round(y) + 0.5);
      }
    }
    ctx.stroke();

    // --- sufit --------------------------------------------------------------
    if (top > 0) {
      ctx.strokeStyle = COLOR.wall;
      ctx.setLineDash([6, 8]);
      ctx.beginPath();
      ctx.moveTo(left, top);
      ctx.lineTo(right, top);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  /**
   * Cień-blob pod postacią. Jedyny element, który mówi o wysokości W SKOKU
   * bez patrzenia na liczby: elipsa siedzi na podłodze pod stopami, a nie pod
   * postacią, więc rozjazd między nią a sylwetką JEST wysokością.
   */
  private drawShadow(ctx: CanvasRenderingContext2D, worldX: number, worldY: number, pushW: number): void {
    const height = Math.max(0, -worldY);
    const spread = 1 + height * 0.22;
    const rx = ((pushW * this.scale) / 2) * spread;
    const ry = rx * 0.3;
    if (rx < 1) return;
    ctx.save();
    ctx.globalAlpha = clamp01(0.55 / spread);
    ctx.fillStyle = COLOR.shadow;
    ctx.beginPath();
    ctx.ellipse(this.sx(worldX), this.floorY, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawPlayer(ctx: CanvasRenderingContext2D, w: Int32Array, p: number, alpha: number): void {
    const b = playerBase(p);
    const i = p === 0 ? 0 : 1;
    const prev = this.prev[i] as Snap;
    const cur = this.cur[i] as Snap;
    const x = prev.x + (cur.x - prev.x) * alpha;
    const y = prev.y + (cur.y - prev.y) * alpha;

    const state = w[b + P_STATE] ?? 0;
    const flags = w[b + P_STATE_FLAGS] ?? 0;
    const crouch = (flags & StateFlag.Crouching) !== 0;
    const pw = q(w[b + P_PUSH_W] ?? 0);
    const ph = q(w[b + P_PUSH_H] ?? 0) * (crouch ? CROUCH_HEIGHT : 1);
    const facing = (w[b + P_FACING] ?? 1) < 0 ? -1 : 1;

    const px = this.sx(x);
    const py = this.sy(y);
    const halfW = (pw * this.scale) / 2;
    const height = ph * this.scale;

    const dead = state === PlayerState.Dead || (w[b + P_VIT] ?? 0) <= 0;
    const base = p === 0 ? COLOR.p0 : COLOR.p1;
    ctx.fillStyle = dead ? COLOR.dead : base;
    // hitstop = zamrożenie klatek; rozjaśnienie sylwetki jest jedyną informacją
    // o trafieniu, jaką grey-box ma
    ctx.globalAlpha = (w[b + P_HITSTOP] ?? 0) > 0 ? 1 : 0.88;
    ctx.fillRect(px - halfW, py - height, halfW * 2, height);
    ctx.globalAlpha = 1;
    // Obrys: grunt jest teraz jasny, a sylwetka bez krawędzi zlewa się z nim
    // dokładnie w tym pasie, w którym rozstrzygają się trafienia w nogi (§9).
    ctx.strokeStyle = dead ? '#5a616b' : '#eaf1fa';
    ctx.lineWidth = (w[b + P_HITSTOP] ?? 0) > 0 ? 2 : 1;
    ctx.strokeRect(px - halfW, py - height, halfW * 2, height);

    // znacznik kierunku patrzenia (czoło postaci)
    ctx.fillStyle = '#e8eef6';
    ctx.fillRect(px + (facing > 0 ? halfW - 6 : -halfW), py - height, 6, Math.max(4, height * 0.12));

    // stan + klatka ruchu — bez tego grey-box jest nieczytelny przy 60 Hz
    ctx.fillStyle = COLOR.text;
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    const move = w[b + P_MOVE_ID] ?? -1;
    const label = move >= 0 ? `#${move} f${w[b + P_MOVE_FRAME] ?? 0}` : STATE_SHORT[state] ?? `?${state}`;
    ctx.fillText(label, px, py - height - 8);

    // pasek VIT nad postacią — grey-box nie ma HUD-u w scenie, HUD jest w DOM
    const vitMax = Math.max(1, w[b + P_VIT_MAX] ?? 1);
    const vit = Math.max(0, w[b + P_VIT] ?? 0) / vitMax;
    ctx.fillStyle = '#20262f';
    ctx.fillRect(px - halfW, py - height - 24, halfW * 2, 4);
    ctx.fillStyle = base;
    ctx.fillRect(px - halfW, py - height - 24, halfW * 2 * vit, 4);
    ctx.textAlign = 'left';
  }

  private drawBoxes(ctx: CanvasRenderingContext2D, list: BoxList): void {
    const d = list.data;
    for (let i = 0; i < list.count; i++) {
      const o = i * 6;
      const kind = d[o] ?? 0;
      const cx = this.sx(d[o + 1] ?? 0);
      const cy = this.sy(d[o + 2] ?? 0);
      const bw = (d[o + 3] ?? 0) * this.scale;
      const bh = (d[o + 4] ?? 0) * this.scale;
      const fill =
        kind === BoxKind.Hit
          ? COLOR.hit
          : kind === BoxKind.Throw
            ? COLOR.throwBox
            : kind === BoxKind.Hurt
              ? COLOR.hurt
              : COLOR.push;
      const edge =
        kind === BoxKind.Hit
          ? COLOR.hitEdge
          : kind === BoxKind.Throw
            ? COLOR.throwEdge
            : kind === BoxKind.Hurt
              ? COLOR.hurtEdge
              : COLOR.pushEdge;
      ctx.fillStyle = fill;
      ctx.strokeStyle = edge;
      ctx.lineWidth = 1;
      ctx.fillRect(cx - bw / 2, cy - bh / 2, bw, bh);
      ctx.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
    }
  }

}

/** Krótkie etykiety stanów — pełne nazwy są w HUD-zie. */
const STATE_SHORT: Readonly<Record<number, string>> = {
  [PlayerState.Idle]: 'idle',
  [PlayerState.WalkFwd]: '→',
  [PlayerState.WalkBack]: '←',
  [PlayerState.Crouch]: 'crouch',
  [PlayerState.PreJump]: 'prejump',
  [PlayerState.Airborne]: 'air',
  [PlayerState.Landing]: 'land',
  [PlayerState.DashFwd]: 'dash',
  [PlayerState.Backdash]: 'backdash',
  [PlayerState.Attack]: 'attack',
  [PlayerState.Blockstun]: 'blockstun',
  [PlayerState.Hitstun]: 'hitstun',
  [PlayerState.Knockdown]: 'down',
  [PlayerState.Wakeup]: 'wakeup',
  [PlayerState.Brace]: 'BRACE',
  [PlayerState.Grabbed]: 'grabbed',
  [PlayerState.Grabbing]: 'grab',
  [PlayerState.Dead]: 'DEAD',
};

/** Czy w tej fazie meczu w ogóle rysujemy scenę (MatchEnd = ekran wyniku). */
export function sceneVisible(w: Int32Array): boolean {
  return (w[H_PHASE] ?? 0) !== MatchPhase.MatchEnd;
}
