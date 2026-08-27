// Wrażenie uderzenia. 05-RENDER §5.
//
// REGUŁA NADRZĘDNA, od której zależy poprawność tego pliku: hitstop CZYTA SIĘ
// Z SYMULACJI, nie liczy w renderze. Zatrzymanie klatek jest częścią mechaniki
// (wpływa na okna reakcji), więc żyje w `sim`; render tylko o nim wie i dokłada
// warstwę wizualną. Gdyby render liczył własny hitstop, gracz widziałby inne
// okno niż to, które go trafia — i miałby rację, że gra kłamie.
//
// Każdy element jest FUNKCJĄ DANYCH z symulacji, nie stałą. Dlatego jedynym
// wejściem tego pliku jest `SimRead` nad buforem stanu — kontrakt z proto,
// implementowany przez `createRead()` w `packages/sim`.

import { clamp, expApproach } from './math.ts';
import type { Camera } from './camera.ts';
import type { SimRead, SimState } from '@xeno/proto';

export type FeelState = {
  /** 0..1 — siła bieżącego hitstopu, do aberracji i błysku */
  hitstop: number;
  /** 0..1 — impuls aberracji chromatycznej, zanik w ~6 klatek (§5) */
  aberration: number;
  /** mnożnik czasu z symulacji (Excision zwalnia do 0.15×) */
  slowmo: number;
};

/** Najdłuższy hitstop w grze (Surge 14f) — mianownik normalizacji. */
const HITSTOP_MAX = 14;

/** Aberracja gaśnie w ~6 klatek: e^(-lambda * 0.1 s) ≈ 0.05 → lambda ≈ 30. */
const ABERRATION_DECAY = 30;

export class Feel {
  readonly state: FeelState = { hitstop: 0, aberration: 0, slowmo: 1 };

  private lastSeq = -1;
  private lastHitstop = 0;

  /**
   * Jedna klatka. Wywoływana PO tickach symulacji z tej klatki, żeby
   * `hitsparkSeq` zdążył się zmienić.
   *
   * `onImpact` dostaje wektor knockbacku trafionego gracza — z niego żyje
   * impuls do sprężyn ruchu wtórnego (05-RENDER §3). Callback, a nie pole,
   * bo zdarzenie jest chwilowe i przegapienie klatki byłoby błędem.
   */
  update(
    read: SimRead,
    s: SimState,
    camera: Camera,
    dt: number,
    onImpact?: (player: number, dx: number, dy: number, power: number) => void,
  ): void {
    const hs = read.hitstop(s);
    this.state.hitstop = clamp(hs / HITSTOP_MAX, 0, 1);
    this.state.slowmo = read.slowmo(s);

    // Nowe trafienie = wzrost licznika `H_HITSPARK_SEQ`. Licznik, a nie flaga,
    // bo render może przegapić klatkę (vsync 60 Hz vs. sim 60 Hz nie są w fazie),
    // a dwa trafienia pod rząd mają dać dwa impulsy.
    const seq = read.hitsparkSeq(s);
    const isNew = seq !== this.lastSeq && this.lastSeq >= 0;
    this.lastSeq = seq;

    // Zbocze narastające hitstopu też startuje impuls — pokrywa przypadek,
    // w którym seq jeszcze nie doszedł, a klatki już stoją.
    const rising = hs > this.lastHitstop;
    this.lastHitstop = hs;

    if (isNew || rising) {
      this.state.aberration = Math.max(this.state.aberration, this.state.hitstop);
      this.kickCamera(read, s, camera, onImpact);
    }

    this.state.aberration = expApproach(this.state.aberration, 0, ABERRATION_DECAY, dt);
    if (this.state.aberration < 0.002) this.state.aberration = 0;
  }

  /**
   * Trząśnięcie wzdłuż WEKTORA UDERZENIA. Kierunek bierzemy z prędkości
   * trafionego gracza — to jest knockback, czyli dokładnie ta oś, wzdłuż której
   * kamera ma drgać (§5). Gdy prędkość jest zerowa (trafienie w bloku), oś
   * wyznacza kierunek od trafiającego do trafionego.
   */
  private kickCamera(
    read: SimRead,
    s: SimState,
    camera: Camera,
    onImpact?: (player: number, dx: number, dy: number, power: number) => void,
  ): void {
    let dx = 0;
    let dy = 0;
    let best = 0;

    for (let p = 0; p < 2; p++) {
      const stun = read.playerStun(s, p);
      if (stun <= 0) continue;
      const v = read.playerVel(s, p);
      let mag = Math.hypot(v.x, v.y);
      let px = v.x;
      let py = v.y;
      // Trafienie w bloku nie nadaje prędkości — oś wyznacza wtedy kierunek
      // od trafiającego do trafionego, bo to nadal jest oś ciosu.
      if (mag < 0.001) {
        const a = read.playerPos(s, p);
        const b = read.playerPos(s, 1 - p);
        px = a.x - b.x;
        py = a.y - b.y;
        mag = Math.max(0.5, Math.hypot(px, py));
      }
      onImpact?.(p, px, py, this.state.hitstop);
      if (mag > best) {
        best = mag;
        dx = px;
        dy = py;
      }
    }

    if (best <= 0) return;
    camera.kick(dx, dy, this.state.hitstop);
  }
}
