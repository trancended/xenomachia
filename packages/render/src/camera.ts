// Kamera: śledzenie, zoom, trząśnięcie. 05-RENDER §5.
//
// Kamera świata jest w SYMULACJI (`H_CAM_*` w layout.ts), bo ogranicza ruch
// graczy — i tę wartość ten plik czyta jako cel. Wszystko, co dokłada od siebie
// (wygładzenie, zoom od dystansu, trząśnięcie), jest CZYSTO KOSMETYCZNE i nie
// wraca do symulacji ani jednym bajtem.
//
// Trząśnięcie idzie ZAWSZE wzdłuż wektora uderzenia (§5). Losowe drganie
// w dwóch osiach wygląda jak awaria sprzętu; drganie wzdłuż kierunku ciosu
// czyta się jako siła i mówi graczowi, w którą stronę poleciał.

import type { Container } from 'pixi.js';
import { clamp, expApproach, hash2 } from './math.ts';

export type CameraOptions = {
  /** ile jednostek świata mieści się w pionie kadru przy zoomie 1.0 */
  viewHeight: number;
  /** granice zoomu z 05-RENDER §5 */
  minZoom?: number;
  maxZoom?: number;
  /** tryb czytelności: bez trząśnięcia (§9) */
  reduceEffects?: boolean;
};

const DEFAULT_MIN_ZOOM = 0.85;
const DEFAULT_MAX_ZOOM = 1.25;

/** Dystans między graczami, przy którym zoom osiąga skrajne wartości (u). */
const DIST_TIGHT = 3.5;
const DIST_WIDE = 15;

/** Trząśnięcie: amplituda 2–14 px, tłumienie wykładnicze (§5). */
const SHAKE_MIN_PX = 2;
const SHAKE_MAX_PX = 14;
const SHAKE_DECAY = 11;
/** Częstotliwość drgania w Hz — na tyle wysoka, żeby czytać się jako uderzenie. */
const SHAKE_HZ = 38;

export class Camera {
  x = 0;
  y = 0;
  zoom = 1;
  reduceEffects: boolean;

  private readonly viewHeight: number;
  private readonly minZoom: number;
  private readonly maxZoom: number;

  /** amplituda trząśnięcia w pikselach ekranu, gaśnie wykładniczo */
  private shakeAmp = 0;
  private shakeDirX = 1;
  private shakeDirY = 0;
  private shakePhase = 0;
  private shakeSeed = 0;

  /** przesunięcie trząśnięcia z ostatniej klatki — w jednostkach ŚWIATA */
  private offX = 0;
  private offY = 0;

  constructor(opts: CameraOptions) {
    this.viewHeight = opts.viewHeight;
    this.minZoom = opts.minZoom ?? DEFAULT_MIN_ZOOM;
    this.maxZoom = opts.maxZoom ?? DEFAULT_MAX_ZOOM;
    this.reduceEffects = opts.reduceEffects ?? false;
  }

  /**
   * Impuls trząśnięcia. `dirX/dirY` to wektor uderzenia (knockback), `power`
   * w zakresie 0..1 — mapowane na 2–14 px.
   */
  kick(dirX: number, dirY: number, power: number): void {
    if (this.reduceEffects) return;
    const len = Math.hypot(dirX, dirY);
    if (len > 0.0001) {
      this.shakeDirX = dirX / len;
      this.shakeDirY = dirY / len;
    }
    const amp = SHAKE_MIN_PX + (SHAKE_MAX_PX - SHAKE_MIN_PX) * clamp(power, 0, 1);
    // impulsy się nie sumują w nieskończoność — mocniejszy wygrywa
    if (amp > this.shakeAmp) this.shakeAmp = amp;
    this.shakePhase = 0;
    this.shakeSeed = (this.shakeSeed + 1) | 0;
  }

  /**
   * `camX/camY` to cel z symulacji, `dist` to dystans między graczami.
   * `pixelsPerUnit` — przelicznik rozdzielczości WEWNĘTRZNEJ, bo trząśnięcie
   * jest zadane w pikselach, a kamera pracuje w jednostkach świata.
   */
  update(camX: number, camY: number, dist: number, dt: number, pixelsPerUnit: number): void {
    // Cel jest już wygładzony w symulacji (CAM_LERP), więc render dokłada tylko
    // tyle wygładzenia, ile trzeba do zamaskowania różnicy 60 Hz ↔ vsync.
    this.x = expApproach(this.x, camX, 26, dt);
    this.y = expApproach(this.y, camY, 26, dt);

    // Zoom od dystansu: blisko = ciaśniej, daleko = szerzej (§5).
    const t = clamp((dist - DIST_TIGHT) / (DIST_WIDE - DIST_TIGHT), 0, 1);
    const target = this.maxZoom + (this.minZoom - this.maxZoom) * t;
    this.zoom = expApproach(this.zoom, target, 8, dt);

    this.stepShake(dt, pixelsPerUnit);
  }

  private stepShake(dt: number, pixelsPerUnit: number): void {
    if (this.shakeAmp <= 0.01) {
      this.shakeAmp = 0;
      this.offX = 0;
      this.offY = 0;
      return;
    }
    this.shakePhase += dt * SHAKE_HZ;
    // Szum jest DETERMINISTYCZNY (hash z fazy, nie Math.random) — replay ma
    // trząść się identycznie (01-ARCHITEKTURA §5).
    const j = hash2(this.shakeSeed, Math.floor(this.shakePhase * 4)) * 2 - 1;
    const wave = Math.sin(this.shakePhase * Math.PI * 2) * (0.72 + 0.28 * j);
    const px = this.shakeAmp * wave;
    const units = px / Math.max(1, pixelsPerUnit);
    this.offX = this.shakeDirX * units;
    this.offY = this.shakeDirY * units;
    this.shakeAmp = expApproach(this.shakeAmp, 0, SHAKE_DECAY, dt);
  }

  /**
   * Wpisanie transformacji do kontenera świata. Jedna macierz na klatkę,
   * zero alokacji, zero przebudowy czegokolwiek.
   */
  applyTo(world: Container, internalW: number, internalH: number): void {
    const scale = (internalH / this.viewHeight) * this.zoom;
    world.scale.set(scale, scale);
    world.position.set(
      internalW * 0.5 - (this.x + this.offX) * scale,
      internalH * 0.5 - (this.y + this.offY) * scale,
    );
  }

  /** Pozycja świata → UV ekranu. Potrzebne masce czytelności w tle (§9). */
  worldToScreenUV(wx: number, wy: number, internalW: number, internalH: number, out: Float32Array, i: number): void {
    const scale = (internalH / this.viewHeight) * this.zoom;
    out[i] = (internalW * 0.5 - (this.x + this.offX) * scale + wx * scale) / internalW;
    out[i + 1] = (internalH * 0.5 - (this.y + this.offY) * scale + wy * scale) / internalH;
  }
}
