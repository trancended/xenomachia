// Ruch wtórny — warstwa CZYSTO KOSMETYCZNA na wierzchu pozy (05-RENDER §3).
//
// Reguła, od której zależy poprawność tego pliku i której nie wolno obejść:
//
//     hitbox jest z SYMULACJI · poza jest z CONTENTU · ruch wtórny jest z RENDERU
//
// Ten plik produkuje WYŁĄCZNIE tablicę delt kątowych doklejanych do kątów pozy
// tuż przed kinematyką. Nie dotyka stanu, nie wraca do symulacji i nie zmienia
// ani jednego pudełka. Gdyby wpływał na trafienia, replay przestałby być
// replayem, a gra zaczęłaby kłamać o zasięgu ciosu.
//
// Ten plik NIE importuje pixi.js — całość jest matematyką nad tablicami
// typowanymi i ma testy w `node --test` bez GPU.
//
// Cztery zjawiska ze spec §3:
//   1. inercja kości  — sprężyna tłumiona per kość, siła ∝ przyspieszenie roota,
//                       im większe `G` areny, tym mocniejsze opadanie kończyn,
//   2. oddech         — sinusoida o niskiej amplitudzie w stanach neutralnych,
//   3. reakcja na trafienie — impuls do sprężyn wzdłuż wektora knockbacku,
//   4. dryf przy ρ > 2.0 — kończyny „płyną" z opóźnieniem.

import { clamp, dampingFor, springStep } from './math.ts';
import type { Skeleton } from './rig.ts';

/**
 * Twardy limit odchylenia w Q12 (≈ 14°). Ruch wtórny ma dodawać życia, a nie
 * zamieniać pozę autorowaną w contencie na coś innego — przy przekroczeniu
 * limitu zaczyna kłamać o tym, gdzie jest kończyna.
 */
export const MAX_OFFSET_Q12 = 160;

/** Sztywność bazowa sprężyny kości (1/s²). */
const K_BASE = 150;
/** Stosunek tłumienia — 1.0 = krytyczne, mniej = odbicie. */
const RATIO_BASE = 0.85;

/** Ile Q12 na jednostkę przyspieszenia roota (u/s²) na najbardziej odległej kości. */
const GAIN_ACCEL = 5.4;
/** Ile Q12 opadania na jednostkę G. */
const GAIN_GRAVITY = 26;
/** Impuls trafienia: Q12/s prędkości sprężyny przy `power` = 1. */
const GAIN_IMPULSE = 900;

/** Amplituda oddechu w Q12 (≈ 3.5°) przy pełnym VIT. */
const BREATH_Q12 = 40;
/** Jak szybko warstwa oddechu wchodzi i wychodzi ze stanów neutralnych (1/s). */
const BREATH_FADE = 5;

/** Powyżej tej gęstości atmosfery kończyny zaczynają dryfować (§3). */
export const DRIFT_RHO = 2.0;

/**
 * Ile ubywa sztywności i ile tłumienia przy pełnym dryfie.
 *
 * DOBRANE POMIAREM, nie z palca — i pierwsza wersja tych liczb (0.55 / 0.45)
 * NIE DAWAŁA tego, co obiecuje spec. §3 pkt 4 mówi „kończyny płyną
 * Z OPÓŹNIENIEM"; zmierzony czas dojścia do 90 % pozy przy ρ = 1.0 wynosił
 * 15 klatek, a przy ρ = 3.2 — **14**, czyli o klatkę SZYBCIEJ. Spadek
 * sztywności wydłużał okres drgań, ale równie mocny spadek tłumienia skracał
 * narastanie i obie zmiany się znosiły. Zostawało samo przeregulowanie:
 * kończyna dobijała do pozy w tym samym czasie, tyle że skakała wokół niej.
 *
 * Po zmianie (mierzone tak samo, `chain(5)`, G = 2, koniec łańcucha):
 *
 * | ρ | dojście do 90 % | ustanie (±2 %) | przeregulowanie |
 * |---|---|---|---|
 * | 1.0 (bez dryfu) | 15 kl. | 21 kl. | 0.2 % |
 * | 3.2 (pełny dryf) | **22 kl.** | **60 kl.** | **12.0 %** |
 *
 * Czyli: dojście 1.47× dłuższe (opóźnienie), ustanie 2.9× dłuższe (płynięcie),
 * przeregulowanie 12 % — „lekkie", tak jak było w zamiarze.
 */
const K_DRIFT_DROP = 0.78;
const RATIO_DRIFT_DROP = 0.35;

export type SecondaryOptions = {
  /** wagi oddechu per kość (0..1); brak = liczone z `boneNames` albo z głębokości */
  breath?: Float32Array;
  /**
   * Nazwy kości — z nich liczą się wagi oddechu, gdy nie podano `breath`.
   * BEZ NICH nóg nie da się odróżnić od torsu: `Skeleton` niesie wyłącznie
   * topologię, a noga i klatka piersiowa wiszą na rooncie na tej samej
   * głębokości. Postać oddychająca nogami unosi się przy wdechu.
   */
  boneNames?: readonly string[];
  /** globalna siła warstwy — tryb czytelności może ją ściąć do 0 */
  strength?: number;
};

export type SecondaryFrame = {
  /** transformacje kości z POPRZEDNIEJ klatki (cos, sin, tx, ty) */
  xf: Float32Array;
  /** prędkość roota w ŚWIECIE (u/s) — z niej liczy się przyspieszenie */
  velX: number;
  velY: number;
  /** +1 / −1; wektory świata wchodzą do przestrzeni modelu przez odbicie X */
  facing: number;
  /** VIT / VIT_MAX, 0..1 */
  vitFrac: number;
  /** czy stan jest neutralny (idle/chód) — tylko wtedy oddycha */
  neutral: boolean;
  /** czas w sekundach (z klatki symulacji, nie z zegara ściennego) */
  time: number;
};

export class Secondary {
  /** delty kątów LOKALNYCH w Q12 — wyjście warstwy */
  readonly offset: Float32Array;

  /** waga inercji per kość: 0 przy rooncie, 1 na najdalszym końcu łańcucha */
  readonly lag: Float32Array;
  private readonly breathW: Float32Array;
  /** [pozycja, prędkość] × kość — stan sprężyn */
  private readonly spring: Float32Array;

  private readonly count: number;
  private readonly strength: number;

  private G = 1;
  private rho = 1;
  private drift = 0;

  private lastVelX = 0;
  private lastVelY = 0;
  private breathGate = 0;
  private primed = false;

  constructor(skel: Skeleton, opts: SecondaryOptions = {}) {
    const n = skel.count;
    this.count = n;
    this.offset = new Float32Array(n);
    this.spring = new Float32Array(n * 2);
    this.lag = chainLag(skel);
    this.breathW =
      opts.breath ??
      (opts.boneNames !== undefined ? breathWeights(skel, opts.boneNames) : defaultBreath(skel, this.lag));
    this.strength = opts.strength ?? 1;
  }

  /** Wektor środowiska areny — raz na mecz. */
  setEnv(G: number, rho: number): void {
    this.G = G;
    this.rho = rho;
    // ρ > 2.0: sprężyny miękną i przestają być krytycznie tłumione, więc
    // kończyny dochodzą do pozy z opóźnieniem i lekkim przeregulowaniem.
    this.drift = clamp((rho - DRIFT_RHO) / 1.2, 0, 1);
  }

  /**
   * Impuls trafienia (§3 pkt 3). `dirX/dirY` to wektor knockbacku w ŚWIECIE,
   * `power` 0..1. Trafia w PRĘDKOŚĆ sprężyn, nie w ich położenie — inaczej
   * kończyny teleportowałyby się zamiast szarpnąć.
   */
  impulse(dirX: number, dirY: number, power: number, facing: number): void {
    const len = Math.hypot(dirX, dirY);
    if (len < 1e-5 || this.strength <= 0) return;
    // Moment obrotowy zależy od kierunku KOŚCI, a ten znamy dopiero w `step()`.
    // Impuls odkładamy więc jako wektor w przestrzeni modelu i rozkładamy na
    // kości przy najbliższym kroku.
    const p = clamp(power, 0, 1) * GAIN_IMPULSE * this.strength;
    this.pendingX += (dirX / len) * facing * p;
    this.pendingY += (dirY / len) * p;
  }

  private pendingX = 0;
  private pendingY = 0;

  /** Jeden krok warstwy. Wywoływane RAZ na klatkę renderowania, po próbkowaniu pozy. */
  step(dt: number, f: SecondaryFrame): void {
    // Tryb czytelności (§9) wycisza warstwę CAŁKOWICIE — tu zerowanie jest
    // tym, o co chodzi.
    if (this.strength <= 0) {
      this.offset.fill(0);
      return;
    }
    // `dt <= 0` to KLATKA PO ROLLBACKU (czas widoku cofa się) albo pauza.
    // Warstwa ma wtedy STAĆ, a nie zniknąć. Do 2026-08-25 leciało tu
    // `offset.fill(0)` — czyli jednoklatkowy powrót do pozy autorowanej
    // i natychmiastowy powrót do wychylenia. Nagłówek `view.ts` obiecuje
    // dokładnie odwrotnie („po prostu stoją tę jedną klatkę"), a przy 8 klatkach
    // rollbacku na 120 ms pingu takich klatek jest w meczu sporo.
    if (dt <= 0) return;

    // Przyspieszenie roota z różnicy prędkości. Pierwsza klatka nie ma z czego
    // go policzyć — zerujemy, żeby wejście do meczu nie strzelało kończynami.
    let ax = 0;
    let ay = 0;
    if (this.primed) {
      ax = (f.velX - this.lastVelX) / dt;
      ay = (f.velY - this.lastVelY) / dt;
    }
    this.primed = true;
    this.lastVelX = f.velX;
    this.lastVelY = f.velY;

    // świat → przestrzeń modelu (odbicie X robi transform Mesh-a, więc wektory
    // świata muszą wejść tu już odbite)
    const amx = ax * f.facing;
    const amy = ay;

    const k = K_BASE * (1 - K_DRIFT_DROP * this.drift);
    const d = dampingFor(k, RATIO_BASE * (1 - RATIO_DRIFT_DROP * this.drift));

    // bramka oddechu — wejście/wyjście ze stanów neutralnych bez skoku
    const gateTarget = f.neutral ? 1 : 0;
    this.breathGate += (gateTarget - this.breathGate) * clamp(dt * BREATH_FADE, 0, 1);

    // Oddech: spokojny i głęboki przy pełnym VIT, płytki i szybki przy niskim.
    // Spec §3 mówi „zanikająca przy niskim VIT" — amplituda maleje, a częstość
    // rośnie, więc ranna postać dyszy zamiast oddychać.
    const vit = clamp(f.vitFrac, 0, 1);
    const breathHz = 0.55 + 0.85 * (1 - vit);
    const breathAmp = BREATH_Q12 * (0.25 + 0.75 * vit) * this.breathGate;
    const breath = Math.sin(f.time * breathHz * Math.PI * 2) * breathAmp;

    const px = this.pendingX;
    const py = this.pendingY;
    this.pendingX = 0;
    this.pendingY = 0;

    for (let i = 0; i < this.count; i++) {
      const w = this.lag[i] ?? 0;
      const c = f.xf[i * 4] ?? 1;
      const s = f.xf[i * 4 + 1] ?? 0;
      // moment obrotowy = rzut wektora na normalną kości (−s, c)
      const torqueAccel = -amx * s + amy * c;
      const torqueG = this.G * c; // grawitacja w modelu to (0, +1)

      const target =
        w * (-GAIN_ACCEL * torqueAccel - GAIN_GRAVITY * torqueG) * this.strength;

      if (px !== 0 || py !== 0) {
        this.spring[i * 2 + 1] = (this.spring[i * 2 + 1] ?? 0) + w * (-px * s + py * c);
      }

      springStep(this.spring, i * 2, i * 2 + 1, clampOffset(target), k, d, dt);
      const bent = clampOffset(this.spring[i * 2] ?? 0);
      this.spring[i * 2] = bent;

      this.offset[i] = clampOffset(bent + breath * (this.breathW[i] ?? 0) * this.strength);
    }
  }

  /** Doklejenie warstwy do kątów pozy. `local` jest modyfikowane w miejscu. */
  applyTo(local: Float32Array): void {
    const n = Math.min(local.length, this.count);
    for (let i = 0; i < n; i++) local[i] = (local[i] ?? 0) + (this.offset[i] ?? 0);
  }

  /** Zerowanie — po rollbacku albo przy starcie rundy. */
  reset(): void {
    this.spring.fill(0);
    this.offset.fill(0);
    this.pendingX = 0;
    this.pendingY = 0;
    this.breathGate = 0;
    this.primed = false;
  }
}

function clampOffset(v: number): number {
  return v < -MAX_OFFSET_Q12 ? -MAX_OFFSET_Q12 : v > MAX_OFFSET_Q12 ? MAX_OFFSET_Q12 : v;
}

/**
 * Waga inercji per kość: głębokość w łańcuchu znormalizowana do 0..1.
 * Root nie drga (bo jego ruch JEST ruchem postaci), koniec łańcucha drga
 * najmocniej — czyli tak, jak zachowuje się prawdziwa kończyna.
 */
export function chainLag(skel: Skeleton): Float32Array {
  const n = skel.count;
  const depth = new Int32Array(n);
  let maxDepth = 0;
  for (let i = 0; i < n; i++) {
    const p = skel.parent[i] ?? -1;
    // rekordy kości są posortowane rodzic-przed-dzieckiem (kontrakt contentu),
    // więc jedno przejście wystarcza
    depth[i] = p >= 0 && p < i ? (depth[p] ?? 0) + 1 : 0;
    if ((depth[i] ?? 0) > maxDepth) maxDepth = depth[i] ?? 0;
  }
  const out = new Float32Array(n);
  if (maxDepth === 0) return out;
  for (let i = 0; i < n; i++) out[i] = Math.pow((depth[i] ?? 0) / maxDepth, 0.8);
  return out;
}

/**
 * Wagi oddechu Z NAZW KOŚCI. Klatka piersiowa oddycha najmocniej, nogi i root
 * nie oddychają w ogóle — postać unosząca się na nogach przy wdechu wygląda
 * jak błąd, a nie jak oddech.
 *
 * Ta funkcja mieszkała do 2026-08-25 w `character.ts`, czyli w pliku, który
 * ciągnie pixi.js i przez to nie ma testu w `node --test`. Polityka oddechu
 * należy do warstwy oddechu; tutaj daje się ją sprawdzić bez GPU, a
 * `character.ts` podaje tylko nazwy.
 */
export function breathWeights(skel: Skeleton, names: readonly string[]): Float32Array {
  const out = new Float32Array(skel.count);
  for (let i = 0; i < skel.count; i++) {
    const n = names[i] ?? '';
    if (n.includes('leg') || n.includes('thigh') || n.includes('shin') || n === 'root') continue;
    if (n.includes('torso') || n.includes('thorax') || n.includes('chest')) out[i] = 1;
    else if (n.includes('neck')) out[i] = 0.6;
    else if (n.includes('skull') || n.includes('head')) out[i] = 0.35;
    else if (n.includes('abd') || n.includes('tail')) out[i] = 0.75;
    else if (n.includes('case') || n.includes('carapace') || n.includes('plate')) out[i] = 0.5;
    else out[i] = 0.28;
  }
  return out;
}

/**
 * Wagi oddechu BEZ nazw kości — wyłącznie z głębokości w łańcuchu.
 *
 * To jest ścieżka awaryjna i trzeba o niej powiedzieć prawdę: z samej
 * topologii NIE DA SIĘ odróżnić nogi od torsu, bo w typowym rigu obie wiszą
 * bezpośrednio na rooncie, na tej samej głębokości. Ten wariant sprawi więc,
 * że postać oddycha także nogami. Prawdziwe postacie tędy nie chodzą —
 * `character.ts` podaje `boneNames` i wagi liczy `breathWeights()`.
 */
function defaultBreath(skel: Skeleton, lag: Float32Array): Float32Array {
  const out = new Float32Array(skel.count);
  for (let i = 0; i < skel.count; i++) {
    const w = lag[i] ?? 0;
    // płytkie kości tułowia i szyi (mała głębokość) oddychają najmocniej
    out[i] = Math.max(0, 1 - w * 1.6) * 0.9;
  }
  return out;
}
